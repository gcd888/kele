# -*- coding: utf-8 -*-
"""
publish_qiniu.py — DIY 线路包发布：上传 kele.zip 到七牛 KODO → 刷新 CDN → 清 Cloudflare 边缘缓存

与 publish_diy.py（R2）配套：R2 走 Cloudflare API 直传，七牛走 qshell CLI + 对象存储。

为什么要「刷新 + 清边缘缓存」：
  固定 key（kele.zip）的地址长期不变，但七牛 CDN 与前置的 Cloudflare 都会缓存。
  域名已通过 API 配置为 .zip 后缀 5 分钟 TTL（scripts/qiniu_cache_rule.py），
  Cloudflare 前置仍按源站 Cache-Control 长缓存，故发布后统一：
    上传 → qshell cdnrefresh（七牛回源）→ Cloudflare purge（边缘失效）→ 校验体积一致。

配置（环境变量 > 同目录 qiniu.env）：
  QINIU_AK / QINIU_SK   七牛账号密钥
  QINIU_BUCKET         空间名（默认 guojutv）
  QINIU_KEY            对象 key（默认 kele.zip）
  QINIU_CDN_DOMAINS    绑定的 CDN 域名（分号分隔，默认取空间实际绑定）
  R2_ACCOUNT_ID / R2_API_TOKEN   Cloudflare 凭据（用于清 dsj.cc.cd 边缘缓存）
  CF_ZONE_ID                     Cloudflare 区域 ID（可选，缺省按域名反查）

用法：
  python publish_qiniu.py                 # 上传 + 刷新 + 清缓存 + 校验
  python publish_qiniu.py --check         # 仅校验线上体积与本地是否一致
依赖：qshell（PATH 或 QSHELL_BIN 指定）。
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(_SCRIPT_DIR, "diy_dist")
ENV_FILE = os.path.join(_SCRIPT_DIR, "qiniu.env")
ENV_KEYS = ["QINIU_AK", "QINIU_SK", "QINIU_BUCKET", "QINIU_KEY",
            "QINIU_CDN_DOMAINS", "R2_ACCOUNT_ID", "R2_API_TOKEN", "CF_ZONE_ID"]
DEFAULT_BUCKET = "guojutv"
DEFAULT_KEY = "kele.zip"


def fail(msg):
    print("[错误] %s" % msg)
    sys.exit(1)


def load_config():
    cfg = {}
    if os.path.isfile(ENV_FILE):
        with open(ENV_FILE, "r", encoding="utf-8-sig") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip().strip('"').strip("'")
    for k in ENV_KEYS:
        if os.environ.get(k):
            cfg[k] = os.environ[k].strip()
    cfg.setdefault("QINIU_BUCKET", DEFAULT_BUCKET)
    cfg.setdefault("QINIU_KEY", DEFAULT_KEY)
    return cfg


def qshell_bin(cfg):
    exe = os.environ.get("QSHELL_BIN") or "qshell"
    if os.path.isfile(exe):
        return exe
    from shutil import which
    found = which(exe)
    if found:
        return found
    fail("未找到 qshell（安装官方发行版并加入 PATH，或设置 QSHELL_BIN）")


def qshell(cfg, *args, **kw):
    cmd = [qshell_bin(cfg)] + list(args)
    r = subprocess.run(cmd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", **kw)
    out = (r.stdout or "") + (r.stderr or "")
    if r.returncode != 0:
        fail("qshell %s 失败（exit %d）：%s" % (" ".join(args), r.returncode, out[-400:]))
    return out


def file_size(path):
    return os.path.getsize(path)


def md5_of(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def cdn_domains(cfg):
    if cfg.get("QINIU_CDN_DOMAINS"):
        return [d.strip() for d in cfg["QINIU_CDN_DOMAINS"].split(";") if d.strip()]
    out = qshell(cfg, "domains", cfg["QINIU_BUCKET"])
    domains = []
    for line in out.splitlines():
        line = line.strip()
        if line and " " not in line and "." in line:
            domains.append(line)
    return domains


def cf_api(cfg, method, path, body=None):
    token = cfg.get("R2_API_TOKEN")
    if not token:
        print("[提示] 未配置 R2_API_TOKEN，跳过 Cloudflare 边缘缓存清理")
        return None
    url = "https://api.cloudflare.com/client/v4" + path
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": "Bearer %s" % token}
    if data:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        print("[警告] Cloudflare API %s 失败：HTTP %s %s" % (path, e.code, e.read().decode()[:200]))
        return None


def cf_zone_id(cfg, domain):
    if cfg.get("CF_ZONE_ID"):
        return cfg["CF_ZONE_ID"]
    r = cf_api(cfg, "GET", "/zones?name=%s" % domain)
    if not r:
        return None
    zones = r.get("result") or []
    return zones[0]["id"] if zones else None


def purge_cf(cfg, urls):
    """按域名分组清 Cloudflare 边缘缓存（zone 需能按域名反查）。"""
    by_zone = {}
    for u in urls:
        host = urllib.parse.urlparse(u).hostname or ""
        zid = cf_zone_id(cfg, host)
        if zid:
            by_zone.setdefault(zid, []).append(u)
    for zid, files in by_zone.items():
        r = cf_api(cfg, "POST", "/zones/%s/purge_cache" % zid, {"files": files})
        print("  Cloudflare purge %s：%s" % (zid[:8], "成功" if (r or {}).get("success") else "失败"))


def head_size(url):
    # 统一带浏览器 UA：前置 Cloudflare 会拦截 urllib 默认 UA（403）
    req = urllib.request.Request(url, method="HEAD", headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "*/*",
    })
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            return int(resp.headers.get("Content-Length") or 0), resp.headers.get("Cache-Control")
    except Exception as e:
        return None, str(e)


def main():
    ap = argparse.ArgumentParser(description="kele.zip → 七牛 KODO 发布（含 CDN 刷新与边缘缓存清理）")
    ap.add_argument("--check", action="store_true", help="仅校验线上体积")
    ap.add_argument("--file", default=None, help="待发布文件（默认 diy_dist/kele.zip）")
    args = ap.parse_args()

    cfg = load_config()
    if not (cfg.get("QINIU_AK") and cfg.get("QINIU_SK")):
        fail("缺少 QINIU_AK / QINIU_SK（环境变量或同目录 qiniu.env）")
    path = args.file or os.path.join(DIST_DIR, "kele.zip")
    if not os.path.isfile(path):
        fail("待发布文件不存在：%s" % path)
    size = file_size(path)
    domains = cdn_domains(cfg)
    urls = ["https://%s/%s" % (d, cfg["QINIU_KEY"]) for d in domains]
    print("[配置] 空间=%s key=%s 文件=%.1fMB 域名=%s"
          % (cfg["QINIU_BUCKET"], cfg["QINIU_KEY"], size / 1048576.0, ",".join(domains) or "-"))

    if args.check:
        for u in urls:
            n, cc = head_size(u)
            print("  %s → %s（%s）" % (u, n, cc))
        return

    print("[1/4] 上传七牛 KODO ...")
    qshell(cfg, "fput", cfg["QINIU_BUCKET"], cfg["QINIU_KEY"], path, "--overwrite")
    print("[2/4] 刷新七牛 CDN ...")
    if urls:
        list_file = os.path.join(DIST_DIR, "_cdn_urls.txt")
        with open(list_file, "w", encoding="utf-8") as f:
            f.write("\n".join(urls) + "\n")
        qshell(cfg, "cdnrefresh", "-i", list_file)
    print("[3/4] 清理 Cloudflare 边缘缓存 ...")
    purge_cf(cfg, urls)
    print("[4/4] 校验线上体积 ...")
    ok = True
    for u in urls:
        n, cc = head_size(u)
        same = (n == size)
        ok = ok and same
        print("  %s → %s（%s，%s）" % (u, n, cc, "一致" if same else "不一致（CDN 尚未生效）"))
    if not ok:
        print("[提示] 若线上仍是旧体积，稍候重跑（CDN 节点可能需要数十秒回源）")
    print("[完成] md5=%s" % md5_of(path))


if __name__ == "__main__":
    import urllib.parse
    main()
