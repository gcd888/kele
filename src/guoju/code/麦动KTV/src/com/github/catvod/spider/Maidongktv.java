package com.github.catvod.spider;

import android.util.Log;

import com.github.catvod.crawler.Spider;
import com.github.catvod.spider.maidongktv.LyricFetcher;
import com.github.catvod.spider.maidongktv.MuseApi;
import com.github.catvod.spider.maidongktv.MuseDatabase;
import com.github.catvod.spider.maidongktv.MuseDb;
import com.github.catvod.spider.maidongktv.SongGateway;
import com.github.catvod.spider.maidongktv.ThunderDecrypt;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 麦动K歌 Spider（csp_Maidongktv）。
 *
 * 取流链路（与欢唱K歌官方曲库同生态，但走免激活第三方网关）：
 *   曲库：MuseApi（mconn.cherryonline.cn/mad-api：conf/get → device-id/get → login
 *         → box-info/create → song/get-page / singer/get-page），Song.id 即 musicno；
 *   取流：SongGateway（w.w345.my 等第三方网关：i.php 取 token → do.php 取
 *         MPEG-TS 直链，两次 MD5 签名，裸 Socket 干净请求过风控）；
 *   播放：直链为 Thunder 加密 TS（512 头 + AES/ECB 分段加密），走本地代理
 *         proxy() 下载 → ThunderDecrypt 解密 → Range 回吐明文 TS（与欢唱K歌同模式）。
 *
 * 伴唱：源文件为双音轨 TS（视频 + 原唱 mp2 音轨 + 伴奏 mp2 音轨），壳侧 trackMode=multi
 *       selectTrack 切音轨（原唱=第 1 条、伴奏=最后 1 条），默认播第 1 条=原唱。
 */
public class Maidongktv extends Spider {

    private static final String TAG = "maidongktv";
    private static final int PAGE_COUNT = 30;
    private static final String FLAG = "麦动K歌";

    /**
     * 官方分类榜单硬编码兜底（本地库未就绪时 homeContent 仍可展示）。
     * id 为官方固定主键（2026-11-17 整库盘点），顺序=rank_type 升序（蓝图 rankPlaylists 同款）。
     * mad-api song/get-page 按 playlist_id 过滤已探针实证（uuid 与 qq_top_N 两种格式均可用）。
     */
    private static final String[][] FALLBACK_RANKS = {
            {"4f7e54dc-3ab9-4598-a11a-d06d6bf65c72", "新歌榜"},
            {"qq_top_26", "热歌榜"},
            {"qq_top_62", "飙升榜"},
            {"qq_top_60", "抖音排行榜"},
            {"qq_top_5", "内地榜"},
            {"qq_top_59", "香港地区榜"},
            {"qq_top_61", "台湾地区榜"},
            {"qq_top_4", "流行指数榜"},
            {"cfbab496-a65c-4701-881e-3652c8bf9717", "劲歌热舞"},
    };

    private final MuseApi api = new MuseApi();

