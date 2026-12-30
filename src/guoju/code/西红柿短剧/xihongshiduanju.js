/**
 * 西红柿短剧 QuickJS 接口源（全新实现，2026-12-17）
 *
 * 蓝图：code/demo/西红柿短剧/src/com/github/catvod/spider/Xihongshiduanju.java（真机验证版 1:1）。
 * 旧 code/西红柿短剧back/ 明令禁止参考（已废弃）。
 * 签名栈：./xhs_sign.js（纯 JS 从零实现，golden.mjs 标准向量 + Java 探针 + 青果同源栈对拍）。
 * 运行时：gjc_engine QuickJsSpiderEngine —— 宿主注入 req/local/getProxy/console；
 *   req 恒返回 Promise，opts={method,headers,bodyB64,postType,timeout,buffer}；
 *   buffer=2 时 res.content=base64；local.get/set/delete(key,sub)；proxy 返回
 *   [status,contentType,base64Body,headers,isBinary]。
 *
 * 数据面（全部走 demo 已实测打通的签名接口，novelapp aid=1967）：
 *  - 设备：log.snssdk.com 匿名注册（ttEncrypt=gzip(注册JSON)），local 持久化复用；
 *  - 搜索/分类：search/tab/v（65132 口径 551 Argus 签名 GET），伪分类=关键词；
 *  - 详情：video_detail/v1（novelread 8662 71332 签名 POST）全量剧集，目录 all_items 兜底；
 *  - 取流：形态轮换 current-v5 → preload-v5 → v1-argus（demo 2026-11-28 口径），
 *    spade CENC 档走本地代理解密（prepare/decryptBytes 与红果蓝本同构）；
 *  - 弹幕：番茄小说评论弹幕接口（aid=8662），四件套签名，B 站 XML 回吐。
 * 模块划分：本文件=业务链路；xhs_sign.js=纯算法（无 lib 依赖，gzip 用存储块）。
 */

import * as S from './xhs_sign.js';

