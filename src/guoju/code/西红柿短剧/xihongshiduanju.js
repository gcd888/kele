/**
 * xihongshiduanju.js — 西红短剧（quickjs 版，gjc_engine QuickJsSpiderEngine 协议）
 *
 * 移植自：kele/src/guoju/code/demo/西红柿短剧 Xihongshiduanju.java（11-29 版，与 main/java 同源 hash 一致）
 * （番茄小说 APP 内短剧板块，novelapp aid=1967）
 *
 * 数据面（全部走已实测打通的签名接口）：
 *  - 设备：log.snssdk.com 匿名注册（ttEncrypt=gzip 注册体 SHA512 前缀+AES-CBC 封装），
 *    device_id/install_id/cdid/openudid 经 local 持久化（优于 jar 版 SharedPreferences）；
 *  - 搜索/分类：reading/bookapi/search/tab/v（aid=1967，x-argus 551 签名 GET）；
 *  - 详情：novel/player/video_detail/v1（aid=8662，签名 POST，全量剧集）；
 *    分集不全/被关走 App 目录接口兜底（/reading/bookapi/directory/all_items/v/，v5 签名 GET）；
 *  - 取流：形态轮换 current-v5（单集 video_model/v1，2026-11-28 蓝图 0.1.40 首选）×2 →
 *    preload-v5（multi_video_model/preload/v1）×2 → v1-argus（旧 551 兜底）×2，各 700ms 间隔，
 *    v1 两连败才 rotateDevice；spade_a 加密档（CENC）经壳本地代理逐段解密（proxy://do=play），
 *    明文档 proxy 内透传；
 *  - 弹幕：番茄评论接口（aid=8662）窗口循环 → B 站 XML，经壳代理 do=danmu 回吐（窗间节流）。
 *
 * 宿主依赖（gjc_engine spider_runtime 注入，req 恒返回 Promise）：
 *  req/local/getProxy/console；lib/crypto-js.js、lib/pako.js、lib/sm3.js、
 *  lib/binutil.js、lib/xhs_sign.js。异步执行模型：req 调用点全部 await，
 *  调用链 async 化至 spider 入口（init/home/play 无 IO 保持同步）。
 */

// 副作用 import：pako（gzip）挂 globalThis；crypto-js 由 xhs_sign 传递挂载
import './lib/pako.js';
import {
    safeParse,
    bytesToHex, hexToBytes, bytesToB64, b64ToBytes,
    utf8ToBytes, bytesToUtf8, concatBytes, le64, putLe64, u32read, be64read,
    uuid4, pkcs7Pad, randomBytes, be32,
} from './lib/binutil.js';
import {
    md5Hex, md5Bytes, sha512Bytes, sm3,
    aesCbcEnc, aesCtrDecrypt, bytesToBigIntBE,
    argusSign, ladon, playerHeaders, deriveKey, qp,
    simonKeyExpansion, simonEncryptBytes,
    dmProto, dmGorgonSeed, dmGorgon, dmLadon, dmArgus,
    aes128EncryptBlock, rotr64,
} from './lib/xhs_sign.js';

const pako = globalThis.pako;
const CryptoJS = globalThis.CryptoJS;

const log = (...a) => { try { console.log('[xhs-js]', ...a); } catch (e) {} };

// ============================ 端点 ============================

const SEARCH_API = 'https://api5-normal-lf.fqnovel.com/reading/bookapi/search/tab/v/';
const DETAIL_API = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/';
const STREAM_API = 'https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/';
const REG_API = 'https://log.snssdk.com/service/2/device_register/';

const SEARCH_UA = 'com.dragon.read/65132 (Linux; U; Android 10; zh_CN; MI 12; Build/MMB29M; Cronet/TTNetVersion:9ac8d95c 2024-11-25 QuicVersion:3f326df4 2024-11-14)';
const DETAIL_UA = 'com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002;tt-ok/3.12.13.20)';
const STREAM_UA = 'com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002; tt-ok/3.12.13.20)';
const REG_UA = SEARCH_UA;

const LICENSE_ID = 1611921764;

/** ttEncrypt 派生常量（reg-fq-test.py SPADE） */
const SPADE_B64 = 'TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==';
const TT_MAGIC = new Uint8Array([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]);

/** 伪分类关键词（type_id 即搜索词） */
const CATS = ['热播', '逆袭', '战神', '甜宠', '虐恋', '重生', '穿越', '赘婿', '神豪', '萌宝', '都市', '古装', '玄幻', '悬疑', '复仇'];
const PAGE_SIZE = 20;

const SITE_KEY = 'xihongshiduanju';

// ============================ 设备注册与持久化 ============================

const LKEY_DEVICE = 'xhs_duanju_device';

function devLoad() {
    try { return local.get(LKEY_DEVICE, ''); } catch (e) { return ''; }
}

function devSave(json) {
    try { local.set(LKEY_DEVICE, '', json); } catch (e) {}
}

function devRemove() {
    try { local.delete(LKEY_DEVICE, ''); } catch (e) {}
}

/** 设备缓存（进程级 + local 持久化双份）；devPending 防异步并发重复注册（Java DEV_LOCK 同语义） */
let devCache = null;
let devPending = null;

async function device() {
    if (devCache) return devCache;
    const raw = devLoad();
    if (raw) {
        try {
            const saved = safeParse(raw);
            if (/^[1-9]\d*$/.test(String(saved.device_id || '')) && saved.cdid) {
                devCache = saved;
                return saved;
            }
        } catch (e) {
            log('device read FAIL ' + e);
        }
    }
    if (!devPending) {
        devPending = (async function () {
            const dev = await registerDevice();
            try { devSave(JSON.stringify(dev)); } catch (e) {}
            return dev;
        })();
    }
    try {
        devCache = await devPending;
    } catch (e) {
        // 注册失败后清 devPending 允许下次重试（原实现失败即永久卡死在
        // 已 rejected 的 devPending 上，进程内再也无法注册）
        devPending = null;
        throw e;
    }
    devPending = null;
    return devCache;
}

/** 设备软拒自愈：清存档重注册（tsukiyo PR#30 思路） */
async function rotateDevice() {
    try {
        devRemove();
        devCache = null;
        devPending = null;
        const dev = await device();
        log('rotateDevice 已重注册 device_id=' + dev.device_id);
    } catch (e) {
        log('rotateDevice FAIL ' + e);
    }
}

/** 匿名设备注册（reg-fq-test.py 1:1：ttEncrypt(gzip(注册JSON))，x-ss-stub=md5(body)大写） */
async function registerDevice() {
    try {
        const cdid = uuid4();
        const openudidHex = bytesToHex(randomBytes(8));
        const clientudid = uuid4();
        const now = Date.now();

        const header = {
            display_name: '番茄小说',
            update_version_code: '65132',
            manifest_version_code: '65132',
            aid: 1967,
            channel: 'xiaomi_1967_64',
            package: 'com.dragon.read',
            app_version: '6.5.1.32',
            version_code: '65132',
            sdk_version: 'v04.04.05-ov-android',
            sdk_target_version: 29,
            os: 'Android',
            os_version: '10',
            os_api: '29',
            device_model: 'MI 12',
            device_brand: 'Xiaomi',
            device_manufacturer: 'Google',
            device_category: 'phone',
            cpu_abi: 'arm64-v8a',
            release_build: uuid4(),
            density_dpi: '560',
            display_density: 'mdpi',
            resolution: '1440x2392',
            language: 'zh',
            mac: (function () {
                const p = [];
                for (let i = 0; i < 6; i++) p.push(bytesToHex(randomBytes(1)).toUpperCase());
                return p.join(':');
            })(),
            timezone: 8,
            access: 'wifi',
            not_request_sender: 0,
            carrier: 'CHINA MOBILE',
            mcc_mnc: '46007',
            rom: 'EMUI-' + uuid4().replace(/-/g, '').substring(0, 13),
            rom_version: uuid4().replace(/-/g, '').substring(0, 2),
            sig_hash: md5Hex(uuid4()),
            openudid: openudidHex,
            clientudid: clientudid,
            sim_serial_number: [],
            region: 'CN',
            tz_name: 'Asia/Shanghai',
            tz_offset: 28800,
            sim_region: 'cn',
        };
        const payload = { magic_tag: 'ss_app_log', header: header, _gen_time: now };
        const jsonBytes = utf8ToBytes(JSON.stringify(payload));
        const compressed = pako.gzip(jsonBytes);

        const rnd32 = randomBytes(32);
        const spade = b64ToBytes(SPADE_B64);
        // SHA512(SHA512(rnd32) || spade)
        const d = sha512Bytes(concatBytes(sha512Bytes(rnd32), spade));
        const key = d.slice(0, 16);
        const iv = d.slice(16, 32);
        const inner = concatBytes(sha512Bytes(compressed), compressed);
        const padded = pkcs7Pad(inner);
        const body = concatBytes(TT_MAGIC, rnd32, aesCbcEnc(padded, key, iv));

        const q = 'tt_data=a&os_api=29&device_type=MI%2012&ssmix=a&manifest_version_code=65132&dpi=560'
            + '&version_name=6.5.1.32&ts=' + Math.floor(now / 1000) + '&cpu_support64=true&app_type=normal&appTheme=light&ac=wifi'
            + '&host_abi=arm64-v8a&update_version_code=65132&channel=xiaomi_1967_64&_rticket=' + now
            + '&device_platform=android&version_code=65132&cdid=' + cdid + '&os=android&is_android_pad=0'
            + '&openudid=' + openudidHex + '&package=com.dragon.read&resolution=1440*2392&os_version=10&language=zh'
            + '&device_brand=Xiaomi&need_personal_recommend=1&aid=1967&minor_status=0&app_name=novel'
            + '&mcc_mnc=46007';
        const regRes = await req(REG_API + '?' + q, {
            method: 'post',
            headers: {
                'Content-Type': 'application/octet-stream;tt-data=a',
                'User-Agent': REG_UA,
                'Connection': 'Keep-Alive',
                'x-tt-request-tag': 't=0;n=1',
                'log-encode-type': 'gzip',
                'x-ss-req-ticket': String(now),
                'sdk-version': '2',
                'passport-sdk-version': '65132',
                'x-vc-bdturing-sdk-version': '3.7.4.cn',
                'x-ss-stub': md5Hex(body).toUpperCase(),
                'Accept-Encoding': 'identity',
            },
            bodyB64: bytesBodyB64(body),
            timeout: 30000,
        });
        const resp = (regRes && regRes.content) || '';
        if (resp.length < 300) log('registerDevice resp body: ' + resp.slice(0, 300));
        const j = safeParse(resp);
        // 注册响应校验（青果 registerDevice 同口径）：降级注册响应缺 device_id/
        // install_id 时若静默落 '0'，后续所有签名请求带 device_id=0 恒被播放
        // 接口软拒（200+0/损坏 JSON）。显式抛错交由 device() 重建可重试注册。
        const deviceId = String(j.device_id == null ? '' : j.device_id);
        const installId = String(j.install_id == null ? '' : j.install_id);
        if (!/^[1-9]\d*$/.test(deviceId) || !/^[1-9]\d*$/.test(installId)) {
            throw new Error('注册被拒 device_id=' + deviceId + ' install_id=' + installId
                + ' resp=' + resp.slice(0, 120));
        }
        const dev = {
            device_id: deviceId,
            install_id: installId,
            cdid: cdid,
            openudid: openudidHex,
        };
        log('registerDevice done device_id=' + dev.device_id + ' install_id=' + dev.install_id);
        return dev;
    } catch (e) {
        log('registerDevice FAIL ' + (e && e.message || e));
        throw new Error('设备注册失败: ' + (e && e.message || e));
    }
}

