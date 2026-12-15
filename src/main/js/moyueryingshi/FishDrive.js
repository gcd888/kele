/**
 * FishDrive.js — 🐟┆网盘聚合（WebDAV + Emby 多服务器）（JS 版，catvod JsSpider 协议）
 *
 * 移植自：kele/src/ysc/diy/摸鱼儿/readable_sources/com/github/catvod/spider/FishDrive.java
 * （4179 行反编译源，private synthetic $host$xxx 方法 = 真实逻辑）+ 依赖 merge 类：
 * X1.X（GET）、p001b.{g,k,b,c,d,h,i}（Result/Vod/分类/筛选/字幕/style）、p000a.N（HTTP 响应）、
 * p007h.a（Emby 管理参数 embyItemTypes/SearchTypes/SearchLimit/PageSize）、
 * p004e.f（WebDAV 排序比较器 name/size/date × asc/desc）、
 * AbstractC0309x1（视频/字幕扩展名表 + MD5 + 大小格式化）、C0297t1（文件 KV：h=读 j=写）、
 * Proxy.java 的 do=fishdrive 分支（FishDrive.vod：WebDAV 回源流）。
 *
 * 移植差异（逻辑 1:1，以下为 JS 壳约束下的必要映射）：
 *  - FishCrypto.beginHostEntry/endHostEntry 与 Init.init(context) 丢弃；FishCrypto.g(ext) 按
 *    「明文 JSON 恒等解码」近似（远程 URL ext 拉取后同样按明文 JSON 解析，不再二次解码）；
 *  - N1.d / AbstractC0280n1.{o,p,q,i}（壳侧播放统计、详情缓存、弹幕查询）→ no-op
 *    （对齐 FishCloud.js 既定约定）；N1.u（App 运行时 CDN 图标前缀）→ ''（与 Java 未注入态一致）；
 *  - C0297t1 文件存储（.fishdrive_config/.fishdrive_device/.fishdrive_auth）→ 宿主 local KV；
 *  - 线程模型：home 媒体库 / search / 个人聚合 的 CountDownLatch 并发（10s/15s/15s）→ JS 同步宿主
 *    退化为顺序请求；Java 超时占位行「(超时)」不可达，异常统一落「(离线)」行（语义等价）；
 *  - OkHttpSardine（PROPFIND Depth:1 + multistatus XML → DavResource）→ req(method:'propfind')
 *    （要求宿主 req 放行任意 method；桌面 worker/壳 http 栈均支持）+ cheerio xmlMode 手工解析，
 *    Basic 授权头恒发（对齐 setCredentials 语义）；
 *  - goProxyWebdav（x && C0299u0.Z() 本地 go 代理桥）在 JS 壳不存在 → 恒走 Java 的 else 分支
 *    （WebDAV 直链 + Authorization 头），「本地代理准备中」分支不可达（保留注释）；
 *  - 设置中心六个 fishdrive_* action 的 Android AlertDialog（RunnableC0464p/RunnableC0460l/a 与
 *    InterfaceC0545o1/P0/C0559r1 回调）不随 JS 移植：action() 保留分发骨架返回 ""（与 Java 返回值一致）；
 *  - 信封无 HTTP 状态码：res.status 存在时走 Java 的 401/403/429/5xx 精确分支（PanWebShareGuangYa.js
 *    同款防御性读取），否则空正文近似「Emby网络连接失败」，正文非空近似 2xx（认证缺失 token 落
 *    「响应不完整」分支，不再触发 401 的 J() 落盘，避免误锁）；
 *  - org.json → JSON.parse/手工构造（optString(k)→(o[k]||'')）；Gson null 省略 → 仅输出非空字段；
 *  - 分页 Integer.MAX_VALUE（未知）→ 9999（壳约定，对齐 FishCloud.js）；
 *  - home 输出为 g.A 三字段 {class,list,filters}（首分类预览 list），muCore.homeData 无 list 形参
 *    → 手工组帧，其余输出仍走 muCore（vod/pageData/detailData/playData）；
 *  - init 的 ext 驱动合并：Java 反编译 do-while 块（JADX 条件错位）按「同名（非空）不存在才加入」还原；
 *  - detail 的 fishdrive_ 设置项 id：Java 经 AbstractC0302v0.g0 注册回调后返回 ""，JS 直接返回 ""。
 *
 * 宿主依赖：req（get/post/propfind）、console、local（KV）、joinUrl；
 *          lib/binutil.js（bytesToB64/utf8ToBytes/uuid4）、lib/xhs_sign.js（md5Hex）、lib/cheerio.min.js。
 */

import cheerio from '../lib/cheerio.min.js';
import { bytesToB64, utf8ToBytes, uuid4 } from '../lib/binutil.js';
import { md5Hex } from '../lib/xhs_sign.js';
import { httpGet, bodyOf, headersOf, vod, pageData, detailData, playData, javaUrlEncode, tryParse, log } from './muCore.js';

// ============================ 常量（merge 原文映射） ============================

/** AbstractC0309x1.c：视频/音频扩展名白名单。 */
const VIDEO_EXTS = ['mp4', 'mkv', 'wmv', 'flv', 'avi', 'iso', 'mpg', 'ts', 'mp3', 'aac', 'flac', 'm4a', 'ape', 'ogg'];
/** AbstractC0309x1.d：字幕扩展名（Detail 内嵌字幕识别）。 */
const SUBTITLE_EXTS = ['srt', 'ass', 'ssa', 'vtt'];
/** FishDrive.E：本地 Emby 偏好键（saveConfig 时并入 .fishdrive_config）。 */
const LOCAL_KEYS = ['embyItemTypesLocal', 'embySearchTypesLocal', 'embySearchLimitLocal', 'embyPageSizeLocal'];

/** Java 分页未知值：Integer.MAX_VALUE → 壳约定 9999。 */
const PAGE_UNKNOWN = 9999;

/** WebDAV 目录图标（FishDrive.java L2757）。 */
const FOLDER_ICON = 'data:image/png;base64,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';

/** WebDAV 媒体文件图标（FishDrive.java L1165 / L2762，同一资源）。 */
const FILE_ICON = 'data:image/png;base64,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';

// ============================ 模块状态（FishDrive 静态字段） ============================

let EXT_CFG = {};            // f：ext 配置（fishdrive.json）
let DRIVES = [];             // h：驱动配置列表
const AUTH_MEM = {};         // i：内存登录会话（key = authKey）
let AUTH_DISK = {};          // m：磁盘登录会话（.fishdrive_auth）
const COOLDOWN = {};         // k：服务器冷却（key → 恢复时刻 ms）
let DEVICE_ID = '';          // q：.fishdrive_device
let DEVICE_NAME = 'Android Device'; // r：Build.MODEL（JS 无 → Java catch 兜底值）
const CAT_ORDER = [];        // t：categoryOrder
const CAT_HIDDEN = [];       // u：hiddenCategories
const VIEW_CACHE = {};       // v：Emby 媒体库缓存（drive name → rows）
let HOME_CACHE = null;       // w：homeContent 缓存
let GO_PROXY_WEBDAV = false; // x：goProxyWebdav
let P_RESUME = true;         // y
let P_NEXT = true;           // z
let P_LATEST = true;         // A
let P_FAVORITE = true;       // B
const DISABLED = [];         // C：disabledServers
let EMBY_LOCAL = {};         // D：Emby 本地偏好（E 四键）
let SUB_EXTS_ALL = [];       // this.a：subtitleExts 配置 + VIDEO_EXTS

// ============================ 基础工具 ============================

function str(s) { return (s === undefined || s === null) ? '' : String(s); }

/** org.json optString(k)→(o[k]||'')；optString(k, d) 带默认。 */
function opt(o, k, d) {
    if (!o || o[k] === undefined || o[k] === null) return (d === undefined ? '' : d);
    return String(o[k]);
}

/** org.json optInt/optLong。 */
function intOr(o, k, d) {
    const n = parseInt(o && o[k], 10);
    return isNaN(n) ? (d === undefined ? 0 : d) : n;
}

function numOr(o, k) {
    const n = parseFloat(o && o[k]);
    return isNaN(n) ? 0 : n;
}

/** Java String.compareTo（UTF-16 码元字典序）。 */
function javaCompare(a, b) { a = str(a); b = str(b); return a < b ? -1 : (a > b ? 1 : 0); }

function pad2(n) { return (n < 10 ? '0' : '') + n; }

function kvGet(k) {
    try { const v = globalThis.local.get(k); return (v === undefined || v === null) ? '' : String(v); }
    catch (e) { return ''; }
}
function kvSet(k, v) { try { globalThis.local.set(k, String(v)); } catch (e) { } }

/** AbstractC0309x1.g：取最后一个 '.' 后的扩展名（无 '.' 返回原文）。 */
function fileExt(name) {
    const s = str(name);
    return s.indexOf('.') >= 0 ? s.substring(s.lastIndexOf('.') + 1) : s;
}

/** AbstractC0309x1.l：去掉最后一个 '.' 及其后缀（无 '.' 返回原文）。 */
function baseNoExt(name) {
    const s = str(name);
    return s.indexOf('.') >= 0 ? s.substring(0, s.lastIndexOf('.')) : s;
}

/** AbstractC0309x1.i：是否视频/音频扩展名。 */
function isVideo(name) { return VIDEO_EXTS.indexOf(fileExt(name).toLowerCase()) >= 0; }

/** AbstractC0309x1.h：字节 → KB/MB/GB/TB（%.2f）。 */
function sizeFmt(bytes) {
    const d = Number(bytes) || 0;
    if (d <= 0) return '';
    if (d > 1.099511627776e12) return (d / 1.099511627776e12).toFixed(2) + 'TB';
    if (d > 1.073741824e9) return (d / 1.073741824e9).toFixed(2) + 'GB';
    if (d > 1048576) return (d / 1048576).toFixed(2) + 'MB';
    return (d / 1024).toFixed(2) + 'KB';
}

