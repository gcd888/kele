import com.github.catvod.spider.maidongktv.MuseApi;
import com.github.catvod.spider.maidongktv.SongGateway;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.PrintStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * maidongktv 取流链路 PC 预检：
 * 1) MuseApi 登录（cherryonline mad-api）→ 热门歌曲第 1 页
 * 2) SongGateway.resolve(音乐编号) → 第三方网关 TS 直链
 * 3) 直链 Range 探测 → 确认可播
 */
public class TestMain {
    public static void main(String[] args) throws Exception {
        if (args.length > 0 && "probe".equals(args[0])) { runProbe(); return; }
        if (args.length > 0 && "probe2".equals(args[0])) { runProbe2(); return; }
        if (args.length > 0 && "probe3".equals(args[0])) { runProbe3(); return; }
        if (args.length > 0 && "syncurl".equals(args[0])) { printSyncUrl(); return; }
        if (args.length > 0 && "probe4".equals(args[0])) { runProbe4(args.length > 1 ? args[1] : ""); return; }
        if (args.length > 0 && "uiprobe".equals(args[0])) { runUiProbe(); return; }

        System.out.println("=== 1. 曲库登录 + 热门歌曲 ===");
        MuseApi api = new MuseApi();
        api.ensureLogin();
        System.out.println("登录 OK");
        MuseApi.Song[] songs = api.getSongs(1, 5);
        if (songs.length == 0) {
            System.out.println("曲库返回 0 首 —— 曲库接口异常");
            return;
        }
        for (MuseApi.Song s : songs) {
            System.out.println("  id=" + s.id + " tid=" + s.tid + " 《" + s.name + "》 " + s.singer);
        }

        System.out.println("=== 2. 网关取流（第一首） ===");
        MuseApi.Song first = songs[0];
        long t0 = System.currentTimeMillis();
        String url = SongGateway.resolve(first.id, "720", false);
        long cost = System.currentTimeMillis() - t0;
        if (url == null) {
            System.out.println("resolve FAIL（" + cost + "ms）—— 全部源不可用");
            // 容错：试 tid
            if (!first.tid.equals(first.id) && first.tid.matches("\\d+")) {
                System.out.println("尝试 tid=" + first.tid + " ...");
                url = SongGateway.resolve(first.tid, "720", false);
                if (url == null) return;
            } else {
                return;
            }
        }
        System.out.println("取流 OK（" + cost + "ms） 源=" + SongGateway.lastHost());
        System.out.println("URL: " + url);

        System.out.println("=== 3. 直链探测（Range 64KB） ===");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestProperty("Range", "bytes=0-65535");
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(8000);
        int code = conn.getResponseCode();
        String type = conn.getContentType();
        long len = code == 206 ? 64 * 1024 : conn.getContentLength();
        byte[] head = new byte[4];
        try (InputStream in = conn.getInputStream()) {
            int n = in.read(head);
            System.out.println("HTTP " + code + " type=" + type + " gotBytes=" + len);
            System.out.println("magic: " + String.format("%02X %02X %02X %02X",
                    head[0] & 0xff, head[1] & 0xff, head[2] & 0xff, head[3] & 0xff));
            boolean ts = (head[0] & 0xff) == 0x47; // MPEG-TS 同步字节 0x47
            System.out.println(ts ? "✅ MPEG-TS 确认（0x47）—— 全链路可用" : "⚠️ 非标准 TS 头，需人工确认");
        }
    }

    // ==================== probe：榜单数据通道探测（args[0]="probe"） ====================
    // 1) song/get-page 原始响应全字段（parseSongs 只取 id/tid/name/singers，原始可能更多）
    // 2) song/get-page 附加排序/榜单参数（对比 first id 是否变化 → 服务端是否认这些参数）
    // 3) mad-api / mls-api 隐藏端点试探（蓝图没用过 ≠ 不存在）
    // 输出 UTF-8 写 %TEMP%\madong_probe_out.txt（控制台 GBK 会乱码）