/** 二进制 body → base64（壳 bodyB64 通道：Req.bodyB64 → Connect Base64.decode 原字节发出） */
function bytesBodyB64(bytes) {
    return bytesToB64(bytes);
}

// ============================ HTTP ============================

async function text(url, method, body, headers) {
    const t0 = Date.now();
    const opts = {
        method: method.toLowerCase(),
        headers: headers || {},
        timeout: 30000,
    };
    if (body) {
        opts.bodyB64 = bytesBodyB64(body);
        // 壳 Connect 仅在 headers 含 Content-Type 时才发送 body/bodyB64，否则静默发空 body，必须兜底
        if (!opts.headers['Content-Type'] && !opts.headers['content-type']) opts.headers['Content-Type'] = 'application/octet-stream';
    }
    const res = await req(url, opts);
    const result = (res && res.content) || '';
    log('http ' + method + ' ' + url.slice(0, 120) + ' len=' + result.length + ' cost=' + (Date.now() - t0) + 'ms');
    return result;
}

function enc(v) {
    return encodeURIComponent(v);
}

// ============================ 搜索（签名 GET） ============================

/** 搜索 query（probe common_q 顺序 1:1，签名绑定 query 字节序，勿调整顺序） */
function searchQuery(keyword, page, dev) {
    return 'iid=' + (dev.install_id || '')
        + '&device_id=' + (dev.device_id || '')
        + '&ac=wifi&channel=xiaomi_1967_64&aid=1967&app_name=novelapp'
        + '&version_code=65132&version_name=6.5.1.32&device_platform=android&os=android&ssmix=a'
        + '&device_type=FRD-AL10&device_brand=honor&language=zh&os_api=28&os_version=9'
        + '&manifest_version_code=65132&resolution=1080*1920&dpi=480&update_version_code=65132'
        + '&cdid=' + (dev.cdid || '')
        + '&query=' + enc(keyword)
        + '&offset=' + ((page - 1) * PAGE_SIZE)
        + '&count=' + PAGE_SIZE
        + '&search_source=0';
}

function validId(id, title) {
    return /^\d{1,30}$/.test(String(id || '')) && String(title || '').trim().length > 0;
}

/** video_data 条目 → 卡片 */
function cardOf(vd) {
    let d = vd && vd.video_detail && typeof vd.video_detail === 'object' ? vd.video_detail : vd;
    const id = String(d.series_id != null ? d.series_id : (vd && vd.series_id) || '');
    const name = String(d.series_title != null ? d.series_title : (d.title || (vd && vd.title) || ''));
    const count = (d.episode_cnt != null ? d.episode_cnt : (vd && vd.episode_cnt) || 0) | 0;
    let badge = String(d.episode_right_text || '');
    if (!badge && count > 0) badge = '全' + count + '集';
    const play = (d.series_play_cnt != null ? d.series_play_cnt : (vd && vd.play_cnt) || 0) | 0;
    if (play > 0 && !badge) badge = play > 100000000 ? '播放过亿' : Math.floor(play / 10000) + '万播放';
    const cover = String(d.series_cover != null ? d.series_cover : (vd && vd.cover) || '');
    const intro = String(d.series_intro != null ? d.series_intro : (d.video_desc || (vd && vd.video_desc) || ''));
    if (!validId(id, name)) return null;
    return { id: id, name: name.trim(), cover: cover, intro: intro, badge: badge };
}

