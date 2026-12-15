package com.github.catvod.spider.maidongktv;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.util.Log;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * 果果K歌精简曲库本地查询层（方案 B+ 单表物化，schema 见 kele/tools/build_muse_db.py）。
 *
 * 库结构（2026-11-25 精简库 gg_ktv.db 实测 125MB，官方整库 965MB 的 ~13%）：
 *   songs ~70.9 万首单表（tid/name/name_cap/name_full/name_trim/lang/accomp/
 *   rec_score/local_hot_score/hot_score/singer_names 物化/singer_image 物化/
 *   deleted_at 全 NULL 兼容列），4 索引（cap 前缀/full 前缀/rec 排序）；
 *   playlists 276 / playlist_songs 43,014(song_rid 整型 join) / tag_groups 11；
 *   singers/song_singer_relations 已删（歌星页走 mad-api，songsBySinger 同步移除）。
 *
 * 检索策略（蓝图优化版）：latin 关键词走 name_cap/name_full GLOB 前缀（命中索引，快）；
 * 中文关键词走 name_trim/name LIKE（本来就走全表扫描，单表更少列每行更快）。
 */
public final class MuseDatabase {

    private static final String TAG = "musedatabase";
    private static final String DEFAULT_CDN_PATH = "https://pub.mcdn.cherryonline.cn/";
    /** 搜索计数上限：达到即视为足够多，终止 COUNT 扫描（蓝图同款）。 */
    private static final int SEARCH_COUNT_CAP = 2000;

    /**
     * 歌曲查询标准列（精简库单表直查，替代官方两表 join+相关子查询）：
     * tid/name/lang/accomp/hot_score + 物化歌手名串 + 物化首歌手图。
     */
    private static final String SONG_SELECT =
            "SELECT s.tid, s.name, s.lang, s.accomp, s.hot_score, " +
                    "s.singer_names, s.singer_image " +
                    "FROM songs s ";

    /** 推荐序（蓝图同款：rec/local-hot/hot 复合索引，DESC 已把 NULL 放最后）。 */
    private static final String RECOMMEND_ORDER =
            "ORDER BY s.rec_score DESC, s.local_hot_score DESC, s.hot_score DESC";

    private final SQLiteDatabase db;
    private String cdnPath = DEFAULT_CDN_PATH;

    private MuseDatabase(SQLiteDatabase db) {
        this.db = db;
        readCdnPath();
    }

    /** 只读打开；失败返回 null（调用方回退 mad-api）。 */
    public static MuseDatabase open(File file) {
        try {
            SQLiteDatabase db = SQLiteDatabase.openDatabase(
                    file.getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS);
            return new MuseDatabase(db);
        } catch (Exception e) {
            Log.e(TAG, "打开曲库失败: " + file.getAbsolutePath() + " " + e);
            return null;
        }
    }

    public void close() {
        try { db.close(); } catch (Exception ignored) {}
    }

    public boolean isOpen() {
        try { return db.isOpen(); } catch (Exception e) { return false; }
    }

    // ============================ 歌单 / 榜单 ============================

    /** 官方分类榜单（type=2，共 9 个）：{id, name, song_count}。 */
    public List<String[]> rankPlaylists() {
        return rows(
                "SELECT id, name, song_count FROM playlists " +
                        "WHERE deleted_at IS NULL AND type=2 " +
                        "ORDER BY CASE WHEN rank_type IS NULL THEN 1 ELSE 0 END, rank_type ASC, rec_score DESC",
                null,
                cursor -> new String[]{cursor.getString(0), cursor.getString(1), cursor.getString(2)});
    }

    /** 分类歌单（type=1，248 个）：{id, name, song_count, cover}。 */
    public List<String[]> categoryPlaylists(int offset, int limit) {
        return rows(
                "SELECT id, name, song_count, image FROM playlists " +
                        "WHERE deleted_at IS NULL AND type=1 " +
                        "ORDER BY CASE WHEN rec_score IS NULL THEN 1 ELSE 0 END, rec_score DESC, hot_score DESC " +
                        "LIMIT ? OFFSET ?",
                new String[]{String.valueOf(limit), String.valueOf(offset)},
                cursor -> new String[]{cursor.getString(0), cursor.getString(1),
                        cursor.getString(2), cdnImg(cursor.getString(3), 300, 200)});
    }

    public int categoryPlaylistCount() {
        return count("SELECT COUNT(*) FROM playlists WHERE deleted_at IS NULL AND type=1", null);
    }

