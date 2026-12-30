/**
 * 青果短剧 QuickJS 接口源（全新实现，2026-12-17）
 *
 * 蓝图：hongguoTV-tsukiyo（上游形态注释）+ 已验证 Java 版 Qingguoduanju.java（算法/参数/矩阵 1:1）。
 * 签名栈：./qg_sign.js（纯 JS 从零实现，golden.json 逐字节校验通过）。
 * 运行时：gjc_engine QuickJsSpiderEngine —— 宿主注入 req/local/getProxy/console；
 *   req 恒返回 Promise，opts={method,headers,bodyB64,postType,timeout,buffer}；
 *   buffer=2 时 res.content=base64；local.get/set/delete(key,sub)；proxy 返回
 *   [status,contentType,base64Body,headers,isBinary]。
 *
 * 模块划分：本文件=业务链路（设备注册/SSR/App搜索/详情/形态轮换取流/CENC/弹幕/proxy）；
 *   qg_sign.js=纯算法（字节/哈希/AES/RC4/签名栈/spade/ttEncrypt/dm*）。
 * 无 lib 依赖（gzip 用存储块 gzipStore，无 pako/crypto-js）。
 */

import * as S from './qg_sign.js';

const {
    hexToBytes, bytesToHex, bytesToB64, b64ToBytes, utf8ToBytes, bytesToUtf8,
    concatBytes, randomBytes, uuid4, md5Bytes, md5Hex, md5HexUpper, sm3,
    aesCbc, aesCtrDecrypt, gzipStore, pyEncodeQuery, enc, rnd, nowMs,
    branchOf, branchOfBody, branchOfV5, xGorgon, helios, heliosV5,
    buildMedusa, medusaV5, playerArgus, playerLadon,
    decryptUrl, deriveKey, ttEncrypt,
    dmGorgonSeed, dmGorgon, dmLadon, dmArgus,
} = S;

// javascript-obfuscator:disable
// 免混淆热路径字节工具：obf 的 CFF/stringArray/numbersToExpressions 在 QuickJS（无 JIT）
// 下使百万字节循环慢 40~60 倍（实测混淆版 b64ToBytes 1MB 耗时 17.8s、bytesToB64 ~9s），
// 此处纯字节/base64 保持原生循环直译；业务与签名函数仍在下方正常混淆。
const LOCAL_B64_TABLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOCAL_B64_REV = (function () {
    const rev = new Int16Array(256);
    for (let i = 0; i < 256; i++) rev[i] = -1;
    for (let i = 0; i < 64; i++) rev[LOCAL_B64_TABLE.charCodeAt(i)] = i;
    rev[61] = -2;
    return rev;
})();

function localB64ToBytes(str) {
    const s = String(str).replace(/[\t\n\f\r ]/g, '');
    const n = s.length;
    if (n < 2) return new Uint8Array(0);
    let outLen = (n >> 2) * 3;
    if (s.charCodeAt(n - 1) === 61) outLen--;
    if (s.charCodeAt(n - 2) === 61) outLen--;
    const out = new Uint8Array(outLen > 0 ? outLen : 0);
    const rev = LOCAL_B64_REV;
    let o = 0;
    for (let i = 0; i + 3 < n; i += 4) {
        const a = rev[s.charCodeAt(i)] & 63;
        const b = rev[s.charCodeAt(i + 1)] & 63;
        const c = rev[s.charCodeAt(i + 2)];
        const d = rev[s.charCodeAt(i + 3)];
        out[o++] = ((a << 2) | (b >> 4)) & 255;
        if (c >= 0) {
            const cv = c & 63;
            out[o++] = ((b << 4) | (cv >> 2)) & 255;
            if (d >= 0) out[o++] = ((cv << 6) | (d & 63)) & 255;
        }
    }
    return out.length === o ? out : out.subarray(0, o);
}

function localBytesToB64(bytes) {
    const len = bytes.length;
    if (len === 0) return '';
    const table = LOCAL_B64_TABLE;
    const chunks = [];
    let part = '';
    let k = 0;
    for (let i = 0; i + 2 < len; i += 3) {
        const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        part += table.charAt((v >>> 18) & 63) + table.charAt((v >>> 12) & 63)
            + table.charAt((v >>> 6) & 63) + table.charAt(v & 63);
        if (++k === 2048) { chunks.push(part); part = ''; k = 0; }
    }
    const rem = len - (len % 3);
    if (rem < len) {
        if (len - rem === 2) {
            const v = (bytes[rem] << 16) | (bytes[rem + 1] << 8);
            part += table.charAt((v >>> 18) & 63) + table.charAt((v >>> 12) & 63)
                + table.charAt((v >>> 6) & 63) + '=';
        } else {
            const v = bytes[rem] << 16;
            part += table.charAt((v >>> 18) & 63) + table.charAt((v >>> 12) & 63) + '==';
        }
    }
    if (part.length > 0) chunks.push(part);
    return chunks.join('');
}
// javascript-obfuscator:enable

// ============================ 常量（Java 蓝图 1:1） ============================

const SITE = 'https://hongguoduanju.com';
const H5_ALBUM_URL = 'https://novelquickapp.com/hongguo/ug/pages/video-album-share';
const H5_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const APP_UA = 'com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
const PLAYER_UA = 'com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)';
const V5_UA = 'com.phoenix.read/74532 (Linux; U; Android 12; zh_CN_#Hans; PGT-AN10; Build/V417IR;tt-ok/3.12.13.20)';
const VIDEO_UA = 'com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';

/** 旧 Argus 签名 POST multi_video_model/v1（遗留兜底，2026-11-23 起全空体，仅矩阵末位保留）。 */
const V1_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/v1/';
/** 旧 Argus 签名 video_tab（2026-11-02~11-22 主通道，降级兜底）。 */
const VIDEO_TAB_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/';
/** v5 preload 形态：域名必须 reading.snssdk.com（换 fqnovel 网关空体）。 */
const V5_PRELOAD_URL = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
/** v5 签名 video_tab（getVideoTab 口径）。 */
const V5_VIDEO_TAB_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1';
/** v5 单集形态 current（官方 7.4.5.32 当前客户端首选）。 */
const V5_CURRENT_URL = 'https://reading.snssdk.com/novel/player/video_model/v1/';
/** App 目录接口（2026-11-27 起唯一完整分集来源）。 */
const V5_DIRECTORY_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/';
/** App 搜索接口。 */
const APP_SEARCH_API = 'https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v';
/** 设备注册接口（匿名、刻意不带任何签名头）。 */
const REG_URL = 'https://log5-applog-lf.fqnovel.com/service/2/device_register/'
    + '?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1';
/** 弹幕评论接口。 */
const DM_COMMENT_HOST = 'https://api5-normal-sinfonlineb.fqnovel.com';

const SITE_KEY = 'qingguoduanju';
const PAGE_SIZE = 20;
const SEG_SIZE = 1048576;      // 1MB 分段
const HEADER_HINT = 8388608;   // moov 头部兜底抓取 8MB
const STREAM_TTL = 30 * 60 * 1000; // 播放数据 expire_time 约 28~54 分钟，超 30 分钟失效重取

// 弹幕窗口参数（Java DM_* 同值）
const DM_WINDOW_MS = 30000;
const DM_COUNT = 90;
const DM_MAX_WINDOWS = 40;
const DM_THROTTLE_MS = 300;

/** local 持久化 key（device_id/install_id/cookie）。 */
const LKEY_DEVICE = 'qg_duanju_device_v1';

// ============================ 宿主工具 ============================

function log(msg) {
    try { console.log('[青果短剧] ' + msg); } catch (e) { /* ignore */ }
}

function safeParse(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
}

/** 同步短眠（重试窗口防风控；QuickJS 无 sleep，忙等换算）。 */
function sleepBusy(ms) {
    const end = nowMs() + ms;
    while (nowMs() < end) { /* busy */ }
}

function localGet(key) {
    try { return local.get(key, ''); } catch (e) { return ''; }
}
function localSet(key, value) {
    try { local.set(key, '', value); } catch (e) { /* ignore */ }
}
function localDelete(key) {
    try { local.delete(key, ''); } catch (e) { /* ignore */ }
}

/** 保序键值对 → 查询串（encodeQuery：RFC3986 保留字风格，space→%20）。 */
function encQuery(pairs) {
    const keys = Object.keys(pairs);
    const parts = [];
    for (let i = 0; i < keys.length; i++) {
        parts.push(enc(keys[i]) + '=' + enc(String(pairs[keys[i]])));
    }
    return parts.join('&');
}

/**
 * HTTP 文本请求（Java text() 同构）：默认 UA=VIDEO_UA + Accept-Language。
 * body 为 Uint8Array 时走 bodyB64 通道；壳 Connect 仅在 headers 含 Content-Type
 * 时才发送 body/bodyB64，缺失时兜底补 Content-Type（否则静默发空 body）。
 */
async function text(url, method, body, headers, timeout) {
    const t0 = nowMs();
    const opts = {
        method: String((method || 'get')).toLowerCase(),
        headers: {},
        timeout: timeout || 30000,
    };
    const h = headers || {};
    for (const k in h) opts.headers[k] = h[k];
    if (!opts.headers['User-Agent']) opts.headers['User-Agent'] = VIDEO_UA;
    if (!opts.headers['Accept-Language']) opts.headers['Accept-Language'] = 'zh-CN,zh;q=0.9';
    if (body && body.length) {
        opts.bodyB64 = localBytesToB64(body);
        if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const res = await req(url, opts);
    const content = res && res.content;
    log('http ' + opts.method + ' ' + url.substring(0, Math.min(150, url.length))
        + ' len=' + (content ? content.length : 0) + ' cost=' + (nowMs() - t0) + 'ms');
    return content == null ? '' : String(content);
}

// ============================ 设备注册（蓝本 DeviceRegister.kt：匿名、免签名、body 原始二进制） ============================

let deviceProfile = null;   // {device_id, install_id, cookie}
let playerCdid = uuid4();   // 播放 cdid：进程内随机 UUID，与注册设备解耦

function profileLoad() {
    if (deviceProfile) return deviceProfile;
    const raw = localGet(LKEY_DEVICE);
    if (raw) {
        const j = safeParse(raw);
        if (j && j.device_id && j.install_id) deviceProfile = j;
    }
    return deviceProfile;
}

function profileSave() {
    if (deviceProfile) localSet(LKEY_DEVICE, JSON.stringify(deviceProfile));
}

/** 注册请求体：ttEncrypt(gzip(JSON))，字段顺序/类型严格照抄实证成功样例（7.3.9.32 口径）。 */
function registerPayload(nowMs_) {
    const uuid = uuid4();
    const openudid = uuid4().replace(/-/g, '').substring(0, 16);
    // 手拼 JSON：字段乱序会被服务端拒（device_id=0），顺序必须与抓包/实证一致
    const header = '{"display_name":"红果免费短剧",'
        + '"update_version_code":73932,'
        + '"manifest_version_code":73932,'
        + '"app_version_minor":"7.3.9.32",'
        + '"aid":8662,'
        + '"channel":"69310258a",'
        + '"package":"com.phoenix.read",'
        + '"app_version":"7.3.9.32",'
        + '"version_code":73932,'
        + '"sdk_version":"3.7.0-rc.34-fanqie-xiaoshuo",'
        + '"sdk_target_version":29,'
        + '"git_hash":"3a88f4e",'
        + '"os":"Android",'
        + '"os_version":"12",'
        + '"os_api":32,'
        + '"device_model":"25053RT47C",'
        + '"device_brand":"Redmi",'
        + '"device_manufacturer":"Redmi",'
        + '"cpu_abi":"arm64-v8a",'
        + '"release_build":"b5e187f",'
        + '"density_dpi":520,'
        + '"display_density":"mdpi",'
        + '"resolution":"1280x2772",'
        + '"language":"zh",'
        + '"timezone":8,'
        + '"access":"wifi",'
        + '"not_request_sender":0,'
        + '"carrier":"CHINA MOBILE",'
        + '"mcc_mnc":"46000",'
        + '"rom":"eng.root.20231116.160340",'
        + '"rom_version":"W528JS release-keys",'
        + '"cdid":"' + uuid + '",'
        + '"sig_hash":"56a962410c494bbaf0b58dba20cae56f",'
        + '"openudid":"' + openudid + '",'
        + '"clientudid":"' + uuid4() + '",'
        + '"ipv6_list":[],'
        + '"region":"CN",'
        + '"tz_name":"Asia/Shanghai",'
        + '"tz_offset":28800,'
        + '"sim_region":"cn",'
        + '"sim_serial_number":[],'
        + '"oaid_may_support":false,'
        + '"req_id":"' + uuid4() + '",'
        + '"device_platform":"android",'
        + '"custom":{"account_region_src":"fallback","host_bit":64,'
        + '"account_region":"cn","dragon_device_type":"phone"},'
        + '"pre_installed_channel":"",'
        + '"apk_first_install_time":' + nowMs_ + ','
        + '"is_system_app":0,'
        + '"sdk_flavor":"china",'
        + '"guest_mode":0'
        + '}';
    const json = '{"magic_tag":"ss_app_log","header":' + header + ',"_gen_time":' + nowMs_ + '}';
    return ttEncrypt(gzipStore(utf8ToBytes(json)));
}

/** 捕获注册下发 Cookie（install_id/ttreq/store-region/store-region-src），播放请求回传。 */
function captureCookies(headers) {
    const out = [];
    if (!headers) return '';
    const lines = [];
    const add = (v) => {
        if (!v) return;
        if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) lines.push(String(v[i])); }
        else { const s = String(v); if (s.indexOf('\n') >= 0) { const seg = s.split('\n'); for (let i = 0; i < seg.length; i++) lines.push(seg[i]); } else lines.push(s); }
    };
    const lc = {};
    for (const k in headers) lc[String(k).toLowerCase()] = headers[k];
    add(lc['set-cookie']);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const sc = line.indexOf(';');
        const name = line.substring(0, eq).trim();
        const value = line.substring(eq + 1, sc > eq ? sc : line.length).trim();
        if (name === 'install_id' || name === 'ttreq' || name === 'store-region' || name === 'store-region-src') {
            out.push(name + '=' + value);
        }
    }
    return out.join('; ');
}