/** 搜索响应 → 卡片列表（search_tabs[].data[].video_data[] + novel_aggregation_card_items） */
function parseSearch(resp) {
    const out = [];
    try {
        const j = safeParse(resp);
        const tabs = j.search_tabs;
        if (!tabs) {
            log('parseSearch: search_tabs missing, topKeys=' + Object.keys(j).join(','));
            return out;
        }
        for (let t = 0; t < tabs.length; t++) {
            const tab = tabs[t];
            if (!tab) continue;
            const cells = tab.data;
            if (!cells) continue;
            for (let c = 0; c < cells.length; c++) {
                const cell = cells[c];
                if (!cell) continue;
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
    } catch (e) {
        log('parseSearch FAIL ' + e);
    }
    const seen = {};
    const uniq = [];
    for (let i = 0; i < out.length; i++) {
        if (seen[out[i].id]) continue;
        seen[out[i].id] = 1;
        uniq.push(out[i]);
    }
    return uniq;
}

/** App 端搜索一页（签名 GET，失败上抛由调用方兜底） */
async function appSearchPage(keyword, page) {
    const dev = await device();
    const query = searchQuery(keyword, page, dev);
    const headers = {
        'User-Agent': SEARCH_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    const sig = playerHeaders(query, null, Math.floor(Date.now() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const resp = await text(SEARCH_API + '?' + query, 'GET', null, headers);
    const items = parseSearch(resp);
    log('appSearchPage kw=[' + keyword + '] page=' + page + ' items=' + items.length);
    return items;
}

// ============================ 详情（签名 POST，全量剧集） ============================

function detailQuery(dev) {
    return 'iid=' + (dev.install_id || '')
        + '&device_id=' + (dev.device_id || '')
        + '&ac=wifi&channel=update_64&aid=8662&app_name=novelread'
        + '&version_code=71332&version_name=7.1.3.32&device_platform=android&os=android&ssmix=a'
        + '&device_type=25053RT47C&device_brand=Redmi&language=zh&os_api=36&os_version=16'
        + '&manifest_version_code=71332&resolution=1280*2772&dpi=520&update_version_code=71332'
        + '&host_abi=arm64-v8a&dragon_device_type=phone&pv_player=71332&compliance_status=0'
        + '&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0';
}

/** video_detail → {eps:[{vid,vid_index,title}...], vd:video_data}，eps 按 vid_index 升序 */
async function detailAll(seriesId) {
    const dev = await device();
    const query = detailQuery(dev);
    const bodyObj = {
        series_id: String(seriesId),
        biz_param: {
            device_level: 3,
            need_all_video_definition: true,
            need_mp4_align: false,
            source: 5,
            use_os_player: false,
            video_id_type: 1,
        },
    };
    const body = utf8ToBytes(JSON.stringify(bodyObj));
    const headers = {
        'User-Agent': DETAIL_UA,
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'Content-Type': 'application/json',
        'x-xs-from-web': '0',
        'sdk-version': '2',
        'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    const sig = playerHeaders(query, body, Math.floor(Date.now() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const resp = await text(DETAIL_API + '?' + query, 'POST', body, headers);
    const j = safeParse(resp);
    if ((j.code | 0) !== 0) throw new Error('detail code=' + j.code + ' ' + (j.message || ''));
    const data = j.data || {};
    const vd = data.video_data || null;
    const list = vd ? vd.video_list : null;
    const eps = [];
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const ep = list[i];
            if (ep && /^\d+$/.test(String(ep.vid || ''))) eps.push(ep);
        }
    }
    eps.sort(function (a, b) { return (a.vid_index | 0) - (b.vid_index | 0); });
    log('detailAll sid=' + seriesId + ' eps=' + eps.length + ' title=' + (vd ? (vd.series_title || '') : '?'));
    return { eps: eps, vd: vd || {} };
}

// ============================ 取流（签名 POST + spade CENC） ============================

const SEG_SIZE = 1048576;
const HEADER_HINT = 8388608;
// 取流缓存 TTL 3min：签名流地址时效短（数分钟级），过期 si 命中会触发
// proxy 链路自愈重取流（+10-20s）叠加到播放器首窗 → 超 8s 读超时 Source error
//（2026-12-17 真机实证 17.7s）。3min 内命中即新鲜复用，过期走 play 内
// await stream()+预热（<45s 源超时，与全新 vid 成功路径同构）。
const STREAM_TTL = 3 * 60 * 1000;

const streamCache = {};   // vid → {si, at}
const streamCacheOrder = [];

/** 分段预取缓存（vid → start → range Promise）：播放器消费窗 N 时后台预取
 * N+1，取流与解密/传输重叠；play() 预取窗 0 使播放器连上即有首字节
 *（ExoPlayer DefaultHttpDataSource 默认读超时 8s——逐窗现取首窗 ~3-6s 会
 * 撞线导致播放器整载重试，2026-12-17 真机实测）。 */
const winCache = {};

function winPrefetch(vid, si, start) {
    let m = winCache[vid];
    if (!m) m = winCache[vid] = new Map();
    if (m.has(start)) return;
    if (m.size > 6) m.delete(m.keys().next().value);
    m.set(start, range(si.url, start, start + SEG_SIZE - 1));
}

function winCacheTake(vid, start) {
    const m = winCache[vid];
    if (!m || !m.has(start)) return null;
    const p = m.get(start);
    m.delete(start);
    return p;
}

function streamCacheGet(vid) {
    const e = streamCache[vid];
    if (e && Date.now() - e.at < STREAM_TTL) return e.si;
    return null;
}

function streamCachePut(vid, si) {
    streamCache[vid] = { si: si, at: Date.now() };
    streamCacheOrder.push(vid);
    while (streamCacheOrder.length > 8) {
        const old = streamCacheOrder.shift();
        delete streamCache[old];
    }
}

function cleanUrl(v) {
    return String(v).replace(/\\\//g, '/').replace(/\\u002f/gi, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
}

/** 蓝本 qualityText：档位描述兜底链（definition/gear_name 为 v5 preload 极简档位兜底）。 */
function qualityText(q) {
    let v = String(q.quality_desc || '');
    if (!v || v === '0') v = String(q.definition || '');
    if (!v || v === '0') v = String(q.height | 0);
    if (!v || v === '0') v = String(q.vheight | 0);
    if (!v || v === '0') v = String(q.quality | 0);
    if (!v || v === '0') v = String(q.vwidth | 0);
    if (!v || v === '0') {
        const gear = String(q.gear_name || '');
        return gear || 'HD';
    }
    return v;
}

/** 档位元信息视图：v5 形态在 video_meta 子对象（旧 v1 在档位顶层）——2026-11-24 适配。 */
function metaOf(q) {
    const meta = q && q.video_meta && typeof q.video_meta === 'object' ? q.video_meta : null;
    return meta || q;
}

/** spade_a 密钥：v5 形态在 encrypt_info 子对象（旧 v1 在档位顶层）——顶层空时必须兜底。 */
function spadeOf(q) {
    let s = String((q && q.spade_a) || '');
    if (!s && q && q.encrypt_info && typeof q.encrypt_info === 'object') {
        s = String(q.encrypt_info.spade_a || '');
    }
    return s;
}

/** video_model 响应 → 选定档（spade_a 空优先=免解密；bytevc2 排除；vwidth 高分优先） */
function pickStream(resp) {
    const j = safeParse(resp);
    const code = j.code != null ? (j.code | 0) : (j.Code != null ? (j.Code | 0) : -1);
    if (code !== 0) throw new Error('stream code=' + code + ' ' + (j.message || ''));
    const data = j.data;
    if (!data) throw new Error('stream data missing');
    let vmRaw = null;
    for (const mk in data) {
        const ent = data[mk];
        if (ent && typeof ent === 'object' && 'video_model' in ent) { vmRaw = ent.video_model; break; }
    }
    if (vmRaw == null) vmRaw = data.video_model;
    if (vmRaw == null) throw new Error('video_model 缺失');
    const vm = typeof vmRaw === 'string' ? safeParse(vmRaw) : vmRaw;
    const vl = vm.video_list;
    let best = null;
    let bestScore = -1;
    const evalQ = function (q) {
        if (!q) return;
        const meta = metaOf(q);
        const codec = String(meta.codec_type || '');
        if (codec.indexOf('bytevc2') >= 0 || codec.indexOf('bvc2') >= 0) return;
        if (!q.main_url) return;
        const score = (meta.vwidth | 0) * 100 + Math.floor((meta.bitrate | 0) / 1000);
        if (score > bestScore) { bestScore = score; best = q; }
    };
    if (vl && typeof vl === 'object' && !vl.length) {
        for (const kk in vl) evalQ(vl[kk]);
    } else if (vl && vl.length) {
        for (let i = 0; i < vl.length; i++) evalQ(vl[i]);
    }
    if (!best) throw new Error('video_model 无可播放档位');
    // main_url：明文 https 直用（v5/current 形态），否则 URL-safe 归一 + base64 解码（旧 v1 形态）
    let url = cleanUrl(String(best.main_url == null ? '' : best.main_url).trim());
    if (url.indexOf('http') !== 0) {
        url = cleanUrl(bytesToUtf8(b64ToBytes(url.replace(/-/g, '+').replace(/_/g, '/'))).trim());
    }
    if (url.indexOf('http') !== 0) {
        url = cleanUrl(bytesToUtf8(b64ToBytes(url)).trim());
    }
    if (url.indexOf('http') !== 0) throw new Error('main_url 解码异常');
    const def = qualityText(metaOf(best));
    const spade = spadeOf(best);
    log('pickStream 选=' + def + ' vwidth=' + (metaOf(best).vwidth | 0) + ' spade=' + (spade ? '有' : '无'));
    let key = null;
    if (spade) key = deriveKey(spade);
    return { url: url, key: key, quality: def };
}

// ============================ v5 播放签名（2026-11-24/28 蓝图移植，GPL-3.0；与青果 qg_sign.js v3 同源） ============================
// 上游 2026-11-23 起对 novelapp 旧 551 Argus 签名 POST video_model/v1 静默丢弃；novelapp 只放行
// 「POST preload/v5 签名」→ 2026-11-28 蓝图 0.1.40 起官方当前形态切到 POST video_model/v1 单集体。
// v5 协议常量与算法为字节 novel SDK 级：蓝本 kotlin-tv/core {Signer,V5Constants,AesV3}.kt（GPL-3.0-only）。

const V5_MAGIC = hexToBytes('2d4b4fca49750d433fb5ae2c226dcc56');
const V5_LICENSE = '646637794';
const V5_FIELD21 = 312;
const V5_SIGN_KEY = hexToBytes('b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d');
const V5_SBOX = hexToBytes(
    '53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d'
    + 'f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a'
    + '80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d'
    + 'd12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912'
    + '38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65'
    + 'b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe'
    + '1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8'
    + '94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc'
    + 'd759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d'
    + 'e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e'
    + '47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28'
    + '8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5'
    + 'd09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9'
    + '1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f'
    + 'd830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168'
    + '1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e');
const V5_UA = 'com.dragon.read/7727526 (Linux; U; Android 13; zh_CN; MI 12; Build/SKQ1.211006.001;tt-ok/3.12.13.20)';
/** v5 medusa 明文内嵌「进程 nonce」与「进程启动时间」（进程生命周期稳定，蓝图 Signer 构造器语义）。 */
const V5_PROCESS_NONCE = bytesToB64(randomBytes(18)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const V5_PROCESS_STARTED = Date.now();
/** v5 preload 端点（2026-11-24 novelapp 探针实测唯一可用形态）。 */
const V5_PRELOAD_URL = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
/** v5 单集播放形态 video-model-current（2026-11-28 蓝图 0.1.40 首选）。 */
const V5_CURRENT_URL = 'https://reading.snssdk.com/novel/player/video_model/v1/';
/** App 目录接口分集兜底（2026-11-28 蓝图 0.1.41）。 */
const V5_DIRECTORY_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/';

function randUint32() {
    return (Math.random() * 4294967296.0) >>> 0;
}

function le32Of(v) {
    v |= 0;
    return new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
}

function rol32Of(v, n) { n &= 31; return ((v << n) | (v >>> (32 - n))) | 0; }
function ror32Of(v, n) { n &= 31; return ((v >>> n) | (v << (32 - n))) | 0; }

/** 区间异或（蓝图 xor(copyOfRange(...)) 口径）。 */
function xorOf(a, at, len, b) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (a[at + i] & 255) ^ (b[i % b.length] & 255);
    return out;
}

function getIv5(iv, data) {
    let value = iv | 0;
    for (let i = 0; i < data.length; i++) {
        if ((i & 1) === 0) value = ((value >>> 4) ^ value ^ (value << 6) ^ (data[i] & 255)) | 0;
        else value = (~((value >>> 7) ^ value ^ ((data[i] & 255) | (value << 12)))) | 0;
    }
    return value;
}

function ivOf5(querySm3, bodyMd5, ts) {
    return getIv5(getIv5(getIv5(0x20230928, querySm3), bodyMd5), le32Of(ts));
}

const V5_ZEROS16 = new Uint8Array(16);

/**
 * v5 签名分支判定（iv&15 必须等于 12 才命中；票据抖动上限 1024 次，蓝图 signPlayback）。
 * body 恒定 → 调用方循环内重复 md5 可接受（<2KB gzip body × ≤1024 次）。
 */
function branchOfV5(query, body, ts) {
    const bodyMd5 = body == null || body.length === 0 ? V5_ZEROS16 : md5Bytes(body);
    return (ivOf5(sm3(utf8ToBytes(query)), bodyMd5, ts) & 15) === 12 ? 0 : 1;
}

function sumMd5Of(d) {
    let check = 0x20220420 | 0;
    for (let i = 0; i < 12; i++) {
        const temp = ((check >>> ((i & 1) === 0 ? 3 : 5)) ^ check) | 0;
        check = ((i & 1) === 0
            ? ((d[i] & 255) ^ (check << 7))
            : (~((d[i] & 255) | (check << 11)))) | 0;
        check = (check ^ temp) | 0;
    }
    return ((check | 4) ^ 0x1000000) | 0;
}

/** 蓝图 VendorConstants.hashTable（hashF13 tt 查表，64 项）。 */
const V5_HASH_TABLE = [
    0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
    0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
    0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
    0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
    0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
    0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
    0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
    0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
];

/**
 * v5 签名 hashF13（蓝图 Signer.hashF13 mobileV5 分支 1:1）：分支必须命中 iv&15==12；
 * ivV1 固定 0x9d4a97c2（旧协议为 6 组查表）；chosen 固定 {96,1,3,4,0,6,5,2,0,7,7}；
 * 末尾校验和 or 0x20（旧协议无此标志）。
 */
function hashF13v5(querySm3, bodyMd5, ts) {
    const iv = ivOf5(querySm3, bodyMd5, ts);
    if ((iv & 15) !== 12) throw new Error('v5 hashF13 branch != 12: ' + (iv & 15));
    const ivV1 = 0x9d4a97c2 | 0;
    const count = (ivV1 + ts) | 0;
    const tt = new Array(64);
    for (let i = 0; i < 64; i++) tt[i] = ror32Of(V5_HASH_TABLE[i] | 0, (count + 1) & 255);
    const shift = (count + 2) & 7;
    const seed = [0xfa, 0x45, 0x61, 0xd7];
    const pad = new Uint8Array(4);
    for (let i = 0; i < 4; i++) pad[i] = ((seed[i] | (seed[i] << 8)) >> shift) & 255;
    const data = concatBytes(concatBytes(querySm3, bodyMd5), concatBytes(concatBytes(le32Of(ts), pad), hexToBytes('00000000000001a0')));
    const di = new Int32Array(128);
    for (let i = 0; i < 16; i++) di[i] = ((data[i * 4] & 255) << 24) | ((data[i * 4 + 1] & 255) << 16) | ((data[i * 4 + 2] & 255) << 8) | (data[i * 4 + 3] & 255);
    for (let i = 0; i < 112; i++) {
        const x = di[i + 1];
        const y = di[i + 14];
        const r1 = (rol32Of(x, 14) ^ rol32Of(x, 25) ^ (x >>> 3)) | 0;
        const r2 = (rol32Of(y, 13) ^ rol32Of(y, 15) ^ (y >>> 10)) | 0;
        di[16 + i] = (di[i] + di[i + 9] + r1 + r2) | 0;
    }
    const init = [0x7aba4fc8 | 0, 0x67166507 | 0, 0x6403fa00 | 0, 0x340f512f | 0,
        984304912 | 0, 3005047866 | 0, 2874125293 | 0, 2152413264 | 0];
    for (let i = 0; i < 8; i++) init[i] = ror32Of(init[i], count);
    const d = init.slice();
    const chosen = [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7];
    for (let i = 0; i < chosen[0]; i++) {
        const base = (ivV1 + i) | 0;
        const n1 = (((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]) | 0;
        const n2 = (rol32Of(d[chosen[1]], 26) ^ rol32Of(d[chosen[1]], 21) ^ rol32Of(d[chosen[1]], 7)) | 0;
        const n4 = (di[base & 127] + n1 + n2 + tt[base & 63] + d[chosen[5]]) | 0;
        const n5 = (rol32Of(d[chosen[2]], 30) ^ rol32Of(d[chosen[2]], 19) ^ rol32Of(d[chosen[2]], 10)) | 0;
        const n6 = ((d[chosen[2]] & d[chosen[6]]) | ((d[chosen[2]] | d[chosen[6]]) & d[chosen[7]])) | 0;
        const old = d[chosen[9]];
        const last = d[7];
        for (let k = 7; k > 0; k--) d[k] = d[k - 1];
        d[0] = last;
        d[chosen[10]] = (n5 + n6 + n4) | 0;
        d[chosen[8]] = (old + n4) | 0;
    }
    const ret = new Uint8Array(32);
    for (let i = 0; i < 8; i++) ret.set(be32((d[i] + init[i]) | 0), i * 4);
    const folded = new Uint8Array(16);
    for (let i = 0; i < 16; i++) folded[i] = ret[i] ^ ret[i + 16];
    return concatBytes(folded, le32Of(sumMd5Of(folded) | 0x20));
}

// ---- x-helios（蓝本 cjs helios 1:1，BigInt long 数学；v5 license + aid 参数化） ----

/** 64 位小端字节输出（蓝本 le64Bytes / 青果 qg_sign 同构）。
 *  注意：binutil.putLe64(out, at, v) 是三参原地写入且返回 void，不能当返回值函数用；
 *  heliosV5 尾部需的是「返回 8 字节 Uint8Array」，故在此单列（曾误用 putLe64(a) 致
 *  v=undefined → BigInt.asUintN 抛错，西红柿取流全败）。 */
function le64Bytes(v) {
    let x = BigInt.asUintN(64, v);
    const out = new Uint8Array(8);
    for (let i = 0; i < 8; i++) { out[i] = Number(x & 0xffn); x >>= 8n; }
    return out;
}

function heliosV5(ts, aid) {
    const random = randUint32();
    const md5hex = bytesToHex(md5Bytes(concatBytes(le32Of(random), utf8ToBytes(aid))));
    const ascii = utf8ToBytes(md5hex);
    const w0 = le64(ascii, 0);
    const w1 = le64(ascii, 8);
    const queue = [le64(ascii, 16), le64(ascii, 24)];
    const table = [w0];
    let b0 = w0;
    let b8 = w1;
    for (let i = 0; i < 34; i++) {
        let x8 = BigInt.asUintN(64, BigInt.asUintN(64, rotr64(b8, 8)) + b0);
        x8 = BigInt.asUintN(64, x8 ^ BigInt(i));
        queue.push(x8);
        x8 = BigInt.asUintN(64, x8 ^ rotr64(b0, 61));
        table.push(x8);
        b0 = x8;
        b8 = queue.shift();
    }
    const text = utf8ToBytes(ts + '-' + V5_LICENSE + '-' + aid);
    const padding = 16 - (text.length % 16);
    const padded = new Uint8Array(text.length + padding).fill(padding);
    padded.set(text, 0);
    const out = [le32Of(random)];
    for (let at = 0; at < padded.length; at += 16) {
        let a = le64(padded, at);
        let b = le64(padded, at + 8);
        for (let i = 0; i < 34; i++) {
            b = BigInt.asUintN(64, table[i] ^ BigInt.asUintN(64, a + rotr64(b, 8)));
            a = BigInt.asUintN(64, b ^ rotr64(a, 61));
        }
        out.push(le64Bytes(a), le64Bytes(b));
    }
    return bytesToB64(concatBytes.apply(null, out));
}

// ---- xmxor（medusa 明文加密前置变换，蓝本 cjs 1:1） ----

function xmxor(data, key) {
    const encoded = new Int32Array(data.length);
    for (let i = 0; i < data.length; i++) {
        const at = (i * 4) & 28;
        const d0 = key[at] & 255;
        const d1 = key[at + 1] & 255;
        const v = data[i] & 255;
        let d2 = ((((v << 4) | (v >>> 4)) & 255) + d0) | 0;
        d2 = (~d2) ^ d1;
        d2 = (((d2 & 255) << 3) | ((d2 & 255) >>> 5)) & 255;
        d2 = (d2 + d1) & 255;
        d2 = (d2 ^ d0) & 255;
        encoded[data.length - i - 1] = (~d2) & 255;
    }
    const last = (encoded[encoded.length - 1] ^ encoded[encoded.length - 2]) & 255;
    const first = encoded[0];
    encoded[0] = ((~last) + first) & 255;
    encoded[1] = ((encoded[0] ^ encoded[encoded.length - 1] ^ 254) + encoded[1]) & 255;
    encoded[2] = (encoded[2] + ((last - first)
        ^ (((encoded[1] << 3) | (encoded[1] >>> 5)) & 255) ^ 2)) & 255;
    for (let i = 0; i < encoded.length - 4; i++) {
        const temp = ((((encoded[i + 2] << 3) | (encoded[i + 2] >>> 5)) & 255)
            ^ encoded[i + 1] ^ (i + 3)) | 0;
        encoded[i + 3] = ((~temp) + encoded[i + 3]) & 255;
    }
    encoded[encoded.length - 1] ^= encoded[encoded.length - 2];
    let sum = 0;
    for (let i = 0; i < encoded.length - 1; i++) sum += encoded[i + 1];
    encoded[0] = ((encoded[0] ^ encoded[1]) + sum) & 255;
    const out = new Uint8Array(encoded.length);
    for (let i = 0; i < out.length; i++) out[i] = encoded[i] & 255;
    return out;
}

// ---- encode-only protobuf（蓝本 ProtoBuf.kt：varint 一律截断为无符号 32 位） ----

function v5Varint(out, v) {
    let n = v >>> 0;
    while (n >= 128) { out.push((n & 127) | 128); n >>>= 7; }
    out.push(n);
}

function v5FieldVarint(idx, value) {
    const out = [];
    v5Varint(out, (idx << 3) >>> 0);
    v5Varint(out, value);
    return new Uint8Array(out);
}

function v5FieldBytes(idx, data) {
    const head = [];
    v5Varint(head, (((idx << 3) | 2) >>> 0));
    v5Varint(head, data.length);
    return concatBytes(new Uint8Array(head), data);
}

function v5FieldSint(idx, value) {
    return v5FieldVarint(idx, value < 0 ? (-value * 2 - 1) : value * 2);
}

function v5FieldStr(idx, value) {
    return v5FieldBytes(idx, utf8ToBytes(String(value)));
}

function v5Proto() {
    return concatBytes.apply(null, Array.prototype.slice.call(arguments));
}

// ---- v5 AES 变体（v04.10.03 协议专用；蓝图 AesV3 v5 分支 1:1——box/con/order/init/wire/compact 全 v5 表） ----

const V5_CONS5 = [[2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0], [2, 3, 1, 0]];
const V5_ORDERS5 = [
    [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
    [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
    [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
    [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7],
];
const V5_INITS5 = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9];

function v5Xt(x) {
    return ((x << 1) ^ ((x & 128) !== 0 ? 0x1b : 0)) & 255;
}

function v5AesMix(rows) {
    for (let i = 0; i < 4; i++) {
        const t = (rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]) | 0;
        const u0 = rows[0][i];
        rows[0][i] = (rows[0][i] ^ t ^ v5Xt(rows[0][i] ^ rows[1][i])) & 255;
        rows[1][i] = (rows[1][i] ^ t ^ v5Xt(rows[1][i] ^ rows[2][i])) & 255;
        rows[2][i] = (rows[2][i] ^ t ^ v5Xt(rows[2][i] ^ rows[3][i])) & 255;
        rows[3][i] = (rows[3][i] ^ t ^ v5Xt(rows[3][i] ^ u0)) & 255;
    }
}

class AesV3V5 {
    constructor(key, khronos) {
        this.wordSize = khronos & 3;
        this.box = V5_SBOX.subarray(this.wordSize * 256, (this.wordSize + 1) * 256);
        this.con = V5_CONS5[this.wordSize];
        this.order = V5_ORDERS5[this.wordSize];
        const init = V5_INITS5[this.wordSize] | 0;
        const initial = new Uint8Array(16);
        for (let i = 0; i < 4; i++) initial.set(le32Of(init), i * 4);
        const expanded = new Int32Array(48);
        for (let i = 0; i < 16; i++) expanded[i] = (initial[i] ^ key[i]) & 255;
        let rounds = 8;
        for (let i = 4; i < 12; i++) {
            const at = 4 * (i - 1);
            let a = expanded[at] & 255;
            let b = expanded[at + 1] & 255;
            let c = expanded[at + 2] & 255;
            let d = expanded[at + 3] & 255;
            if ((i & 3) === 0) {
                // init 为带符号 int（0xbbb5de72 等超 2^31），>> 算术右移依赖符号扩展
                const t = ((init >> (rounds & 24)) ^ this.box[b]) & 255;
                b = this.box[c];
                c = this.box[d];
                d = this.box[a];
                a = t;
            }
            rounds += 2;
            expanded[at + 4] = (a ^ expanded[at - 12]) & 255;
            expanded[at + 5] = (b ^ expanded[at - 11]) & 255;
            expanded[at + 6] = (c ^ expanded[at - 10]) & 255;
            expanded[at + 7] = (d ^ expanded[at - 9]) & 255;
        }
        this.keys = [];
        for (let i = 0; i < 12; i++) {
            const row = [];
            for (let k = 0; k < 4; k++) row.push(expanded[i * 4 + k] & 255);
            this.keys.push(row);
        }
    }

    addCon(rows, base) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = (rows[i][j] ^ this.keys[base + i][this.con[j]]) & 255;
        }
    }

    add(rows, base) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = (rows[i][j] ^ this.keys[base + i][j]) & 255;
        }
    }

    sub(rows) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = this.box[rows[i][j]] & 255;
        }
        const old = rows.map(function (r) { return r.slice(); });
        for (let i = 0; i < 4; i++) rows[i] = old[this.con[i]];
    }

    shift(rows) {
        const b = new Int32Array(16);
        for (let i = 0; i < 16; i++) b[i] = rows[(i / 4) | 0][i % 4];
        for (let i = 0; i < 16; i++) rows[(i / 4) | 0][i % 4] = b[this.order[i]];
    }

    shiftCon(rows) {
        const old = rows.map(function (r) { return r.slice(); });
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = old[i][this.con[j]];
        }
    }

    block(value) {
        const rows = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = value[i * 4 + j] & 255;
        }
        this.addCon(rows, 0);
        for (let i = 1; i < 3; i++) {
            this.sub(rows);
            this.shift(rows);
            if (i === 1) {
                this.shiftCon(rows);
                v5AesMix(rows);
            }
            this.addCon(rows, i * 4);
        }
        this.add(rows, 4);
        const out = new Uint8Array(16);
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) out[i * 4 + j] = rows[i][j] & 255;
        }
        return out;
    }

    encrypt(source, iv) {
        const wire = [6, 5, 3, 4, 2, 7, 1, 0];
        const compact = [1, 7, 3, 6, 2, 0, 4, 5];
        const plaintext = new Uint8Array(32);
        for (let i = 0; i < 31; i++) {
            let acc = 0;
            for (let j = 0; j < 8; j++) {
                acc |= (((source[i * 8 + j] & 255) >>> wire[j]) & 1) << compact[j];
            }
            plaintext[i] = acc & 255;
        }
        plaintext[31] = 1;
        const first = this.block(xorOf(plaintext, 0, 16, iv));
        const key = concatBytes(first, this.block(xorOf(plaintext, 16, 16, first)));
        const out = source.slice();
        for (let i = 0; i < 31; i++) {
            for (let j = 0; j < 8; j++) {
                const at = i * 8 + j;
                out[at] = ((out[at] & 255) & ~(1 << wire[j])) | (((key[i] & 255) >>> compact[j]) & 1) << wire[j];
            }
        }
        return concatBytes(new Uint8Array([key[31] & 255]), out);
    }
}

