/**
 * cloudCore.js — 摸鱼儿 JS 版网盘取流引擎（Cloud 基类 provider 层的 JS 实现）
 *
 * Java 侧对应（readable_sources/raw_base）：spider/Cloud.java（分派 $host$62d5eed2b06b9d14 +
 * 10 provider 装配）与 merge.p000a.A0（Quark）/Z0（UC）/C0377s0（Pan123）等。
 * Java 全 provider 约 11.9 万行混淆代码（控制流平坦化膨胀），JS 版按取流核心链路重写：
 *   分享链接识别 → stoken → 文件清单（递归展开）→ 下载直链。
 * 端点协议 = TVBox/catvod 生态公开 web API（与 Java 原版域名交叉确认一致：
 * pan.quark.cn / drive-pc.quark.cn / drive.uc.cn / pc-api.uc.cn / www.123pan.com）。
 *
 * 账号口径（与 Java 版"授权"等价）：下载直链需网盘登录态。
 *  - 夸克：KV 'quark_cookie'（浏览器登录 pan.quark.cn 后整串复制，含 __pus/__puus）
 *  - UC：KV 'uc_cookie'（drive.uc.cn 同理）
 *  - 123：KV 'pan123_cookie'（可选，直链接口当前公开签名可游客直取）
 * cookie 失效特征：token/detail 正常但 download 返回未登录 → 显式提示补 cookie。
 *
 * 分组/直链协议（detail→play 传递，自定与 Java PlayGroup 等价物）：
 *  - detail 阶段 groupsOf(links) → [{from:'夸克'|'UC云盘'|'123云盘', url:'名$b64id#名$b64id'}]；
 *  - b64id = base64url(JSON {v:1, t:'quark'|'uc'|'pan123', p:pwd_id, s:stoken, f:fid, n:文件名})；
 *  - play 阶段 playerContent(flag, b64id) → {parse:0, url:直链, header}；直链缓存 TTL 45 分钟。
 *
 * 未接入盘（ali/tianyi/baidu/xunlei/115/guangya/yidong）：groupsOf 阶段跳过其链接（不产空组），
 * play 误入时显式提示。转存模式（115_to_123/guangya_to_123/pan123_unlimited 等 Java 高级特性）不移植。
 *
 * 宿主依赖：req（muCore）、globalThis.local（KV）、console。
 */

import { httpGet, httpPost, bodyOf, javaUrlEncode, tryParse, safeGet, log } from './muCore.js';

// ============================ KV（壳 local） ============================

export function kvGet(k) {
    try { const v = globalThis.local.get(k); return v === undefined || v === null ? '' : String(v); }
    catch (e) { return ''; }
}
export function kvSet(k, v) { try { globalThis.local.set(k, String(v === null || v === undefined ? '' : v)); } catch (e) { } }
export function kvDel(k) { try { globalThis.local.del(k); } catch (e) { try { globalThis.local.set(k, ''); } catch (e2) { } } }

// ============================ 常量 ============================

const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|ts|flv|wmv|rmvb|m2ts|webm|mov|mpg|mpeg|m4v|3gp|iso)(\?|$)/i;
const MAX_FILES = 200;        // 单分享清单条目上限（防清单爆炸）
const MAX_DEPTH = 3;          // 目录递归深度上限
const LINK_TTL = 45 * 60 * 1000;   // 直链缓存 45min（夸克/UC 直链约 1h 有效）