    /**
     * 标签组歌单（如「戏曲」→ 19 剧种 type=3 歌单）：{id, name, song_count, cover}。
     * 组名→tags JSON→按组内配置顺序返回（蓝图同款）。
     */
    public List<String[]> tagGroupPlaylists(String groupName) {
        if (groupName == null || groupName.trim().isEmpty()) return new ArrayList<>();
        List<String[]> tagRows = rows(
                "SELECT tags FROM tag_groups WHERE deleted_at IS NULL AND name=? AND type=1 ORDER BY sort_no LIMIT 1",
                new String[]{groupName.trim()},
                cursor -> new String[]{cursor.getString(0)});
        if (tagRows.isEmpty() || tagRows.get(0)[0] == null) return new ArrayList<>();
        List<String> names = new ArrayList<>();
        try {
            org.json.JSONArray arr = new org.json.JSONArray(tagRows.get(0)[0]);
            for (int i = 0; i < arr.length(); i++) {
                String t = arr.optString(i, "");
                if (!t.isEmpty()) names.add(t);
            }
        } catch (Exception e) {
            return new ArrayList<>();
        }
        if (names.isEmpty()) return new ArrayList<>();
        StringBuilder placeholders = new StringBuilder();
        String[] args = new String[names.size()];
        for (int i = 0; i < names.size(); i++) {
            if (i > 0) placeholders.append(',');
            placeholders.append('?');
            args[i] = names.get(i);
        }
        List<String[]> all = rows(
                "SELECT id, name, song_count, image FROM playlists " +
                        "WHERE deleted_at IS NULL AND type=3 AND name IN (" + placeholders + ")",
                args,
                cursor -> new String[]{cursor.getString(0), cursor.getString(1),
                        cursor.getString(2), cdnImg(cursor.getString(3), 300, 200)});
        // 按组内 tags 顺序重排
        List<String[]> sorted = new ArrayList<>();
        for (String name : names) {
            for (String[] r : all) {
                if (name.equals(r[1])) { sorted.add(r); break; }
            }
        }
        return sorted;
    }

    /** 歌单/榜单内歌曲（playlist_songs 映射 song_rid 整型 join，sort_no 升序）。 */
    public List<MuseApi.Song> songsInPlaylist(String playlistId, int offset, int limit) {
        return songs(
                SONG_SELECT + "INNER JOIN playlist_songs ps ON s.rowid=ps.song_rid " +
                        "WHERE ps.playlist_id=? AND s.deleted_at IS NULL " +
                        "ORDER BY ps.sort_no ASC LIMIT ? OFFSET ?",
                new String[]{playlistId, String.valueOf(limit), String.valueOf(offset)});
    }

    public int songsInPlaylistCount(String playlistId) {
        return count("SELECT COUNT(*) FROM playlist_songs ps INNER JOIN songs s ON s.rowid=ps.song_rid " +
                "WHERE ps.playlist_id=? AND s.deleted_at IS NULL", new String[]{playlistId});
    }

    /** 该 id 是否为曲库中的歌单（detailContent 路由用，区分歌手 uuid）。 */
    public boolean isPlaylist(String id) {
        if (id == null || id.isEmpty()) return false;
        return count("SELECT 1 FROM playlists WHERE id=? AND deleted_at IS NULL LIMIT 1",
                new String[]{id}) > 0;
    }

    /** 歌单信息（详情页标题/封面）：{name, cover}；未命中返回 null。 */
    public String[] playlistInfo(String id) {
        List<String[]> r = rows(
                "SELECT name, image FROM playlists WHERE id=? AND deleted_at IS NULL LIMIT 1",
                new String[]{id},
                cursor -> new String[]{cursor.getString(0), cdnImg(cursor.getString(1), 300, 200)});
        return r.isEmpty() ? null : r.get(0);
    }

    // ============================ 搜索 / 浏览 ============================

    /** 全库搜索（70 万首，蓝图 GLOB/LIKE 双模式）。 */
    public List<MuseApi.Song> searchSongs(String keyword, int offset, int limit) {
        String query = keyword == null ? "" : keyword.trim();
        if (query.isEmpty()) return new ArrayList<>();
        List<String> args = new ArrayList<>();
        String condition = songKeywordCondition(query, args);
        args.add(String.valueOf(limit));
        args.add(String.valueOf(offset));
        return songs(
                SONG_SELECT + "WHERE s.deleted_at IS NULL AND " + condition + " " +
                        RECOMMEND_ORDER + ", s.name ASC LIMIT ? OFFSET ?",
                args.toArray(new String[0]));
    }