const {
    bytesToHex, bytesToB64, b64ToBytes, utf8ToBytes, bytesToUtf8,
    randomBytes, uuid4, md5Hex, md5HexUpper, aesCtrDecrypt, gzipStore,
    pyEnc, rnd, nowMs,
    branchOfV5, heliosV5, medusaV5, playerHeaders,
    deriveKey, ttEncrypt,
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

const SEARCH_API = 'https://api5-normal-lf.fqnovel.com/reading/bookapi/search/tab/v/';
const DETAIL_API = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/';
const STREAM_API = 'https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/';
const REG_API = 'https://log.snssdk.com/service/2/device_register/';
const PLAY_REG_URL = 'https://log5-applog-lf.fqnovel.com/service/2/device_register/';
const V5_CURRENT_URL = 'https://reading.snssdk.com/novel/player/video_model/v1/';
const V5_DIRECTORY_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/';
const V5_PRELOAD_URL = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
const DM_COMMENT_HOST = 'https://api5-normal-sinfonlineb.fqnovel.com';

const SEARCH_UA = 'com.dragon.read/65132 (Linux; U; Android 10; zh_CN; MI 12; Build/MMB29M; '
    + 'Cronet/TTNetVersion:9ac8d95c 2024-11-25 QuicVersion:3f326df4 2024-11-14)';
const DETAIL_UA = 'com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002;tt-ok/3.12.13.20)';
const STREAM_UA = 'com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002; tt-ok/3.12.13.20)';
const V5_UA = 'com.dragon.read/7727526 (Linux; U; Android 13; zh_CN; MI 12; Build/SKQ1.211006.001;tt-ok/3.12.13.20)';
const DM_UA = 'com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; '
    + 'Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';

/** 伪分类关键词（type_id 即搜索词）。 */
const CATS = ['热播', '逆袭', '战神', '甜宠', '虐恋', '重生', '穿越', '赘婿',
    '神豪', '萌宝', '都市', '古装', '玄幻', '悬疑', '复仇'];

const SITE_KEY = 'xihongshiduanju';
const PAGE_SIZE = 20;
const SEG_SIZE = 1048576;      // proxy 分段 1MB
const HEADER_HINT = 8388608;   // moov 头部兜底抓取 8MB
const STREAM_TTL = 30 * 60 * 1000; // 取流数据 expire_time 约 28~54 分钟

// 弹幕窗口参数（Java DM_* 同值）
const DM_WINDOW_MS = 30000;
const DM_COUNT = 90;
const DM_MAX_WINDOWS = 40;
const DM_THROTTLE_MS = 300;

/** local 持久化 key（Java SharedPreferences "xhs_duanju"）。 */
const LKEY_DEVICE = 'xhs_duanju_device_v1';
const LKEY_PLAY_DEVICE = 'xhs_play_device_8662_v1';

// ============================ 宿主工具 ============================

function log(msg) {
    try { console.log('[西红柿短剧] ' + msg); } catch (e) { /* ignore */ }
}

function safeParse(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
}

/**
 * JSON 解析（API 响应专用）：字符串字面量外的 ≥16 位裸数字加引号再 parse，防 IEEE754 精度丢失。
 * 实测教训：series_id=7712098228769918014 被 JSON.parse 舍入成 …9918000，详情接口拿到错 id
 * → 101000/101104（该书不存在）。tokenizer 式扫描跳过字符串字面量（含 \" 转义——响应内嵌
 * recommend_info/category_schema 等转义 JSON，正则替换会在其中插入裸引号破坏外层结构）。
 */
function bigNumQuote(text) {
    let out = '';
    let i = 0;
    const n = text.length;
    while (i < n) {
        const c = text[i];
        if (c === '"') {
            let j = i + 1;
            while (j < n) {
                if (text[j] === '\\') { j += 2; continue; }
                if (text[j] === '"') break;
                j++;
            }
            out += text.substring(i, Math.min(j + 1, n));
            i = j + 1;
        } else if (c === '-' || (c >= '0' && c <= '9')) {
            let j = c === '-' ? i + 1 : i;
            while (j < n && text[j] >= '0' && text[j] <= '9') j++;
            const digits = text.substring(i, j);
            out += digits.length - (digits[0] === '-' ? 1 : 0) >= 16 ? '"' + digits + '"' : digits;
            i = j;
        } else {
            out += c;
            i++;
        }
    }
    return out;
}

function safeParseBig(text) {
    if (text == null) return null;
    let t = String(text);
    try {
        if (/\d{16,}/.test(t)) t = bigNumQuote(t);
        return JSON.parse(t);
    } catch (e) {
        return safeParse(text);
    }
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

/** encodeQuery（v5 抖动用；java URLEncoder 口径：空格→%20、~ 保留）。 */
function encQuery(pairs) {
    const keys = Object.keys(pairs);
    const parts = [];
    for (let i = 0; i < keys.length; i++) {
        parts.push(pyEnc(keys[i]) + '=' + pyEnc(String(pairs[keys[i]])));
    }
    return parts.join('&');
}

/** 关键词编码（java URLEncoder + 空格→%20）。 */
function enc(v) { return pyEnc(v); }

/**
 * HTTP 文本请求（Java text() 同构）：timeout 30s。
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
    if (!opts.headers['User-Agent']) opts.headers['User-Agent'] = SEARCH_UA;
    if (!opts.headers['Accept-Language']) opts.headers['Accept-Language'] = 'zh-CN,zh;q=0.9';
    if (body && body.length) {
        opts.bodyB64 = localBytesToB64(body);
        if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const res = await req(url, opts);
    const content = res && res.content;
    log('http ' + opts.method + ' ' + url.substring(0, Math.min(120, url.length))
        + ' len=' + (content ? content.length : 0) + ' cost=' + (nowMs() - t0) + 'ms');
    return content == null ? '' : String(content);
}

// ============================ 设备注册（Java registerDevice 1:1，novelapp 1967） ============================

let deviceProfile = null;

function profileLoad() {
    if (deviceProfile) return deviceProfile;
    const raw = localGet(LKEY_DEVICE);
    if (raw) {
        const j = safeParse(raw);
        // device_id 必须非 0（注册被拒返回 0 时不可复用坏存档）
        if (j && /^[1-9]\d*$/.test(String(j.device_id || '')) && String(j.cdid || '')) {
            deviceProfile = j;
        }
    }
    return deviceProfile;
}

function profileSave() {
    if (deviceProfile) localSet(LKEY_DEVICE, JSON.stringify(deviceProfile));
}

/** 注册请求体：ttEncrypt(gzip(JSON))，字段顺序/类型严格照抄 Java（novelapp 65132 口径）。 */
function registerPayload(nowMs_) {
    const uuid = uuid4();
    const openudid = bytesToHex(randomBytes(8));
    let mac = '';
    for (let i = 0; i < 6; i++) {
        if (i > 0) mac += ':';
        const v = Math.floor(rnd() * 255);
        mac += (v < 16 ? '0' : '') + v.toString(16).toUpperCase();
    }
    // 手拼 JSON：顺序照抄 Java header.put 次序；类型按 put 实参（串/数）
    const header = '{"display_name":"番茄小说",'
        + '"update_version_code":"65132",'
        + '"manifest_version_code":"65132",'
        + '"aid":1967,'
        + '"channel":"xiaomi_1967_64",'
        + '"package":"com.dragon.read",'
        + '"app_version":"6.5.1.32",'
        + '"version_code":"65132",'
        + '"sdk_version":"v04.04.05-ov-android",'
        + '"sdk_target_version":29,'
        + '"os":"Android",'
        + '"os_version":"10",'
        + '"os_api":"29",'
        + '"device_model":"MI 12",'
        + '"device_brand":"Xiaomi",'
        + '"device_manufacturer":"Google",'
        + '"device_category":"phone",'
        + '"cpu_abi":"arm64-v8a",'
        + '"release_build":"' + uuid4() + '",'
        + '"density_dpi":"560",'
        + '"display_density":"mdpi",'
        + '"resolution":"1440x2392",'
        + '"language":"zh",'
        + '"mac":"' + mac + '",'
        + '"timezone":8,'
        + '"access":"wifi",'
        + '"not_request_sender":0,'
        + '"carrier":"CHINA MOBILE",'
        + '"mcc_mnc":"46007",'
        + '"rom":"EMUI-' + uuid4().replace(/-/g, '').substring(0, 13) + '",'
        + '"rom_version":"' + uuid4().replace(/-/g, '').substring(0, 2) + '",'
        + '"sig_hash":"' + md5Hex(uuid4()) + '",'
        + '"openudid":"' + openudid + '",'
        + '"clientudid":"' + uuid4() + '",'
        + '"sim_serial_number":[],'
        + '"region":"CN",'
        + '"tz_name":"Asia/Shanghai",'
        + '"tz_offset":28800,'
        + '"sim_region":"cn"'
        + '}';
    const json = '{"magic_tag":"ss_app_log","header":' + header + ',"_gen_time":' + nowMs_ + '}';
    return { body: ttEncrypt(gzipStore(utf8ToBytes(json))), cdid: uuid, openudid: openudid };
}

/** 匿名注册设备（Java registerDevice 1:1：x-ss-stub=md5(body)大写）。 */
async function registerDeviceFull() {
    const now = nowMs();
    const pk = registerPayload(now);
    const q = 'tt_data=a&os_api=29&device_type=MI%2012&ssmix=a&manifest_version_code=65132&dpi=560'
        + '&version_name=6.5.1.32&ts=' + Math.floor(now / 1000) + '&cpu_support64=true&app_type=normal&appTheme=light&ac=wifi'
        + '&host_abi=arm64-v8a&update_version_code=65132&channel=xiaomi_1967_64&_rticket=' + now
        + '&device_platform=android&version_code=65132&cdid=' + pk.cdid + '&os=android&is_android_pad=0'
        + '&openudid=' + pk.openudid + '&package=com.dragon.read&resolution=1440*2392&os_version=10&language=zh'
        + '&device_brand=Xiaomi&need_personal_recommend=1&aid=1967&minor_status=0&app_name=novel'
        + '&mcc_mnc=46007';
    const headers = {
        'User-Agent': SEARCH_UA,
        'Content-Type': 'application/octet-stream;tt-data=a',
        'Connection': 'Keep-Alive',
        'x-tt-request-tag': 't=0;n=1',
        'log-encode-type': 'gzip',
        'x-ss-req-ticket': String(now),
        'sdk-version': '2',
        'passport-sdk-version': '65132',
        'x-vc-bdturing-sdk-version': '3.7.4.cn',
        'x-ss-stub': md5HexUpper(pk.body),
        'Accept-Encoding': 'identity',
    };
    const res = await req(REG_API + '?' + q, { method: 'post', headers: headers, bodyB64: localBytesToB64(pk.body), timeout: 20000 });
    const resp = res && res.content ? String(res.content) : '';
    if (resp.length < 300) log('registerDevice resp body: ' + resp.substring(0, 300));
    const json = safeParseBig(resp);
    if (!json) throw new Error('注册响应非 JSON');
    const deviceId = String(json.device_id_str == null ? (json.device_id == null ? '' : json.device_id) : json.device_id_str);
    const installId = String(json.install_id_str == null ? (json.install_id == null ? '' : json.install_id) : json.install_id_str);
    if (!deviceId || deviceId === '0') throw new Error('注册被拒 device_id=' + deviceId);
    const profile = { device_id: deviceId, install_id: installId, cdid: pk.cdid, openudid: pk.openudid };
    deviceProfile = profile;
    profileSave();
    log('registerDevice done device_id=' + deviceId + ' install_id=' + installId);
    return profile;
}

/**
 * 设备软拒（取流持续 200 空响应）自愈：清存档后重新注册匿名设备并持久化。
 * 对齐 demo rotateDevice（tsukiyo PR#30 思路）。
 */
async function rotateDevice() {
    deviceProfile = null;
    localDelete(LKEY_DEVICE);
    try {
        await registerDeviceFull();
        log('rotateDevice 已重注册 device_id=' + deviceProfile.device_id);
    } catch (e) {
        log('rotateDevice FAIL: ' + (e && e.message || e));
    }
}

/** App 设备身份：进程缓存 + local 持久化。 */
async function appDevice() {
    const cached = profileLoad();
    if (cached) return cached;
    await registerDeviceFull();
    const p = profileLoad();
    if (!p) throw new Error('无可用设备身份');
    return p;
}

// ============================ 播放设备注册（novelread 8662，蓝图 DeviceRegister/MobilePlayback 口径） ============================
// 说明：搜索/详情保留原 aid=1967 身份；播放取流、目录与 video_model 均按蓝图使用 aid=8662 注册设备。

let playDeviceProfile = null;

function playRegisterPayload(now) {
    const uuid = uuid4();
    const openudid = uuid.replace(/-/g, '').substring(0, 16);
    const mac = '0' + Math.floor(rnd() * 10) + ':' + Math.floor(rnd() * 10) + ':' + Math.floor(rnd() * 10)
        + ':0:0:0';
    const header = '{'
        + '"display_name":"GTNEO6",'
        + '"update_version_code":"71332",'
        + '"manifest_version_code":"71332",'
        + '"app_version_minor":"",'
        + '"cpu_abi":"arm64-v8a",'
        + '"version_code":"71332",'
        + '"os":"android",'
        + '"channel":"update_64",'
        + '"device_type":"25053RT47C",'
        + '"os_version":"16",'
        + '"os_api":"36",'
        + '"version_name":"7.1.3.32",'
        + '"device_model":"25053RT47C",'
        + '"resolution":"1280*2772",'
        + '"dpi":520,'
        + '"device_brand":"Redmi",'
        + '"language":"zh",'
        + '"os_api_level":"36",'
        + '"aid":"8662",'
        + '"package":"com.phoenix.read",'
        + '"app_name":"novelread",'
        + '"app_version":"7.1.3.32",'
        + '"is_android_pad":"0",'
        + '"timezone":8,'
        + '"access":"wifi",'
        + '"openudid":"' + openudid + '",'
        + '"clientudid":"' + uuid4() + '",'
        + '"cdid":"' + uuid + '",'
        + '"region":"CN",'
        + '"tz_name":"Asia/Shanghai",'
        + '"tz_offset":28800,'
        + '"sim_region":"cn"'
        + '}';
    const json = '{"magic_tag":"ss_app_log","header":' + header + ',"_gen_time":' + now + '}';
    return { body: ttEncrypt(gzipStore(utf8ToBytes(json))), cdid: uuid, openudid: openudid };
}

async function registerPlayDevice() {
    const now = nowMs();
    const pk = playRegisterPayload(now);
    const q = 'tt_data=a&os_api=36&device_type=25053RT47C&ssmix=a&manifest_version_code=71332&dpi=520'
        + '&version_name=7.1.3.32&ts=' + Math.floor(now / 1000) + '&cpu_support64=true&app_type=normal'
        + '&ac=wifi&host_abi=arm64-v8a&update_version_code=71332&channel=update_64&_rticket=' + now
        + '&device_platform=android&version_code=71332&cdid=' + pk.cdid + '&os=android&is_android_pad=0'
        + '&openudid=' + pk.openudid + '&package=com.phoenix.read&resolution=1280*2772&os_version=16&language=zh'
        + '&device_brand=Redmi&need_personal_recommend=1&aid=8662&minor_status=0&app_name=novelread';
    const headers = {
        'User-Agent': 'com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3;tt-ok/3.12.13.20)',
        'Content-Type': 'application/octet-stream;tt-data=a',
        'log-encode-type': 'gzip',
        'x-ss-stub': md5HexUpper(pk.body),
        'x-ss-req-ticket': String(now),
        'sdk-version': '2',
        'Accept-Encoding': 'identity',
    };
    const res = await req(PLAY_REG_URL + '?' + q, { method: 'post', headers: headers, bodyB64: localBytesToB64(pk.body), timeout: 20000 });
    const resp = res && res.content ? String(res.content) : '';
    const json = safeParseBig(resp);
    if (!json) throw new Error('playDevice 注册响应非 JSON len=' + resp.length);
    const deviceId = String(json.device_id_str == null ? (json.device_id == null ? '' : json.device_id) : json.device_id_str);
    const installId = String(json.install_id_str == null ? (json.install_id == null ? '' : json.install_id) : json.install_id_str);
    if (!deviceId || deviceId === '0') throw new Error('playDevice 注册被拒 device_id=' + deviceId);
    playDeviceProfile = { device_id: deviceId, install_id: installId, cdid: pk.cdid, openudid: pk.openudid };
    try { localSet(LKEY_PLAY_DEVICE, JSON.stringify(playDeviceProfile)); } catch (e) { }
    log('playDevice register done device_id=' + deviceId + ' install_id=' + installId);
    return playDeviceProfile;
}

async function playDevice(forceRegister) {
    if (playDeviceProfile && playDeviceProfile.device_id) return playDeviceProfile;
    if (!forceRegister) {
        try {
            const saved = localGet(LKEY_PLAY_DEVICE);
            if (saved) {
                const p = JSON.parse(saved);
                if (p && p.device_id && p.device_id !== '0') { playDeviceProfile = p; return p; }
            }
        } catch (e) { }
    }
    return await registerPlayDevice();
}

async function rotatePlayDevice() {
    playDeviceProfile = null;
    try { localDelete(LKEY_PLAY_DEVICE); } catch (e) { }
    try { await registerPlayDevice(); } catch (e) { log('rotatePlayDevice 失败: ' + (e && e.message || e)); }
}

// ============================ 查询参数集（蓝图 1:1，键序即发送序） ============================

/** v5 播放参数集（对齐蓝图 preloadModel：novelread 8662 74532 / update_64 / 25053RT47C）。 */
function playbackValuesV5(dev) {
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
        'cdid': dev.cdid,
        'device_id': dev.device_id,
    };
}

function playbackValuesV5Current(dev) {
    const vals = playbackValuesV5(dev);
    vals.version_code = '74732';
    vals.version_name = '7.4.7.32';
    vals.update_version_code = '74732';
    vals.manifest_version_code = '74732';
    return vals;
}

/**
 * v5 票据抖动（branchOfV5 命中即用）：offset 限制在同秒内（ticket/1000 恒等于 ts，
 * 否则 medusaV5 按头里的 khronos 重算分支会漂移：实测 12≠15 触发 hashF13v5 抛错）。
 * 返回 {query, ticket, ts}。
 */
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

/**
 * v5 播放签名头（mobileV5 retainAll 口径 1:1）：仅 x-khronos/x-helios/x-medusa 三件套；
 * ts 必须与抖动分支校验同一秒（跨秒会判无效签名）；UA 由调用方设置。
 */
function playbackHeadersV5(url, body, ts, values) {
    const headers = {
        'x-khronos': String(ts),
        'x-helios': heliosV5(ts, String(values.aid || '1967')),
        'x-medusa': medusaV5(url, body, ts, values),
    };
    if (body && body.length) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['x-ss-stub'] = md5HexUpper(body);
    }
    return headers;
}

