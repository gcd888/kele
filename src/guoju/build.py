# -*- coding: utf-8 -*-
"""
build.py — 果果短剧 QuickJS 版构建脚本（源码 code/ → Pages 部署产物 diy/）

用法（双击或命令行均可，在任意目录执行）：
    python E:/HelloWorld/project/kele/src/guoju/build.py
    python build.py --no-obf     # 跳过混淆（明文产物，调试用）

工作流（改完 code/ 源码后只需跑本脚本，再提交 git 即可）：
    code/<源>/*.js  --[混淆]-->  diy/可乐短剧/lib/<源>/   （主脚本+自研辅助混淆，lib 依赖原样）
    接口 JSON        --[生成]-->  diy/可乐短剧/keledram.json （api=./lib/<源>/xxx.js）

部署入口链（GitHub Pages 自动发布，无需改）：
    https://gcd888.github.io/kele/src/guoju/kele.json
      -> diy/kelediy.json
      -> diy/可乐短剧/keledram.json
      -> diy/可乐短剧/lib/<源>/xxx.js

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
OUT_LIB = os.path.join(REPO_DIR, "lib")                  # 混淆产物 diy/可乐短剧/lib/<源>/
OBF_MJS = os.path.join(CODE_DIR, "_obf", "vendor", "obf.mjs")
IFACE_JSON = os.path.join(REPO_DIR, "keledram.json")     # 接口配置 diy/可乐短剧/keledram.json
REPO_JSON = os.path.join(DIY_DIR, "kelediy.json")        # 仓库列表 diy/kelediy.json

# 源定义：src=源码目录名（code 下），out=产物目录名（diy/lib 下，英文对齐 ysc/build.py）
# main=入口脚本；obf=需混淆的自研文件（相对源目录）；plain=原样复制的依赖（相对源目录）
SOURCES = [
    {
        "key": "qingguoduanju_qjs", "name": "🍐青果短剧", "src": "青果短剧", "out": "qingguoduanju",
        "main": "qingguoduanju.js",
        "obf": ["qingguoduanju.js", "qg_sign.js", "qg_account.js"],
        "plain": ["lib/binutil.js", "lib/crypto-js.js", "lib/pako.js", "lib/sm3.js", "lib/xhs_sign.js"],
        "searchable": 1, "quickSearch": 0, "filterable": 1, "playerType": 2, "timeout": 45, "style": "drama",
    },
    {
        "key": "xihongshiduanju_qjs", "name": "🍅西红柿短剧", "src": "西红柿短剧", "out": "xihongshiduanju",
        "main": "xihongshiduanju.js",
        "obf": ["xihongshiduanju.js"],
        "plain": ["lib/binutil.js", "lib/crypto-js.js", "lib/pako.js", "lib/sm3.js", "lib/xhs_sign.js"],
        "searchable": 1, "quickSearch": 0, "filterable": 0, "playerType": 2, "timeout": 45, "style": "drama",
    },
    {
        "key": "haimajuchang_qjs", "name": "🐴海马短剧", "src": "海马剧场", "out": "haimajuchang",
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
    """调用 obf.mjs 混淆；返回 True 成功。"""
    r = subprocess.run(["node", OBF_MJS, src_path, dst_path], cwd=os.path.dirname(OBF_MJS),
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        print("[混淆失败] %s : %s" % (src_path, (r.stdout or "") + (r.stderr or "")))
        return False
    return True


def build(no_obf=False):
    os.makedirs(DIY_DIR, exist_ok=True)
    use_obf = (not no_obf) and os.path.isfile(OBF_MJS) and node_available()
    if not no_obf and not use_obf:
        print("[提示] 未找到混淆器 %s 或 node 不可用 -> 本次按原样复制（产物仍可用，仅不混淆）" % OBF_MJS)

    dramas = []
    for spec in SOURCES:
        src_dir = os.path.join(CODE_DIR, spec["src"])
        out_dir = os.path.join(OUT_LIB, spec["out"])
        if not os.path.isdir(src_dir):
            fail("源码目录缺失: " + src_dir)
        # 幂等：先清空该源产物目录
        if os.path.isdir(out_dir):
            shutil.rmtree(out_dir)
        os.makedirs(out_dir, exist_ok=True)

        n_obf = 0
        for rel in spec["obf"]:
            src = os.path.join(src_dir, rel)
            if not os.path.isfile(src):
                fail("缺源文件: " + rel + " (" + spec["src"] + ")")
            dst = os.path.join(out_dir, os.path.basename(rel))
            if use_obf:
                if not obfuscate(src, dst):
                    # 混淆失败回退原样，避免产物缺失
                    shutil.copyfile(src, dst)
                    print("[回退] %s 混淆失败，已原样复制" % rel)
                else:
                    n_obf += 1
            else:
                shutil.copyfile(src, dst)

        for rel in spec["plain"]:
            src = os.path.join(src_dir, rel)
            if not os.path.isfile(src):
                fail("缺依赖: " + rel + " (" + spec["src"] + ")")
            dst = os.path.join(out_dir, rel.replace("/", os.sep))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(src, dst)

        # 校验入口脚本存在
        main_dst = os.path.join(out_dir, spec["main"])
        if not os.path.isfile(main_dst):
            fail("产物入口脚本缺失: " + main_dst)

        print("[构建] diy/可乐短剧/lib/%s/  混淆=%d  依赖=%d  入口=%s" % (
            spec["out"], n_obf, len(spec["plain"]), spec["main"]))

        dramas.append({
            "key": spec["key"], "name": spec["name"], "type": 3,
            "api": "./lib/%s/%s" % (spec["out"], spec["main"]),
            "searchable": spec["searchable"], "quickSearch": spec["quickSearch"],
            "filterable": spec["filterable"], "changeable": 1,
            "playerType": spec["playerType"], "timeout": spec["timeout"], "style": spec["style"],
        })

    # 生成接口 JSON（UTF-8 / 缩进 tab / 保留中文）
    os.makedirs(REPO_DIR, exist_ok=True)
    with open(IFACE_JSON, "w", encoding="utf-8") as f:
        json.dump({"dramas": dramas}, f, ensure_ascii=False, indent="\t")
        f.write("\n")
    print("[接口] 已生成 " + IFACE_JSON + " (" + str(len(dramas)) + " 源)")

    # 确保 kelediy.json 指向本接口（幂等校验，缺失则补）
    repo = REPO_JSON
    repo_url = "https://gcd888.github.io/kele/src/guoju/diy/可乐短剧/keledram.json"
    want = {"urls": [{"url": repo_url, "name": "🍎果果短剧·QuickJS"}]}
    cur = None
    if os.path.isfile(repo):
        try:
            with open(repo, "r", encoding="utf-8") as f:
                cur = json.load(f)
        except Exception:
            cur = None
    if cur != want:
        with open(repo, "w", encoding="utf-8") as f:
            json.dump(want, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print("[仓库] 已更新 " + repo)
    else:
        print("[仓库] kelediy.json 无需变更")

    print("\n完成。部署产物位于 diy/ ，入口 = https://gcd888.github.io/kele/src/guoju/kele.json")
    print("下一步：git add src/guoju && git commit && git push （Pages 自动部署）")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="果果短剧 QuickJS 构建：code 源码 -> diy 部署产物（混淆+接口）")
    ap.add_argument("--no-obf", action="store_true", help="跳过混淆，明文产物（调试用）")
    args = ap.parse_args()
    build(no_obf=args.no_obf)