/** 匿名注册设备，返回 {device_id, install_id, cookie}；全 0/缺失表示被拒。
 *  走 req 直连（text() 会丢响应头，注册需要头里捕获 Set-Cookie）。 */
async function registerDeviceFull() {
    const now = nowMs();
    const body = registerPayload(now);
    const headers = {
        'User-Agent': APP_UA,
        'Content-Type': 'application/octet-stream;tt-data=a',
        'log-encode-type': 'gzip',
        'x-ss-dp': '8662',
        'x-ss-req-ticket': String(now),
        'x-vc-bdturing-sdk-version': '4.0.3.cn',
        'lc': '101',
        'sdk-version': '2',
        'passport-sdk-version': '5051452',
        'x-neptune': '-8|50:51:59:30:40:47:49:39',
        'x-ss-stub': md5HexUpper(body),
        'Accept-Encoding': 'identity',
    };
    const res = await req(REG_URL, { method: 'post', headers: headers, bodyB64: localBytesToB64(body), timeout: 20000 });
    const resp = res && res.content ? String(res.content) : '';
    log('device_register len=' + resp.length);
    const json = safeParse(resp);
    if (!json) throw new Error('注册响应非 JSON');
    const deviceId = String(json.device_id_str == null ? (json.device_id == null ? '' : json.device_id) : json.device_id_str);
    const installId = String(json.install_id_str == null ? (json.install_id == null ? '' : json.install_id) : json.install_id_str);
    if (!deviceId || !installId || deviceId === '0' || installId === '0') {
        throw new Error('注册被拒 device_id=' + deviceId);
    }
    const profile = { device_id: deviceId, install_id: installId, cookie: captureCookies(res && res.headers) };
    deviceProfile = profile;
    profileSave();
    log('registerDevice done device_id=' + deviceId);
    return profile;
}

/** 强制重注册（设备软拒自愈，tsukiyo PR#30 节奏）+ 轮换播放 cdid。 */
async function rotateDevice() {
    deviceProfile = null;
    try {
        await registerDeviceFull();
    } catch (e) {
        log('rotateDevice 重注册失败: ' + (e && e.message || e));
        return;
    }
    playerCdid = uuid4();
    log('rotateDevice 已重注册播放设备 ' + deviceProfile.device_id);
}

/** App 设备身份：进程缓存 + local 持久化，force 时强制重新注册。 */
async function appDevice(force) {
    const cached = profileLoad();
    if (!force && cached) return cached;
    if (force) {
        await rotateDevice();
        return deviceProfile || profileLoad();
    }
    // 无缓存：注册一次
    deviceProfile = null;
    try {
        await registerDeviceFull();
    } catch (e) {
        log('appDevice 注册失败: ' + (e && e.message || e));
    }
    const p = deviceProfile || profileLoad();
    if (!p) throw new Error('无可用设备身份');
    return p;
}

// ============================ 查询参数集（蓝图 1:1，键序即发送序） ============================

/** App 搜索公共参数集（appDeviceParams，72232 口径）。 */
function appDeviceParams(dev) {
    return {
        'iid': dev.install_id,
        'device_id': dev.device_id,
        'ac': 'wifi',
        'channel': 'update_64',
        'aid': '8662',
        'app_name': 'novelread',
        'version_code': '72232',
        'version_name': '7.2.2.32',
        'device_platform': 'android',
        'os': 'android',
        'ssmix': 'a',
        'device_type': '25053RT47C',
        'device_brand': 'Redmi',
        'language': 'zh',
        'os_api': '36',
        'os_version': '16',
        'manifest_version_code': '72232',
        'resolution': '1280*2772',
        'dpi': '520',
        'update_version_code': '72232',
        'host_abi': 'arm64-v8a',
        'dragon_device_type': 'phone',
        'pv_player': '72232',
        'compliance_status': '0',
        'need_personal_recommend': '1',
        'player_so_load': '1',
        'is_android_pad_screen': '0',
    };
}

/** 播放查询参数集（playbackRequest 口径：注册身份 + 版本覆盖 7.3.9.32(73932)）。 */
function playbackValues(dev, cdid) {
    return {
        'iid': dev.install_id,
        'device_id': dev.device_id,
        'ac': 'wifi',
        'channel': 'update_64',
        'aid': '8662',
        'app_name': 'novelread',
        'version_code': '73932',
        'version_name': '7.3.9.32',
        'device_platform': 'android',
        'os': 'android',
        'ssmix': 'a',
        'device_type': '25053RT47C',
        'device_brand': 'Redmi',
        'language': 'zh',
        'os_api': '36',
        'os_version': '16',
        'manifest_version_code': '73932',
        'resolution': '1280*2772',
        'dpi': '520',
        'update_version_code': '73932',
        'host_abi': 'arm64-v8a',
        'dragon_device_type': 'phone',
        'pv_player': '73932',
        'compliance_status': '0',
        'need_personal_recommend': '1',
        'player_so_load': '1',
        'is_android_pad_screen': '0',
        'cdid': cdid,
    };
}

/** v5 GET video_tab 参数集（getVideoTab 1:1：74532、PGT-AN10、os12、channel=vivo_8662_64）。 */
function playbackValuesV5Get(dev, cdid, vid) {
    return {
        'aid': '8662',
        'app_name': 'novelread',
        'version_code': '74532',
        'version_name': '7.4.5.32',
        'channel': 'vivo_8662_64',
        'device_platform': 'android',
        'device_type': 'PGT-AN10',
        'os_version': '12',
        'update_version_code': '74532',
        'iid': dev.install_id,
        'cdid': cdid,
        'device_id': dev.device_id,
        'video_id': vid,
        'video_id_type': '0',
        'device_level': '1',
        'need_all_video_definition': '1',
        'need_mp4_align': '0',
        'use_os_player': '0',
        'video_platform': '1024',
        'source': '0',
        'from_video_id': '',
    };
}

/** v5 preload/current 参数集（preloadModel 1:1：官方 7.4.5.32 当前公共参数）。 */
function playbackValuesV5Preload(dev, cdid) {
    return {
        'aid': '8662',
        'app_name': 'novelread',
        'version_code': '74532',
        'version_name': '7.4.5.32',
        'update_version_code': '74532',
        'manifest_version_code': '74532',
        'os': 'android',
        'ssmix': 'a',
        'channel': 'update_64',
        'device_platform': 'android',
        'device_type': '25053RT47C',
        'device_brand': 'Redmi',
        'os_version': '16',
        'os_api': '36',
        'ac': 'wifi',
        'language': 'zh',
        'host_abi': 'arm64-v8a',
        'iid': dev.install_id,
        'cdid': cdid,
        'device_id': dev.device_id,
    };
}

/** 蓝图 MobilePlayback.currentAppQuery：version_code=74732 / version_name=7.4.7.32。 */
function playbackValuesV5Current(dev, cdid) {
    const vals = playbackValuesV5Preload(dev, cdid);
    vals.version_code = '74732';
    vals.version_name = '7.4.7.32';
    vals.update_version_code = '74732';
    vals.manifest_version_code = '74732';
    return vals;
}

/** v5 票据抖动（branchOfV5 命中即用）：offset 限制在同秒内（ticket/1000 恒等于 ts，
 *  否则 medusaV5 按头里的 khronos 重算分支会漂移：实测 12≠15 触发 hashF13v5 抛错）。
 *  返回 {query, ticket, ts}。 */
function v5Jitter(values, body, ts) {
    const now = nowMs();
    for (let offset = 0; offset <= 1023; offset++) {
        const ticket = now + offset;
        const vals = {};
        for (const k in values) vals[k] = values[k];
        vals['_rticket'] = String(ticket);
        const q = encQuery(vals);
        if (branchOfV5(q, body, ts) === 0) return { query: q, ticket: ticket, ts: ts };
    }
    throw new Error('v5 签名分支抖动失败（1024 次未命中）');
}

/** 旧 Argus/搜索票据抖动（branch0 命中即用，同秒约束同 v5）。 */
function branchJitter(values, body, ts) {
    const now = nowMs();
    const maxOffset = (ts + 1) * 1000 - now - 1;
    for (let offset = 0; offset <= maxOffset; offset++) {
        const ticket = now + offset;
        const vals = {};
        for (const k in values) vals[k] = values[k];
        vals['_rticket'] = String(ticket);
        const q = encQuery(vals);
        const ok = body && body.length ? branchOfBody(q, body, ts) === 0 : branchOf(q, ts) === 0;
        if (ok) return { query: q, ticket: ticket, ts: ts };
    }
    throw new Error('签名分支抖动失败（同秒内 ' + (maxOffset + 1) + ' 次）');
}

/**
 * v5 播放签名头（mobileV5 retainAll 口径 1:1）：仅 x-khronos/x-helios/x-medusa 三件套；
 * ts 必须与抖动分支校验同一秒（跨秒会判无效签名）；UA 由调用方设置。
 */
function playbackHeadersV5(url, body, ts, values) {
    const headers = {
        'x-khronos': String(ts),
        'x-helios': heliosV5(ts),
        'x-medusa': medusaV5(url, body, ts, values),
    };
    if (body && body.length) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['x-ss-stub'] = md5HexUpper(body);
    }
    return headers;
}

/**
 * 旧 Argus 真签名播放头（PlayerSigner.headers 口径：真 x-argus/x-ladon，body=null 为 GET）。
 * 上游 2026-11-11 起校验真签名：伪造头同现会被 200+0 字节静默丢弃；
 * x-khronos 必须与 URL 的 _rticket 同源（ts=ticket/1000）。
 */
function playbackHeadersArgus(query, body, ticket, ts, deviceId) {
    const stub = body && body.length ? md5HexUpper(body) : '';
    const headers = {
        'User-Agent': PLAYER_UA,
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket),
        'sdk-version': '2',
        'x-xs-from-web': '0',
        'x-khronos': String(ts),
        'x-ladon': playerLadon(ts),
        'x-argus': playerArgus(query, stub, ts, '8662', deviceId),
    };
    if (stub) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['x-ss-stub'] = stub;
    }
    return headers;
}

// ============================ 播放形态（「路径×签名」矩阵） ============================

/** v5 单集形态 current：POST /novel/player/video_model/v1/，body={video_id,biz_param} gzip。 */
async function videoModelCurrentV5(vid) {
    const dev = await appDevice(false);
    const values = playbackValuesV5Current(dev, playerCdid);
    const payload = JSON.stringify({
        video_id: vid,
        video_id_type: 0,
        device_level: 4,
        need_all_video_definition: true,
        need_mp4_align: false,
        use_os_player: false,
        video_platform: 1024,
        source: 4,
        from_video_id: '',
    });
    const body = gzipStore(utf8ToBytes(payload));
    const ts = Math.floor(nowMs() / 1000);
    const jit = v5Jitter(values, body, ts);
    const url = V5_CURRENT_URL + '?' + jit.query;
    const headers = playbackHeadersV5(url, body, jit.ts, values);
    headers['User-Agent'] = 'okhttp/4.12.0';
    headers['Accept'] = 'application/json';
    headers['Content-Encoding'] = 'gzip';
    const respText = (await text(url, 'POST', body, headers)).trim();
    log('current-v5 respLen=' + respText.length);
    if (!respText) return null;
    const root = safeParse(respText);
    if (!root) return null;
    const code = root.code == null ? (root.Code == null ? -1 : root.Code) : root.code;
    if (String(code) !== '0') { log('current-v5 code=' + code); return null; }
    const data = root.data;
    if (!data) return null;
    const explicitId = String(data.video_id == null ? '' : data.video_id);
    if (explicitId && explicitId !== vid) {
        log('current-v5 剧集标识不符 vid=' + vid + ' resp=' + explicitId);
        return null;
    }
    let raw = data.video_model;
    if (raw == null) {
        const rows = data.video_model_data || data;
        const row = rows ? rows[vid] : null;
        if (row) raw = row.video_model;
    }
    if (raw == null) return null;
    const model = typeof raw === 'string' ? safeParse(raw) : raw;
    if (!model || ((!model.video_list || !model.video_list.length) && !model.fallback_api)) return null;
    return { video_model: model };
}