/**
 * v5 medusa 签名（蓝图 Signer.medusaV5 口径 1:1）：message 骨架 v04.10.03 协议——
 * f1=V5_MAGIC、f2=5、f6=V5_LICENSE、f8="v04.10.03-ml-android"、f9=0x040a0300、
 * f21=V5_FIELD21(312)；设备身份明文（f4/f5/f23.deviceInfo）必须与 query 注册身份一致；
 * aid 参数化（novelapp=1967/novelread=8662）；packed 首字节 0xca（旧协议 0x35），
 * AES 外层密钥/IV 派生自 V5_SIGN_KEY 的 MD5 分段。
 */
function medusaV5(url, body, ts, who) {
    const queryStr = url.substring(url.indexOf('?') + 1);
    const querySm3 = sm3(utf8ToBytes(queryStr));
    const bodyMd5 = body != null && body.length > 0 ? md5Bytes(body) : new Uint8Array(16);
    const f13 = hashF13v5(querySm3, bodyMd5, ts);
    const flags = new Uint8Array(8);
    const version = String(who.version_name || '');
    const aid = who.aid != null ? String(who.aid) : '8662';
    const deviceInfo = v5Proto(
        v5FieldSint(1, 1), v5FieldSint(2, 2), v5FieldStr(3, aid),
        v5FieldStr(4, String(who.device_id || '')), v5FieldStr(5, V5_PROCESS_NONCE),
        v5FieldStr(6, '!noperm!'), v5FieldStr(12, 'Asia/Shanghai,8'),
        v5FieldStr(13, 'zh_CN'), v5FieldStr(22, String(who.os_version || '')),
        v5FieldSint(25, V5_PROCESS_STARTED), v5FieldStr(30, String(who.device_type || '')),
        v5FieldStr(31, 'HONOR'), v5FieldStr(32, String(who.device_type || '')),
        v5FieldStr(34, 'HONOR'));
    const env = v5Proto(
        v5FieldStr(6, 'v04.10.03.04-bugfix'), v5FieldStr(8, String(who.channel || '')),
        v5FieldBytes(12, deviceInfo), v5FieldStr(14, version));
    const nested = v5Proto(v5FieldSint(1, 1), v5FieldSint(2, 1), v5FieldSint(3, 1), v5FieldSint(5, 1));
    const messageRand = randUint32();
    const message = v5Proto(
        v5FieldBytes(1, V5_MAGIC),
        v5FieldSint(2, 5),
        v5FieldSint(3, messageRand >>> 0),
        v5FieldStr(4, aid),
        v5FieldStr(5, String(who.device_id || '')),
        v5FieldStr(6, V5_LICENSE),
        v5FieldStr(7, version),
        v5FieldStr(8, 'v04.10.03-ml-android'),
        v5FieldSint(9, 0x040a0300),
        v5FieldBytes(10, flags),
        v5FieldSint(12, ts >>> 0),
        v5FieldBytes(13, f13),
        v5FieldBytes(14, querySm3.subarray(0, 6)),
        v5FieldBytes(15, nested),
        v5FieldSint(17, ts >>> 0),
        v5FieldStr(20, 'none'),
        v5FieldSint(21, V5_FIELD21),
        v5FieldBytes(23, env),
        v5FieldStr(24, '{"cmr":16777216,"cmr2":16777216,"un_h":11,"vpn":0,'
            + '"kd":0,"dyn":"","do":1,"tk":true}'));
    const nonce = randUint32();
    const hash = sm3(concatBytes(concatBytes(V5_SIGN_KEY, le32Of(nonce)), V5_SIGN_KEY));
    const high = (nonce >>> 16) & 255;
    const seedV = (~(((high << 11) | (nonce >>> 24)) ^ (high >>> 5) ^ high)) | 0;
    const seed = le32Of(seedV);
    const transformed = concatBytes(flags, xmxor(message, hash));
    for (let i = 0, j2 = transformed.length - 1; i < j2; i++, j2--) {
        const t2 = transformed[i];
        transformed[i] = transformed[j2];
        transformed[j2] = t2;
    }
    for (let i = 0; i < transformed.length; i++) transformed[i] ^= seed[(~i) & 3];
    const check = 0x18000001 | ((querySm3[0] & 255) & 63) << 14 | ((f13[0] & 255) & 63) << 8;
    const xmRand = randUint32();
    const packed = concatBytes(new Uint8Array([0xca]),
        concatBytes(le32Of(xmRand), concatBytes(le32Of(check), concatBytes(transformed,
            new Uint8Array([(nonce >>> 16) & 255, (nonce >>> 24) & 255])))));
    const encrypted = new AesV3V5(md5Bytes(V5_SIGN_KEY.subarray(0, 16)), ts)
        .encrypt(packed, md5Bytes(V5_SIGN_KEY.subarray(16, 32)));
    const prefix = concatBytes(le32Of(5), V5_MAGIC);
    const tsLe = le32Of(ts);
    for (let i = 0; i < prefix.length; i++) prefix[i] = (prefix[i] & 255) ^ (tsLe[i & 3] & 255);
    const tail = new Uint8Array([nonce & 255, (nonce >>> 8) & 255, 0, 1]);
    return bytesToB64(concatBytes(prefix, concatBytes(tail, encrypted)));
}