    public int searchSongsCount(String keyword) {
        String query = keyword == null ? "" : keyword.trim();
        if (query.isEmpty()) return 0;
        List<String> args = new ArrayList<>();
        String condition = songKeywordCondition(query, args);
        args.add(String.valueOf(SEARCH_COUNT_CAP));
        return count("SELECT COUNT(*) FROM (SELECT 1 FROM songs WHERE deleted_at IS NULL " +
                "AND " + condition + " LIMIT ?)", args.toArray(new String[0]));
    }

    /** 热门歌曲（推荐序翻页）。 */
    public List<MuseApi.Song> hotSongs(int offset, int limit) {
        return songs(SONG_SELECT + "WHERE s.deleted_at IS NULL " + RECOMMEND_ORDER +
                        " LIMIT ? OFFSET ?",
                new String[]{String.valueOf(limit), String.valueOf(offset)});
    }

    public int songCount() {
        return count("SELECT COUNT(*) FROM songs WHERE deleted_at IS NULL", null);
    }

    // ============================ 内部 ============================

    private List<MuseApi.Song> songs(String sql, String[] args) {
        return rows(sql, args, cursor -> {
            String tid = cursor.getString(0);
            String name = cursor.getString(1);
            String singerNames = cursor.getString(5);
            String singerImage = cdnImg(cursor.getString(6), 200, 200);
            int accomp = 0;
            String acc = cursor.getString(3);
            if (acc != null && !acc.trim().isEmpty()) {
                try { accomp = Integer.parseInt(acc.trim()); } catch (Exception ignored) {}
            }
            return new MuseApi.Song(tid, tid, name,
                    singerNames == null || singerNames.isEmpty() ? "未知歌手" : singerNames,
                    singerImage, accomp);
        });
    }

    private <T> List<T> rows(String sql, String[] args, CursorMapper<T> mapper) {
        List<T> out = new ArrayList<>();
        try {
            Cursor cursor = db.rawQuery(sql, args);
            try {
                while (cursor.moveToNext()) out.add(mapper.map(cursor));
            } finally {
                cursor.close();
            }
        } catch (Exception e) {
            Log.e(TAG, "查询失败: " + e);
        }
        return out;
    }

    private int count(String sql, String[] args) {
        try {
            Cursor cursor = db.rawQuery(sql, args);
            try {
                return cursor.moveToFirst() ? cursor.getInt(0) : 0;
            } finally {
                cursor.close();
            }
        } catch (Exception e) {
            Log.e(TAG, "count 失败: " + e);
            return 0;
        }
    }

    private interface CursorMapper<T> {
        T map(Cursor cursor);
    }

    /** 关键词条件（蓝图双模式）：latin→name_cap/name_full GLOB 前缀；中文→name_trim/name LIKE。 */
    private static String songKeywordCondition(String query, List<String> args) {
        boolean latin = true;
        for (int i = 0; i < query.length(); i++) {
            if (query.charAt(i) > 127) { latin = false; break; }
        }
        if (latin) {
            String pattern = query.toUpperCase() + "*";
            args.add(pattern);
            args.add(pattern);
            return "(s.name_cap GLOB ? OR s.name_full GLOB ?)";
        }
        String pattern = "%" + query + "%";
        args.add(pattern);
        args.add(pattern);
        return "(s.name_trim LIKE ? OR s.name LIKE ?)";
    }

    private void readCdnPath() {
        try {
            Cursor cursor = db.rawQuery(
                    "SELECT cdn_path FROM global_confs WHERE cdn_path IS NOT NULL AND TRIM(cdn_path) != '' LIMIT 1",
                    null);
            try {
                if (cursor.moveToFirst()) {
                    String p = cursor.getString(0);
                    if (p != null && !p.trim().isEmpty()) cdnPath = p.trim().endsWith("/") ? p.trim() : p.trim() + "/";
                }
            } finally {
                cursor.close();
            }
        } catch (Exception e) {
            // global_confs 表可能不存在（旧库结构）：保持默认 CDN
        }
    }

    /** CDN 图片 URL 拼接（蓝图 resolveSingerImageUrl 同款，尺寸可调）。 */
    private String cdnImg(String v, int w, int h) {
        if (v == null || v.trim().isEmpty()) return "";
        v = v.trim();
        if (v.startsWith("http://") || v.startsWith("https://")) return v;
        String url = cdnPath + Uri.encode(v, "/");
        return url.contains("?") ? url : url + "?imageView2/1/w/" + w + "/h/" + h + "/q/95!/format/webp";
    }
}
