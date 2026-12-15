package com.github.catvod.spider;

import android.util.Base64;
import android.util.Log;

import com.github.catvod.crawler.Spider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPOutputStream;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 西红短剧 Spider（番茄小说 APP 内短剧板块，novelapp aid=1967）。
 * 算法蓝本：fq-Argus.kt（BearQu PR#23，源出 fqapp rust/src/sign，GPL-3.0）
 *          + Python 黄金验证栈（verify-fq-sig.py，golden vectors 全绿，2026-10-29）。
 *
 * 数据面（全部走已实测打通的签名接口）：
 *  - 设备：log.snssdk.com 匿名注册（ttEncrypt=SHA512(SHA512(rnd)||SPADE) 派生 AES key/iv），
 *    device_id/install_id/cdid/openudid 持久化到 SharedPreferences，跨请求复用；
 *  - 搜索/分类：reading/bookapi/search/tab/v（aid=1967 novelapp 65132，x-argus 551 签名 GET），
 *    search_tabs[].data[].video_data[] 即短剧卡片；分类=关键词伪分类（与红果源同手法）；
 *  - 详情：novel/player/video_detail/v1（phoenix 基址 aid=8662 71332，签名 POST），
 *    data.video_data.video_list 一次回全量剧集（vid/vid_index/title）；
 *  - 取流：novel/player/video_model/v1（aid=1967 novelapp 72132，签名 POST），
 *    data.*.video_model 为内嵌 JSON 字符串，video_list 多档清晰度，
 *    main_url 为 base64 明文 https MP4（无需解密），playerContent 直回 URL。
 * 取流时间线（均带日期快照，对照蓝图 case/hongguoTV-tsukiyo）：
 *  - 2026-10-29 起免签请求空 body，必须 551 Argus 签名；
 *  - 2026-11-23 起旧 551 Argus 签名也被静默丢弃（200/0B，与红果蓝图 ff4d1d2 同型）；
 *  - 2026-11-24 移植 v5 签名（x-khronos/x-helios/x-medusa 三件套 + field21=312，蓝图
 *    dcbda1f 定位）+ preload 形态（reading.snssdk.com multi_video_model/preload/v1，
 *    novelapp 探针实测唯一可用；v5 协议常量为 SDK 级与 novelread 通用），
 *    旧 551 形态降级兜底（streamV1Argus）；
 *  - 2026-11-28 移植蓝图 0.1.40（d859244）+ 0.1.41（83d6359）：① 单集形态 current-v5
 *    （POST /novel/player/video_model/v1/，body={video_id,biz_param}，官方当前客户端唯一实测
 *    可用形态，11-24 后 preload 系列再失效——用户 11-28 实证两源全挂）升首选；
 *    ② video_detail 分集不全/被关时 App 目录接口兜底（GET /reading/bookapi/directory/
 *    all_items/v/?book_id=，novelread 8662/74532 + v5 GET，纯数字 item_id 全集）。
 */
public class Xihongshiduanju extends Spider {

    private static final String TAG = "echo-xhs-drama-jar";

    private static void fileLog(String msg) {
        Log.e(TAG, msg);
        try {
            Class<?> lw = Class.forName("com.github.gcd888.guoju.util.LogWriter");
            lw.getMethod("i", String.class).invoke(null, "echo-xhs jar: " + msg);
            return;
        } catch (Throwable ignored) {
        }
        try {
            if (mContext == null) return;
            java.io.File dir = mContext.getExternalFilesDir(null);
            if (dir == null) return;
            java.io.File f = new java.io.File(dir, "xihongshiduanju_spider.log");
            boolean rotate = f.exists() && f.length() > 512 * 1024;
            java.io.BufferedWriter bw = new java.io.BufferedWriter(new java.io.FileWriter(f, !rotate));
            bw.write(new java.text.SimpleDateFormat("MM-dd HH:mm:ss.SSS", java.util.Locale.US)
                    .format(new java.util.Date()));
            bw.write(' ');
            bw.write(msg);
            bw.write('\n');
            bw.close();
        } catch (Throwable ignored) {
        }
    }

    // ============================ 端点 ============================

    /** 搜索（reading/bookapi/search/tab，probe-fq-search.py 实测 code=0） */
    private static final String SEARCH_API = "https://api5-normal-lf.fqnovel.com/reading/bookapi/search/tab/v/";
    /** 详情（phoenix 基址 aid=8662，fqapp video_detail_url 1:1） */
    private static final String DETAIL_API = "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/";
    /** 取流（Kotlin SHORTPLAY_URL 1:1） */
    private static final String STREAM_API = "https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/";
    /** 匿名设备注册（reg-fq-test.py 链路，免签名头，x-ss-stub 走 ttEncrypt 体 md5 大写） */
    private static final String REG_API = "https://log.snssdk.com/service/2/device_register/";
    // ---- 2026-11-28 蓝图 0.1.40/0.1.41（d859244/83d6359）移植：上游 11-24 后 preload 系列再失效
    //      （用户 11-28 实证两源全挂）+ 11-27 起网页/旧详情分集不全 ----
    /** v5 单集播放形态（官方当前客户端唯一实测可用；novelapp 侧网关同 preload 用 reading.snssdk.com） */
    private static final String V5_CURRENT_URL = "https://reading.snssdk.com/novel/player/video_model/v1/";
    /** App 目录接口（novelread 8662/74532 + v5 GET 签名；分集兜底，纯数字 item_id 全集） */
    private static final String V5_DIRECTORY_URL = "https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/";

    /** 搜索 UA（probe 65132 口径 1:1，签名绑定 UA 的指纹虽未验证，但保持与 probe 完全一致最稳） */
    private static final String SEARCH_UA =
            "com.dragon.read/65132 (Linux; U; Android 10; zh_CN; MI 12; Build/MMB29M; " +
            "Cronet/TTNetVersion:9ac8d95c 2024-11-25 QuicVersion:3f326df4 2024-11-14)";
    /** 详情 UA（fqapp FALLBACK_USER_AGENT 1:1） */
    private static final String DETAIL_UA =
            "com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002;tt-ok/3.12.13.20)";
    /** 取流 UA（fqapp dragon_read_json_headers：裸 UA） */
    private static final String STREAM_UA = "com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002; tt-ok/3.12.13.20)";
    /** 注册 UA（probe UA_REG 1:1） */
    private static final String REG_UA = SEARCH_UA;

    private static final long LICENSE_ID = 1611921764L;

    /** ttEncrypt 派生常量（reg-fq-test.py SPADE） */
    private static final String SPADE_B64 =
            "TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==";
    private static final byte[] TT_MAGIC = {0x74, 0x63, 0x05, 0x10, 0x00, 0x00};

    /** 伪分类关键词（type_id 即搜索词） */
    private static final String[] CATS = {
            "热播", "逆袭", "战神", "甜宠", "虐恋", "重生", "穿越", "赘婿",
            "神豪", "萌宝", "都市", "古装", "玄幻", "悬疑", "复仇"
    };

    private static final int PAGE_SIZE = 20;

    // ============================ 基础工具 ============================