/** v5 preload 播放模型：POST .../multi_video_model/preload/v1，dr_scene=preload + device_level=2。 */
async function preloadModelV5(vid) {
    const dev = await appDevice(false);
    const values = playbackValuesV5Preload(dev, playerCdid);
    const payload = '{"biz_param":{"detail_page_version":0,"device_level":2,'
        + '"disable_digg_stat":false,"disable_video_relate_book":false,'
        + '"need_all_video_definition":true,"need_mp4_align":false,'
        + '"use_os_player":false,"use_server_dns":false,"video_platform":1024},'
        + '"mixed_video_id_map":{"1004":["' + vid + '"]},"dr_scene":"preload"}';
    const body = gzipStore(utf8ToBytes(payload));
    const ts = Math.floor(nowMs() / 1000);
    const jit = v5Jitter(values, body, ts);
    const url = V5_PRELOAD_URL + '?' + jit.query;
    const headers = playbackHeadersV5(url, body, jit.ts, values);
    headers['User-Agent'] = 'okhttp/4.12.0';
    headers['Accept'] = 'application/json';
    headers['Content-Encoding'] = 'gzip';
    const respText = (await text(url, 'POST', body, headers)).trim();
    log('preload-v5 respLen=' + respText.length);
    return parseVideoModelEntry(respText, vid);
}

/** v5 GET video_tab 播放模型（getVideoTab 口径）。 */
async function videoTabModelV5(vid) {
    const dev = await appDevice(false);
    const values = playbackValuesV5Get(dev, playerCdid, vid);
    const ts = Math.floor(nowMs() / 1000);
    const jit = v5Jitter(values, null, ts);
    const url = V5_VIDEO_TAB_URL + '?' + jit.query;
    const headers = playbackHeadersV5(url, null, jit.ts, values);
    headers['User-Agent'] = V5_UA;
    headers['Accept'] = 'application/json';
    const respText = (await text(url, 'GET', null, headers)).trim();
    log('get-v5 respLen=' + respText.length);
    return parseVideoModelEntry(respText, vid);
}

/** 播放模型响应公共解析（code==0 → data.video_model_data[id].video_model；按 id 严格匹配）。 */
function parseVideoModelEntry(respText, vid) {
    if (!respText) return null;
    try {
        const root = safeParse(respText);
        if (!root) return null;
        const code = root.code == null ? (root.Code == null ? '-1' : root.Code) : root.code;
        if (String(code) !== '0') return null;
        const data = root.data;
        if (!data) return null;
        const rows = data.video_model_data || data;
        const row = rows[vid];
        if (!row) return null;
        const raw = row.video_model;
        const model = typeof raw === 'string' ? safeParse(raw) : raw;
        if (!model || !model.video_list || !model.video_list.length) return null;
        return { video_model: model };
    } catch (e) {
        return null;
    }
}

/** 旧 Argus 签名 GET video_tab（降级兜底；rows[vid] 缺失时取第一个 row）。 */
async function videoTabModelArgus(vid) {
    const dev = await appDevice(false);
    const values = playbackValues(dev, playerCdid);
    values['video_id'] = vid;
    values['video_id_type'] = '0';
    values['device_level'] = '1';
    values['need_all_video_definition'] = '1';
    values['need_mp4_align'] = '0';
    values['use_os_player'] = '0';
    values['video_platform'] = '1024';
    values['source'] = '0';
    values['from_video_id'] = '';
    const ts = Math.floor(nowMs() / 1000);
    const jit = branchJitter(values, null, ts);
    const url = VIDEO_TAB_URL + '?' + jit.query;
    const headers = playbackHeadersArgus(jit.query, null, jit.ticket, jit.ts, dev.device_id);
    if (dev.cookie) headers['Cookie'] = dev.cookie;
    const respText = (await text(url, 'GET', null, headers)).trim();
    log('video_tab respLen=' + respText.length);
    if (!respText) return null;
    const root = safeParse(respText);
    if (!root) return null;
    const code = root.code == null ? (root.Code == null ? '-1' : root.Code) : root.code;
    if (String(code) !== '0') return null;
    const data = root.data;
    if (!data) return null;
    const rows = data.video_model_data || data;
    let row = rows[vid];
    if (!row) {
        for (const k in rows) {
            if (rows[k] && typeof rows[k] === 'object') { row = rows[k]; break; }
        }
    }
    if (!row) return null;
    const raw = row.video_model;
    const model = typeof raw === 'string' ? safeParse(raw) : raw;
    if (!model || !model.video_list || !model.video_list.length) return null;
    return { video_model: model };
}

/** 旧 Argus 签名 POST multi_video_model/v1（遗留兜底形态，单次尝试）。 */
async function postModelV1Argus(vid) {
    const payload = {
        biz_param: {
            detail_page_version: 0,
            device_level: 3,
            disable_digg_stat: false,
            need_all_video_definition: true,
            need_mp4_align: false,
            use_os_player: false,
            use_server_dns: false,
            video_platform: 1024,
        },
        mixed_video_id_map: { '1004': [vid] },
    };
    const body = utf8ToBytes(JSON.stringify(payload));
    const dev = await appDevice(false);
    const values = playbackValues(dev, playerCdid);
    const ts = Math.floor(nowMs() / 1000);
    const jit = branchJitter(values, body, ts);
    const url = V1_URL + '?' + jit.query;
    const headers = playbackHeadersArgus(jit.query, body, jit.ticket, jit.ts, dev.device_id);
    if (dev.cookie) headers['Cookie'] = dev.cookie;
    const respText = (await text(url, 'POST', body, headers)).trim();
    log('v1-argus respLen=' + respText.length);
    if (!respText) return null;
    const resp = safeParse(respText);
    if (!resp) return null;
    const code = resp.Code == null ? (resp.code == null ? '' : resp.code) : resp.Code;
    if (String(code) !== '0') return null;
    const data = resp.data;
    if (!data) return null;
    const ent = data[vid];
    if (!ent) return null;
    const vm = ent.video_model;
    const model = typeof vm === 'string' ? safeParse(vm) : vm;
    if (!model || !model.video_list || !model.video_list.length) return null;
    return { video_model: model };
}

// ---- 形态记忆（蓝图 PlaybackShapeMemory：记忆优先 + 连续失败 2 次清空） ----

const SHAPE_DEFAULT = ['current-v5', 'preload-v5', 'get-v5', 'get-argus', 'v1-argus'];
let memShape = null;
const shapeFails = {};

function shapeOrder() {
    const order = [];
    if (memShape) order.push(memShape);
    for (let i = 0; i < SHAPE_DEFAULT.length; i++) {
        if (SHAPE_DEFAULT[i] !== memShape) order.push(SHAPE_DEFAULT[i]);
    }
    return order;
}
function shapeMarkSuccess(shape) {
    memShape = shape;
    shapeFails[shape] = 0;
}
function shapeMarkFailure(shape) {
    const n = (shapeFails[shape] || 0) + 1;
    shapeFails[shape] = n;
    if (shape === memShape && n >= 2) {
        memShape = null;
        shapeFails[shape] = 0;
    }
}

// ============================ 取流（形态轮换 + fallback + 选清晰度 + spade） ============================

const streamCache = {};    // vid → {si, at}
const streamLocks = {};    // vid → in-flight Promise（按 vid 去重）

