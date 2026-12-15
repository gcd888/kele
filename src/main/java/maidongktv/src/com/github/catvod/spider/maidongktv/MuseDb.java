package com.github.catvod.spider.maidongktv;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 麦动本地曲库门面（MuseDbSync + MuseDatabase 生命周期管理）。
 *
 * 策略：
 *   - spider 各入口（homeContent/searchContent/categoryContent）惰性调 ensureReady：
 *     首次打开已装库 + 节流触发后台「版本检查 → 整库下载安装」，不阻塞当前请求；
 *   - 库未就绪时 db() 返回 null，调用方回退 mad-api（榜单实时拉/搜索走网络）；
 *   - 每日一更（官方整库替换制），版本检查 6 小时节流、下载安装 20 小时节流。
 */
public final class MuseDb {

    private static final String TAG = "musedb";
    /** 版本检查节流。 */
    private static final long CHECK_INTERVAL_MS = 6L * 60 * 60 * 1000;
    /** 下载安装节流（曲库每日一更，防重复拉 50MB 精简库）。 */
    private static final long SYNC_INTERVAL_MS = 20L * 60 * 60 * 1000;

    private static final Object LOCK = new Object();
    private static final AtomicBoolean checking = new AtomicBoolean(false);
    private static final AtomicBoolean syncing = new AtomicBoolean(false);
    private static final AtomicLong lastCheckAt = new AtomicLong(0);
    private static final AtomicLong lastSyncAt = new AtomicLong(0);

    private static volatile File dbDir;
    private static volatile MuseDatabase database;

    private MuseDb() {
    }

    /**
     * 惰性入口（spider 方法开头调用，ctx 为 null 时静默跳过——PC 探针/壳未 init 场景）。
     * 立即返回；打开库与同步都在后台线程。
     */
    public static void ensureReady(Context ctx) {
        if (ctx == null) return;
        try {
            if (dbDir == null) {
                File base = ctx.getExternalFilesDir(null);
                File dir = new File(base != null ? base : ctx.getFilesDir(), "muse_ktv");
                if (!dir.exists()) dir.mkdirs();
                dbDir = dir;
            }
            if (database == null && dbDir != null) tryOpen();
            if (database == null && lastCheckAt.get() == 0) {
                // 从未装过库：首次直接触发检查+下载（无节流，尽快就绪）
                startSync(true);
            } else if (System.currentTimeMillis() - lastCheckAt.get() > CHECK_INTERVAL_MS) {
                startSync(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "ensureReady FAIL: " + e);
        }
    }

    /** 当前本地库（未就绪返回 null → 调用方回退 mad-api）。 */
    public static MuseDatabase db() {
        MuseDatabase d = database;
        return d != null && d.isOpen() ? d : null;
    }

    /** 同步状态（壳侧 K歌页可据此显示「曲库更新中」）。 */
    public static boolean isSyncing() {
        return syncing.get();
    }

    /** 已装版本号（整库 date ms；无库返回 ""）。 */
    public static String installedVersion() {
        return dbDir == null ? "" : MuseDbSync.installedVersion(dbDir);
    }

    /** 手动触发同步（K歌页「更新曲库」入口预留）。 */
    public static void forceSync() {
        lastCheckAt.set(0);
        lastSyncAt.set(0);
        startSync(true);
    }

    // ============================ 内部 ============================

    private static void tryOpen() {
        try {
            File dbFile = new File(dbDir, MuseDbSync.DB_NAME);
            if (dbFile.exists() && dbFile.length() > 1024 * 1024) {
                MuseDatabase d = MuseDatabase.open(dbFile);
                if (d != null && d.isOpen()) {
                    database = d;
                    Log.i(TAG, "本地曲库就绪 songs=" + d.songCount());
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "tryOpen FAIL: " + e);
        }
    }

    private static void startSync(final boolean force) {
        if (!checking.compareAndSet(false, true)) return;
        lastCheckAt.set(System.currentTimeMillis());
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    checkAndSync(force);
                } catch (Exception e) {
                    Log.w(TAG, "checkAndSync FAIL: " + e);
                } finally {
                    checking.set(false);
                }
            }
        }, "muse-db-sync").start();
    }

    private static void checkAndSync(boolean force) {
        String installed = installedVersion();
        if (installed.isEmpty()) {
            Log.i(TAG, "本地曲库未安装，开始首次同步");
        }
        MuseDbSync.DbFile latest = MuseDbSync.fetchManifest();
        if (latest == null) return;
        if (!force && !installed.isEmpty() && installed.equals(latest.version)) {
            Log.i(TAG, "曲库已是最新 version=" + installed);
            return;
        }
        if (!syncing.compareAndSet(false, true)) return;
        try {
            if (System.currentTimeMillis() - lastSyncAt.get() < SYNC_INTERVAL_MS && !force) return;
            lastSyncAt.set(System.currentTimeMillis());
            File installed2 = MuseDbSync.downloadAndInstall(latest, dbDir);
            if (installed2 != null) {
                // 重开库
                MuseDatabase old = database;
                database = null;
                if (old != null) old.close();
                tryOpen();
            }
        } finally {
            syncing.set(false);
        }
    }
}
