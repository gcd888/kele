# -*- coding: utf-8 -*-
"""
果果K歌精简曲库构建流水线（方案 B+）。

流程：官方整库 muse_ktv.db（985MB，~30 索引）→ 精简转换 → 果果库（~130MB）→ gz 传输件。

设计（基于 2026-11-25 官方库 261125 实测 + Maidongktv.java 消费面盘点）：
  - 删除 singers(57MB)/song_singer_relations(195MB)：Maidongktv 歌星页全走 mad-api，
    songsBySinger 无调用点；歌手名串/首歌手图物化进 songs 两列。
  - songs 砍 24 列只留 12 列（filename/tags_str/name_len/album_*/path/original 等全无用，
    其中 10 列 100% 空）；id(uuid) 删除——本地路径 Song(id=tid)，playlist join 改 rowid。
  - 索引 30 个 → 4 个：name_cap 前缀(拼音首字母搜索)/name_full(全拼)/rec 复合(推荐序)/
    playlist_songs(playlist_id,sort_no)。
  - 保留 playlists/playlist_songs/tag_groups/global_confs（榜单/戏曲/分类歌单/CDN 配置）。

用法：
  python build_muse_db.py --src muse_ktv.db --out gg_ktv.db [--gzip out.gg_ktv.db.gz]
  python build_muse_db.py --download --out gg_ktv.db --gzip        # 探针拉官方最新库再转换
  python build_muse_db.py --publish --gz gg_ktv.db.gz              # 上传 R2 固定 key + 版本清单
"""
import argparse, gzip, hashlib, json, os, sqlite3, subprocess, sys, time, urllib.request

SOURCE_TABLES = ["songs", "playlists", "playlist_songs", "tag_groups", "global_confs"]

# R2 发布（复用 guoju-api 编译产物目录的 Cloudflare API Token 凭证）
# kele 目录语义：src/main/<子目录>=源码开发，src/guoju-api/{java,js}=编译产物
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))   # kele/src/main/muse-pipeline
SRC_MAIN = os.path.dirname(SCRIPT_DIR)                    # kele/src/main（源码开发根）
SRC_ROOT = os.path.dirname(SRC_MAIN)                      # kele/src
REPO_ROOT = os.path.dirname(SRC_ROOT)                     # kele
ENV_FILE = os.path.join(SRC_ROOT, "guoju-api", "java", "r2.env")
R2_KEY_GZ = "guoju/ktv/gg_ktv.db.gz"
R2_KEY_MANIFEST = "guoju/ktv/muse_manifest.json"
SYNC_PROBE = os.path.join(SRC_MAIN, "java", "maidongktv", "pctest")
WORK_DIR = SCRIPT_DIR


EXPORT_SONGS = """
SELECT s.tid, s.name, s.name_cap, s.name_full, s.name_trim, s.lang, s.accomp,
       s.rec_score, s.local_hot_score, s.hot_score,
       (SELECT group_concat(sg.name, '、') FROM song_singer_relations ssr
        INNER JOIN singers sg ON sg.id = ssr.singer_id WHERE ssr.song_id = s.id),
       (SELECT sg.image FROM song_singer_relations ssr2
        INNER JOIN singers sg ON sg.id = ssr2.singer_id WHERE ssr2.song_id = s.id LIMIT 1)
FROM songs s WHERE s.deleted_at IS NULL
"""

def mb(n):
    return n / 1024.0 / 1024.0

def to_int(v):
    if v is None:
        return None
    try:
        return int(str(v).strip())
    except ValueError:
        return None

