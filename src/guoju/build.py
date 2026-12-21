# -*- coding: utf-8 -*-
"""
build.py — 可乐 QuickJS 接口构建脚本（源码 code/ → Pages 部署产物 diy/可乐<分类>/）

用法（双击或命令行均可，在任意目录执行）：
    python E:/HelloWorld/project/kele/src/guoju/build.py
    python build.py --no-obf     # 跳过混淆（明文产物，调试用）

工作流（改完 code/ 源码后只需跑本脚本，再提交 git 即可）：
    code/<源>/*.js  --[import 改写 + 混淆]-->  diy/可乐<分类>/lib/*.js   （全平铺，无源子目录）
    共享依赖（同仓内内容一致）只保留一份；接口 JSON 同步生成。

  支持的仓（2026-12-14 起多仓）：
    可乐短剧  ← code/青果短剧|西红柿短剧|海马剧场     接口 diy/可乐短剧/keledram.json  (dramas)
    可乐听歌  ← code/洛雪音乐（lx 音源×16 + MV×4）    接口 diy/可乐听歌/可乐听歌.json  (musics)

部署入口链（GitHub Pages 自动发布，无需改）：
    https://gcd888.github.io/kele/src/guoju/kele.json
      -> diy/kelediy.json（合并追加，不覆盖手工条目）
      -> diy/可乐短剧/keledram.json | diy/可乐听歌/可乐听歌.json
      -> diy/可乐<分类>/lib/<主脚本>.js

平铺 import 约定：主脚本/辅助脚本原 `./lib/xxx.js` 改写为 `./xxx.js`；
依赖文件（如 xhs_sign.js 内 `./crypto-js.js`）本就同级引用，原样保留。

混淆器：code/_obf/vendor/（自包含，随 git 提交，不依赖即将废弃的 src/main）：
       obf.mjs（javascript-obfuscator 5.x，配置针对 QuickJS/ESM 兼容：
       renameGlobals=false 保宿主 req/local/aesX，保留 import/export，
       transformObjectKeys=false 保 proto 字段顺序）+ node_modules 运行时闭包。
       仅依赖 node 本身，不联网；混淆器缺失时自动回退为原样复制（产物仍可用，仅不混淆）。
"""

import argparse
import json
import os
import shutil
import subprocess
import sys

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CODE_DIR = os.path.join(_SCRIPT_DIR, "code")
DIY_DIR = os.path.join(_SCRIPT_DIR, "diy")
REPO_DIR = os.path.join(DIY_DIR, "可乐短剧")            # 短剧子仓（ysc 式 diy/<子仓>/ 布局）
OUT_LIB = os.path.join(REPO_DIR, "lib")                  # 混淆产物平铺 diy/可乐短剧/lib/*.js
OBF_MJS = os.path.join(CODE_DIR, "_obf", "vendor", "obf.mjs")
IFACE_JSON = os.path.join(REPO_DIR, "keledram.json")     # 接口配置 diy/可乐短剧/keledram.json
REPO_JSON = os.path.join(DIY_DIR, "kelediy.json")        # 仓库列表 diy/kelediy.json

# —— 可乐听歌仓（洛雪音乐：lx 音源×16 + MV×4）——
REPO_DIR_MUSIC = os.path.join(DIY_DIR, "可乐听歌")
OUT_LIB_MUSIC = os.path.join(REPO_DIR_MUSIC, "lib")
IFACE_JSON_MUSIC = os.path.join(REPO_DIR_MUSIC, "可乐听歌.json")