// ---- v5 请求形态（preload / current / directory；参数集与 Java 1:1） ----

/** Java URLEncoder.encode(v,"UTF-8") + '+'→%20 + '%7E'→~ 净效果（保留 A-Za-z0-9 . - _ * ~）。 */
function encodeValueQ(v) {
    const bytes = utf8ToBytes(String(v));
    let sb = '';
    for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i] & 255;
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
            || c === 0x2e || c === 0x2d || c === 0x5f || c === 0x2a || c === 0x7e) {
            sb += String.fromCharCode(c);
        } else if (c === 0x20) {
            sb += '%20';
        } else {
            sb += '%' + (c < 16 ? '0' : '') + c.toString(16).toUpperCase();
        }
    }
    return sb;
}

/** encodeQuery（v5 抖动用；JS 对象插入序 = Java LinkedHashMap 保序语义）。 */
function encodeQueryV5(values) {
    const sb = [];
    for (const k of Object.keys(values)) sb.push(encodeValueQ(k) + '=' + encodeValueQ(values[k]));
    return sb.join('&');
}

/** v5 novelapp（播放形态）公共参数集。 */
function v5NovelappValues(dev) {
    return {
        aid: '1967', app_name: 'novelapp', version_code: '7727526', version_name: '7.72.75.26',
        update_version_code: '7727526', manifest_version_code: '7727526', os: 'android', ssmix: 'a',
        channel: 'xiaomi_1967_64', device_platform: 'android', device_type: 'MI 12', device_brand: 'Xiaomi',
        os_version: '13', os_api: '29', ac: 'wifi', language: 'zh', host_abi: 'arm64-v8a',
        iid: String(dev.install_id || ''), cdid: String(dev.cdid || ''), device_id: String(dev.device_id || ''),
    };
}

/** _rticket 票据抖动凑 v5 分支（上限 1024 次，蓝图 signPlayback 口径）。 */
async function jitterQueryV5(values, body, ts) {
    for (let offset = 0; offset <= 1023; offset++) {
        const ticket = Date.now() + offset;
        const vals = Object.assign({}, values);
        vals._rticket = String(ticket);
        const q = encodeQueryV5(vals);
        if (branchOfV5(q, body, ts) === 0) return q;
    }
    throw new Error('v5 签名分支抖动失败（1024 次）');
}

function v5PlayHeaders(url, body, ts, values) {
    const headers = {
        'x-khronos': String(ts),
        'x-helios': heliosV5(ts, '1967'),
        'x-medusa': medusaV5(url, body, ts, values),
        'Content-Type': 'application/json; charset=utf-8',
        'x-ss-stub': md5Hex(body).toUpperCase(),
        'User-Agent': V5_UA,
        'Accept': 'application/json',
        'Content-Encoding': 'gzip',
    };
    return headers;
}

/**
 * v5 preload 播放模型（2026-11-24 novelapp 探针实测形态）：
 * POST multi_video_model/preload/v1，body gzip（Content-Encoding: gzip），
 * x-ss-stub = gzip 后 MD5 大写。响应 data[vid]（expire_time + video_model），交 pickStream 兼容解析。
 */
async function preloadModelV5(vid) {
    const dev = await device();
    const values = v5NovelappValues(dev);
    const payload = '{"biz_param":{"detail_page_version":0,"device_level":2,'
        + '"disable_digg_stat":false,"disable_video_relate_book":false,'
        + '"need_all_video_definition":true,"need_mp4_align":false,'
        + '"use_os_player":false,"use_server_dns":false,"video_platform":1024},'
        + '"mixed_video_id_map":{"1004":["' + vid + '"]},"dr_scene":"preload"}';
    const body = pako.gzip(utf8ToBytes(payload));
    const ts = Math.floor(Date.now() / 1000);
    const query = await jitterQueryV5(values, body, ts);
    const url = V5_PRELOAD_URL + '?' + query;
    const respText = (await text(url, 'POST', body, v5PlayHeaders(url, body, ts, values))).trim();
    log('preload-v5 respLen=' + respText.length);
    if (!respText) return null;
    const resp = safeParse(respText);
    const code = resp.code != null ? String(resp.code) : (resp.Code != null ? String(resp.Code) : '-1');
    if (code !== '0') return null;
    return respText;
}