function cleanUrl(v) {
    return String(v).replace(/\\\//g, '/').replace(/\\u002f/gi, '/')
        .replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
}

function qualityText(q) {
    let v = String(q.quality_desc == null ? '' : q.quality_desc);
    if (!v || v === '0') v = String(q.height == null ? 0 : q.height);
    if (!v || v === '0') v = String(q.vheight == null ? 0 : q.vheight);
    if (!v || v === '0') v = String(q.quality == null ? 0 : q.quality);
    if (!v || v === '0') v = String(q.key == null ? '' : q.key);
    return v;
}

function qualityNumber(v) {
    if (!v) return 0;
    const m = /2160|1440|1080|720|576|540|480|360/.exec(String(v));
    if (m) return parseInt(m[0], 10);
    const h = /(1920|1280|1024|854|640)/.exec(String(v));
    if (h) {
        const k = h[1];
        if (k === '1920') return 1080;
        if (k === '1280') return 720;
        if (k === '1024') return 576;
        if (k === '854') return 480;
        return 360;
    }
    return 0;
}

/** fallback_api 在 video_model 内部；真实分片数据在 fallback 返回的 video_info.data.video_list。 */
async function pickStream(entry) {
    let videoModel = entry.video_model;
    if (typeof videoModel === 'string') videoModel = safeParse(videoModel);
    if (!videoModel) throw new Error('video_model missing');
    let fallbackUrl = '';
    const fb = videoModel.fallback_api;
    if (fb && typeof fb === 'object' && !Array.isArray(fb)) fallbackUrl = String(fb.fallback_api || '');
    else if (Array.isArray(fb)) fallbackUrl = String(fb.length ? fb[0] : '');
    else if (typeof fb === 'string') {
        const raw = fb.trim();
        if (raw.indexOf('{') === 0) {
            const j = safeParse(raw);
            if (j) fallbackUrl = String(j.fallback_api || '');
        }
        if (!fallbackUrl) fallbackUrl = raw;
    }
    if (!fallbackUrl || fallbackUrl.indexOf('https://') !== 0) {
        throw new Error('fallback_api 缺失或非 https');
    }
    const fbResp = safeParse(await text(fallbackUrl));
    if (!fbResp) throw new Error('fallback 响应非 JSON');
    const info = fbResp.video_info && fbResp.video_info.data;
    if (!info) throw new Error('fallback video_info.data missing');
    const videoList = info.video_list;
    if (!videoList) throw new Error('fallback video_list missing');
    log('fallback done qualities=' + Object.keys(videoList).length
        + ' key_seed=' + (info.key_seed ? '有' : '无'));

    // 选清晰度：排除 bytevc2/bvc2，按数值降序取第一个 <=1080，否则取最低档
    let candidates = [];
    for (const k in videoList) {
        const q = videoList[k];
        if (!q || typeof q !== 'object') continue;
        const codec = String(q.codec_type == null ? '' : q.codec_type);
        if (codec.indexOf('bytevc2') >= 0 || codec.indexOf('bvc2') >= 0) continue;
        if (!q.main_url) continue;
        candidates.push(q);
    }
    if (!candidates.length) {
        for (const k in videoList) {
            const q = videoList[k];
            if (q && typeof q === 'object' && q.main_url) candidates.push(q);
        }
    }
    if (!candidates.length) throw new Error('无可播放清晰度');
    candidates.sort(function (a, b) { return qualityNumber(qualityText(b)) - qualityNumber(qualityText(a)); });
    let picked = candidates[candidates.length - 1];
    for (let i = 0; i < candidates.length; i++) {
        const qn = qualityNumber(qualityText(candidates[i]));
        if (qn > 0 && qn <= 1080) { picked = candidates[i]; break; }
    }
    const qn = qualityNumber(qualityText(picked));
    const quality = qn > 1080 ? qn + 'P（兼容资源）' : (qn > 0 ? qn + 'P' : '自动');

    const encUrl = cleanUrl(picked.main_url);
    const seed = String(info.key_seed == null ? '' : info.key_seed);
    let url;
    if (seed) {
        url = decryptUrl(encUrl, localB64ToBytes(seed));
    } else {
        url = encUrl;
    }
    if (url.indexOf('http') !== 0) throw new Error('解密后地址异常: ' + url.substring(0, Math.min(60, url.length)));
    const spade = String(picked.spade_a == null ? '' : picked.spade_a);
    const streamKey = spade ? deriveKey(spade) : null;
    log('stream ok quality=' + quality + ' encrypted=' + (streamKey ? 'spade' : 'none'));
    return { url: url, key: streamKey, quality: quality };
}

function streamCacheGet(vid) {
    const hit = streamCache[vid];
    if (hit && nowMs() - hit.at < STREAM_TTL) return hit.si;
    return null;
}

/**
 * 取流：记忆优先 + 固定兜底序（current-v5 → preload-v5 → get-v5 → get-argus → v1-argus）；
 * 每形态 2 次、间隔 700ms；任一形态两连败后空响应判设备软拒 → 重注册自愈一次；
 * 旧 Argus 形态失败后同样重注册（PR#30）。成功形态入记忆。
 */
async function stream(vid) {
    // 服务端只认纯数字 vid（壳可能透传 proxy://do=play&...&vid=xxx 形式）
    if (vid && vid.indexOf('vid=') >= 0) {
        vid = vid.substring(vid.indexOf('vid=') + 4);
        const amp = vid.indexOf('&');
        if (amp >= 0) vid = vid.substring(0, amp);
    }
    if (!vid || !/^[0-9]{1,30}$/.test(String(vid))) {
        throw new Error('vid 格式异常: ' + vid);
    }
    const cached = streamCacheGet(vid);
    if (cached) return cached;
    if (streamLocks[vid]) return streamLocks[vid];

    const job = (async () => {
        const t0 = nowMs();
        log('stream begin vid=' + vid);
        let entry = null;
        let usedShape = null;
        let rotated = false;
        const order = shapeOrder();
        for (let s = 0; s < order.length; s++) {
            const shape = order[s];
            let e = null;
            for (let attempt = 1; attempt <= 2 && e == null; attempt++) {
                if (attempt > 1) sleepBusy(700);
                let threw = false;
                try {
                    if (shape === 'current-v5') e = await videoModelCurrentV5(vid);
                    else if (shape === 'preload-v5') e = await preloadModelV5(vid);
                    else if (shape === 'get-v5') e = await videoTabModelV5(vid);
                    else if (shape === 'get-argus') e = await videoTabModelArgus(vid);
                    else e = await postModelV1Argus(vid);
                    if (e) log(shape + ' OK vid=' + vid);
                } catch (t) {
                    threw = true;
                    log(shape + ' attempt#' + attempt + ' FAIL: ' + (t && t.message || t));
                }
                if (e == null && !threw && !rotated) {
                    // 仅空响应（不抛异常）判设备软拒：重注册匿名设备自愈一次
                    //（tsukiyo PR#30 + SIGPROBE 实证）；签名/网络异常不触发
                    rotated = true;
                    log(shape + ' attempt#' + attempt + ' 空响应（设备软拒特征）→ 重注册设备');
                    await rotateDevice();
                }
            }
            if (e) {
                entry = e;
                usedShape = shape;
                break;
            }
            shapeMarkFailure(shape);
        }
        if (!entry) {
            throw new Error('播放接口全部形态失败（current-v5/preload-v5/get-v5/get-argus/v1-argus 已轮换）');
        }
        shapeMarkSuccess(usedShape);
        log('stream shape=' + usedShape);

        const si = await pickStream(entry);
        streamCache[vid] = { si: si, at: nowMs() };

        // prepare 预热 + 首窗就绪（批 R44 收口）：MP4 索引解析真机 ~20s，提前到
        // stream 阶段 await（play 总耗时 < 45s 源超时）；预热后窗 0 字节放回缓存
        try {
            if (si.key) {
                const tw = nowMs();
                winPrefetch(vid, si, 0);
                const w0 = await (winCacheTake(vid, 0) || range(si.url, 0, SEG_SIZE - 1));
                const tFetch = nowMs() - tw;
                await prepareFor(vid, si, 0, w0.bytes);
                if (!winCache[vid]) winCache[vid] = {};
                winCache[vid][0] = Promise.resolve(w0);
                log('stream warmup prepared cost=' + (nowMs() - tw) + 'ms fetch=' + tFetch + 'ms bytes=' + w0.bytes.length);
            }
        } catch (e) {
            log('stream warmup FAIL ' + (e && e.message || e));
            try { winPrefetch(vid, si, 0); } catch (ignore) { /* ignore */ }
        }
        log('stream done vid=' + vid + ' quality=' + si.quality + ' cost=' + (nowMs() - t0) + 'ms');
        return si;
    })();

    streamLocks[vid] = job;
    try {
        const si = await job;
        return si;
    } finally {
        delete streamLocks[vid];
    }
}

// ============================ CDN 分段 ============================

/** 取 CDN 分段字节（Range GET），返回 {bytes, total}。buffer=2：一次 JNI 返回 base64。 */
async function range(url, start, end) {
    const res = await req(url, {
        method: 'get',
        headers: {
            'User-Agent': VIDEO_UA,
            'Accept': '*/*',
            'Range': 'bytes=' + start + '-' + end,
        },
        buffer: 2,
        timeout: 15000,
    });
    const content = res && res.content;
    if (!content || !content.length) throw new Error('range empty');
    const bytes = localB64ToBytes(String(content));
    const lc = {};
    if (res && res.headers) { for (const k in res.headers) lc[String(k).toLowerCase()] = res.headers[k]; }
    const cr = lc['content-range'];
    let total = -1;
    if (cr) {
        const slash = String(cr).lastIndexOf('/');
        if (slash >= 0 && slash < String(cr).length - 1) {
            const t = parseInt(String(cr).substring(slash + 1).trim(), 10);
            if (!isNaN(t)) total = t;
        }
    }
    return { bytes: bytes, total: total };
}

// ============================ MP4/CENC（Java prepare/decrypt 同构） ============================

// javascript-obfuscator:disable
// MP4 box/样本索引纯字节解析段免混淆：boxFind 百万字节扫描 + 万级样本循环在混淆 CFF 下实测 3.3s+
function ascii4(d, at) {
    return String.fromCharCode(d[at], d[at + 1], d[at + 2], d[at + 3]);
}
function u32read(d, at) {
    return (((d[at] & 255) << 24) | ((d[at + 1] & 255) << 16) | ((d[at + 2] & 255) << 8) | (d[at + 3] & 255)) >>> 0;
}
function be64read(d, at) {
    let v = 0;
    for (let i = 0; i < 8; i++) v = v * 256 + (d[at + i] & 255);
    return v;
}
function boxOf(d, at, limit) {
    if (at < 0 || at + 8 > limit) return null;
    let size = u32read(d, at);
    let header = 8;
    if (size === 1) {
        if (at + 16 > limit) return null;
        size = be64read(d, at + 8);
        header = 16;
    }
    if (size === 0) size = limit - at;
    if (size < header || size > limit - at) return null;
    return { start: at, end: at + size, body: at + header, type: ascii4(d, at + 4) };
}
function boxFind(d, type, start, limit) {
    // QuickJS 下循环内每次 type.charCodeAt(0) 都是一次方法调用（百万次迭代放大到秒级）；
    // 循环外预取 4 字节字符码做纯数字比较，命中后仍交原 boxOf 判定，匹配语义 100% 不变。
    const c0 = type.charCodeAt(0), c1 = type.charCodeAt(1), c2 = type.charCodeAt(2), c3 = type.charCodeAt(3);
    for (let at = start; at <= limit - 8; at++) {
        if (d[at + 4] !== c0 || d[at + 5] !== c1 || d[at + 6] !== c2 || d[at + 7] !== c3) continue;
        const b = boxOf(d, at, limit);
        if (b) return b;
    }
    return null;
}

// 按 box 边界步进查直接子盒（O(子盒数) 步完成，替代百万次逐字节扫描）；未命中再回退 boxFind 兜底非标准布局。
function boxChildFind(d, type, start, limit) {
    let at = start;
    while (at <= limit - 8) {
        const b = boxOf(d, at, limit);
        if (!b || b.end <= at) break;
        if (b.type === type) return b;
        at = b.end;
    }
    return null;
}

function boxStblChild(d, type, stbl) {
    return boxChildFind(d, type, stbl.body, stbl.end) || boxFind(d, type, stbl.body, stbl.end);
}
function countOf(d, at, limit) {
    if (at + 4 > limit) throw new Error('索引越界');
    const n = u32read(d, at);
    if (n > 200000) throw new Error('索引数量过大');
    return n;
}

const preparedCache = {};
const preparedOrder = [];

async function prepareFor(vid, si, total, firstBody) {
    if (preparedCache[vid]) return preparedCache[vid];
    let headerBody = firstBody;
    if (!headerBody || !headerBody.length) {
        const r = await range(si.url, 0, Math.max(HEADER_HINT, total) - 1);
        headerBody = r.bytes;
    }
    const tp0 = nowMs();
    const p = prepare(headerBody, si.key);
    log('prepare stat input=' + headerBody.length + ' samples=' + p.samples.length + ' cost=' + (nowMs() - tp0) + 'ms');
    preparedCache[vid] = p;
    preparedOrder.push(vid);
    while (preparedOrder.length > 8) {
        const old = preparedOrder.shift();
        delete preparedCache[old];
    }
    return p;
}

/** MP4 加密索引解析 + moov 改写 → {header:Uint8Array, samples:[{start,end,encryptedOffset,iv}]} */
function prepare(data, key) {
    if (!key) return { header: new Uint8Array(0), samples: [] };
    const moov = boxOf(data, u32read(data, 0), data.length);
    if (!moov || moov.type !== 'moov') throw new Error('视频索引不完整');

    let samples = [];
    const trackRanges = [];
    const header = data.slice();
    const moovEnd = moov.end;
    let cursor = moov.body;
    while (cursor < moov.end) {
        const track = boxOf(data, cursor, moov.end);
        if (!track) throw new Error('视频轨道格式异常');
        cursor = track.end;
        if (track.type !== 'trak') continue;
        const stbl = boxFind(data, 'stbl', track.body, track.end);
        if (!stbl) continue;
        const saiz = boxStblChild(data, 'saiz', stbl);
        const saio = boxStblChild(data, 'saio', stbl);
        const stsz = boxStblChild(data, 'stsz', stbl);
        const stsc = boxStblChild(data, 'stsc', stbl);
        let chunks = boxStblChild(data, 'stco', stbl);
        if (!chunks) chunks = boxStblChild(data, 'co64', stbl);
        if (!saiz) continue;
        if (!saio) throw new Error('视频加密索引缺失');
        if (!stsz) throw new Error('样本索引缺失');
        if (!stsc) throw new Error('块索引缺失');
        if (!chunks) throw new Error('块偏移缺失');

        const n = countOf(data, stsz.body + 8, stsz.end);
        const defaultSize = u32read(data, stsz.body + 4) | 0;
        if (defaultSize === 0 && stsz.body + 12 + n * 4 > stsz.end) throw new Error('样本索引截断');
        const sizes = new Float64Array(n);
        for (let i = 0; i < n; i++) sizes[i] = defaultSize > 0 ? defaultSize : u32read(data, stsz.body + 12 + i * 4);

        const chunkCount = countOf(data, chunks.body + 4, chunks.end);
        const width = chunks.type === 'co64' ? 8 : 4;
        if (chunks.body + 8 + chunkCount * width > chunks.end) throw new Error('块偏移截断');
        const offsets = new Float64Array(chunkCount);
        for (let i = 0; i < chunkCount; i++) {
            offsets[i] = width === 8 ? be64read(data, chunks.body + 8 + i * 8) : u32read(data, chunks.body + 8 + i * 4);
        }

        const entryCount = countOf(data, stsc.body + 4, stsc.end);
        if (entryCount === 0 || stsc.body + 8 + entryCount * 12 > stsc.end) throw new Error('块索引截断');
        const firstChunk = new Float64Array(entryCount);
        const samplesPerChunk = new Float64Array(entryCount);
        for (let i = 0; i < entryCount; i++) {
            firstChunk[i] = u32read(data, stsc.body + 8 + i * 12);
            samplesPerChunk[i] = u32read(data, stsc.body + 12 + i * 12);
        }

        // saiz：body+4=default_size(1B)，body+5=count(4B)，body+9=sizes[]
        const sizeBase = saiz.body + 4 + ((u32read(data, saiz.body) & 1) ? 8 : 0);
        if (sizeBase + 5 > saiz.end) throw new Error('辅助索引截断');
        const auxDefault = data[sizeBase] & 255;
        const auxCount = countOf(data, sizeBase + 1, saiz.end);
        if (auxCount !== n || (auxDefault === 0 && sizeBase + 5 + n > saiz.end)) throw new Error('辅助索引数量不一致');
        const auxSizes = new Int32Array(n);
        for (let i = 0; i < n; i++) auxSizes[i] = auxDefault > 0 ? auxDefault : data[sizeBase + 5 + i] & 255;

        // saio：body+4=count(4B)，body+8=offset（宽 4/8）
        const offsetBase = saio.body + 4 + ((u32read(data, saio.body) & 1) ? 8 : 0);
        const offsetWidth = (data[saio.body] & 255) === 1 ? 8 : 4;
        if (countOf(data, offsetBase, saio.end) !== 1 || offsetBase + 4 + offsetWidth > saio.end) {
            throw new Error('不支持的辅助索引布局');
        }
        let aux = offsetWidth === 8 ? be64read(data, offsetBase + 4) : u32read(data, offsetBase + 4);
        let auxTotal = 0;
        for (let i = 0; i < n; i++) auxTotal += auxSizes[i];
        if (aux < 0 || aux + auxTotal > data.length) throw new Error('辅助数据超出索引范围');

        const segStart = samples.length;
        let sampleIndex = 0;
        let entry = 0;
        for (let chunk = 0; chunk < chunkCount; chunk++) {
            while (entry + 1 < entryCount && firstChunk[entry + 1] <= chunk + 1) entry++;
            if (firstChunk[entry] > chunk + 1) throw new Error('样本与块数量不一致');
            const c = samplesPerChunk[entry] | 0;
            if (c > n - sampleIndex) throw new Error('样本与块数量不一致');
            let position = offsets[chunk];
            for (let i = 0; i < c; i++, sampleIndex++) {
                const length = sizes[sampleIndex];
                const auxSize = auxSizes[sampleIndex];
                if (length <= 0 || auxSize < 8) throw new Error('样本索引异常');
                const iv = data.subarray(aux, aux + 8);
                if (auxSize === 8) {
                    samples.push({ start: position, end: position + length, encryptedOffset: 0, iv: iv });
                } else {
                    if (auxSize < 10) throw new Error('不支持的加密样本格式');
                    const subs = ((data[aux + 8] & 255) << 8) | (data[aux + 9] & 255);
                    if (auxSize !== 10 + subs * 6) throw new Error('加密子样本索引异常');
                    let offset = position;
                    let encrypted = 0;
                    for (let s = 0; s < subs; s++) {
                        const at = aux + 10 + s * 6;
                        const clear = ((data[at] & 255) << 8) | (data[at + 1] & 255);
                        const encSize = u32read(data, at + 2) | 0;
                        offset += clear;
                        if (offset + encSize > position + length) throw new Error('加密子样本越界');
                        if (encSize > 0) samples.push({ start: offset, end: offset + encSize, encryptedOffset: encrypted, iv: iv });
                        encrypted += encSize;
                        offset += encSize;
                    }
                    if (offset !== position + length) throw new Error('加密子样本长度异常');
                }
                position += length;
                aux += auxSize;
            }
        }
        if (sampleIndex !== n) throw new Error('视频样本不完整');
        trackRanges.push([segStart, samples.length]);

        // moov 改写：encv/enca → frma 原始编码，sinf → free 清零体
        let at = stbl.body;
        while (at + 8 <= stbl.end) {
            const sinf = boxFind(data, 'sinf', at, stbl.end);
            if (!sinf) break;
            const frma = boxFind(data, 'frma', sinf.body, sinf.end);
            if (!frma || frma.body + 4 > frma.end) throw new Error('原始编码格式缺失');
            const original = data.slice(frma.body, frma.body + 4);
            let entryAt = sinf.start - 1;
            while (entryAt >= stbl.body) {
                if (data[entryAt] === 101 && data[entryAt + 1] === 110 && data[entryAt + 2] === 99
                    && (data[entryAt + 3] === 118 || data[entryAt + 3] === 97)) break;
                entryAt--;
            }
            if (entryAt < stbl.body) throw new Error('encv 缺失');
            header.set(original, entryAt);
            header.set(utf8ToBytes('free'), sinf.start + 4);
            for (let i = sinf.body; i < sinf.end; i++) header[i] = 0;
            at = sinf.end;
        }
    }
    if (!samples.length) throw new Error('视频加密索引不可用');

    let rangesOk = trackRanges.length > 0;
    for (let t = 0; t < trackRanges.length && rangesOk; t++) {
        const r0 = trackRanges[t][0], r1 = trackRanges[t][1];
        for (let i = r0 + 1; i < r1; i++) {
            if (samples[i].start < samples[i - 1].start) { rangesOk = false; break; }
        }
    }
    if (rangesOk && trackRanges.length > 1) {
        const merged = new Array(samples.length);
        const posIdx = trackRanges.map(function (r) { return r[0]; });
        for (let out = 0; out < merged.length; out++) {
            let best = -1, bestStart = 0;
            for (let t = 0; t < trackRanges.length; t++) {
                if (posIdx[t] < trackRanges[t][1]) {
                    const st = samples[posIdx[t]].start;
                    if (best < 0 || st < bestStart) { best = t; bestStart = st; }
                }
            }
            merged[out] = samples[posIdx[best]];
            posIdx[best]++;
        }
        samples = merged;
    } else if (!rangesOk) {
        samples.sort(function (a, b) { return a.start - b.start; });
    }
    for (let i = 1; i < samples.length; i++) {
        if (samples[i].start < samples[i - 1].end) throw new Error('视频样本重叠');
    }
    // 头部截到 moov 结束：mdat 区间的密文字节绝不能进 header（否则 decrypt 会覆盖已解密数据）
    return { header: header.slice(0, moovEnd), samples: samples };
}
// javascript-obfuscator:enable

/** 纯 JS 逐作业 AES-CTR 降级（aesCtrDecrypt skip 恒传 0：input 已带 skip 填充）。 */
function decryptJobsPureJS(key, jobs, layout, result) {
    for (let i = 0; i < jobs.length; i++) {
        const ly = layout[i];
        const input = localB64ToBytes(jobs[i].d);
        const counter = localB64ToBytes(jobs[i].c);
        let c = 0n;
        for (let j = 0; j < 16; j++) c = (c << 8n) | BigInt(counter[j]);
        const decrypted = aesCtrDecrypt(key, c, 0, input);
        result.set(decrypted.subarray(ly.skip), ly.at);
    }
    return result;
}

/** 分段解密（Java decryptBytes 1:1：header 拼回 + 逐样本 CTR）。 */
async function decryptBytes(data, start, key, prepared) {
    const result = data.slice();
    const end = start + data.length;
    if (start < prepared.header.length) {
        const from = start;
        const to = Math.min(end, prepared.header.length);
        result.set(prepared.header.subarray(from, to), 0);
    }
    if (!key) return result;
    // 二分定位首个相关样本
    let low = 0, high = prepared.samples.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (prepared.samples[mid].end <= start) low = mid + 1;
        else high = mid;
    }
    // 先纯算术统计重叠样本数，一次性分配定长 TypedArray（免逐样本 new/concat/base64）
    let nJobs = 0;
    for (let i = low; i < prepared.samples.length; i++) {
        const s = prepared.samples[i];
        if (s.start >= end) break;
        if (Math.min(end, s.end) > Math.max(start, s.start)) nJobs++;
    }
    if (nJobs === 0) return result;
    if (typeof _cencDecryptBin === 'function') {
        // 宿主纯二进制整窗桥：counters(16B×n) + meta([窗口内偏移, skip, 段长]×n) + 窗口缓冲
        // 均以 TypedArray 单次 memcpy 直传；宿主在后台 isolate 跑 AES-CTR 并返回整窗 Uint8Array。
        const t0 = nowMs();
        try {
            const counters = new Uint8Array(nJobs * 16);
            const meta = new Uint32Array(nJobs * 3);
            let j = 0;
            for (let i = low; i < prepared.samples.length && j < nJobs; i++) {
                const s = prepared.samples[i];
                if (s.start >= end) break;
                const begin = Math.max(start, s.start);
                const stop = Math.min(end, s.end);
                if (begin >= stop) continue;
                const relative = begin - s.start + s.encryptedOffset;
                const skip = relative % 16;
                const cView = counters.subarray(j * 16, j * 16 + 16);
                cView.set(s.iv);
                // counter = BE(iv) + floor(relative/16)（纯字节进位，与旧 cb 逐字节一致）
                let add = Math.floor(relative / 16);
                for (let k = 15; k >= 0 && add > 0; k--) {
                    const sum = cView[k] + (add & 0xff);
                    cView[k] = sum & 0xff;
                    add = Math.floor(add / 256) + (sum >>> 8);
                }
                meta[j * 3] = begin - start;
                meta[j * 3 + 1] = skip;
                meta[j * 3 + 2] = stop - begin;
                j++;
            }
            // meta 写小端 uint32 字节流，与宿主 ByteData 小端读取严格对齐
            const metaBytes = new Uint8Array(nJobs * 12);
            for (let m = 0; m < j; m++) {
                const o = m * 12;
                const pos = meta[m * 3] >>> 0, sk = meta[m * 3 + 1] >>> 0, ln = meta[m * 3 + 2] >>> 0;
                metaBytes[o] = pos & 255; metaBytes[o + 1] = (pos >>> 8) & 255;
                metaBytes[o + 2] = (pos >>> 16) & 255; metaBytes[o + 3] = (pos >>> 24) & 255;
                metaBytes[o + 4] = sk & 255; metaBytes[o + 5] = (sk >>> 8) & 255;
                metaBytes[o + 6] = (sk >>> 16) & 255; metaBytes[o + 7] = (sk >>> 24) & 255;
                metaBytes[o + 8] = ln & 255; metaBytes[o + 9] = (ln >>> 8) & 255;
                metaBytes[o + 10] = (ln >>> 16) & 255; metaBytes[o + 11] = (ln >>> 24) & 255;
            }
            const tPack = nowMs() - t0;
            // 四参全部走 base64 String：避开 IsolateFunction._encodeData 把 Uint8List
            // 展开成百万 List 元素（跨 isolate 百万对象序列化）导致的秒级桥接损耗
            const keyU8 = key instanceof Uint8Array ? key : new Uint8Array(key);
            const outBin = await _cencDecryptBin(
                localBytesToB64(keyU8), localBytesToB64(counters.subarray(0, j * 16)),
                localBytesToB64(metaBytes.subarray(0, j * 12)), localBytesToB64(result));
            const outArr = typeof outBin === 'string'
                ? localB64ToBytes(outBin)
                : (outBin instanceof Uint8Array ? outBin : new Uint8Array(outBin && outBin.buffer ? outBin.buffer : outBin));
            if (outArr.length === result.length && outArr.length > 0) {
                log('cenc bin ok jobs=' + nJobs + ' pack=' + tPack + 'ms totalCost=' + (nowMs() - t0) + 'ms');
                return outArr;
            }
            log('cenc bin LEN MISMATCH got=' + (outArr && outArr.length) + ' expect=' + result.length + ' → 回退旧桥');
        } catch (e) {
            log('cenc bin FAIL ' + (e && e.message || e) + ' → 回退旧桥');
        }
    }
    const jobs = [];
    const layout = [];
    for (let i = low; i < prepared.samples.length; i++) {
        const s = prepared.samples[i];
        if (s.start >= end) break;
        const begin = Math.max(start, s.start);
        const stop = Math.min(end, s.end);
        if (begin >= stop) continue;
        const relative = begin - s.start + s.encryptedOffset;
        const skip = relative % 16;
        // counter = BE(iv) + floor(relative/16)，128 位回绕（纯字节进位加法，避免 QuickJS 每样本 BigInt 开销）
        const cb = new Uint8Array(16);
        cb.set(s.iv);
        let add = Math.floor(relative / 16);
        for (let j = 15; j >= 0 && add > 0; j--) {
            const sum = cb[j] + (add & 0xff);
            cb[j] = sum & 0xff;
            add = Math.floor(add / 256) + (sum >>> 8);
        }
        const seg = data.subarray(begin - start, stop - start);
        const input = new Uint8Array(skip + seg.length);
        input.set(seg, skip);
        jobs.push({ d: localBytesToB64(input), c: localBytesToB64(cb) });
        layout.push({ at: begin - start, skip: skip, len: input.length });
    }
    if (jobs.length === 0) return result;
    if (typeof _cencDecrypt === 'function') {
        // 宿主批量原生 AES-CTR（真机 QuickJS 纯 JS 解密 1MB 窗 ~44s → 宿主 ~50ms）。
        // 宿主按序返回各作业全量解密（skip 填充态），JS 按 layout 裁剪回写。
        const t0 = nowMs();
        const jobsJson = JSON.stringify(jobs);
        const outB64 = await _cencDecrypt(localBytesToB64(key), jobsJson);
        const outs = localB64ToBytes(String(outB64));
        let expectLen = 0;
        for (const ly of layout) expectLen += ly.len;
        if (outs.length !== expectLen) {
            log('cenc host LEN MISMATCH outs=' + outs.length + ' expect=' + expectLen + ' → 纯 JS 兜底');
            return decryptJobsPureJS(key, jobs, layout, result);
        }
        log('cenc host ok jobs=' + jobs.length + ' len=' + expectLen + ' cost=' + (nowMs() - t0) + 'ms');
        let off = 0;
        for (const ly of layout) {
            result.set(outs.subarray(off + ly.skip, off + ly.len), ly.at);
            off += ly.len;
        }
        return result;
    }
    return decryptJobsPureJS(key, jobs, layout, result);
}