/** 域名 → 盘型。未列入的返回 ''（跳过）。 */
const HOST_PATTERNS = [
    { re: /pan\.quark\.cn\/s\//i, type: 'quark' },
    { re: /drive\.uc\.cn\/s\//i, type: 'uc' },
    { re: /(www\.)?123pan\.com\/s\//i, type: 'pan123' },
    { re: /(www\.)?123pan\.cn\//i, type: 'pan123' },
    { re: /share\.123pan\.cn\//i, type: 'pan123' },
    { re: /(www\.)?(aliyundrive\.com|alipan\.com)\/s\//i, type: 'ali' },
    { re: /cloud\.189\.cn\//i, type: 'tianyi' },
    { re: /pan\.baidu\.com\/s\//i, type: 'baidu' },
    { re: /pan\.xunlei\.com\/s\//i, type: 'xunlei' },
    { re: /(www\.)?115\.com\/s\//i, type: '115' },
    { re: /(www\.)?guangyapan\.com\/s\//i, type: 'guangya' },
];
const SUPPORTED = { quark: 1, uc: 1, pan123: 1 };
const TYPE_NAME = { quark: '夸克', uc: 'UC云盘', pan123: '123云盘' };

/** 链接 → {type, pwdId, passcode}（识别失败返回 null）。提取码约定 # 后缀。 */
export function parseShareLink(link) {
    const s = String(link || '').trim();
    if (!s) return null;
    for (let i = 0; i < HOST_PATTERNS.length; i++) {
        if (HOST_PATTERNS[i].re.test(s)) {
            const type = HOST_PATTERNS[i].type;
            // 提取码：#xxx（/s/key#code 或尾段）
            let code = '';
            let main = s;
            const hashAt = s.indexOf('#');
            if (hashAt >= 0) { code = s.substring(hashAt + 1).trim(); main = s.substring(0, hashAt); }
            // 取 /s/ 或路径尾段为 key
            let key = '';
            const m = /\/s\/([A-Za-z0-9\-_]+)/.exec(main);
            if (m) key = m[1];
            else {
                const seg = main.replace(/[^A-Za-z0-9\-_]+$/, '').split('/');
                key = seg[seg.length - 1] || '';
            }
            if (!key) return null;
            // 123pan key 形如 "key 提取码"（空格分离）或 ? 提取码参数
            const sp = /\s+([^\s]+)$/.exec(key);
            if (sp && !code) { code = sp[1]; key = key.replace(/\s+[^\s]+$/, ''); }
            if (!code) {
                const q = /[?&](?:pwd|passcode|code)=([^&]+)/.exec(s);
                if (q) code = decodeURIComponentSafe(q[1]);
            }
            return { type: type, pwdId: key, passcode: code };
        }
    }
    return null;
}

function decodeURIComponentSafe(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
}

// ============================ b64u（id 编码） ============================

function b64uEncode(str) {
    // QuickJS 无 btoa：手写 base64（UTF-8 安全）
    const bytes = utf8Bytes(str);
    const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0, b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += T[b0 >> 2] + T[((b0 & 3) << 4) | (b1 >> 4)];
        out += i + 1 < bytes.length ? T[((b1 & 15) << 2) | (b2 >> 6)] : '-';
        out += i + 2 < bytes.length ? T[b2 & 63] : '-';
    }
    return out;
}

function b64uDecode(str) {
    const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const pos = {};
    for (let i = 0; i < T.length; i++) pos[T[i]] = i;
    const s = String(str || '').replace(/=+$/, '');
    const bytes = [];
    let buf = 0, bits = 0;
    for (let i = 0; i < s.length; i++) {
        const v = pos[s[i]];
        if (v === undefined) return null;
        buf = (buf << 6) | v; bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 0xFF); }
    }
    try { return utf8Str(bytes); } catch (e) { return null; }
}

function utf8Bytes(str) {
    const out = [];
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
            const c2 = s.charCodeAt(i + 1);
            if (c2 >= 0xDC00 && c2 <= 0xDFFF) { c = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00); i++; }
        }
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
}

function utf8Str(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b < 0x80) out += String.fromCharCode(b);
        else if (b < 0xE0) { out += String.fromCharCode(((b & 31) << 6) | (bytes[i + 1] & 63)); i++; }
        else if (b < 0xF0) {
            out += String.fromCharCode(((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63)); i += 2;
        } else {
            const cp = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
            i += 3;
            const o = cp - 0x10000;
            out += String.fromCharCode(0xD800 + (o >> 10), 0xDC00 + (o & 0x3FF));
        }
    }
    return out;
}

// ============================ 缓存 ============================

const stokenCache = new Map();   // `${type}:${pwdId}` → stoken
const listCache = new Map();     // `${type}:${pwdId}:${dirFid}` → [{fid,name,size}]
const linkCache = new Map();     // b64id → {url, header, ts}

function cacheGet(map, k, ttl) {
    const v = map.get(k);
    if (!v) return null;
    if (Date.now() - v.ts > ttl) { map.delete(k); return null; }
    return v.val;
}
function cachePut(map, k, val) { map.set(k, { val: val, ts: Date.now() }); }

// ============================ HTTP 公共 ============================

function reqHeaders(extra, cookieKey) {
    const h = { 'User-Agent': UA_PC };
    const ck = cookieKey ? kvGet(cookieKey).trim() : '';
    if (ck) h['Cookie'] = ck;
    if (extra) { for (const k of Object.keys(extra)) h[k] = extra[k]; }
    return h;
}

/** 网盘 API 统一入口：JSON 响应解析 + code 校验。失败抛错（上层捕获转显式提示）。 */
function apiJson(method, url, body, headers) {
    const res = method === 'post'
        ? httpPost(url, typeof body === 'string' ? body : JSON.stringify(body), headers)
        : httpGet(url, headers);
    const text = bodyOf(res);
    if (!text) throw new Error('网盘接口空响应');
    const j = tryParse(text);
    if (!j) {
        if (/^\s*<(!doctype|html)/i.test(text)) throw new Error('网盘接口返回 HTML 页（接口协议可能已变更，请反馈更新）');
        throw new Error('网盘接口响应非 JSON: ' + String(text).substring(0, 80));
    }
    return j;
}

// ============================ 夸克 ============================

function quarkHeaders(withCookie) {
    return reqHeaders({ 'Referer': 'https://pan.quark.cn/', 'Content-Type': 'application/json' }, withCookie ? 'quark_cookie' : null);
}

function quarkStoken(share) {
    const ck = 'quark:' + share.pwdId;
    const hit = cacheGet(stokenCache, ck, 60 * 60 * 1000);
    if (hit) return hit;
    const j = apiJson('post',
        'https://drive-pc.quark.cn/1p1p/pw/v1/share/sharepage/token?pr=ucpro&fr=pc',
        { pwd_id: share.pwdId, passcode: share.passcode || '' },
        quarkHeaders(false));
    if (safeGet(j, 'data.stoken', '') === '') {
        const msg = safeGet(j, 'message', '');
        throw new Error('夸克取分享口令失败' + (msg ? '：' + msg : (share.passcode ? '（提取码可能错误）' : '')));
    }
    const st = safeGet(j, 'data.stoken', '');
    cachePut(stokenCache, ck, st);
    return st;
}

function quarkListDir(share, stoken, dirFid, depth) {
    const ck = 'quark:' + share.pwdId + ':' + dirFid;
    const hit = cacheGet(listCache, ck, 30 * 60 * 1000);
    if (hit) return hit;
    const files = [];
    let page = 1;
    for (;;) {
        const url = 'https://drive-pc.quark.cn/1p1p/pw/v1/share/sharepage/detail?pr=ucpro&fr=pc'
            + '&pwd_id=' + javaUrlEncode(share.pwdId)
            + '&stoken=' + javaUrlEncode(stoken)
            + '&pdir_fid=' + javaUrlEncode(dirFid || '0')
            + '&_page=' + page + '&_size=100'
            + '&_fetch_banner=0&_fetch_share=0&_fetch_total=1'
            + '&_sort=file_type:asc,file_name:asc';
        const j = apiJson('get', url, null, quarkHeaders(depth === 0));
        const list = safeGet(j, 'data.list', null) || [];
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            if (!it) continue;
            const isDir = safeGet(it, 'file_type', '') === 'dir' || safeGet(it, 'dir', false);
            const name = String(safeGet(it, 'file_name', ''));
            if (isDir) {
                if (depth < MAX_DEPTH) {
                    const sub = quarkListDir(share, stoken, String(safeGet(it, 'fid', '')), depth + 1);
                    for (let k = 0; k < sub.length && files.length < MAX_FILES; k++) files.push(sub[k]);
                }
            } else {
                if (VIDEO_EXT_RE.test(name) || safeGet(it, 'format_type', '') === 'video') {
                    files.push({ fid: String(safeGet(it, 'fid', '')), name: name, size: safeGet(it, 'size', 0) });
                }
            }
            if (files.length >= MAX_FILES) break;
        }
        const total = safeGet(j, 'metadata._total', 0) || safeGet(j, 'data._total', 0) || 0;
        if (files.length >= MAX_FILES || list.length < 100 || page * 100 >= total) break;
        page++;
    }
    cachePut(listCache, ck, files);
    return files;
}

function quarkDownload(item) {
    const j = apiJson('get',
        'https://drive-pc.quark.cn/1p1p/file/download?pr=ucpro&fr=pc&fids=' + javaUrlEncode(item.f),
        null, quarkHeaders(true));
    const url = safeGet(j, 'data.0.download_url', '');
    if (!url) throw new Error('夸克取直链失败（cookie 可能失效，请更新 KV quark_cookie）');
    return { url: url, header: { 'User-Agent': UA_PC, 'Referer': 'https://pan.quark.cn/' } };
}

// ============================ UC ============================

function ucHeaders(withCookie) {
    return reqHeaders({ 'Referer': 'https://drive.uc.cn/', 'Content-Type': 'application/json' }, withCookie ? 'uc_cookie' : null);
}

function ucStoken(share) {
    const ck = 'uc:' + share.pwdId;
    const hit = cacheGet(stokenCache, ck, 60 * 60 * 1000);
    if (hit) return hit;
    const j = apiJson('post',
        'https://pc-api.uc.cn/1/clouddrive/share/sharepage/token?pr=UCBrowser&fr=pc',
        { pwd_id: share.pwdId, passcode: share.passcode || '' },
        ucHeaders(false));
    if (safeGet(j, 'data.stoken', '') === '') {
        const msg = safeGet(j, 'message', '');
        throw new Error('UC 取分享口令失败' + (msg ? '：' + msg : ''));
    }
    const st = safeGet(j, 'data.stoken', '');
    cachePut(stokenCache, ck, st);
    return st;
}

function ucListDir(share, stoken, dirFid, depth) {
    const ck = 'uc:' + share.pwdId + ':' + dirFid;
    const hit = cacheGet(listCache, ck, 30 * 60 * 1000);
    if (hit) return hit;
    const files = [];
    let page = 1;
    for (;;) {
        const url = 'https://pc-api.uc.cn/1/clouddrive/share/sharepage/detail?pr=UCBrowser&fr=pc'
            + '&pwd_id=' + javaUrlEncode(share.pwdId)
            + '&stoken=' + javaUrlEncode(stoken)
            + '&pdir_fid=' + javaUrlEncode(dirFid || '0')
            + '&_page=' + page + '&_size=100'
            + '&_fetch_banner=0&_fetch_share=0&_fetch_total=1'
            + '&_sort=file_type:asc,updated_at:desc';
        const j = apiJson('get', url, null, ucHeaders(depth === 0));
        const list = safeGet(j, 'data.list', null) || [];
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            if (!it) continue;
            const isDir = safeGet(it, 'file_type', '') === 'dir' || safeGet(it, 'dir', false);
            const name = String(safeGet(it, 'file_name', ''));
            if (isDir) {
                if (depth < MAX_DEPTH) {
                    const sub = ucListDir(share, stoken, String(safeGet(it, 'fid', '')), depth + 1);
                    for (let k = 0; k < sub.length && files.length < MAX_FILES; k++) files.push(sub[k]);
                }
            } else {
                if (VIDEO_EXT_RE.test(name) || safeGet(it, 'format_type', '') === 'video') {
                    files.push({ fid: String(safeGet(it, 'fid', '')), name: name, size: safeGet(it, 'size', 0) });
                }
            }
            if (files.length >= MAX_FILES) break;
        }
        const total = safeGet(j, 'metadata._total', 0) || safeGet(j, 'data._total', 0) || 0;
        if (files.length >= MAX_FILES || list.length < 100 || page * 100 >= total) break;
        page++;
    }
    cachePut(listCache, ck, files);
    return files;
}

function ucDownload(item) {
    const j = apiJson('get',
        'https://pc-api.uc.cn/1/clouddrive/file/download?pr=UCBrowser&fr=pc&fids=' + javaUrlEncode(item.f),
        null, ucHeaders(true));
    const url = safeGet(j, 'data.0.download_url', '');
    if (!url) throw new Error('UC 取直链失败（cookie 可能失效，请更新 KV uc_cookie）');
    return { url: url, header: { 'User-Agent': UA_PC, 'Referer': 'https://drive.uc.cn/' } };
}

// ============================ 123pan ============================

function pan123Headers(withCookie) {
    return reqHeaders({ 'Referer': 'https://www.123pan.com/', 'Content-Type': 'application/json', 'Platform': 'web' }, withCookie ? 'pan123_cookie' : null);
}

function pan123List(share) {
    const ck = 'pan123:' + share.pwdId;
    const hit = cacheGet(listCache, ck, 30 * 60 * 1000);
    if (hit) return hit;
    const files = [];
    let next = '';
    for (let page = 0; page < 5; page++) {
        const url = 'https://www.123pan.com/api/share/out/list?limit=100'
            + '&next=' + javaUrlEncode(next)
            + '&Order=2&ParentFileId=0&ShareKey=' + javaUrlEncode(share.pwdId)
            + '&OnlyGetAbstract=1&PageRecord=' + javaUrlEncode(next);
        const j = apiJson('get', url, null, pan123Headers(false));
        const data = safeGet(j, 'data', null) || {};
        const list = safeGet(data, 'InfoList', null) || [];
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            if (!it) continue;
            const isDir = safeGet(it, 'Type', 1) === 1 ? false : safeGet(it, 'Type', 0) === 0;
            const name = String(safeGet(it, 'Filename', ''));
            if (isDir) {
                // 123 分享子目录需递归（out/list 支持 ParentFileId 但需 stoken 场景少）——浅层平铺根目录为主
                continue;
            }
            if (VIDEO_EXT_RE.test(name)) {
                files.push({
                    fid: String(safeGet(it, 'FileId', '')),
                    name: name,
                    size: safeGet(it, 'Size', 0),
                    s3: String(safeGet(it, 'S3KeyFlag', '')),
                    etag: String(safeGet(it, 'Etag', '')),
                });
            }
        }
        const nx = safeGet(data, 'Next', '');
        if (!nx || files.length >= MAX_FILES || list.length < 100) break;
        next = String(nx);
    }
    cachePut(listCache, ck, files);
    return files;
}

function pan123Download(item, share) {
    const body = {
        ShareKey: share.pwdId,
        FileIdList: [{ FileId: parseInt(item.f) || item.f, S3KeyFlag: item.s3, Size: item.size, Etag: item.etag }],
    };
    const j = apiJson('post', 'https://www.123pan.com/api/share/download/info', body, pan123Headers(false));
    const url = safeGet(j, 'data.DownloadUrl', '');
    if (!url) throw new Error('123 取直链失败：' + safeGet(j, 'message', ''));
    return { url: url, header: { 'User-Agent': UA_PC } };
}

// ============================ 引擎入口 ============================

/** detail 阶段：分享链接数组 → 分组清单 [{from, url}]（未接入盘自动跳过）。 */
export function groupsOf(links) {
    const groups = [];
    const arr = Array.isArray(links) ? links : [];
    const seenShare = {};
    for (let i = 0; i < arr.length; i++) {
        const link = String(arr[i] || '').trim();
        if (!link) continue;
        const share = parseShareLink(link);
        if (!share) continue;
        if (!SUPPORTED[share.type]) continue;   // 未接入盘：跳过
        if (seenShare[share.type + ':' + share.pwdId]) continue;
        seenShare[share.type + ':' + share.pwdId] = true;
        try {
            let files;
            if (share.type === 'pan123') {
                files = pan123List(share);
            } else {
                const stoken = share.type === 'quark' ? quarkStoken(share) : ucStoken(share);
                files = (share.type === 'quark' ? quarkListDir : ucListDir)(share, stoken, '0', 0);
            }
            if (!files.length) continue;
            const rows = [];
            for (let k = 0; k < files.length; k++) {
                const f = files[k];
                const id = b64uEncode(JSON.stringify({ v: 1, t: share.type, p: share.pwdId, s: share.type === 'pan123' ? '' : stokenOf(share), f: f.fid, n: f.name }));
                rows.push(f.name + '$' + id);
            }
            groups.push({ from: TYPE_NAME[share.type], url: rows.join('#') });
        } catch (e) {
            log('[cloud] groupsOf FAIL', share.type, share.pwdId, e && e.message);
            // 单链接失败不影响其他盘分组
        }
    }
    return groups;
}

function stokenOf(share) {
    return cacheGet(stokenCache, share.type + ':' + share.pwdId, 60 * 60 * 1000) || '';
}

/** play 阶段：flag=分组名，id=b64id → 播放 JSON（直链缓存 45min）。 */
export function playerContent(flag, id) {
    const json = b64uDecode(id);
    if (!json) return JSON.stringify({ list: [], msg: '播放数据无效' });
    const item = tryParse(json);
    if (!item || !item.t) return JSON.stringify({ list: [], msg: '播放数据无效' });
    if (!SUPPORTED[item.t]) {
        return JSON.stringify({ list: [], msg: '该网盘取流暂未接入 JS 版（支持：夸克/UC/123）' });
    }
    const hit = cacheGet(linkCache, String(id), LINK_TTL);
    if (hit) {
        return JSON.stringify({ parse: 0, playUrl: '', header: hit.header, flag: flag || '', url: hit.url });
    }
    let dl;
    const share = { type: item.t, pwdId: item.p, passcode: '' };
    if (item.t === 'quark') dl = quarkDownload(item);
    else if (item.t === 'uc') dl = ucDownload(item);
    else dl = pan123Download(item, share);
    cachePut(linkCache, String(id), dl);
    log('[cloud] dl OK', item.t, String(item.n || '').substring(0, 40));
    return JSON.stringify({ parse: 0, playUrl: '', header: dl.header, flag: flag || '', url: dl.url });
}

/** 盘型是否 JS 引擎已支持。 */
export function isSupported(type) { return !!SUPPORTED[type]; }
/** 链接识别（供各源 detail 收集链接时预判）。 */
export function recognize(link) { const s = parseShareLink(link); return s ? s.type : ''; }
/** id 是否本引擎 b64id（区别于旧格式原始链接）。 */
export function isCloudId(id) {
    const json = b64uDecode(String(id || ''));
    if (!json) return false;
    const o = tryParse(json);
    return !!(o && o.v === 1 && o.t && o.p);
}