# 听歌源定义：obf=自研混淆；plain=lib 依赖原样平铺；lx_dir=第三方音源脚本原样平铺（禁混淆）。
# key/名称与 java 版 guoju-api/java/果果音乐/果果音乐.json musics 段一致。
MUSIC_SPEC = {
    "src": "洛雪音乐",
    "obf": ["lxsource.js", "music_core_mv.js", "neteasemv.js", "qqmv.js", "kugoumv.js", "migumv.js"],
    "plain": ["lib/binutil.js", "lib/crypto-js.js", "lib/pako.js", "lib/sm3.js", "lib/xhs_sign.js"],
    "lx_dir": "lx",
    "lx_sources": [
        ("lx_xinghai", "🎧星海"), ("lx_xiaoyin", "🎧晓音"), ("lx_luoxue", "🎧落雪"),
        ("lx_fengchuiye", "🎧风吹绿叶"), ("lx_fenghuang", "🎧凤凰"), ("lx_lianting", "🎧恋听"),
        ("lx_qingmeng", "🎧清梦"), ("lx_yecao", "🎧野草"), ("lx_juhe_cf", "🎧聚合CF"),
        ("lx_hello_world", "🎧HelloWorld"), ("lx_changqing", "🎧长青"), ("lx_donghua", "🎧动画"),
        ("lx_tianya", "🎧天涯"), ("lx_qingsebian", "🎧青色彼岸"), ("lx_yehua", "🎧野花"),
        ("lx_dujia_v9", "🎧独家v9"),
        ("lx_annie_v7", "🎧安妮独家"), ("lx_xingchen", "🎧星尘"), ("lx_qixian", "🎧栖弦"),
        ("lx_yezi", "🎧椰子"), ("lx_aya", "🎧aya"), ("lx_qingliang", "🎧轻量"), ("lx_hei", "🎧Hei聚合"),
    ],
    "mv_sources": [
        ("guoguoyunying", "🎬芸映", "neteasemv.js"),
        ("guoguoqiumv", "🎬秋映", "qqmv.js"),
        ("guoguogoumv", "🎬枸映", "kugoumv.js"),
        ("guoguomigumv", "🎬蜜映", "migumv.js"),
    ],
}
MUSIC_COMMON = {
    "type": 3, "searchable": 1, "quickSearch": 1, "filterable": 1,
    "changeable": 1, "playerType": 2, "timeout": 45,
}

# 源定义：src=源码目录名（code 下）；main=入口脚本；obf=需混淆的自研文件；plain=原样复制的依赖
# 产物全部平铺到 lib/ 根：basename 即文件名，三源共享依赖内容一致只保留一份。
SOURCES = [
    {
        "key": "qingguoduanju_qjs", "name": "🍐青果短剧", "src": "青果短剧",
        "main": "qingguoduanju.js",
        "obf": ["qingguoduanju.js", "qg_sign.js"],
        "plain": [],
        "searchable": 1, "quickSearch": 0, "filterable": 1, "playerType": 2, "timeout": 45, "style": "drama",
    },
    {
        "key": "xihongshiduanju_qjs", "name": "🍅西红柿短剧", "src": "西红柿短剧",
        "main": "xihongshiduanju.js",
        "obf": ["xihongshiduanju.js", "xhs_sign.js"],
        "plain": [],
        "searchable": 1, "quickSearch": 0, "filterable": 0, "playerType": 2, "timeout": 45, "style": "drama",
    },
    {
        "key": "haimajuchang_qjs", "name": "🐴海马短剧", "src": "海马剧场",
        "main": "haimajuchang.js",
        "obf": ["haimajuchang.js"],
        "plain": [],
        "searchable": 1, "quickSearch": 0, "filterable": 1, "playerType": 2, "timeout": 45, "style": "drama",
    },
]


def fail(msg):
    print("[错误] " + msg)
    sys.exit(1)


def node_available():
    try:
        r = subprocess.run(["node", "--version"], capture_output=True, text=True)
        return r.returncode == 0
    except OSError:
        return False