// ============================ 窗缓存 + 预取（批 R44：45s 引擎预算内首窗秒回） ============================

const winCache = {};   // vid → { start → Promise<{bytes,total}> }

function winCacheTake(vid, start) {
    const m = winCache[vid];
    if (!m) return null;
    const p = m[start];
    if (p) delete m[start];
    return p || null;
}

function winPrefetch(vid, si, start) {
    try {
        if (!winCache[vid]) winCache[vid] = {};
        const m = winCache[vid];
        if (m[start]) return;
        const job = range(si.url, start, start + SEG_SIZE - 1);
        m[start] = job.catch(function (e) {
            if (winCache[vid] && winCache[vid][start] === job) delete winCache[vid][start];
            throw e;
        });
    } catch (e) {
        log('winPrefetch FAIL ' + (e && e.message || e));
    }
}

// ============================ 网页 SSR 解析 ============================

/** 从 SSR 页面里取出内嵌 _ROUTER_DATA JSON（大括号/方括号配对扫描）。 */
function extractRouter(html) {
    const index = html.indexOf('_ROUTER_DATA');
    if (index < 0) {
        throw new Error('router data missing');
    }
    const at = html.indexOf('{', index);
    if (at < 0) throw new Error('router data missing');
    let inString = false;
    let escaped = false;
    let depth = 0;
    for (let i = at; i < html.length; i++) {
        const c = html.charAt(i);
        if (inString) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') inString = false;
        } else if (c === '"') {
            inString = true;
        } else if (c === '{' || c === '[') {
            depth++;
        } else if (c === '}' || c === ']') {
            depth--;
            if (depth === 0) {
                const j = safeParse(html.substring(at, i + 1));
                if (!j) throw new Error('router data json');
                return j;
            }
        }
    }
    throw new Error('router data unbalanced');
}

async function router(url) {
    const data = extractRouter(await text(url));
    return data.loaderData;
}