def build(src, out):
    t0 = time.time()
    if os.path.exists(out):
        os.remove(out)
    src_con = sqlite3.connect(src)
    sc = src_con.cursor()

    out_con = sqlite3.connect(out)
    oc = out_con.cursor()
    oc.execute("PRAGMA page_size=4096")
    oc.execute("PRAGMA journal_mode=OFF")

    # 1. songs 物化单表（INTEGER PK=rowid，免 uuid 主键索引；tid 为取流编号）
    #    deleted_at 保留全 NULL 列：客户端 SQL 的 deleted_at IS NULL 条件零改动
    oc.execute("""
        CREATE TABLE songs (
            tid              TEXT,
            name             TEXT,
            name_cap         TEXT,
            name_full        TEXT,
            name_trim        TEXT,
            lang             TEXT,
            accomp           INTEGER,
            rec_score        INTEGER,
            local_hot_score  INTEGER,
            hot_score        INTEGER,
            singer_names     TEXT,
            singer_image     TEXT,
            deleted_at       bigint
        )""")
    total = sc.execute("SELECT COUNT(*) FROM songs WHERE deleted_at IS NULL").fetchone()[0]
    done = 0
    batch = []
    for row in sc.execute(EXPORT_SONGS):
        tid, name, cap, full, trim, lang, accomp, rec, lhot, hot, snames, simage = row
        batch.append((tid, name, cap, full, trim, lang, to_int(accomp),
                      rec, lhot, hot, snames, simage, None))
        done += 1
        if len(batch) >= 20000:
            oc.executemany("INSERT INTO songs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", batch)
            batch = []
            print(f"  songs {done}/{total}", flush=True)
    if batch:
        oc.executemany("INSERT INTO songs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", batch)
    print(f"  songs done: {done} rows")

    # 2. playlists（全保留，0.1MB；deleted_at 同上保留）
    oc.execute("""
        CREATE TABLE playlists (
            id          TEXT PRIMARY KEY,
            name        TEXT,
            name_cap    TEXT,
            name_full   TEXT,
            image       TEXT,
            type        INTEGER,
            rank_type   INTEGER,
            is_hq       INTEGER,
            song_count  INTEGER,
            update_date TEXT,
            rec_score   INTEGER,
            hot_score   INTEGER,
            deleted_at  bigint
        )""")
    cols = "id,name,name_cap,name_full,image,type,rank_type,is_hq,song_count,update_date,rec_score,hot_score"
    rows = sc.execute(f"SELECT {cols} FROM playlists WHERE deleted_at IS NULL").fetchall()
    oc.executemany("INSERT INTO playlists VALUES (%s,NULL)" % ",".join("?" * 12), rows)
    print(f"  playlists done: {len(rows)} rows")

    # 3. playlist_songs（song_id uuid → songs.rowid 整型 join，省 24B/行 + 免 songs.id 索引）
    oc.execute("""
        CREATE TABLE playlist_songs (
            playlist_id TEXT,
            song_rid    INTEGER,
            sort_no     INTEGER
        )""")
    rows = sc.execute("""
        SELECT ps.playlist_id, s.rowid, ps.sort_no
        FROM playlist_songs ps
        INNER JOIN songs s ON s.id = ps.song_id
        WHERE ps.deleted_at IS NULL AND s.deleted_at IS NULL
        ORDER BY ps.playlist_id, ps.sort_no""").fetchall()
    oc.executemany("INSERT INTO playlist_songs VALUES (?,?,?)", rows)
    print(f"  playlist_songs done: {len(rows)} rows")

    # 4. tag_groups（戏曲分组，保留 deleted_at 同上）+ global_confs（CDN 配置）
    oc.execute("""
        CREATE TABLE tag_groups (
            id          TEXT PRIMARY KEY,
            name        TEXT,
            type        INTEGER,
            sort_no     INTEGER,
            tags        TEXT,
            deleted_at  bigint
        )""")
    rows = sc.execute(
        "SELECT id,name,type,sort_no,tags FROM tag_groups WHERE deleted_at IS NULL").fetchall()
    oc.executemany("INSERT INTO tag_groups VALUES (?,?,?,?,?,NULL)", rows)
    print(f"  tag_groups done: {len(rows)} rows")

    oc.execute("CREATE TABLE global_confs (cdn_path TEXT)")
    try:
        rows = sc.execute(
            "SELECT cdn_path FROM global_confs WHERE cdn_path IS NOT NULL AND TRIM(cdn_path)!=''").fetchall()
        oc.executemany("INSERT INTO global_confs VALUES (?)", rows)
        print(f"  global_confs done: {len(rows)} rows")
    except Exception as e:
        print(f"  global_confs skip: {e}")

    # 5. 索引：4 个（官方 30 个）
    print("  building indexes ...", flush=True)
    oc.execute("CREATE INDEX idx_songs_cap ON songs(name_cap)")
    oc.execute("CREATE INDEX idx_songs_full ON songs(name_full)")
    oc.execute("CREATE INDEX idx_songs_rec ON songs(rec_score DESC, local_hot_score DESC, hot_score DESC)")
    oc.execute("CREATE INDEX idx_ps ON playlist_songs(playlist_id, sort_no)")

    out_con.commit()
    src_con.close()

    # 统计
    oc.execute("VACUUM")
    out_con.commit()
    out_con.close()
    size = os.path.getsize(out)
    print(f"\n== done in {time.time()-t0:.0f}s  out={out}  size={mb(size):.1f} MB ==")
    return out