/**
 * v5 单集播放形态 video-model-current（2026-11-28 蓝图 0.1.40，官方当前客户端唯一实测可用，首选）：
 * POST /novel/player/video_model/v1/，body={video_id,biz_param} gzip + x-ss-stub。
 * 响应单集形态 data.video_model（校验 data.video_id 防串集），兼容批量形态 data[vid].video_model。
 */
async function videoModelCurrentV5(vid) {
    const dev = await device();
    const values = v5NovelappValues(dev);
    const payload = '{"video_id":"' + vid + '","biz_param":{"detail_page_version":0,'
        + '"device_level":2,"disable_digg_stat":false,"disable_video_relate_book":false,'
        + '"need_all_video_definition":true,"need_mp4_align":false,'
        + '"use_os_player":false,"use_server_dns":false,"video_platform":1024}}';
    const body = pako.gzip(utf8ToBytes(payload));
    const ts = Math.floor(Date.now() / 1000);
    const query = await jitterQueryV5(values, body, ts);
    const url = V5_CURRENT_URL + '?' + query;
    const respText = (await text(url, 'POST', body, v5PlayHeaders(url, body, ts, values))).trim();
    log('current-v5 respLen=' + respText.length);
    if (!respText) return null;
    const root = safeParse(respText);
    const code = root.code != null ? (root.code | 0) : (root.Code != null ? (root.Code | 0) : -1);
    if (code !== 0) {
        log('current-v5 code=' + code);
        return null;
    }
    const data = root.data;
    if (!data) return null;
    // 蓝本校验：返回的剧集标识与请求不符直接判失败（防串集）
    const explicitId = String(data.video_id || '');
    if (explicitId && explicitId !== String(vid)) {
        log('current-v5 剧集标识不符 vid=' + vid + ' resp=' + explicitId);
        return null;
    }
    // 两种响应形态都出现过：data[vid].video_model（批量）与 data.video_model（单集，官方当前）
    let raw = data.video_model != null ? data.video_model : null;
    if (raw == null) {
        const row = data[String(vid)];
        if (row && typeof row === 'object') raw = row.video_model;
    }
    let normalized = null;
    if (raw && typeof raw === 'object') normalized = JSON.stringify(raw);
    else if (typeof raw === 'string') normalized = raw;
    if (normalized == null) return null;
    // pickStream 兼容两种外层结构，统一回单集包
    return JSON.stringify({ code: 0, data: { video_model: normalized } });
}

/**
 * App 目录接口分集兜底（2026-11-28 蓝图 0.1.41 appDirectoryEpisodes）：
 * GET /reading/bookapi/directory/all_items/v/?book_id=<series_id>，novelread 8662/74532
 * 参数集 + v5 签名（无 body GET，helios aid 用 values 里的 8662）。返回纯数字 vid 全集；失败回空列表。
 */
async function appDirectoryVids(seriesId) {
    const out = [];
    try {
        const dev = await device();
        const values = {
            aid: '8662', app_name: 'novelread', version_code: '74532', version_name: '7.4.5.32',
            channel: 'update_64', device_platform: 'android', device_type: '25053RT47C', device_brand: 'Redmi',
            os_version: '16', os_api: '36',
            iid: String(dev.install_id || ''), cdid: String(dev.cdid || ''), device_id: String(dev.device_id || ''),
            book_id: String(seriesId),
        };
        const ts = Math.floor(Date.now() / 1000);
        const query = await jitterQueryV5(values, null, ts);
        const url = V5_DIRECTORY_URL + '?' + query;
        const headers = {
            'x-khronos': String(ts),
            'x-helios': heliosV5(ts, '8662'),
            'x-medusa': medusaV5(url, null, ts, values),
            'Accept': 'application/json',
        };
        const respText = (await text(url, 'GET', null, headers)).trim();
        log('directory respLen=' + respText.length);
        if (!respText) return out;
        const root = safeParse(respText);
        if ((root.code | 0) !== 0) return out;
        const data = root.data;
        if (!data) return out;
        const list = data.item_data_list;
        if (!list) return out;
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            const vid = item ? String(item.item_id || '') : '';
            if (vid) out.push(vid);
        }
    } catch (e) {
        log('directory FAIL sid=' + seriesId + ' : ' + (e && e.message || e));
        out.length = 0;
    }
    return out;
}

// ============================ 取流主流程（形态轮换） ============================

/** 旧 551 Argus 签名 POST video_model/v1（遗留兜底形态，单次尝试，2026-11-24 从 stream() 抽取）。 */
async function streamV1Argus(vid) {
    const bodyObj = {
        video_id: String(vid),
        content_type: 1004,
        biz_param: {
            detail_page_version: 0,
            device_level: 3,
            disable_digg_stat: false,
            disable_video_relate_book: false,
            from_video_id: '',
            need_all_video_definition: true,
            need_mp4_align: false,
            source: 4,
            use_os_player: false,
            use_server_dns: false,
            video_platform: 3,
        },
    };
    const body = utf8ToBytes(JSON.stringify(bodyObj));
    const dev = await device();
    const query = 'iid=' + (dev.install_id || '')
        + '&device_id=' + (dev.device_id || '')
        + '&aid=1967&app_name=novelapp&version_code=72132'
        + '&version_name=7.2.1.32&device_platform=android&device_brand=Xiaomi'
        + '&os_version=13&cdid=' + (dev.cdid || '')
        + '&_rticket=' + Date.now();
    const headers = {
        'User-Agent': STREAM_UA,
        'Content-Type': 'application/json; charset=utf-8',
        'Accept': 'application/json; charset=utf-8,application/x-protobuf',
        'Accept-Encoding': 'identity',
    };
    const sig = playerHeaders(query, body, Math.floor(Date.now() / 1000));
    for (const k in sig) headers[k] = sig[k];
    const r = (await text(STREAM_API + '?' + query, 'POST', body, headers)).trim();
    log('v1-argus respLen=' + r.length);
    if (!r) return null;
    return r;
}

/**
 * 取流：形态固定轮换 current-v5（首选）×2 → preload-v5 ×2 → v1-argus（旧 551 兜底）×2，
 * 各 700ms 间隔；仅 v1 两连败才 rotateDevice（旧形态空响应重注册自愈）。
 * 总窗口 ~6s < 壳 15s 播放超时。
 */
async function stream(vid) {
    const cached = streamCacheGet(vid);
    if (cached) return cached;
    const shapes = ['current-v5', 'preload-v5', 'v1-argus'];
    let resp = null;
    let usedShape = null;
    let rotated = false;
    for (const shape of shapes) {
        for (let attempt = 1; attempt <= 2 && resp == null; attempt++) {
            if (attempt > 1) sleepBusy(700);
            try {
                if (shape === 'current-v5') resp = await videoModelCurrentV5(vid);
                else if (shape === 'preload-v5') resp = await preloadModelV5(vid);
                else resp = await streamV1Argus(vid);
                if (resp != null) log(shape + ' OK vid=' + vid);
            } catch (e) {
                log(shape + ' attempt#' + attempt + ' FAIL: ' + (e && e.message || e));
            }
            if (resp == null && !rotated) {
                // 空响应软拒（主形态对空响应返回 null 不抛异常，catch 捕不到）：
                // 设备被播放接口拉黑特征 → 重注册匿名设备自愈（tsukiyo PR#30；
                // 与青果同判别面——SIGPROBE 2026-12-17 真机实证设备陈旧为 200+0
                // 唯一变量）。原实现仅在 v1-argus 两连败后轮换且轮换后无重试，
                // 轮换发生在最后一次尝试之后等于无效。
                rotated = true;
                log(shape + ' attempt#' + attempt + ' 空响应（设备软拒特征）→ 重注册设备');
                await rotateDevice();
            }
        }
        if (resp != null) {
            usedShape = shape;
            break;
        }
    }
    if (resp == null) {
        throw new Error('播放接口全部形态失败（current-v5/preload-v5/v1-argus 已轮换）');
    }
    log('stream shape=' + usedShape);
    const si = pickStream(resp);
    streamCachePut(vid, si);
    // prepare 预热 + 首窗就绪（批 R44 看门狗收口）：prepare 的 MP4 索引解析在
    // 手机 QuickJS 上 ~20s（青果真机实证 prepared cost=22987ms，仅首次执行、
    // 后续窗缓存命中 1ms）——若等播放器首请求才解析，8s 读超时/15s 起播看门狗
    // 必超时回退。提前到 stream 阶段 await（play 总耗时 < 45s 源超时）；预热后
    // 窗 0 已取字节放回缓存，播放器连上时首字节只剩宿主解密 ~1.3s。
    try {
        if (si.key) {
            const t0 = Date.now();
            winPrefetch(vid, si, 0);
            const w0 = await (winCacheTake(vid, 0) || range(si.url, 0, SEG_SIZE - 1));
            await prepareFor(vid, si, 0, w0.bytes);
            winCache[vid].set(0, Promise.resolve(w0));
            log('stream warmup prepared cost=' + (Date.now() - t0) + 'ms');
        }
    } catch (e) {
        log('stream warmup FAIL ' + e);
        try { winPrefetch(vid, si, 0); } catch (ignore) {}
    }
    log('stream done vid=' + vid + ' quality=' + si.quality + ' key=' + (si.key ? 'spade' : 'none'));
    return si;
}

/** 同步短眠（壳单线程执行器内仅限重试窗口的短时占用；QuickJS 无 sleep，忙等换算） */
function sleepBusy(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy */ }
}

// ============================ CDN 分段 ============================

/** 取 CDN 分段字节（Range GET），返回 {bytes, total}。
 * buffer=2：壳侧一次 JNI 返回 base64 字符串，比 buffer=1 逐字节构建 JSArray
 * （1MB = 100 万次数组 set）在 TV 盒子上快一个数量级且无 OOM 风险。 */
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
    const bytes = b64ToBytes(String(content));
    const cr = res.headers && (res.headers['content-range'] || res.headers['Content-Range']);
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

// ============================ MP4/CENC（蓝本 MediaCrypto.prepare/decrypt 同构） ============================

function boxOf(d, at, limit) {
    if (at < 0 || at + 8 > limit) return null;
    let size = u32read(d, at);
    let header = 8;
    if (size === 1) {
        if (at + 16 > limit) return null;
        size = Number(be64read(d, at + 8));
        header = 16;
    }
    if (size === 0) size = limit - at;
    if (size < header || size > limit - at) return null;
    return { start: at, end: at + size, body: at + header, type: ascii4(d, at + 4) };
}