    private static int u(byte b) {
        return b & 255;
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    private static byte[] hexOf(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String hexOf(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static long le64(byte[] d, int at) {
        long out = 0;
        for (int i = 7; i >= 0; i--) out = (out << 8) | (d[at + i] & 255L);
        return out;
    }

    private static void putLe64(byte[] out, int at, long v) {
        for (int i = 0; i < 8; i++) out[at + i] = (byte) (v >>> (8 * i));
    }

    /** md5 hex 小写 */
    private static String md5Hex(byte[] data) {
        try {
            return hexOf(MessageDigest.getInstance("MD5").digest(data));
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static byte[] sha512(byte[] data) {
        try {
            return MessageDigest.getInstance("SHA-512").digest(data);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static byte[] aes(boolean encrypt, byte[] data, byte[] key, byte[] iv) {
        try {
            // NoPadding：所有调用方已手动 pkcs7（PKCS5 会双重填充，服务端解密校验必败）
            Cipher c = Cipher.getInstance("AES/CBC/NoPadding");
            c.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
                    new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
            return c.doFinal(data);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    // ============================ SM3（GB/T 32905-2016） ============================
    // P1(x)=x^rotl(x,15)^rotl(x,23)；展开 W[j]=P1(W[j-16]^W[j-9]^rotl(W[j-3],15))^rotl(W[j-13],7)^W[j-6]
    // 与 gmssl/cryptography oracle 对拍确认（此前误用 (15,7) 变体已修正）。

    private static int rotl32(int v, int n) {
        return (v << n) | (v >>> (32 - n));
    }

    static byte[] sm3(byte[] msg) {
        int len = msg.length;
        int total = ((len + 8) / 64 + 1) * 64;
        byte[] m = new byte[total];
        System.arraycopy(msg, 0, m, 0, len);
        m[len] = (byte) 0x80;
        long bits = (long) len * 8;
        for (int i = 0; i < 8; i++) m[total - 1 - i] = (byte) (bits >>> (8 * i));
        int[] V = {0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
                   0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e};
        int[] W = new int[68];
        for (int off = 0; off < total; off += 64) {
            for (int j = 0; j < 16; j++) {
                W[j] = ((m[off + j * 4] & 255) << 24) | ((m[off + j * 4 + 1] & 255) << 16)
                        | ((m[off + j * 4 + 2] & 255) << 8) | (m[off + j * 4 + 3] & 255);
            }
            for (int j = 16; j < 68; j++) {
                int w = W[j - 16] ^ W[j - 9] ^ rotl32(W[j - 3], 15);
                w = w ^ rotl32(w, 15) ^ rotl32(w, 23);
                w = w ^ rotl32(W[j - 13], 7) ^ W[j - 6];
                W[j] = w;
            }
            int A = V[0], B = V[1], C = V[2], D = V[3], E = V[4], F = V[5], G = V[6], H = V[7];
            for (int j = 0; j < 64; j++) {
                int T = j < 16 ? 0x79cc4519 : 0x7a879d8a;
                int SS1 = rotl32(rotl32(A, 12) + E + rotl32(T, j % 32), 7);
                int SS2 = SS1 ^ rotl32(A, 12);
                int FF, GG;
                if (j < 16) {
                    FF = A ^ B ^ C;
                    GG = E ^ F ^ G;
                } else {
                    FF = (A & B) | (A & C) | (B & C);
                    GG = (E & F) | ((~E) & G);
                }
                int TT1 = FF + D + SS2 + (W[j] ^ W[j + 4]); // W1[j]=W[j]^W[j+4]
                int TT2 = GG + H + SS1 + W[j];
                D = C;
                C = rotl32(B, 9);
                B = A;
                A = TT1;
                H = G;
                G = rotl32(F, 19);
                F = E;
                E = TT2 ^ rotl32(TT2, 9) ^ rotl32(TT2, 17);
            }
            V[0] ^= A; V[1] ^= B; V[2] ^= C; V[3] ^= D;
            V[4] ^= E; V[5] ^= F; V[6] ^= G; V[7] ^= H;
        }
        byte[] out = new byte[32];
        for (int i = 0; i < 8; i++) {
            out[i * 4] = (byte) (V[i] >>> 24);
            out[i * 4 + 1] = (byte) (V[i] >>> 16);
            out[i * 4 + 2] = (byte) (V[i] >>> 8);
            out[i * 4 + 3] = (byte) V[i];
        }
        return out;
    }

    // ============================ Simon 128/64（72 轮） ============================
    // 全 little-endian（fqapp-simon.rs / fq-Argus.kt 确认；BE 读法为已废弃的错误移植）

    private static final long Z64 = 0x3DC94C3A046D678BL;

    static long[] simonKeyExpansion(long[] k4) {
        long[] key = new long[72];
        System.arraycopy(k4, 0, key, 0, 4);
        for (int i = 4; i < 72; i++) {
            long tmp = Long.rotateRight(key[i - 1], 3) ^ key[i - 3];
            tmp ^= Long.rotateRight(tmp, 1);
            long bit = (Z64 >>> ((i - 4) % 62)) & 1;
            key[i] = key[i - 4] ^ ~tmp ^ bit ^ 3;
        }
        return key;
    }

    static long[] simonEncrypt(long x, long x1, long[] ke) {
        for (int i = 0; i < 72; i++) {
            long rk = ke[i];
            long f = Long.rotateLeft(x1, 1) & Long.rotateLeft(x1, 8);
            long nx1 = x ^ f ^ Long.rotateLeft(x1, 2) ^ rk;
            x = x1;
            x1 = nx1;
        }
        return new long[]{x, x1};
    }

    // ============================ Argus 551 签名 ============================

    private static final byte[] SIGN_KEY = hexOf(
            "fc78e0a9657a0c748ce51559903ccf03510e51d3cff232d71343e88a321c5304");
    private static final byte[] ARGUS_AES_KEY = hexOf("d31e3718288a1027baab59f146a09a9c");
    private static final byte[] ARGUS_AES_IV = hexOf("ea180a0336ed352fcd24e4d50018ae54");
    private static final byte[] MAGIC8 = {(byte) 0xf2, (byte) 0xf7, (byte) 0xfc, (byte) 0xff,
                                          (byte) 0xf2, (byte) 0xf7, (byte) 0xfc, (byte) 0xff};
    private static final byte[] TAIL9 = {(byte) 0xea, (byte) 0xfb, 0x2c, (byte) 0xfe,
                                         (byte) 0x85, 0x68, 0x51, (byte) 0x91, 0x54};

    /** encode-only protobuf writer（fq-Argus.kt ProtoBuf 1:1；varint 掩码 32 位） */
    private static final class PB {
        private final List<long[]> fields = new ArrayList<>(); // {tag, type, valueOrIndex}
        private final List<byte[]> blobs = new ArrayList<>();

        PB varint(int tag, long v) {
            fields.add(new long[]{tag, 0, v & 0xffffffffL});
            return this;
        }

        PB utf8(int tag, String s) {
            return blob(tag, s.getBytes(StandardCharsets.UTF_8));
        }

        PB bytes(int tag, byte[] b) {
            return blob(tag, b);
        }

        PB sub(int tag, PB nested) {
            return blob(tag, nested.buf());
        }

        private PB blob(int tag, byte[] data) {
            blobs.add(data);
            fields.add(new long[]{tag, 2, blobs.size() - 1});
            return this;
        }

        byte[] buf() {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            for (long[] f : fields) {
                writeVarint(out, (f[0] << 3) | f[1]);
                if (f[1] == 0) {
                    writeVarint(out, f[2]);
                } else {
                    byte[] b = blobs.get((int) f[2]);
                    writeVarint(out, b.length);
                    out.write(b, 0, b.length);
                }
            }
            return out.toByteArray();
        }

        private static void writeVarint(ByteArrayOutputStream out, long v) {
            v &= 0xffffffffL;
            while (v >= 128) {
                out.write((int) ((v & 127) | 128));
                v >>>= 7;
            }
            out.write((int) v);
        }
    }

    private static byte[] pkcs7Pad(byte[] data) {
        int pad = 16 - data.length % 16;
        byte[] out = new byte[data.length + pad];
        System.arraycopy(data, 0, out, 0, data.length);
        for (int i = data.length; i < out.length; i++) out[i] = (byte) pad;
        return out;
    }

    /** x-argus 551：bean → pkcs7 → Simon(LE) → framing(+ao) → pkcs7 → AES-CBC → F2 81 前缀 → base64 */
    static String argusSign(String query, String stubHex, long ts, long aid,
                            String deviceId, String installId, int randField) {
        PB bean = new PB();
        bean.varint(1, 1077940818L);
        bean.varint(2, 2);
        bean.varint(3, randField & 0xffffffffL);
        bean.utf8(4, String.valueOf(aid == 0 ? 1967L : aid));
        bean.utf8(5, deviceId == null ? "" : deviceId);
        bean.utf8(6, String.valueOf(LICENSE_ID));
        bean.utf8(7, qp(query, "version_name") == null ? "" : qp(query, "version_name"));
        bean.utf8(8, "v04.04.05-ov-android");
        bean.varint(9, 134744640L);
        bean.bytes(10, new byte[8]);
        bean.varint(11, 0);
        bean.varint(12, (ts << 1) & 0xffffffffL);
        // field13: bodyHash；field14: queryHash（空 stub 用 sm3(0x00*16)）
        byte[] stubBytes = new byte[0];
        if (stubHex != null && !stubHex.isEmpty()) stubBytes = hexOf(stubHex);
        bean.bytes(13, stubBytes.length == 0 ? java.util.Arrays.copyOfRange(sm3(new byte[16]), 0, 6)
                : java.util.Arrays.copyOfRange(sm3(stubBytes), 0, 6));
        bean.bytes(14, java.util.Arrays.copyOfRange(
                sm3((query == null ? "" : query).getBytes(StandardCharsets.UTF_8)), 0, 6));
        PB s15 = new PB();
        s15.varint(1, 1);
        s15.varint(2, 1);
        s15.varint(3, 1);
        s15.varint(7, 0xC792ECCCL);
        bean.sub(15, s15);
        bean.utf8(16, installId == null ? "" : installId);
        bean.utf8(20, "none");
        bean.varint(21, 738);
        PB s23 = new PB();
        s23.utf8(1, "NX551J");
        s23.varint(2, 8196);
        s23.varint(4, 0x80E0D800L);
        bean.sub(23, s23);
        bean.varint(25, 2);

        byte[] pb = pkcs7Pad(bean.buf());
        long[] ke = simonKeyExpansion(new long[]{le64(SIGN_KEY, 0), le64(SIGN_KEY, 8),
                                                 le64(SIGN_KEY, 16), le64(SIGN_KEY, 24)});
        byte[] enc = new byte[pb.length];
        for (int i = 0; i < pb.length / 16; i++) {
            long[] ct = simonEncrypt(le64(pb, i * 16), le64(pb, i * 16 + 8), ke);
            putLe64(enc, i * 16, ct[0]);
            putLe64(enc, i * 16 + 8, ct[1]);
        }
        byte[] un = concat(concat(MAGIC8, enc), TAIL9);
        byte[] buf = new byte[un.length];
        System.arraycopy(MAGIC8, 0, buf, 0, 8);
        for (int i = 8; i < un.length; i++) buf[i] = (byte) (u(un[i]) ^ u(MAGIC8[i % 8]));
        for (int i = 0, j = buf.length - 1; i < j; i++, j--) {
            byte t = buf[i]; buf[i] = buf[j]; buf[j] = t;
        }
        byte[] padded = pkcs7Pad(concat(buf, new byte[]{'a', 'o'}));
        byte[] encrypted = aes(true, padded, ARGUS_AES_KEY, ARGUS_AES_IV);
        byte[] out = new byte[2 + encrypted.length];
        out[0] = (byte) 0xf2;
        out[1] = (byte) 0x81;
        System.arraycopy(encrypted, 0, out, 2, encrypted.length);
        return Base64.encodeToString(out, Base64.NO_WRAP);
    }

    // ============================ x-ladon（fqapp-ladon.rs 1:1，全 LE） ============================

    private static long[] ladonExpandTable(String md5hex) {
        byte[] ht = new byte[288];
        byte[] prefix = md5hex.getBytes(StandardCharsets.UTF_8);
        System.arraycopy(prefix, 0, ht, 0, Math.min(32, prefix.length));
        long b0 = le64(ht, 0), b8 = le64(ht, 8);
        long[] q = new long[36];
        int qh = 0, qt = 0;
        q[qt++] = le64(ht, 16);
        q[qt++] = le64(ht, 24);
        for (int i = 0; i < 34; i++) {
            long x8 = Long.rotateRight(b8, 8) + b0;
            x8 ^= i;
            q[qt++] = x8;
            x8 ^= Long.rotateLeft(b0, 3);
            putLe64(ht, (i + 1) * 8, x8);
            b0 = x8;
            b8 = q[qh++];
        }
        long[] table = new long[36];
        for (int k = 0; k < 36; k++) table[k] = le64(ht, k * 8);
        return table;
    }

    private static byte[] ladonEncryptBlock(long[] ht, byte[] block) {
        long d0 = le64(block, 0), d1 = le64(block, 8);
        for (int i = 0; i < 34; i++) {
            d1 = ht[i] ^ (d0 + Long.rotateRight(d1, 8));
            d0 = d1 ^ Long.rotateLeft(d0, 3);
        }
        byte[] out = new byte[16];
        putLe64(out, 0, d0);
        putLe64(out, 8, d1);
        return out;
    }

    static String ladon(long ts, long lcId, long aid, byte[] rnd4) {
        byte[] data = (ts + "-" + lcId + "-" + aid).getBytes(StandardCharsets.UTF_8);
        String md5hex = md5Hex(concat(rnd4, String.valueOf(aid).getBytes(StandardCharsets.UTF_8)));
        long[] ht = ladonExpandTable(md5hex);
        int size = data.length;
        int newSize = size + (16 - size % 16);
        byte padVal = (byte) (newSize - size);
        byte[] inp = new byte[newSize];
        for (int i = 0; i < newSize; i++) inp[i] = padVal;
        System.arraycopy(data, 0, inp, 0, size);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try {
            out.write(rnd4);
        } catch (Exception ignored) {
        }
        for (int i = 0; i < newSize / 16; i++) {
            byte[] blk = new byte[16];
            System.arraycopy(inp, i * 16, blk, 0, 16);
            byte[] ct = ladonEncryptBlock(ht, blk);
            out.write(ct, 0, 16);
        }
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
    }

    // ============================ 签名头组装（PlayerSigner.headers 1:1） ============================

    private static String qp(String query, String name) {
        if (query == null) return null;
        for (String part : query.split("&")) {
            int eq = part.indexOf('=');
            if (eq < 0) continue;
            try {
                if (java.net.URLDecoder.decode(part.substring(0, eq), "UTF-8").equals(name)) {
                    return java.net.URLDecoder.decode(part.substring(eq + 1), "UTF-8");
                }
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static Map<String, String> playerHeaders(String query, byte[] body, long ts) {
        long aid = 1967;
        String aidStr = qp(query, "aid");
        if (aidStr != null && aidStr.matches("\\d+")) aid = Long.parseLong(aidStr);
        String stub = body != null && body.length > 0 ? md5Hex(body) : "";
        String deviceId = qp(query, "device_id");
        if (deviceId == null) deviceId = "";
        Map<String, String> h = new LinkedHashMap<>();
        h.put("x-ss-req-ticket", String.valueOf(ts * 1000));
        h.put("x-khronos", String.valueOf(ts));
        byte[] rnd4 = new byte[4];
        new SecureRandom().nextBytes(rnd4);
        h.put("x-ladon", ladon(ts, LICENSE_ID, aid, rnd4));
        h.put("x-argus", argusSign(query, stub, ts, aid, deviceId, "",
                new SecureRandom().nextInt()));
        if (!stub.isEmpty()) h.put("x-ss-stub", stub);
        return h;
    }

    // ============================ 设备注册与持久化 ============================

    private static final Object DEV_LOCK = new Object();

    /** 设备存档读取（SharedPreferences；桌面 golden 变体整体替换本方法） */
    private static String devLoad() {
        try {
            if (mContext == null) return "";
            return mContext.getSharedPreferences("xhs_duanju", 0).getString("device", "");
        } catch (Throwable t) {
            fileLog("device read FAIL : " + t);
            return "";
        }
    }

    /** 设备存档写入（桌面 golden 变体整体替换本方法） */
    private static void devSave(String json) {
        try {
            if (mContext == null) return;
            mContext.getSharedPreferences("xhs_duanju", 0).edit().putString("device", json).apply();
        } catch (Throwable ignored) {
        }
    }

    private static JSONObject device() {
        synchronized (DEV_LOCK) {
            try {
                String raw = devLoad();
                if (!raw.isEmpty()) {
                    JSONObject saved = new JSONObject(raw);
                    // device_id 必须非 0（注册被拒返回 0 时不可复用坏存档）
                    if (saved.optString("device_id", "").matches("[1-9]\\d*")
                            && !saved.optString("cdid", "").isEmpty()) {
                        return saved;
                    }
                }
            } catch (Throwable t) {
                fileLog("device read FAIL : " + t);
            }
            JSONObject dev = registerDevice();
            try {
                devSave(dev.toString());
            } catch (Throwable ignored) {
            }
            return dev;
        }
    }

    /**
     * 设备软拒（取流持续 200 空响应）自愈：清存档后重新注册匿名设备并持久化。
     * 对齐青果 Qingguoduanju.rotatePlayerDevice（tsukiyo PR#30 思路）。
     */
    private static void rotateDevice() {
        try {
            if (mContext != null) {
                mContext.getSharedPreferences("xhs_duanju", 0).edit().remove("device").apply();
            }
            JSONObject dev = device(); // 存档已清，触发重注册并持久化
            fileLog("rotateDevice 已重注册 device_id=" + dev.optString("device_id"));
        } catch (Throwable t) {
            fileLog("rotateDevice FAIL: " + t);
        }
    }

    /** 匿名设备注册（reg-fq-test.py 1:1：ttEncrypt(gzip(注册JSON))，x-ss-stub=md5(body)大写） */
    private static JSONObject registerDevice() {
        try {
            String cdid = UUID.randomUUID().toString();
            byte[] openudid = new byte[8];
            new SecureRandom().nextBytes(openudid);
            String openudidHex = hexOf(openudid);
            String clientudid = UUID.randomUUID().toString();
            long now = System.currentTimeMillis();

            JSONObject header = new JSONObject();
            header.put("display_name", "番茄小说");
            header.put("update_version_code", "65132");
            header.put("manifest_version_code", "65132");
            header.put("aid", 1967);
            header.put("channel", "xiaomi_1967_64");
            header.put("package", "com.dragon.read");
            header.put("app_version", "6.5.1.32");
            header.put("version_code", "65132");
            header.put("sdk_version", "v04.04.05-ov-android");
            header.put("sdk_target_version", 29);
            header.put("os", "Android");
            header.put("os_version", "10");
            header.put("os_api", "29");
            header.put("device_model", "MI 12");
            header.put("device_brand", "Xiaomi");
            header.put("device_manufacturer", "Google");
            header.put("device_category", "phone");
            header.put("cpu_abi", "arm64-v8a");
            header.put("release_build", UUID.randomUUID().toString());
            header.put("density_dpi", "560");
            header.put("display_density", "mdpi");
            header.put("resolution", "1440x2392");
            header.put("language", "zh");
            StringBuilder mac = new StringBuilder();
            for (int i = 0; i < 6; i++) {
                if (i > 0) mac.append(':');
                mac.append(String.format("%02X", (int) (Math.random() * 255)));
            }
            header.put("mac", mac.toString());
            header.put("timezone", 8);
            header.put("access", "wifi");
            header.put("not_request_sender", 0);
            header.put("carrier", "CHINA MOBILE");
            header.put("mcc_mnc", "46007");
            header.put("rom", "EMUI-" + UUID.randomUUID().toString().replace("-", "").substring(0, 13));
            header.put("rom_version", UUID.randomUUID().toString().replace("-", "").substring(0, 2));
            header.put("sig_hash", md5Hex(UUID.randomUUID().toString().getBytes(StandardCharsets.UTF_8)));
            header.put("openudid", openudidHex);
            header.put("clientudid", clientudid);
            header.put("sim_serial_number", new JSONArray());
            header.put("region", "CN");
            header.put("tz_name", "Asia/Shanghai");
            header.put("tz_offset", 28800);
            header.put("sim_region", "cn");

            JSONObject payload = new JSONObject();
            payload.put("magic_tag", "ss_app_log");
            payload.put("header", header);
            payload.put("_gen_time", now);
            byte[] json = payload.toString().getBytes(StandardCharsets.UTF_8);

            ByteArrayOutputStream gz = new ByteArrayOutputStream();
            GZIPOutputStream gzo = new GZIPOutputStream(gz);
            gzo.write(json);
            gzo.close();
            byte[] compressed = gz.toByteArray();

            byte[] rnd32 = new byte[32];
            new SecureRandom().nextBytes(rnd32);
            byte[] spade = Base64.decode(SPADE_B64, Base64.DEFAULT);
            MessageDigest sha = MessageDigest.getInstance("SHA-512");
            sha.update(sha512(rnd32));
            byte[] d = sha.digest(spade);
            byte[] key = new byte[16], iv = new byte[16];
            System.arraycopy(d, 0, key, 0, 16);
            System.arraycopy(d, 16, iv, 0, 16);
            byte[] inner = concat(sha512(compressed), compressed);
            int pad = 16 - inner.length % 16;
            byte[] padded = new byte[inner.length + pad];
            System.arraycopy(inner, 0, padded, 0, inner.length);
            for (int i = inner.length; i < padded.length; i++) padded[i] = (byte) pad;
            byte[] body = concat(concat(TT_MAGIC, rnd32), aes(true, padded, key, iv));

            String q = "tt_data=a&os_api=29&device_type=MI%2012&ssmix=a&manifest_version_code=65132&dpi=560"
                    + "&version_name=6.5.1.32&ts=" + (now / 1000) + "&cpu_support64=true&app_type=normal&appTheme=light&ac=wifi"
                    + "&host_abi=arm64-v8a&update_version_code=65132&channel=xiaomi_1967_64&_rticket=" + now
                    + "&device_platform=android&version_code=65132&cdid=" + cdid + "&os=android&is_android_pad=0"
                    + "&openudid=" + openudidHex + "&package=com.dragon.read&resolution=1440*2392&os_version=10&language=zh"
                    + "&device_brand=Xiaomi&need_personal_recommend=1&aid=1967&minor_status=0&app_name=novel"
                    + "&mcc_mnc=46007";
            String resp = text(REG_API + "?" + q, "POST", body, new LinkedHashMap<String, String>() {{
                put("Content-Type", "application/octet-stream;tt-data=a");
                put("User-Agent", REG_UA);
                put("Connection", "Keep-Alive");
                put("x-tt-request-tag", "t=0;n=1");
                put("log-encode-type", "gzip");
                put("x-ss-req-ticket", String.valueOf(now));
                put("sdk-version", "2");
                put("passport-sdk-version", "65132");
                put("x-vc-bdturing-sdk-version", "3.7.4.cn");
                put("x-ss-stub", md5Hex(body).toUpperCase());
                put("Accept-Encoding", "identity");
            }});
            if (resp.length() < 300) fileLog("registerDevice resp body: " + resp);
            JSONObject j = new JSONObject(resp);
            JSONObject dev = new JSONObject();
            dev.put("device_id", String.valueOf(j.optLong("device_id")));
            dev.put("install_id", String.valueOf(j.optLong("install_id")));
            dev.put("cdid", cdid);
            dev.put("openudid", openudidHex);
            fileLog("registerDevice done device_id=" + dev.optString("device_id")
                    + " install_id=" + dev.optString("install_id"));
            return dev;
        } catch (Exception e) {
            fileLog("registerDevice FAIL : " + e.getClass().getSimpleName() + ": " + e.getMessage());
            throw new RuntimeException("设备注册失败: " + e.getMessage(), e);
        }
    }

    // ============================ HTTP ============================

    private static final javax.net.ssl.X509TrustManager TRUST_ALL = new javax.net.ssl.X509TrustManager() {
        @Override
        public void checkClientTrusted(java.security.cert.X509Certificate[] chain, String authType) {
        }

        @Override
        public void checkServerTrusted(java.security.cert.X509Certificate[] chain, String authType) {
        }

        @Override
        public java.security.cert.X509Certificate[] getAcceptedIssuers() {
            return new java.security.cert.X509Certificate[0];
        }
    };

    /**
     * Android 4.x(API<21) HttpURLConnection 默认仅启用 TLS1.0，现代 CDN（如 fqnovel.com）普遍
     * 拒绝 TLS1.0 握手导致搜索/注册全挂；此封装对 API<21 的 https 连接强制启用系统支持的全部
     * TLS 协议（去掉 SSLv3）并放宽证书校验（与宿主 OkHttp trust-all 口径一致）。API 21+ 走系统默认。
     */
    private static HttpURLConnection open(String url) throws java.io.IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        if (android.os.Build.VERSION.SDK_INT < 21 && conn instanceof javax.net.ssl.HttpsURLConnection) {
            try {
                javax.net.ssl.SSLContext ctx = javax.net.ssl.SSLContext.getInstance("TLS");
                ctx.init(null, new javax.net.ssl.TrustManager[]{TRUST_ALL}, new java.security.SecureRandom());
                javax.net.ssl.HttpsURLConnection https = (javax.net.ssl.HttpsURLConnection) conn;
                https.setSSLSocketFactory(new LegacyTLSFactory(ctx.getSocketFactory()));
                https.setHostnameVerifier(new javax.net.ssl.HostnameVerifier() {
                    @Override
                    public boolean verify(String hostname, javax.net.ssl.SSLSession session) {
                        return true;
                    }
                });
            } catch (Throwable ignored) {
                // TLS 兼容装配失败不阻断请求（新设备上不会进入此分支）
            }
        }
        return conn;
    }

    /** 低版本安卓 TLS 兼容工厂：逐 socket 启用系统支持的全部 TLS 协议（去掉 SSLv3，保留 TLSv1/1.1/1.2）。 */
    private static final class LegacyTLSFactory extends javax.net.ssl.SSLSocketFactory {
        private final javax.net.ssl.SSLSocketFactory base;

        LegacyTLSFactory(javax.net.ssl.SSLSocketFactory base) {
            this.base = base;
        }

        private Socket tune(Socket s) {
            if (s instanceof javax.net.ssl.SSLSocket) {
                javax.net.ssl.SSLSocket ssl = (javax.net.ssl.SSLSocket) s;
                java.util.List<String> protocols = new java.util.ArrayList<String>();
                for (String p : ssl.getSupportedProtocols()) {
                    if (!p.toUpperCase(java.util.Locale.US).contains("SSL")) protocols.add(p);
                }
                ssl.setEnabledProtocols(protocols.toArray(new String[protocols.size()]));
            }
            return s;
        }

        @Override
        public String[] getDefaultCipherSuites() {
            return base.getDefaultCipherSuites();
        }

        @Override
        public String[] getSupportedCipherSuites() {
            return base.getSupportedCipherSuites();
        }

        @Override
        public Socket createSocket(Socket s, String host, int port, boolean autoClose) throws java.io.IOException {
            return tune(base.createSocket(s, host, port, autoClose));
        }

        @Override
        public Socket createSocket(String host, int port) throws java.io.IOException {
            return tune(base.createSocket(host, port));
        }

        @Override
        public Socket createSocket(String host, int port, java.net.InetAddress localHost, int localPort) throws java.io.IOException {
            return tune(base.createSocket(host, port, localHost, localPort));
        }

        @Override
        public Socket createSocket(java.net.InetAddress host, int port) throws java.io.IOException {
            return tune(base.createSocket(host, port));
        }

        @Override
        public Socket createSocket(java.net.InetAddress address, int port, java.net.InetAddress localAddress, int localPort) throws java.io.IOException {
            return tune(base.createSocket(address, port, localAddress, localPort));
        }
    }

    private static String text(String url, String method, byte[] body, Map<String, String> headers) {
        long t0 = System.currentTimeMillis();
        HttpURLConnection conn = null;
        try {
            conn = open(url);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestMethod(method);
            if (headers != null) {
                for (Map.Entry<String, String> h : headers.entrySet()) {
                    conn.setRequestProperty(h.getKey(), h.getValue());
                }
            }
            if (body != null && body.length > 0) {
                conn.setDoOutput(true);
                conn.getOutputStream().write(body);
            }
            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            if (in != null) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > 33554432) break;
                }
                in.close();
            }
            String result = new String(out.toByteArray(), StandardCharsets.UTF_8);
            fileLog("http " + method + " " + url.substring(0, Math.min(120, url.length()))
                    + " -> " + code + " len=" + result.length()
                    + " cost=" + (System.currentTimeMillis() - t0) + "ms");
            if (code >= 400) throw new RuntimeException("http " + code);
            return result;
        } catch (Exception e) {
            fileLog("http FAIL " + method + " " + url.substring(0, Math.min(120, url.length()))
                    + " : " + e.getClass().getSimpleName() + " " + e.getMessage());
            throw new RuntimeException(e.getMessage(), e);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // ============================ 搜索（签名 GET） ============================

    private static String enc(String v) {
        try {
            return URLEncoder.encode(v, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return v;
        }
    }

    /** 搜索 query（probe common_q 顺序 1:1，签名绑定 query 字节序，勿调整顺序） */
    private static String searchQuery(String keyword, int page, JSONObject dev) {
        return "iid=" + dev.optString("install_id")
                + "&device_id=" + dev.optString("device_id")
                + "&ac=wifi&channel=xiaomi_1967_64&aid=1967&app_name=novelapp"
                + "&version_code=65132&version_name=6.5.1.32&device_platform=android&os=android&ssmix=a"
                + "&device_type=FRD-AL10&device_brand=honor&language=zh&os_api=28&os_version=9"
                + "&manifest_version_code=65132&resolution=1080*1920&dpi=480&update_version_code=65132"
                + "&cdid=" + dev.optString("cdid")
                + "&query=" + enc(keyword)
                + "&offset=" + ((page - 1) * PAGE_SIZE)
                + "&count=" + PAGE_SIZE
                + "&search_source=0";
    }

    private static final class Series {
        final String id, name, cover, intro, badge, tags;

        Series(String id, String name, String cover, String intro, String badge, String tags) {
            this.id = id;
            this.name = name;
            this.cover = cover;
            this.intro = intro;
            this.badge = badge;
            this.tags = tags;
        }
    }

    private static boolean valid(String id, String title) {
        return id.matches("[0-9]{1,30}") && !title.trim().isEmpty();
    }

    /** video_data 条目 → Series（短剧卡片字段：series_id/video_detail{series_*}） */
    private static Series cardOf(JSONObject vd) {
        JSONObject d = vd.optJSONObject("video_detail");
        if (d == null) d = vd;
        String id = d.optString("series_id", vd.optString("series_id", ""));
        String name = d.optString("series_title", d.optString("title", ""));
        int count = d.optInt("episode_cnt", vd.optInt("episode_cnt", 0));
        String badge = d.optString("episode_right_text", "");
        if (badge.isEmpty() && count > 0) badge = "全" + count + "集";
        long play = d.optLong("series_play_cnt", vd.optLong("play_cnt", 0));
        if (play > 0 && badge.isEmpty()) badge = play > 100000000 ? "播放过亿" : play / 10000 + "万播放";
        String cover = d.optString("series_cover", vd.optString("cover", ""));
        String intro = d.optString("series_intro", vd.optString("video_desc", ""));
        if (!valid(id, name)) return null;
        return new Series(id, name.trim(), cover, intro, badge, "");
    }

    /** 搜索响应 → Series 列表（search_tabs[].data[].video_data[] + novel_aggregation_card_items） */
    private static List<Series> parseSearch(String resp) {
        List<Series> out = new ArrayList<>();
        try {
            JSONObject j = new JSONObject(resp);
            JSONArray tabs = j.optJSONArray("search_tabs");
            if (tabs == null) {
                fileLog("parseSearch: search_tabs missing, topKeys=" + keysOf(j));
                return out;
            }
            for (int t = 0; t < tabs.length(); t++) {
                JSONObject tab = tabs.optJSONObject(t);
                if (tab == null) continue;
                JSONArray cells = tab.optJSONArray("data");
                if (cells == null) continue;
                for (int c = 0; c < cells.length(); c++) {
                    JSONObject cell = cells.optJSONObject(c);
                    if (cell == null) continue;
                    JSONArray vds = cell.optJSONArray("video_data");
                    if (vds != null) {
                        for (int v = 0; v < vds.length(); v++) {
                            JSONObject vd = vds.optJSONObject(v);
                            if (vd == null) continue;
                            Series s = cardOf(vd);
                            if (s != null) out.add(s);
                        }
                    }
                    JSONArray aggs = cell.optJSONArray("novel_aggregation_card_items");
                    if (aggs != null) {
                        for (int a = 0; a < aggs.length(); a++) {
                            JSONObject item = aggs.optJSONObject(a);
                            if (item == null) continue;
                            JSONObject vd = item.optJSONObject("video_data");
                            if (vd == null) continue;
                            Series s = cardOf(vd);
                            if (s != null) out.add(s);
                        }
                    }
                }
            }
        } catch (Exception e) {
            fileLog("parseSearch FAIL : " + e);
        }
        // series_id 去重
        List<Series> distinct = new ArrayList<>();
        for (Series s : out) {
            boolean dup = false;
            for (Series d : distinct) if (d.id.equals(s.id)) { dup = true; break; }
            if (!dup) distinct.add(s);
        }
        return distinct;
    }

    private static String keysOf(JSONObject o) {
        if (o == null) return "(null)";
        StringBuilder sb = new StringBuilder();
        java.util.Iterator<String> it = o.keys();
        while (it.hasNext()) {
            if (sb.length() > 0) sb.append(',');
            sb.append(it.next());
        }
        return sb.toString();
    }

    /** App 端搜索一页（签名 GET，失败上抛由调用方兜底） */
    private List<Series> appSearchPage(String keyword, int page) {
        JSONObject dev = device();
        String query = searchQuery(keyword, page, dev);
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("User-Agent", SEARCH_UA);
        headers.put("Accept-Language", "zh-CN,zh;q=0.9");
        headers.putAll(playerHeaders(query, null, System.currentTimeMillis() / 1000));
        String resp = text(SEARCH_API + "?" + query, "GET", null, headers);
        List<Series> items = parseSearch(resp);
        fileLog("appSearchPage kw=[" + keyword + "] page=" + page + " items=" + items.size());
        return items;
    }

    // ============================ 详情（签名 POST，全量剧集） ============================

    private static String detailQuery(JSONObject dev) {
        return "iid=" + dev.optString("install_id")
                + "&device_id=" + dev.optString("device_id")
                + "&ac=wifi&channel=update_64&aid=8662&app_name=novelread"
                + "&version_code=71332&version_name=7.1.3.32&device_platform=android&os=android&ssmix=a"
                + "&device_type=25053RT47C&device_brand=Redmi&language=zh&os_api=36&os_version=16"
                + "&manifest_version_code=71332&resolution=1280*2772&dpi=520&update_version_code=71332"
                + "&host_abi=arm64-v8a&dragon_device_type=phone&pv_player=71332&compliance_status=0"
                + "&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0";
    }

    /** video_detail：返回 {eps:[{vid,vid_index,title}], vd:video_data顶层}，eps 按 vid_index 升序 */
    private static JSONObject detailAll(String seriesId) {
        try {
            JSONObject dev = device();
            String query = detailQuery(dev);
            JSONObject bodyObj = new JSONObject();
            bodyObj.put("series_id", seriesId);
            JSONObject biz = new JSONObject();
            biz.put("device_level", 3);
            biz.put("need_all_video_definition", true);
            biz.put("need_mp4_align", false);
            biz.put("source", 5);
            biz.put("use_os_player", false);
            biz.put("video_id_type", 1);
            bodyObj.put("biz_param", biz);
            byte[] body = bodyObj.toString().getBytes(StandardCharsets.UTF_8);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("User-Agent", DETAIL_UA);
            headers.put("Accept", "application/json; charset=utf-8,application/x-protobuf");
            headers.put("Content-Type", "application/json");
            headers.put("x-xs-from-web", "0");
            headers.put("sdk-version", "2");
            headers.put("Accept-Language", "zh-CN,zh;q=0.9");
            headers.putAll(playerHeaders(query, body, System.currentTimeMillis() / 1000));
            String resp = text(DETAIL_API + "?" + query, "POST", body, headers);
            JSONObject j = new JSONObject(resp);
            if (j.optInt("code", -1) != 0) {
                throw new RuntimeException("detail code=" + j.optInt("code") + " " + j.optString("message"));
            }
            JSONObject data = j.optJSONObject("data");
            JSONObject vd = data == null ? null : data.optJSONObject("video_data");
            JSONArray list = vd == null ? null : vd.optJSONArray("video_list");
            List<JSONObject> eps = new ArrayList<>();
            if (list != null) {
                for (int i = 0; i < list.length(); i++) {
                    JSONObject ep = list.optJSONObject(i);
                    if (ep != null && ep.optString("vid", "").matches("\\d+")) eps.add(ep);
                }
            }
            // vid_index 升序
            java.util.Collections.sort(eps, new java.util.Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject a, JSONObject b) {
                    return Long.compare(a.optLong("vid_index"), b.optLong("vid_index"));
                }
            });
            fileLog("detailAll sid=" + seriesId + " eps=" + eps.size()
                    + " title=" + (vd == null ? "?" : vd.optString("series_title", "")));
            JSONObject out = new JSONObject();
            JSONArray epArr = new JSONArray();
            for (JSONObject ep : eps) epArr.put(ep);
            out.put("eps", epArr);
            out.put("vd", vd == null ? new JSONObject() : vd);
            return out;
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("详情获取失败: " + e.getMessage(), e);
        }
    }

    // ============================ 取流（签名 POST + spade CENC 解密，红果蓝本同构） ============================
    // 实测（2026-10-29）：免签请求空 body；551 签名请求服务端只给 spade_a 加密档（CENC）。
    // 播放链路移植红果 Guoguoduanju：spade_a → deriveKey → moov 索引 → 逐样本 AES-CTR → proxy 分段解密。

    private static final class StreamInfo {
        final String url, quality;
        final byte[] key; // null = 明文

        StreamInfo(String url, byte[] key, String quality) {
            this.url = url;
            this.key = key;
            this.quality = quality;
        }
    }

    /** video_model 响应 → 选定档（spade_a 空优先=免解密，bytevc2 排除，vwidth 高分优先） */
    private static StreamInfo pickStream(String resp) {
        try {
            JSONObject j = new JSONObject(resp);
            int code = j.optInt("code", j.optInt("Code", -1));
            if (code != 0) throw new RuntimeException("stream code=" + code + " " + j.optString("message"));
            JSONObject data = j.optJSONObject("data");
            if (data == null) throw new RuntimeException("stream data missing");
            // 结构 A：data[vid].video_model（嵌套）；结构 B：data.video_model 平铺——两者兼容
            Object vmRaw = null;
            java.util.Iterator<String> it = data.keys();
            while (it.hasNext()) {
                String mk = it.next();
                JSONObject ent = data.optJSONObject(mk);
                if (ent == null) continue;
                if (ent.has("video_model")) {
                    vmRaw = ent.opt("video_model");
                    break;
                }
            }
            if (vmRaw == null) vmRaw = data.opt("video_model");
            if (vmRaw == null) throw new RuntimeException("video_model 缺失");
            JSONObject vm;
            if (vmRaw instanceof String) {
                try {
                    vm = new JSONObject((String) vmRaw);
                } catch (Exception e) {
                    throw new RuntimeException("video_model 字符串解析失败");
                }
            } else if (vmRaw instanceof JSONObject) {
                vm = (JSONObject) vmRaw;
            } else {
                throw new RuntimeException("video_model 类型异常");
            }
            Object vl = vm.opt("video_list");
            JSONObject best = null;
            JSONObject bestMeta = null;
            int bestScore = -1;
            int total = 0;
                if (vl instanceof JSONObject) {
                    JSONObject vlm = (JSONObject) vl;
                    java.util.Iterator<String> kit = vlm.keys();
                    while (kit.hasNext()) {
                        JSONObject q = vlm.optJSONObject(kit.next());
                        if (q == null) continue;
                        total++;
                        JSONObject meta = metaOf(q);
                        // 排除 bytevc2/bvc2（壳侧播放器兼容性），其余按宽高分；spade_a 加密档照收（走 CENC 解密）
                        String codec = meta.optString("codec_type", "");
                        if (codec.contains("bytevc2") || codec.contains("bvc2")) continue;
                        if (q.optString("main_url", "").isEmpty()) continue;
                        int score = meta.optInt("vwidth", 0) * 100 + meta.optInt("bitrate", 0) / 1000;
                        if (score > bestScore) {
                            bestScore = score;
                            best = q;
                            bestMeta = meta;
                        }
                    }
                } else if (vl instanceof JSONArray) {
                    JSONArray vla = (JSONArray) vl;
                    total = vla.length();
                    for (int i = 0; i < vla.length(); i++) {
                        JSONObject q = vla.optJSONObject(i);
                        if (q == null) continue;
                        JSONObject meta = metaOf(q);
                        String codec = meta.optString("codec_type", "");
                        if (codec.contains("bytevc2") || codec.contains("bvc2")) continue;
                        if (q.optString("main_url", "").isEmpty()) continue;
                        int score = meta.optInt("vwidth", 0) * 100 + meta.optInt("bitrate", 0) / 1000;
                        if (score > bestScore) {
                            bestScore = score;
                            best = q;
                            bestMeta = meta;
                        }
                    }
                }
            if (best != null) {
                // 2026-11-24 preload-v5 响应的 main_url 为明文 https（旧 v1 接口才是 base64 编码）；
                // 非 http 开头才走 base64 解码（URL-safe 归一化：preload 旧形态 main_url 含 -/_ 缺 padding）
                String muRaw = best.optString("main_url");
                String url;
                if (muRaw.startsWith("http")) {
                    url = cleanUrl(muRaw.trim());
                } else {
                    String mu = muRaw.replace('-', '+').replace('_', '/');
                    url = cleanUrl(new String(Base64.decode(mu, Base64.DEFAULT), StandardCharsets.UTF_8).trim());
                }
                if (!url.startsWith("http")) throw new RuntimeException("main_url 解码异常");
                String def = qualityText(bestMeta);
                // 2026-11-24 修正：preload-v5 档位是 CENC 加密（encrypt_info.encrypt=true），
                // spade_a 在 encrypt_info 子对象（旧 v1 在档位顶层）——此前读顶层为空导致
                // key=null 透传加密字节，真机播放器解码失败反复重试（“切集”根因）。
                String spade = spadeOf(best);
                fileLog("pickStream 档数=" + total + " 选=" + def
                        + " vwidth=" + bestMeta.optInt("vwidth", 0)
                        + " codec=" + bestMeta.optString("codec_type", "")
                        + " spade=" + (spade.isEmpty() ? "无" : "有"));
                byte[] key = null;
                if (!spade.isEmpty()) {
                    key = deriveKey(spade);
                }
                return new StreamInfo(url, key, def);
            }
            throw new RuntimeException("video_model 无可播放档位");
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("取流解析失败: " + e.getMessage(), e);
        }
    }

    // ============================ v5 播放签名（2026-11-24 移植，GPL-3.0） ============================
    // 上游 2026-11-23 起对 novelapp 侧旧 551 Argus 签名 POST video_model/v1 静默丢弃
    // （200/0B 五连，2026-11-24 桌面实测，与红果蓝图 ff4d1d2 同型）；novelapp 只放行
    // 「POST preload + v5 签名」形态（2026-11-24 探针实测：reading.snssdk.com preload
    // 三版本全通 18648+B code=0，GET video_tab 全空）。
    // v5 协议常量与算法为字节 novel SDK 级（novelread/novelapp 通用）：与青果
    // Qingguoduanju.java 已验证实现 1:1 同源，蓝本 kotlin-tv/core {Signer,V5Constants,AesV3}.kt
    // （N3urda/hongguoTV 6672b55，GPL-3.0-only）；field21=312 为 2026-11-24 蓝图 dcbda1f 定位。

    private static final byte[] V5_MAGIC = hexOf("2d4b4fca49750d433fb5ae2c226dcc56");
    /** v5 helios/medusa license（SDK 级，novelapp 实测与 novelread 同值）。 */
    private static final String V5_LICENSE = "646637794";
    /**
     * v5 签名 wire field 21（312；旧 377 判无效签名返回 200/0B——2026-11-23 红果全量
     * 空响应根因，蓝图 dcbda1f 2026-11-24 定位，novelapp 同款验证通过）。
     */
    private static final int V5_FIELD21 = 312;
    private static final byte[] V5_SIGN_KEY = hexOf(
            "b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d");
    private static final byte[] V5_SBOX = hexOf(
            "53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d"
            + "f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a"
            + "80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d"
            + "d12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912"
            + "38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65"
            + "b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe"
            + "1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8"
            + "94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc"
            + "d759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d"
            + "e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e"
            + "47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28"
            + "8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5"
            + "d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9"
            + "1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f"
            + "d830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168"
            + "1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e");
    /** v5 preload 形态 UA（2026-11-24 探针实测命中组合：novelapp 7.72 版本 UA）。 */
    private static final String V5_UA =
            "com.dragon.read/7727526 (Linux; U; Android 13; zh_CN; MI 12; Build/SKQ1.211006.001;tt-ok/3.12.13.20)";
    /** v5 medusa 明文内嵌「进程 nonce」与「进程启动时间」（进程生命周期稳定，蓝图 Signer 构造器语义）。 */
    private static final Random V5_RAND = new Random();
    private static final String V5_PROCESS_NONCE = Base64.encodeToString(randomBytes(18),
            Base64.NO_WRAP | Base64.URL_SAFE).replace("=", "");
    private static final long V5_PROCESS_STARTED = System.currentTimeMillis();

    /** v5 preload 端点（2026-11-24 novelapp 探针实测唯一可用形态；换 fqnovel 网关未验证）。 */
    private static final String V5_PRELOAD_URL =
            "https://reading.snssdk.com/novel/player/multi_video_model/preload/v1";

    private static byte[] randomBytes(int len) {
        byte[] out = new byte[len];
        new Random().nextBytes(out);
        return out;
    }

    /** 区间异或（蓝图 xor(copyOfRange(...)) 口径）。 */
    private static byte[] xorOf(byte[] a, int at, int len, byte[] b) {
        byte[] out = new byte[len];
        for (int i = 0; i < len; i++) out[i] = (byte) (u(a[at + i]) ^ u(b[i % b.length]));
        return out;
    }

    private static byte[] digest(String algo, byte[] data) {
        try {
            return MessageDigest.getInstance(algo).digest(data);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static byte[] le32(int v) {
        return new byte[]{(byte) v, (byte) (v >>> 8), (byte) (v >>> 16), (byte) (v >>> 24)};
    }

    private static byte[] be32(int v) {
        return new byte[]{(byte) (v >>> 24), (byte) (v >>> 16), (byte) (v >>> 8), (byte) v};
    }

    private static int i32be(byte[] d, int at) {
        return (u(d[at]) << 24) | (u(d[at + 1]) << 16) | (u(d[at + 2]) << 8) | u(d[at + 3]);
    }

    private static long i64le(byte[] d, int at) {
        long out = 0;
        for (int i = 7; i >= 0; i--) out = (out << 8) | (d[at + i] & 255L);
        return out;
    }

    private static byte[] le64Of(long v) {
        byte[] out = new byte[8];
        for (int i = 0; i < 8; i++) out[i] = (byte) (v >>> (8 * i));
        return out;
    }

    private static int rol32(int v, int n) {
        return Integer.rotateLeft(v, n);
    }

    private static int ror32(int v, int n) {
        return Integer.rotateRight(v, n);
    }

    // ---- encode-only protobuf（蓝本 ProtoBuf.kt：varint 一律截断为无符号 32 位） ----

    private static void pbRawVarint(ByteArrayOutputStream out, long v) {
        long n = v & 0xffffffffL;
        while (n >= 128) {
            out.write((int) ((n & 127) | 128));
            n >>>= 7;
        }
        out.write((int) n);
    }

    private static void pbFieldVarint(ByteArrayOutputStream out, int idx, long value) {
        pbRawVarint(out, ((long) idx) << 3);
        pbRawVarint(out, value);
    }

    private static void pbFieldBytes(ByteArrayOutputStream out, int idx, byte[] data) {
        pbRawVarint(out, (((long) idx) << 3) | 2);
        pbRawVarint(out, data.length);
        out.write(data, 0, data.length);
    }

    private static byte[] protoFieldSint(long idx, long value) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        pbFieldVarint(out, (int) idx, value < 0 ? -value * 2 - 1 : value * 2);
        return out.toByteArray();
    }

    private static byte[] protoFieldStr(long idx, String value) {
        return protoFieldBytes(idx, value.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] protoFieldBytes(long idx, byte[] data) {
        if (data == null || data.length == 0) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        pbFieldBytes(out, (int) idx, data);
        return out.toByteArray();
    }

    private static byte[] proto(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) out.write(p, 0, p.length);
        return out.toByteArray();
    }

    // ---- 签名分支与 hashF13（蓝图 Signer.branch/hashF13 mobileV5 口径 1:1） ----

    private static int getIv(int initial, byte[] data) {
        int value = initial;
        for (int i = 0; i < data.length; i++) {
            value = (i & 1) == 0
                    ? (value >>> 4) ^ value ^ (value << 6) ^ u(data[i])
                    : ~((value >>> 7) ^ value ^ (u(data[i]) | (value << 12)));
        }
        return value;
    }

    private static int ivOf(byte[] querySm3, byte[] bodyMd5, int ts) {
        return getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), le32(ts));
    }

    /**
     * v5 签名分支判定（iv&15 必须等于 12 才命中；票据抖动上限 1023 次，蓝图 signPlayback）。
     */
    static int branchOfV5(String query, byte[] body, int ts) {
        byte[] bodyMd5 = body == null || body.length == 0 ? new byte[16] : digest("MD5", body);
        return (ivOf(sm3(query.getBytes(StandardCharsets.UTF_8)), bodyMd5, ts) & 15) == 12 ? 0 : 1;
    }

    private static int sumMd5(byte[] d) {
        int check = 0x20220420;
        for (int i = 0; i < 12; i++) {
            int temp = (check >>> ((i & 1) == 0 ? 3 : 5)) ^ check;
            check = (i & 1) == 0 ? (u(d[i]) ^ (check << 7)) : ~(u(d[i]) | (check << 11));
            check ^= temp;
        }
        return (check | 4) ^ 0x1000000;
    }

    /** 蓝图 VendorConstants.hashTable（hashF13 tt 查表，64 项，2026-11-24 移植）。 */
    private static final int[] V5_HASH_TABLE = {
            0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
            0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
            0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
            0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
            0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
            0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
            0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
            0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586
    };

    /**
     * v5 签名 hashF13（蓝图 Signer.hashF13 mobileV5 分支 1:1）：分支必须命中 iv&15==12；
     * ivV1 固定 0x9d4a97c2（旧协议为 6 组查表）；chosen 固定 {96,1,3,4,0,6,5,2,0,7,7}；
     * 末尾校验和 or 0x20（旧协议无此标志）。
     */
    static byte[] hashF13v5(byte[] querySm3, byte[] bodyMd5, int ts) {
        int iv = ivOf(querySm3, bodyMd5, ts);
        if ((iv & 15) != 12) throw new IllegalStateException("v5 hashF13 branch != 12: " + (iv & 15));
        int ivV1 = (int) 0x9d4a97c2L;
        int count = ivV1 + ts;
        int[] tt = new int[64];
        for (int i = 0; i < 64; i++) tt[i] = ror32(V5_HASH_TABLE[i], (count + 1) & 255);
        int shift = (count + 2) & 7;
        int[] seed = {0xfa, 0x45, 0x61, 0xd7};
        byte[] pad = new byte[4];
        for (int i = 0; i < 4; i++) pad[i] = (byte) (((seed[i] | (seed[i] << 8)) >> shift) & 255);
        byte[] data = concat(concat(querySm3, bodyMd5), concat(concat(le32(ts), pad), hexOf("00000000000001a0")));
        int[] di = new int[128];
        for (int i = 0; i < 16; i++) di[i] = i32be(data, i * 4);
        for (int i = 0; i < 112; i++) {
            int x = di[i + 1];
            int y = di[i + 14];
            int r1 = rol32(x, 14) ^ rol32(x, 25) ^ (x >>> 3);
            int r2 = rol32(y, 13) ^ rol32(y, 15) ^ (y >>> 10);
            di[16 + i] = di[i] + di[i + 9] + r1 + r2;
        }
        int[] init = {0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f,
                984304912, (int) 3005047866L, (int) 2874125293L, (int) 2152413264L};
        for (int i = 0; i < 8; i++) init[i] = ror32(init[i], count);
        int[] d = init.clone();
        int[] chosen = {96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7};
        for (int i = 0; i < chosen[0]; i++) {
            int base = ivV1 + i;
            int n1 = ((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]];
            int n2 = rol32(d[chosen[1]], 26) ^ rol32(d[chosen[1]], 21) ^ rol32(d[chosen[1]], 7);
            int n4 = di[base & 127] + n1 + n2 + tt[base & 63] + d[chosen[5]];
            int n5 = rol32(d[chosen[2]], 30) ^ rol32(d[chosen[2]], 19) ^ rol32(d[chosen[2]], 10);
            int n6 = (d[chosen[2]] & d[chosen[6]]) | ((d[chosen[2]] | d[chosen[6]]) & d[chosen[7]]);
            int old = d[chosen[9]];
            int last = d[7];
            for (int k = 7; k > 0; k--) d[k] = d[k - 1];
            d[0] = last;
            d[chosen[10]] = n5 + n6 + n4;
            d[chosen[8]] = old + n4;
        }
        byte[] ret = new byte[32];
        for (int i = 0; i < 8; i++) System.arraycopy(be32(d[i] + init[i]), 0, ret, i * 4, 4);
        byte[] folded = new byte[16];
        for (int i = 0; i < 16; i++) folded[i] = (byte) (ret[i] ^ ret[i + 16]);
        return concat(folded, le32(sumMd5(folded) | 0x20));
    }

    // ---- x-helios（蓝本 cjs helios 1:1，long 数学；v5 license + aid 参数化） ----

    /** v5 helios（2026-11-24 蓝图 Signer.helios mobileV5 口径；明文 ts-license-aid）。 */
    static String heliosV5(int ts, String aid) {
        int random = (int) (long) (V5_RAND.nextDouble() * 4294967296.0);
        byte[] md5hex = hexOf(digest("MD5", concat(le32(random), aid.getBytes(StandardCharsets.UTF_8))))
                .getBytes(StandardCharsets.US_ASCII);
        long w0 = i64le(md5hex, 0);
        long w1 = i64le(md5hex, 8);
        java.util.ArrayDeque<Long> queue = new java.util.ArrayDeque<>();
        queue.add(i64le(md5hex, 16));
        queue.add(i64le(md5hex, 24));
        java.util.List<Long> table = new ArrayList<>();
        table.add(w0);
        long b0 = w0;
        long b8 = w1;
        for (int i = 0; i < 34; i++) {
            long x8 = Long.rotateRight(b8, 8) + b0;
            x8 ^= i;
            queue.add(x8);
            x8 ^= Long.rotateRight(b0, 61);
            table.add(x8);
            b0 = x8;
            b8 = queue.poll();
        }
        byte[] text = (ts + "-" + V5_LICENSE + "-" + aid).getBytes(StandardCharsets.UTF_8);
        int padding = 16 - (text.length % 16);
        byte[] padded = new byte[text.length + padding];
        Arrays.fill(padded, (byte) padding);
        System.arraycopy(text, 0, padded, 0, text.length);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(le32(random), 0, 4);
        for (int at = 0; at < padded.length; at += 16) {
            long a = i64le(padded, at);
            long b = i64le(padded, at + 8);
            for (int i = 0; i < 34; i++) {
                b = table.get(i) ^ (a + Long.rotateRight(b, 8));
                a = b ^ Long.rotateRight(a, 61);
            }
            out.write(le64Of(a), 0, 8);
            out.write(le64Of(b), 0, 8);
        }
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
    }

    // ---- xmxor（medusa 明文加密前置变换，蓝本 cjs 1:1） ----

    private static byte[] xmxor(byte[] data, byte[] key) {
        int[] encoded = new int[data.length];
        for (int i = 0; i < data.length; i++) {
            int at = (i * 4) & 28;
            int d0 = u(key[at]);
            int d1 = u(key[at + 1]);
            int v = u(data[i]);
            int d2 = ((((v << 4) | (v >>> 4)) & 255) + d0);
            d2 = (~d2) ^ d1;
            d2 = (((d2 & 255) << 3) | ((d2 & 255) >>> 5)) & 255;
            d2 = (d2 + d1) & 255;
            d2 = (d2 ^ d0) & 255;
            encoded[data.length - i - 1] = (~d2) & 255;
        }
        int last = encoded[encoded.length - 1] ^ encoded[encoded.length - 2];
        int first = encoded[0];
        encoded[0] = ((~last) + first) & 255;
        encoded[1] = ((encoded[0] ^ encoded[encoded.length - 1] ^ 254) + encoded[1]) & 255;
        encoded[2] = (encoded[2] + ((last - first)
                ^ (((encoded[1] << 3) | (encoded[1] >>> 5)) & 255) ^ 2)) & 255;
        for (int i = 0; i < encoded.length - 4; i++) {
            int temp = (((encoded[i + 2] << 3) | (encoded[i + 2] >>> 5)) & 255)
                    ^ encoded[i + 1] ^ (i + 3);
            encoded[i + 3] = ((~temp) + encoded[i + 3]) & 255;
        }
        encoded[encoded.length - 1] ^= encoded[encoded.length - 2];
        int sum = 0;
        for (int i = 0; i < encoded.length - 1; i++) sum += encoded[i + 1];
        encoded[0] = ((encoded[0] ^ encoded[1]) + sum) & 255;
        byte[] out = new byte[encoded.length];
        for (int i = 0; i < out.length; i++) out[i] = (byte) encoded[i];
        return out;
    }

    /** v5 AES 变体（v04.10.03 协议专用；蓝图 AesV3 v5 分支 1:1——box/con/order/init/wire/compact 全 v5 表）。 */
    private static final class AesV3V5 {
        private final int wordSize;
        private final byte[] box;
        private final int[] con;
        private final int[] order;
        private final int init;
        private final int[][] keys;

        AesV3V5(byte[] key, int khronos) {
            wordSize = khronos & 3;
            box = Arrays.copyOfRange(V5_SBOX, wordSize * 256, (wordSize + 1) * 256);
            int[][] cons5 = {{2, 0, 3, 1}, {1, 3, 2, 0}, {3, 2, 1, 0}, {2, 3, 1, 0}};
            int[][] orders5 = {
                    {0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11},
                    {0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7},
                    {0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7},
                    {0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7},
            };
            con = cons5[wordSize];
            order = orders5[wordSize];
            int[] inits5 = {0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9};
            init = inits5[wordSize];
            byte[] initial = new byte[16];
            for (int i = 0; i < 4; i++) System.arraycopy(le32(init), 0, initial, i * 4, 4);
            byte[] expanded = new byte[48];
            for (int i = 0; i < 16; i++) expanded[i] = (byte) (initial[i] ^ key[i]);
            int rounds = 8;
            for (int i = 4; i < 12; i++) {
                int at = 4 * (i - 1);
                int a = u(expanded[at]);
                int b = u(expanded[at + 1]);
                int c = u(expanded[at + 2]);
                int d = u(expanded[at + 3]);
                if ((i & 3) == 0) {
                    int t = ((init >> (rounds & 24)) ^ box[b]) & 255;
                    b = box[c];
                    c = box[d];
                    d = box[a];
                    a = t;
                }
                rounds += 2;
                expanded[at + 4] = (byte) (a ^ expanded[at - 12]);
                expanded[at + 5] = (byte) (b ^ expanded[at - 11]);
                expanded[at + 6] = (byte) (c ^ expanded[at - 10]);
                expanded[at + 7] = (byte) (d ^ expanded[at - 9]);
            }
            keys = new int[12][4];
            for (int i = 0; i < 12; i++) {
                for (int k = 0; k < 4; k++) keys[i][k] = u(expanded[i * 4 + k]);
            }
        }

        private void addCon(int[][] rows, int base) {
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) rows[i][j] ^= keys[base + i][con[j]];
            }
        }

        private void add(int[][] rows, int base) {
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) rows[i][j] ^= keys[base + i][j];
            }
        }

        private void sub(int[][] rows) {
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) rows[i][j] = box[rows[i][j]] & 255;
            }
            int[][] old = new int[4][];
            for (int i = 0; i < 4; i++) old[i] = rows[i].clone();
            for (int i = 0; i < 4; i++) rows[i] = old[con[i]];
        }

        private void shift(int[][] rows) {
            int[] b = new int[16];
            for (int i = 0; i < 16; i++) b[i] = rows[i / 4][i % 4];
            for (int i = 0; i < 16; i++) rows[i / 4][i % 4] = b[order[i]];
        }

        private void shiftCon(int[][] rows) {
            int[][] old = new int[4][];
            for (int i = 0; i < 4; i++) old[i] = rows[i].clone();
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) rows[i][j] = old[i][con[j]];
            }
        }

        private int xt(int x) {
            return ((x << 1) ^ ((x & 128) != 0 ? 0x1b : 0)) & 255;
        }

        private void aesMix(int[][] rows) {
            for (int i = 0; i < 4; i++) {
                int t = rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i];
                int u0 = rows[0][i];
                rows[0][i] ^= t ^ xt(rows[0][i] ^ rows[1][i]);
                rows[1][i] ^= t ^ xt(rows[1][i] ^ rows[2][i]);
                rows[2][i] ^= t ^ xt(rows[2][i] ^ rows[3][i]);
                rows[3][i] ^= t ^ xt(rows[3][i] ^ u0);
            }
        }

