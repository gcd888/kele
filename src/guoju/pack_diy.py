# -*- coding: utf-8 -*-
"""
pack_diy.py — 可乐 DIY 线路 GJZ1 打包（diy/ → kele<时间戳>.zip 加密包）

与 java/pack.py 容器格式逐字节一致（复用其 GJZ1 加密），差异仅在打包源：
  1. 根 manifest = diy/kelediy.json 改名为包内 guoju.json（壳端入口约定）
  2. manifest urls 的 GitHub Pages 绝对地址改写为包内相对路径（./<线路>/<接口>.json），
     子仓随包本地化——电视解包后 clan://localhost 直读本地，不依赖 github.io
  3. 子仓 = manifest 引用到的 diy/<线路>/ 目录（含 lib/），排除仓库噪音

用法：
    python pack_diy.py                    # 生成 diy_dist/kele<时间戳>.zip + 固定名 kele.zip
    python pack_diy.py --out D:/x/kele.zip   # 只写指定路径（不产固定名拷贝）
依赖：pip install cryptography（与 java/pack.py 相同）
"""

import argparse
import io
import json
import os
import shutil
import sys
import time
import zipfile

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DIY_DIR = os.path.join(_SCRIPT_DIR, "diy")
DIST_DIR = os.path.join(_SCRIPT_DIR, "diy_dist")
MANIFEST = os.path.join(DIY_DIR, "kelediy.json")
PAGES_PREFIX = "https://gcd888.github.io/kele/src/guoju/diy/"
EXCLUDE_DIRS = {".git", ".github", ".idea", "__pycache__"}
EXCLUDE_FILES = {".DS_Store", "Thumbs.db"}

# 复用 java/pack.py 的 GJZ1 加密（同公钥、同容器布局，壳端私钥可解）
sys.path.insert(0, os.path.join(os.path.dirname(_SCRIPT_DIR), "guoju-api", "java"))
from pack import encrypt_gjz1, clean_json_bytes  # noqa: E402


def fail(msg):
    print("[错误] %s" % msg)
    sys.exit(1)


def build_manifest():
    """kelediy.json → 包内 guoju.json：github.io 地址改写为包内相对路径。

    返回 (manifest_bytes, subrepos)：subrepos = 命中的本地线路目录名列表。
    """
    if not os.path.isfile(MANIFEST):
        fail("缺少 %s" % MANIFEST)
    with open(MANIFEST, "r", encoding="utf-8") as f:
        data = json.load(f)
    urls = data.get("urls") or []
    if not urls:
        fail("kelediy.json 无 urls")

    subrepos = []
    for e in urls:
        u = (e.get("url") or "").strip()
        if not u.startswith(PAGES_PREFIX):
            print("[跳过改写] 非 Pages 地址保持原样：%s" % u)
            continue
        rel = u[len(PAGES_PREFIX):]
        local = os.path.join(DIY_DIR, rel.replace("/", os.sep))
        if os.path.isfile(local):
            e["url"] = "./" + rel
            repo = rel.split("/", 1)[0]
            if repo not in subrepos:
                subrepos.append(repo)
        else:
            print("[警告] 包内缺失，保留远程地址：%s" % rel)
    manifest_bytes = clean_json_bytes(
        json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))
    return manifest_bytes, subrepos


def pack_plain(manifest_bytes, subrepos):
    """打明文 zip：guoju.json + 各线路子仓全量（json 去 ?ref=，与 java/pack.py 同口径）。"""
    entries = [("guoju.json", manifest_bytes)]
    for repo in subrepos:
        repo_dir = os.path.join(DIY_DIR, repo)
        n = 0
        for root, dirs, names in os.walk(repo_dir):
            dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
            for name in names:
                if name in EXCLUDE_FILES:
                    continue
                disk = os.path.join(root, name)
                rel = os.path.relpath(disk, DIY_DIR).replace(os.sep, "/")
                with open(disk, "rb") as f:
                    data = (clean_json_bytes(f.read())
                            if name.lower().endswith(".json") else f.read())
                entries.append((rel, data))
                n += 1
        print("[子仓] %s：%d 文件" % (repo, n))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel, data in entries:
            zf.writestr(rel, data)
    return buf.getvalue(), len(entries)


def main():
    ap = argparse.ArgumentParser(description="diy 线路 → GJZ1 kele.zip")
    ap.add_argument("--out", default=None, help="输出路径（默认 diy_dist/kele<时间戳>.zip）")
    args = ap.parse_args()

    manifest_bytes, subrepos = build_manifest()
    if not subrepos:
        fail("manifest 未命中任何本地子仓")
    plain, count = pack_plain(manifest_bytes, subrepos)
    enc = encrypt_gjz1(plain)

    if args.out:
        outs = [args.out]
    else:
        os.makedirs(DIST_DIR, exist_ok=True)
        outs = [os.path.join(DIST_DIR, time.strftime("kele%Y%m%d%H%M%S.zip")),
                os.path.join(DIST_DIR, "kele.zip")]  # 固定名拷贝：推送地址长期不变
    for out in outs:
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        with open(out, "wb") as f:
            f.write(enc)
        print("[完成] %s" % out)
    print("  条目=%d 明文=%.1fMB 加密=%.1fMB" % (
        count, len(plain) / 1048576.0, len(enc) / 1048576.0))
    print("  推送地址（PC 起服务后）：http://<PC局域网IP>:<端口>/kele.zip")


if __name__ == "__main__":
    main()