function boxFind(d, type, start, limit) {
    for (let at = start; at <= limit - 8; at++) {
        if (d[at + 4] === type.charCodeAt(0)) {
            const b = boxOf(d, at, limit);
            if (b && type === b.type) return b;
        }
    }
    return null;
}

function ascii4(d, at) {
    return String.fromCharCode(d[at], d[at + 1], d[at + 2], d[at + 3]);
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
    const p = prepare(headerBody, si.key);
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

    const samples = [];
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
        const saiz = boxFind(data, 'saiz', stbl.body, stbl.end);
        const saio = boxFind(data, 'saio', stbl.body, stbl.end);
        const stsz = boxFind(data, 'stsz', stbl.body, stbl.end);
        const stsc = boxFind(data, 'stsc', stbl.body, stbl.end);
        let chunks = boxFind(data, 'stco', stbl.body, stbl.end);
        if (!chunks) chunks = boxFind(data, 'co64', stbl.body, stbl.end);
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
            offsets[i] = width === 8 ? Number(be64read(data, chunks.body + 8 + i * 8)) : u32read(data, chunks.body + 8 + i * 4);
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
        const sizeBase = saiz.body + 4 + (((data[saiz.body] << 24) | (data[saiz.body + 1] << 16) | (data[saiz.body + 2] << 8) | data[saiz.body + 3]) & 1 ? 8 : 0);
        if (sizeBase + 5 > saiz.end) throw new Error('辅助索引截断');
        const auxDefault = data[sizeBase] & 255;
        const auxCount = countOf(data, sizeBase + 1, saiz.end);
        if (auxCount !== n || (auxDefault === 0 && sizeBase + 5 + n > saiz.end)) throw new Error('辅助索引数量不一致');
        const auxSizes = new Int32Array(n);
        for (let i = 0; i < n; i++) auxSizes[i] = auxDefault > 0 ? auxDefault : data[sizeBase + 5 + i] & 255;

        // saio：body+4=count(4B)，body+8=offset（宽 4/8）
        const offsetBase = saio.body + 4 + (((data[saio.body] << 24) | (data[saio.body + 1] << 16) | (data[saio.body + 2] << 8) | data[saio.body + 3]) & 1 ? 8 : 0);
        const offsetWidth = (data[saio.body] & 255) === 1 ? 8 : 4;
        if (countOf(data, offsetBase, saio.end) !== 1 || offsetBase + 4 + offsetWidth > saio.end) {
            throw new Error('不支持的辅助索引布局');
        }
        let aux = offsetWidth === 8 ? Number(be64read(data, offsetBase + 4)) : u32read(data, offsetBase + 4);
        let auxTotal = 0;
        for (let i = 0; i < n; i++) auxTotal += auxSizes[i];
        if (aux < 0 || aux + auxTotal > data.length) throw new Error('辅助数据超出索引范围');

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
                const iv = data.slice(aux, aux + 8);
                const iv16 = new Uint8Array(16);
                iv16.set(iv, 0);
                if (auxSize === 8) {
                    samples.push({ start: position, end: position + length, encryptedOffset: 0, iv: iv16 });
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
                        if (encSize > 0) samples.push({ start: offset, end: offset + encSize, encryptedOffset: encrypted, iv: iv16 });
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

        // moov 改写：encv/enca → frma 原始编码，sinf → free 清零体
        let at = stbl.body;
        while (at + 8 <= stbl.end) {
            const sinf = boxFind(data, 'sinf', at, stbl.end);
            if (!sinf) break;
            const frma = boxFind(data, 'frma', sinf.body, sinf.end);
            if (!frma || frma.body + 4 > frma.end) throw new Error('原始编码格式缺失');
            const original = data.slice(frma.body, frma.body + 4);
            let entryAt = sinf.start - 1;
            while (entryAt >= stbl.body && 'encv' !== ascii4(data, entryAt) && 'enca' !== ascii4(data, entryAt)) {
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

    samples.sort(function (a, b) { return a.start - b.start; });
    for (let i = 1; i < samples.length; i++) {
        if (samples[i].start < samples[i - 1].end) throw new Error('视频样本重叠');
    }
    return { header: header.slice(0, moovEnd), samples: samples };
}

/** 分段解密（Java decryptBytes 1:1：header 拼回 + 逐样本 CTR） */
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
        // counter = BE(iv) + floor(relative/16)，128 位回绕
        const counter = (bytesToBigIntBE(s.iv) + BigInt(Math.floor(relative / 16))) & ((1n << 128n) - 1n);
        const cb = new Uint8Array(16);
        let c = counter;
        for (let j = 15; j >= 0; j--) { cb[j] = Number(c & 0xffn); c >>= 8n; }
        const seg = data.subarray(begin - start, stop - start);
        const input = new Uint8Array(skip + seg.length);
        input.set(seg, skip);
        jobs.push({ d: bytesToB64(input), c: bytesToB64(cb) });
        layout.push({ at: begin - start, skip: skip, len: input.length });
    }
    if (jobs.length === 0) return result;
    if (typeof _cencDecrypt === 'function') {
        // 宿主批量原生 AES-CTR（pointycastle SIC，BE 计数器语义与
        // counter = BE(iv)+n & 2^128-1 一致；设备 QuickJS 纯 JS 解密 1MB 窗
        // ~44s → 宿主 ~50ms，批 R44 根因⑥）。宿主按序返回各作业全量解密
        // （skip 填充态），JS 按 layout 裁剪回写。
        const t0 = Date.now();
        const jobsJson = JSON.stringify(jobs);
        const outB64 = await _cencDecrypt(bytesToB64(key), jobsJson);
        const outs = b64ToBytes(String(outB64));
        let expectLen = 0;
        for (const ly of layout) expectLen += ly.len;
        if (outs.length !== expectLen) {
            // 宿主往返异常（大 JSON 跨 isolate 截断候选）→ 诊断日志 + 纯 JS 兜底
            log('cenc host LEN MISMATCH outs=' + outs.length + ' expect=' + expectLen
                + ' jobs=' + jobs.length + ' jobsJson=' + jobsJson.length + ' outB64=' + outB64.length);
            return decryptJobsPureJS(key, jobs, layout, result);
        }
        log('cenc host ok jobs=' + jobs.length + ' len=' + expectLen + ' cost=' + (Date.now() - t0) + 'ms');
        let off = 0;
        for (const ly of layout) {
            result.set(outs.subarray(off + ly.skip, off + ly.len), ly.at);
            off += ly.len;
        }
        return result;
    }
    return decryptJobsPureJS(key, jobs, layout, result);
}

/** 纯 JS 逐作业 AES-CTR 降级（旧宿主/宿主异常兜底；xhs_sign.aesCtrDecrypt 同口径） */
function decryptJobsPureJS(key, jobs, layout, result) {
    for (let i = 0; i < jobs.length; i++) {
        const ly = layout[i];
        const input = b64ToBytes(jobs[i].d);
        const counter = bytesToBigIntBE(b64ToBytes(jobs[i].c));
        const decrypted = aesCtrDecrypt(key, counter, ly.skip, input);
        result.set(decrypted.subarray(ly.skip), ly.at);
    }
    return result;
}

// ============================ 弹幕（tsukiyo hongguoTV TimedComments 蓝本） ============================

const DM_COMMENT_HOST = 'https://api5-normal-sinfonlineb.fqnovel.com';
const DM_UA = 'com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
const DM_WINDOW_MS = 30000;
const DM_COUNT = 90;
const DM_MAX_WINDOWS = 40;

const dmVidSeries = {};  // vid → series_id（detail 时填充）

function dmProxyUrl(vid) {
    // Global.getProxy 已带 ?do=js，剥掉后拼弹幕分支
    const base = String(getProxy(true)).replace('?do=js', '');
    return base + '?do=danmu&siteKey=' + SITE_KEY + '&vid=' + vid;
}

/** 弹幕评论列表单窗请求（全套签名头） */
async function dmCommentWindow(vid, bookId, startMs, durationMs, cursor) {
    const business = {
        book_id: bookId,
        start_offset_time: startMs,
        playlet_item_duration: durationMs,
        need_danmaku_guide_type: [1, 3, 4, 2],
    };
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
        business_param: business,
    };
    const now = Date.now();
    const params = [
        ['aid', '8662'], ['app_name', 'novelread'], ['version_code', '73532'],
        ['version_name', '7.3.5.32'], ['manifest_version_code', '73532'], ['update_version_code', '73532'],
        ['channel', 'update_64'], ['device_platform', 'android'], ['os', 'android'], ['ssmix', 'a'],
        ['device_type', '25053RT47C'], ['device_brand', 'Redmi'], ['language', 'zh'], ['os_api', '36'],
        ['os_version', '16'], ['resolution', '1280*2772'], ['dpi', '520'], ['ac', 'wifi'],
        ['device_id', '7397450988462912345'], ['iid', '7397450988462912346'], ['_rticket', String(now)],
    ];
    const encoded = params.map(function (p) { return p[0] + '=' + encodeURIComponent(p[1]); }).join('&');

    const nonce = randomBytes(11);
    const first = (((nonce[0] & 255) % 7) + 1) << 5;
    const second = 0xe0 | (nonce[1] & 15);
    const argusRandom = (nonce[6] | (nonce[7] << 8) | (nonce[8] << 16) | (nonce[9] << 24)) >>> 0;
    const signCount = 2 + ((nonce[10] & 255) % 49) * 2;

    const headers = {
        'User-Agent': DM_UA,
        'Accept': 'application/json',
        'X-XS-From-Web': '0',
        'Sdk-Version': '2',
        'Comment-Source': '601',
        'Server-Channel': '1000',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Gorgon': dmGorgon(dmGorgonSeed(encoded, '', '', Math.floor(now / 1000)), first, second, 0),
        'X-Khronos': String(Math.floor(now / 1000)),
        'X-SS-Req-Ticket': String(now),
        'X-SS-STUB': '',
        'X-Argus': dmArgus(encoded, '', Math.floor(now / 1000), argusRandom, signCount),
        'X-Ladon': dmLadon(Math.floor(now / 1000), nonce.slice(2, 6)),
    };
    const res = await req(DM_COMMENT_HOST + '/novel/commentapi/comment/list/' + vid + '/v1/?' + encoded, {
        method: 'post',
        headers: headers,
        data: payload,
        postType: 'json',
        timeout: 15000,
    });
    return safeParse((res && res.content) || '{}');
}