        private byte[] block(byte[] value) {
            int[][] rows = new int[4][4];
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) rows[i][j] = u(value[i * 4 + j]);
            }
            addCon(rows, 0);
            for (int i = 1; i < 3; i++) {
                sub(rows);
                shift(rows);
                if (i == 1) {
                    shiftCon(rows);
                    aesMix(rows);
                }
                addCon(rows, i * 4);
            }
            add(rows, 4);
            byte[] out = new byte[16];
            for (int i = 0; i < 4; i++) {
                for (int j = 0; j < 4; j++) out[i * 4 + j] = (byte) rows[i][j];
            }
            return out;
        }

        byte[] encrypt(byte[] source, byte[] iv) {
            int[] wire = {6, 5, 3, 4, 2, 7, 1, 0};
            int[] compact = {1, 7, 3, 6, 2, 0, 4, 5};
            byte[] plaintext = new byte[32];
            for (int i = 0; i < 31; i++) {
                for (int j = 0; j < 8; j++) {
                    plaintext[i] = (byte) (u(plaintext[i])
                            | ((u(source[i * 8 + j]) >>> wire[j]) & 1) << compact[j]);
                }
            }
            plaintext[31] = 1;
            byte[] first = block(xorOf(plaintext, 0, 16, iv));
            byte[] key = concat(first, block(xorOf(plaintext, 16, 16, first)));
            byte[] out = source.clone();
            for (int i = 0; i < 31; i++) {
                for (int j = 0; j < 8; j++) {
                    int at = i * 8 + j;
                    out[at] = (byte) ((u(out[at]) & ~(1 << wire[j]))
                            | (((u(key[i]) >>> compact[j]) & 1) << wire[j]));
                }
            }
            return concat(new byte[]{key[31]}, out);
        }
    }

    /**
     * v5 medusa 签名（蓝图 Signer.medusaV5 口径 1:1）：message 骨架 v04.10.03 协议——
     * f1=V5_MAGIC、f2=5、f6=V5_LICENSE、f8="v04.10.03-ml-android"、f9=0x040a0300、
     * f21=V5_FIELD21(312)；设备身份明文（f4/f5/f23.deviceInfo）必须与 query 注册身份一致；
     * aid 参数化（novelapp=1967）；packed 首字节 0xca（旧协议 0x35），AES 外层密钥/IV 派生自
     * V5_SIGN_KEY 的 MD5 分段。
     */
    static String medusaV5(String url, byte[] body, int ts, Map<String, String> who) {
        String queryStr = url.substring(url.indexOf('?') + 1);
        byte[] querySm3 = sm3(queryStr.getBytes(StandardCharsets.UTF_8));
        byte[] bodyMd5 = body != null && body.length > 0 ? digest("MD5", body) : new byte[16];
        byte[] f13 = hashF13v5(querySm3, bodyMd5, ts);
        byte[] flags = new byte[8];
        String version = who.get("version_name");
        String aid = who.containsKey("aid") && who.get("aid") != null ? who.get("aid") : "8662";
        byte[] deviceInfo = proto(
                protoFieldSint(1, 1), protoFieldSint(2, 2), protoFieldStr(3, aid),
                protoFieldStr(4, who.get("device_id")), protoFieldStr(5, V5_PROCESS_NONCE),
                protoFieldStr(6, "!noperm!"), protoFieldStr(12, "Asia/Shanghai,8"),
                protoFieldStr(13, "zh_CN"), protoFieldStr(22, who.get("os_version")),
                protoFieldSint(25, V5_PROCESS_STARTED), protoFieldStr(30, who.get("device_type")),
                protoFieldStr(31, "HONOR"), protoFieldStr(32, who.get("device_type")),
                protoFieldStr(34, "HONOR"));
        byte[] env = proto(
                protoFieldStr(6, "v04.10.03.04-bugfix"), protoFieldStr(8, who.get("channel")),
                protoFieldBytes(12, deviceInfo), protoFieldStr(14, version));
        byte[] nested = proto(protoFieldSint(1, 1), protoFieldSint(2, 1),
                protoFieldSint(3, 1), protoFieldSint(5, 1));
        int messageRand = (int) (long) (V5_RAND.nextDouble() * 4294967296.0);
        byte[] message = proto(
                protoFieldBytes(1, V5_MAGIC),
                protoFieldSint(2, 5),
                protoFieldSint(3, messageRand & 0xFFFFFFFFL),
                protoFieldStr(4, aid),
                protoFieldStr(5, who.get("device_id")),
                protoFieldStr(6, V5_LICENSE),
                protoFieldStr(7, version),
                protoFieldStr(8, "v04.10.03-ml-android"),
                protoFieldSint(9, 0x040a0300),
                protoFieldBytes(10, flags),
                protoFieldSint(12, ts & 0xFFFFFFFFL),
                protoFieldBytes(13, f13),
                protoFieldBytes(14, Arrays.copyOf(querySm3, 6)),
                protoFieldBytes(15, nested),
                protoFieldSint(17, ts & 0xFFFFFFFFL),
                protoFieldStr(20, "none"),
                protoFieldSint(21, V5_FIELD21),
                protoFieldBytes(23, env),
                protoFieldStr(24, "{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":11,\"vpn\":0,"
                        + "\"kd\":0,\"dyn\":\"\",\"do\":1,\"tk\":true}"));
        int nonce = (int) (long) (V5_RAND.nextDouble() * 4294967296.0);
        byte[] hash = sm3(concat(concat(V5_SIGN_KEY, le32(nonce)), V5_SIGN_KEY));
        int high = (nonce >>> 16) & 255;
        int seedV = ~(((high << 11) | (nonce >>> 24)) ^ (high >>> 5) ^ high);
        byte[] seed = le32(seedV);
        byte[] transformed = concat(flags, xmxor(message, hash));
        for (int i = 0, j2 = transformed.length - 1; i < j2; i++, j2--) {
            byte t2 = transformed[i];
            transformed[i] = transformed[j2];
            transformed[j2] = t2;
        }
        for (int i = 0; i < transformed.length; i++) transformed[i] ^= seed[(~i) & 3];
        int check = 0x18000001 | ((u(querySm3[0]) & 63) << 14) | ((u(f13[0]) & 63) << 8);
        int xmRand = (int) (long) (V5_RAND.nextDouble() * 4294967296.0);
        byte[] packed = concat(new byte[]{(byte) 0xca},
                concat(le32(xmRand), concat(le32(check), concat(transformed,
                        new byte[]{(byte) ((nonce >>> 16) & 255), (byte) ((nonce >>> 24) & 255)}))));
        byte[] encrypted = new AesV3V5(digest("MD5", Arrays.copyOfRange(V5_SIGN_KEY, 0, 16)), ts)
                .encrypt(packed, digest("MD5", Arrays.copyOfRange(V5_SIGN_KEY, 16, 32)));
        byte[] prefix = concat(le32(5), V5_MAGIC);
        byte[] tsLe = le32(ts);
        for (int i = 0; i < prefix.length; i++) prefix[i] = (byte) (u(prefix[i]) ^ u(tsLe[i & 3]));
        byte[] tail = {(byte) (nonce & 255), (byte) ((nonce >>> 8) & 255), 0, 1};
        return Base64.encodeToString(concat(prefix, concat(tail, encrypted)), Base64.NO_WRAP);
    }

    /**
     * v5 preload 播放模型（2026-11-24 novelapp 探针实测唯一可用形态，正式移植）：
     * POST reading.snssdk.com/novel/player/multi_video_model/preload/v1，
     * 参数集 aid=1967/novelapp + 7.72.75.26(7727526) + MI 12 探针同款；
     * payload 手拼保序（dr_scene=preload + device_level=2 + video_platform=1024），
     * body gzip（Content-Encoding: gzip），x-ss-stub = gzip 后 MD5 大写。
     * 响应 data[vid]（expire_time + video_model），交 pickStream 兼容解析；失败返回 null。
     */
    private static String preloadModelV5(String vid) throws Exception {
        JSONObject dev = device();
        LinkedHashMap<String, String> values = new LinkedHashMap<>();
        values.put("aid", "1967");
        values.put("app_name", "novelapp");
        values.put("version_code", "7727526");
        values.put("version_name", "7.72.75.26");
        values.put("update_version_code", "7727526");
        values.put("manifest_version_code", "7727526");
        values.put("os", "android");
        values.put("ssmix", "a");
        values.put("channel", "xiaomi_1967_64");
        values.put("device_platform", "android");
        values.put("device_type", "MI 12");
        values.put("device_brand", "Xiaomi");
        values.put("os_version", "13");
        values.put("os_api", "29");
        values.put("ac", "wifi");
        values.put("language", "zh");
        values.put("host_abi", "arm64-v8a");
        values.put("iid", dev.optString("install_id"));
        values.put("cdid", dev.optString("cdid"));
        values.put("device_id", dev.optString("device_id"));
        String payload = "{\"biz_param\":{\"detail_page_version\":0,\"device_level\":2,"
                + "\"disable_digg_stat\":false,\"disable_video_relate_book\":false,"
                + "\"need_all_video_definition\":true,\"need_mp4_align\":false,"
                + "\"use_os_player\":false,\"use_server_dns\":false,\"video_platform\":1024},"
                + "\"mixed_video_id_map\":{\"1004\":[\"" + vid + "\"]},\"dr_scene\":\"preload\"}";
        ByteArrayOutputStream gzOut = new ByteArrayOutputStream();
        java.util.zip.GZIPOutputStream gz = new java.util.zip.GZIPOutputStream(gzOut);
        gz.write(payload.getBytes(StandardCharsets.UTF_8));
        gz.close();
        byte[] body = gzOut.toByteArray();
        int ts = (int) (System.currentTimeMillis() / 1000);
        String query = null;
        for (int offset = 0; offset <= 1023; offset++) {
            long ticket = System.currentTimeMillis() + offset;
            LinkedHashMap<String, String> vals = new LinkedHashMap<>(values);
            vals.put("_rticket", String.valueOf(ticket));
            String q = encodeQuery(vals);
            if (branchOfV5(q, body, ts) == 0) { query = q; break; }
        }
        if (query == null) throw new RuntimeException("v5 签名分支抖动失败（1024 次）");
        String url = V5_PRELOAD_URL + "?" + query;
        LinkedHashMap<String, String> headers = new LinkedHashMap<>();
        headers.put("x-khronos", String.valueOf(ts));
        headers.put("x-helios", heliosV5(ts, "1967"));
        headers.put("x-medusa", medusaV5(url, body, ts, values));
        headers.put("Content-Type", "application/json; charset=utf-8");
        StringBuilder stubSb = new StringBuilder();
        for (byte b : digest("MD5", body)) stubSb.append(String.format("%02X", b & 255));
        headers.put("x-ss-stub", stubSb.toString());
        headers.put("User-Agent", V5_UA);
        headers.put("Accept", "application/json");
        headers.put("Content-Encoding", "gzip");
        String respText = text(url, "POST", body, headers).trim();
        fileLog("preload-v5 respLen=" + respText.length());
        if (respText.isEmpty()) return null;
        JSONObject resp = new JSONObject(respText);
        if (!"0".equals(resp.optString("code", resp.optString("Code", "-1")))) return null;
        return respText;
    }

    /**
     * v5 单集播放形态 video-model-current（2026-11-28 蓝图 0.1.40 d859244 移植，GPL-3.0）：
     * POST reading.snssdk.com/novel/player/video_model/v1/，body={video_id,biz_param} gzip +
     * x-ss-stub（gzip 后 MD5 大写），参数集与 preload 相同（novelapp 7727526）。
     * 响应单集形态 data.video_model（校验 data.video_id 防串集），兼容批量形态 data[vid].video_model。
     * 失败/空体返回 null（调用方轮换下一形态）。
     */
    private static String videoModelCurrentV5(String vid) throws Exception {
        JSONObject dev = device();
        LinkedHashMap<String, String> values = new LinkedHashMap<String, String>();
        values.put("aid", "1967");
        values.put("app_name", "novelapp");
        values.put("version_code", "7727526");
        values.put("version_name", "7.72.75.26");
        values.put("update_version_code", "7727526");
        values.put("manifest_version_code", "7727526");
        values.put("os", "android");
        values.put("ssmix", "a");
        values.put("channel", "xiaomi_1967_64");
        values.put("device_platform", "android");
        values.put("device_type", "MI 12");
        values.put("device_brand", "Xiaomi");
        values.put("os_version", "13");
        values.put("os_api", "29");
        values.put("ac", "wifi");
        values.put("language", "zh");
        values.put("host_abi", "arm64-v8a");
        values.put("iid", dev.optString("install_id"));
        values.put("cdid", dev.optString("cdid"));
        values.put("device_id", dev.optString("device_id"));
        String payload = "{\"video_id\":\"" + vid + "\",\"biz_param\":{\"detail_page_version\":0,"
                + "\"device_level\":2,\"disable_digg_stat\":false,\"disable_video_relate_book\":false,"
                + "\"need_all_video_definition\":true,\"need_mp4_align\":false,"
                + "\"use_os_player\":false,\"use_server_dns\":false,\"video_platform\":1024}}";
        ByteArrayOutputStream gzOut = new ByteArrayOutputStream();
        java.util.zip.GZIPOutputStream gz = new java.util.zip.GZIPOutputStream(gzOut);
        gz.write(payload.getBytes(StandardCharsets.UTF_8));
        gz.close();
        byte[] body = gzOut.toByteArray();
        int ts = (int) (System.currentTimeMillis() / 1000);
        String query = null;
        for (int offset = 0; offset <= 1023; offset++) {
            long ticket = System.currentTimeMillis() + offset;
            LinkedHashMap<String, String> vals = new LinkedHashMap<String, String>(values);
            vals.put("_rticket", String.valueOf(ticket));
            String q = encodeQuery(vals);
            if (branchOfV5(q, body, ts) == 0) { query = q; break; }
        }
        if (query == null) throw new RuntimeException("v5 签名分支抖动失败（1024 次）");
        String url = V5_CURRENT_URL + "?" + query;
        LinkedHashMap<String, String> headers = new LinkedHashMap<String, String>();
        headers.put("x-khronos", String.valueOf(ts));
        headers.put("x-helios", heliosV5(ts, "1967"));
        headers.put("x-medusa", medusaV5(url, body, ts, values));
        headers.put("Content-Type", "application/json; charset=utf-8");
        StringBuilder stubSb = new StringBuilder();
        for (byte b : digest("MD5", body)) stubSb.append(String.format("%02X", b & 255));
        headers.put("x-ss-stub", stubSb.toString());
        headers.put("User-Agent", V5_UA);
        headers.put("Accept", "application/json");
        headers.put("Content-Encoding", "gzip");
        String respText = text(url, "POST", body, headers).trim();
        fileLog("current-v5 respLen=" + respText.length());
        if (respText.isEmpty()) return null;
        JSONObject root = new JSONObject(respText);
        int code = root.optInt("code", root.optInt("Code", -1));
        if (code != 0) {
            fileLog("current-v5 code=" + code);
            return null;
        }
        JSONObject data = root.optJSONObject("data");
        if (data == null) return null;
        // 蓝本校验：返回的剧集标识与请求不符直接判失败（防串集）
        String explicitId = data.optString("video_id");
        if (!explicitId.isEmpty() && !explicitId.equals(vid)) {
            fileLog("current-v5 剧集标识不符 vid=" + vid + " resp=" + explicitId);
            return null;
        }
        // 两种响应形态都出现过：data[vid].video_model（批量）与 data.video_model（单集，官方当前）
        String normalized = null;
        Object raw = data.opt("video_model");
        if (raw == null) {
            JSONObject row = data.optJSONObject(vid);
            if (row != null) raw = row.opt("video_model");
        }
        if (raw instanceof JSONObject) {
            normalized = ((JSONObject) raw).toString();
        } else if (raw instanceof String) {
            normalized = (String) raw;
        }
        if (normalized == null) return null;
        // pickStream 兼容两种外层结构（data[vid].video_model / data.video_model 平铺），统一回单集包
        return new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("video_model", normalized)).toString();
    }

    /**
     * App 目录接口分集兜底（2026-11-28 蓝图 0.1.41 83d6359 appDirectoryEpisodes 移植，GPL-3.0）：
     * GET /reading/bookapi/directory/all_items/v/?book_id=<series_id>，novelread 8662/74532
     * 参数集 + v5 签名（无 body GET，helios aid 用 values 里的 8662，蓝本 novelread 会话口径）。
     * 返回 data.item_data_list[].item_id（纯数字全集 vid）；失败返回空列表。
     */
    private static List<String> appDirectoryVids(String seriesId) {
        List<String> out = new ArrayList<String>();
        try {
            JSONObject dev = device();
            LinkedHashMap<String, String> values = new LinkedHashMap<String, String>();
            values.put("aid", "8662");
            values.put("app_name", "novelread");
            values.put("version_code", "74532");
            values.put("version_name", "7.4.5.32");
            values.put("channel", "update_64");
            values.put("device_platform", "android");
            values.put("device_type", "25053RT47C");
            values.put("device_brand", "Redmi");
            values.put("os_version", "16");
            values.put("os_api", "36");
            values.put("iid", dev.optString("install_id"));
            values.put("cdid", dev.optString("cdid"));
            values.put("device_id", dev.optString("device_id"));
            values.put("book_id", seriesId);
            // v5 medusa 的 hashF13 分支校验必须 =12：与播放形态同款走 _rticket 抖动
            int ts = (int) (System.currentTimeMillis() / 1000);
            String query = null;
            for (int offset = 0; offset <= 1023; offset++) {
                long ticket = System.currentTimeMillis() + offset;
                LinkedHashMap<String, String> vals = new LinkedHashMap<String, String>(values);
                vals.put("_rticket", String.valueOf(ticket));
                String q = encodeQuery(vals);
                if (branchOfV5(q, null, ts) == 0) { query = q; break; }
            }
            if (query == null) throw new RuntimeException("v5 签名分支抖动失败（1024 次）");
            String url = V5_DIRECTORY_URL + "?" + query;
            LinkedHashMap<String, String> headers = new LinkedHashMap<String, String>();
            headers.put("x-khronos", String.valueOf(ts));
            headers.put("x-helios", heliosV5(ts, "8662"));
            headers.put("x-medusa", medusaV5(url, null, ts, values));
            headers.put("Accept", "application/json");
            String respText = text(url, "GET", null, headers).trim();
            fileLog("directory respLen=" + respText.length());
            if (respText.isEmpty()) return out;
            JSONObject root = new JSONObject(respText);
            if (root.optInt("code", -1) != 0) return out;
            JSONObject data = root.optJSONObject("data");
            if (data == null) return out;
            JSONArray list = data.optJSONArray("item_data_list");
            if (list == null) return out;
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                String vid = item == null ? "" : item.optString("item_id", "");
                if (!vid.isEmpty()) out.add(vid);
            }
        } catch (Throwable t) {
            fileLog("directory FAIL sid=" + seriesId + " : " + t);
            out.clear();
        }
        return out;
    }

    /** encodeQuery（v5 抖动用；与西红柿既有 query 拼接口径一致：URLEncoder + 空格→%20）。 */
    private static String encodeQuery(Map<String, String> values) {
        StringBuilder sb = new StringBuilder();
        boolean first = true;
        try {
            for (Map.Entry<String, String> e : values.entrySet()) {
                if (!first) sb.append('&');
                first = false;
                sb.append(java.net.URLEncoder.encode(e.getKey(), "UTF-8").replace("+", "%20").replace("%7E", "~"))
                        .append('=')
                        .append(java.net.URLEncoder.encode(e.getValue(), "UTF-8").replace("+", "%20").replace("%7E", "~"));
            }
        } catch (java.io.UnsupportedEncodingException e) {
            throw new RuntimeException(e); // UTF-8 恒存在
        }
        return sb.toString();
    }

    private static StreamInfo stream(String vid) {
        try {
            Long at = STREAM_CACHE_AT.get(vid);
            StreamInfo cached = at == null ? null : STREAM_CACHE.get(vid);
            if (cached != null && System.currentTimeMillis() - at < STREAM_TTL) {
                return cached;
            }
            // ===== 形态轮换取流（2026-11-24 蓝图 41ba81c/dcbda1f「路径×签名」思路）=====
            // novelapp 侧 2026-11-24 探针实测：preload-v5 唯一可用（18648+B code=0），
            // 旧 551 Argus POST video_model/v1 全空体（与红果 11-23 同型）。
            // 2026-11-28 蓝图 0.1.40：官方当前客户端唯一实测可用形态切到 POST
            // /novel/player/video_model/v1/（单集 body），preload 系列再失效——current-v5 升首选。
            // 固定序：current-v5（首选）×2 → preload-v5 ×2 → v1-argus（旧 551 兜底）×2；
            // 总窗口 ~6s < 壳 15s 播放超时。上游若再现「形态反复切换」，对照
            // case/hongguoTV-tsukiyo ContentRepository 形态注释（带实测日期）增补形态。
            String resp = null;
            String usedShape = null;
            String[] shapes = {"current-v5", "preload-v5", "v1-argus"};
            for (String shape : shapes) {
                for (int attempt = 1; attempt <= 2 && resp == null; attempt++) {
                    if (attempt > 1) {
                        try {
                            Thread.sleep(700);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                    try {
                        if ("current-v5".equals(shape)) resp = videoModelCurrentV5(vid);
                        else if ("preload-v5".equals(shape)) resp = preloadModelV5(vid);
                        else resp = streamV1Argus(vid);
                        if (resp != null) fileLog(shape + " OK vid=" + vid);
                    } catch (Throwable t) {
                        fileLog(shape + " attempt#" + attempt + " FAIL: " + t);
                    }
                }
                if (resp != null) {
                    usedShape = shape;
                    break;
                }
                if ("v1-argus".equals(shape)) rotateDevice(); // 旧形态空响应重注册自愈（PR#30 节奏）
            }
            if (resp == null) {
                throw new RuntimeException("播放接口全部形态失败（preload-v5/v1-argus 已轮换；"
                        + "对照蓝图 case/hongguoTV-tsukiyo 形态注释排查上游口径）");
            }
            fileLog("stream shape=" + usedShape);
            StreamInfo si = pickStream(resp);
            STREAM_CACHE.put(vid, si);
            STREAM_CACHE_AT.put(vid, System.currentTimeMillis());
            fileLog("stream done vid=" + vid + " quality=" + si.quality
                    + " key=" + (si.key == null ? "none" : "spade"));
            return si;
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("取流失败: " + e.getMessage(), e);
        }
    }

    /**
     * 旧 551 Argus 签名 POST video_model/v1（遗留兜底形态，单次尝试，2026-11-24 从 stream() 抽取）：
     * 免签请求 2026-10-29 起空 body，551 签名口径自 2026-11-23 起也被静默丢弃（200/0B，
     * 与红果蓝图 ff4d1d2 同型）——仅作形态轮换兜底保留。返回原始响应 JSON（交 pickStream）。
     */
    private static String streamV1Argus(String vid) throws Exception {
        JSONObject bodyObj = new JSONObject();
        bodyObj.put("video_id", vid);
        bodyObj.put("content_type", 1004);
        JSONObject biz = new JSONObject();
        biz.put("detail_page_version", 0);
        biz.put("device_level", 3);
        biz.put("disable_digg_stat", false);
        biz.put("disable_video_relate_book", false);
        biz.put("from_video_id", "");
        biz.put("need_all_video_definition", true);
        biz.put("need_mp4_align", false);
        biz.put("source", 4);
        biz.put("use_os_player", false);
        biz.put("use_server_dns", false);
        biz.put("video_platform", 3);
        bodyObj.put("biz_param", biz);
        byte[] body = bodyObj.toString().getBytes(StandardCharsets.UTF_8);
        JSONObject dev = device();
        String query = "iid=" + dev.optString("install_id")
                + "&device_id=" + dev.optString("device_id")
                + "&aid=1967&app_name=novelapp&version_code=72132"
                + "&version_name=7.2.1.32&device_platform=android&device_brand=Xiaomi"
                + "&os_version=13&cdid=" + dev.optString("cdid")
                + "&_rticket=" + System.currentTimeMillis();
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("User-Agent", STREAM_UA);
        headers.put("Content-Type", "application/json; charset=utf-8");
        headers.put("Accept", "application/json; charset=utf-8,application/x-protobuf");
        headers.put("Accept-Encoding", "identity");
        headers.putAll(playerHeaders(query, body, System.currentTimeMillis() / 1000));
        String r = text(STREAM_API + "?" + query, "POST", body, headers).trim();
        fileLog("v1-argus respLen=" + r.length());
        if (r.isEmpty()) return null;
        return r;
    }

    // ============================ spade 解密 + 本地代理（红果 Guoguoduanju 1:1 移植） ============================

    private static final int SEG_SIZE = 1048576;       // proxy 分段 1MB
    private static final int HEADER_HINT = 8388608;    // moov 头部兜底抓取 8MB
    private static final long STREAM_TTL = 30L * 60 * 1000; // 取流数据 expire_time 约 28~54 分钟

    /** spade 密钥派生常量（蓝本 SPADE_CONST）。 */
    private static final String SPADE_CONST =
            "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58";

    /** 取流结果缓存：proxy 每 1MB 分段都回调，必须复用签名请求结果。 */
    private static final Map<String, StreamInfo> STREAM_CACHE =
            Collections.synchronizedMap(new LinkedHashMap<String, StreamInfo>(8, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, StreamInfo> eldest) {
                    return size() > 8;
                }
            });
    private static final Map<String, Long> STREAM_CACHE_AT = new HashMap<String, Long>();

    private static String cleanUrl(String v) {
        return v.replace("\\/", "/")
                .replaceAll("(?i)\\\\u002f", "/")
                .replace("\\u0026", "&")
                .replace("&amp;", "&");
    }

    /** 蓝本 qualityText：档位描述兜底链。 */
    /** 档位元信息视图：preload-v5 在 video_meta 子对象（旧 v1 在档位顶层）——2026-11-24 适配。 */
    private static JSONObject metaOf(JSONObject q) {
        JSONObject meta = q.optJSONObject("video_meta");
        return meta == null ? q : meta;
    }

    /** spade_a 密钥：preload-v5 在 encrypt_info 子对象（旧 v1 在档位顶层）——2026-11-24 适配。 */
    private static String spadeOf(JSONObject q) {
        String s = q.optString("spade_a", "");
        if (s.isEmpty()) {
            JSONObject ei = q.optJSONObject("encrypt_info");
            if (ei != null) s = ei.optString("spade_a", "");
        }
        return s;
    }

    private static String qualityText(JSONObject q) {
        String v = q.optString("quality_desc", "");
        if (v.isEmpty() || "0".equals(v)) v = q.optString("definition", "");
        if (v.isEmpty() || "0".equals(v)) v = String.valueOf(q.optInt("height", 0));
        if (v.isEmpty() || "0".equals(v)) v = String.valueOf(q.optInt("vheight", 0));
        if (v.isEmpty() || "0".equals(v)) v = String.valueOf(q.optInt("quality", 0));
        if (v.isEmpty() || "0".equals(v)) v = String.valueOf(q.optInt("vwidth", 0));
        if (v.isEmpty() || "0".equals(v)) {
            String gear = q.optString("gear_name", "");
            return gear.isEmpty() ? "HD" : gear; // 2026-11-24 preload-v5 档位字段极简，兜底显示
        }
        return v;
    }

    /** spade_a 密钥派生（蓝本 MediaCrypto.deriveKey）。 */
    private static byte[] deriveKey(String value) {
        byte[] raw = Base64.decode(value, Base64.DEFAULT);
        if (raw.length < 3) throw new RuntimeException("key too short");
        int length = Math.min(raw.length - (u(raw[0]) ^ u(raw[1]) ^ u(raw[2])) + 47, raw.length - 1);
        if (length < 33) throw new RuntimeException("key length " + length);
        byte[] work = Arrays.copyOfRange(raw, 1, 1 + length);
        int a = 85, b = 246;
        for (int i = 0; i < work.length; i++) {
            int old = u(work[i]);
            int previous = (i & 1) != 0 ? a : b;
            if ((i & 1) != 0) a = old;
            else b = old;
            work[i] = (byte) (-21 - Integer.bitCount(i) + (previous ^ old));
        }
        byte[] key = hexOf(new String(Arrays.copyOfRange(work, 1, 33), StandardCharsets.ISO_8859_1));
        if (key.length != 16) throw new RuntimeException("derived key size " + key.length);
        return key;
    }

    /** 多模式 AES（红果 aes：CBC/CTR 通用，NoPadding）。 */
    private static byte[] aesMode(boolean encrypt, byte[] key, byte[] iv, byte[] data, String mode) {
        try {
            Cipher cipher = Cipher.getInstance("AES/" + mode + "/NoPadding");
            cipher.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
                    new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
            return cipher.doFinal(data);
        } catch (Exception e) {
            throw new RuntimeException(e.getMessage(), e);
        }
    }

    /** 取 CDN 分段字节，total[0] 回填文件总长。 */
    private static byte[] range(String url, long start, long end, long[] total) {
        HttpURLConnection conn = null;
        try {
            conn = open(url);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", STREAM_UA);
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("Range", "bytes=" + start + "-" + end);
            int code = conn.getResponseCode();
            if (code >= 400) throw new RuntimeException("range http " + code);
            String cr = conn.getHeaderField("Content-Range");
            long tot = -1;
            if (cr != null) {
                int slash = cr.lastIndexOf('/');
                if (slash >= 0 && slash < cr.length() - 1) {
                    try {
                        tot = Long.parseLong(cr.substring(slash + 1).trim());
                    } catch (NumberFormatException ignore) {
                    }
                }
            }
            if (tot <= 0) tot = conn.getContentLengthLong();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            InputStream in = conn.getInputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            in.close();
            total[0] = tot;
            return out.toByteArray();
        } catch (Exception e) {
            throw new RuntimeException(e.getMessage(), e);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // ---- MP4/CENC（蓝本 MediaCrypto.prepare/decrypt 同构） ----

    private static final class Box {
        final int start, end, body;
        final String type;

        Box(int start, int end, int body, String type) {
            this.start = start;
            this.end = end;
            this.body = body;
            this.type = type;
        }
    }

    private static Box box(byte[] d, int at, int limit) {
        if (at < 0 || at + 8 > limit) return null;
        long size = u32(d, at);
        int header = 8;
        if (size == 1) {
            if (at + 16 > limit) return null;
            size = i64(d, at + 8);
            header = 16;
        }
        if (size == 0) size = limit - at;
        if (size < header || size > limit - at) return null;
        return new Box(at, at + (int) size, at + header, ascii4(d, at + 4));
    }

    private static Box find(byte[] d, String type, int start, int limit) {
        for (int at = start; at <= limit - 8; at++) {
            if (d[at + 4] == type.charAt(0)) {
                Box b = box(d, at, limit);
                if (b != null && type.equals(b.type)) return b;
            }
        }
        return null;
    }

    private static String ascii4(byte[] d, int at) {
        return new String(d, at, 4, StandardCharsets.US_ASCII);
    }

    private static long u32(byte[] d, int at) {
        return ((long) i32(d, at)) & 0xFFFFFFFFL;
    }

    private static int i32(byte[] d, int at) {
        return ((d[at] & 255) << 24) | ((d[at + 1] & 255) << 16) | ((d[at + 2] & 255) << 8) | (d[at + 3] & 255);
    }

    private static long i64(byte[] d, int at) {
        long v = 0;
        for (int i = 0; i < 8; i++) v = (v << 8) | (d[at + i] & 255);
        return v;
    }

    private static int count(byte[] d, int at, int limit) {
        if (at + 4 > limit) throw new RuntimeException("索引越界");
        long n = u32(d, at);
        if (n > 200000) throw new RuntimeException("索引数量过大");
        return (int) n;
    }

    private static final class Sample {
        final long start, end, encryptedOffset;
        final byte[] iv;

        Sample(long start, long end, long encryptedOffset, byte[] iv) {
            this.start = start;
            this.end = end;
            this.encryptedOffset = encryptedOffset;
            this.iv = iv;
        }
    }

    private static final class Prepared {
        final byte[] header;
        final List<Sample> samples;

        Prepared(byte[] header, List<Sample> samples) {
            this.header = header;
            this.samples = samples;
        }
    }

    private static Prepared prepare(byte[] data, byte[] key) {
        if (key == null) return new Prepared(new byte[0], new ArrayList<Sample>());
        // ftyp 之后紧跟 moov（蓝本 box(data, data.u32(0))）
        Box moov = box(data, (int) u32(data, 0), data.length);
        if (moov == null || !"moov".equals(moov.type)) throw new RuntimeException("视频索引不完整");

        List<Sample> samples = new ArrayList<Sample>();
        byte[] header = data.clone();
        int moovEnd = moov.end;
        int cursor = moov.body;
        while (cursor < moov.end) {
            Box track = box(data, cursor, moov.end);
            if (track == null) throw new RuntimeException("视频轨道格式异常");
            cursor = track.end;
            if (!"trak".equals(track.type)) continue;
            Box stbl = find(data, "stbl", track.body, track.end);
            if (stbl == null) continue;
            Box saiz = find(data, "saiz", stbl.body, stbl.end);
            Box saio = find(data, "saio", stbl.body, stbl.end);
            Box stsz = find(data, "stsz", stbl.body, stbl.end);
            Box stsc = find(data, "stsc", stbl.body, stbl.end);
            Box chunks = find(data, "stco", stbl.body, stbl.end);
            if (chunks == null) chunks = find(data, "co64", stbl.body, stbl.end);
            if (saiz == null) continue;
            if (saio == null) throw new RuntimeException("视频加密索引缺失");
            if (stsz == null) throw new RuntimeException("样本索引缺失");
            if (stsc == null) throw new RuntimeException("块索引缺失");
            if (chunks == null) throw new RuntimeException("块偏移缺失");

            int n = count(data, stsz.body + 8, stsz.end);
            int defaultSize = (int) u32(data, stsz.body + 4);
            if (defaultSize == 0 && stsz.body + 12 + (long) n * 4 > stsz.end) throw new RuntimeException("样本索引截断");
            long[] sizes = new long[n];
            for (int i = 0; i < n; i++) sizes[i] = defaultSize > 0 ? defaultSize : u32(data, stsz.body + 12 + i * 4);

            int chunkCount = count(data, chunks.body + 4, chunks.end);
            int width = "co64".equals(chunks.type) ? 8 : 4;
            if (chunks.body + 8 + (long) chunkCount * width > chunks.end) throw new RuntimeException("块偏移截断");
            long[] offsets = new long[chunkCount];
            for (int i = 0; i < chunkCount; i++) {
                offsets[i] = width == 8 ? i64(data, chunks.body + 8 + i * 8) : u32(data, chunks.body + 8 + i * 4);
            }

            int entryCount = count(data, stsc.body + 4, stsc.end);
            if (entryCount == 0 || stsc.body + 8 + (long) entryCount * 12 > stsc.end) throw new RuntimeException("块索引截断");
            long[] firstChunk = new long[entryCount];
            long[] samplesPerChunk = new long[entryCount];
            for (int i = 0; i < entryCount; i++) {
                firstChunk[i] = u32(data, stsc.body + 8 + i * 12);
                samplesPerChunk[i] = u32(data, stsc.body + 12 + i * 12);
            }

            // saiz：body+4=default_size(1B)，body+5=count(4B)，body+9=sizes[]
            int sizeBase = saiz.body + 4 + ((i32(data, saiz.body) & 1) != 0 ? 8 : 0);
            if (sizeBase + 5 > saiz.end) throw new RuntimeException("辅助索引截断");
            int auxDefault = u(data[sizeBase]);
            int auxCount = count(data, sizeBase + 1, saiz.end);
            if (auxCount != n || (auxDefault == 0 && sizeBase + 5 + n > saiz.end)) throw new RuntimeException("辅助索引数量不一致");
            int[] auxSizes = new int[n];
            for (int i = 0; i < n; i++) auxSizes[i] = auxDefault > 0 ? auxDefault : u(data[sizeBase + 5 + i]);

            // saio：body+4=count(4B)，body+8=offset（宽 4/8）
            int offsetBase = saio.body + 4 + ((i32(data, saio.body) & 1) != 0 ? 8 : 0);
            int offsetWidth = u(data[saio.body]) == 1 ? 8 : 4;
            if (count(data, offsetBase, saio.end) != 1 || offsetBase + 4 + offsetWidth > saio.end) {
                throw new RuntimeException("不支持的辅助索引布局");
            }
            long aux = offsetWidth == 8 ? i64(data, offsetBase + 4) : u32(data, offsetBase + 4);
            long auxTotal = 0;
            for (int i = 0; i < n; i++) auxTotal += auxSizes[i];
            if (aux < 0 || aux + auxTotal > data.length) throw new RuntimeException("辅助数据超出索引范围");

            int sampleIndex = 0;
            int entry = 0;
            for (int chunk = 0; chunk < chunkCount; chunk++) {
                while (entry + 1 < entryCount && firstChunk[entry + 1] <= chunk + 1) entry++;
                if (firstChunk[entry] > chunk + 1) throw new RuntimeException("样本与块数量不一致");
                int c = (int) samplesPerChunk[entry];
                if (c > n - sampleIndex) throw new RuntimeException("样本与块数量不一致");
                long position = offsets[chunk];
                for (int i = 0; i < c; i++, sampleIndex++) {
                    long length = sizes[sampleIndex];
                    int auxSize = auxSizes[sampleIndex];
                    if (length <= 0 || auxSize < 8) throw new RuntimeException("样本索引异常");
                    byte[] iv = new byte[16];
                    System.arraycopy(data, (int) aux, iv, 0, 8);
                    if (auxSize == 8) {
                        samples.add(new Sample(position, position + length, 0, iv));
                    } else {
                        if (auxSize < 10) throw new RuntimeException("不支持的加密样本格式");
                        int subs = ((data[(int) (aux + 8)] & 255) << 8) | (data[(int) (aux + 9)] & 255);
                        if (auxSize != 10 + subs * 6) throw new RuntimeException("加密子样本索引异常");
                        long offset = position;
                        long encrypted = 0;
                        for (int s = 0; s < subs; s++) {
                            int at = (int) (aux + 10 + s * 6);
                            int clear = ((data[at] & 255) << 8) | (data[at + 1] & 255);
                            int encSize = (int) u32(data, at + 2);
                            offset += clear;
                            if (offset + encSize > position + length) throw new RuntimeException("加密子样本越界");
                            if (encSize > 0) samples.add(new Sample(offset, offset + encSize, encrypted, iv));
                            encrypted += encSize;
                            offset += encSize;
                        }
                        if (offset != position + length) throw new RuntimeException("加密子样本长度异常");
                    }
                    position += length;
                    aux += auxSize;
                }
            }
            if (sampleIndex != n) throw new RuntimeException("视频样本不完整");

            // moov 改写：encv/enca → frma 原始编码，sinf → free 清零体
            int at = stbl.body;
            while (at + 8 <= stbl.end) {
                Box sinf = find(data, "sinf", at, stbl.end);
                if (sinf == null) break;
                Box frma = find(data, "frma", sinf.body, sinf.end);
                if (frma == null || frma.body + 4 > frma.end) throw new RuntimeException("原始编码格式缺失");
                byte[] original = Arrays.copyOfRange(data, frma.body, frma.body + 4);
                int entryAt = sinf.start - 1;
                while (entryAt >= stbl.body
                        && !"encv".equals(ascii4(data, entryAt))
                        && !"enca".equals(ascii4(data, entryAt))) {
                    entryAt--;
                }
                if (entryAt < stbl.body) throw new RuntimeException("encv 缺失");
                System.arraycopy(original, 0, header, entryAt, 4);
                System.arraycopy("free".getBytes(StandardCharsets.US_ASCII), 0, header, sinf.start + 4, 4);
                for (int i = sinf.body; i < sinf.end; i++) header[i] = 0;
                at = sinf.end;
            }
        }
        if (samples.isEmpty()) throw new RuntimeException("视频加密索引不可用");

        Collections.sort(samples, new java.util.Comparator<Sample>() {
            @Override
            public int compare(Sample a, Sample b) {
                return Long.compare(a.start, b.start);
            }
        });
        for (int i = 1; i < samples.size(); i++) {
            if (samples.get(i).start < samples.get(i - 1).end) throw new RuntimeException("视频样本重叠");
        }
        // 头部截到 moov 结束：mdat 区间的密文字节绝不能进 header
        return new Prepared(Arrays.copyOf(header, moovEnd), samples);
    }

    private static byte[] decryptBytes(byte[] data, long start, byte[] key, Prepared prepared) {
        byte[] result = data.clone();
        long end = start + data.length;
        if (start < prepared.header.length) {
            int from = (int) start;
            int to = (int) Math.min(end, prepared.header.length);
            System.arraycopy(prepared.header, from, result, 0, to - from);
        }
        if (key == null) return result;
        int low = 0;
        int high = prepared.samples.size();
        while (low < high) {
            int mid = (low + high) >>> 1;
            if (prepared.samples.get(mid).end <= start) low = mid + 1;
            else high = mid;
        }
        for (int i = low; i < prepared.samples.size(); i++) {
            Sample s = prepared.samples.get(i);
            if (s.start >= end) break;
            long begin = Math.max(start, s.start);
            long stop = Math.min(end, s.end);
            if (begin >= stop) continue;
            long relative = begin - s.start + s.encryptedOffset;
            int skip = (int) (relative % 16);
            BigInteger counter = new BigInteger(1, s.iv)
                    .add(BigInteger.valueOf(relative / 16))
                    .and(BigInteger.ONE.shiftLeft(128).subtract(BigInteger.ONE));
            byte[] cb = counter.toByteArray();
            byte[] iv = new byte[16];
            int srcFrom = Math.max(0, cb.length - 16);
            int dstFrom = Math.max(0, 16 - cb.length);
            System.arraycopy(cb, srcFrom, iv, dstFrom, cb.length - srcFrom);
            byte[] input = new byte[skip + (int) (stop - begin)];
            System.arraycopy(result, (int) (begin - start), input, skip, (int) (stop - begin));
            byte[] decrypted = aesMode(false, key, iv, input, "CTR");
            System.arraycopy(decrypted, skip, result, (int) (begin - start), (int) (stop - begin));
        }
        return result;
    }

    private static final Map<String, Prepared> PREPARED_CACHE =
            Collections.synchronizedMap(new LinkedHashMap<String, Prepared>(4, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Prepared> eldest) {
                    return size() > 8;
                }
            });

    private static Prepared prepareFor(String vid, StreamInfo si, long total, byte[] firstBody) {
        synchronized (PREPARED_CACHE) {
            Prepared hit = PREPARED_CACHE.get(vid);
            if (hit != null) return hit;
        }
        byte[] headerBody = firstBody;
        if (headerBody == null || headerBody.length == 0) {
            long[] totalRef = {total};
            headerBody = range(si.url, 0, Math.max(HEADER_HINT, total) - 1L, totalRef);
        }
        Prepared p = prepare(headerBody, si.key);
        synchronized (PREPARED_CACHE) {
            PREPARED_CACHE.put(vid, p);
        }
        return p;
    }

    // ============================ 短剧弹幕（tsukiyo hongguoTV TimedComments 蓝图，金标对齐 danmu_api hongguo） ============================
    // 链路：壳播放页取 playerContent.danmaku（本地代理 URL）→ 壳弹幕 Parser GET 该 URL →
    // 壳 RemoteServer do=danmu 分发回 proxy() → 本节窗口循环拉番茄小说评论弹幕接口 → B 站 XML 回吐。
    // 实测：番茄短剧 vid/series 与红果同命名空间，同一弹幕接口（aid=8662）对两平台均有效（桌面驱动已验证）。
    // 签名四件套（X-Gorgon/X-Argus/X-Ladon/X-Khronos）已通过 danmu_api 金标逐字节校验（qingguoduanju/test/DanmuProbe golden）。

    static final String DM_COMMENT_HOST = "https://api5-normal-sinfonlineb.fqnovel.com";
    static final String DM_UA =
            "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; "
                    + "Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
    static final int DM_WINDOW_MS = 30000;
    static final int DM_COUNT = 90;
    static final int DM_MAX_WINDOWS = 40;   // 兜底上限：40 窗 ≈ 20 分钟，短剧单集远小于此
    static final long DM_THROTTLE_MS = 300; // 窗间节流，防风控

    /** vid → series_id（detailContent 时填充，弹幕 business_param.book_id 需要）。 */
    static final Map<String, String> DM_VID_SERIES =
            Collections.synchronizedMap(new LinkedHashMap<String, String>(64, 0.75f, false) {
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > 4096;
                }
            });

    /** 弹幕经壳本地代理回吐：反射取壳 Proxy 端口（9978 被占时会自增，不可写死）。 */
    String dmProxyUrl(String vid) {
        String base;
        try {
            Class<?> proxy = Class.forName("com.github.catvod.Proxy");
            base = (String) proxy.getMethod("getUrl", boolean.class).invoke(null, Boolean.TRUE);
        } catch (Throwable t) {
            base = "http://127.0.0.1:9978/proxy";
        }
        String sk = siteKey == null || siteKey.isEmpty() ? "xihongshiduanju" : siteKey;
        return base + "?do=danmu&siteKey=" + sk + "&vid=" + vid;
    }

    private static byte[] dmMd5(byte[] data) {
        try {
            return MessageDigest.getInstance("MD5").digest(data);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static byte[] dmHex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String dmHexOf(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte v : b) sb.append(String.format("%02x", v & 255));
        return sb.toString();
    }

    private static byte[] dmConcat(byte[]... parts) {
        int len = 0;
        for (byte[] p : parts) len += p.length;
        byte[] out = new byte[len];
        int at = 0;
        for (byte[] p : parts) {
            System.arraycopy(p, 0, out, at, p.length);
            at += p.length;
        }
        return out;
    }

    private static long dmWord64le(byte[] b, int at) {
        long v = 0;
        for (int i = 7; i >= 0; i--) v = (v << 8) | (b[at + i] & 255L);
        return v;
    }

    private static byte[] dmLe64(long v) {
        byte[] out = new byte[8];
        for (int i = 0; i < 8; i++) out[i] = (byte) (v >>> (8 * i));
        return out;
    }

    private static byte[] dmBe32(int v) {
        return new byte[]{(byte) (v >>> 24), (byte) (v >>> 16), (byte) (v >>> 8), (byte) v};
    }

    private static int dmU(byte b) {
        return b & 255;
    }

    private static byte[] dmPkcs7(byte[] data) {
        int pad = 16 - data.length % 16;
        byte[] out = Arrays.copyOf(data, data.length + pad);
        Arrays.fill(out, data.length, out.length, (byte) pad);
        return out;
    }

    private static void dmVarint(ByteArrayOutputStream out, long n) {
        while ((n >>> 7) != 0) {
            out.write((int) ((n & 127) | 128));
            n >>>= 7;
        }
        out.write((int) n);
    }

    /** proto 编码（tsukiyo proto 1:1：Number→varint，其余→length-delimited UTF-8）。 */
    private static byte[] dmProto(LinkedHashMap<Integer, Object> fields) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (Map.Entry<Integer, Object> en : fields.entrySet()) {
            int tag = en.getKey();
            Object value = en.getValue();
            if (value instanceof Number) {
                dmVarint(out, (long) tag << 3);
                dmVarint(out, ((Number) value).longValue());
            } else {
                byte[] bytes = value instanceof byte[]
                        ? (byte[]) value : value.toString().getBytes(StandardCharsets.UTF_8);
                dmVarint(out, ((long) tag << 3) | 2);
                dmVarint(out, bytes.length);
                out.write(bytes, 0, bytes.length);
            }
        }
        return out.toByteArray();
    }

    /** gorgon 种子 20 字节（danmu_api buildGorgonSeed）：md5(query)[0:4]+stub[0:4]+cookieMd5[0:4]+00010704+BE32(ts)。 */
    private static byte[] dmGorgonSeed(String query, String stub, String cookie, long ts) {
        byte[] body = stub.matches("(?i)[0-9a-f]{32}") ? dmHex(stub.substring(0, 8)) : new byte[4];
        byte[] ck = cookie.isEmpty() ? new byte[4] : Arrays.copyOf(dmMd5(cookie.getBytes(StandardCharsets.UTF_8)), 4);
        return dmConcat(Arrays.copyOf(dmMd5(query.getBytes(StandardCharsets.UTF_8)), 4), body, ck,
                dmHex("00010704"), dmBe32((int) ts));
    }

    /** X-Gorgon（0x8404 新版 RC4 变体，金标校验与 danmu_api 逐字节一致）。 */
    private static String dmGorgon(byte[] seed, int first, int second, int parameter) {
        byte[] input = Arrays.copyOf(seed, seed.length);
        int[] key = {0x4a, parameter & 255, 0x16, second, 0x47, 0x6c, parameter >>> 8, first};
        int[] box = new int[256];
        for (int i = 0; i < 256; i++) box[i] = i;
        int j = 0;
        for (int i = 0; i < 256; i++) {
            j = (j + box[i] + key[i % 8]) & 255;
            box[i] = box[j];
        }
        j = 0;
        for (int n = 0; n < input.length; n++) {
            int i = (n + 1) & 255;
            j = (j + box[i]) & 255;
            box[i] = box[j];
            input[n] = (byte) (dmU(input[n]) ^ box[(box[i] + box[j]) & 255]);
        }
        int lengthMask = (~input.length) & 255;
        for (int i = 0; i < input.length; i++) {
            int v = dmU(input[i]);
            int swapped = ((v << 4) | (v >>> 4)) & 255;
            int next = dmU(input[(i + 1) % input.length]);
            input[i] = (byte) (Integer.reverse(swapped ^ next) >>> 24 ^ lengthMask);
        }
        byte[] head = {(byte) 0x84, 4, (byte) first, (byte) second, (byte) parameter, (byte) (parameter >>> 8)};
        return dmHexOf(dmConcat(head, input));
    }

    /** X-Ladon（simon 34 轮 + md5(salt|aid) 密钥，tsukiyo/danmu_api 同构）。 */
    private static String dmLadon(long ts, byte[] salt) {
        byte[] ascii = dmHexOf(dmMd5(dmConcat(salt, "8662".getBytes(StandardCharsets.UTF_8))))
                .getBytes(StandardCharsets.US_ASCII);
        List<Long> queue = new ArrayList<>();
        queue.add(dmWord64le(ascii, 16));
        queue.add(dmWord64le(ascii, 24));
        long left = dmWord64le(ascii, 0);
        long right = dmWord64le(ascii, 8);
        long[] keys = new long[34];
        for (int i = 0; i < keys.length; i++) {
            keys[i] = left;
            long next = (Long.rotateRight(right, 8) + left) ^ i;
            queue.add(next);
            left = next ^ Long.rotateLeft(left, 3);
            right = queue.remove(0);
        }
        byte[] data = dmPkcs7((ts + "-1611921764-3019").getBytes(StandardCharsets.UTF_8));
        ByteArrayOutputStream result = new ByteArrayOutputStream();
        result.write(salt, 0, salt.length);
        for (int at = 0; at < data.length; at += 16) {
            long a = dmWord64le(data, at);
            long b = dmWord64le(data, at + 8);
            for (long k : keys) {
                b = k ^ (a + Long.rotateRight(b, 8));
                a = b ^ Long.rotateLeft(a, 3);
            }
            result.write(dmLe64(a), 0, 8);
            result.write(dmLe64(b), 0, 8);
        }
        // java.util.Base64 为 API 26+ 类，Android 4.x 抛 NoClassDefFoundError；改用 android.util.Base64
        return Base64.encodeToString(result.toByteArray(), Base64.NO_WRAP);
    }

    private static final String DM_ARGUS_SECRET =
            "ac1adaae95a7af94a5114ab3b3a97dd80050aa0a39314c40528caec95256c28c";

    /** X-Argus（sm3 派生 + simon 128/256 72 轮 + AES-CBC，金标校验通过；注意密钥编排第二混合同步为右旋）。 */
    private static String dmArgus(String query, String stub, long ts, long argusRandom, int signCount) {
        byte[] bodyInput = stub.matches("(?i)[0-9a-f]{32}") ? dmHex(stub) : new byte[16];
        byte[] nested = dmProto(new LinkedHashMap<Integer, Object>() {{
            put(1, (long) signCount);
            put(2, 1388734L);
            put(3, 1388734L);
            put(4, 1388734L);
        }});
        byte[] message = dmProto(new LinkedHashMap<Integer, Object>() {{
            put(1, 0x40401252L);
            put(2, 2L);
            put(3, argusRandom);
            put(4, "3019");
            put(6, "1611921764");
            put(7, "6.8.1.32");
            put(8, "v04.07.01-ml-android");
            put(9, 135135744L);
            put(10, new byte[8]);
            put(12, ts * 2);
            put(13, Arrays.copyOfRange(sm3(bodyInput), 0, 6));
            put(14, Arrays.copyOfRange(sm3(query.getBytes(StandardCharsets.UTF_8)), 0, 6));
            put(15, nested);
            put(20, "none");
            put(21, 738L);
        }});
        byte[] secret = dmHex(DM_ARGUS_SECRET);
        byte[] derived = sm3(dmConcat(secret, dmHex("3ccc567b"), secret));
        long[] keys = new long[72];
        for (int i = 0; i <= 3; i++) keys[i] = dmWord64le(derived, i * 8);
        for (int i = 4; i <= 71; i++) {
            // danmu_api simonRoundKeys：mixed = ror(k[i-1],3)^k[i-3]；mixed ^= ror(mixed,1)（右旋；
            // tsukiyo CommentSignature 此处为左旋，实测服务端只认右旋）
            long x = Long.rotateRight(keys[i - 1], 3) ^ keys[i - 3];
            x ^= Long.rotateRight(x, 1);
            keys[i] = ~keys[i - 4] ^ x ^ ((0x3dc94c3a046d678bL >>> ((i - 4) % 62)) & 1) ^ 3;
        }
        byte[] blocks = dmPkcs7(message);
        ByteArrayOutputStream encrypted = new ByteArrayOutputStream();
        for (int at = 0; at < blocks.length; at += 16) {
            long a = dmWord64le(blocks, at);
            long b = dmWord64le(blocks, at + 8);
            for (long k : keys) {
                long next = a ^ (Long.rotateLeft(b, 1) & Long.rotateLeft(b, 8)) ^ Long.rotateLeft(b, 2) ^ k;
                a = b;
                b = next;
            }
            encrypted.write(dmLe64(a), 0, 8);
            encrypted.write(dmLe64(b), 0, 8);
        }
        byte[] mask = dmHex("d04ffdffd04ffdff");
        byte[] enc = encrypted.toByteArray();
        byte[] scrambled = new byte[enc.length];
        for (int i = 0; i < enc.length; i++) scrambled[i] = (byte) (dmU(enc[i]) ^ dmU(mask[i % 8]));
        byte[] maskScrambled = dmConcat(mask, scrambled);
        byte[] reversed = new byte[maskScrambled.length];
        for (int i = 0; i < maskScrambled.length; i++) reversed[i] = maskScrambled[maskScrambled.length - 1 - i];
        byte[] container = dmConcat(dmHex("a6e783ee7001100918"), reversed, dmHex("567b"));
        try {
            Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(Cipher.ENCRYPT_MODE,
                    new SecretKeySpec(dmMd5(Arrays.copyOfRange(secret, 0, 16)), "AES"),
                    new IvParameterSpec(dmMd5(Arrays.copyOfRange(secret, 16, 32))));
            // java.util.Base64 为 API 26+ 类，Android 4.x 抛 NoClassDefFoundError；改用 android.util.Base64
            return Base64.encodeToString(dmConcat(dmHex("3ccc"), cipher.doFinal(container)), Base64.NO_WRAP);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    /** 弹幕评论列表单窗请求（POST /novel/commentapi/comment/list/{vid}/v1/，全套签名头）。 */
    private static JSONObject dmCommentWindow(String vid, String bookId, long startMs, long durationMs,
                                              String cursor) throws Exception {
        JSONObject business = new JSONObject();
        business.put("book_id", bookId);
        business.put("start_offset_time", startMs);
        business.put("playlet_item_duration", durationMs);
        business.put("need_danmaku_guide_type", new JSONArray(Arrays.asList(1, 3, 4, 2)));
        JSONObject payload = new JSONObject();
        payload.put("comment_source", 601);
        payload.put("server_channel", 1000);
        payload.put("group_id", vid);
        payload.put("group_type", 30);
        payload.put("comment_type", 20);
        payload.put("sort", 1);
        payload.put("count", DM_COUNT);
        payload.put("cursor", cursor);
        payload.put("aid", 8662);
        payload.put("compliance_status", 0);
        payload.put("business_param", business);

        long now = System.currentTimeMillis();
        Map<String, String> query = new TreeMap<>();
        query.put("aid", "8662");
        query.put("app_name", "novelread");
        query.put("version_code", "73532");
        query.put("version_name", "7.3.5.32");
        query.put("manifest_version_code", "73532");
        query.put("update_version_code", "73532");
        query.put("channel", "update_64");
        query.put("device_platform", "android");
        query.put("os", "android");
        query.put("ssmix", "a");
        query.put("device_type", "25053RT47C");
        query.put("device_brand", "Redmi");
        query.put("language", "zh");
        query.put("os_api", "36");
        query.put("os_version", "16");
        query.put("resolution", "1280*2772");
        query.put("dpi", "520");
        query.put("ac", "wifi");
        query.put("device_id", "7397450988462912345");
        query.put("iid", "7397450988462912346");
        query.put("_rticket", String.valueOf(now));
        StringBuilder q = new StringBuilder();
        for (Map.Entry<String, String> en : query.entrySet()) {
            if (q.length() > 0) q.append('&');
            q.append(en.getKey()).append('=').append(URLEncoder.encode(en.getValue(), "UTF-8"));
        }
        String encoded = q.toString();

        java.security.SecureRandom rnd = new java.security.SecureRandom();
        byte[] nonce = new byte[11];
        rnd.nextBytes(nonce);
        int first = (((nonce[0] & 255) % 7) + 1) << 5;
        int second = 0xe0 | (nonce[1] & 15);
        ByteBuffer nb = ByteBuffer.wrap(nonce, 6, 4).order(ByteOrder.LITTLE_ENDIAN);
        long argusRandom = nb.getInt() & 0xffffffffL;
        int signCount = 2 + (nonce[10] & 255) % 49 * 2;

        HttpURLConnection conn = null;
        try {
            conn = open(DM_COMMENT_HOST + "/novel/commentapi/comment/list/"
                    + vid + "/v1/?" + encoded);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("User-Agent", DM_UA);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("X-XS-From-Web", "0");
            conn.setRequestProperty("Sdk-Version", "2");
            conn.setRequestProperty("Comment-Source", "601");
            conn.setRequestProperty("Server-Channel", "1000");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("X-Gorgon", dmGorgon(dmGorgonSeed(encoded, "", "", now / 1000), first, second, 0));
            conn.setRequestProperty("X-Khronos", String.valueOf(now / 1000));
            conn.setRequestProperty("X-SS-Req-Ticket", String.valueOf(now));
            conn.setRequestProperty("X-SS-STUB", "");
            conn.setRequestProperty("X-Argus", dmArgus(encoded, "", now / 1000, argusRandom, signCount));
            conn.setRequestProperty("X-Ladon", dmLadon(now / 1000, Arrays.copyOfRange(nonce, 2, 6)));
            byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(body.length);
            OutputStream os = conn.getOutputStream();
            os.write(body);
            os.close();
            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream bout = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while (in != null && (n = in.read(buf)) > 0) bout.write(buf, 0, n);
            if (in != null) in.close();
            if (code >= 400) throw new RuntimeException("danmu http " + code);
            return new JSONObject(new String(bout.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String dmEscape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&apos;");
    }

    /** 窗口循环拉全集弹幕 → B 站 XML（tsukiyo TimedComments.parse 同构 + danmu_api has_more 推进）。 */
    static String dmFetchXml(String vid, String bookId) {
        StringBuilder xml = new StringBuilder("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<i>");
        List<String> markers = new ArrayList<>();
        List<String> seenIds = new ArrayList<>();
        long startMs = 0;
        String cursor = "";
        int total = 0;
        try {
            for (int i = 0; i < DM_MAX_WINDOWS; i++) {
                String marker = startMs + ":" + cursor;
                if (markers.contains(marker)) break;
                markers.add(marker);
                if (i > 0) {
                    Thread.sleep(DM_THROTTLE_MS + (long) (Math.random() * 200));
                }
                JSONObject resp = dmCommentWindow(vid, bookId, startMs, 0, cursor);
                if (resp.optInt("code", -1) != 0) {
                    fileLog("danmu window code=" + resp.optInt("code", -1)
                            + " msg=" + resp.optString("message", resp.optString("msg", "")));
                    break;
                }
                JSONObject data = resp.optJSONObject("data");
                if (data == null) break;
                JSONObject extra = data.optJSONObject("extra");
                long next = extra == null ? startMs + DM_WINDOW_MS
                        : extra.optLong("next_query_danmaku_list_time", startMs + DM_WINDOW_MS);
                if (next <= startMs) next = startMs + DM_WINDOW_MS;
                JSONObject listInfo = data.optJSONObject("common_list_info");
                String nextCursor = listInfo == null ? "" : listInfo.optString("cursor", "");
                boolean hasMore = listInfo != null && listInfo.optBoolean("has_more", false);
                JSONArray rows = data.optJSONArray("data_list");
                int win = 0;
                if (rows != null) {
                    for (int r = 0; r < rows.length(); r++) {
                        JSONObject row = rows.optJSONObject(r);
                        JSONObject comment = row == null ? null : row.optJSONObject("comment");
                        if (comment == null) continue;
                        JSONObject common = comment.optJSONObject("common");
                        JSONObject expand = comment.optJSONObject("expand");
                        if (common == null || expand == null) continue;
                        // 只收本集在播弹幕（group_id 匹配 + status=1 正常态）
                        if (!vid.equals(common.optString("group_id")) || common.optInt("status", -1) != 1) continue;
                        long time = expand.optLong("offset_time", -1);
                        String id = comment.optString("comment_id");
                        if (id.length() > 120) id = id.substring(0, 120);
                        String text = "";
                        JSONObject content = common.optJSONObject("content");
                        if (content != null) text = content.optString("text");
                        text = text.replaceAll("[\\p{Cc}\\u2028\\u2029]", " ").trim();
                        if (text.length() > 180) text = text.substring(0, 180);
                        if (id.isEmpty() || text.isEmpty() || seenIds.contains(id)) continue;
                        seenIds.add(id);
                        xml.append("<d p=\"").append(String.format(java.util.Locale.US, "%.2f", time / 1000.0))
                                .append(",1,25,16777215\">").append(dmEscape(text)).append("</d>");
                        total++;
                        win++;
                    }
                }
                if (!hasMore) break;
                startMs = next;
                cursor = nextCursor;
            }
        } catch (Exception e) {
            fileLog("danmu fetch FAIL vid=" + vid + " : " + e);
        }
        xml.append("</i>");
        fileLog("danmu fetch done vid=" + vid + " series=" + bookId + " windows=" + markers.size()
                + " count=" + total + " bytes=" + xml.length());
        return xml.toString();
    }

    /** 壳代理 do=danmu 分支：拉弹幕回吐 B 站 XML（失败 502 → 壳侧自动降级内置弹幕库搜索）。 */
    private Object[] dmProxy(Map<String, String> params) {
        String vid = params.get("vid");
        if (vid == null || !vid.matches("\\d+")) {
            fileLog("proxy danmu invalid vid=" + vid);
            return null;
        }
        try {
            String series = DM_VID_SERIES.containsKey(vid) ? DM_VID_SERIES.get(vid) : "";
            String xml = dmFetchXml(vid, series);
            byte[] body = xml.getBytes(StandardCharsets.UTF_8);
            return new Object[]{200, "text/xml;charset=utf-8",
                    new ByteArrayInputStream(body), new LinkedHashMap<String, String>()};
        } catch (Exception e) {
            fileLog("proxy danmu FAIL vid=" + vid + " : " + e);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Length", "0");
            // 用 500 不用 502：NanoHTTPD 2.3.1 Status 枚举缺 502，lookup 返回 null 会崩壳进程
            return new Object[]{500, "text/plain", new ByteArrayInputStream(new byte[0]), headers};
        }
    }

    /** 壳本地代理回调：206 分段解密（红果 Guoguoduanju.proxy 1:1）。 */
    @Override
    public Object[] proxy(Map<String, String> params) {
        try {
            if ("danmu".equals(params.get("do"))) return dmProxy(params);
            if (!"play".equals(params.get("do"))) return null;
            String vid = params.get("vid");
            if (vid == null || !vid.matches("\\d+")) {
                fileLog("proxy invalid vid=" + vid);
                return null;
            }
            String range = params.get("__range");
            if (range == null || range.isEmpty()) range = params.get("range");
            if (range == null || range.isEmpty()) range = "bytes=0-";
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("bytes=(\\d+)-(\\d*)").matcher(range);
            if (!m.find()) {
                fileLog("proxy bad range=" + range);
                return null;
            }
            long start = Long.parseLong(m.group(1));

            StreamInfo si = stream(vid);
            long[] totalRef = {0};
            long wantEnd = start + SEG_SIZE - 1;
            byte[] body = range(si.url, start, wantEnd, totalRef);
            long total = totalRef[0];
            if (total <= 0) total = start + body.length;

            Prepared prepared = si.key == null
                    ? new Prepared(new byte[0], new ArrayList<Sample>())
                    : prepareFor(vid, si, total, start == 0 ? body : null);
            byte[] decrypted = decryptBytes(body, start, si.key, prepared);

            if (decrypted.length == 0) {
                Map<String, String> errHeaders = new LinkedHashMap<>();
                errHeaders.put("Content-Length", "0");
                return new Object[]{404, "text/plain", new ByteArrayInputStream(new byte[0]), errHeaders};
            }
            long realEnd = start + decrypted.length - 1;
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Range", "bytes " + start + "-" + realEnd + "/" + total);
            headers.put("Accept-Ranges", "bytes");
            fileLog("proxy vid=" + vid + " start=" + start + " got=" + body.length + " total=" + total);
            return new Object[]{206, "video/mp4", new ByteArrayInputStream(decrypted), headers};
        } catch (Exception e) {
            fileLog("proxy FAIL vid=" + params.get("vid") + " : " + e);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Length", "0");
            // 用 500 不用 502：NanoHTTPD 2.3.1 Status 枚举缺 502，lookup 返回 null 会崩壳进程
            return new Object[]{500, "text/plain", new ByteArrayInputStream(new byte[0]), headers};
        }
    }

    // ============================ Spider 接口 ============================

    @Override
    public String homeContent(boolean filter) {
        try {
            JSONObject result = new JSONObject();
            JSONArray classes = new JSONArray();
            for (String c : CATS) {
                classes.put(new JSONObject().put("type_id", c).put("type_name", c));
            }
            result.put("class", classes);
            fileLog("homeContent done cats=" + CATS.length);
            return result.toString();
        } catch (Exception e) {
            fileLog("homeContent FAIL : " + e);
            return "";
        }
    }

    @Override
    public String homeVideoContent() {
        try {
            List<Series> items = appSearchPage("短剧", 1);
            return pageData(items, 1, 1, false).toString();
        } catch (Throwable t) {
            fileLog("homeVideoContent FAIL : " + t.getClass().getSimpleName() + ": " + t.getMessage());
            return "";
        }
    }

    @Override
    public String categoryContent(String tid, String pg, boolean filter, HashMap<String, String> extend) {
        int page = 1;
        try {
            page = Math.max(1, Integer.parseInt(pg == null ? "1" : pg.trim()));
        } catch (Exception ignore) {
        }
        String kw = tid == null ? "" : tid.trim();
        if (kw.isEmpty()) kw = "短剧";
        try {
            List<Series> items = appSearchPage(kw, page);
            fileLog("categoryContent done kw=" + kw + " page=" + page + " items=" + items.size());
            return pageData(items, page, items.size() >= PAGE_SIZE ? page + 1 : page,
                    items.size() >= PAGE_SIZE).toString();
        } catch (Throwable t) {
            fileLog("categoryContent FAIL kw=" + kw + " page=" + page
                    + " : " + t.getClass().getSimpleName() + ": " + t.getMessage());
            return pageData(new ArrayList<Series>(), page, page, false).toString();
        }
    }

    @Override
    public String searchContent(String key, boolean quick) {
        return searchContent(key, quick, "1");
    }

    @Override
    public String searchContent(String key, boolean quick, String pg) {
        long t0 = System.currentTimeMillis();
        int page = 1;
        try {
            page = Math.max(1, Integer.parseInt(pg == null ? "1" : pg.trim()));
        } catch (Exception ignore) {
        }
        String keyword = key == null ? "" : key.trim();
        fileLog("searchContent enter kw=[" + keyword + "] page=" + page + " quick=" + quick);
        if (keyword.isEmpty() || keyword.length() > 80) {
            return pageData(new ArrayList<Series>(), page, page, false).toString();
        }
        try {
            List<Series> items = appSearchPage(keyword, page);
            fileLog("searchContent done kw=[" + keyword + "] page=" + page + " items=" + items.size()
                    + " cost=" + (System.currentTimeMillis() - t0) + "ms");
            return pageData(items, page, items.size() >= PAGE_SIZE ? page + 1 : page,
                    items.size() >= PAGE_SIZE).toString();
        } catch (Throwable t) {
            fileLog("searchContent FAIL kw=[" + keyword + "] page=" + page
                    + " : " + t.getClass().getSimpleName() + ": " + t.getMessage());
            return pageData(new ArrayList<Series>(), page, page, false).toString();
        }
    }

    @Override
    public String detailContent(List<String> ids) {
        long t0 = System.currentTimeMillis();
        try {
            String id = ids.get(0);
            fileLog("detailContent enter id=" + id);
            JSONObject all = null;
            JSONArray epArr = null;
            JSONObject vd = null;
            try {
                all = detailAll(id);
                epArr = all.optJSONArray("eps");
                vd = all.optJSONObject("vd");
                if (epArr == null || epArr.length() == 0) all = null;
            } catch (Throwable t) {
                fileLog("detailAll FAIL id=" + id + " → appDirectory 兜底 : "
                        + t.getClass().getSimpleName() + ": " + t.getMessage());
            }
            // 2026-11-28 蓝本 0.1.41 兜底：video_detail 分集不全/被关时走 App 目录接口
            // （纯数字 item_id 全集，data.item_data_list[].item_id）
            if (all == null) {
                List<String> dvids = appDirectoryVids(id);
                if (dvids.isEmpty()) throw new RuntimeException("video_list 空");
                epArr = new JSONArray();
                for (String v : dvids) epArr.put(new JSONObject().put("vid", v));
                vd = new JSONObject();
                fileLog("detailContent vids from appDirectory n=" + dvids.size());
            }
            int eps = epArr.length();
            String name = vd.optString("series_title", "");
            String cover = vd.optString("series_cover", "");
            String intro = vd.optString("series_intro", "");
            String badge = vd.optString("episode_right_text", "");
            if (name.isEmpty()) name = "西红短剧 " + id;
            if (badge.isEmpty()) badge = "全" + eps + "集";

            StringBuilder play = new StringBuilder();
            for (int i = 0; i < eps; i++) {
                JSONObject ep = epArr.optJSONObject(i);
                if (i > 0) play.append('#');
                // 分集 id 必须是纯数字 vid：壳原样传给 playerContent
                play.append("第").append(String.format("%02d", i + 1)).append("集$").append(ep.optString("vid"));
                // 弹幕 business_param.book_id 需要 series_id：detail 时建立 vid→series 映射
                DM_VID_SERIES.put(ep.optString("vid"), id);
            }

            JSONObject v = new JSONObject();
            v.put("vod_id", id);
            v.put("vod_name", name);
            v.put("vod_pic", cover);
            v.put("vod_content", intro);
            v.put("vod_remarks", badge);
            v.put("type_id", "热播");
            v.put("type_name", "西红短剧");
            v.put("vod_play_from", "西红短剧");
            v.put("vod_play_url", play.toString());
            // 壳侧 AbsJson 只解析 MacCMS 格式 {"list":[...]}
            JSONObject root = new JSONObject();
            root.put("code", 1);
            JSONArray list = new JSONArray();
            list.put(v);
            root.put("list", list);
            fileLog("detailContent done id=" + id + " name=" + name + " eps=" + eps
                    + " cost=" + (System.currentTimeMillis() - t0) + "ms");
            return root.toString();
        } catch (Exception e) {
            fileLog("detailContent FAIL ids=" + ids + " : " + e.getClass().getSimpleName() + ": " + e.getMessage());
            return "";
        }
    }

    @Override
    public String playerContent(String flag, String id, List<String> vipFlags) {
        long t0 = System.currentTimeMillis();
        try {
            // spade CENC 加密档：统一走壳本地代理解密（红果同构）；明文档 proxy 内透传
            JSONObject result = new JSONObject();
            result.put("parse", 0);
            result.put("playUrl", "");
            result.put("header", new JSONObject());
            // flag 必须回显入参（壳侧 stale 校验比较 flag，否则结果被当过期丢弃）
            result.put("flag", flag == null || flag.isEmpty() ? "西红短剧" : flag);
            result.put("url", "proxy://do=play&siteKey="
                    + (siteKey == null || siteKey.isEmpty() ? "xihongshiduanju" : siteKey)
                    + "&vid=" + id);
            // 弹幕：壳 DanmuLoadController 拉取该 URL（本地代理 do=danmu 分支回吐 B 站 XML）
            result.put("danmaku", dmProxyUrl(id));
            fileLog("playerContent id=" + id + " cost=" + (System.currentTimeMillis() - t0) + "ms");
            return result.toString();
        } catch (Exception e) {
            fileLog("playerContent FAIL id=" + id + " cost=" + (System.currentTimeMillis() - t0)
                    + "ms : " + e);
            try {
                String reason = e.getMessage() == null || e.getMessage().isEmpty()
                        ? e.getClass().getSimpleName() : e.getMessage();
                JSONObject err = new JSONObject();
                err.put("msg", "获取播放数据失败：" + reason);
                err.put("flag", flag == null || flag.isEmpty() ? "西红短剧" : flag);
                err.put("url", "");
                err.put("parse", 0);
                return err.toString();
            } catch (Exception ignored) {
                return "";
            }
        }
    }

    private static JSONObject pageData(List<Series> items, int page, int lastPage, boolean hasMore) {
        JSONObject result = new JSONObject();
        try {
            JSONArray list = new JSONArray();
            for (Series s : items) {
                JSONObject v = new JSONObject();
                v.put("vod_id", s.id);
                v.put("vod_name", s.name);
                v.put("vod_pic", s.cover);
                v.put("vod_remarks", s.badge);
                v.put("vod_actor", s.tags);
                v.put("vod_content", s.intro);
                list.put(v);
            }
            result.put("list", list);
            result.put("page", page);
            result.put("pagecount", hasMore ? Math.max(page, lastPage) : page);
            result.put("limit", PAGE_SIZE);
            result.put("total", 0);
        } catch (Exception ignored) {
        }
        return result;
    }

    // ============================ 桌面 golden 自检（javac 直跑 main） ============================

    public static void main(String[] args) {
        boolean ok = true;
        // SM3 标准向量
        String s1 = hexOf(sm3("abc".getBytes(StandardCharsets.UTF_8)));
        ok &= "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0".equals(s1);
        String s0 = hexOf(sm3(new byte[0]));
        ok &= "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b".equals(s0);
        System.out.println("[sm3] " + ok + " " + s1);
        // x-ladon golden（probe 实测向量）
        String lad = ladon(1700000000L, LICENSE_ID, 1967L, new byte[]{1, 2, 3, 4});
        boolean ladOk = "AQIDBKM7Y7bWnOIUXmTybD6/MpGbuge4sBwUJsyHVivhtMsH".equals(lad);
        System.out.println("[ladon] " + ladOk + " " + lad);
        ok &= ladOk;
        // Simon key expansion 自洽：enc→结构稳定（权威向量在 fq-vectors.json，E2E 复验）
        long[] ke = simonKeyExpansion(new long[]{le64(SIGN_KEY, 0), le64(SIGN_KEY, 8),
                                                 le64(SIGN_KEY, 16), le64(SIGN_KEY, 24)});
        boolean keOk = ke.length == 72 && ke[71] != 0;
        System.out.println("[simon] keyexp " + keOk);
        ok &= keOk;
        // argus 551 输出格式自检（前缀 F2 81 + base64 可解）
        String argus = argusSign("aid=1967&device_id=123&version_name=6.5.1.32", "", 1700000000L,
                1967L, "123", "", 42);
        boolean aOk = argus.length() > 32;
        byte[] dec = Base64.decode(argus, Base64.DEFAULT);
        aOk &= dec.length > 18 && u(dec[0]) == 0xf2 && u(dec[1]) == 0x81;
        System.out.println("[argus] fmt " + aOk);
        ok &= aOk;
        System.out.println(ok ? "GOLDEN ALL GREEN" : "GOLDEN FAIL");
        if (!ok) System.exit(1);
    }
}