/** FishDrive.K：UA/设备名清洗（去 \r \n " 后 trim）。 */
function cleanStr(s) { return str(s).replace(/\r/g, '').replace(/\n/g, '').replace(/"/g, '').trim(); }

/** android.net.Uri.parse(s).getPath() 近似：取 host 后、?/# 前的路径。 */
function uriPath(u) {
    const m = /^[a-z][a-z0-9+.-]*:\/\/[^\/?#]*(\/[^?#]*)?/i.exec(str(u));
    return m && m[1] ? m[1] : '';
}

/** android.net.Uri.encode(s, allowed)：安全字符 A-Za-z0-9_-!.~'()* + allowed，其余按 UTF-8 百分号大写。 */
function uriEncode(s, allowed) {
    const allow = {};
    const base = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-!.~'()*";
    let i;
    for (i = 0; i < base.length; i++) allow[base.charAt(i)] = true;
    const extra = str(allowed);
    for (i = 0; i < extra.length; i++) allow[extra.charAt(i)] = true;
    const chars = str(s);
    const bytes = utf8ToBytes(chars);
    let out = '';
    let bi = 0;
    for (i = 0; i < chars.length; i++) {
        const code = chars.charCodeAt(i);
        if (code < 128) {
            const ch = chars.charAt(i);
            if (allow[ch]) out += ch;
            else out += '%' + (code < 16 ? '0' : '') + code.toString(16).toUpperCase();
        } else {
            const len = (code >= 0xD800 && code <= 0xDBFF) ? 4 : (code < 0x800 ? 2 : 3);
            for (let b = 0; b < len; b++, bi++) {
                const byte = bytes[bi] || 0;
                out += '%' + (byte < 16 ? '0' : '') + byte.toString(16).toUpperCase();
            }
        }
    }
    return out;
}

/** FishDrive.l：HashMap → query 串（URLEncoder UTF-8 语义）。 */
function buildQuery(url, params) {
    if (!params) return url;
    const keys = Object.keys(params);
    if (keys.length === 0) return url;
    let sb = url + (url.indexOf('?') >= 0 ? '&' : '?');
    let first = true;
    for (const k of keys) {
        if (!first) sb += '&';
        sb += javaUrlEncode(String(k)) + '=' + javaUrlEncode(String(params[k]));
        first = false;
    }
    return sb;
}

function uriDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }

// ============================ 驱动基础（C/D/R/w/f/n） ============================

/** FishDrive.D：是否 Emby 类型。 */
function isEmby(drive) { return !!drive && opt(drive, 'type', 'webdav') === 'emby'; }

/** FishDrive.C：server 去掉 path 后的基址。 */
function serverBase(drive) {
    const server = opt(drive, 'server');
    const path = uriPath(server);
    if (path === '') return server;
    return server.split(path).join('');
}

/** FishDrive.R：server 去尾部斜杠。 */
function rServer(drive) { return opt(drive, 'server').replace(/\/+$/, ''); }

/** FishDrive.w：按 name 找驱动。 */
function findDrive(name) {
    for (const d of DRIVES) {
        if (str(name) === opt(d, 'name')) return d;
    }
    return null;
}

/** FishDrive.f：WebDAV Basic 授权头（user 空 → ''）。 */
function webdavAuth(drive) {
    const user = opt(drive, 'user');
    if (user === '') return '';
    return 'Basic ' + bytesToB64(utf8ToBytes(user + ':' + opt(drive, 'pass')));
}

/** FishDrive.n：Emby 会话 key = md5(server\nuser\ndeviceId)。 */
function authKey(drive) {
    if (!drive || !isEmby(drive)) return '';
    const server = opt(drive, 'server').trim().replace(/\/+$/, '').toLowerCase();
    const user = opt(drive, 'user').trim().toLowerCase();
    return md5Hex(server + '\n' + user + '\n' + DEVICE_ID);
}

/** FishDrive.v：auth JSON → User.Id。 */
function embyUid(auth) {
    try { return str(auth.User.Id); } catch (e) { return ''; }
}

/** FishDrive.y：ImageTags.Primary。 */
function imageTag(item) {
    const tags = item && item.ImageTags;
    return tags ? opt(tags, 'Primary') : '';
}

/** FishDrive.i：Emby 海报 URL（任一参数空 → ''）。 */
function picUrl(server, itemId, tag) {
    if (!itemId || !tag) return '';
    return server + '/emby/Items/' + itemId + '/Images/Primary?maxWidth=400&tag=' + tag + '&quality=90';
}

/** FishDrive.j：emby 播放 id。 */
function embyId(drive, id) { return 'emby:' + drive + ':' + id; }

/** FishDrive.k：emby 播放 id + MediaSourceId。 */
function embyIdSrc(drive, id, src) {
    const base = embyId(drive, id);
    return src === '' ? base : base + '::' + src;
}

// ============================ Emby HTTP（p/s/t/o/N/J/K/M/P/Q/m） ============================

/** FishDrive.p：Emby 请求头（UA/Accept/Content-Type/X-Emby-Authorization/X-Emby-Token）。 */
function embyHeaders(token, drive) {
    const map = {};
    const hasDrive = drive ? true : false;
    const dClient = hasDrive ? opt(drive, 'embyClient') : '';
    const dVersion = hasDrive ? opt(drive, 'embyVersion') : '';
    const dUa = hasDrive ? opt(drive, 'embyUA') : '';
    let ua;
    if (dUa !== '') {
        ua = cleanStr(dUa);
    } else {
        const client = dClient !== '' ? dClient : (opt(EXT_CFG, 'embyClient') || 'Android Mobile');
        const version = dVersion !== '' ? dVersion : (opt(EXT_CFG, 'embyClientVersion') || '3.3.67');
        ua = cleanStr(opt(EXT_CFG, 'embyUA') || (client + '/' + version));
    }
    map['User-Agent'] = ua;
    map['Accept'] = 'application/json';
    map['Content-Type'] = 'application/json';
    const client2 = dClient !== '' ? dClient : (opt(EXT_CFG, 'embyClient') || 'Android Mobile');
    let device = hasDrive ? opt(drive, 'embyDevice') : '';
    if (device === '') {
        device = opt(EXT_CFG, 'embyDevice');
        if (device === '') device = DEVICE_NAME;
    }
    const version2 = dVersion !== '' ? dVersion : (opt(EXT_CFG, 'embyClientVersion') || '3.3.67');
    let authz = 'Emby Client="' + cleanStr(client2) + '", Device="' + cleanStr(device) +
        '", DeviceId="' + cleanStr(DEVICE_ID) + '", Version="' + cleanStr(version2) + '"';
    if (token !== null && token !== undefined && str(token) !== '') {
        authz += ', Token="' + str(token) + '"';
    }
    map['X-Emby-Authorization'] = authz;
    if (token !== null && token !== undefined && str(token) !== '') {
        map['X-Emby-Token'] = str(token);
    }
    return map;
}

/** FishDrive.s：原始 Emby 请求（信封无状态码 → status 防御性读取，空正文近似网络失败）。 */
function embyRaw(method, url, body, token, drive) {
    const headers = embyHeaders(token, drive);
    let res;
    if (method === 'POST') {
        res = req(url, { method: 'post', headers: headers, body: body === null || body === undefined ? '' : String(body), timeout: 30000 });
    } else {
        res = req(url, { method: 'get', headers: headers, timeout: 30000 });
    }
    const content = bodyOf(res);
    if (!content) throw new Error('Emby网络连接失败');
    const st = res && typeof res.status === 'number' ? res.status : 200;
    return { content: content, headers: headersOf(res), status: st };
}

/** FishDrive.N：Retry-After → 冷却。 */
function cooldownFromResponse(res, key) {
    let waitMs = 30000;
    const hs = (res && res.headers) || {};
    for (const k of Object.keys(hs)) {
        if ('retry-after' === String(k).toLowerCase()) {
            const v = hs[k];
            const secs = parseInt(String(Array.isArray(v) ? v[0] : v).trim(), 10);
            if (!isNaN(secs)) waitMs = Math.max(30000, secs * 1000);
            break;
        }
    }
    COOLDOWN[key] = Date.now() + waitMs;
}

/** FishDrive.t：带冷却/状态处理的 Emby 请求。 */
function embyChecked(method, url, body, token, drive) {
    if (DISABLED.indexOf(opt(drive, 'name')) >= 0) throw new Error('Emby服务器已关闭');
    const key = authKey(drive);
    const wait = (COOLDOWN[key] || 0) - Date.now();
    if (wait > 0) throw new Error('Emby服务器冷却中，请等待' + Math.max(1, Math.floor(wait / 1000)) + '秒');
    delete COOLDOWN[key];
    const res = embyRaw(method, url, body, token, drive);
    const code = res.status;
    if (code >= 200 && code < 300) return res;
    if (code === 401) { markAuthRequired(key); throw new Error('Emby登录已失效，请重新登录'); }
    if (code === 403) { COOLDOWN[key] = Date.now() + 300000; throw new Error('Emby账号或客户端被服务器拒绝'); }
    if (code === 429) { cooldownFromResponse(res, key); throw new Error('Emby请求过于频繁，已暂停访问'); }
    if (code < 500) throw new Error('Emby请求失败: HTTP ' + code);
    COOLDOWN[key] = Date.now() + 30000;
    throw new Error('Emby服务器异常: HTTP ' + code);
}

/** FishDrive.o：GET + query → 正文串。 */
function embyGet(url, token, params, drive) {
    return embyChecked('GET', buildQuery(url, params), null, token, drive).content;
}

/** FishDrive.J：标记需要重新登录并落盘。 */
function markAuthRequired(key) {
    try {
        AUTH_DISK[key] = { authRequired: true };
        saveAuthDisk();
    } catch (e) { }
    delete AUTH_MEM[key];
}

/** FishDrive.M：登录会话落盘。 */
function saveAuthDisk() {
    try { kvSet('.fishdrive_auth', JSON.stringify(AUTH_DISK)); } catch (e) { }
}

/** FishDrive.P：会话入内存 + 精简后落盘。 */
function persistAuth(key, full) {
    const user = full && full.User ? full.User : null;
    const reduced = {
        AccessToken: opt(full, 'AccessToken'),
        ServerId: opt(full, 'ServerId'),
        User: { Id: user ? opt(user, 'Id') : '', Name: user ? opt(user, 'Name') : '' },
    };
    AUTH_DISK[key] = reduced;
    saveAuthDisk();
    AUTH_MEM[key] = full;
}

/** FishDrive.Q：磁盘会话副本。 */
function getAuthDisk(key) {
    const o = AUTH_DISK[key];
    if (!o || typeof o !== 'object') return null;
    try { return JSON.parse(JSON.stringify(o)); } catch (e) { return null; }
}

/** FishDrive.m：Emby 认证（缓存 → 磁盘 → AuthenticateByName；JS 单线程锁省略）。 */
function embyAuth(drive, force) {
    const name = opt(drive, 'name');
    if (!force && DISABLED.indexOf(name) >= 0) throw new Error('Emby服务器已关闭');
    const key = authKey(drive);
    if (!key) throw new Error('Emby配置不完整');
    if (!force) {
        if (AUTH_MEM[key]) return AUTH_MEM[key];
        const disk = getAuthDisk(key);
        if (disk) {
            if (disk.authRequired) throw new Error('Emby需要重新登录');
            if (str(disk.AccessToken) !== '') { AUTH_MEM[key] = disk; return disk; }
        }
    }
    // synchronized(q(strN)) 复检：JS 单线程下与上方判定等价
    if (force) {
        delete COOLDOWN[key];
    } else {
        if (AUTH_MEM[key]) return AUTH_MEM[key];
        const disk2 = getAuthDisk(key);
        if (disk2 && str(disk2.AccessToken) !== '') { AUTH_MEM[key] = disk2; return disk2; }
    }
    const server = rServer(drive);
    const user = opt(drive, 'user').trim();
    const pass = opt(drive, 'pass');
    if (server === '' || user === '') throw new Error('Emby需要服务器地址和用户名');
    const resp = embyRaw('POST', server + '/emby/Users/AuthenticateByName',
        JSON.stringify({ Username: user, Pw: pass }), null, drive);
    const code = resp.status;
    if (code === 401) { markAuthRequired(key); throw new Error('Emby用户名或密码错误'); }
    if (code === 403) { COOLDOWN[key] = Date.now() + 300000; throw new Error('Emby账号或客户端被服务器拒绝'); }
    if (code === 429) { cooldownFromResponse(resp, key); throw new Error('Emby请求过于频繁，请稍后再试'); }
    if (code < 200 || code >= 300) throw new Error('Emby认证失败: HTTP ' + code);
    const auth = JSON.parse(resp.content);
    if (!auth || typeof auth !== 'object' || opt(auth, 'AccessToken') === '' || embyUid(auth) === '') {
        throw new Error('Emby认证失败: 响应不完整');
    }
    persistAuth(key, auth);
    return auth;
}

/** p007h.a.a(D, f)：Emby 管理参数（本地覆盖 → ext 全局 → 默认）。 */
function prefInt(v) {
    const n = parseInt(v, 10);
    return (isNaN(n) || n <= 0) ? 0 : Math.min(n, 100);
}

function embyPrefs() {
    const itl = str(EMBY_LOCAL.embyItemTypesLocal || '').trim();
    const stl = str(EMBY_LOCAL.embySearchTypesLocal || '').trim();
    const lim = prefInt(EMBY_LOCAL.embySearchLimitLocal);
    const psz = prefInt(EMBY_LOCAL.embyPageSizeLocal);
    const itlG = str(EXT_CFG.embyItemTypes || '').trim();
    const itemTypes = itl !== '' ? itl : (itlG !== '' ? itlG : 'Movie,Series');
    const stlG = str(EXT_CFG.embySearchTypes || '').trim();
    const searchTypes = stl !== '' ? stl : (stlG !== '' ? stlG : 'Movie,Series,BoxSet');
    const limG = prefInt(EXT_CFG.embySearchLimit);
    const searchLimit = lim > 0 ? lim : (limG > 0 ? limG : 50);
    const pszG = prefInt(EXT_CFG.pageSize);
    const pageSize = psz > 0 ? psz : (pszG > 0 ? pszG : 20);
    return { a: itemTypes, b: searchTypes, c: searchLimit, d: pageSize };
}

// ============================ 筛选（G/d/g/I） ============================

/** FishDrive.G：ext 配置里的筛选组（webdavFilters/embyFilters）。 */
function cfgFilters(key) {
    const out = [];
    const arr = Array.isArray(EXT_CFG[key]) ? EXT_CFG[key] : null;
    if (!arr) return out;
    for (const grp of arr) {
        if (!grp || typeof grp !== 'object') continue;
        const values = [];
        const vs = Array.isArray(grp.values) ? grp.values : null;
        if (vs) {
            for (const v of vs) {
                if (v && typeof v === 'object') values.push({ n: opt(v, 'n'), v: opt(v, 'v') });
            }
        }
        out.push({ key: opt(grp, 'key'), name: opt(grp, 'name'), value: values });
    }
    return out;
}

/** FishDrive.d：服务端筛选数组 → 筛选组（"全部" + 值，>1 条才入）。 */
function appendFilter(list, key, name, arr) {
    if (!arr || arr.length === 0) return;
    const values = [{ n: '全部', v: '' }];
    for (const el of arr) {
        const s = str(el === undefined || el === null ? '' : el).trim();
        if (s !== '' && s !== 'null') values.push({ n: s, v: s });
    }
    if (values.length > 1) list.push({ key: key, name: name, value: values });
}

/** FishDrive.g：默认筛选 + Items/Filters 响应合并。 */
function mergeFilters(list, filtersJson) {
    const out = [];
    for (const f of list || []) out.push(f);
    if (filtersJson && typeof filtersJson === 'object') {
        appendFilter(out, 'genre', '类型', filtersJson.Genres);
        appendFilter(out, 'year', '年份', filtersJson.Years);
        appendFilter(out, 'rating', '分级', filtersJson.OfficialRatings);
        appendFilter(out, 'tag', '标签', filtersJson.Tags);
    }
    return out;
}

/** FishDrive.I：extend 筛选 → Emby 查询参数透传。 */
function filterPass(params, extend, key, target) {
    const v = extend ? extend[key] : undefined;
    if (v === undefined || v === null) return;
    const s = String(v);
    if (s === '') return;
    params[target] = s;
}

// ============================ WebDAV（z + p004e.f 比较器 + multistatus 解析） ============================

function localTag(tag) {
    const s = String(tag || '');
    const i = s.indexOf(':');
    return (i >= 0 ? s.substring(i + 1) : s).toLowerCase();
}

/** OkHttpSardine list() 的 multistatus 解析 → DavResource 语义 {name,path,isDir,size,modified}。 */
function parseMultistatus(xml) {
    const $ = cheerio.load(xml, { xml: true });
    const out = [];
    $('*').each(function (i, el) {
        if (localTag(el.tagName) !== 'response') return;
        let href = '';
        let isDir = false;
        let size = 0;
        let modified = '';
        $(el).find('*').each(function (j, ch) {
            const t = localTag(ch.tagName);
            if (t === 'href' && href === '') href = $(ch).text().trim();
            else if (t === 'collection') isDir = true;
            else if (t === 'getcontentlength' && size === 0) {
                const n = parseInt($(ch).text().trim(), 10);
                if (!isNaN(n)) size = n;
            } else if (t === 'getlastmodified' && modified === '') {
                modified = $(ch).text().trim();
            }
        });
        let path = uriDecode(href);
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
            const m = /^[a-z][a-z0-9+.-]*:\/\/[^\/?#]*(\/[^?#]*)?/i.exec(path);
            path = m && m[1] ? m[1] : '/';
        }
        let name = path;
        while (name.length > 1 && name.charAt(name.length - 1) === '/') name = name.substring(0, name.length - 1);
        const li = name.lastIndexOf('/');
        name = li >= 0 ? name.substring(li + 1) : name;
        out.push({ name: name, path: path, isDir: isDir, size: size, modified: modified });
    });
    return out;
}

function davModTime(e) {
    const t = Date.parse(e.modified || '');
    return isNaN(t) ? 0 : t;
}

/** p004e.f(type,1,order)：DavResource 排序（date/name/size × asc/desc；未知类型 Java 恒返 -1）。 */
function davSort(list, type, order) {
    const asc = order === 'asc';
    list.sort(function (a, b) {
        if (type === 'date') { return asc ? javaCompare(davModTime(a), davModTime(b)) : javaCompare(davModTime(b), davModTime(a)); }
        if (type === 'name') { return asc ? javaCompare(a.name, b.name) : javaCompare(b.name, a.name); }
        if (type === 'size') { return asc ? javaCompare(a.size, b.size) : javaCompare(b.size, a.size); }
        return -1;
    });
}

/** FishDrive.z：WebDAV 列目录（PROPFIND Depth:1，去自身，按扩展名过滤）。 */
function davList(drive, subPath, exts) {
    const server = opt(drive, 'server');
    const basePath = uriPath(server);
    let p = str(subPath);
    if (!p.startsWith(basePath)) p = basePath + p;
    const url = serverBase(drive) + p;
    const headers = {
        'Authorization': 'Basic ' + bytesToB64(utf8ToBytes(opt(drive, 'user') + ':' + opt(drive, 'pass'))),
        'Depth': '1',
        'Content-Type': 'text/xml; charset=utf-8',
    };
    const body = '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>';
    const res = req(url, { method: 'propfind', headers: headers, body: body, timeout: 30000 });
    const xml = bodyOf(res);
    if (xml === '') throw new Error('WebDAV 列表失败: 空响应');
    const entries = parseMultistatus(xml);
    if (entries.length === 0) throw new Error('WebDAV 列表失败: multistatus 缺失');
    entries.shift(); // list2.remove(0)：去掉自身条目
    const out = [];
    for (const e of entries) {
        if (!e.isDir && e.name.indexOf('.') < 0) continue;
        if (!e.isDir && exts.indexOf(fileExt(e.name).toLowerCase()) < 0) continue;
        out.push(e);
    }
    return out;
}

// ============================ 输出组帧（p001b.g/k 映射） ============================

/** g.A：home 三字段（muCore.homeData 无 list 形参，见文件头差异说明）。 */
function resultHome(classes, list, filters) {
    return JSON.stringify({ class: classes, list: list, filters: filters });
}

/** g.y：{list}。 */
function resultList(list) { return JSON.stringify({ list: list || [] }); }

/** g.o(1,1,0,1) 风格分页。 */
function resultSinglePage(list) { return pageData(list || [], 1, 1, PAGE_UNKNOWN, 1); }

/** 样式 rect 0.75（p001b.i.a(0.75f)）。 */
function styleRect() { return { type: 'rect', ratio: 0.75 }; }

// ============================ 画质标签（FishDrive.x/e） ============================

function addTag(sb, s) {
    const cur = sb.join(' ┆ ');
    if (cur.toLowerCase().indexOf(str(s).toLowerCase()) >= 0) return;
    sb.push(str(s));
}

/** FishDrive.x：MediaSource → 「版本N 4K HEVC…」标签（无信息回退 prefix）。 */
function qualityLabel(prefix, source) {
    let vstream = null;
    const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : null;
    if (streams) {
        for (const s of streams) {
            if (s && opt(s, 'Type') === 'Video') { vstream = s; break; }
        }
    }
    const sb = [];
    if (vstream) {
        const h = intOr(vstream, 'Height', 0);
        const w = intOr(vstream, 'Width', 0);
        if (h >= 1800 || w >= 3000) addTag(sb, '4K');
        else if (h >= 1300 || w >= 2200) addTag(sb, '2K');
        else if (h >= 900 || w >= 1600) addTag(sb, '1080P');
        else if (h >= 650 || w >= 1100) addTag(sb, '720P');
        else if (h >= 430 || w >= 700) addTag(sb, '480P');
        else if (h > 0) addTag(sb, h + 'P');
        const upper = (str(vstream.VideoRangeType) + ' ' + str(vstream.VideoRange) + ' ' +
            str(vstream.DisplayTitle) + ' ' + str(vstream.CodecTag) + ' ' + str(source.Name)).toUpperCase();
        if (upper.indexOf('DOVI') >= 0 || upper.indexOf('DOLBY VISION') >= 0 || upper.indexOf('DOLBYVISION') >= 0 ||
            /\bDV\b/.test(upper) || upper.indexOf('DVHE') >= 0 || upper.indexOf('DVH1') >= 0 ||
            intOr(vstream, 'DvProfile', -1) >= 0) {
            addTag(sb, '杜比视界');
        } else if (upper.indexOf('HDR10PLUS') >= 0 || upper.indexOf('HDR10+') >= 0) {
            addTag(sb, 'HDR10+');
        } else if (upper.indexOf('HDR10') >= 0) {
            addTag(sb, 'HDR10');
        } else if (upper.indexOf('HLG') >= 0) {
            addTag(sb, 'HLG');
        } else if (upper.indexOf('HDR') >= 0) {
            addTag(sb, 'HDR');
        }
    }
    const codecRaw = vstream
        ? (vstream.Codec !== undefined && vstream.Codec !== null ? String(vstream.Codec) : opt(source, 'VideoCodec'))
        : opt(source, 'VideoCodec');
    const codec = codecRaw.toLowerCase();
    if (codec === 'h264') addTag(sb, 'H.264');
    else if (codec === 'hevc' || codec === 'h265') addTag(sb, 'HEVC');
    else if (codec !== '') addTag(sb, codec.toUpperCase());
    return sb.length > 0 ? sb.join(' ┆ ') : prefix;
}

// ============================ Emby 数据获取（b/c/u/E/F） ============================

/** FishDrive.F：emby:name:id → [name, id]（无 ':' → null）。 */
function parseEmbyId(id) {
    if (!id || !id.startsWith('emby:')) return null;
    const rest = id.substring(5);
    const idx = rest.indexOf(':');
    if (idx < 0) return null;
    return [rest.substring(0, idx), rest.substring(idx + 1)];
}

/** FishDrive.E：item.MediaSources 优先，否则 GET PlaybackInfo。 */
function sourcesE(item, server, uid, token, itemId, drive) {
    if (Array.isArray(item.MediaSources) && item.MediaSources.length > 0) return item.MediaSources;
    const data = JSON.parse(embyGet(server + '/emby/Items/' + itemId + '/PlaybackInfo', token, { 'UserId': uid }, drive));
    return data.MediaSources || null;
}

/** FishDrive.b（实例方法语义）：Emby 媒体库行 [clsId, name, driveName, real, filters]。 */
function fetchViews(drive) {
    const rows = [];
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const driveName = opt(drive, 'name');
    const items = JSON.parse(embyGet(server + '/emby/Users/' + uid + '/Views', token, null, drive)).Items || null;
    if (items) {
        for (const it of items) {
            const vName = opt(it, 'Name');
            const vId = opt(it, 'Id');
            if (vName === '' || vId === '') continue;
            const clsId = driveName + '::' + vId;
            let fl = cfgFilters('embyFilters');
            try {
                const fj = JSON.parse(embyGet(server + '/emby/Items/Filters', token,
                    { 'UserId': uid, 'ParentId': vId, 'IncludeItemTypes': embyPrefs().a }, drive));
                fl = mergeFilters(fl, fj);
            } catch (e) { }
            rows.push([clsId, vName, driveName, true, fl]);
        }
    }
    if (rows.length === 0) rows.push([driveName, '(空)', driveName, false]);
    return rows;
}

/** FishDrive.c：个人内容（resume/next/latest/favorite）。 */
function fetchPersonal(drive, kind) {
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const params = {
        'UserId': uid,
        'Limit': String(Math.max(20, embyPrefs().d)),
        'Fields': 'PrimaryImageAspectRatio,ProductionYear,DateCreated,PremiereDate,SeriesName,SeriesId,SeriesPrimaryImageTag,ParentIndexNumber,IndexNumber,RunTimeTicks',
        'EnableUserData': 'true',
    };
    let path;
    if (kind === 'resume') {
        path = '/emby/Users/' + uid + '/Items/Resume';
        params['MediaTypes'] = 'Video';
        params['Recursive'] = 'true';
    } else if (kind === 'next') {
        path = '/emby/Shows/NextUp';
    } else if (kind === 'latest') {
        path = '/emby/Users/' + uid + '/Items/Latest';
        params['IncludeItemTypes'] = embyPrefs().a;
    } else if (kind === 'favorite') {
        path = '/emby/Users/' + uid + '/Items';
        params['Recursive'] = 'true';
        params['IsFavorite'] = 'true';
        params['IncludeItemTypes'] = embyPrefs().a;
    } else {
        return [];
    }
    const body = embyGet(server + path, token, params, drive).trim();
    if (body.startsWith('[')) {
        const arr = tryParse(body);
        return Array.isArray(arr) ? arr : [];
    }
    const data = tryParse(body);
    return (data && data.Items) || [];
}

/** FishDrive.H：个人内容排序键。 */
function personalSortKey(kind, item) {
    const ud = item.UserData || null;
    if (kind === 'resume' && ud) return str(ud.LastPlayedDate || '');
    if (kind === 'next') return str(item.PremiereDate || '');
    const dc = item.DateCreated;
    return (dc === undefined || dc === null) ? str(item.SortName || '') : String(dc);
}

/** FishDrive.u：单服务器搜索。 */
function searchDrive(key, drive) {
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const driveName = opt(drive, 'name');
    const prefs = embyPrefs();
    const params = {
        'SortBy': 'SortName',
        'SortOrder': 'Ascending',
        'Fields': 'BasicSyncInfo,PrimaryImageAspectRatio,ProductionYear',
        'StartIndex': '0',
        'ImageTypeLimit': '1',
        'Recursive': 'true',
        'SearchTerm': key,
        'IncludeItemTypes': prefs.b,
        'Limit': String(prefs.c),
    };
    const data = JSON.parse(embyGet(server + '/emby/Users/' + uid + '/Items', token, params, drive));
    const items = Array.isArray(data.Items) ? data.Items : null;
    const out = [];
    if (items) {
        for (const it of items) {
            const id = opt(it, 'Id');
            const name = opt(it, 'Name');
            const tag = imageTag(it);
            const year = opt(it, 'ProductionYear');
            out.push(vod(embyId(driveName, id), name, picUrl(server, id, tag), '[' + driveName + '] ' + year));
        }
    }
    return out;
}

// ============================ search（$host$5abcbf7c29fbb7fe） ============================

/** FishDrive.searchContent(str, quick, pg)：仅第 1 页；聚合全部启用 Emby 服务器。 */
function searchContent(key, pg) {
    const out = [];
    if (String(pg) !== '1') return resultList(out);
    const embyDrives = [];
    for (const drive of DRIVES) {
        if (isEmby(drive) && DISABLED.indexOf(opt(drive, 'name')) < 0) embyDrives.push(drive);
    }
    if (embyDrives.length === 0) return resultList(out);
    for (const drive of embyDrives) {
        try {
            for (const row of searchDrive(key, drive)) out.push(row);
        } catch (e) {
            log('[FishDrive] search ' + opt(drive, 'name') + ': ' + (e && e.message ? e.message : e));
        }
    }
    return resultList(out);
}

// ============================ 设置中心（A/$host$b5d914d976e0069f） ============================

/** FishDrive.A：设置项（k(id,name,pic,remark,actionStr)）。 */
function settingsItems() {
    const embyCount = DRIVES.filter(isEmby).length;
    const out = [];
    out.push(vod('fishdrive_server_settings', '服务器与账号', icon('yunpan.jpg'),
        DRIVES.length + '个 · 启用' + (DRIVES.length - DISABLED.length) + '个', { action: 'fishdrive_server_settings' }));
    out.push(vod('fishdrive_emby_settings', 'Emby 设置', icon('home0.jpg'),
        embyCount > 0 ? '个人内容、搜索' : '未配置服务器', { action: 'fishdrive_emby_settings' }));
    out.push(vod('fishdrive_display_manage', '分类与排序', icon('sort0.jpg'),
        '隐藏' + CAT_HIDDEN.length + '个 · 调整顺序', { action: 'fishdrive_display_manage' }));
    out.push(vod('fishdrive_network_acceleration', 'WebDAV 加速', icon('performance.jpg'),
        GO_PROXY_WEBDAV ? '已开启' : '已关闭', { action: 'fishdrive_network_acceleration' }));
    out.push(vod('fishdrive_media_maintenance', '缓存与维护', icon('clean0.jpg'),
        '刷新、清理', { action: 'fishdrive_media_maintenance' }));
    out.push(vod('fishdrive_help', '使用帮助', icon('help.jpg'),
        '配置说明', { action: 'fishdrive_help' }));
    return out;
}

/** N1.u（App CDN 前缀）→ JS 无运行时，恒 ''。 */
const N1_U = '';
function icon(name) { return N1_U + name; }

// ============================ 配置持久化（L/M） ============================

/** FishDrive.L：.fishdrive_config 落盘并清 home 缓存。 */
function saveConfig() {
    try {
        const out = { drives: DRIVES };
        if (CAT_ORDER.length > 0) out.categoryOrder = CAT_ORDER.slice();
        if (CAT_HIDDEN.length > 0) out.hiddenCategories = CAT_HIDDEN.slice();
        out.goProxyWebdav = GO_PROXY_WEBDAV;
        out.embyPersonalResume = P_RESUME;
        out.embyPersonalNext = P_NEXT;
        out.embyPersonalLatest = P_LATEST;
        out.embyPersonalFavorite = P_FAVORITE;
        if (DISABLED.length > 0) out.disabledServers = DISABLED.slice();
        for (const k of Object.keys(EMBY_LOCAL)) out[k] = EMBY_LOCAL[k];
        kvSet('.fishdrive_config', JSON.stringify(out));
    } catch (e) {
        log('[FishDrive] saveConfig: ' + (e && e.message ? e.message : e));
    }
    HOME_CACHE = null;
}

// ============================ init（FishDrive.init） ============================

function doInit(ext) {
    DRIVES = [];
    EMBY_LOCAL = {};
    for (const k of Object.keys(AUTH_MEM)) delete AUTH_MEM[k];
    for (const k of Object.keys(COOLDOWN)) delete COOLDOWN[k];
    DEVICE_ID = '';
    let extDeviceId = '';
    // 读 .fishdrive_config
    const cfgRaw = kvGet('.fishdrive_config');
    if (cfgRaw !== '') {
        try {
            const cfg = JSON.parse(cfgRaw);
            if (Array.isArray(cfg.drives)) {
                for (const d of cfg.drives) {
                    if (d && typeof d === 'object') DRIVES.push(d);
                }
            }
            extDeviceId = opt(cfg, 'deviceId');
            if (Array.isArray(cfg.categoryOrder)) {
                CAT_ORDER.length = 0;
                for (const s of cfg.categoryOrder) CAT_ORDER.push(str(s));
            }
            if (Array.isArray(cfg.hiddenCategories)) {
                CAT_HIDDEN.length = 0;
                for (const s of cfg.hiddenCategories) CAT_HIDDEN.push(str(s));
            }
            GO_PROXY_WEBDAV = cfg.goProxyWebdav === true;
            P_RESUME = cfg.embyPersonalResume !== false;   // optBoolean 默认 true
            P_NEXT = cfg.embyPersonalNext !== false;
            P_LATEST = cfg.embyPersonalLatest !== false;
            P_FAVORITE = cfg.embyPersonalFavorite !== false;
            if (Array.isArray(cfg.disabledServers)) {
                DISABLED.length = 0;
                for (const s of cfg.disabledServers) DISABLED.push(str(s));
            }
            EMBY_LOCAL = {};
            for (const key of LOCAL_KEYS) {
                if (cfg[key] !== undefined) EMBY_LOCAL[key] = cfg[key];
            }
        } catch (e) {
            log('[FishDrive] loadConfig: ' + (e && e.message ? e.message : e));
        }
    }
    // .fishdrive_device
    DEVICE_ID = kvGet('.fishdrive_device').trim();
    if (DEVICE_ID === '') {
        DEVICE_ID = extDeviceId !== '' ? extDeviceId : uuid4();
        kvSet('.fishdrive_device', DEVICE_ID);
    }
    // .fishdrive_auth
    try {
        const authRaw = kvGet('.fishdrive_auth');
        AUTH_DISK = authRaw === '' ? {} : (tryParse(authRaw) || {});
    } catch (e) {
        AUTH_DISK = {};
    }
    if (extDeviceId !== '') saveConfig();
    DEVICE_NAME = 'Android Device'; // Build.MODEL 不可得 → Java catch 兜底值
    // ext（FishCrypto.g 解码后：URL 或 JSON 明文）
    const extStr = ext === undefined || ext === null ? '' : String(ext);
    if (extStr !== '') {
        try {
            let raw = extStr;
            if (raw.startsWith('http')) {
                const fetched = bodyOf(httpGet(raw, {}, 30000));
                if (fetched !== '') raw = String(fetched);
            }
            const cfg = JSON.parse(raw);
            EXT_CFG = cfg;
            const drives = Array.isArray(cfg.drives) ? cfg.drives : null;
            if (drives) {
                for (const d of drives) {
                    if (!d || typeof d !== 'object') continue;
                    if (d.type === undefined) d.type = 'webdav';
                    const name = opt(d, 'name');
                    let exists = false;
                    if (name !== '') {
                        for (const e2 of DRIVES) {
                            if (opt(e2, 'name') === name) { exists = true; break; }
                        }
                    }
                    if (!exists) DRIVES.push(d);
                }
            }
        } catch (e) {
            log('[FishDrive] loadExtendConfig: ' + (e && e.message ? e.message : e));
        }
    }
    // this.a：字幕扩展配置 + 视频扩展
    SUB_EXTS_ALL = [];
    const subExts = Array.isArray(EXT_CFG.subtitleExts) ? EXT_CFG.subtitleExts : null;
    if (subExts) {
        for (const s of subExts) SUB_EXTS_ALL.push(str(s).toLowerCase());
    } else {
        SUB_EXTS_ALL.push('ass', 'ssa', 'srt');
    }
    for (const v of VIDEO_EXTS) SUB_EXTS_ALL.push(v);
}

// ============================ home（$host$1b26b551389a5dab） ============================

function homeContent(filter) {
    if (HOME_CACHE !== null) return HOME_CACHE;
    const classes = [];
    const filters = {};
    const embyDrives = [];
    for (const drive of DRIVES) {
        const name = opt(drive, 'name');
        if (name === '' || DISABLED.indexOf(name) >= 0) continue;
        if (isEmby(drive)) { embyDrives.push(drive); continue; }
        classes.push({ type_id: name, type_name: name, type_flag: '1' });
        filters[name] = cfgFilters('webdavFilters');
    }
    const multi = embyDrives.length > 1;
    if (embyDrives.length > 0) {
        for (const drive of embyDrives) {
            const name = opt(drive, 'name');
            let rows = VIEW_CACHE[name];
            if (!rows) {
                try {
                    rows = fetchViews(drive);
                    VIEW_CACHE[name] = rows;
                } catch (e) {
                    log('[FishDrive] Emby homeContent: ' + (e && e.message ? e.message : e));
                    rows = [[name, '(离线)', name, false]];
                }
            }
            for (const row of rows) {
                let viewName = row[1];
                if (multi) viewName = row[2] + '·' + viewName;
                // Gson null 省略：type_flag 仅在真实媒体库时为 "1"
                const cls = { type_id: row[0], type_name: viewName };
                if (row[3]) cls.type_flag = '1';
                classes.push(cls);
                if (row[3]) filters[row[0]] = row.length > 4 ? row[4] : cfgFilters('embyFilters');
            }
        }
    }
    if (embyDrives.length > 0 && (P_RESUME || P_NEXT || P_LATEST || P_FAVORITE)) {
        classes.push({ type_id: 'emby_personal', type_name: '我的 Emby' });  // Gson null 省略
    }
    if (CAT_ORDER.length > 0 && classes.length > 1) {
        const ordered = [];
        for (const want of CAT_ORDER) {
            for (let i = 0; i < classes.length; i++) {
                if (classes[i].type_id === want) {
                    ordered.push(classes[i]);
                    classes.splice(i, 1);
                    break;
                }
            }
        }
        for (const c of classes) ordered.push(c);
        classes.length = 0;
        for (const c of ordered) classes.push(c);
    }
    if (CAT_HIDDEN.length > 0) {
        for (let i = classes.length - 1; i >= 0; i--) {
            if (CAT_HIDDEN.indexOf(classes[i].type_id) >= 0) classes.splice(i, 1);
        }
    }
    let list = [];
    if (classes.length > 0) {
        try {
            const r = tryParse(categoryContent(classes[0].type_id, '1', {}));
            list = (r && r.list) || [];
        } catch (e) {
            list = [];
        }
    }
    classes.push({ type_id: 'setting', type_name: '设置' });  // Gson null 省略
    HOME_CACHE = resultHome(classes, list, filters);
    return HOME_CACHE;
}

// ============================ category（$host$f9d7235748f992e0） ============================

function categoryContent(tid, pg, extend) {
    extend = extend || {};
    if (tid === 'setting' && String(pg) === '1') {
        return resultList(settingsItems());
    }
    if (tid === 'emby_personal') {
        const out = [];
        if (P_RESUME) out.push(vod('emby_personal::resume', '继续观看', icon('strategy.jpg'), '聚合全部已启用服务器', { vod_tag: 'folder' }));
        if (P_NEXT) out.push(vod('emby_personal::next', '下一集', icon('update.jpg'), '聚合全部已启用服务器', { vod_tag: 'folder' }));
        if (P_LATEST) out.push(vod('emby_personal::latest', '最新内容', icon('version.jpg'), '聚合全部已启用服务器', { vod_tag: 'folder' }));
        if (P_FAVORITE) out.push(vod('emby_personal::favorite', '我的收藏', icon('home.jpg'), '聚合全部已启用服务器', { vod_tag: 'folder' }));
        const g = { list: out, page: 1, pagecount: 1, limit: PAGE_UNKNOWN, total: 1 };
        return JSON.stringify(g);
    }
    if (tid.startsWith('emby_personal::')) {
        return personalCategory(tid.substring(15));
    }
    const hasSep = tid.indexOf('::') >= 0;
    const driveName = hasSep
        ? tid.substring(0, tid.indexOf('::'))
        : (tid.indexOf('/') >= 0 ? tid.substring(0, tid.indexOf('/')) : tid);
    const drive = findDrive(driveName);
    if (!drive) return resultList([]);
    if (!isEmby(drive)) return webdavCategory(drive, tid, extend);
    return embyCategory(drive, tid, pg, extend);
}

/** WebDAV 目录分支。 */
function webdavCategory(drive, tid, extend) {
    const driveName = opt(drive, 'name');
    const subPath = tid.indexOf('/') >= 0 ? tid.substring(tid.indexOf('/')) : '';
    const order = extend.order !== undefined && extend.order !== null ? String(extend.order) : '';
    const type = extend.type !== undefined && extend.type !== null ? String(extend.type) : '';
    const dirs = [];
    const files = [];
    for (const r of davList(drive, subPath, VIDEO_EXTS)) {
        (r.isDir ? dirs : files).push(r);
    }
    if (type !== '' && order !== '') {
        davSort(dirs, type, order);
        davSort(files, type, order);
    }
    const out = [];
    for (const r of dirs) {
        out.push(vod(driveName + r.path, r.name, FOLDER_ICON, '', { vod_tag: 'folder' }));
    }
    for (const r of files) {
        out.push(vod(driveName + r.path, r.name, FILE_ICON, sizeFmt(r.size), { vod_tag: 'file' }));
    }
    return resultSinglePage(out);
}

/** Emby 媒体库分支。 */
function embyCategory(drive, tid, pg, extend) {
    const viewId = tid.indexOf('::') >= 0 ? tid.substring(tid.indexOf('::') + 2) : '';
    if (viewId === '') return resultList([]);
    let page = parseInt(String(pg), 10);
    if (isNaN(page) || page < 1) page = 1;
    let sortBy = extend.sort !== undefined && extend.sort !== null ? String(extend.sort) : '';
    let sortOrder = 'Descending';
    if (sortBy === '') {
        sortBy = 'DateLastContentAdded,SortName';
    } else if (sortBy.indexOf('|') >= 0) {
        sortOrder = sortBy.substring(sortBy.indexOf('|') + 1);
        sortBy = sortBy.substring(0, sortBy.indexOf('|'));
    }
    const prefs = embyPrefs();
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const params = {
        'SortBy': sortBy,
        'IncludeItemTypes': prefs.a,
        'SortOrder': sortOrder,
        'ParentId': viewId,
        'Recursive': 'true',
        'Limit': String(prefs.d),
        'StartIndex': String((page - 1) * prefs.d),
        'ImageTypeLimit': '1',
        'EnableImageTypes': 'Primary,Backdrop,Thumb,Banner',
        'Fields': 'BasicSyncInfo,PrimaryImageAspectRatio,ProductionYear,CommunityRating,OfficialRating',
        'EnableUserData': 'true',
    };
    filterPass(params, extend, 'genre', 'Genres');
    filterPass(params, extend, 'year', 'Years');
    filterPass(params, extend, 'rating', 'OfficialRatings');
    filterPass(params, extend, 'tag', 'Tags');
    filterPass(params, extend, 'played', 'IsPlayed');
    filterPass(params, extend, 'favorite', 'IsFavorite');
    const data = JSON.parse(embyGet(server + '/emby/Users/' + uid + '/Items', token, params, drive));
    const items = Array.isArray(data.Items) ? data.Items : [];
    const driveName = opt(drive, 'name');
    const out = [];
    for (const it of items) {
        const id = opt(it, 'Id');
        const name = opt(it, 'Name');
        const tag = imageTag(it);
        const year = opt(it, 'ProductionYear');
        const rating = numOr(it, 'CommunityRating');
        const ud = it.UserData || null;
        const played = !!(ud && ud.Played);
        let remark = '';
        if (played) remark += '[看] ';
        if (rating > 0) remark += rating.toFixed(1);
        if (year !== '') {
            if (remark.length > 0) remark += ' ';
            remark += year;
        }
        out.push(vod(embyId(driveName, id), name, picUrl(server, id, tag),
            remark.length > 0 ? remark : '', { style: styleRect() }));
    }
    const total = intOr(data, 'TotalRecordCount', 0);
    const pagecount = Math.ceil(total / prefs.d);
    return pageData(out, page, pagecount, prefs.d, total);
}

/** 我的 Emby 聚合分支（emby_personal::resume/next/latest/favorite）。 */
function personalCategory(kind) {
    const embyDrives = [];
    for (const drive of DRIVES) {
        const name = opt(drive, 'name');
        if (isEmby(drive) && name !== '' && DISABLED.indexOf(name) < 0) embyDrives.push(drive);
    }
    const rows = [];
    for (const drive of embyDrives) {
        try {
            const items = fetchPersonal(drive, kind);
            const dname = opt(drive, 'name');
            for (const it of items) {
                if (it && typeof it === 'object') {
                    const copy = JSON.parse(JSON.stringify(it));
                    copy._fishDrive = dname;
                    rows.push(copy);
                }
            }
        } catch (e) { }
    }
    rows.sort(function (a, b) { return javaCompare(personalSortKey(kind, b), personalSortKey(kind, a)); });
    const multi = embyDrives.length > 1;
    const out = [];
    for (const it of rows) {
        const dname = str(it._fishDrive || '');
        const itemId = opt(it, 'Id');
        if (dname === '' || itemId === '') continue;
        const type = opt(it, 'Type');
        const isEp = type === 'Episode';
        const baseName = isEp
            ? (opt(it, 'SeriesName', opt(it, 'Name')) !== '' ? opt(it, 'SeriesName', opt(it, 'Name')) : opt(it, 'Name'))
            : opt(it, 'Name');
        if (baseName === '') continue;
        let label = '';
        if (multi) label += '[' + dname + '] ';
        let picRef = itemId;
        if (isEp) {
            const season = intOr(it, 'ParentIndexNumber', 0);
            const epnum = intOr(it, 'IndexNumber', 0);
            if (season > 0 && epnum > 0) label += 'S' + pad2(season) + 'E' + pad2(epnum);
            else if (epnum > 0) label += '第' + epnum + '集';
        }
        const runtime = intOr(it, 'RunTimeTicks', 0);
        const ud = it.UserData || null;
        const pos = ud ? intOr(ud, 'PlaybackPositionTicks', 0) : 0;
        if (runtime > 0 && pos > 0) {
            if (label.length > 0) label += ' · ';
            label += String(Math.min(99, Math.max(1, Math.round((pos * 100.0) / runtime)))) + '%';
        }
        const drive = findDrive(dname);
        if (!drive) continue;
        let tag = imageTag(it);
        if (tag === '' && isEp && opt(it, 'SeriesId') !== '') {
            picRef = opt(it, 'SeriesId');
            tag = opt(it, 'SeriesPrimaryImageTag');
        }
        let playId = itemId;
        if (isEp && opt(it, 'SeriesId') !== '') playId = opt(it, 'SeriesId');
        out.push(vod(embyId(dname, playId), baseName, picUrl(rServer(drive), picRef, tag),
            label, { style: styleRect() }));
    }
    return resultSinglePage(out);
}

// ============================ detail（$host$6c1ebb3cb60973b4） ============================

function detailContent(id) {
    const id0 = String(id);
    if (id0.startsWith('fishdrive_')) {
        // Java：AbstractC0302v0.g0 注册 action 分发后返回 ""（设置项点击 → action()）
        return '';
    }
    if (id0.startsWith('emby:')) return detailEmby(id0);
    return detailWebdav(id0);
}

/** WebDAV 文件详情：同名/全部字幕以 ~~~name@@@ext@@@path 并入播放 id。 */
function detailWebdav(id) {
    const slash = id.indexOf('/');
    if (slash < 0) throw new Error('FishDrive detail: bad webdav id'); // Java lastIndexOf(-1) 越界等价
    const driveName = id.substring(0, slash);
    const dirPart = id.substring(0, id.lastIndexOf('/'));
    const subPath = dirPart.indexOf('/') >= 0 ? dirPart.substring(dirPart.indexOf('/')) + '/' : '';
    const baseName = dirPart.substring(dirPart.lastIndexOf('/') + 1);
    const drive = findDrive(driveName);
    if (!drive) return JSON.stringify({ list: [{}] });
    const rows = davList(drive, subPath, SUB_EXTS_ALL);
    const subs = [];
    for (const r of rows) {
        if (!r.isDir && SUBTITLE_EXTS.indexOf(fileExt(r.name).toLowerCase()) >= 0) subs.push(r);
    }
    rows.sort(function (a, b) { return javaCompare(a.name, b.name); });
    const entries = [];
    for (const r of rows) {
        if (!isVideo(r.name)) continue;
        let entry = r.name + '$' + driveName + r.path;
        let matched = '';
        for (const s of subs) {
            if (baseNoExt(s.name) === baseNoExt(r.name)) {
                matched += '~~~' + s.name + '@@@' + fileExt(s.name).toLowerCase() + '@@@' + driveName + s.path;
            }
        }
        if (matched === '') {
            for (const s of subs) {
                matched += '~~~' + s.name + '@@@' + fileExt(s.name).toLowerCase() + '@@@' + driveName + s.path;
            }
        }
        entries.push(entry + matched);
    }
    const v = vod(baseName, baseName, FILE_ICON);
    v.vod_play_from = driveName;
    v.vod_play_url = entries.join('#');
    return detailData(v);
}

/** Emby 详情：电影 → 版本分组；剧集 → 季/集遍历 + 「服务器默认」+ 版本分组。 */
function detailEmby(id) {
    const parts = parseEmbyId(id);
    if (!parts) return JSON.stringify({ list: [{}] });
    const driveName = parts[0];
    let itemId = parts[1];
    const dd = itemId.indexOf('::');
    const mediaSourceId = dd >= 0 ? itemId.substring(dd + 2) : '';
    if (dd >= 0) itemId = itemId.substring(0, dd);
    const drive = findDrive(driveName);
    if (!drive) return JSON.stringify({ list: [{}] });
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const item = JSON.parse(embyGet(server + '/emby/Users/' + uid + '/Items/' + itemId, token, {
        'Fields': 'Overview,Genres,People,Studios,CommunityRating,OfficialRating,ProductionYear,DateCreated,MediaSources,MediaStreams',
    }, drive));
    const name = opt(item, 'Name');
    const overview = str(item.Overview || '').replace(/\u00A0/g, ' ');
    const tag = imageTag(item);
    const genresArr = Array.isArray(item.Genres) ? item.Genres : [];
    let genres = '';
    for (let i = 0; i < genresArr.length; i++) {
        if (i > 0) genres += ' / ';
        genres += str(genresArr[i] === undefined || genresArr[i] === null ? '' : genresArr[i]);
    }
    const year = opt(item, 'ProductionYear');
    const rating = numOr(item, 'CommunityRating');
    const ratingStr = rating > 0 ? rating.toFixed(1) : '';
    const official = opt(item, 'OfficialRating');
    let actors = '';
    let directors = '';
    const people = Array.isArray(item.People) ? item.People : [];
    for (const p of people) {
        if (!p || typeof p !== 'object') continue;
        const pname = opt(p, 'Name');
        const ptype = opt(p, 'Type');
        const prole = opt(p, 'Role');
        if (ptype === 'Actor' && pname !== '') {
            if (actors.length > 0) actors += ' / ';
            actors += pname + (prole !== '' ? '(' + prole + ')' : '');
        } else if (ptype === 'Director' && pname !== '') {
            if (directors.length > 0) directors += ' / ';
            directors += pname;
        }
    }
    let studios = '';
    const studioArr = Array.isArray(item.Studios) ? item.Studios : [];
    for (const st of studioArr) {
        if (!st || typeof st !== 'object') continue;
        const sn = opt(st, 'Name');
        if (sn !== '') {
            if (studios.length > 0) studios += ' / ';
            studios += sn;
        }
    }
    const flags = [];
    const urls = [];
    if (item.IsFolder === true) {
        const groups = {};
        try {
            const seasonsData = tryParse(embyGet(server + '/emby/Users/' + uid + '/Items', token, {
                'ParentId': itemId,
                'IncludeItemTypes': 'Season',
                'Recursive': 'false',
                'Fields': 'Name,Id,IndexNumber',
            }, drive));
            const seasons = seasonsData && Array.isArray(seasonsData.Items) ? seasonsData.Items : null;
            if (seasons) {
                for (let si = 0; si < seasons.length; si++) {
                    const season = seasons[si];
                    const sId = opt(season, 'Id');
                    let sLabel = opt(season, 'Name');
                    if (sLabel === '') sLabel = '第' + intOr(season, 'IndexNumber', si + 1) + '季';
                    const sSanit = sLabel.replace(/#/g, '-').replace(/\$/g, '|');
                    const epsData = tryParse(embyGet(server + '/emby/Users/' + uid + '/Items', token, {
                        'ParentId': sId,
                        'IncludeItemTypes': 'Episode',
                        'Recursive': 'false',
                        'Fields': 'Name,Id,IndexNumber,MediaSources,MediaStreams',
                    }, drive));
                    const eps = epsData && Array.isArray(epsData.Items) ? epsData.Items : null;
                    if (!eps) continue;
                    for (let ei = 0; ei < eps.length; ei++) {
                        const ep = eps[ei];
                        const epId = opt(ep, 'Id');
                        let eLabel = opt(ep, 'Name');
                        if (eLabel === '') eLabel = '第' + intOr(ep, 'IndexNumber', ei + 1) + '集';
                        const eSanit = eLabel.replace(/#/g, '-').replace(/\$/g, '|');
                        let sources = Array.isArray(ep.MediaSources) && ep.MediaSources.length > 0 ? ep.MediaSources : null;
                        try {
                            const es = sourcesE(ep, server, uid, token, epId, drive);
                            if (es !== null && es.length > 0) sources = es;
                        } catch (e3) {
                            log('[FishDrive] Emby episode sources ' + epId + (e3 && e3.message ? e3.message : String(e3)));
                        }
                        // 「服务器默认」：整集直连（服务器自选源）
                        groupAppend(groups, '服务器默认', sSanit + '|' + eSanit + '$' + embyId(driveName, epId));
                        if (sources) {
                            const counts = {};
                            for (let mi = 0; mi < sources.length; mi++) {
                                const src = sources[mi];
                                if (!src || typeof src !== 'object') continue;
                                const sid = opt(src, 'Id');
                                if (sid === '') continue;
                                let lbl = qualityLabel('版本' + (mi + 1), src);
                                const cnt = (counts[lbl] || 0) + 1;
                                counts[lbl] = cnt;
                                if (cnt > 1) lbl = lbl + ' ' + cnt;
                                groupAppend(groups, lbl, sSanit + '|' + eSanit + '$' + embyIdSrc(driveName, epId, sid));
                            }
                        }
                    }
                }
            }
        } catch (e16) {
            log('[FishDrive] Emby series details ' + itemId + ': ' + (e16 && e16.message ? e16.message : String(e16)));
        }
        for (const k of Object.keys(groups)) {
            flags.push(k);
            urls.push(groups[k]);
        }
        if (urls.length === 0) {
            flags.push('Emby');
            urls.push('');
        }
    } else {
        try {
            const es = sourcesE(item, server, uid, token, itemId, drive);
            if (es !== null) {
                for (let i = 0; i < es.length; i++) {
                    const src = es[i];
                    if (!src || typeof src !== 'object') continue;
                    const sid = opt(src, 'Id');
                    if (sid === '') continue;
                    const lbl = qualityLabel('版本' + (i + 1), src);
                    let lbl2 = lbl;
                    let dup = 2;
                    while (flags.indexOf(lbl2) >= 0) {
                        lbl2 = lbl + ' ' + dup;
                        dup++;
                    }
                    flags.push(lbl2);
                    urls.push(lbl2 + '$' + embyIdSrc(driveName, itemId, sid));
                }
            }
        } catch (e) { }
        if (urls.length === 0) {
            flags.push('Emby');
            urls.push(name.replace(/#/g, '-').replace(/\$/g, '|') + '$' + embyId(driveName, itemId));
        }
    }
    let remark = ratingStr;
    if (official !== '') {
        if (remark.length > 0) remark += ' ';
        remark += official;
    }
    const v = vod(id, name, picUrl(server, itemId, tag));
    v.vod_content = overview;
    v.type_name = genres;  // kVar.i：Gson 空串照常输出
    v.vod_year = year;
    if (actors !== '') v.vod_actor = actors;
    if (directors !== '') v.vod_director = directors;
    if (studios !== '') v.vod_area = studios;
    if (remark !== '') v.vod_remarks = remark;
    v.vod_play_from = flags.join('$$$');
    v.vod_play_url = urls.join('$$$');
    return detailData(v);
}

/** LinkedHashMap 组帧（保持插入序）。 */
function groupAppend(groups, key, entry) {
    if (!groups[key]) groups[key] = [];
    groups[key].push(entry);
}

// ============================ play（$host$62d5eed2b06b9d14） ============================

function playerContent(flag, id, vipFlags) {
    // AbstractC0280n1.i（弹幕）在 JS no-op → 不输出 danmaku 字段
    if (!id.startsWith('emby:')) return playWebdav(flag, id);
    return playEmby(flag, id);
}

/** 字幕扩展名 → MIME（p001b.h.a）。 */
function subFormat(ext) {
    if (ext === 'ass' || ext === 'ssa') return 'text/x-ssa';
    if (ext === 'vtt') return 'text/vtt';
    return 'application/x-subrip';
}

/** FishDrive.B：~~~sub@@@ext@@@path → proxy 字幕轨（ProxyOrigin.getUrl → 壳 proxy://）。 */
function buildSubs(segs) {
    const out = [];
    for (const seg of segs) {
        if (seg.indexOf('@@@') < 0) continue;
        const parts = seg.split('@@@');
        if (parts.length < 3) continue;
        const subUrl = 'proxy://do=fishdrive&url=' + uriEncode(parts[2], '/');
        out.push({ url: subUrl, name: parts[0], format: subFormat(parts[1]) });
    }
    return out;
}

/** WebDAV 直链播放（goProxyWebdav 分支 JS 不可达，见文件头）。 */
function playWebdav(flag, id) {
    const segs = String(id).split('~~~');
    const fileRef = segs[0];
    const slash = fileRef.indexOf('/');
    const driveName = slash >= 0 ? fileRef.substring(0, slash) : fileRef;
    const pathPart = fileRef.substring(driveName.length);
    const isIso = fileExt(pathPart).toLowerCase() === 'iso';
    const drive = findDrive(driveName);
    if (!drive) return JSON.stringify({});   // Java: new Result().r() → {}
    const url = serverBase(drive) + uriEncode(pathPart, '/');
    const headers = {};
    const auth = webdavAuth(drive);
    if (auth !== '') headers['Authorization'] = auth;
    // if (GO_PROXY_WEBDAV && goProxyReady()) { ... C0299u0.x0 本地代理桥，JS 无对应能力 }
    const subs = buildSubs(segs);
    const extra = { subs: subs };
    if (isIso) extra.format = 'video/x-iso';
    return JSON.stringify(playData(flag, url, headers, extra));
}

/** Emby 播放：PlaybackInfo（DirectPlay）→ /emby/Videos/{id}/stream + 内嵌字幕轨。 */
function playEmby(flag, id) {
    const parts = parseEmbyId(id);
    if (!parts) return JSON.stringify({ url: '' });
    const driveName = parts[0];
    let itemId = parts[1];
    const dd = itemId.indexOf('::');
    const mediaSourceId = dd >= 0 ? itemId.substring(dd + 2) : '';
    if (dd >= 0) itemId = itemId.substring(0, dd);
    const drive = findDrive(driveName);
    if (!drive) return JSON.stringify({ url: '' });
    const auth = embyAuth(drive, false);
    const server = rServer(drive);
    const uid = embyUid(auth);
    const token = str(auth.AccessToken || '');
    const q = {
        'UserId': uid,
        'IsPlayback': 'true',
        'AutoOpenLiveStream': 'false',
        'StartTimeTicks': '0',
        'MaxStreamingBitrate': String(2147483647),
    };
    if (mediaSourceId !== '') q['MediaSourceId'] = mediaSourceId;
    const body = {
        UserId: uid,
        StartTimeTicks: 0,
        MaxStreamingBitrate: 2147483647,
        AutoOpenLiveStream: false,
        EnableDirectPlay: true,
        EnableDirectStream: false,
        EnableTranscoding: false,
    };
    if (mediaSourceId !== '') body.MediaSourceId = mediaSourceId;
    const data = JSON.parse(embyChecked('POST',
        buildQuery(server + '/emby/Items/' + itemId + '/PlaybackInfo', q),
        JSON.stringify(body), token, drive).content);
    const sources = Array.isArray(data.MediaSources) ? data.MediaSources : null;
    if (!sources || sources.length === 0) return JSON.stringify({ url: '' });
    let src = null;
    if (mediaSourceId !== '') {
        for (const s of sources) {
            if (s && opt(s, 'Id') === mediaSourceId) { src = s; break; }
        }
    } else {
        src = sources[0] || null;
    }
    if (!src) return JSON.stringify({ url: '' });
    const srcId = opt(src, 'Id', mediaSourceId);
    const streamParams = { 'Static': 'true' };
    if (srcId !== '') streamParams['MediaSourceId'] = srcId;
    const streamUrl = buildQuery(server + '/emby/Videos/' + itemId + '/stream', streamParams);
    const headers = embyHeaders(token, drive);
    const subs = [];
    const streams = Array.isArray(src.MediaStreams) ? src.MediaStreams : [];
    for (const st of streams) {
        if (!st || opt(st, 'Type') !== 'Subtitle') continue;
        const codec = opt(st, 'Codec', 'srt');
        const lang = opt(st, 'DisplayLanguage');
        let title = opt(st, 'DisplayTitle');
        const idx = intOr(st, 'Index', -1);
        if (idx < 0) continue;
        if (title === '' && lang === '') title = '字幕' + (subs.length + 1);
        else if (title === '') title = lang;
        const deliveryUrl = opt(st, 'DeliveryUrl');
        let subUrl = deliveryUrl !== ''
            ? (server + deliveryUrl)
            : (server + '/emby/Videos/' + itemId + '/' + srcId + '/Subtitles/' + idx + '/Stream.' + codec);
        if (token !== '') {
            subUrl += (subUrl.indexOf('?') >= 0 ? '&' : '?') + 'api_key=' + token;
        }
        subs.push({ url: subUrl, name: title, format: subFormat(codec) });
    }
    return JSON.stringify(playData(flag, streamUrl, headers, { subs: subs }));
}

// ============================ action（$host$b5d914d976e0069f） ============================

function doAction(action) {
    const a = String(action === undefined || action === null ? '' : action);
    // Java：各入口 InitOrigin.run 弹 Android 设置对话框（RunnableC0464p/RunnableC0460l/a）——
    // JS 壳无 AlertDialog，分发骨架保留、返回 ""（与 Java 返回值一致）
    switch (a) {
        case 'fishdrive_media_maintenance': // 媒体维护对话框
        case 'fishdrive_server_settings':   // 服务器与账号对话框
        case 'fishdrive_emby_settings':     // Emby 设置对话框
        case 'fishdrive_help':              // 帮助页
        case 'fishdrive_display_manage':    // 分类与排序对话框
        case 'fishdrive_network_acceleration': // WebDAV 加速开关
            break;
        default:
            break;
    }
    return '';
}

// ============================ proxy（Proxy.java do=fishdrive → FishDrive.vod） ============================

function proxyFishDrive(params) {
    const url = params.url;
    if (url === undefined || url === null || str(url) === '') {
        throw new Error('[FishDrive] vod: missing url param');
    }
    const s = str(url);
    const slash = s.indexOf('/');
    const driveName = slash >= 0 ? s.substring(0, slash) : s;
    const pathPart = s.substring(driveName.length);
    const drive = findDrive(driveName);
    if (!drive) throw new Error('[FishDrive] vod: drive not found: ' + driveName);
    const target = serverBase(drive) + uriEncode(pathPart, '/');
    const headers = {};
    const auth = webdavAuth(drive);
    if (auth !== '') headers['Authorization'] = auth;
    // 播放器请求头透传（FishDrive.vod 白名单，TreeMap 大小写不敏感）
    const passKeys = { 'referer': 'Referer', 'icy-metadata': 'Icy-Metadata', 'range': 'Range', 'connection': 'Connection', 'accept-encoding': 'Accept-Encoding', 'user-agent': 'User-Agent' };
    for (const k of Object.keys(params)) {
        const lk = String(k).toLowerCase();
        if (passKeys[lk] && params[k] !== undefined && params[k] !== null && str(params[k]) !== '') {
            headers[passKeys[lk]] = str(params[k]);
        }
    }
    if (!headers['Range'] && params.__range) headers['Range'] = str(params.__range);
    const res = req(target, { method: 'get', headers: headers, timeout: 30000 });
    const content = bodyOf(res);
    if (!content) throw new Error('[FishDrive] vod: empty response body');
    const hs = headersOf(res);
    let ctype = 'application/octet-stream';
    for (const k of Object.keys(hs)) {
        if (String(k).toLowerCase() === 'content-type') { ctype = String(hs[k]); break; }
    }
    return [200, ctype, content, {}];
}

// ============================ 协议导出 ============================

export default {
    init(ext) {
        doInit(ext === undefined || ext === null ? '' : String(ext));
        log('FishDrive init drives=' + DRIVES.length);
        return '';
    },

    home(filter) {
        return homeContent(filter);
    },

    homeVod() {
        return '';  // Java 未覆写 homeVideoContent
    },

    category(tid, pg, filter, extend) {
        return categoryContent(String(tid === undefined || tid === null ? '' : tid),
            String(pg === undefined || pg === null ? '1' : pg), extend || {});
    },

    detail(id) {
        return detailContent(String(id === undefined || id === null ? '' : id));
    },

    search(key, quick, pg) {
        // Java searchContent(str, quick) → searchContent(str, quick, "1")；quick 未参与逻辑
        return searchContent(String(key === undefined || key === null ? '' : key),
            String(pg === undefined || pg === null ? '1' : pg));
    },

    play(flag, id, vipFlags) {
        return playerContent(String(flag === undefined || flag === null ? '' : flag),
            String(id === undefined || id === null ? '' : id), vipFlags);
    },

    action(action) {
        return doAction(action);
    },

    /** 本地代理：proxy://do=fishdrive&url=… → WebDAV 回源（Proxy.java case 10 分支）。 */
    proxy(params) {
        try {
            return proxyFishDrive(params || {});
        } catch (e) {
            log('proxy FAIL: ' + (e && e.message ? e.message : e));
            return [500, 'text/plain', String(e && e.message ? e.message : e), {}];
        }
    },
};