// ============================ 搜索（551 签名 GET；Java searchQuery/parseSearch 1:1） ============================

/** 搜索 query（probe common_q 顺序 1:1，签名绑定 query 字节序，勿调整顺序）。 */
function searchQuery(keyword, page, dev) {
    return 'iid=' + dev.install_id
        + '&device_id=' + dev.device_id
        + '&ac=wifi&channel=xiaomi_1967_64&aid=1967&app_name=novelapp'
        + '&version_code=65132&version_name=6.5.1.32&device_platform=android&os=android&ssmix=a'
        + '&device_type=FRD-AL10&device_brand=honor&language=zh&os_api=28&os_version=9'
        + '&manifest_version_code=65132&resolution=1080*1920&dpi=480&update_version_code=65132'
        + '&cdid=' + dev.cdid
        + '&query=' + enc(keyword)
        + '&offset=' + ((page - 1) * PAGE_SIZE)
        + '&count=' + PAGE_SIZE
        + '&search_source=0';
}

function valid(id, title) {
    return /^[0-9]{1,30}$/.test(String(id || '')) && String(title || '').trim().length > 0;
}

/** video_data 条目 → Series（短剧卡片字段：series_id/video_detail{series_*}）。 */
function cardOf(vd) {
    let d = vd && vd.video_detail && typeof vd.video_detail === 'object' ? vd.video_detail : vd;
    const id = String(d.series_id == null ? (vd.series_id == null ? '' : vd.series_id) : d.series_id);
    let name = String(d.series_title == null ? (d.title == null ? '' : d.title) : d.series_title);
    const count = d.episode_cnt == null ? (vd.episode_cnt == null ? 0 : vd.episode_cnt) : d.episode_cnt;
    let badge = String(d.episode_right_text == null ? '' : d.episode_right_text);
    if (!badge && count > 0) badge = '全' + count + '集';
    const play = d.series_play_cnt == null ? (vd.play_cnt == null ? 0 : vd.play_cnt) : d.series_play_cnt;
    if (play > 0 && !badge) badge = play > 100000000 ? '播放过亿' : Math.floor(play / 10000) + '万播放';
    const cover = String(d.series_cover == null ? (vd.cover == null ? '' : vd.cover) : d.series_cover);
    const intro = String(d.series_intro == null ? (vd.video_desc == null ? '' : vd.video_desc) : d.series_intro);
    if (!valid(id, name)) return null;
    return { id: id, name: name.trim(), cover: cover, intro: intro, badge: badge, tags: '' };
}

