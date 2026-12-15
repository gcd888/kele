package com.github.catvod.spider.maidongktv;

import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.zip.GZIPInputStream;

/**
 * 果果K歌精简曲库整库同步（方案 B+：PC 流水线 kele/tools/build_muse_db.py 预制，R2 发布）。
 *
 * 协议（2026-11-25 改造）：
 *   不再直连官方 mls-api（417MB gz / 965MB 整库 / 每日整库重下），改为下载
 *   果果精简库清单 GET https://ggu.cc.cd/guoju/ktv/muse_manifest.json
 *   → {version(官方库日期), url(精简 gz), md5, size, built_at}
 *   → 下载 url → md5 校验 → GZIP 流式解压（256KB 缓冲，内存占用恒定）
 *   → 原子替换旧库 → 写版本文件。
 *   精简库 125MB / gz 50MB（官方整库 965MB / gz 417MB 的 ~13%），单表物化 schema
 *   见 build_muse_db.py 头注；构建流水线：探针拉官方最新库 → 转换 → 上传 R2 覆盖。
 *
 * 安装流程临时峰值 = gz(50MB) + 新库(125MB) + 旧库(125MB) ≈ 300MB，
 * TV 盒子 32/64G 存储余量充足。
 */
public final class MuseDbSync {

    private static final String TAG = "musedbsync";
    /** 果果精简曲库清单（R2 固定 key 覆盖发布，Cache-Control: no-cache）。 */
    private static final String MANIFEST_URL = "https://ggu.cc.cd/guoju/ktv/muse_manifest.json";
    private static final String UA = "MaidongKTV/1.2";
    private static final int BUF = 256 * 1024;

    /** 版本文件名 / 库文件名（相对存储目录）。 */
    public static final String DB_NAME = "muse_ktv.db";
    public static final String VERSION_NAME = "muse_ktv.version";

    /** sync 返回的整库文件元数据。 */
    public static final class DbFile {
        public final String url;
        public final String md5;
        public final String version; // files[0].date(ms) 字符串

        DbFile(String url, String md5, String version) {
            this.url = url;
            this.md5 = md5;
            this.version = version;
        }
    }

    private MuseDbSync() {
    }

    /**
     * 取精简库清单（GET manifest，轻量 JSON）；失败/字段缺失返回 null。
     */
    public static DbFile fetchManifest() {
        try {
            String[] r = get(MANIFEST_URL);
            int code = Integer.parseInt(r[0]);
            if (code < 200 || code >= 300) {
                Log.w(TAG, "manifest http=" + code + " " + clip(r[1], 120));
                return null;
            }
            JSONObject m = new JSONObject(r[1]);
            String url = m.optString("url", "");
            String md5 = m.optString("md5", "");
            String version = m.optString("version", "");
            if (url.isEmpty() || version.isEmpty()) {
                Log.w(TAG, "manifest 字段缺失 url/version");
                return null;
            }
            return new DbFile(url, md5, version);
        } catch (Exception e) {
            Log.w(TAG, "fetchManifest FAIL: " + e);
            return null;
        }
    }