/** H5/JSON 内嵌实体转义还原（&quot; 等在配对扫描前必须还原，否则字符串边界判断失效）。 */
function unescapeHtml(s) {
    if (!s) return '';
    return String(s).replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&#x22;/g, '"')
        .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** 从 s 的 at 位置（'{' 或 '['）做括号配对扫描，返回平衡的 JSON 文本。 */
function scanBalanced(s, at) {
    const open = s.charAt(at);
    const close = open === '{' ? '}' : ']';
    let inString = false;
    let escaped = false;
    let depth = 0;
    for (let i = at; i < s.length; i++) {
        const c = s.charAt(i);
        if (inString) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') inString = true;
        } else if (c === '"') {
            inString = true;
        } else if (c === open) {
            depth++;
        } else if (c === close) {
            depth--;
            if (depth === 0) return s.substring(at, i + 1);
        }
    }
    throw new Error('unbalanced json at ' + at);
}

/** H5 album-share SSR 详情（superguoguo 主路）：series_data 元数据 + chapter_ids 全集 vid。 */
async function h5Album(seriesId) {
    const html = await text(H5_ALBUM_URL + '?video_id=' + seriesId, 'GET', null,
        { 'User-Agent': H5_UA });
    if (!html) throw new Error('H5 空响应');
    const s = unescapeHtml(html);
    const at = s.indexOf('"series_data"');
    if (at < 0) throw new Error('series_data missing');
    const sd = safeParse(scanBalanced(s, s.indexOf('{', at)));
    const at2 = s.indexOf('"chapter_ids"');
    if (at2 < 0) throw new Error('chapter_ids missing');
    const vids = safeParse(scanBalanced(s, s.indexOf('[', at2)));
    if (!vids || !vids.length) throw new Error('chapter_ids 空');
    log('h5Album done id=' + seriesId + ' title=' + (sd && sd.title || '') + ' vids=' + vids.length);
    return { sd: sd || {}, vids: vids };
}

/** series_id 必须是纯数字（防止把广告位解析成条目）。 */
function valid(id, title) {
    return /^[0-9]{1,30}$/.test(String(id)) && String(title || '').trim().length > 0;
}

function tagsText(tags) {
    if (!tags || !tags.length) return '';
    const parts = [];
    for (let t = 0; t < Math.min(tags.length, 5); t++) {
        const s = String(tags[t] == null ? '' : tags[t]).trim();
        if (s) parts.push(s);
    }
    return parts.join(' · ');
}

/** 卡片行 → Series 列表（兼容裸字段/video_data 包裹），按 id 去重。 */
function cards(rows) {
    const out = [];
    if (!rows) {
        log('cards 输入 rows=null（接口/页面无列表数据）');
        return out;
    }
    for (let i = 0; i < rows.length; i++) {
        const item = rows[i];
        if (!item || typeof item !== 'object') continue;
        const o = item.video_data || item;
        const sei = o.series_episode_info;
        const count = o.episode_cnt == null ? (sei ? (sei.episode_cnt == null ? 0 : sei.episode_cnt) : 0) : o.episode_cnt;
        const id = String(o.series_id == null ? '' : o.series_id);
        let name = String(o.series_name == null ? '' : o.series_name);
        if (!name) name = String(o.series_title == null ? '' : o.series_title);
        if (!valid(id, name)) continue;
        let badge = String(o.episode_right_text == null ? '' : o.episode_right_text);
        if (!badge && count > 0) badge = '全 ' + count + ' 集';
        const tags = o.tags || o.category_list;
        out.push({
            id: id,
            name: name.trim(),
            cover: String(o.series_cover == null ? '' : o.series_cover),
            intro: String(o.series_intro == null ? '' : o.series_intro),
            badge: badge,
            tags: tagsText(tags),
        });
    }
    // 按 id 去重
    const distinct = [];
    for (let i = 0; i < out.length; i++) {
        let dup = false;
        for (let k = 0; k < distinct.length; k++) {
            if (distinct[k].id === out[i].id) { dup = true; break; }
        }
        if (!dup) distinct.push(out[i]);
    }
    return distinct;
}

/** 官网分类页（热播）。 */
async function homePage(page) {
    const url = SITE + '/category?tab=1&sort_type=1' + (page > 1 ? '&page=' + page : '');
    return parseCategoryPage(await router(url), page);
}

/** 影视类型分类页（真人剧/漫剧/AI剧）：/category/{type}[/{slug}]?page=N。 */
async function typeCategoryPage(type, slug, page) {
    let url = SITE + '/category/' + type;
    if (slug) url += '/' + slug;
    if (page > 1) url += '?page=' + page;
    return parseCategoryPage(await router(url), page);
}

/** 分类页 loaderData 公共解析：key 兼容 category_page / category_$。 */
function parseCategoryPage(section, page) {
    let s = section.category_page;
    if (!s) s = section.category_$;
    if (!s) throw new Error('category page missing');
    let rows = s.recommendList;
    if (!rows) {
        const cd = s.categoryData;
        rows = cd ? cd.recommendList : null;
    }
    const items = cards(rows);
    let last = 100;
    const pag = s.pagination;
    if (pag) last = Math.max(1, Math.min(100, pag.totalPages == null ? 100 : pag.totalPages));
    return { items: items, lastPage: last, hasMore: items.length > 0 && page < Math.min(last, 100) };
}

/** 官网搜索（2026-10 官网改 CSR 后兜底 JSON 接口：有频控，无数据退避重试一次）。 */
async function searchPage(keyword, page) {
    const url = SITE + '/api/search/result?aid=8662&query=' + enc(keyword)
        + (page > 1 ? '&pageNum=' + page : '');
    let json = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) sleepBusy(600);
        try {
            const cand = safeParse(await text(url));
            if (cand && cand.searchList) { json = cand; break; }
            log('searchPage attempt#' + attempt + ' 无 searchList 字段 code=' + (cand ? String(cand.code || '?') : 'parse-fail'));
        } catch (e) {
            log('searchPage attempt#' + attempt + ' FAIL: ' + (e && e.message || e));
        }
    }
    if (!json) throw new Error('search api unavailable (2 attempts)');
    const items = cards(json.searchList);
    const last = Math.max(1, Math.min(100, json.totalPages == null ? 1 : json.totalPages));
    log('searchPage ok kw=[' + keyword + '] page=' + page + ' items=' + items.length + ' totalPages=' + last);
    return { items: items, lastPage: last, hasMore: items.length > 0 && page < last };
}