/** 搜索响应 → Series 列表（search_tabs[].data[].video_data[] + novel_aggregation_card_items）。 */
function parseSearch(resp) {
    const out = [];
    const j = safeParseBig(resp);
    if (!j) {
        log('parseSearch: 非 JSON 响应');
        return out;
    }
    const tabs = j.search_tabs;
    if (!tabs) {
        log('parseSearch: search_tabs missing');
        return out;
    }
    for (let t = 0; t < tabs.length; t++) {
        const tab = tabs[t];
        if (!tab || typeof tab !== 'object') continue;
        const cells = tab.data;
        if (!cells) continue;
        for (let c = 0; c < cells.length; c++) {
            const cell = cells[c];
            if (!cell || typeof cell !== 'object') continue;
            const vds = cell.video_data;
            if (vds) {
                for (let v = 0; v < vds.length; v++) {
                    if (!vds[v]) continue;
                    const s = cardOf(vds[v]);
                    if (s) out.push(s);
                }
            }
            const aggs = cell.novel_aggregation_card_items;
            if (aggs) {
                for (let a = 0; a < aggs.length; a++) {
                    const item = aggs[a];
                    if (!item || !item.video_data) continue;
                    const s = cardOf(item.video_data);
                    if (s) out.push(s);
                }
            }
        }
    }
    // series_id 去重
    const distinct = [];
    for (const s of out) {
        let dup = false;
        for (const d of distinct) { if (d.id === s.id) { dup = true; break; } }
        if (!dup) distinct.push(s);
    }
    return distinct;
}