function dmEscape(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** 窗口循环拉全集弹幕 → B 站 XML（异步宿主；窗间节流 300+rand×200ms，Java 同口径防风控） */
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
            const resp = await dmCommentWindow(vid, bookId, startMs, 0, cursor);
            if ((resp.code | 0) !== 0) {
                log('danmu window code=' + (resp.code | 0) + ' msg=' + (resp.message || resp.msg || ''));
                break;
            }
            const data = resp.data;
            if (!data) break;
            const extra = data.extra;
            let next = extra ? (extra.next_query_danmaku_list_time | 0) : startMs + DM_WINDOW_MS;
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
                    if (String(common.group_id || '') !== String(vid) || (common.status | 0) !== 1) continue;
                    const time = expand.offset_time != null ? expand.offset_time : -1;
                    let id = String(comment.comment_id || '');
                    if (id.length > 120) id = id.substring(0, 120);
                    let text = common.content ? String(common.content.text || '') : '';
                    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028\u2029]/g, ' ').trim();
                    if (text.length > 180) text = text.substring(0, 180);
                    if (!id || !text || seenIds[id]) continue;
                    seenIds[id] = 1;
                    xml.push('<d p="' + (time / 1000.0).toFixed(2) + ',1,25,16777215">' + dmEscape(text) + '</d>');
                    total++;
                }
            }
            if (!hasMore) break;
            startMs = next;
            cursor = nextCursor;
            sleepBusy(300 + Math.floor(Math.random() * 200));
        }
    } catch (e) {
        log('danmu fetch FAIL vid=' + vid + ' : ' + e);
    }
    xml.push('</i>');
    log('danmu fetch done vid=' + vid + ' series=' + bookId + ' windows=' + markers.length + ' count=' + total);
    return xml.join('');
}

// ============================ Spider 代理 ============================

async function proxyPlay(params) {
    const vid = params.vid;
    if (!vid || !/^\d+$/.test(String(vid))) {
        log('proxy invalid vid=' + vid);
        return null;
    }
    let rangeHeader = params['__range'];
    if (!rangeHeader) rangeHeader = params['range'];
    const m = rangeHeader ? /bytes=(\d+)-/.exec(String(rangeHeader)) : null;

    const si = await stream(vid);

    if (!m) {
        // 全量请求（无 Range——当前壳 _streamFullPlay 已注入 __range，此分支
        // 仅直连调试触达）：逐窗取流解密拼接 200 全量。注意：真机 QuickJS 内
        // 拼全量（多段取流+解密+base64）超 45s 引擎预算必被 interrupt 打断
        //（2026-12-17 真机实测）——主链路勿走此分支。
        const r0 = await range(si.url, 0, SEG_SIZE - 1);
        let total = r0.total;
        if (total <= 0) total = r0.bytes.length;
        const prepared = si.key ? await prepareFor(vid, si, total, r0.bytes)
            : { header: new Uint8Array(0), samples: [] };
        const parts = [];
        const d0 = await decryptBytes(r0.bytes, 0, si.key, prepared);
        if (!d0.length) return [404, 'text/plain', '', { 'Content-Length': '0' }];
        parts.push(d0);
        let done = d0.length;
        for (let start = SEG_SIZE; start < total; start += SEG_SIZE) {
            const r = await range(si.url, start, start + SEG_SIZE - 1);
            const dec = await decryptBytes(r.bytes, start, si.key, prepared);
            if (!dec.length) break;
            parts.push(dec);
            done += dec.length;
        }
        const full = new Uint8Array(done);
        let at = 0;
        for (const p of parts) { full.set(p, at); at += p.length; }
        log('proxy full vid=' + vid + ' bytes=' + full.length + ' total=' + total);
        return [200, 'video/mp4', bytesToB64(full), { 'Accept-Ranges': 'bytes' }, 1];
    }

    const start = parseInt(m[1], 10);
    const t0 = Date.now();
    log('proxyWin enter vid=' + vid + ' start=' + start);
    // 预取缓存优先（play() 预取窗 0 / 上一窗服务时预取本窗）；未命中现取并预取下一窗
    const pending = winCacheTake(vid, start);
    const r = pending ? await pending : await range(si.url, start, start + SEG_SIZE - 1);
    let total = r.total;
    if (total <= 0) total = start + r.bytes.length;
    log('proxyWin fetch got=' + r.bytes.length + ' total=' + total + ' cost=' + (Date.now() - t0) + 'ms');
    const prepared = si.key ? await prepareFor(vid, si, total, start === 0 ? r.bytes : null)
        : { header: new Uint8Array(0), samples: [] };
    // 首窗截半快出（批 R44 看门狗余量；置于 prepareFor 之后保 moov 解析用全窗）：
    // 预热窗 1MB 解密+marshal 在真机 ~9.6s 超 DefaultHttpDataSource 8s 读超时
    //（2026-12-17 真机实证 Source error）——首窗回吐 512KB 使解密/传输耗时减半
    //（~5-6s < 8s）。样本跨界由后续窗完整解密承接（decryptBytes 按窗内样本
    // 子集收集，窗外样本不丢）。
    if (start === 0 && r.bytes.length > SEG_SIZE / 2) {
        r.bytes = r.bytes.subarray(0, SEG_SIZE / 2);
    }
    log('proxyWin prepared cost=' + (Date.now() - t0) + 'ms');
    const decrypted = await decryptBytes(r.bytes, start, si.key, prepared);
    log('proxyWin decrypted len=' + decrypted.length + ' cost=' + (Date.now() - t0) + 'ms');
    try { winPrefetch(vid, si, start + SEG_SIZE); } catch (ignore) {}
    if (!decrypted.length) return [404, 'text/plain', '', { 'Content-Length': '0' }];
    const realEnd = start + decrypted.length - 1;
    return [206, 'video/mp4', bytesToB64(decrypted), { 'Content-Range': 'bytes ' + start + '-' + realEnd + '/' + total, 'Accept-Ranges': 'bytes' }, 1];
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
        log('proxy danmu FAIL vid=' + vid + ' : ' + e);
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
            vod_actor: '',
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
            log('home done cats=' + classes.length);
            return JSON.stringify({ class: classes });
        } catch (e) {
            log('home FAIL ' + e);
            return '';
        }
    },

    async homeVod() {
        try {
            const items = await appSearchPage('短剧', 1);
            return pageData(items, 1, 1, false);
        } catch (e) {
            log('homeVod FAIL ' + e);
            return '';
        }
    },

    async category(tid, pg, filter, extend) {
        let page = 1;
        try { page = Math.max(1, parseInt(String(pg == null ? '1' : pg).trim(), 10) || 1); } catch (e) {}
        let kw = String(tid == null ? '' : tid).trim();
        if (!kw) kw = '短剧';
        try {
            const items = await appSearchPage(kw, page);
            log('category done kw=' + kw + ' page=' + page + ' items=' + items.length);
            return pageData(items, page, items.length >= PAGE_SIZE ? page + 1 : page, items.length >= PAGE_SIZE);
        } catch (e) {
            log('category FAIL kw=' + kw + ' : ' + e);
            return pageData([], page, page, false);
        }
    },

    async search(wd, quick, pg) {
        let page = 1;
        try { page = Math.max(1, parseInt(String(pg == null ? '1' : pg).trim(), 10) || 1); } catch (e) {}
        const keyword = String(wd == null ? '' : wd).trim();
        log('search enter kw=[' + keyword + '] page=' + page);
        if (!keyword || keyword.length > 80) return pageData([], page, page, false);
        try {
            const items = await appSearchPage(keyword, page);
            log('search done kw=[' + keyword + '] items=' + items.length);
            return pageData(items, page, items.length >= PAGE_SIZE ? page + 1 : page, items.length >= PAGE_SIZE);
        } catch (e) {
            log('search FAIL kw=[' + keyword + '] : ' + e);
            return pageData([], page, page, false);
        }
    },

    async detail(id) {
        const t0 = Date.now();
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
            } catch (e2) {
                log('detailAll FAIL id=' + sid + ' → appDirectory 兜底 : ' + (e2 && e2.message || e2));
            }
            // 2026-11-28 蓝本 0.1.41 兜底：video_detail 分集不全/被关时走 App 目录接口
            // （纯数字 item_id 全集，data.item_data_list[].item_id）
            if (all == null) {
                const dvids = await appDirectoryVids(sid);
                if (!dvids.length) throw new Error('video_list 空');
                eps = [];
                for (let i = 0; i < dvids.length; i++) eps.push({ vid: dvids[i] });
                vd = {};
                log('detail vids from appDirectory n=' + dvids.length);
            }
            let name = String(vd.series_title || '');
            const cover = String(vd.series_cover || '');
            const intro = String(vd.series_intro || '');
            let badge = String(vd.episode_right_text || '');
            if (!name) name = '西红短剧 ' + sid;
            if (!badge) badge = '全' + eps.length + '集';
            const play = [];
            for (let i = 0; i < eps.length; i++) {
                play.push('第' + ('0' + (i + 1)).slice(-2) + '集$' + eps[i].vid);
                dmVidSeries[String(eps[i].vid)] = sid;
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
            log('detail done id=' + sid + ' name=' + name + ' eps=' + eps.length + ' cost=' + (Date.now() - t0) + 'ms');
            return JSON.stringify({ code: 1, list: [v] });
        } catch (e) {
            log('detail FAIL ' + (e && e.message || e));
            return '';
        }
    },

    async play(flag, id, vipFlags) {
        const t0 = Date.now();
        try {
            // 取流+预热（批 R44，对齐青果 async play 形态）：play 即 await stream()
            // （缓存命中复用 / MISS 全新取流+prepare 预热 ~13-20s < 45s 源超时），
            // 播放器连上代理时首窗命中 winCache（fetch ~1ms + 宿主解密 ~3s）。
            // 原懒设计（同步拼 proxy:// 不取流）下取流/预热落在 proxy 首窗链路里
            // （+12-16s 叠加）必超 8s 读超时（真机实证首窗 18.8-23.4s Source error）。
            await stream(String(id));
            log('play id=' + id + ' cost=' + (Date.now() - t0) + 'ms');
            return JSON.stringify({
                parse: 0,
                playUrl: '',
                header: {},
                flag: flag || '西红短剧',
                url: 'proxy://do=play&siteKey=' + SITE_KEY + '&vid=' + id,
                danmaku: dmProxyUrl(String(id)),
            });
        } catch (e) {
            log('play FAIL id=' + id + ' : ' + e);
            return JSON.stringify({ msg: '获取播放数据失败：' + (e && e.message || e), flag: flag || '西红短剧', url: '', parse: 0 });
        }
    },

    async proxy(params) {
        try {
            if (params.do === 'danmu') return await proxyDanmu(params);
            if (params.do !== 'play') return null;
            return await proxyPlay(params);
        } catch (e) {
            log('proxy FAIL vid=' + params.vid + ' : ' + e);
            return [500, 'text/plain', '', { 'Content-Length': '0' }];
        }
    },
};