/** 漫剧榜：数据在 <script data-fn-name="r|mergeLoaderData" data-fn-args="..."> 属性里。 */
async function rankPage(page) {
    const html = await text(SITE + '/rank/hot-comic-drama?page=' + page);
    const tagRe = /<script[^>]*>/g;
    const nameRe = /data-fn-name=(["'])([^"']*)\1/;
    const argsRe = /data-fn-args=(["'])([\s\S]*?)\1(?=[\s>])/;
    let m;
    while ((m = tagRe.exec(html)) != null) {
        const tag = m[0];
        if (tag.indexOf('data-fn-name') < 0 || tag.indexOf('data-fn-args') < 0) continue;
        const nm = nameRe.exec(tag);
        const am = argsRe.exec(tag);
        if (!nm || !am) continue;
        const name = nm[2];
        if (name !== 'r' && name !== 'mergeLoaderData') continue;
        const argsRaw = unescapeHtml(am[2]).trim();
        let args = null;
        try {
            const parsed = JSON.parse(argsRaw);
            if (!Array.isArray(parsed)) continue;
            args = parsed;
        } catch (ignore) { continue; }
        if (args[0] !== 'rank_hot-comic-drama/page') continue;
        let raw = null;
        if (name === 'r' && args[1] === 'content') {
            raw = args[2];
        } else {
            const arr = args[1];
            if (Array.isArray(arr)) {
                for (let i = 0; i < arr.length; i++) {
                    const e = arr[i];
                    if (e && e.key === 'content') {
                        if (e.routerDataFnName === 'p' && e.routerDataFnArgs) raw = e.routerDataFnArgs[0];
                        break;
                    }
                }
            }
        }
        let payload = null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) payload = raw;
        else if (typeof raw === 'string') payload = safeParse(raw);
        if (!payload) continue;
        if (!payload.isSuccess) throw new Error('漫剧榜单暂不可用');
        const rl = payload.rankList;
        if (!rl) throw new Error('漫剧榜单格式已变化');
        const pag = payload.pagination;
        let totalPages = pag ? (pag.totalPages == null ? 100 : pag.totalPages) : 100;
        if (totalPages < 1) totalPages = 100;
        const items = [];
        for (let i = 0; i < rl.length; i++) {
            const row = rl[i];
            if (!row) continue;
            const ev = row.episodeVids;
            const count = row.episodeCount == null ? (ev ? ev.length : 0) : row.episodeCount;
            let id = String(row.seriesId == null ? '' : row.seriesId);
            if (!id) id = String(row.id == null ? '' : row.id);
            const title = String(row.title == null ? '' : row.title);
            if (!valid(id, title)) continue;
            const badge = count > 0 ? '全 ' + count + ' 集' : String(row.heatText == null ? '' : row.heatText);
            const s = {
                id: id,
                name: title.trim(),
                cover: String(row.cover == null ? '' : row.cover),
                intro: String(row.description == null ? '' : row.description),
                badge: badge,
                tags: tagsText(row.tags),
            };
            let dup = false;
            for (let k = 0; k < items.length; k++) {
                if (items[k].id === s.id) { dup = true; break; }
            }
            if (!dup) items.push(s);
        }
        return { items: items, lastPage: Math.min(totalPages, 100), hasMore: items.length > 0 && page < Math.min(totalPages, 100) };
    }
    throw new Error('页面没有漫剧榜单数据');
}

// ============================ App 搜索 ============================

/** 搜索响应 → Series（cells + lynx_data.cell_data 展开映射）。 */
function appSearchVod(cell) {
    const va = cell.video_data;
    let video = null;
    for (let i = 0; va && i < va.length; i++) {
        if (va[i] && typeof va[i] === 'object') { video = va[i]; break; }
    }
    if (!video) return null;
    let title = '';
    const hl = cell.search_high_light;
    const hlTitle = hl ? hl.title : null;
    if (hlTitle) title = String(hlTitle.text == null ? '' : hlTitle.text);
    if (!title) title = String(video.title == null ? '' : video.title);
    if (!title) title = String(cell.cell_name == null ? '' : cell.cell_name);
    let id = String(video.series_id == null ? '' : video.series_id);
    if (!id) id = String(cell.book_id == null ? (cell.search_result_id == null ? '' : cell.search_result_id) : cell.book_id);
    // 只收真剧集条目（15+ 位 series_id），过滤聚合位
    if (!/^[0-9]{15,30}$/.test(id) || !title.trim()) return null;
    const cnt = video.episode_cnt == null ? 0 : video.episode_cnt;
    let badge = cnt > 0 ? '全' + cnt + '集' : String(video.rec_text == null ? (video.sub_title == null ? '' : video.sub_title) : video.rec_text);
    const cover = cleanUrl(video.cover == null ? (video.cover_url == null ? '' : video.cover_url) : video.cover);
    return {
        id: id.trim(),
        name: title.trim(),
        cover: cover,
        intro: String(video.video_desc == null ? '' : video.video_desc),
        badge: badge == null ? '' : badge,
        tags: '',
    };
}

const appSearchCache = {};   // keyword|page → {result, cursor, at}
const APP_SEARCH_TTL = 5 * 60 * 1000;

/** App 搜索单次请求（branch0 签名：占位 x-ladon/x-argus + 真 x-gorgon/x-helios/x-medusa）。 */
async function appSearchRequest(values, deviceId) {
    const now = nowMs();
    const ts = Math.floor(now / 1000);
    const jit = (function () {
        for (let offset = 0; offset <= 127; offset++) {
            const ticket = now + offset;
            const vals = {};
            for (const k in values) vals[k] = values[k];
            vals['ts'] = String(ts);
            vals['_rticket'] = String(ticket);
            const q = pyEncodeQuery(vals);
            if (branchOf(q, ts) === 0) return { query: q, ticket: ticket };
        }
        throw new Error('签名分支抖动失败（128 次）');
    })();
    const query = jit.query;
    const ticket = jit.ticket;
    const url = APP_SEARCH_API + '?' + query;
    const random = (rnd() * 65536) | 0;
    const headers = {
        'User-Agent': APP_UA,
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket),
        'x-tt-request-tag': 't=0;n=0',
        'sdk-version': '2',
        'passport-sdk-version': '50561',
        'x-xs-from-web': '0',
        'x-khronos': String(ts),
        'x-ladon': localBytesToB64(S.be32(ts)),
        'x-argus': localBytesToB64(S.le32(ts)),
        'x-gorgon': xGorgon(query, null, ts, random),
        'x-helios': helios(ts),
        'x-medusa': buildMedusa(url, null, ts, deviceId),
        'x-tt-dt': '',
    };
    const resp = (await text(url, 'GET', null, headers)).trim();
    if (!resp) throw new Error('空响应（设备失效特征）');
    const json = safeParse(resp);
    if (!json) throw new Error('非 JSON 响应: ' + resp.substring(0, Math.min(120, resp.length)));
    if (String(json.code == null ? '-1' : json.code) !== '0') {
        throw new Error('code=' + String(json.code == null ? '?' : json.code)
            + (json.message ? ' ' + String(json.message) : ''));
    }
    return json;
}

/** App 搜索单页。 */
async function appSearchOnce(keyword, page, searchId, passback, dev) {
    log('app search begin kw=[' + keyword + '] page=' + page);
    const values = appDeviceParams(dev);
    values['query'] = keyword;
    values['count'] = '20';
    values['offset'] = String(Math.max(0, (page - 1) * 20));
    values['tab_type'] = '11';
    values['bookshelf_search_plan'] = '4';
    values['use_correct'] = 'true';
    values['user_is_login'] = '0';
    if (searchId) values['search_id'] = searchId;
    if (passback) values['passback'] = passback;
    const resp = await appSearchRequest(values, dev.device_id);
    let tabs = resp.search_tabs;
    if (!tabs && resp.data) tabs = resp.data.search_tabs;
    let tab = null;
    for (let i = 0; tabs && i < tabs.length; i++) {
        const t = tabs[i];
        if (t && (t.tab_type == null ? -1 : t.tab_type) === 11) { tab = t; break; }
    }
    const items = [];
    if (tab) {
        const rows = tab.data;
        for (let i = 0; rows && i < rows.length; i++) {
            const cell = rows[i];
            if (!cell || typeof cell !== 'object') continue;
            const cells = [cell];
            const lynx = String(cell.lynx_data == null ? '' : cell.lynx_data);
            if (lynx) {
                const cd = safeParse(lynx);
                if (cd && cd.cell_data) {
                    for (let k = 0; k < cd.cell_data.length; k++) {
                        if (cd.cell_data[k]) cells.push(cd.cell_data[k]);
                    }
                }
            }
            for (let c = 0; c < cells.length; c++) {
                const s = appSearchVod(cells[c]);
                if (!s) continue;
                let dup = false;
                for (let d = 0; d < items.length; d++) {
                    if (items[d].id === s.id) { dup = true; break; }
                }
                if (!dup) items.push(s);
            }
        }
    }
    const hasMore = !!(tab && tab.has_more);
    const cursor = {
        search_id: tab ? String(tab.search_id == null ? '' : tab.search_id) : '',
        passback: tab ? String(tab.passback == null ? '' : tab.passback) : '',
    };
    log('app search done kw=[' + keyword + '] page=' + page + ' items=' + items.length + ' hasMore=' + hasMore);
    return {
        items: items,
        lastPage: hasMore ? page + 1 : page,
        hasMore: hasMore && items.length >= PAGE_SIZE,
        cursor: cursor,
    };
}

/** App 搜索整页：顺序回放 1..page 取 cursor（缓存命中跳过），设备失效时重注册重试一次。 */
async function appSearchPage(keyword, page) {
    let result = null;
    let searchId = null;
    let passback = null;
    for (let p = 1; p <= page; p++) {
        const key = keyword + '|' + p;
        const cached = appSearchCache[key];
        if (cached && nowMs() - cached.at < APP_SEARCH_TTL) {
            searchId = cached.cursor.search_id;
            passback = cached.cursor.passback;
            result = cached.result;
            continue;
        }
        let dev = await appDevice(false);
        try {
            result = await appSearchOnce(keyword, p, searchId, passback, dev);
        } catch (e) {
            if (String(e && e.message || e).indexOf('空响应') >= 0) {
                log('app search 设备失效，重新注册后重试 page=' + p);
                dev = await appDevice(true);
                result = await appSearchOnce(keyword, p, searchId, passback, dev);
            } else {
                throw e;
            }
        }
        appSearchCache[key] = { result: result, cursor: result.cursor, at: nowMs() };
        searchId = result.cursor.search_id;
        passback = result.cursor.passback;
    }
    return result;
}

// ============================ 详情（App 目录 → H5 → 官网 SSR 三级来源） ============================

/** App 目录接口：GET /reading/bookapi/directory/all_items/v/?book_id=<series_id>，v5 签名。 */
async function appDirectory(seriesId) {
    const out = { vids: [], book: null };
    try {
        const dev = await appDevice(false);
        const values = {
            'aid': '8662',
            'app_name': 'novelread',
            'version_code': '74532',
            'version_name': '7.4.5.32',
            'channel': 'update_64',
            'device_platform': 'android',
            'device_type': '25053RT47C',
            'device_brand': 'Redmi',
            'os_version': '16',
            'os_api': '36',
            'iid': dev.install_id,
            'cdid': playerCdid,
            'device_id': dev.device_id,
            'book_id': seriesId,
        };
        const ts = Math.floor(nowMs() / 1000);
        const jit = v5Jitter(values, null, ts);
        const url = V5_DIRECTORY_URL + '?' + jit.query;
        const headers = playbackHeadersV5(url, null, jit.ts, values);
        headers['Accept'] = 'application/json';
        const respText = (await text(url, 'GET', null, headers)).trim();
        log('directory respLen=' + respText.length);
        if (!respText) return out;
        const root = safeParse(respText);
        if (!root || String(root.code == null ? -1 : root.code) !== '0') return out;
        const data = root.data;
        if (!data) return out;
        let list = data.item_data_list;
        if (!list) list = data.item_list;
        if (list) {
            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                const vid = item ? String(item.item_id == null ? '' : item.item_id) : '';
                if (vid) out.vids.push(vid);
            }
        }
        out.book = data.book_info || null;
        log('directory done sid=' + seriesId + ' vids=' + out.vids.length);
    } catch (t) {
        log('directory FAIL sid=' + seriesId + ' : ' + (t && t.message || t));
        out.vids = [];
    }
    return out;
}

/** 详情页 loaderData → seriesDetail（detail_page key 缺失时扫描 loaderData 兜底）。 */
function seriesDetailOf(data) {
    const dp = data.detail_page;
    if (dp && dp.seriesDetail) return dp.seriesDetail;
    for (const k in data) {
        const cand = data[k];
        if (cand && typeof cand === 'object' && cand.seriesDetail) return cand.seriesDetail;
    }
    return null;
}

function vidsOf(seriesDetail) {
    const out = [];
    const vids = seriesDetail.vid_list;
    for (let i = 0; vids && i < vids.length; i++) {
        const v = String(vids[i] == null ? '' : vids[i]);
        if (v) out.push(v);
    }
    return out;
}

// ============================ 弹幕（tsukiyo hongguoTV TimedComments 蓝图） ============================

const dmVidSeries = {};  // vid → series_id（detail 时填充）

function dmProxyUrl(vid) {
    const base = String(getProxy(true)).replace('?do=js', '');
    return base + '?do=danmu&siteKey=' + SITE_KEY + '&vid=' + vid;
}

/** 弹幕评论列表单窗请求（POST /novel/commentapi/comment/list/{vid}/v1/，全套签名头）。 */
async function dmCommentWindow(vid, bookId, startMs, durationMs, cursor) {
    const payload = {
        comment_source: 601,
        server_channel: 1000,
        group_id: String(vid),
        group_type: 30,
        comment_type: 20,
        sort: 1,
        count: DM_COUNT,
        cursor: cursor,
        aid: 8662,
        compliance_status: 0,
        business_param: {
            book_id: String(bookId || ''),
            start_offset_time: startMs,
            playlet_item_duration: durationMs,
            need_danmaku_guide_type: [1, 3, 4, 2],
        },
    };
    const now = nowMs();
    // TreeMap 语义：键按字典序输出（_rticket 最小排最前）
    const params = {
        '_rticket': String(now),
        'ac': 'wifi',
        'aid': '8662',
        'app_name': 'novelread',
        'channel': 'update_64',
        'device_brand': 'Redmi',
        'device_id': '7397450988462912345',
        'device_platform': 'android',
        'device_type': '25053RT47C',
        'dpi': '520',
        'iid': '7397450988462912346',
        'language': 'zh',
        'manifest_version_code': '73532',
        'os': 'android',
        'os_api': '36',
        'os_version': '16',
        'resolution': '1280*2772',
        'ssmix': 'a',
        'update_version_code': '73532',
        'version_code': '73532',
        'version_name': '7.3.5.32',
    };
    const encoded = encQuery(params);
    const nonce = randomBytes(11);
    const first = (((nonce[0] & 255) % 7) + 1) << 5;
    const second = 0xe0 | (nonce[1] & 15);
    const argusRandom = ((nonce[6]) | (nonce[7] << 8) | (nonce[8] << 16) | (nonce[9] << 24)) >>> 0;
    const signCount = 2 + ((nonce[10] & 255) % 49) * 2;
    const ts = Math.floor(now / 1000);
    const headers = {
        'User-Agent': VIDEO_UA,
        'Accept': 'application/json',
        'X-XS-From-Web': '0',
        'Sdk-Version': '2',
        'Comment-Source': '601',
        'Server-Channel': '1000',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Gorgon': dmGorgon(dmGorgonSeed(encoded, '', '', ts), first, second, 0),
        'X-Khronos': String(ts),
        'X-SS-Req-Ticket': String(now),
        'X-SS-STUB': '',
        'X-Argus': dmArgus(encoded, '', ts, argusRandom, signCount),
        'X-Ladon': dmLadon(ts, nonce.slice(2, 6)),
    };
    const res = await req(DM_COMMENT_HOST + '/novel/commentapi/comment/list/' + vid + '/v1/?' + encoded, {
        method: 'post',
        headers: headers,
        bodyB64: localBytesToB64(utf8ToBytes(JSON.stringify(payload))),
        timeout: 15000,
    });
    return safeParse((res && res.content) || '{}') || {};
}

function dmEscape(t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** 窗口循环拉全集弹幕 → B 站 XML（窗间节流防风控）。 */
async function dmFetchXml(vid, bookId) {
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>\n<i>'];
    const markers = [];
    const seenIds = {};
    let startMs = 0;
    let cursor = '';
    let total = 0;
    try {
        for (let i = 0; i < DM_MAX_WINDOWS; i++) {
            const marker = startMs + ':' + cursor;
            if (markers.indexOf(marker) >= 0) break;
            markers.push(marker);
            if (i > 0) sleepBusy(DM_THROTTLE_MS + Math.floor(rnd() * 200));
            const resp = await dmCommentWindow(vid, bookId, startMs, 0, cursor);
            if (String(resp.code == null ? -1 : resp.code) !== '0') {
                log('danmu window code=' + String(resp.code == null ? -1 : resp.code)
                    + ' msg=' + String(resp.message == null ? (resp.msg == null ? '' : resp.msg) : resp.message));
                break;
            }
            const data = resp.data;
            if (!data) break;
            const extra = data.extra;
            let next = extra ? (extra.next_query_danmaku_list_time == null ? startMs + DM_WINDOW_MS : extra.next_query_danmaku_list_time) : startMs + DM_WINDOW_MS;
            if (!next || next <= startMs) next = startMs + DM_WINDOW_MS;
            const listInfo = data.common_list_info;
            const nextCursor = listInfo ? String(listInfo.cursor || '') : '';
            const hasMore = !!(listInfo && listInfo.has_more);
            const rows = data.data_list;
            if (rows) {
                for (let r = 0; r < rows.length; r++) {
                    const row = rows[r];
                    const comment = row && row.comment;
                    if (!comment) continue;
                    const common = comment.common;
                    const expand = comment.expand;
                    if (!common || !expand) continue;
                    // 只收本集在播弹幕（group_id 匹配 + status=1 正常态）
                    if (String(common.group_id || '') !== String(vid) || (common.status == null ? -1 : common.status) !== 1) continue;
                    const time = expand.offset_time == null ? -1 : expand.offset_time;
                    let id = String(comment.comment_id || '');
                    if (id.length > 120) id = id.substring(0, 120);
                    let t = common.content ? String(common.content.text || '') : '';
                    t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028\u2029]/g, ' ').trim();
                    if (t.length > 180) t = t.substring(0, 180);
                    if (!id || !t || seenIds[id]) continue;
                    seenIds[id] = 1;
                    xml.push('<d p="' + (time / 1000.0).toFixed(2) + ',1,25,16777215">' + dmEscape(t) + '</d>');
                    total++;
                }
            }
            if (!hasMore) break;
            startMs = next;
            cursor = nextCursor;
        }
    } catch (e) {
        log('danmu fetch FAIL vid=' + vid + ' : ' + (e && e.message || e));
    }
    xml.push('</i>');
    log('danmu fetch done vid=' + vid + ' series=' + bookId + ' windows=' + markers.length + ' count=' + total);
    return xml.join('');
}

// ============================ 代理（play 窗口服务 / danmu） ============================

const winRespCache = new Map();     // 'vid:start' → 206 响应数组（LRU 最多 6 窗，含已编码 base64）
const winRespInflight = new Map();  // 'vid:start' → Promise<响应数组>（并发重连请求合并）