    private static void runProbe() throws Exception {
        String outPath = System.getProperty("java.io.tmpdir") + "\\madong_probe_out.txt";
        PrintStream out = new PrintStream(new FileOutputStream(outPath), true, "UTF-8");
        System.out.println("probe running, output -> " + outPath);

        Map<String, String> cookies = new LinkedHashMap<>();
        MuseApi api = new MuseApi();
        api.ensureLogin();
        out.println("== 登录 OK ==");
        cookies.putAll(sessionCookies(api));
        Thread.sleep(300);

        // 1. song/get-page 原始响应 dump
        out.println("\n== [1] song/get-page 原始响应结构 ==");
        String[] r = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                "{\"page_index\":1,\"page_count\":3}");
        out.println("http=" + r[0] + " bodyLen=" + r[1].length());
        String baseFirst = null;
        try {
            JSONObject resp = new JSONObject(r[1]);
            out.println("顶层字段: " + resp.keySet());
            JSONArray list = resp.optJSONArray("list");
            if (list != null && list.length() > 0) {
                out.println("list[0] 完整: " + list.getJSONObject(0).toString());
                java.util.LinkedHashSet<String> keys = new java.util.LinkedHashSet<>();
                for (int i = 0; i < list.length(); i++) keys.addAll(list.getJSONObject(i).keySet());
                out.println("item key 并集: " + keys);
                baseFirst = list.getJSONObject(0).optString("id", "");
            } else {
                out.println("list 空/缺失，body=" + clip(r[1], 400));
            }
        } catch (Exception e) {
            out.println("解析失败: " + e + " body=" + clip(r[1], 300));
        }
        Thread.sleep(300);