def obfuscate(src_path, dst_path):
    r = subprocess.run(["node", OBF_MJS, src_path, dst_path], cwd=os.path.dirname(OBF_MJS),
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        print("[混淆失败] %s : %s" % (src_path, (r.stdout or "") + (r.stderr or "")))
        return False
    return True


def flatten_imports(text):
    """平铺：主脚本/辅助脚本的 './lib/xxx.js' -> './xxx.js'（依赖已放同级）。"""
    return text.replace("./lib/", "./")


def music_entry(key, name, api, ext, style):
    """musics 接口条目（字段顺序与 java/js 版果果音乐.json 保持一致）。"""
    e = {"key": key, "name": name, "type": MUSIC_COMMON["type"], "api": api, "ext": ext}
    for k in ("searchable", "quickSearch", "filterable", "changeable", "playerType", "timeout"):
        e[k] = MUSIC_COMMON[k]
    e["style"] = style
    return e


def build_music(use_obf):
    """洛雪音乐 → diy/可乐听歌/lib/*.js（全平铺），返回 (musics, n_obf, n_dep, n_lx)。"""
    src_dir = os.path.join(CODE_DIR, MUSIC_SPEC["src"])
    if not os.path.isdir(src_dir):
        fail("源码目录缺失: " + src_dir)
    # 幂等：整体重建 lib 平铺目录
    if os.path.isdir(OUT_LIB_MUSIC):
        shutil.rmtree(OUT_LIB_MUSIC)
    os.makedirs(OUT_LIB_MUSIC, exist_ok=True)

    n_obf = 0
    for rel in MUSIC_SPEC["obf"]:
        src = os.path.join(src_dir, rel)
        if not os.path.isfile(src):
            fail("缺源文件: " + rel + " (" + MUSIC_SPEC["src"] + ")")
        dst = os.path.join(OUT_LIB_MUSIC, os.path.basename(rel))
        # 先改写 import（./lib/x -> ./x），再混淆；混淆器保留 import 语句
        with open(src, "r", encoding="utf-8") as f:
            flat = flatten_imports(f.read())
        tmp = dst + ".plain.tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(flat)
        if use_obf:
            if not obfuscate(tmp, dst):
                shutil.copyfile(tmp, dst)
                print("[回退] %s 混淆失败，已原样复制" % rel)
            else:
                n_obf += 1
        else:
            shutil.copyfile(tmp, dst)
        try:
            os.remove(tmp)
        except OSError:
            pass

    n_dep = 0
    for rel in MUSIC_SPEC["plain"]:
        src = os.path.join(src_dir, rel)
        if not os.path.isfile(src):
            fail("缺依赖: " + rel + " (" + MUSIC_SPEC["src"] + ")")
        shutil.copyfile(src, os.path.join(OUT_LIB_MUSIC, os.path.basename(rel)))
        n_dep += 1

    lx_dir = os.path.join(src_dir, MUSIC_SPEC["lx_dir"])
    if not os.path.isdir(lx_dir):
        fail("lx 音源目录缺失: " + lx_dir)
    lx_names = []
    for fn in sorted(os.listdir(lx_dir)):
        if fn.endswith(".js"):
            shutil.copyfile(os.path.join(lx_dir, fn), os.path.join(OUT_LIB_MUSIC, fn))
            lx_names.append(fn[:-3])
    for key, _name in MUSIC_SPEC["lx_sources"]:
        if key not in lx_names:
            fail("接口表引用的 lx 音源缺失: " + key + ".js")

    musics = []
    for key, name in MUSIC_SPEC["lx_sources"]:
        musics.append(music_entry(key, name, "./lib/lxsource.js", "./lib/" + key + ".js", "music"))
    for key, name, main in MUSIC_SPEC["mv_sources"]:
        musics.append(music_entry(key, name, "./lib/" + main, "", "mv"))
    print("[构建] diy/可乐听歌/lib  混淆=%d  依赖=%d  lx音源=%d" % (n_obf, n_dep, len(lx_names)))
    return musics, n_obf, n_dep, len(lx_names)


def sync_repo_json():
    """kelediy.json 合并追加：保证 短剧/听歌 两条 url 存在，不覆盖、不删除手工条目。"""
    required = [
        {"url": "https://gcd888.github.io/kele/src/guoju/diy/可乐短剧/keledram.json",
         "name": "🍎果果短剧·QuickJS"},
        {"url": "https://gcd888.github.io/kele/src/guoju/diy/可乐听歌/可乐听歌.json",
         "name": "🎧|可乐听歌"},
    ]
    cur = None
    if os.path.isfile(REPO_JSON):
        try:
            with open(REPO_JSON, "r", encoding="utf-8") as f:
                cur = json.load(f)
        except Exception:
            cur = None
    urls = cur.get("urls") if isinstance(cur, dict) else None
    if not isinstance(urls, list):
        urls = []
    have = set()
    for u in urls:
        if isinstance(u, dict) and isinstance(u.get("url"), str):
            have.add(u["url"])
    appended = 0
    for entry in required:
        if entry["url"] not in have:
            urls.append(entry)
            appended += 1
    if appended > 0 or cur is None:
        with open(REPO_JSON, "w", encoding="utf-8") as f:
            json.dump({"urls": urls}, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print("[仓库] 已更新 " + REPO_JSON + "（追加 %d 条，共 %d 条）" % (appended, len(urls)))
    else:
        print("[仓库] kelediy.json 无需变更")


def build(no_obf=False):
    os.makedirs(REPO_DIR, exist_ok=True)
    # 幂等：整体重建 lib 平铺目录
    if os.path.isdir(OUT_LIB):
        shutil.rmtree(OUT_LIB)
    os.makedirs(OUT_LIB, exist_ok=True)

    use_obf = (not no_obf) and os.path.isfile(OBF_MJS) and node_available()
    if not no_obf and not use_obf:
        print("[提示] 未找到混淆器 %s 或 node 不可用 -> 本次按原样复制（产物仍可用，仅不混淆）" % OBF_MJS)

    dramas = []
    copied_deps = set()
    for spec in SOURCES:
        src_dir = os.path.join(CODE_DIR, spec["src"])
        if not os.path.isdir(src_dir):
            print("[跳过] 源码目录缺失: %s（%s）" % (spec["src"], spec["name"]))
            continue
        main_src = os.path.join(src_dir, spec["main"])
        if not os.path.isfile(main_src):
            print("[跳过] 入口脚本缺失: %s/%s（%s）" % (spec["src"], spec["main"], spec["name"]))
            continue

        n_obf = 0
        for rel in spec["obf"]:
            src = os.path.join(src_dir, rel)
            if not os.path.isfile(src):
                fail("缺源文件: " + rel + " (" + spec["src"] + ")")
            name = os.path.basename(rel)
            dst = os.path.join(OUT_LIB, name)
            # 先改写 import（./lib/x -> ./x），再混淆；混淆器保留 import 语句
            with open(src, "r", encoding="utf-8") as f:
                flat = flatten_imports(f.read())
            tmp = dst + ".plain.tmp"
            with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                f.write(flat)
            if use_obf:
                if not obfuscate(tmp, dst):
                    shutil.copyfile(tmp, dst)
                    print("[回退] %s 混淆失败，已原样复制" % rel)
                else:
                    n_obf += 1
            else:
                shutil.copyfile(tmp, dst)
            try:
                os.remove(tmp)
            except OSError:
                pass

        # 共享依赖平铺复制（三源内容一致，同名只拷一次）
        n_dep = 0
        for rel in spec["plain"]:
            name = os.path.basename(rel)
            if name in copied_deps:
                continue
            src = os.path.join(src_dir, rel)
            if not os.path.isfile(src):
                fail("缺依赖: " + rel + " (" + spec["src"] + ")")
            shutil.copyfile(src, os.path.join(OUT_LIB, name))
            copied_deps.add(name)
            n_dep += 1

        main_dst = os.path.join(OUT_LIB, spec["main"])
        if not os.path.isfile(main_dst):
            fail("产物入口脚本缺失: " + main_dst)

        print("[构建] diy/可乐短剧/lib/%s  混淆=%d  依赖=%d" % (spec["main"], n_obf, n_dep))

        dramas.append({
            "key": spec["key"], "name": spec["name"], "type": 3,
            "api": "./lib/%s" % spec["main"],
            "searchable": spec["searchable"], "quickSearch": spec["quickSearch"],
            "filterable": spec["filterable"], "changeable": 1,
            "playerType": spec["playerType"], "timeout": spec["timeout"], "style": spec["style"],
        })

    with open(IFACE_JSON, "w", encoding="utf-8") as f:
        json.dump({"dramas": dramas}, f, ensure_ascii=False, indent="\t")
        f.write("\n")
    print("[接口] 已生成 " + IFACE_JSON + " (" + str(len(dramas)) + " 源)")

    # —— 可乐听歌（洛雪音乐）：自研混淆 + lib 依赖 + lx 第三方音源平铺 + musics 接口 ——
    musics, _n_music_obf, _n_music_dep, n_lx = build_music(use_obf)
    with open(IFACE_JSON_MUSIC, "w", encoding="utf-8") as f:
        json.dump({"musics": musics}, f, ensure_ascii=False, indent="\t")
        f.write("\n")
    print("[接口] 已生成 " + IFACE_JSON_MUSIC + " (" + str(len(musics)) + " 源)")

    sync_repo_json()

    print("\n完成。可乐短剧 lib/ %d 个 js，可乐听歌 lib/ %d 个 js（含 lx 音源 %d 个），入口 = https://gcd888.github.io/kele/src/guoju/kele.json"
          % (len(os.listdir(OUT_LIB)), len(os.listdir(OUT_LIB_MUSIC)), n_lx))
    print("下一步：git add src/guoju && git commit && git push （Pages 自动部署）")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="可乐 QuickJS 构建：code 源码 -> diy 部署产物（短剧 dramas + 听歌 musics，import 改写+混淆+平铺）")
    ap.add_argument("--no-obf", action="store_true", help="跳过混淆，明文产物（调试用）")
    args = ap.parse_args()
    build(no_obf=args.no_obf)