/** App 端搜索一页（551 签名 GET；失败上抛由调用方兜底）。 */
async function appSearchPage(keyword, page) {
    const dev = await appDevice();
    const query = searchQuery(keyword, page, dev);
    const headers = {
        'User-Agent': SEARCH_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    const sig = playerHeaders(query, null, Math.floor(nowMs() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const resp = await text(SEARCH_API + '?' + query, 'GET', null, headers);
    const items = parseSearch(resp);
    log('appSearchPage kw=[' + keyword + '] page=' + page + ' items=' + items.length);
    return items;
}

// ============================ 详情（签名 POST 全量剧集 + 目录兜底；Java detailAll 1:1） ============================

/** 详情 query（novelread 8662 71332 保序）。 */
function detailQuery(dev) {
    return 'iid=' + dev.install_id
        + '&device_id=' + dev.device_id
        + '&ac=wifi&channel=update_64&aid=8662&app_name=novelread'
        + '&version_code=71332&version_name=7.1.3.32&device_platform=android&os=android&ssmix=a'
        + '&device_type=25053RT47C&device_brand=Redmi&language=zh&os_api=36&os_version=16'
        + '&manifest_version_code=71332&resolution=1280*2772&dpi=520&update_version_code=71332'
        + '&host_abi=arm64-v8a&dragon_device_type=phone&pv_player=71332&compliance_status=0'
        + '&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0';
}

/** video_detail：返回 {eps:[{vid,vid_index,title}], vd:video_data顶层}，eps 按 vid_index 升序。 */
async function detailAll(seriesId) {
    const dev = await appDevice();
    const query = detailQuery(dev);
    // 手拼保序（Java bodyObj.put 次序）
    const body = utf8ToBytes('{"series_id":"' + seriesId + '","biz_param":'
        + '{"device_level":3,"need_all_video_definition":true,"need_mp4_align":false,'
        + '"source":5,"use_os_player":false,"video_id_type":1}}');
    const headers = {
        'User-Agent': DETAIL_UA,
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'Content-Type': 'application/json',
        'x-xs-from-web': '0',
        'sdk-version': '2',
        'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    const sig = playerHeaders(query, body, Math.floor(nowMs() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const resp = await text(DETAIL_API + '?' + query, 'POST', body, headers);
    if (resp.length < 400) log('detailAll raw: ' + resp);
    const j = safeParseBig(resp);
    if (!j) throw new Error('详情响应非 JSON');
    if ((j.code == null ? -1 : j.code) !== 0) {
        throw new Error('detail code=' + (j.code == null ? '?' : j.code) + ' ' + String(j.message || ''));
    }
    const data = j.data;
    const vd = data && data.video_data ? data.video_data : null;
    const list = vd ? vd.video_list : null;
    const eps = [];
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const ep = list[i];
            if (ep && /^\d+$/.test(String(ep.vid || ''))) eps.push(ep);
        }
    }
    // vid_index 升序
    eps.sort(function (a, b) {
        const ai = a.vid_index == null ? 0 : Number(a.vid_index);
        const bi = b.vid_index == null ? 0 : Number(b.vid_index);
        return ai - bi;
    });
    log('detailAll sid=' + seriesId + ' eps=' + eps.length
        + ' title=' + (vd ? String(vd.series_title || '') : '?'));
    return { eps: eps, vd: vd || {} };
}

/**
 * App 目录接口分集兜底（Java appDirectoryVids 1:1）：
 * GET /reading/bookapi/directory/all_items/v/?book_id=<series_id>，novelread 8662/74532
 * 参数集 + v5 签名（无 body GET，helios aid 用 values 里的 8662）。
 * 返回 {vids:[...], book:book_info|null}；失败返回空列表。
 */
async function appDirectoryVids(seriesId) {
    const out = { vids: [], book: null };
    try {
        const dev = await playDevice(false);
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
            'cdid': dev.cdid,
            'device_id': dev.device_id,
            'book_id': seriesId,
        };
        // v5 medusa 的 hashF13 分支校验必须 =12：与播放形态同款走 _rticket 抖动
        const ts = Math.floor(nowMs() / 1000);
        const jit = v5Jitter(values, null, ts);
        const url = V5_DIRECTORY_URL + '?' + jit.query;
        const headers = playbackHeadersV5(url, null, jit.ts, values);
        headers['Accept'] = 'application/json';
        const respText = (await text(url, 'GET', null, headers)).trim();
        log('directory respLen=' + respText.length + (respText.length < 400 ? ' raw: ' + respText : ''));
        if (!respText) return out;
        const root = safeParseBig(respText);
        if (!root || (root.code == null ? -1 : root.code) !== 0) return out;
        const data = root.data;
        if (!data) return out;
        const list = data.item_data_list;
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
        out.book = null;
    }
    return out;
}

// ============================ 取流（形态轮换；Java stream/videoModel* 1:1） ============================

const streamCache = {};    // vid → {si, at}
const streamLocks = {};    // vid → in-flight Promise（按 vid 去重）

function cleanUrl(v) {
    return String(v).replace(/\\\//g, '/').replace(/\\u002f/gi, '/')
        .replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
}

/** 档位元信息视图：v5 形态在 video_meta 子对象（旧 v1 在档位顶层）。 */
function metaOf(q) {
    const meta = q && q.video_meta && typeof q.video_meta === 'object' ? q.video_meta : null;
    return meta || q;
}

/** spade_a 密钥：v5 形态在 encrypt_info 子对象（旧 v1 在档位顶层）。 */
function spadeOf(q) {
    let s = String((q && q.spade_a) || '');
    if (!s) {
        const ei = q && q.encrypt_info;
        if (ei) s = String(ei.spade_a || '');
    }
    return s;
}

/** 蓝本 qualityText：档位描述兜底链。 */
function qualityText(q) {
    let v = String(q.quality_desc == null ? '' : q.quality_desc);
    if (!v || v === '0') v = String(q.definition == null ? '' : q.definition);
    if (!v || v === '0') v = String(q.height == null ? 0 : q.height);
    if (!v || v === '0') v = String(q.vheight == null ? 0 : q.vheight);
    if (!v || v === '0') v = String(q.quality == null ? 0 : q.quality);
    if (!v || v === '0') v = String(q.vwidth == null ? 0 : q.vwidth);
    if (!v || v === '0') {
        const gear = String(q.gear_name == null ? '' : q.gear_name);
        return gear || 'HD';
    }
    return v;
}

/** video_model 响应 → 选定档（spade_a 空优先=免解密，bytevc2 排除，vwidth 高分优先）。 */
function pickStream(resp) {
    const j = safeParseBig(resp);
    if (!j) throw new Error('取流响应非 JSON');
    const code = j.code == null ? (j.Code == null ? -1 : j.Code) : j.code;
    if (Number(code) !== 0) throw new Error('stream code=' + code + ' ' + String(j.message || ''));
    const data = j.data;
    if (!data) throw new Error('stream data missing');
    // 结构 A：data[vid].video_model（嵌套）；结构 B：data.video_model 平铺——两者兼容
    let vmRaw = null;
    for (const mk in data) {
        const ent = data[mk];
        if (ent && typeof ent === 'object' && 'video_model' in ent) { vmRaw = ent.video_model; break; }
    }
    if (vmRaw == null) vmRaw = data.video_model;
    if (vmRaw == null) throw new Error('video_model 缺失');
    let vm = vmRaw;
    if (typeof vmRaw === 'string') {
        vm = safeParseBig(vmRaw);
        if (!vm) throw new Error('video_model 字符串解析失败');
    } else if (typeof vmRaw !== 'object') {
        throw new Error('video_model 类型异常');
    }
    const vl = vm.video_list;
    let best = null;
    let bestMeta = null;
    let bestScore = -1;
    let total = 0;
    const scan = (q) => {
        if (!q || typeof q !== 'object') return;
        total++;
        const meta = metaOf(q);
        // 排除 bytevc2/bvc2（壳侧播放器兼容性），其余按宽高分；spade_a 加密档照收（走 CENC 解密）
        const codec = String(meta.codec_type == null ? '' : meta.codec_type);
        if (codec.indexOf('bytevc2') >= 0 || codec.indexOf('bvc2') >= 0) return;
        if (!q.main_url) return;
        const score = (meta.vwidth == null ? 0 : meta.vwidth) * 100
            + Math.floor((meta.bitrate == null ? 0 : meta.bitrate) / 1000);
        if (score > bestScore) {
            bestScore = score;
            best = q;
            bestMeta = meta;
        }
    };
    if (vl && typeof vl === 'object' && !Array.isArray(vl)) {
        for (const k in vl) scan(vl[k]);
    } else if (Array.isArray(vl)) {
        for (let i = 0; i < vl.length; i++) scan(vl[i]);
    }
    if (!best) throw new Error('video_model 无可播放档位');
    // main_url：http 开头直用；否则 URL-safe base64 解码（旧 v1 形态）
    const muRaw = String(best.main_url || '');
    let url;
    if (muRaw.indexOf('http') === 0) {
        url = cleanUrl(muRaw.trim());
    } else {
        url = cleanUrl(bytesToUtf8(localB64ToBytes(muRaw.replace(/-/g, '+').replace(/_/g, '/'))).trim());
    }
    if (url.indexOf('http') !== 0) throw new Error('main_url 解码异常');
    const def = String(qualityText(bestMeta));
    const spade = spadeOf(best);
    log('pickStream 档数=' + total + ' 选=' + def
        + ' vwidth=' + (bestMeta.vwidth == null ? 0 : bestMeta.vwidth)
        + ' codec=' + String(bestMeta.codec_type || '')
        + ' spade=' + (spade ? '有' : '无'));
    const key = spade ? deriveKey(spade) : null;
    return { url: url, key: key, quality: def };
}

/** v5 单集形态 current（2026-11-28 官方当前客户端唯一实测可用形态，首选）。 */
async function videoModelCurrentV5(vid) {
    const dev = await playDevice(false);
    const values = playbackValuesV5Current(dev);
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
    const root = safeParseBig(respText);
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
    const model = typeof raw === 'string' ? safeParseBig(raw) : raw;
    if (!model || !model.video_list || !model.video_list.length) return null;
    return JSON.stringify({ code: 0, data: { video_model: model } });
}

/** v5 preload 播放模型（2026-11-24 形态，兜底）。 */
async function preloadModelV5(vid) {
    const dev = await playDevice(false);
    const values = playbackValuesV5(dev);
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
    if (!respText) return null;
    const root = safeParseBig(respText);
    if (!root || String(root.code) !== '0' || !root.data) return null;
    const rows = root.data.video_model_data || root.data['1004'] || root.data;
    const row = rows[vid];
    if (!row || row.video_model == null) return null;
    const model = typeof row.video_model === 'string' ? safeParseBig(row.video_model) : row.video_model;
    if (!model || !model.video_list || !model.video_list.length) return null;
    return JSON.stringify({ code: 0, data: { video_model: model } });
}

/** 旧 551 Argus 签名 POST video_model/v1（遗留兜底形态）。 */
async function streamV1Argus(vid) {
    const body = utf8ToBytes('{"video_id":"' + vid + '","content_type":1004,"biz_param":'
        + '{"detail_page_version":0,"device_level":3,"disable_digg_stat":false,'
        + '"disable_video_relate_book":false,"from_video_id":"",'
        + '"need_all_video_definition":true,"need_mp4_align":false,"source":4,'
        + '"use_os_player":false,"use_server_dns":false,"video_platform":3}}');
    const dev = await appDevice();
    const query = 'iid=' + dev.install_id
        + '&device_id=' + dev.device_id
        + '&aid=1967&app_name=novelapp&version_code=72132'
        + '&version_name=7.2.1.32&device_platform=android&device_brand=Xiaomi'
        + '&os_version=13&cdid=' + dev.cdid
        + '&_rticket=' + nowMs();
    const headers = {
        'User-Agent': STREAM_UA,
        'Content-Type': 'application/json; charset=utf-8',
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'Accept-Encoding': 'identity',
    };
    const sig = playerHeaders(query, body, Math.floor(nowMs() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const r = (await text(STREAM_API + '?' + query, 'POST', body, headers)).trim();
    log('v1-argus respLen=' + r.length);
    if (!r) return null;
    return r;
}

/**
 * 取流：固定兜底序（current-v5 → preload-v5 → v1-argus）；每形态 2 次、间隔 700ms；
 * 空响应（非异常）判设备软拒 → 重注册自愈一次（demo rotateDevice 语义 + 青果实测口径收紧）。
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
    const hit = streamCache[vid];
    if (hit && nowMs() - hit.at < STREAM_TTL) return hit.si;
    if (streamLocks[vid]) return streamLocks[vid];

    const job = (async () => {
        const t0 = nowMs();
        log('stream begin vid=' + vid);
        let resp = null;
        let usedShape = null;
        let rotated = false;
        const shapes = ['current-v5', 'preload-v5', 'v1-argus'];
        for (let s = 0; s < shapes.length && resp == null; s++) {
            const shape = shapes[s];
            for (let attempt = 1; attempt <= 2 && resp == null; attempt++) {
                if (attempt > 1) sleepBusy(700);
                let threw = false;
                try {
                    if (shape === 'current-v5') resp = await videoModelCurrentV5(vid);
                    else if (shape === 'preload-v5') resp = await preloadModelV5(vid);
                    else resp = await streamV1Argus(vid);
                    if (resp) log(shape + ' OK vid=' + vid);
                } catch (t) {
                    threw = true;
                    log(shape + ' attempt#' + attempt + ' FAIL: ' + (t && t.message || t));
                }
                if (resp == null && !threw && !rotated) {
                    // 仅空响应（不抛异常）判设备软拒：重注册匿名设备自愈一次；
                    // 签名/网络异常不触发（会白白烧一次注册）
                    rotated = true;
                    log(shape + ' attempt#' + attempt + ' 空响应（设备软拒特征）→ 重注册播放设备');
                    await rotatePlayDevice();
                }
            }
            if (resp) usedShape = shape;
        }
        if (!resp) {
            throw new Error('播放接口全部形态失败（current-v5/preload-v5/v1-argus 已轮换）');
        }
        log('stream shape=' + usedShape);
        const si = pickStream(resp);
        streamCache[vid] = { si: si, at: nowMs() };

        // prepare 预热 + 首窗就绪：MP4 索引解析真机 ~20s，提前到 stream 阶段 await
        //（play 总耗时 < 45s 源超时）；预热后窗 0 字节放回缓存
        try {
            const tw = nowMs();
            winPrefetch(vid, si, 0);
            if (si.key) {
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
        log('stream done vid=' + vid + ' quality=' + si.quality
            + ' key=' + (si.key ? 'spade' : 'none') + ' cost=' + (nowMs() - t0) + 'ms');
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
            'User-Agent': STREAM_UA,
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

// ============================ MP4/CENC（Java prepare/decryptBytes 1:1） ============================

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
    // ftyp 之后紧跟 moov（蓝本 box(data, data.u32(0))）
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
        const aux0 = offsetWidth === 8 ? be64read(data, offsetBase + 4) : u32read(data, offsetBase + 4);
        let auxTotal = 0;
        for (let i = 0; i < n; i++) auxTotal += auxSizes[i];
        if (aux0 < 0 || aux0 + auxTotal > data.length) throw new Error('辅助数据超出索引范围');

        const segStart = samples.length;
        let sampleIndex = 0;
        let entry = 0;
        let aux = aux0;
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

// ============================ 窗缓存 + 预取（45s 引擎预算内首窗秒回） ============================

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

// ============================ 弹幕（Java dm* 1:1，tsukiyo hongguoTV 蓝图同源） ============================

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
        'User-Agent': DM_UA,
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
    return safeParseBig((res && res.content) || '{}') || {};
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
            if ((resp.code == null ? -1 : resp.code) !== 0) {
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
        // 契约：proxy 第 3 位恒 base64（文本也要 base64）
        return [200, 'text/xml;charset=utf-8', localBytesToB64(utf8ToBytes(xml)), {}];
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

// ============================ Spider 协议 ============================

export default {
    init(cfg) {
        log('init');
    },

    home(filter) {
        try {
            const classes = [];
            for (let i = 0; i < CATS.length; i++) {
                classes.push({ type_id: CATS[i], type_name: CATS[i] });
            }
            log('home done cats=' + CATS.length);
            return JSON.stringify({ class: classes });
        } catch (e) {
            log('home FAIL ' + (e && e.message || e));
            return '';
        }
    },

    async homeVod() {
        try {
            const items = await appSearchPage('短剧', 1);
            log('homeVod done items=' + items.length);
            return pageData(items, 1, 1, false);
        } catch (e) {
            log('homeVod FAIL ' + (e && e.message || e));
            return '';
        }
    },

    async category(tid, pg, filter, extend) {
        const page = parsePage(pg);
        let kw = String(tid == null ? '' : tid).trim();
        if (!kw) kw = '短剧';
        log('category enter kw=' + kw + ' pg=' + page);
        try {
            const items = await appSearchPage(kw, page);
            log('category done kw=' + kw + ' page=' + page + ' items=' + items.length);
            return pageData(items, page, items.length >= PAGE_SIZE ? page + 1 : page,
                items.length >= PAGE_SIZE);
        } catch (e) {
            log('category FAIL kw=' + kw + ' page=' + page + ' : ' + (e && e.message || e));
            return pageData([], page, page, false);
        }
    },

    async search(wd, quick, pg) {
        const t0 = nowMs();
        const page = parsePage(pg);
        const keyword = String(wd == null ? '' : wd).trim();
        log('search enter kw=[' + keyword + '] page=' + page);
        if (!keyword || keyword.length > 80) return pageData([], page, page, false);
        try {
            const items = await appSearchPage(keyword, page);
            log('search done kw=[' + keyword + '] page=' + page + ' items=' + items.length
                + ' cost=' + (nowMs() - t0) + 'ms');
            return pageData(items, page, items.length >= PAGE_SIZE ? page + 1 : page,
                items.length >= PAGE_SIZE);
        } catch (e) {
            log('search FAIL kw=[' + keyword + '] page=' + page + ' : ' + (e && e.message || e));
            return pageData([], page, page, false);
        }
    },

    async detail(id) {
        const t0 = nowMs();
        try {
            const sid = String(id);
            log('detail enter id=' + sid);
            let all = null;
            let eps = null;
            let vd = null;
            try {
                all = await detailAll(sid);
                eps = all.eps;
                vd = all.vd;
                if (!eps || !eps.length) all = null;
            } catch (t) {
                log('detailAll FAIL id=' + sid + ' → appDirectory 兜底 : ' + (t && t.message || t));
            }
            // 蓝本 0.1.41 兜底：video_detail 分集不全/被关时走 App 目录接口
            //（纯数字 item_id 全集，data.item_data_list[].item_id）
            if (!all) {
                const dir = await appDirectoryVids(sid);
                if (!dir.vids.length) throw new Error('video_list 空');
                eps = [];
                for (const v of dir.vids) eps.push({ vid: v });
                vd = {};
                // 目录响应自带 book_info 时补元数据（蓝本未取，属安全增强）
                if (dir.book) {
                    vd = {
                        series_title: dir.book.book_name == null ? '' : dir.book.book_name,
                        series_cover: dir.book.thumb_url == null ? '' : dir.book.thumb_url,
                        series_intro: dir.book.book_abstract_v2 == null ? (dir.book.abstract == null ? '' : dir.book.abstract) : dir.book.book_abstract_v2,
                    };
                }
                log('detail vids from appDirectory n=' + dir.vids.length);
            }
            const epsCount = eps.length;
            let name = String(vd.series_title == null ? '' : vd.series_title);
            let cover = String(vd.series_cover == null ? '' : vd.series_cover);
            const intro = String(vd.series_intro == null ? '' : vd.series_intro);
            let badge = String(vd.episode_right_text == null ? '' : vd.episode_right_text);
            if (!name) name = '西红短剧 ' + sid;
            if (!badge) badge = '全' + epsCount + '集';

            const play = [];
            for (let i = 0; i < epsCount; i++) {
                const ep = eps[i];
                // 分集 id 必须是纯数字 vid：壳原样传给 play()
                play.push('第' + ('0' + (i + 1)).slice(-2) + '集$' + String(ep.vid));
                // 弹幕 business_param.book_id 需要 series_id：detail 时建立 vid→series 映射
                dmVidSeries[String(ep.vid)] = sid;
            }

            const v = {
                vod_id: sid,
                vod_name: name,
                vod_pic: cover,
                vod_content: intro,
                vod_remarks: badge,
                type_id: '热播',
                type_name: '西红短剧',
                vod_play_from: '西红短剧',
                vod_play_url: play.join('#'),
            };
            // 壳侧 AbsJson 只解析 MacCMS 格式 {"list":[...]}
            log('detail done id=' + sid + ' name=' + name + ' eps=' + epsCount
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
                // flag 必须回显入参（壳侧 stale 校验比较 flag，否则结果被当过期丢弃）
                flag: flag || '西红短剧',
                url: 'proxy://do=play&siteKey=' + SITE_KEY + '&vid=' + vid,
                // 弹幕：壳 DanmuLoadController 拉取该 URL（本地代理 do=danmu 分支回吐 B 站 XML）
                danmaku: dmProxyUrl(vid),
            });
        } catch (e) {
            log('play FAIL id=' + id + ' : ' + (e && e.message || e));
            return JSON.stringify({
                msg: '获取播放数据失败：' + (e && e.message || e),
                flag: flag || '西红短剧',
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