        // 2. 排序/榜单参数探测
        out.println("\n== [2] song/get-page 附加参数探测（基准 first=" + baseFirst + "） ==");
        String[][] extras = {
                {"sort", "hot"}, {"sort", "play_count"}, {"sort_field", "play_count"},
                {"sort_type", "desc"}, {"order", "hot"}, {"rank_id", "1"},
                {"playlist_id", "1"}, {"category_id", "1"}, {"tag_id", "1"},
                {"type", "hot"}, {"new_song", "1"}
        };
        for (String[] kv : extras) {
            String[] rr = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                    "{\"" + kv[0] + "\":\"" + kv[1] + "\",\"page_index\":1,\"page_count\":3}");
            String first = firstSongId(rr[1]);
            String verdict = (first == null)
                    ? "ERR " + clip(rr[1], 80)
                    : (first.equals(baseFirst) ? "SAME" : "CHANGED -> " + first);
            out.println(kv[0] + "=" + kv[1] + " http=" + rr[0] + " " + verdict);
            Thread.sleep(300);
        }

        // 3. mad-api 隐藏端点探测
        out.println("\n== [3] mad-api 隐藏端点探测 ==");
        String[] paths = {
                "/v3/playlist/get-page", "/v3/playlist/get-list", "/v3/playlist/get",
                "/v3/song/playlist/get-page", "/v3/rank/get-page", "/v3/rank/get-list",
                "/v3/rank/list", "/v3/toplist/get-page", "/v3/song/get-rank",
                "/v3/song/get-toplist", "/v3/song/get-top", "/v3/song/get-new",
                "/v3/song/get-hot", "/v3/category/get-page", "/v3/category/get-list",
                "/v3/tag/get-page", "/v3/tag/get-list", "/v3/tag/group/get-page",
                "/v3/song/category/get-page", "/v3/singer/category/get-page",
                "/v3/box/song/get-page", "/v3/box/playlist/get-page",
                "/v2/playlist/get-page", "/v2/song/get-rank",
                "/v2/muse/playlist/get-page", "/v3/media/playlist/get-page",
                "/v3/song/list/get-page"
        };
        for (String p : paths) {
            String[] rr = softPost(cookies, MuseApi.MCONN + p, "{\"page_index\":1,\"page_count\":3}");
            out.println(p + " http=" + rr[0] + " " + clip(rr[1], 120));
            Thread.sleep(250);
        }

        // 4. mls-api 路径探测（sync 已知整库；其余为盲探）
        out.println("\n== [4] mls-api 路径探测 ==");
        String mls = "https://mconn.cherryonline.cn/mls-api/v1";
        String[] mlsPaths = {"/playlist/list", "/rank/list", "/sqlite/tables",
                "/sqlite/table/playlists", "/sqlite/sync"};
        for (String p : mlsPaths) {
            String[] rr = softPost(cookies, mls + p, "{}");
            out.println("POST " + p + " http=" + rr[0] + " " + clip(rr[1], 120));
            Thread.sleep(250);
        }

        out.println("\n== probe 完成 ==");
        out.close();
        System.out.println("probe done");
    }

    /** 反射取 MuseApi 会话 Cookie（登录后）。 */
    private static Map<String, String> sessionCookies(MuseApi api) throws Exception {
        java.lang.reflect.Field f = MuseApi.class.getDeclaredField("sessRef");
        f.setAccessible(true);
        Object sess = ((java.util.concurrent.atomic.AtomicReference<?>) f.get(api)).get();
        java.lang.reflect.Field cf = sess.getClass().getDeclaredField("cookies");
        cf.setAccessible(true);
        @SuppressWarnings("unchecked")
        Map<String, String> m = (Map<String, String>) cf.get(sess);
        return m;
    }

    /** 宽容 POST：不抛业务异常，返回 [httpCode, bodyText]；收集 Set-Cookie；响应读满 256KB 截断（防整库大文件）。 */
    private static String[] softPost(Map<String, String> cookies, String urlStr, String body) {
        return softPost(cookies, urlStr, body, "okhttp/3.12.13");
    }

    private static String[] softPost(Map<String, String> cookies, String urlStr, String body, String ua) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("User-Agent", ua);
            if (!cookies.isEmpty()) {
                StringBuilder sb = new StringBuilder();
                for (Map.Entry<String, String> e : cookies.entrySet()) {
                    if (sb.length() > 0) sb.append("; ");
                    sb.append(e.getKey()).append("=").append(e.getValue());
                }
                conn.setRequestProperty("Cookie", sb.toString());
            }
            conn.getOutputStream().write(body.getBytes("UTF-8"));
            int code = conn.getResponseCode();
            int declaredLen = conn.getContentLength();
            for (int i = 0; ; i++) {
                String key = conn.getHeaderFieldKey(i);
                String val = conn.getHeaderField(i);
                if (key == null && val == null) break;
                if ("Set-Cookie".equalsIgnoreCase(key) && val != null) {
                    String kv = val.split(";")[0];
                    int eq = kv.indexOf('=');
                    if (eq > 0) cookies.put(kv.substring(0, eq).trim(), kv.substring(eq + 1).trim());
                }
            }
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in == null) in = conn.getInputStream();
            java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            long total = 0;
            boolean truncated = false;
            while ((n = in.read(b)) > 0) {
                buf.write(b, 0, n);
                total += n;
                if (total >= 262144) { truncated = true; break; }
            }
            in.close();
            conn.disconnect();
            String text = new String(buf.toByteArray(), "UTF-8");
            if (truncated) text += "  ...(truncated, content-length=" + declaredLen + ")";
            return new String[]{String.valueOf(code), text};
        } catch (Exception e) {
            return new String[]{"EXC", e.toString()};
        }
    }

    private static String firstSongId(String body) {
        try {
            JSONArray list = new JSONObject(body).optJSONArray("list");
            if (list == null || list.length() == 0) return null;
            return list.getJSONObject(0).optString("id", "");
        } catch (Exception e) {
            return null;
        }
    }

    private static String clip(String s, int max) {
        if (s == null) return "";
        String t = s.replaceAll("\\s+", " ").trim();
        return t.length() > max ? t.substring(0, max) + "..." : t;
    }

    // ==================== probe2：第二轮（第一轮两线索深挖） ====================
    // 线索① playlist_id=1 返回空 list 而非 SAME → song/get-page 可能支持按歌单过滤 → 数字段扫描找命中
    // 线索② mls sync 报缺 last_sync_at → 官方有增量同步 schema → 实测增量载荷大小

    private static void runProbe2() throws Exception {
        String outPath = System.getProperty("java.io.tmpdir") + "\\madong_probe2_out.txt";
        PrintStream out = new PrintStream(new FileOutputStream(outPath), true, "UTF-8");
        System.out.println("probe2 running, output -> " + outPath);

        Map<String, String> cookies = new LinkedHashMap<>();
        MuseApi api = new MuseApi();
        api.ensureLogin();
        cookies.putAll(sessionCookies(api));
        out.println("== 登录 OK ==");
        Thread.sleep(300);

        // 1. mls-api sync 增量参数探测（softPost 截断 256KB，430MB 全量也安全）
        out.println("\n== [1] mls-api sqlite/sync 增量参数探测 ==");
        String syncUrl = "https://mconn.cherryonline.cn/mls-api/v1/sqlite/sync";
        String[][] syncBodies = {
                {"昨天(日期串)", "{\"last_sync_at\":\"2026-11-15 00:00:00\"}"},
                {"今天(日期串)", "{\"last_sync_at\":\"2026-11-16 12:00:00\"}"},
                {"unix秒", "{\"last_sync_at\":1700000000}"},
                {"零值", "{\"last_sync_at\":0}"},
                {"昨+tables过滤", "{\"last_sync_at\":\"2026-11-15 00:00:00\",\"tables\":[\"playlists\"]}"},
        };
        for (String[] item : syncBodies) {
            String[] rr = softPost(cookies, syncUrl, item[1]);
            out.println("[" + item[0] + "] http=" + rr[0] + " " + clip(rr[1], 200));
            Thread.sleep(300);
        }

        // 2. playlist_id 数字段扫描 1..150
        out.println("\n== [2] song/get-page playlist_id 扫描（1..150） ==");
        List<String> hits = new ArrayList<>();
        for (int id = 1; id <= 150; id++) {
            String[] rr = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                    "{\"playlist_id\":" + id + ",\"page_index\":1,\"page_count\":1}");
            String first = firstSongId(rr[1]);
            if (first != null) {
                hits.add(String.valueOf(id));
                out.println("playlist_id=" + id + " HIT first=" + first);
            }
            if (id % 30 == 0) out.println("  ...扫到 " + id);
            Thread.sleep(200);
        }
        out.println("命中: " + hits);

        // 3. 命中 playlist 内容抽样
        out.println("\n== [3] 命中 playlist 内容抽样（前 8 个，各拉 8 首） ==");
        for (int i = 0; i < Math.min(8, hits.size()); i++) {
            String id = hits.get(i);
            String[] rr = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                    "{\"playlist_id\":" + id + ",\"page_index\":1,\"page_count\":8}");
            out.println("--- playlist_id=" + id + " http=" + rr[0] + " ---");
            try {
                JSONArray list = new JSONObject(rr[1]).optJSONArray("list");
                if (list != null) {
                    for (int j = 0; j < list.length(); j++) {
                        JSONObject s = list.getJSONObject(j);
                        String singer = "";
                        JSONArray sg = s.optJSONArray("singers");
                        if (sg != null && sg.length() > 0) singer = sg.getJSONObject(0).optString("name", "");
                        out.println("    " + s.optString("name") + " / " + singer
                                + " accomp=" + s.optInt("accomp", -1) + " origin=" + s.optInt("origin", -1));
                    }
                }
            } catch (Exception e) {
                out.println("    解析失败 " + e);
            }
            Thread.sleep(300);
        }

        out.println("\n== probe2 完成 ==");
        out.close();
        System.out.println("probe2 done");
    }

    // ==================== probe3：mls-api 完整协议复刻（蓝图 MuseDbSync 同款） ====================
    // 蓝图已验证：deviceId=s00e04b021b2d 从任意网络 sync 都返回文件；授权门控在 mls login 的 device_id
    // 本轮目标：files[] 结构 + 不同 last_sync_at 的载荷差异（整库替换制 vs 真增量）

    private static void runProbe3() throws Exception {
        String outPath = System.getProperty("java.io.tmpdir") + "\\madong_probe3_out.txt";
        PrintStream out = new PrintStream(new FileOutputStream(outPath), true, "UTF-8");
        System.out.println("probe3 running, output -> " + outPath);

        // 1. mls login
        String pubKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAucL0oFErd7REM6TSNa3EZdN1YaOs4J1eCybLPyoQ9ru3q1HU67agC9FzhrCG/RvAQUya5iPmQ8Caed05vqcCVcyJChmkSOGQ7DVShe2rGuTMNlpoRV6UzfcraaVS++7m2K/+kSZJ8OAhhhVuqPruMjsFYpdtstAwvyZT28b+eENwzpp9UHqsooZc7FZ0H8kTbs6XMkw4nIWo+4HoPAhNLEY+xdHvwY6drF/3WDTvsaoMrs73TVQCEEHzZNIz2H/is9VLMnIyOfnfcJi9br78Fj2xHzxu3sAySBOTVLmUMxqYh/g1ox5OXGcW93HJkQLkBi42tFAEkWYlYyl93+jbbQIDAQAB";
        String enc = rsaEncryptMls(pubKey, "{\"device_id\":\"s00e04b021b2d\"}");
        String loginBody = new JSONObject()
                .put("encrypted_data", enc)
                .put("ip", "172.16.32.15")
                .put("dns", "")
                .put("router", "")
                .put("subnet_mask", "255.255.255.0")
                .put("channel", "common")
                .put("mode", "ott").toString();
        Map<String, String> jar = new LinkedHashMap<>();
        String[] lr = softPost(jar, "https://mconn.cherryonline.cn/mls-api/v1/login", loginBody, "MaidongKTV/1.2");
        out.println("login http=" + lr[0] + " " + clip(lr[1], 150));
        out.println("cookies=" + jar.keySet());
        if (!jar.keySet().toString().contains("muse-portal-connector")) {
            out.println("!! 未取得 muse-portal-connector，后续 sync 必空");
        }
        Thread.sleep(500);

        // 2. sync 不同 last_sync_at（0=蓝图全量基线；昨天；1 小时前）
        long now = System.currentTimeMillis() / 1000L;
        String[][] syncBodies = {
                {"0(全量基线)", "{\"last_sync_at\":0,\"music_file_type\":214}"},
                {"昨天", "{\"last_sync_at\":" + (now - 86400) + ",\"music_file_type\":214}"},
                {"1小时前", "{\"last_sync_at\":" + (now - 3600) + ",\"music_file_type\":214}"},
        };
        for (String[] item : syncBodies) {
            String[] rr = softPost(jar, "https://mconn.cherryonline.cn/mls-api/v1/sqlite/sync", item[1], "MaidongKTV/1.2");
            out.println("\n[" + item[0] + "] http=" + rr[0] + " " + clip(rr[1], 600));
            try {
                JSONArray files = new JSONObject(rr[1]).optJSONArray("files");
                if (files != null) {
                    out.println("  files.length=" + files.length());
                    for (int i = 0; i < Math.min(3, files.length()); i++) {
                        JSONObject f = files.getJSONObject(i);
                        out.println("  file[" + i + "] date=" + f.optLong("date", 0)
                                + " day=" + f.optString("day", "")
                                + " db_vc=" + f.optLong("db_vc", 0)
                                + " md5=" + f.optString("md5", ""));
                        String url = f.optString("url", "");
                        out.println("  url=" + clip(url, 130));
                        if (!url.isEmpty()) {
                            long[] p = rangeProbe(url);
                            out.println("  size(Range 0-0 Content-Range)=" + p[1] + " http=" + p[0]);
                        }
                    }
                }
            } catch (Exception e) {
                out.println("  files 解析失败 " + e);
            }
            Thread.sleep(500);
        }

        out.println("\n== probe3 完成 ==");
        out.close();
        System.out.println("probe3 done");
    }

    private static String rsaEncryptMls(String publicKeyBase64, String plaintext) throws Exception {
        byte[] keyBytes = java.util.Base64.getDecoder().decode(publicKeyBase64.replaceAll("\\s", ""));
        java.security.spec.X509EncodedKeySpec spec = new java.security.spec.X509EncodedKeySpec(keyBytes);
        java.security.KeyFactory kf = java.security.KeyFactory.getInstance("RSA");
        javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("RSA/ECB/PKCS1Padding");
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, kf.generatePublic(spec));
        return java.util.Base64.getEncoder().encodeToString(cipher.doFinal(plaintext.getBytes("UTF-8")));
    }

    /** Range 0-0 探测真实文件大小（Content-Range: bytes 0-0/TOTAL）。 */
    private static long[] rangeProbe(String url) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Range", "bytes=0-0");
            conn.setRequestProperty("User-Agent", "MaidongKTV/1.2");
            int code = conn.getResponseCode();
            String cr = conn.getHeaderField("Content-Range");
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in != null) in.close();
            conn.disconnect();
            long size = -1;
            if (cr != null && cr.contains("/")) {
                try { size = Long.parseLong(cr.substring(cr.lastIndexOf('/') + 1).trim()); } catch (Exception ignore) { }
            }
            return new long[]{code, size};
        } catch (Exception e) {
            return new long[]{-1, -1};
        }
    }

    /** mls login + sync(0) → stdout 输出整库签名 URL（纯 ASCII，供 PowerShell 捕获下载）。 */
    private static void printSyncUrl() throws Exception {
        String url = mlsSyncFirstUrl();
        System.out.println(url == null ? "SYNC_URL_FAIL" : url);
    }

    private static String mlsSyncFirstUrl() throws Exception {
        String pubKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAucL0oFErd7REM6TSNa3EZdN1YaOs4J1eCybLPyoQ9ru3q1HU67agC9FzhrCG/RvAQUya5iPmQ8Caed05vqcCVcyJChmkSOGQ7DVShe2rGuTMNlpoRV6UzfcraaVS++7m2K/+kSZJ8OAhhhVuqPruMjsFYpdtstAwvyZT28b+eENwzpp9UHqsooZc7FZ0H8kTbs6XMkw4nIWo+4HoPAhNLEY+xdHvwY6drF/3WDTvsaoMrs73TVQCEEHzZNIz2H/is9VLMnIyOfnfcJi9br78Fj2xHzxu3sAySBOTVLmUMxqYh/g1ox5OXGcW93HJkQLkBi42tFAEkWYlYyl93+jbbQIDAQAB";
        String enc = rsaEncryptMls(pubKey, "{\"device_id\":\"s00e04b021b2d\"}");
        String loginBody = new JSONObject()
                .put("encrypted_data", enc)
                .put("ip", "172.16.32.15")
                .put("dns", "")
                .put("router", "")
                .put("subnet_mask", "255.255.255.0")
                .put("channel", "common")
                .put("mode", "ott").toString();
        Map<String, String> jar = new LinkedHashMap<>();
        String[] lr = softPost(jar, "https://mconn.cherryonline.cn/mls-api/v1/login", loginBody, "MaidongKTV/1.2");
        if (lr[0].charAt(0) != '2') return null;
        String[] rr = softPost(jar, "https://mconn.cherryonline.cn/mls-api/v1/sqlite/sync",
                "{\"last_sync_at\":0,\"music_file_type\":214}", "MaidongKTV/1.2");
        try {
            JSONArray files = new JSONObject(rr[1]).optJSONArray("files");
            if (files == null || files.length() == 0) return null;
            return files.getJSONObject(0).optString("url", "");
        } catch (Exception e) {
            return null;
        }
    }

    /** probe4：mad-api song/get-page 按 playlist uuid 过滤验证（参数=uuid）。 */
    private static void runProbe4(String playlistUuid) throws Exception {
        String outPath = System.getProperty("java.io.tmpdir") + "\\madong_probe4_out.txt";
        PrintStream out = new PrintStream(new FileOutputStream(outPath), true, "UTF-8");
        System.out.println("probe4 running, output -> " + outPath);

        Map<String, String> cookies = new LinkedHashMap<>();
        MuseApi api = new MuseApi();
        api.ensureLogin();
        cookies.putAll(sessionCookies(api));
        out.println("== 登录 OK ==");

        // 基准：默认列表前 5 首（判断 uuid 过滤是否真的换内容）
        String[] base = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                "{\"page_index\":1,\"page_count\":5}");
        out.println("基准默认列表 first5:");
        dumpSongs(out, base[1]);

        // 按 playlist uuid 过滤，拉 2 页
        out.println("\nplaylist_id=" + playlistUuid + " 过滤结果:");
        for (int page = 1; page <= 2; page++) {
            String[] rr = softPost(cookies, MuseApi.MCONN + "/v3/song/get-page",
                    "{\"playlist_id\":\"" + playlistUuid + "\",\"page_index\":" + page + ",\"page_count\":10}");
            out.println("-- page " + page + " http=" + rr[0] + " --");
            dumpSongs(out, rr[1]);
            Thread.sleep(300);
        }

        out.println("\n== probe4 完成 ==");
        out.close();
        System.out.println("probe4 done");
    }

    private static void dumpSongs(PrintStream out, String body) {
        try {
            JSONArray list = new JSONObject(body).optJSONArray("list");
            if (list == null || list.length() == 0) {
                out.println("    (空 list) " + clip(body, 150));
                return;
            }
            for (int j = 0; j < list.length(); j++) {
                JSONObject s = list.getJSONObject(j);
                String singer = "";
                JSONArray sg = s.optJSONArray("singers");
                if (sg != null && sg.length() > 0) singer = sg.getJSONObject(0).optString("name", "");
                out.println("    " + (j + 1) + ". " + s.optString("name") + " / " + singer
                        + " accomp=" + s.optInt("accomp", -1) + " origin=" + s.optInt("origin", -1)
                        + " tid=" + s.optString("tid", ""));
            }
        } catch (Exception e) {
            out.println("    解析失败 " + e + " body=" + clip(body, 200));
        }
    }

    // ==================== uiprobe：spider 新数据链冒烟（K歌页/壳接入前置） ====================
    // 场景：本地库未就绪（PC 无 SQLiteDatabase，MuseDb.ensureReady(null) 跳过）
    // → 验证 homeContent 硬编码兜底 11 tab、categoryContent mad-api 实时拉榜、搜索 mad-api 兜底

    private static void runUiProbe() throws Exception {
        String outPath = System.getProperty("java.io.tmpdir") + "\\madong_uiprobe_out.txt";
        PrintStream out = new PrintStream(new FileOutputStream(outPath), true, "UTF-8");
        System.out.println("uiprobe running, output -> " + outPath);

        com.github.catvod.spider.Maidongktv sp = new com.github.catvod.spider.Maidongktv();

        // 1. homeContent：期望 11 tab（9 官方榜兜底 + 戏曲 + 歌单）
        out.println("== [1] homeContent classes ==");
        try {
            JSONObject home = new JSONObject(sp.homeContent(true));
            JSONArray classes = home.optJSONArray("class");
            out.println("tab 数=" + (classes == null ? 0 : classes.length()));
            for (int i = 0; i < (classes == null ? 0 : classes.length()); i++) {
                out.println("    " + classes.getJSONObject(i).optString("type_name")
                        + " -> " + classes.getJSONObject(i).optString("type_id"));
            }
        } catch (Exception e) {
            out.println("homeContent FAIL: " + e);
        }

        // 2. categoryContent 热歌榜（mad-api 实时）：期望官方排序歌曲
        out.println("\n== [2] categoryContent qq_top_26 page1 前 5 ==");
        try {
            JSONObject resp = new JSONObject(sp.categoryContent("qq_top_26", "1", true, new LinkedHashMap<String, String>()));
            JSONArray list = resp.optJSONArray("list");
            out.println("page=" + resp.optInt("page") + " pagecount=" + resp.optInt("pagecount") + " 本页=" + (list == null ? 0 : list.length()));
            for (int i = 0; i < Math.min(5, list == null ? 0 : list.length()); i++) {
                JSONObject v = list.getJSONObject(i);
                out.println("    " + v.optString("vod_name") + " / " + v.optString("vod_remarks")
                        + " id=" + v.optString("vod_id") + " pic=" + clip(v.optString("vod_pic"), 60));
            }
        } catch (Exception e) {
            out.println("categoryContent FAIL: " + e);
        }

        // 3. categoryContent opera（库未就绪）：期望空 list 不炸
        out.println("\n== [3] categoryContent opera（本地库未就绪） ==");
        try {
            String resp = sp.categoryContent("opera", "1", true, new LinkedHashMap<String, String>());
            out.println("resp=" + clip(resp, 150));
        } catch (Exception e) {
            out.println("opera FAIL: " + e);
        }

        // 4. searchContent：本地库未就绪 → mad-api 兜底
        out.println("\n== [4] searchContent 天龙八部 ==");
        try {
            JSONObject resp = new JSONObject(sp.searchContent("天龙八部", false, "1"));
            JSONArray list = resp.optJSONArray("list");
            out.println("本页=" + (list == null ? 0 : list.length()));
            for (int i = 0; i < Math.min(5, list == null ? 0 : list.length()); i++) {
                JSONObject v = list.getJSONObject(i);
                out.println("    " + v.optString("vod_name") + " / " + v.optString("vod_remarks") + " id=" + v.optString("vod_id"));
            }
        } catch (Exception e) {
            out.println("searchContent FAIL: " + e);
        }

        // 5. playerContent（第 2 步第一首的 id）+ accomp 字段
        out.println("\n== [5] playerContent 取流+accomp ==");
        try {
            JSONObject resp = new JSONObject(sp.categoryContent("qq_top_26", "1", true, new LinkedHashMap<String, String>()));
            String firstId = resp.optJSONArray("list").getJSONObject(0).optString("vod_id");
            JSONObject play = new JSONObject(sp.playerContent("麦动K歌", firstId, new ArrayList<String>()));
            out.println("url=" + clip(play.optString("url", ""), 70));
            out.println("trackMode=" + play.optString("trackMode") + " accomp=" + play.optInt("accomp", -1)
                    + " lyricLen=" + play.optString("lyric", "").length());
        } catch (Exception e) {
            out.println("playerContent FAIL: " + e);
        }

        out.println("\n== uiprobe 完成 ==");
        out.close();
        System.out.println("uiprobe done");
    }
}