    /** tid → Song 缓存（detailContent/playerContent 显示与取编号用）。 */
    private static final Map<String, MuseApi.Song> SONG_CACHE = Collections.synchronizedMap(
            new LinkedHashMap<String, MuseApi.Song>(64, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, MuseApi.Song> eldest) {
                    return size() > 2048;
                }
            });

    /** singerId → Singer 缓存。 */
    private static final Map<String, MuseApi.Singer> SINGER_CACHE = Collections.synchronizedMap(
            new LinkedHashMap<String, MuseApi.Singer>(64, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, MuseApi.Singer> eldest) {
                    return size() > 2048;
                }
            });

    /** tid → 网关取到的加密 TS 直链（proxy 下载用）。 */
    private static final Map<String, String> URL_CACHE = Collections.synchronizedMap(
            new LinkedHashMap<String, String>(16, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > 64;
                }
            });

    /** tid → 解密后的 TS 数据缓存（避免重复下载解密，最多 4 首）。 */
    private static final Map<String, byte[]> TS_CACHE = Collections.synchronizedMap(
            new LinkedHashMap<String, byte[]>(4, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) {
                    return size() > 4;
                }
            });

    private String sk() {
        return siteKey == null || siteKey.isEmpty() ? "maidongktv" : siteKey;
    }

    /** 歌手 id 是 UUID（含 '-'），歌曲 id 是纯数字。 */
    private static boolean isSingerId(String id) {
        return id != null && id.length() == 36 && id.indexOf('-') > 0;
    }

    /**
     * 歌单/榜单 id：官方固定 id（qq_top_N / song_opera_playlist_xxx）或 uuid。
     * categoryContent 里 uuid 参数只会来自 homeContent 的榜单/歌单 tab（歌手路由是固定串 "singer"）；
     * detailContent 里 uuid 需进一步区分歌手/歌单（见 detailContent 路由）。
     */
    private static boolean isPlaylistId(String id) {
        return id != null && (id.startsWith("qq_top_")
                || id.startsWith("song_opera_")
                || (id.length() == 36 && id.indexOf('-') > 0));
    }

    private static void cacheSongs(MuseApi.Song[] songs) {
        for (MuseApi.Song s : songs) SONG_CACHE.put(s.id, s);
    }

    /** 歌单/榜单 id → {name, pic} 缓存（opera/playlist 网格输出时填充，playlistDetail 显示用）。 */
    private static final Map<String, String[]> PLIST_CACHE = Collections.synchronizedMap(
            new LinkedHashMap<String, String[]>(16, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String[]> eldest) {
                    return size() > 512;
                }
            });

    /** 歌单网格项（opera/playlist tab 列表）。 */
    private static JSONObject playlistItem(String[] p) throws org.json.JSONException {
        // p = {id, name, song_count, cover}
        PLIST_CACHE.put(p[0], new String[]{p[1], p[3]});
        JSONObject v = new JSONObject();
        v.put("vod_id", p[0]);
        v.put("vod_name", p[1]);
        v.put("vod_pic", p[3]);
        v.put("vod_remarks", p[2] + "首");
        // 卡片类型显式标注（壳端网格路由用；mad-api 歌曲卡 vod_id 也可能是 UUID 曲库 id，
        // 壳不得再用「36 位含 -」启发式判歌单，以下发 vod_tag 为准）
        v.put("vod_tag", "playlist");
        return v;
    }

    private static JSONObject songItem(MuseApi.Song s) throws org.json.JSONException {
        JSONObject v = new JSONObject();
        v.put("vod_id", s.id);
        v.put("vod_name", s.name);
        v.put("vod_pic", s.singerImage);
        v.put("vod_remarks", s.singer);
        v.put("vod_tag", "song");
        return v;
    }

    // ============================ 首页 / 分类 ============================

    @Override
    public String homeContent(boolean filter) {
        try {
            // 惰性触发本地曲库就绪（后台版本检查/整库下载，不阻塞本次请求）
            MuseDb.ensureReady(mContext);
            JSONObject result = new JSONObject();
            JSONArray classes = new JSONArray();
            // 官方分类榜单（本地库 rankPlaylists 优先——官方排序与歌数实时；
            // 未就绪时用硬编码兜底：官方固定主键，mad-api playlist_id 过滤可用）
            boolean ranked = false;
            MuseDatabase db = MuseDb.db();
            if (db != null) {
                try {
                    for (String[] r : db.rankPlaylists()) {
                        classes.put(new JSONObject().put("type_id", r[0]).put("type_name", r[1]));
                    }
                    ranked = classes.length() > 0;
                } catch (Exception e) {
                    Log.w(TAG, "rankPlaylists FAIL: " + e);
                }
            }
            if (!ranked) {
                for (String[] r : FALLBACK_RANKS) {
                    classes.put(new JSONObject().put("type_id", r[0]).put("type_name", r[1]));
                }
            }
            // 二级入口：戏曲（19 剧种）/ 歌单（248 分类歌单），走本地库（未就绪时 categoryContent 空列表降级）
            classes.put(new JSONObject().put("type_id", "opera").put("type_name", "戏曲"));
            classes.put(new JSONObject().put("type_id", "playlist").put("type_name", "歌单"));
            result.put("class", classes);
            return result.toString();
        } catch (Exception e) {
            Log.e(TAG, "homeContent FAIL: " + e);
            return "";
        }
    }

    @Override
    public String categoryContent(String tid, String pg, boolean filter, HashMap<String, String> extend) {
        try {
            MuseDb.ensureReady(mContext);
            int page = 1;
            try { page = Integer.parseInt(pg); } catch (Exception ignored) {}
            if (page < 1) page = 1;

            JSONArray list = new JSONArray();
            int returned;
            if ("opera".equals(tid)) {
                // 戏曲 19 剧种歌单网格（本地库）
                MuseDatabase db = MuseDb.db();
                if (db != null) {
                    for (String[] p : db.tagGroupPlaylists("戏曲")) list.put(playlistItem(p));
                }
                returned = list.length();
            } else if ("playlist".equals(tid)) {
                // 248 分类歌单网格（本地库分页）
                MuseDatabase db = MuseDb.db();
                if (db != null) {
                    for (String[] p : db.categoryPlaylists((page - 1) * PAGE_COUNT, PAGE_COUNT)) {
                        list.put(playlistItem(p));
                    }
                }
                returned = list.length();
            } else if (isPlaylistId(tid)) {
                // 官方榜/歌单歌曲：mad-api 实时拉（官方最新排序，已探针实证），
                // 失败/空回退本地库（曲库每日一更，兜底数据前一天为最新）
                MuseApi.Song[] songs = new MuseApi.Song[0];
                try {
                    songs = api.getSongsByPlaylist(tid, page, PAGE_COUNT);
                } catch (Exception e) {
                    Log.w(TAG, "getSongsByPlaylist FAIL " + tid + ": " + e);
                }
                if (songs.length == 0) {
                    MuseDatabase db = MuseDb.db();
                    if (db != null) {
                        songs = db.songsInPlaylist(tid, (page - 1) * PAGE_COUNT, PAGE_COUNT)
                                .toArray(new MuseApi.Song[0]);
                    }
                }
                cacheSongs(songs);
                returned = songs.length;
                for (MuseApi.Song s : songs) list.put(songItem(s));
            } else if ("singer".equals(tid)) {
                // 歌星键盘搜索：壳端 extend 传 keyword（2026-11-26 二级页键盘）
                String singerKeyword = extend == null ? "" : extend.get("keyword");
                MuseApi.Singer[] singers = api.getSingers(singerKeyword == null ? "" : singerKeyword, page, PAGE_COUNT);
                returned = singers.length;
                for (MuseApi.Singer s : singers) {
                    SINGER_CACHE.put(s.id, s);
                    JSONObject v = new JSONObject();
                    v.put("vod_id", s.id);
                    v.put("vod_name", s.name);
                    v.put("vod_pic", s.image);
                    v.put("vod_remarks", s.type);
                    v.put("vod_tag", "singer");
                    list.put(v);
                }
            } else {
                // hot / new：本地库推荐序优先，未就绪走 mad-api 热门分页
                MuseApi.Song[] songs = new MuseApi.Song[0];
                MuseDatabase db = MuseDb.db();
                if (db != null) {
                    songs = db.hotSongs((page - 1) * PAGE_COUNT, PAGE_COUNT).toArray(new MuseApi.Song[0]);
                }
                if (songs.length == 0) {
                    songs = api.getSongs(page, PAGE_COUNT);
                }
                cacheSongs(songs);
                returned = songs.length;
                for (MuseApi.Song s : songs) list.put(songItem(s));
            }
            JSONObject result = new JSONObject();
            result.put("page", page);
            result.put("pagecount", returned < PAGE_COUNT ? page : page + 1);
            result.put("limit", PAGE_COUNT);
            result.put("total", list.length());
            result.put("list", list);
            return result.toString();
        } catch (Exception e) {
            Log.e(TAG, "categoryContent FAIL: " + e);
            return "{\"list\":[]}";
        }
    }

    // ============================ 搜索 ============================

    @Override
    public String searchContent(String key, boolean quick) {
        return searchContent(key, quick, "1");
    }

    @Override
    public String searchContent(String key, boolean quick, String pg) {
        try {
            String keyword = key == null ? "" : key.trim();
            if (keyword.isEmpty()) return "{\"list\":[]}";
            MuseDb.ensureReady(mContext);
            int page = 1;
            try { page = Integer.parseInt(pg); } catch (Exception ignored) {}
            if (page < 1) page = 1;

            JSONArray list = new JSONArray();
            int returned;
            // 本地库优先：70 万首秒查（拼音首字母/全拼/中文子串）且不依赖网络；
            // 未就绪或 0 命中（曲库每日一更，可能有当日新歌）→ mad-api 兜底
            MuseApi.Song[] songs = new MuseApi.Song[0];
            boolean localSearched = false;
            MuseDatabase db = MuseDb.db();
            if (db != null) {
                try {
                    songs = db.searchSongs(keyword, (page - 1) * PAGE_COUNT, PAGE_COUNT)
                            .toArray(new MuseApi.Song[0]);
                    localSearched = true;
                } catch (Exception e) {
                    Log.w(TAG, "local search FAIL: " + e);
                }
            }
            if (songs.length == 0
                    && (!localSearched || page == 1 && db != null && db.searchSongsCount(keyword) == 0)) {
                songs = api.getSongs(keyword, page, PAGE_COUNT);
            }
            cacheSongs(songs);
            returned = songs.length;
            for (MuseApi.Song s : songs) list.put(songItem(s));
            JSONObject result = new JSONObject();
            result.put("page", page);
            result.put("pagecount", returned < PAGE_COUNT ? page : page + 1);
            result.put("limit", PAGE_COUNT);
            result.put("total", list.length());
            result.put("list", list);
            return result.toString();
        } catch (Exception e) {
            Log.e(TAG, "searchContent FAIL kw=" + key + ": " + e);
            return "{\"list\":[]}";
        }
    }

    // ============================ 跨源比选（action） ============================

    /**
     * 壳 MusicSession 跨源比选：其它源的歌在本源取流失败时，用
     * action(search:all:「歌名 歌手」) 在本源曲库找同曲替代。
     * 返回格式与 MusicCore.action 对齐：{"songs":[{id,name,artist,duration}]}。
     */
    @Override
    public String action(String action) {
        if (action == null || !action.startsWith("search:all:")) return null;
        String keyword = action.substring("search:all:".length()).trim();
        try {
            JSONArray arr = new JSONArray();
            if (!keyword.isEmpty()) {
                // K歌服务端只匹配歌名/拼音首字母，不含歌手名：原词搜空时按空格逐级去尾重搜，最多去 2 次
                MuseApi.Song[] songs = api.getSongs(keyword, 1, PAGE_COUNT);
                String kw = keyword;
                for (int i = 0; i < 2 && songs.length == 0; i++) {
                    int sp = kw.lastIndexOf(' ');
                    if (sp <= 0) break;
                    kw = kw.substring(0, sp).trim();
                    if (kw.isEmpty()) break;
                    songs = api.getSongs(kw, 1, PAGE_COUNT);
                }
                Log.i(TAG, "action search kw=" + keyword + " -> " + songs.length + " songs");
                cacheSongs(songs);
                for (MuseApi.Song s : songs) {
                    JSONObject o = new JSONObject();
                    o.put("id", s.id);
                    o.put("name", s.name);
                    o.put("artist", s.singer);
                    o.put("duration", 0L); // K歌接口无时长字段：交由壳实测探测判定
                    arr.put(o);
                }
            }
            JSONObject root = new JSONObject();
            root.put("songs", arr);
            return root.toString();
        } catch (Exception e) {
            Log.e(TAG, "action FAIL " + action + ": " + e);
            return "{\"songs\":[]}";
        }
    }

    // ============================ 详情 ============================

    @Override
    public String detailContent(List<String> ids) {
        if (ids == null || ids.isEmpty()) return "";
        String id = ids.get(0);
        try {
            JSONObject v;
            if (id.matches("\\d+")) {
                v = songDetail(id);
            } else if (id.startsWith("qq_top_") || id.startsWith("song_opera_")) {
                // 官方固定歌单 id（榜单 qq_top_N / 戏曲 song_opera_playlist_xxx）
                v = playlistDetail(id);
            } else if (SINGER_CACHE.containsKey(id)) {
                v = singerDetail(id);
            } else if (MuseDb.db() != null && MuseDb.db().isPlaylist(id)) {
                // uuid 歌单（劲歌热舞/新歌榜/分类歌单）
                v = playlistDetail(id);
            } else {
                v = singerDetail(id);
            }
            JSONObject root = new JSONObject();
            root.put("list", new JSONArray().put(v));
            return root.toString();
        } catch (Exception e) {
            Log.e(TAG, "detailContent FAIL id=" + id + ": " + e);
            return "";
        }
    }

    /** 歌手详情：翻页拉全量歌曲，集数=歌曲。 */
    private JSONObject singerDetail(String singerId) throws Exception {
        MuseApi.Singer cached = SINGER_CACHE.get(singerId);
        String singerName = cached == null ? "" : cached.name;
        String pic = cached == null ? "" : cached.image;

        StringBuilder play = new StringBuilder();
        int page = 1;
        final int PAGE = 50, MAX_PAGES = 10; // 上限 500 首
        while (page <= MAX_PAGES) {
            MuseApi.Song[] songs = api.getSongsBySinger(singerId, page, PAGE);
            for (MuseApi.Song s : songs) {
                SONG_CACHE.put(s.id, s);
                if (play.length() > 0) play.append("#");
                // 歌名里的 # / $ 会破坏 vod_play_url 分隔符，替换为全角
                String epName = s.name.replace("#", "＃").replace("$", "＄");
                play.append(epName).append("$").append(s.id);
            }
            if (songs.length < PAGE) break;
            page++;
        }
        if (singerName.isEmpty()) {
            for (MuseApi.Song s : SONG_CACHE.values()) {
                if (!s.singer.isEmpty()) { singerName = s.singer; break; }
            }
        }

        JSONObject v = new JSONObject();
        v.put("vod_id", singerId);
        v.put("vod_name", singerName.isEmpty() ? singerId : singerName);
        v.put("vod_pic", pic);
        v.put("vod_remarks", cached == null ? "" : cached.type);
        v.put("vod_play_from", FLAG);
        v.put("vod_play_url", play.toString());
        return v;
    }

    /** 单曲详情。 */
    private JSONObject songDetail(String id) throws Exception {
        MuseApi.Song cached = SONG_CACHE.get(id);
        JSONObject v = new JSONObject();
        v.put("vod_id", id);
        v.put("vod_name", cached == null ? id : cached.name);
        v.put("vod_pic", cached == null ? "" : cached.singerImage);
        v.put("vod_remarks", cached == null ? "" : cached.singer);
        v.put("vod_play_from", FLAG);
        v.put("vod_play_url", "播放$" + id);
        return v;
    }

    /**
     * 歌单/榜单详情：展开歌单歌曲全集数（与歌手详情同构）。
     * 本地库全量翻页优先（曲库每日一更，最多差一天），mad-api 实时兜底。
     */
    private JSONObject playlistDetail(String playlistId) throws Exception {
        String name = "";
        String pic = "";
        String[] cached = PLIST_CACHE.get(playlistId);
        if (cached != null) {
            name = cached[0];
            pic = cached[1];
        }
        StringBuilder play = new StringBuilder();
        int total = 0;

        MuseDatabase db = MuseDb.db();
        if (db != null) {
            try {
                if (name.isEmpty()) {
                    String[] info = db.playlistInfo(playlistId);
                    if (info != null) {
                        name = info[0];
                        pic = pic.isEmpty() ? info[1] : pic;
                    }
                }
                int count = db.songsInPlaylistCount(playlistId);
                final int PAGE = 50;
                for (int offset = 0; offset < count && offset < 1000; offset += PAGE) {
                    for (MuseApi.Song s : db.songsInPlaylist(playlistId, offset, PAGE)) {
                        appendPlaySong(play, s);
                        total++;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "playlistDetail local FAIL " + playlistId + ": " + e);
            }
        }
        if (total == 0) {
            // mad-api 兜底（本地库未就绪/歌单未收录）
            int page = 1;
            final int PAGE = 50, MAX_PAGES = 10;
            while (page <= MAX_PAGES) {
                MuseApi.Song[] songs = api.getSongsByPlaylist(playlistId, page, PAGE);
                if (songs.length == 0) break;
                cacheSongs(songs);
                for (MuseApi.Song s : songs) appendPlaySong(play, s);
                total += songs.length;
                if (songs.length < PAGE) break;
                page++;
            }
        }

        JSONObject v = new JSONObject();
        v.put("vod_id", playlistId);
        v.put("vod_name", name.isEmpty() ? playlistId : name);
        v.put("vod_pic", pic);
        v.put("vod_remarks", total + "首");
        v.put("vod_play_from", FLAG);
        v.put("vod_play_url", play.toString());
        return v;
    }

    /** 详情页集数串拼接（歌名$id，分隔符防污染转全角）。 */
    private static void appendPlaySong(StringBuilder play, MuseApi.Song s) {
        if (play.length() > 0) play.append("#");
        String epName = s.name.replace("#", "＃").replace("$", "＄");
        play.append(epName).append("$").append(s.id);
    }

    // ============================ 播放 ============================

    @Override
    public String playerContent(String flag, String id, List<String> vipFlags) {
        try {
            // 麦动 musicno 为纯数字；异源 uid（netease_xxx 等）串入时直接报错返回，
            // 避免拿异源 id 白打一趟登录+取流接口
            if (id == null || (!id.matches("\\d+") && !isSingerId(id))) {
                Log.w(TAG, "playerContent skip foreign id=" + id);
                return errorResult(flag, "非麦动K歌曲目");
            }
            // 预取直链（触发网关 i.php/do.php），确保 proxy 时缓存命中。
            // 直链是 Thunder 加密 TS（512 头 + AES/ECB 分段），不能直接交给播放器，
            // 必须经 proxy() 本地解密后回吐明文 TS（与欢唱K歌同模式）。
            // id 允许 UUID（曲库 id，K歌页/详情页vod_id）与纯数字（网关编号）两种，resolveUrl 统一映射。
            String url = resolveUrl(id);
            if (url == null) {
                return errorResult(flag, "取流失败：全部源不可用（源站风控 403 需更换公网 IP）");
            }
            JSONObject result = new JSONObject();
            result.put("parse", 0);
            result.put("playUrl", "");
            result.put("header", new JSONObject());
            result.put("flag", flag == null || flag.isEmpty() ? FLAG : flag);
            result.put("url", "proxy://do=play&siteKey=" + sk() + "&tid=" + id);
            // 歌词：mad-api 不下发，按歌名+歌手从网易云匹配 LRC（失败空串不影响播放）
            MuseApi.Song song = SONG_CACHE.get(id);
            result.put("lyric", song == null ? "" : LyricFetcher.fetch(song.name, song.singer));
            result.put("klyric", "");
            result.put("accompany", "");
            // 伴奏可用标志（mad-api/本地库下发，>0=有伴奏）：壳按它显隐「伴唱」按钮——
            // 麦动 TS 为双音轨（原唱+伴奏 mp2），平台源歌曲无伴奏音轨时不显示
            result.put("accomp", song == null ? 1 : song.accomp > 0 ? 1 : 0);
            // multi：TS 为双音轨结构（ffprobe 实测 1 视频 + 2 条 mp2 stereo，第 1 条=原唱、
            // 第 2 条=伴奏，能量曲线 20-50s 人声段 track1 显著高于 track2），壳 multi 模式
            // selectTrack 切音轨（原唱=第 1 条、伴奏=最后 1 条），默认播第 1 条=原唱 ✓
            result.put("trackMode", "multi");
            // TS 自带 MV 画面：MV 态播同一流露出视频面（不走跨源 MV 搜索）
            result.put("mv", "proxy://do=play&siteKey=" + sk() + "&tid=" + id);
            return result.toString();
        } catch (Exception e) {
            Log.e(TAG, "playerContent FAIL id=" + id + ": " + e);
            return errorResult(flag, "获取播放数据失败：" + e.getMessage());
        }
    }

    /** 网关取直链并落缓存：页面 id（UUID 曲库 id 或纯数字编号）统一映射到网关编号 musicno。 */
    private String resolveUrl(String pageId) {
        if (pageId == null || pageId.isEmpty()) return null;
        String cached = URL_CACHE.get(pageId);
        if (cached != null) return cached;
        MuseApi.Song song = SONG_CACHE.get(pageId);
        String no = pageId;
        if (song != null && song.tid.matches("\\d+")) no = song.tid;
        if (!no.matches("\\d+")) return null;
        String url = SongGateway.resolve(no, "720", false);
        if (url == null && song != null && !song.tid.equals(no) && song.tid.matches("\\d+")) {
            // 容错：mad-api 的 id 与第三方网关编号不同源时，用 tid 再试一次
            url = SongGateway.resolve(song.tid, "720", false);
        }
        if (url != null && !url.isEmpty()) URL_CACHE.put(pageId, url);
        return url;
    }

    // ============================ 本地代理 ============================

    @Override
    public Object[] proxy(Map<String, String> params) {
        try {
            if (!"play".equals(params.get("do"))) return null;
            String tid = params.get("tid");
            if (tid == null || tid.isEmpty()) {
                Log.e(TAG, "proxy missing tid");
                return null;
            }

            // 解析 Range
            String range = params.get("__range");
            if (range == null || range.isEmpty()) range = params.get("range");
            if (range == null || range.isEmpty()) range = "bytes=0-";
            Matcher m = Pattern.compile("bytes=(\\d+)-(\\d*)").matcher(range);
            if (!m.find()) {
                Log.e(TAG, "proxy bad range=" + range);
                return null;
            }
            long start = Long.parseLong(m.group(1));
            String endStr = m.group(2);
            long end = endStr.isEmpty() ? Long.MAX_VALUE : Long.parseLong(endStr);

            byte[] ts = getDecryptedTs(tid);
            long total = ts.length;
            long realEnd = Math.min(end, total - 1);
            if (start >= total) {
                Map<String, String> h = new LinkedHashMap<>();
                h.put("Content-Length", "0");
                return new Object[]{416, "text/plain", new java.io.ByteArrayInputStream(new byte[0]), h};
            }
            if (realEnd < start) realEnd = start;

            int len = (int) (realEnd - start + 1);
            byte[] body = new byte[len];
            System.arraycopy(ts, (int) start, body, 0, len);

            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Range", "bytes " + start + "-" + realEnd + "/" + total);
            headers.put("Accept-Ranges", "bytes");
            headers.put("Content-Type", "video/mp2t");
            Log.i(TAG, "proxy 服务 tid=" + tid + " range=" + start + "-" + realEnd + "/" + total);
            return new Object[]{206, "video/mp2t", new java.io.ByteArrayInputStream(body), headers};
        } catch (Exception e) {
            Log.e(TAG, "proxy FAIL tid=" + params.get("tid") + ": " + e);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Length", "0");
            // 用 500 不用 502：NanoHTTPD 2.3.1 Status 枚举缺 502
            return new Object[]{500, "text/plain", new java.io.ByteArrayInputStream(new byte[0]), headers};
        }
    }

    /** 下载加密文件 → Thunder 解密 → 缓存明文 TS。 */
    private byte[] getDecryptedTs(String tid) throws Exception {
        byte[] cached = TS_CACHE.get(tid);
        if (cached != null) return cached;

        String url = URL_CACHE.get(tid);
        if (url == null || url.isEmpty()) {
            url = resolveUrl(tid);
            if (url == null) throw new RuntimeException("取流失败：全部源不可用 tid=" + tid);
        }
        Log.i(TAG, "下载加密媒体 tid=" + tid + " url=" + url);
        byte[] fileData = MuseApi.downloadFull(url);
        Log.i(TAG, "已下载 " + fileData.length + " bytes，解密中...");

        byte[] ts = ThunderDecrypt.decryptAll(fileData);
        Log.i(TAG, "解密完成 ts size=" + ts.length);
        URL_CACHE.remove(tid); // 直链一次性（token 时效），下载完即弃
        TS_CACHE.put(tid, ts);
        return ts;
    }

    private String errorResult(String flag, String msg) {
        try {
            JSONObject err = new JSONObject();
            err.put("msg", msg);
            err.put("flag", flag == null || flag.isEmpty() ? FLAG : flag);
            err.put("url", "");
            err.put("parse", 0);
            return err.toString();
        } catch (Exception ignored) {
            return "";
        }
    }
}