def do_gzip(path):
    gz = path + ".gz"
    t0 = time.time()
    with open(path, "rb") as f_in, gzip.GzipFile(gz, "wb", compresslevel=9) as f_out:
        while True:
            chunk = f_in.read(4 * 1024 * 1024)
            if not chunk:
                break
            f_out.write(chunk)
    print(f"== gz: {gz}  size={mb(os.path.getsize(gz)):.1f} MB  in {time.time()-t0:.0f}s ==")
    return gz


def md5_of(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download_official(dest_db):
    """调 maidongktv pctest 探针（java TestMain syncurl）取官方最新整库签名 URL 并下载解压。

    dest_db 为最终 .db 路径（如 work/gg_ktv.db）；官方 gz 落 dest_db + ".gz"。
    返回 (db_path, gz_path, version)：version 从 URL 的 .full.<yymmdd>.db.gz 提取。
    """
    t0 = time.time()
    print("== probe syncurl (mls login + sqlite/sync) ...")
    r = subprocess.run(
        ["java", "-cp", "classes;json.jar", "TestMain", "syncurl"],
        cwd=SYNC_PROBE, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
    url = (r.stdout or "").strip()
    if not url.startswith("http"):
        raise RuntimeError("syncurl 探针失败: " + url[:200] + (r.stderr or "")[:200])
    m = __import__("re").search(r"\.full\.(\d+)\.db\.gz", url)
    version = m.group(1) if m else ""
    gz = dest_db + ".gz"
    print(f"== downloading {url[:80]}... version={version}")
    urllib.request.urlretrieve(url, gz)
    print(f"== downloaded: {gz}  size={mb(os.path.getsize(gz)):.1f} MB  in {time.time()-t0:.0f}s")
    if os.path.exists(dest_db):
        os.remove(dest_db)
    with gzip.GzipFile(gz) as f_in, open(dest_db, "wb") as f_out:
        while True:
            chunk = f_in.read(4 * 1024 * 1024)
            if not chunk:
                break
            f_out.write(chunk)
    print(f"== decompressed: {dest_db}  size={mb(os.path.getsize(dest_db)):.1f} MB")
    return dest_db, gz, version


def load_r2_config():
    cfg = {}
    if os.path.isfile(ENV_FILE):
        with open(ENV_FILE, "r", encoding="utf-8-sig") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip().strip('"').strip("'")
    for k in ["R2_ACCOUNT_ID", "R2_API_TOKEN", "R2_BUCKET", "R2_PUBLIC_BASE"]:
        if os.environ.get(k):
            cfg[k] = os.environ[k].strip()
    missing = [k for k in ["R2_ACCOUNT_ID", "R2_API_TOKEN", "R2_BUCKET"] if not cfg.get(k)]
    if missing:
        raise RuntimeError("R2 配置缺失: " + ",".join(missing) + "（env 或 %s）" % ENV_FILE)
    return cfg


def r2_put(cfg, path, key, content_type):
    url = "https://api.cloudflare.com/client/v4/accounts/%s/r2/buckets/%s/objects/%s" % (
        cfg["R2_ACCOUNT_ID"], cfg["R2_BUCKET"], key)
    local_md5 = md5_of(path)
    req = urllib.request.Request(url, data=open(path, "rb").read(), method="PUT", headers={
        "Authorization": "Bearer %s" % cfg["R2_API_TOKEN"],
        "Content-Type": content_type,
        "Cache-Control": "no-cache, max-age=0"})
    with urllib.request.urlopen(req, timeout=1800) as resp:
        d = json.loads(resp.read().decode("utf-8", "replace"))
    if not d.get("success"):
        raise RuntimeError("R2 PUT 失败: %s %s" % (key, d.get("errors")))
    etag = ((d.get("result") or {}).get("etag") or "").lower().strip('"')
    print("  PUT %s (%.1f MB) ETag%s匹配" % (key, mb(os.path.getsize(path)),
          "" if etag == local_md5 else "不"))
    if etag != local_md5:
        raise RuntimeError("ETag 校验失败: local=%s remote=%s" % (local_md5, etag))


def publish(gz_path, version):
    cfg = load_r2_config()
    print("== publish to R2 bucket=%s key=%s" % (cfg["R2_BUCKET"], R2_KEY_GZ))
    r2_put(cfg, gz_path, R2_KEY_GZ, "application/gzip")
    base = (cfg.get("R2_PUBLIC_BASE") or "").rstrip("/")
    manifest = {
        "version": version,
        "url": (base + "/" + R2_KEY_GZ) if base else "",
        "md5": md5_of(gz_path),
        "size": os.path.getsize(gz_path),
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    tmp = gz_path + ".manifest.json"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    r2_put(cfg, tmp, R2_KEY_MANIFEST, "application/json")
    os.remove(tmp)
    print("== manifest:", json.dumps(manifest, ensure_ascii=False))
    if base:
        print("== 公开清单地址: %s/%s" % (base, R2_KEY_MANIFEST))
    return manifest

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", help="官方整库 db 路径（与 --download 二选一）")
    ap.add_argument("--download", action="store_true", help="探针拉官方最新整库（下载+解压+转换）")
    ap.add_argument("--out", required=True, help="精简库输出路径（.db）")
    ap.add_argument("--gzip", action="store_true", help="同时产出 .gz 传输件")
    ap.add_argument("--publish", action="store_true", help="上传 gz + 清单到 R2（需已产出 gz）")
    ap.add_argument("--gz", help="--publish 时要上传的 gz 路径（默认 out.gz）")
    ap.add_argument("--version", help="库版本号（--download 自动从 URL 提取，缺省回退 mtime）")
    a = ap.parse_args()

    gz_path = None
    url_version = ""
    if a.download:
        # 官方源库独立命名（勿与 --out 同名：build() 会先删 out 重建，同名即自毁源库）
        src, gz_src, url_version = download_official(os.path.join(WORK_DIR, "official_source.db"))
        a.src = src
    if not a.src:
        ap.error("需要 --src 或 --download")

    build(a.src, a.out)
    if a.gzip:
        gz_path = do_gzip(a.out)

    if a.publish:
        target = a.gz or gz_path or (a.out + ".gz")
        if not os.path.isfile(target):
            target = do_gzip(a.out)
        # 版本号优先级：显式 > URL 提取(yymmdd) > 源文件名日期 > mtime
        ver = a.version or url_version
        if not ver:
            base = os.path.basename(a.src)
            if ".full." in base:
                ver = base.split(".full.")[1].split(".")[0]
            else:
                ver = str(int(os.path.getmtime(a.src) * 1000))
        publish(target, ver)