async function proxyPlay(params) {
    let vid = params.vid;
    if (!vid || !/^\d+$/.test(String(vid))) {
        log('proxy invalid vid=' + vid);
        return null;
    }
    let rangeHeader = params['__range'];
    if (!rangeHeader) rangeHeader = params['range'];
    const m = rangeHeader ? /bytes=(\d+)-/.exec(String(rangeHeader)) : null;
    const start = m ? parseInt(m[1], 10) : 0;
    const cacheKey = String(vid) + ':' + start;

    const cached = winRespCache.get(cacheKey);
    if (cached) {
        winRespCache.delete(cacheKey);
        winRespCache.set(cacheKey, cached);
        log('proxyWin respCacheHit vid=' + vid + ' start=' + start);
        return cached;
    }
    const inflight = winRespInflight.get(cacheKey);
    if (inflight) {
        log('proxyWin inflightJoin vid=' + vid + ' start=' + start);
        return await inflight;
    }
    const task = (async function () {
        const si = await stream(String(vid));
        const t0 = nowMs();
        log('proxyWin enter vid=' + vid + ' start=' + start);
        // 预取缓存优先（stream 预热窗 0 / 上一窗服务时预取本窗）；未命中现取并预取下一窗
        const pending = winCacheTake(vid, start);
        const r = pending ? await pending : await range(si.url, start, start + SEG_SIZE - 1);
        let total = r.total;
        if (total <= 0) total = start + r.bytes.length;
        log('proxyWin fetch got=' + r.bytes.length + ' total=' + total + ' cost=' + (nowMs() - t0) + 'ms');
        const prepared = si.key ? await prepareFor(vid, si, total, start === 0 ? r.bytes : null)
            : { header: new Uint8Array(0), samples: [] };
        log('proxyWin prepared cost=' + (nowMs() - t0) + 'ms');
        const decrypted = await decryptBytes(r.bytes, start, si.key, prepared);
        log('proxyWin decrypted len=' + decrypted.length + ' cost=' + (nowMs() - t0) + 'ms');
        try { winPrefetch(vid, si, start + SEG_SIZE); } catch (ignore) { /* ignore */ }
        if (!decrypted.length) return [404, 'text/plain', '', { 'Content-Length': '0' }];
        const realEnd = start + decrypted.length - 1;
        const resp = [206, 'video/mp4', localBytesToB64(decrypted),
            { 'Content-Range': 'bytes ' + start + '-' + realEnd + '/' + total, 'Accept-Ranges': 'bytes' }, 1];
        winRespCache.set(cacheKey, resp);
        while (winRespCache.size > 6) winRespCache.delete(winRespCache.keys().next().value);
        return resp;
    })();
    winRespInflight.set(cacheKey, task);
    try {
        return await task;
    } finally {
        winRespInflight.delete(cacheKey);
    }
}

async function proxyDanmu(params) {
    const vid = params.vid;
    if (!vid || !/^\d+$/.test(String(vid))) {
        log('proxy danmu invalid vid=' + vid);
        return null;
    }
    try {
        const series = dmVidSeries[String(vid)] || '';
        const xml = await dmFetchXml(String(vid), series);
        return [200, 'text/xml;charset=utf-8', xml, {}];
    } catch (e) {
        log('proxy danmu FAIL vid=' + vid + ' : ' + (e && e.message || e));
        return [500, 'text/plain', '', { 'Content-Length': '0' }];
    }
}

// ============================ 输出工具 ============================

function pageData(items, page, lastPage, hasMore) {
    const list = [];
    for (let i = 0; i < items.length; i++) {
        list.push({
            vod_id: items[i].id,
            vod_name: items[i].name,
            vod_pic: items[i].cover,
            vod_remarks: items[i].badge,
            vod_actor: items[i].tags,
            vod_content: items[i].intro,
        });
    }
    return JSON.stringify({
        list: list,
        page: page,
        pagecount: hasMore ? Math.max(page, lastPage) : page,
        limit: PAGE_SIZE,
        total: 0,
    });
}

function parsePage(pg) {
    try { return Math.max(1, parseInt(String(pg == null ? '1' : pg).trim(), 10) || 1); } catch (e) { return 1; }
}

// ============================ 影视类型分类筛选（官网 selectorList 固化） ============================

const TYPE_FILTERS = [
    ['real-drama', '真人剧热播榜',
        '爱情|romance', '年代|period', '逆袭|comeback', '传奇|legend', '成长|growth', '家庭|family',
        '家族|clan', '萌宝|cute-kids', '悬疑|suspense', '惊悚|thriller', '恐怖|horror', '志怪|supernatural',
        '古装|costume', '玄幻|fantasy', '奇幻|wonder', '都市|urban', '青春|youth', '喜剧|comedy',
        '科幻|sci-fi', '灾难|disaster', '动作冒险|action-adventure', '战争|war', '综艺|variety', '剧情|drama'],
    ['comic-drama', '漫剧热播榜',
        '脑洞|creative', '玄幻|fantasy', '剧情|drama', '末世|apocalypse', '豪门|wealthy-family',
        '奇幻|wonder', '科幻|sci-fi', '冒险|adventure'],
    ['ai-drama', 'AI剧热播榜',
        '脑洞|creative', '玄幻|fantasy', '剧情|drama', '末世|apocalypse', '豪门|wealthy-family',
        '奇幻|wonder', '科幻|sci-fi', '冒险|adventure'],
];

function isTypeCategory(tid) {
    for (let i = 0; i < TYPE_FILTERS.length; i++) {
        if (TYPE_FILTERS[i][0] === tid) return true;
    }
    return false;
}

// ============================ Spider 协议 ============================

export default {
    init(cfg) {
        log('init');
    },

    home(filter) {
        try {
            const classes = [
                { type_id: 'hot', type_name: '热播榜' },
                { type_id: 'real-drama', type_name: '真人剧热播榜' },
                { type_id: 'comic-drama', type_name: '漫剧热播榜' },
                { type_id: 'ai-drama', type_name: 'AI剧热播榜' },
            ];
            const filters = {};
            for (let i = 0; i < TYPE_FILTERS.length; i++) {
                const def = TYPE_FILTERS[i];
                const values = [{ n: '全部', v: '' }];
                for (let k = 2; k < def.length; k++) {
                    const bar = def[k].indexOf('|');
                    values.push({ n: def[k].substring(0, bar), v: def[k].substring(bar + 1) });
                }
                filters[def[0]] = [{ key: 'cate', name: '分类', value: values }];
            }
            log('home done cats=' + classes.length);
            return JSON.stringify({ class: classes, filters: filters });
        } catch (e) {
            log('home FAIL ' + (e && e.message || e));
            return '';
        }
    },

    async homeVod() {
        try {
            const p = await homePage(1);
            log('homeVod done items=' + p.items.length);
            return pageData(p.items, 1, 1, false);
        } catch (e) {
            log('homeVod FAIL ' + (e && e.message || e));
            return '';
        }
    },

    async category(tid, pg, filter, extend) {
        const page = parsePage(pg);
        const t = String(tid == null ? '' : tid).trim();
        let slug = '';
        try {
            if (extend && typeof extend === 'string') extend = safeParse(extend) || {};
            slug = extend && extend.cate ? String(extend.cate).trim() : '';
        } catch (e) { slug = ''; }
        log('category enter tid=' + t + ' pg=' + page + ' extend=' + JSON.stringify(extend || {}));
        try {
            let p;
            if (t === 'rank') p = await rankPage(page);
            else if (isTypeCategory(t)) p = await typeCategoryPage(t, slug, page);
            else p = await homePage(page);
            log('category done tid=' + t + ' page=' + page + ' items=' + p.items.length + ' more=' + p.hasMore);
            return pageData(p.items, page, p.lastPage, p.hasMore);
        } catch (e) {
            log('category FAIL tid=' + t + ' page=' + page + ' : ' + (e && e.message || e));
            return pageData([], page, page, false);
        }
    },

    async search(wd, quick, pg) {
        const page = parsePage(pg);
        const keyword = String(wd == null ? '' : wd).trim();
        log('search enter kw=[' + keyword + '] page=' + page);
        if (!keyword || keyword.length > 80) return pageData([], page, page, false);
        // ① App 端搜索（bookapi/search/tab，全量索引）
        try {
            const p = await appSearchPage(keyword, page);
            if (p.items.length) {
                log('search done(app) kw=[' + keyword + '] items=' + p.items.length);
                return pageData(p.items, page, p.lastPage, p.hasMore);
            }
            log('app search 空结果 kw=[' + keyword + '] → 官网 Web 兜底');
        } catch (t) {
            log('app search FAIL kw=[' + keyword + '] → 官网 Web 兜底 : ' + (t && t.message || t));
        }
        // ② 官网 JSON 接口兜底（有频控、索引残缺，降级通道）
        try {
            const p = await searchPage(keyword, page);
            return pageData(p.items, page, p.lastPage, p.hasMore);
        } catch (e) {
            log('search FAIL kw=[' + keyword + '] : ' + (e && e.message || e));
            return pageData([], page, page, false);
        }
    },

    async detail(id) {
        const t0 = nowMs();
        try {
            const sid = String(id);
            log('detail enter id=' + sid);
            // 2026-11-27~11-28 蓝图现状：网页详情 vid_list 缩水且 v1_ 前缀，App 目录接口
            // 是唯一完整分集来源；book_info 提供剧名/封面/简介。
            const dir = await appDirectory(sid);
            let vids = dir.vids.slice();
            if (vids.length) log('detail vids from appDirectory n=' + vids.length);
            let sd = null; // 网页兜底元数据（book_info 缺失时用）
            try {
                const h5 = await h5Album(sid);
                sd = h5.sd;
                if (!vids.length) {
                    for (let i = 0; i < h5.vids.length; i++) {
                        const v = String(h5.vids[i] == null ? '' : h5.vids[i]);
                        if (v) vids.push(v);
                    }
                }
            } catch (t) {
                log('h5Album FAIL id=' + sid + '（元数据兜底跳过）: ' + (t && t.message || t));
            }
            // 官网 SSR 兜底（11-28 起常 404/500 空壳，异常不得阻断分集主路）
            if (!sd && !vids.length) {
                try {
                    const data = await router(SITE + '/detail?series_id=' + sid);
                    sd = seriesDetailOf(data);
                    if (sd) {
                        vids = vidsOf(sd);
                        if (!vids.length && sd.episodeVids) {
                            const ev = sd.episodeVids;
                            for (let i = 0; i < ev.length; i++) {
                                const v = String(ev[i] == null ? '' : ev[i]);
                                if (v) vids.push(v);
                            }
                        }
                    }
                } catch (t) {
                    log('官网 SSR 兜底 FAIL id=' + sid + ' : ' + (t && t.message || t));
                }
            }
            if (!vids.length) throw new Error('vid_list missing（appDirectory/H5/官网全部失败）');

            // 元数据：book_info 优先（App 目录接口）→ 网页 sd → 占位
            const book = dir.book;
            let name = book ? String(book.book_name == null ? '' : book.book_name) : '';
            let cover = book ? String(book.thumb_url == null ? '' : book.thumb_url) : '';
            let intro = book ? String(book.book_abstract_v2 == null ? (book.abstract == null ? '' : book.abstract) : book.book_abstract_v2) : '';
            if (!name && sd) name = String(sd.series_title == null ? (sd.series_name == null ? (sd.title == null ? '' : sd.title) : sd.series_name) : sd.series_title);
            if (!cover && sd) cover = String(sd.series_cover == null ? '' : sd.series_cover);
            if (!intro && sd) intro = String(sd.series_intro == null ? '' : sd.series_intro);
            if (!name) name = '红果短剧 ' + sid;
            const badge = '全 ' + vids.length + ' 集';

            const play = [];
            for (let i = 0; i < vids.length; i++) {
                // 分集 id 必须是纯数字 vid：壳会把 vod_play_url 里的 id 原样传给 play()
                play.push('第' + ('0' + (i + 1)).slice(-2) + '集$' + vids[i]);
                dmVidSeries[vids[i]] = sid;
            }
            const v = {
                vod_id: sid,
                vod_name: name,
                vod_pic: cover,
                vod_content: intro,
                vod_remarks: badge,
                type_id: 'hot',
                type_name: '短剧',
                vod_play_from: '青果短剧',
                vod_play_url: play.join('#'),
            };
            log('detail done id=' + sid + ' name=' + name + ' vids=' + vids.length
                + ' cost=' + (nowMs() - t0) + 'ms');
            return JSON.stringify({ code: 1, list: [v] });
        } catch (e) {
            log('detail FAIL id=' + id + ' : ' + (e && e.message || e));
            return '';
        }
    },

    async play(flag, id, vipFlags) {
        const t0 = nowMs();
        try {
            // play 即 await stream()（缓存命中复用 / MISS 全新取流+prepare 预热）：
            // 播放器连上代理时首窗命中 winCache，避免取流+预热叠加超 45s 引擎预算
            const vid = String(id);
            await stream(vid);
            log('play id=' + vid + ' cost=' + (nowMs() - t0) + 'ms');
            return JSON.stringify({
                parse: 0,
                playUrl: '',
                header: {},
                flag: flag || '青果短剧',
                url: 'proxy://do=play&siteKey=' + SITE_KEY + '&vid=' + vid,
                danmaku: dmProxyUrl(vid),
            });
        } catch (e) {
            log('play FAIL id=' + id + ' : ' + (e && e.message || e));
            return JSON.stringify({
                msg: '获取播放数据失败：' + (e && e.message || e),
                flag: flag || '青果短剧',
                url: '',
                parse: 0,
            });
        }
    },

    async proxy(params) {
        try {
            if (params.do === 'danmu') return await proxyDanmu(params);
            if (params.do !== 'play') return null;
            return await proxyPlay(params);
        } catch (e) {
            log('proxy FAIL vid=' + params.vid + ' : ' + (e && e.message || e));
            return [500, 'text/plain', '', { 'Content-Length': '0' }];
        }
    },
};