    /** 已安装版本（读版本文件）；无库返回 ""。 */
    public static String installedVersion(File dir) {
        try {
            File vf = new File(dir, VERSION_NAME);
            if (!vf.exists()) return "";
            byte[] b = readAll(new FileInputStream(vf), Integer.MAX_VALUE);
            return new String(b, StandardCharsets.UTF_8).trim();
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * 下载 + md5 校验 + 解压 + 原子安装（同步阻塞，调用方放后台线程）。
     * 成功返回库文件；失败返回 null（旧库保留）。
     */
    public static File downloadAndInstall(DbFile f, File dir) {
        File dbFile = new File(dir, DB_NAME);
        File gzTmp = new File(dir, DB_NAME + ".gz.download");
        File dbTmp = new File(dir, DB_NAME + ".download");
        try {
            Log.i(TAG, "下载整库 version=" + f.version + " url=" + clip(f.url, 80));
            download(f.url, gzTmp);

            if (!f.md5.isEmpty()) {
                String md5 = md5(gzTmp);
                if (!md5.equalsIgnoreCase(f.md5)) {
                    Log.e(TAG, "md5 不匹配 got=" + md5 + " want=" + f.md5);
                    return null;
                }
            }

            Log.i(TAG, "解压中（约 125MB，几十秒）...");
            long written = 0, lastLog = 0;
            GZIPInputStream gz = new GZIPInputStream(new FileInputStream(gzTmp), BUF);
            OutputStream out = new FileOutputStream(dbTmp);
            byte[] buf = new byte[BUF];
            try {
                int n;
                while ((n = gz.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    written += n;
                    if (written - lastLog >= 256L * 1024 * 1024) {
                        lastLog = written;
                        Log.i(TAG, "解压进度 " + (written / (1024 * 1024)) + "MB");
                    }
                }
            } finally {
                try { gz.close(); } catch (Exception ignored) {}
                try { out.close(); } catch (Exception ignored) {}
            }

            // 原子替换：旧库存在时先备份，rename 失败回滚
            File backup = new File(dir, DB_NAME + ".backup");
            boolean hasOld = dbFile.exists();
            if (hasOld) {
                backup.delete();
                if (!dbFile.renameTo(backup)) {
                    Log.e(TAG, "旧库备份失败");
                    return null;
                }
            }
            if (!dbTmp.renameTo(dbFile)) {
                if (hasOld) backup.renameTo(dbFile);
                Log.e(TAG, "新库安装失败");
                return null;
            }
            backup.delete();

            // 写版本文件
            File vf = new File(dir, VERSION_NAME);
            FileOutputStream vout = new FileOutputStream(vf);
            try { vout.write(f.version.getBytes(StandardCharsets.UTF_8)); } finally { vout.close(); }
            Log.i(TAG, "安装完成 version=" + f.version + " size=" + dbFile.length());
            return dbFile;
        } catch (Exception e) {
            Log.e(TAG, "downloadAndInstall FAIL: " + e);
            return null;
        } finally {
            gzTmp.delete();
            dbTmp.delete();
        }
    }

    // ============================ HTTP ============================

    /** GET：返回 [code, body]；清单为无鉴权 R2 公开对象。 */
    private static String[] get(String urlStr) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("User-Agent", UA);
            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = in == null ? "" : new String(readAll(in, 1 << 20), StandardCharsets.UTF_8);
            return new String[]{String.valueOf(code), text};
        } catch (Exception e) {
            return new String[]{"EXC", e.toString()};
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static void download(String urlStr, File dest) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(120000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", UA);
            conn.setRequestProperty("Accept", "*/*");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new RuntimeException("HTTP " + code);
            InputStream in = conn.getInputStream();
            OutputStream out = new FileOutputStream(dest);
            long total = conn.getContentLength(), read = 0, lastLog = 0;
            byte[] buf = new byte[BUF];
            try {
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    read += n;
                    if (read - lastLog >= 64L * 1024 * 1024) {
                        lastLog = read;
                        Log.i(TAG, "下载进度 " + (read / (1024 * 1024)) + "MB"
                                + (total > 0 ? "/" + (total / (1024 * 1024)) + "MB" : ""));
                    }
                }
            } finally {
                try { in.close(); } catch (Exception ignored) {}
                try { out.close(); } catch (Exception ignored) {}
            }
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static byte[] readAll(InputStream in, int cap) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n, total = 0;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
            total += n;
            if (total >= cap) break;
        }
        in.close();
        return out.toByteArray();
    }

    private static String md5(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("MD5");
        FileInputStream in = new FileInputStream(f);
        byte[] buf = new byte[BUF];
        try {
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        } finally {
            in.close();
        }
        byte[] d = md.digest();
        StringBuilder sb = new StringBuilder(d.length * 2);
        for (byte v : d) sb.append(String.format("%02x", v & 0xff));
        return sb.toString();
    }

    private static String clip(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) + "..." : s;
    }
}
