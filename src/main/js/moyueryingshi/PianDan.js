/**
 * PianDan.js — 摸鱼儿·智能海报墙（片单）JS 版（catvod JsSpider 协议）
 *
 * 移植自（1:1 逻辑对齐）：
 *   E:\HelloWorld\project\kele\src\ysc\diy\摸鱼儿\readable_sources\com\github\catvod\spider\PianDan.java
 *   （4350 行反编译可读源，字符串已内联；private synthetic $host$xxx 即真实逻辑；
 *     FishCrypto.beginHostEntry/endHostEntry 包装与 Init.init(context) 按约定丢弃）
 *
 * 依赖原类（raw_base/sources/com/github/catvod/spider/merge/）：
 *   p010l/a.java        配置单例（smart_poster_wall_config）
 *   A/AbstractC0251e    行为记录/追更/AI 状态存储（smart_behavior/history/follows）
 *   A/U0.java           首页菜单启用/排序持久化（poster_*_home_menu）
 *   A/X1.java           HTTP（X/M/J/w）与 jsoup（L）
 *   A/AbstractC0302v0   图标资产名（F1/O1/c0/I/k/c/a0/v1/d1）
 *   A/AbstractC0309x1   o() 串尾截断；A/AbstractC0303v1 AI 提示词/SHA-256
 *   D/b.java            串拼接工具；p001b/{g,k,b,c,d,i}.java Result/Vod/筛选/样式
 *   p017u/L.java        排序比较器；p022z/P1.java 设置入口表（c0）
 *   ProxyOrigin.java    buildTmdbImageUrl
 *
 * 移植差异（壳协议约束，输出语义不变）：
 *  1. C0297t1 加密文件存储 → 宿主 local KV（h()→local.get、j()→local.set；无 local 时降级为空）；
 *  2. Android 线程/Handler/UI 不可复现：InitOrigin.run/execute 调度点保留但为 no-op——
 *     AI 后台生成（M case0）、追更自动刷新（RunnableC0242b case9）、追更提醒通知（RunnableC0341a case7）
 *     不执行；poster_recommend 首屏与 Java「后台任务未完成」状态一致（仅口味画像卡）；
 *  3. 宿主 req 信封无状态码：w() 以「正文为空」判定失败（状态 0）；X1.M 只保留正文；
 *  4. ProxyOrigin.buildTmdbImageUrl 原经本地代理 do=tmdb_image（JS 壳无此处理器），
 *     改为 imageBase+path 直拼（与 Java 代理内部解析等价），绝对 URL 原样返回；
 *  5. v0 图标为 App 资源名（N1.u 运行时前缀不可知），JS 置空前缀仅保留文件名；
 *  6. P1.c0 设置入口（action / detail 非 msearch 分支）为 Android 弹窗：JS 保留 id 表、执行 no-op；
 *  7. 多线程并发（P 验证/AI 3 任务）改串行；Collections.sort → Array.sort（稳定）；
 *     SimpleDateFormat → 本地时区手工格式化；String.hashCode → Java 算法复刻（TMDB 缓存键）；
 *  8. play/proxy Java 未实现，不导出；公共静态入口按 named export 保留
 *     （onBehaviorRecorded/addFollow/searchFollowCandidates/refreshAiNow/cancelAiUpdates/
 *       posterHomeIds/posterHomeMenu/posterHomeNames/posterSettingVods/isFollowHomeEnabled/
 *       isHomeMenuReady/setFollowHomeEnabled 等）。
 *
 * 宿主依赖：req/joinUrl/console/local（可选）；muCore.js；lib/cheerio.min.js；lib/crypto-js.js。
 */

// 副作用 import：挂载 globalThis.CryptoJS（SHA-256 指纹用）
import '../lib/crypto-js.js';
import cheerio from '../lib/cheerio.min.js';
import {
    httpGet, httpPost, bodyOf,
    vod as muVod, pageData, detailData, javaUrlEncode,
    joinUrlSafe, tryParse, log,
} from './muCore.js';

// ============================ 常量 ============================

const MAXI = 2147483647;              // Integer.MAX_VALUE（g.o 钳位）
const LMAX = 9223372036854775807;     // Long.MAX_VALUE（airedAt 占位）
const ICON_BASE = '';                 // Java 侧 N1.u 运行时资源前缀，JS 不可知 → 置空
const DOUBAN_KEY = '0ac44ae016490db2204ce0a042db2916';
const DOUBAN_PIC_SUFFIX = '@Referer=https://api.douban.com/@User-Agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const TMDB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const TRAKT_KEY = '95b59922670c84040db3632c7aac6f33704f6ffe5cbf3113a056e37cb45cb482';

// ============================ 小工具 ============================

function jHash(s) { // java.lang.String.hashCode()
    let h = 0;
    const t = String(s);
    for (let i = 0; i < t.length; i++) h = (Math.imul(31, h) + t.charCodeAt(i)) | 0;
    return h;
}

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/** SimpleDateFormat("yyyy-MM-dd") 本地时区。 */
function fmtDate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

/** PianDan.g0(offset)：今天 + offset 天。 */
function g0(offset) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return fmtDate(d);
}

/** SimpleDateFormat("HH:mm")。 */
function fmtHHmm(d) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

/** String.format(Locale.US, "%.1f", v)。 */
function fmt1f(v) {
    return (Math.round(v * 10) / 10).toFixed(1);
}

/** Java compareTo 语义数值化。 */
function cmpS(a, b) {
    const x = String(a === undefined || a === null ? '' : a);
    const y = String(b === undefined || b === null ? '' : b);
    return x < y ? -1 : (x > y ? 1 : 0);
}

function jCopy(o) {
    try { return o == null ? {} : JSON.parse(JSON.stringify(o)); } catch (e) { return {}; }
}

function jCopyA(a) {
    try { return a == null ? [] : JSON.parse(JSON.stringify(a)); } catch (e) { return []; }
}

function emptyObj() { return {}; }

function emptyArr() { return []; }

// ---- org.json optXXX → JS ----

function oS(o, k, d) {
    if (o == null) return d === undefined ? '' : d;
    let v = o[k];
    if (v === undefined || v === null) return d === undefined ? '' : d;
    if (typeof v === 'object') return d === undefined ? '' : d;
    if (typeof v === 'string') return v;
    return String(v);
}

function oI(o, k, d) {
    if (o == null) return d === undefined ? 0 : d;
    const v = o[k];
    if (typeof v === 'number' && isFinite(v)) return Math.floor(v);
    if (typeof v === 'string') {
        const t = v.trim();
        if (/^[+-]?\d+$/.test(t)) return parseInt(t, 10);
        const f = parseFloat(t);
        if (!isNaN(f)) return Math.floor(f);
        return d === undefined ? 0 : d;
    }
    return d === undefined ? 0 : d;
}

function oL(o, k, d) {
    return oI(o, k, d === undefined ? 0 : d);
}

function oD(o, k, d) {
    if (o == null) return d === undefined ? 0 : d;
    const v = o[k];
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string') {
        const f = parseFloat(v);
        if (!isNaN(f)) return f;
    }
    return d === undefined ? 0 : d;
}

function oB(o, k, d) {
    if (o == null) return !!d;
    const v = o[k];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.toLowerCase() === 'true';
    return !!d;
}

function oArr(o, k) {
    const v = o == null ? undefined : o[k];
    return Array.isArray(v) ? v : null;
}

function oObj(o, k) {
    const v = o == null ? undefined : o[k];
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

/** optString 非空回退（PianDan.k0）。 */
function k0s(o, k, d) {
    const s = oS(o, k, '');
    return s === '' ? (d === undefined ? '' : d) : s;
}

/** 存储降级：宿主 local KV（C0297t1.h/j 等价）。 */
function storeGet(key) {
    try {
        if (typeof local !== 'undefined' && local && typeof local.get === 'function') {
            const v = local.get(key);
            return v === undefined || v === null ? '' : String(v);
        }
    } catch (e) { }
    return '';
}

function storeSet(key, val) {
    try {
        if (typeof local !== 'undefined' && local && typeof local.set === 'function') {
            local.set(key, val === undefined || val === null ? '' : String(val));
        }
    } catch (e) { }
}

/** PianDan.o：URLEncoder.encode(s,"UTF-8") 后 "+" → "%20"。 */
function enc(s) {
    const t = s === undefined || s === null ? '' : String(s);
    try { return javaUrlEncode(t).replace(/\+/g, '%20'); } catch (e) { return ''; }
}

/** AbstractC0309x1.o：截掉末尾 1 字符（X1.X 拼参后去尾 '&'）。 */
function trimEnd1(s) {
    return (s === null || s.length <= 1) ? s : s.substring(0, s.length - 1);
}

/** TextUtils.isEmpty。 */
function isEmpty(s) { return !s; }

// ============================ 配置（merge.p010l.a） ============================

const CFG_DEF = {
    a: 2,                 // sourceMode: 1=TMDB 2=豆瓣
    b: '',                // tmdbToken
    c: 'https://api.tmdb.org/3',
    d: 'https://wsrv.nl/?url=https://image.tmdb.org/t/p/w500',
    e: [],                // tmdbBaseOptions
    f: [],                // tmdbImageOptions
    g: 'zh-CN',           // language
    h: 'CN',              // region
    i: 7,                 // calendarDays
    j: 0,                 // posterStyle
    k: 0,                 // followStyle
    l: false,             // followReminderEnabled
    m: true,              // recordSearchEnabled
    n: true,              // recordPlayEnabled
    o: false,             // aiRecommendEnabled
    p: true,              // aiCategoryEnabled
    q: '',                // aiApiKey
    r: 'https://api.deepseek.com',
    s: 'deepseek-chat',
};

function cfgTrim(s) { return s === null || s === undefined ? '' : String(s).trim(); }

function cfgArrClean(arr, upper) { // a.d()
    const out = [];
    if (!Array.isArray(arr)) return out;
    for (let i = 0; i < arr.length; i++) {
        let t = cfgTrim(arr[i]);
        if (upper) { // m()：图片基址补 /t/p/w500
            while (t.endsWith('/')) t = t.substring(0, t.length - 1);
            const low = t.toLowerCase();
            if (low === 'https://image.tmdb.org' || low === 'http://image.tmdb.org') t = t + '/t/p/w500';
        } else {      // l()：接口基址补 /3
            while (t.endsWith('/')) t = t.substring(0, t.length - 1);
            const low = t.toLowerCase();
            if (low === 'https://api.themoviedb.org' || low === 'http://api.themoviedb.org' ||
                low === 'https://api.tmdb.org' || low === 'http://api.tmdb.org') t = t + '/3';
        }
        if (t !== '' && out.indexOf(t) < 0) out.push(t);
    }
    return out;
}

/** a.h()：基址 host。 */
function cfgHost(s) {
    let t = cfgTrim(s);
    const q = t.indexOf('?url=');
    if (q >= 0) t = t.substring(q + 5);
    if (t.startsWith('https://')) t = t.substring(8);
    if (t.startsWith('http://')) t = t.substring(7);
    const i = t.indexOf('/');
    return i > 0 ? t.substring(0, i) : t;
}

function cfgFromJSON(c, o) { // a.n()
    c.a = oI(o, 'sourceMode', 2);
    c.b = oS(o, 'tmdbToken', '');
    c.c = oS(o, 'tmdbBaseUrl', 'https://api.tmdb.org/3');
    c.d = oS(o, 'tmdbImageBaseUrl', 'https://wsrv.nl/?url=https://image.tmdb.org/t/p/w500');
    c.e = (function () { // a.o(JSONArray)
        const src = oArr(o, 'tmdbBaseOptions');
        const out = [];
        if (src) for (let i = 0; i < src.length; i++) {
            const t = cfgTrim(src[i]);
            if (t !== '' && out.indexOf(t) < 0) out.push(t);
        }
        return out;
    })();
    c.f = (function () {
        const src = oArr(o, 'tmdbImageOptions');
        const out = [];
        if (src) for (let i = 0; i < src.length; i++) {
            const t = cfgTrim(src[i]);
            if (t !== '' && out.indexOf(t) < 0) out.push(t);
        }
        return out;
    })();
    c.g = oS(o, 'language', 'zh-CN');
    c.h = oS(o, 'region', 'CN');
    c.i = oI(o, 'calendarDays', 7);
    c.j = oI(o, 'posterStyle', 0);
    c.k = oI(o, 'followStyle', 0);
    c.l = oB(o, 'followReminderEnabled', false);
    c.o = oB(o, 'aiRecommendEnabled', false);
    c.p = oB(o, 'aiCategoryEnabled', true);
    c.q = oS(o, 'aiApiKey', '');
    c.r = oS(o, 'aiBaseUrl', 'https://api.deepseek.com');
    c.s = oS(o, 'aiModel', 'deepseek-chat');
}

function cfgNormalize(c) { // a.k()
    if (c.a !== 1 && c.a !== 2) c.a = 2;
    c.b = cfgTrim(c.b);
    c.c = cfgArrClean([c.c], false)[0] || '';
    c.d = cfgArrClean([c.d], true)[0] || '';
    c.e = cfgArrClean(c.e, false);
    c.f = cfgArrClean(c.f, true);
    const up = cfgTrim(c.h).toUpperCase();
    c.h = (up === 'US' || up === 'GB' || up === 'EN') ? 'US' : 'CN';
    c.g = c.h === 'US' ? 'en-US' : 'zh-CN';
    if (c.c === '') c.c = 'https://api.tmdb.org/3';
    if (c.d === '') c.d = 'https://wsrv.nl/?url=https://image.tmdb.org/t/p/w500';
    if (c.g === '') c.g = 'zh-CN';
    if (c.h === '') c.h = 'CN';
    c.q = cfgTrim(c.q);
    c.r = cfgTrim(c.r);
    c.s = cfgTrim(c.s);
    if (c.r === '') c.r = 'https://api.deepseek.com';
    if (c.s === '') c.s = 'deepseek-chat';
    c.i = Math.max(1, Math.min(31, c.i));
    if (c.j !== 0 && c.j !== 1) c.j = 0;
    if (c.k !== 0 && c.k !== 1) c.k = 0;
}

/** a.i()：每次调用生成新实例（与 Java 一致）。 */
function cfgLoad() {
    const c = jCopy(CFG_DEF);
    let saved = null;
    try {
        const raw = storeGet('smart_poster_wall_config');
        if (cfgTrim(raw) !== '') {
            const o = tryParse(raw);
            if (o) {
                try { cfgFromJSON(c, o); } catch (e) { }
                saved = o;
            }
        }
    } catch (e) { }
    try {
        const hist = storeGet('smart_history_collection_config');
        if (cfgTrim(hist) === '') {
            const hasRec = !!(saved && (('recordSearchEnabled' in saved) || ('recordPlayEnabled' in saved)));
            if (hasRec) {
                c.m = oB(saved, 'recordSearchEnabled', true);
                c.n = oB(saved, 'recordPlayEnabled', true);
            }
            cfgNormalize(c);
            try { // a.r()：写默认采集配置
                storeSet('smart_history_collection_config', JSON.stringify({ recordSearchEnabled: c.m, recordPlayEnabled: c.n }));
            } catch (e) { }
            if (hasRec) {
                try { // 迁移去重：新旧一致则从海报墙配置移除记录开关
                    const fresh = tryParse(storeGet('smart_history_collection_config'));
                    if (fresh && ('recordSearchEnabled' in fresh) && ('recordPlayEnabled' in fresh) &&
                        oB(fresh, 'recordSearchEnabled', true) === c.m && oB(fresh, 'recordPlayEnabled', true) === c.n && saved) {
                        delete saved.recordSearchEnabled;
                        delete saved.recordPlayEnabled;
                        storeSet('smart_poster_wall_config', JSON.stringify(saved));
                    }
                } catch (e) { }
            }
        } else {
            const o = tryParse(hist);
            if (o) {
                c.m = oB(o, 'recordSearchEnabled', true);
                c.n = oB(o, 'recordPlayEnabled', true);
            }
        }
    } catch (e) { }
    cfgNormalize(c);
    return c;
}

function cfgTMDBReady(c) { return !(c.b === '' || c.b.indexOf('在这里填') >= 0); }          // a.g()
function cfgAIReady(c) { return !(c.q === '' || c.r === '' || c.s === ''); }                // a.f()
function cfgIsTMDB(c) { return c.a === 1; }                                                 // a.s()
function cfgTMDBDesc(c) { return cfgTMDBReady(c) ? ('Token已配置 · ' + (c.h === 'US' ? 'English' : '中文')) : 'Token未配置'; } // a.b()
function cfgHostDesc(c) { return cfgHost(c.c) + ' · ' + cfgHost(c.d); }                     // a.j()
function cfgAIDesc(c, hasRecords) {                                                         // a.p()
    if (!c.o) return '默认关闭 · 保护模型额度';
    if (!c.p) return '已开启 · 分类隐藏';
    if (!cfgAIReady(c)) return '已开启 · 模型未配置';
    if (!hasRecords) return '已开启 · 待积累记录';
    return '已开启 · ' + c.s;
}

// ============================ 首页菜单（merge.A.U0 子集） ============================

const MENU_TMDB = ['trend', 'calendar', 'genre', 'movie', 'rank_list_movie', 'tv', 'rank_list_tv', 'show_hot', 'platform', 'top10', 'anime', 'documentary'];
const MENU_TMDB_NAME = ['影剧流行', '追更日历', '全局片库', '全能电影', '电影榜单', '剧集片库', '剧集榜单', '综艺频道', '平台片库', '流媒体TOP', '动漫全境', '纪录频道'];
const MENU_DOU = ['hot_gaia', 'tv_hot', 'anime', 'anime_cn', 'show_hot', 'movie', 'tv', 'rank_list_movie', 'rank_list_tv'];
const MENU_DOU_NAME = ['热门电影', '热播剧集', '热门动漫', '国产动漫', '热播综艺', '电影筛选', '电视筛选', '电影榜单', '电视剧榜单'];
const MENU_SETTINGS = ['10', '5', '15', '7', '16', '13', '1', '2', '3', '14', '6', '8', '11', '9', '12', '4']; // U0.e（仅引用比较）

function u0a(str, arr) {
    if (arr) for (let i = 0; i < arr.length; i++) if (str === arr[i]) return true;
    return false;
}

function u0h(str, arr) {
    if (str === null || str === undefined) return -1;
    for (let i = 0; i < arr.length; i++) if (str === arr[i]) return i;
    return -1;
}

function u0k(z) { return z ? 'poster_tmdb_home_menu' : 'poster_douban_home_menu'; }

function u0l(key) {
    try {
        const raw = storeGet(key);
        if (raw === '') return {};
        const o = tryParse(raw);
        return o || {};
    } catch (e) { return {}; }
}

/** U0.j：order 数组 → LinkedHashSet 语义（poster_follow 置顶 + 兜底全量）。 */
function u0j(orderArr, ids) {
    const set = [];
    const hasPF = u0h('poster_follow', ids) >= 0;
    if (hasPF && !u0a('poster_follow', orderArr)) set.push('poster_follow');
    const force16 = (ids === MENU_SETTINGS) && !u0a('16', orderArr);
    if (orderArr) {
        for (let i = 0; i < orderArr.length; i++) {
            const s = oS(orderArr, i, '');
            if (force16 && s === '13') set.push('16');
            if (u0h(s, ids) >= 0 && set.indexOf(s) < 0) set.push(s);
        }
    }
    for (let i = 0; i < ids.length; i++) if (set.indexOf(ids[i]) < 0) set.push(ids[i]);
    return set;
}

function u0f(key, ids) { return u0j(oArr(u0l(key), 'order'), ids); }

/** U0.c：enabled 布尔表（含 hot_gaia 组合扩展 / 设置菜单 16 强制 / poster_follow 强制）。 */
function u0c(key, ids, extras) {
    const zArr = [];
    for (let i = 0; i < ids.length; i++) zArr.push(true);
    const obj = u0l(key);
    const en = oArr(obj, 'enabled');
    if (en) {
        const set = [];
        for (let i = 0; i < en.length; i++) {
            const s = oS(en, i, '');
            if (u0h(s, ids) >= 0 && set.indexOf(s) < 0) set.push(s);
        }
        if (u0h('hot_gaia', ids) >= 0 && u0h('rank_list_tv', ids) >= 0 && set.length >= 5) {
            const all9 = ['hot_gaia', 'tv_hot', 'anime', 'anime_cn', 'show_hot', 'movie', 'tv', 'rank_list_movie', 'rank_list_tv'];
            for (let i = 0; i < all9.length; i++) if (set.indexOf(all9[i]) < 0) set.push(all9[i]);
        }
        if (ids === MENU_SETTINGS) { // 引用比较（Java strArr == e）
            const order = oArr(obj, 'order');
            const size = set.length;
            if (!u0a('15', order) && set.indexOf('15') < 0 && size >= 12) {
                set.push('15');
                if (!u0a('13', order)) set.push('13');
                if (!u0a('14', order)) set.push('14');
            } else if (!u0a('13', order) && set.indexOf('13') < 0 && size >= 13) {
                set.push('13');
                if (!u0a('14', order)) set.push('14');
            } else if (!u0a('14', order) && set.indexOf('14') < 0 && size >= 14) {
                set.push('14');
            }
            if (!u0a('16', order)) {
                set.push('16');
                try {
                    const enArr = [];
                    for (let i = 0; i < ids.length; i++) if (set.indexOf(ids[i]) >= 0) enArr.push(ids[i]);
                    obj.enabled = enArr;
                    obj.order = u0j(order, ids);
                    storeSet(key, JSON.stringify(obj));
                } catch (e) { }
            }
        }
        if (u0h('poster_follow', ids) >= 0 && !u0a('poster_follow', oArr(obj, 'order'))) set.push('poster_follow');
        if (set.length > 0) {
            for (let i = 0; i < ids.length; i++) zArr[i] = set.indexOf(ids[i]) >= 0;
        }
    }
    if (extras) {
        for (let i = 0; i < extras.length; i++) {
            const h = u0h(extras[i], ids);
            if (h >= 0) zArr[h] = true;
        }
    }
    return zArr;
}

/** U0.e：排序后的启用下标。 */
function u0e(key, ids, extras) {
    const out = [];
    const zArr = u0c(key, ids, extras);
    const order = u0f(key, ids);
    for (let i = 0; i < order.length; i++) {
        const h = u0h(order[i], ids);
        if (h >= 0 && zArr[h]) out.push(h);
    }
    return out;
}

/** U0.g：「已启用 X/Y 项」。 */
function u0g(key, ids, extras) {
    let n = 0;
    const zArr = u0c(key, ids, extras);
    for (let i = 0; i < zArr.length; i++) if (zArr[i]) n++;
    return '已启用 ' + n + '/' + ids.length + ' 项';
}

/** U0.m：保存 enabled。 */
function u0m(key, ids, zArr, extras) {
    try {
        const z2 = zArr.slice();
        if (extras) {
            for (let i = 0; i < extras.length; i++) {
                const h = u0h(extras[i], ids);
                if (h >= 0) z2[h] = true;
            }
        }
        const en = [];
        for (let i = 0; i < ids.length; i++) if (z2[i]) en.push(ids[i]);
        if (en.length === 0) return false;
        const obj = u0l(key);
        obj.enabled = en;
        if (u0h('poster_follow', ids) >= 0 && !u0a('poster_follow', oArr(obj, 'order'))) {
            obj.order = u0f(key, ids);
        }
        storeSet(key, JSON.stringify(obj));
        return true;
    } catch (e) {
        return false;
    }
}

// ============================ 行为/追更/AI 存储（merge.A.AbstractC0251e 子集） ============================

let behE = null;               // smart_behavior 缓存（e）
let behF = null;               // smart_history 缓存（f）
const behMediaLRU = new Map(); // b：媒体元数据 LRU（200）
let pendSearchKey = '';        // c
let pendSearchAt = 0;          // d
const BEH_LOCK = {};           // a（JS 单线程仅作语义占位）
let aiRefreshFlag = false;     // d（AtomicBoolean）
let followScanFlag = false;    // e（AtomicBoolean）
let initJobFlag = false;       // f（AtomicBoolean）
let aiGeneration = 0;          // g（AtomicInteger）

function behNormalizeTitle(s) { // C()
    let t = behF2(s);
    if (t === '') return '';
    try { t = String(t).normalize('NFKC'); } catch (e) { }
    return t.replace(/\s+/g, ' ').toLowerCase();
}

function behF2(s) { // f()
    return s === null || s === undefined ? '' : String(s).trim().replace(/\s+/g, ' ');
}

function behG(len, s) { // g() 截断
    const t = s === undefined || s === null ? '' : String(s);
    return t.length <= len ? t : t.substring(0, len);
}

function behQ(key, year) { // q()
    const c = behNormalizeTitle(key);
    const y = behF2(year);
    if (c === '' || y === '') return c;
    return c + '|' + y;
}

function behHistDefault() { // k()
    return {
        version: 3, updatedAt: 0, clearBefore: 0, plays: [], tombstones: {},
        searchClearBefore: 0, searches: [], searchTombstones: {},
    };
}

function behHistMaxAt(o) { // r()
    let mx = Math.max(oL(o, 'clearBefore', 0), oL(o, 'searchClearBefore', 0));
    const plays = oArr(o, 'plays');
    const searches = oArr(o, 'searches');
    mx = Math.max(mx, behT(plays), behT(searches));
    const keys = ['tombstones', 'searchTombstones'];
    for (let i = 0; i < 2; i++) {
        const m = oObj(o, keys[i]);
        if (m) for (const k of Object.keys(m)) mx = Math.max(mx, oL(m, k, 0));
    }
    return mx;
}

/** G()：历史 JSON（version 3 归一化）。 */
function behG2() {
    if (behF) return jCopy(behF);
    let o = null;
    try {
        const raw = storeGet('smart_history.json');
        if (cfgTrim(raw) !== '') o = tryParse(raw);
    } catch (e) { }
    if (!o || oI(o, 'version', 0) !== 3) {
        o = behHistDefault();
        try { storeSet('smart_history.json', JSON.stringify(o)); } catch (e) { }
    }
    try {
        const n = {
            version: 3,
            updatedAt: Math.max(0, oL(o, 'updatedAt', 0)),
            clearBefore: Math.max(0, oL(o, 'clearBefore', 0)),
            plays: jCopyA(oArr(o, 'plays') || []),
            tombstones: jCopy(oObj(o, 'tombstones') || {}),
            searchClearBefore: Math.max(0, oL(o, 'searchClearBefore', 0)),
            searches: jCopyA(oArr(o, 'searches') || []),
            searchTombstones: jCopy(oObj(o, 'searchTombstones') || {}),
        };
        n.updatedAt = Math.max(n.updatedAt, behHistMaxAt(n));
        behF = n;
        return jCopy(n);
    } catch (e) {
        behF = behHistDefault();
        return jCopy(behF);
    }
}

function behB() { // B()：单调 updatedAt
    const now = Date.now();
    const up = oL(behG2(), 'updatedAt', 0);
    if (up === LMAX) return LMAX;
    return Math.max(Math.max(0, now), up + 1);
}

function behT(arr) { // t()：数组内最大时间戳
    let mx = 0;
    if (arr) for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (o && typeof o === 'object') {
            mx = Math.max(mx, Math.max(0, oL(o, 'recordTime', 0)), Math.max(0, oL(o, 'lastAt', 0)), Math.max(0, oL(o, 'updatedAt', 0)));
        }
    }
    return mx;
}

function behY(ts, key, k) { // y()：墓碑移除
    const g = behG2();
    let m = oObj(g, key);
    if (!m) m = {};
    delete m[k];
    g[key] = m;
    g.updatedAt = Math.max(oL(g, 'updatedAt', 0), ts);
    behF = g;
}

function behW(ts, key) { // w()：墓碑添加（cap 1200）
    const g = behG2();
    let m = oObj(g, 'tombstones');
    if (!m) m = {};
    m[key] = ts;
    while (Object.keys(m).length > 1200) {
        let oldest = '';
        let ov = LMAX;
        for (const k of Object.keys(m)) {
            const v = oL(m, k, 0);
            if (v < ov) { oldest = k; ov = v; }
        }
        if (oldest === '') break;
        delete m[oldest];
    }
    g.tombstones = m;
    g.updatedAt = ts;
    behF = g;
}

/** D()：AI 状态归一化。 */
function behD(rev, ai) {
    let o = ai ? jCopy(ai) : {};
    try {
        if (oS(o, 'kind', '') === 'titles-v5') {
            o = { stale: true, status: 'pending' };
        } else if (oS(o, 'kind', '') !== 'discovery-v1') {
            o = {};
        }
        o.kind = 'discovery-v1';
        if (!('revision' in o)) o.revision = rev;
        if (!oArr(o, 'rawItems')) o.rawItems = [];
        const resolved = oArr(o, 'resolvedItems');
        const arr = [];
        behB2(arr, {}, resolved);
        o.resolvedItems = arr;
        if (!('refreshGeneration' in o)) o.refreshGeneration = 0;
        if (!('requestKey' in o)) o.requestKey = '';
        if (!('rawRequestKey' in o)) o.rawRequestKey = '';
        if (!('resolvedSource' in o)) o.resolvedSource = '';
        if (!('lastError' in o)) o.lastError = '';
        if (!('failureSource' in o)) o.failureSource = '';
        if (oI(o, 'revision', rev) !== rev) {
            o.stale = true;
        } else if (!('stale' in o)) {
            o.stale = false;
        }
        if (!('status' in o)) {
            if ((oArr(o, 'resolvedItems') || []).length > 0) o.status = 'ready';
            else if ((oArr(o, 'rawItems') || []).length > 0) o.status = 'discovered';
            else o.status = 'idle';
        }
        return o;
    } catch (e) {
        return {};
    }
}

function behB2(out, set, src) { // b()：resolvedItems 去重（cap 100）
    if (src) for (let i = 0; i < src.length && out.length < 100; i++) {
        const item = src[i];
        const vodO = item && typeof item === 'object' ? oObj(item, 'vod') : null;
        const name = behNormalizeTitle(vodO ? oS(vodO, 'vod_name', '') : '');
        if (name !== '' && !set[name]) {
            set[name] = true;
            out.push(jCopy(item));
        }
    }
}

/** H()：行为 JSON（follows 来自 smart_follows.json，searches/plays 来自历史）。 */
function behH() {
    if (behE) return jCopy(behE);
    let o = null;
    try {
        const raw = storeGet('smart_behavior.json');
        if (cfgTrim(raw) !== '') o = tryParse(raw);
    } catch (e) { }
    if (!o) o = {};
    try {
        const hist = behG2();
        let follows = null;
        try {
            const rawF = storeGet('smart_follows.json');
            if (cfgTrim(rawF) === '') {
                const legacy = oArr(o, 'follows');
                follows = jCopyA(legacy || []);
                if (legacy) storeSet('smart_follows.json', JSON.stringify(follows));
            } else {
                follows = JSON.parse(rawF);
            }
        } catch (e) { }
        if (!('version' in o)) o.version = 1;
        if (!('revision' in o)) o.revision = 0;
        o.searches = jCopyA(oArr(hist, 'searches') || []);
        o.plays = jCopyA(oArr(hist, 'plays') || []);
        if (!oObj(o, 'media')) o.media = {};
        if (!oObj(o, 'ai')) o.ai = {};
        if (!oArr(o, 'recommended')) o.recommended = [];
        o.follows = jCopyA(follows || []);
        behE = jCopy(o);
        return jCopy(o);
    } catch (e) {
        behE = jCopy(o);
        return jCopy(o);
    }
}

/** V()：持久化 follows + behavior。 */
function behV(o) {
    try {
        const followsStr = JSON.stringify(jCopyA(oArr(o, 'follows') || []));
        storeSet('smart_follows.json', followsStr);
        if (storeGet('smart_follows.json') !== followsStr) return false;
        const slim = jCopy(o);
        delete slim.plays;
        delete slim.searches;
        delete slim.follows;
        const slimStr = JSON.stringify(slim);
        storeSet('smart_behavior.json', slimStr);
        if (storeGet('smart_behavior.json') !== slimStr) return false;
        behE = jCopy(o);
        return true;
    } catch (e) {
        return false;
    }
}

function behH2(o) { // h()：revision 自增 + AI 置 stale + 持久化
    try {
        const rev = oI(o, 'revision', 0) + 1;
        const ai = behD(rev, oObj(o, 'ai'));
        ai.stale = true;
        ai.status = (oArr(ai, 'resolvedItems') || []).length <= 0 ? 'pending' : 'stale';
        ai.requestKey = '';
        o.revision = rev;
        o.ai = ai;
        try {
            const followsStr = JSON.stringify(jCopyA(oArr(o, 'follows') || []));
            storeSet('smart_follows.json', followsStr);
            if (storeGet('smart_follows.json') === followsStr) {
                let hist = behF ? jCopy(behF) : behHistDefault();
                hist.plays = jCopyA(oArr(o, 'plays') || []);
                hist.searches = jCopyA(oArr(o, 'searches') || []);
                behF = hist;
                storeSet('smart_history.json', JSON.stringify(hist));
                const slim = jCopy(o);
                delete slim.plays;
                delete slim.searches;
                delete slim.follows;
                storeSet('smart_behavior.json', JSON.stringify(slim));
                behE = jCopy(o);
            }
        } catch (e) { }
    } catch (e) { }
}

/** E()：条目置顶合并（cap）。 */
function behE2(item, arr, cap) {
    const out = [jCopy(item)];
    if (arr) for (let i = 0; i < arr.length && out.length < cap; i++) {
        const o = arr[i];
        if (o && typeof o === 'object') out.push(jCopy(o));
    }
    return out;
}

/** T()：按 key 抽出，返回剩余数组。 */
function behT2(arr, key, slot) {
    const rest = [];
    if (arr) for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (o && typeof o === 'object') {
            if (key === oS(o, 'key', '')) slot[0] = o;
            else rest.push(o);
        }
    }
    return rest;
}

/** U()：按 title/year 兜底匹配抽出。 */
function behU2(arr, title, year, slot) {
    let hit = -1;
    if (arr) for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (o && typeof o === 'object' && title === behNormalizeTitle(oS(o, 'title', '')) &&
            (year === '' || oS(o, 'year', '') === '')) {
            if (hit >= 0) return jCopyA(arr);
            hit = i;
        }
    }
    const rest = [];
    if (arr) for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (o && typeof o === 'object') {
            if (i === hit) slot[0] = o;
            else rest.push(o);
        }
    }
    return rest;
}

/** J()：记录搜索。 */
function behJ(str) {
    const t = behG(80, behF2(str));
    const low = t.toLowerCase();
    if (low.indexOf('://') >= 0 || low.indexOf('magnet:') === 0 || low.indexOf('thunder:') === 0) return;
    const c = behNormalizeTitle(t);
    if (c === '') return;
    try {
        const h = behH();
        const searches = oArr(h, 'searches') || [];
        const ts = behB();
        const slot = [null];
        const rest = behT2(searches, c, slot);
        const old = slot[0];
        if (!old || ts - oL(old, 'lastAt', 0) >= 5000) {
            const entry = old && typeof old === 'object' ? old : {};
            try {
                entry.key = c;
                entry.text = t;
                entry.recordTime = ts;
                entry.lastAt = ts;
                entry.count = Math.max(0, oI(entry, 'count', 0)) + 1;
                h.searches = behE2(entry, rest, 100);
                behY(ts, 'searchTombstones', c);
                behH2(h);
            } catch (e) { }
        }
    } catch (e) { }
}

/** x()：标记待搜索关键词（20s 有效）。 */
function behX(str) {
    pendSearchKey = behNormalizeTitle(str);
    pendSearchAt = Date.now() + 20000;
}

function behC(str) { return behNormalizeTitle(str); } // C()

function behN() { // n()：追更数
    return (oArr(behH(), 'follows') || []).length;
}

function behO2() { // o()：追更数组拷贝
    return jCopyA(oArr(behH(), 'follows') || []);
}

function behP() { // p()：是否有记录
    const h = behH();
    return (oArr(h, 'searches') || []).length > 0 || (oArr(h, 'plays') || []).length > 0;
}

/** O()：行为快照。 */
function behSnapshot() {
    return jCopy(behH());
}

/** A()：追更 upsert（按 tmdbId 去重，新条目置顶）。 */
function behA(arr, o) {
    const id = oI(o, 'tmdbId', 0);
    if (id <= 0) return jCopyA(arr || []);
    const out = [jCopy(o)];
    if (arr) for (let i = 0; i < arr.length; i++) {
        const cur = arr[i];
        const isObj = cur !== null && typeof cur === 'object';
        if (!isObj || oI(cur, 'tmdbId', 0) !== id) out.push(isObj ? jCopy(cur) : cur);
    }
    return out;
}

/** S()：添加追更。 */
function behS(o) {
    if (oI(o, 'tmdbId', 0) <= 0) return false;
    try {
        const h = behH();
        h.follows = behA(oArr(h, 'follows'), o);
        return behV(h);
    } catch (e) {
        return false;
    }
}

/** R()：更新追更条目。 */
function behR(o) {
    const id = oI(o, 'tmdbId', 0);
    if (id <= 0) return;
    try {
        const h = behH();
        const follows = oArr(h, 'follows');
        if (!follows) return;
        for (let i = 0; i < follows.length; i++) {
            const cur = follows[i];
            if (cur && typeof cur === 'object' && oI(cur, 'tmdbId', 0) === id) {
                try {
                    h.follows = behA(follows, o);
                    behV(h);
                    return;
                } catch (e) {
                    return;
                }
            }
        }
    } catch (e) { }
}

/** L()：recommended 与列表 key 是否一致。 */
function behLMatch(arr, list) {
    if (arr === null) return false;
    const set = {};
    let i = 0;
    for (const item of list) {
        const c = behC(item ? item.vod_name || '' : '');
        if (c === '' || set[c]) continue;
        set[c] = true;
        const cur = arr.length > i ? arr[i] : null;
        if (!cur || c !== oS(cur, 'key', '')) return false;
        i++;
    }
    return i > 0;
}

/** a()：AI 状态摘要。 */
function behStatus() {
    const m = behM();
    try {
        const resolved = oArr(m, 'resolvedItems') || [];
        const raw = oArr(m, 'rawItems') || [];
        const profile = oObj(m, 'profile');
        return {
            kind: oS(m, 'kind', ''),
            status: oS(m, 'status', 'idle'),
            stale: oB(m, 'stale', false),
            count: resolved.length,
            rawCount: raw.length,
            updatedAt: oL(m, 'updatedAt', 0),
            successAt: oL(m, 'successAt', 0),
            requestedAt: oL(m, 'requestedAt', 0),
            attemptAt: oL(m, 'attemptAt', 0),
            failureAt: oL(m, 'failureAt', 0),
            lastError: oS(m, 'lastError', ''),
            requestKey: oS(m, 'requestKey', ''),
            refreshGeneration: oI(m, 'refreshGeneration', 0),
            profileTitle: profile ? oS(profile, 'title', '') : '',
            resolvedSource: oS(m, 'resolvedSource', ''),
        };
    } catch (e) {
        return {};
    }
}

/** m()：AI 状态（归一化 + 回写）。 */
function behM() {
    try {
        const h = behH();
        const rawAI = oObj(h, 'ai');
        const d = behD(oI(h, 'revision', 0), rawAI);
        if (!rawAI || JSON.stringify(d) !== JSON.stringify(rawAI)) {
            h.ai = d;
            behV(h);
        }
        return jCopy(d);
    } catch (e) {
        return {};
    }
}

/** z()：输出 vod → 媒体元数据条目。 */
function behMediaEntry(o, now) {
    if (!o || typeof o !== 'object') return null;
    const name = behG(120, behF2(oS(o, 'vod_name', '')));
    const pic = behG(1200, behF2(oS(o, 'vod_pic', '')));
    if (behNormalizeTitle(name) === '' || pic === '') return null;
    try {
        return {
            name: name,
            pic: pic,
            year: behG(12, behF2(oS(o, 'vod_year', ''))),
            remarks: behG(160, behF2(oS(o, 'vod_remarks', ''))),
            content: behG(600, behF2(oS(o, 'vod_content', ''))),
            updatedAt: now,
        };
    } catch (e) {
        return null;
    }
}

/** d()：媒体 LRU 缓存（cap 200）。 */
function behMediaPut(o) {
    if (!o) return;
    const key = behNormalizeTitle(oS(o, 'name', ''));
    behMediaLRU.delete(key);
    behMediaLRU.set(key, jCopy(o));
    while (behMediaLRU.size > 200) {
        const first = behMediaLRU.keys().next().value;
        behMediaLRU.delete(first);
    }
}

// ============================ HTTP（merge.A.X1 子集） ============================

/** X1.X：GET（params 非空追加 query，值不编码——调用方自编码），失败返回 ''。 */
function xget(url, params, headers) {
    let u = String(url);
    if (!u.startsWith('http')) return '';
    if (params) {
        let s = u + '?';
        for (const k of Object.keys(params)) s += k + '=' + params[k] + '&';
        u = trimEnd1(s);
    }
    const res = httpGet(u, headers || {}, 30000);
    return bodyOf(res);
}

/** X1.M：POST JSON，返回 { code, content }（宿主信封无状态码，失败 code=0）。 */
function xpost(url, jsonBody, headers) {
    const h = Object.assign({}, headers || {});
    if (jsonBody !== undefined && jsonBody !== null && String(jsonBody) !== '') {
        h['Content-Type'] = 'application/json; charset=utf-8';
    }
    const res = httpPost(url, jsonBody === undefined || jsonBody === null ? '' : String(jsonBody), h, 30000);
    const content = bodyOf(res);
    return { code: content === '' ? 0 : 200, content: content };
}

/** PianDan.w：带超时严格 GET，非成功（宿主无状态码 → 以空正文判定）抛错。 */
function wget(timeoutMs, url, headers) {
    if (isEmpty(url)) throw new Error('请求失败，请检查网络（状态 0）');
    const res = httpGet(url, headers || {}, timeoutMs);
    const content = bodyOf(res);
    if (!content) throw new Error('请求失败，请检查网络（状态 0）');
    return content;
}

/** X1.L：jsoup → cheerio 文档。 */
function docLoad(html, baseUri) {
    return cheerio.load(html === null || html === undefined ? '' : String(html));
}

/** AbstractC0303v1.f：SHA-256 hex。 */
function sha256Hex(s) {
    try {
        return globalThis.CryptoJS.SHA256(String(s)).toString(globalThis.CryptoJS.enc.Hex);
    } catch (e) {
        return '';
    }
}

/** ProxyOrigin.buildTmdbImageUrl（差异点 4：直拼 imageBase）。 */
function buildTmdbImageUrl(path, imageBase) {
    let base = imageBase === undefined || imageBase === null ? '' : String(imageBase);
    if (path === null || cfgTrim(path) === '') return '';
    let p = cfgTrim(path);
    if (/^https?:\/\//i.test(p)) return p;
    if (!p.startsWith('/')) p = '/' + p;
    if (!/^\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(p)) return '';
    if (base === '') return '';
    return base + p;
}

/** PianDan.u：豆瓣 frodo 请求头。 */
function doubanHeaders() {
    return {
        'Host': 'frodo.douban.com',
        'Connection': 'Keep-Alive',
        'Referer': 'https://servicewechat.com/wx2f9b06c1de1ccfca/84/page-frame.html',
        'User-Agent': 'Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/53.0.2785.143 Safari/537.36 MicroMessenger/7.0.9.501 NetType/WIFI MiniProgramEnv/Windows WindowsWechat',
    };
}

// ============================ 输出构建（merge.p001b.g/k/b/c/d/i） ============================

/** k(id,name,pic,remarks[,extra])：extra 可含 action/style/vod_year/vod_content/vod_play_from/vod_play_url。 */
function kv(id, name, pic, remarks, extra) { return muVod(id, name, pic, remarks, extra); }

function styleRect(ratio) { return { type: 'rect', ratio: ratio }; }
function styleList() { return { type: 'list' }; }

/** 类目（p001b.b）。 */
function cls(id, name, flag, style) {
    const o = { type_id: id === undefined || id === null ? '' : String(id), type_name: name || '' };
    if (flag !== undefined && flag !== null) o.type_flag = flag;
    if (style) o.style = style;
    return o;
}

function fval(n, v) { return { n: n, v: v }; }
function fgroup(key, name, values) { return { key: key, name: name, value: values }; }

/** g.o 钳位 + pageData。 */
function resPage(list, page, pagecount, limit, total) {
    return pageData(
        list || [],
        page <= 0 ? MAXI : page,
        pagecount <= 0 ? MAXI : pagecount,
        limit <= 0 ? MAXI : limit,
        total <= 0 ? MAXI : total
    );
}

/** g.F(new ArrayList()).r()：{"list":[]}。 */
function resJust(list) {
    return JSON.stringify({ list: list || [] });
}

/** g.w(classes, list, filters)。 */
function resHome(classes, list, filters) {
    return JSON.stringify({ class: classes || [], list: list || [], filters: filters || {} });
}

/** 输出前登记媒体元数据（g.F 副作用等价）。 */
function recordMedia(list) {
    try {
        const now = Date.now();
        if (list) for (let i = 0; i < list.length; i++) behMediaPut(behMediaEntry(list[i], now));
    } catch (e) { }
}

// ============================ PianDan 静态方法 ============================

/** [A] 影集是否已完结。 */
function isEnded(status) {
    return status === 'Ended' || status === 'Canceled' ||
        (status && status.toLowerCase && status.toLowerCase() === 'ended') ||
        (status && status.toLowerCase && status.toLowerCase() === 'canceled');
}

/** [B] 平台 id 属于「电视台型」平台。 */
function isTvPlatform(str) {
    return str === '2007' || str === '1330' || str === '1419' || str === '1631' || str === '1605';
}

/** [C] 分隔连接（跳过空）。 */
function joinC(sep, list) {
    let sb = '';
    if (list) for (const s of list) {
        if (s !== null && s !== undefined && String(s) !== '') {
            if (sb.length > 0) sb += sep;
            sb += String(s);
        }
    }
    return sb;
}

/** [D] 两段逗号连接。 */
function joinD(a, b) {
    const arr = [];
    if (a !== undefined && a !== null && String(a) !== '') arr.push(String(a));
    if (b !== undefined && b !== null && String(b) !== '') arr.push(String(b));
    return joinC(',', arr);
}

/** [F] 双 results 交错合并（cap 20）。 */
function mergeResults(o1, o2) {
    const r1 = oArr(o1, 'results');
    const r2 = oArr(o2, 'results');
    const out = [];
    const mx = Math.max(r1 ? r1.length : 0, r2 ? r2.length : 0);
    for (let i = 0; i < mx && out.length < 20; i++) {
        if (r1 && i < r1.length) out.push(r1[i]);
        if (r2 && i < r2.length && out.length < 20) out.push(r2[i]);
    }
    return {
        results: out,
        total_pages: Math.max(oI(o1, 'total_pages', 1), oI(o2, 'total_pages', 1)),
        total_results: Math.max(oI(o1, 'total_results', out.length), oI(o2, 'total_results', out.length)),
    };
}

/** [G] kv 对 → 有序 map。 */
function G() {
    const m = {};
    let i = 0;
    while (i + 1 < arguments.length) {
        m[arguments[i]] = arguments[i + 1];
        i += 2;
    }
    return m;
}

/** [I] 页码。 */
function pageOf(str) {
    try {
        return Math.max(1, parseInt(String(str), 10) || 1);
    } catch (e) {
        return 1;
    }
}

/** [K] TMDB 响应校验。 */
function tmdbCheck(str, isList) {
    const s = str === null || str === undefined ? '' : String(str);
    const o = JSON.parse(s);
    if (!oB(o, 'success', true)) {
        throw new Error(oS(o, 'status_message', 'TMDB请求失败'));
    }
    if (isList) {
        if (!oArr(o, 'results')) throw new Error('TMDB响应缺少列表，请稍后重试');
    } else {
        if (oL(o, 'id', 0) <= 0) throw new Error('TMDB响应缺少详情，请稍后重试');
    }
    return o;
}

/** [M] TMDB 加载失败占位列表。 */
function tmdbErrorVods(msg) {
    let m = msg === null || msg === undefined || msg === '' ? '点击检查TMDB配置' : String(msg);
    return [
        kv('poster_tmdb', 'TMDB加载失败', ICON_BASE + 'go.jpg', m, { action: 'poster_tmdb' }),
        kv('poster_source', '切换数据模式', ICON_BASE + 'home.jpg', '可改为TMDB或豆瓣', { action: 'poster_source' }),
    ];
}

/** [N] 排期条目登记（同剧同集取 airedAt 最早）。 */
function schedPut(map, o, season, episode, airedAt) {
    const id = oI(o, 'tmdbId', 0);
    const key = id + ':' + season + ':' + episode;
    const cur = map[key];
    if (!cur || oL(cur, 'airedAt', LMAX) > airedAt) {
        const origName = oS(o, 'originalName', '');
        map[key] = { name: oS(o, 'name', origName), season: season, episode: episode, airedAt: airedAt };
    }
}

/** [Q] 结果包装（trakt/RT 检索）。 */
function wrapResults(arr, page) {
    let p = page;
    const o = { results: arr };
    if (arr.length > 0) p++;
    o.total_pages = p;
    o.total_results = MAXI;
    return o;
}

/** [R] 调度 AI 刷新（JS：后台调度点为 no-op，仅保留防重入旗标语义）。 */
function schedAIRefresh() {
    const c = cfgLoad();
    if (c.o && cfgAIReady(c) && behP() && !aiRefreshFlag) {
        aiRefreshFlag = true;
        // Java: InitOrigin.run(new T1(gen,3), delay) → 延迟后台重触发；JS 宿主无线程，no-op。
    }
}

/** [S] 评分文本。 */
function scoreText(o) {
    const v = oD(o, 'vote_average', 0);
    return v > 0 ? fmt1f(v) : '';
}

/** [T] msearch id：名[ 年]。 */
function msearchId(name, date) {
    if (date === null || date === undefined || date.length < 4) return 'msearch:' + name;
    return 'msearch:' + name + ' ' + date.substring(0, 4);
}

/** [X] 地区 → TMDB 国家码。 */
function regionCode(str) {
    if (str === null || str === undefined || str === '' || str === '全部' || str === '全部地区') return '';
    if (/^[A-Za-z]{2}(\|[A-Za-z]{2})*$/.test(str)) return str.toUpperCase();
    switch (str) {
        case 'europe': return 'GB|FR|DE|IT|ES';
        case 'cn': return 'CN';
        case 'gb': return 'GB';
        case 'hk': return 'HK';
        case 'jp': return 'JP';
        case 'kr': return 'KR';
        case 'th': return 'TH';
        case 'tw': return 'TW';
        case 'us': return 'US';
        case '台湾': case '中国台湾': return 'TW';
        case '华语': return 'CN|HK|TW';
        case '德国': return 'DE';
        case '日本': return 'JP';
        case '欧美': return 'US|GB|FR|DE';
        case '法国': return 'FR';
        case '泰国': return 'TH';
        case '美国': return 'US';
        case '英国': return 'GB';
        case '韩国': return 'KR';
        case '香港': case '中国香港': return 'HK';
        case 'apac': return 'CN|HK|TW|JP|KR|TH';
        case 'hktw': return 'HK|TW';
        case 'jpkr': return 'JP|KR';
        case 'latin': return 'ES|MX|AR|CO|CL';
        case '中国大陆': return 'CN';
        default: return '';
    }
}

/** [a] 筛选值去重追加。 */
function addFilter(str, list) {
    if (str === null || str === undefined || str === '' || str === '全部' || str === '不限' || str === 'all' || list.indexOf(str) >= 0) return;
    list.push(str);
}

/** [c] discovery-v1 请求指纹（AI 后台用，保留公共静态语义）。 */
function discoveryFingerprint(c, o, generation) {
    const arr = [];
    const media = oObj(o, 'media');
    const plays = oArr(o, 'plays');
    for (let i = 0; plays && i < plays.length; i++) {
        const p = plays[i];
        if (!p || typeof p !== 'object') continue;
        const title = behC(oS(p, 'title', ''));
        let meta = null;
        if (media) {
            meta = oObj(media, oS(p, 'key', ''));
            if (!meta) meta = oObj(media, behC(oS(p, 'title', '')));
        }
        arr.push('p|' + title + '|' + behG(12, oS(p, 'year', '')) + '|' + Math.max(0, oI(p, 'count', 0)) + '|' +
            behG(120, meta ? oS(meta, 'remarks', '') : '') + '|' + behG(240, meta ? oS(meta, 'content', '') : ''));
    }
    const searches = oArr(o, 'searches');
    for (let i = 0; searches && i < searches.length; i++) {
        const s = searches[i];
        if (s && typeof s === 'object') {
            arr.push('s|' + behC(oS(s, 'text', '')) + '|' + Math.max(0, oI(s, 'count', 0)));
        }
    }
    arr.sort();
    let body = '';
    for (const s of arr) body += s + '\n';
    let out = 'discovery-v1|' + sha256Hex(body);
    out += '|' + sha256Hex(behG(1000, c.r) + '\n' + behG(200, c.s) + '\n' + behG(4000, c.q) + '\n' + behG(40, c.g));
    out += '|' + generation;
    return out;
}

/** [d] 数据源指纹。 */
function sourceFingerprint(c) {
    const str = c.g + '|' + c.h + '|' + c.j;
    if (!cfgIsTMDB(c)) return 'douban|' + str;
    return 'tmdb|' + c.c + '|' + c.d + '|' + jHash(c.b) + '|' + str;
}

/** [d0] 类型 → TMDB genre id。 */
function genreToId(str) {
    switch (str) {
        case '动作': return '28';
        case '剧情': return '18';
        case '历史': return '36';
        case '冒险': return '12';
        case '动画': return '16';
        case '喜剧': return '35';
        case '奇幻': return '14';
        case '家庭': return '10751';
        case '恐怖': return '27';
        case '惊悚': return '53';
        case '悬疑': return '9648';
        case '战争': return '10752';
        case '爱情': return '10749';
        case '犯罪': return '80';
        case '科幻': return '878';
        case '音乐': return '10402';
        case '纪录片': return '99';
        default: return /^\d+$/.test(str) ? str : '';
    }
}

/** [e] 豆瓣搜索（target 数组追加）。 */
function doubanSearch(str, out) {
    if (str === null || cfgTrim(str) === '') return;
    const body = xget('https://frodo.douban.com/api/v2/search?apikey=' + DOUBAN_KEY + '&q=' + enc(str) + '&start=0&count=8', null, doubanHeaders());
    const subjects = oObj(JSON.parse(body), 'subjects');
    const items = subjects ? oArr(subjects, 'items') : null;
    for (let i = 0; items && i < items.length; i++) {
        const item = items[i];
        const target = item && typeof item === 'object' ? oObj(item, 'target') : null;
        if (target) out.push(target);
    }
}

/** [e0] 电影排序。 */
function movieSort(str) {
    if (str === 'time' || str === 'R') return 'primary_release_date.desc';
    return (str === 'rank' || str === 'S') ? 'vote_average.desc' : 'popularity.desc';
}

/** [f] 候选打分匹配（≥60 命中）。 */
function bestMatch(arr, type, title, origTitle, year, tmdb) {
    let best = null;
    let bestScore = 0;
    for (let i = 0; arr && i < arr.length; i++) {
        const o = arr[i];
        if (!o || typeof o !== 'object') continue;
        const otype = oS(o, tmdb ? 'media_type' : 'type', '');
        if (otype !== '' && type !== otype) continue;
        const oyear = tmdb ? k0s(o, 'release_date', k0s(o, 'first_air_date', '')) : oS(o, 'year', '');
        if (!(year === '' || oyear === '' || oyear.startsWith(year))) continue;
        const otitle = tmdb ? k0s(o, 'title', k0s(o, 'name', '')) : oS(o, 'title', '');
        const oorig = tmdb ? k0s(o, 'original_title', k0s(o, 'original_name', '')) : oS(o, 'original_title', '');
        const c1 = behC(otitle);
        const c2 = behC(oorig);
        let score = (title !== '' && title === c1) ? Math.max(0, 100) : 0;
        if (origTitle !== '' && (origTitle === c2 || origTitle === c1)) score = Math.max(score, 90);
        if (title !== '' && c1 !== '' && (c1.indexOf(title) >= 0 || title.indexOf(c1) >= 0)) score = Math.max(score, 55);
        if (origTitle !== '' && c2 !== '' && (c2.indexOf(origTitle) >= 0 || origTitle.indexOf(c2) >= 0)) score = Math.max(score, 55);
        if (year !== '' && oyear !== null && oyear.startsWith(year)) score += 20;
        if (score > bestScore) {
            best = o;
            bestScore = score;
        }
    }
    return bestScore >= 60 ? best : null;
}

/** [h] 追更排期合并（日历 UI 用，保留公共静态语义）。 */
function schedMerge(arr1, arr2, startMs, endMs) {
    let s = startMs;
    const day = fmtDate(new Date(s));
    const byId = {};
    const out = {};
    for (let i = 0; arr1 && i < arr1.length; i++) {
        const o = arr1[i];
        const id = o && typeof o === 'object' ? oI(o, 'tmdbId', 0) : 0;
        if (id > 0) {
            byId[id] = o;
            if (day === oS(o, 'nextAirDate', '')) schedPut(out, o, oI(o, 'nextSeason', 0), oI(o, 'nextEpisode', 0), LMAX);
            if (day === oS(o, 'lastAirDate', '')) schedPut(out, o, oI(o, 'lastSeason', 0), oI(o, 'lastEpisode', 0), LMAX);
            const sched = oArr(o, 'schedule');
            for (let j = 0; sched && j < sched.length; j++) {
                const e = sched[j];
                if (e && typeof e === 'object' && day === oS(e, 'date', '')) {
                    schedPut(out, o, oI(e, 'season', 0), oI(e, 'episode', 0), LMAX);
                }
            }
        }
    }
    const seen = {};
    for (let i = 0; arr2 && i < arr2.length; i++) {
        const ep = arr2[i];
        const show = ep && typeof ep === 'object' ? oObj(ep, 'show') : null;
        const ids = show ? oObj(show, 'ids') : null;
        const id = ids ? oI(ids, 'tmdb', 0) : 0;
        const first = ep ? oS(ep, 'first_aired', '') : '';
        let t = cfgTrim(first);
        let time = -1;
        if (t !== '') {
            const parsed = Date.parse(t);
            time = isNaN(parsed) ? -1 : parsed;
        }
        const rec = byId[id];
        if (rec && time >= s && time < endMs) {
            if (!seen[id]) {
                seen[id] = true;
                for (const k of Object.keys(out)) {
                    if (k.indexOf(id + ':') === 0) delete out[k];
                }
            }
            const e = oObj(ep, 'episode');
            schedPut(out, rec, e ? oI(e, 'season', 0) : 0, e ? oI(e, 'number', 0) : 0, time);
        }
    }
    const list = [];
    for (const k of Object.keys(out)) list.push(out[k]);
    list.sort(cmpAired);
    return list;
}

/** [i] 数组深拷贝。 */
function arrClone(a) {
    try { return a === null || a === undefined ? [] : JSON.parse(JSON.stringify(a)); } catch (e) { return []; }
}

/** [i0] 首页配置校验。 */
function homeCfgValid(o, tmdb) {
    if (!((tmdb ? 'tmdb' : 'douban') === oS(o, 'mode', ''))) return false;
    const classes = oArr(o, 'classes');
    if (!classes || classes.length === 0) return false;
    const seen = {};
    for (let i = 0; i < classes.length; i++) {
        const c = classes[i];
        if (!c || typeof c !== 'object') return false;
        const id = oS(c, 'id', '').trim();
        const name = oS(c, 'name', '').trim();
        if (id === '' || name === '' || seen[id]) return false;
        seen[id] = true;
    }
    return true;
}

/** [j0] 筛选参数读取。 */
function fget(key, dflt, map) {
    if (!map || !(key in map)) return dflt;
    const v = map[key];
    return v === null || v === undefined ? dflt : v;
}

/** [k] 英文类型 → 中文。 */
function genreEnToCn(str) {
    if (str === null || str === undefined || str === '' || str === 'all') return '';
    switch (str) {
        case 'scifi': return '科幻';
        case 'mystery': return '悬疑';
        case 'horror': return '恐怖';
        case 'crime': return '犯罪';
        case 'action': return '动作';
        case 'comedy': return '喜剧';
        case 'romance': return '爱情';
        case 'drama': return '剧情';
        case 'fantasy': return '奇幻';
        case 'animation': return '动画';
        case 'documentary': return '纪录片';
        default: return str;
    }
}

/** [l] 排序别名归一。 */
function sortAlias(str) {
    if (str === 'rating') return 'S';
    if (str === 'time') return 'R';
    if (str === 'top_rated' || str === 'top' || str === 'S' || str === 'vote_average.desc') return 'S';
    if (str === 'new' || str === 'R' || str === 'first_air_date.desc' || str === 'primary_release_date.desc') return 'R';
    return 'T';
}

/** [m] 排序参数解析。 */
function sortParam(dflt, map) {
    let s = fget('sort', '', map);
    if (s !== '') return sortAlias(s);
    s = fget('order_rule', '', map);
    if (s !== '') return sortAlias(s);
    s = fget('general_sort', '', map);
    if (s !== '') return sortAlias(s);
    s = fget('tmdb_sort', '', map);
    if (s !== '') return sortAlias(s);
    s = fget('list_type', '', map);
    if (s === 'top') return 'S';
    return (s === 'today' || s === 'tomorrow') ? 'R' : dflt;
}

/** [n] 类型/地区/年代 → tags。 */
function tagsOf(map) {
    const arr = [];
    addFilter(fget('类型', '', map), arr);
    addFilter(fget('地区', '', map), arr);
    addFilter(fget('年代', '', map), arr);
    return joinC(',', arr);
}

/** [q] 今日追更摘要（提醒用，保留公共静态语义）。 */
function todaySummary(list) {
    const n = Math.min(5, list.length);
    let sb = '今日追更 ' + list.length + ' 个更新';
    for (let i = 0; i < n; i++) {
        const o = list[i];
        const at = oL(o, 'airedAt', LMAX);
        sb += '\n';
        sb += (at === LMAX ? '时间待定' : fmtHHmm(new Date(at)));
        sb += ' · ' + oS(o, 'name', '');
        const s = oI(o, 'season', 0);
        const e = oI(o, 'episode', 0);
        if (s > 0 && e > 0) sb += ' S' + pad2(s) + 'E' + pad2(e);
    }
    if (list.length > n) {
        sb += '\n另 ' + (list.length - n) + ' 个更新请查看日历';
    }
    return sb;
}

/** [r] 追更排序键。 */
function followSortKey(o) {
    let d = o ? oS(o, 'nextAirDate', '') : '';
    if (d.length < 10) d = '9999-12-31';
    return d + '|' + (o ? oS(o, 'name', '') : '');
}

/** 排序比较器（p017u.L case 0/1）。 */
function cmpFollowKey(a, b) { return cmpS(followSortKey(a), followSortKey(b)); }
function cmpAired(a, b) {
    const ta = oL(a, 'airedAt', LMAX);
    const tb = oL(b, 'airedAt', LMAX);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return cmpS(String(oS(a, 'name', '')).toLowerCase(), String(oS(b, 'name', '')).toLowerCase());
}

/** [t] genre_ids → 中文（cap 2，"/" 连接）。 */
function genreNames(o) {
    const arr = oArr(o, 'genre_ids');
    if (!arr || arr.length === 0) return '';
    const out = [];
    for (let i = 0; i < arr.length && out.length < 2; i++) {
        let s = '';
        switch (oI(arr, i, 0)) {
            case 12: s = '冒险'; break;
            case 14: s = '奇幻'; break;
            case 16: s = '动画'; break;
            case 18: s = '剧情'; break;
            case 27: s = '恐怖'; break;
            case 28: s = '动作'; break;
            case 35: s = '喜剧'; break;
            case 36: s = '历史'; break;
            case 53: s = '惊悚'; break;
            case 80: s = '犯罪'; break;
            case 99: s = '纪录片'; break;
            case 878: case 10765: s = '科幻'; break;
            case 9648: s = '悬疑'; break;
            case 10402: s = '音乐'; break;
            case 10749: s = '爱情'; break;
            case 10751: s = '家庭'; break;
            case 10752: s = '战争'; break;
            case 10759: s = '动作冒险'; break;
            case 10762: s = '儿童'; break;
            case 10764: s = '真人秀'; break;
            case 10767: s = '脱口秀'; break;
            default: s = ''; break;
        }
        if (s !== '') out.push(s);
    }
    return joinC('/', out);
}

// ============================ 首页菜单（posterHome* / x） ============================

/** x(v, z)：ids/names 表。 */
function homeMenuTable(v, tmdb) {
    let ids;
    let names;
    const classes = v ? oArr(v, 'classes') : null;
    if (!classes) {
        ids = (tmdb ? MENU_TMDB : MENU_DOU).slice();
        names = (tmdb ? MENU_TMDB_NAME : MENU_DOU_NAME).slice();
    } else {
        ids = [];
        names = [];
        for (let i = 0; i < classes.length; i++) {
            const c = classes[i];
            ids.push(c && typeof c === 'object' ? oS(c, 'id', '') : '');
            names.push(c && typeof c === 'object' ? oS(c, 'name', '') : '');
        }
    }
    if (ids.indexOf('poster_follow') < 0) {
        ids.unshift('poster_follow');
        names.unshift('我的追更');
    }
    return [ids, names];
}

function posterHomeMenu(tmdb) {
    const c = cfgLoad();
    const v = homeCfg(c, tmdb);
    return homeMenuTable(v, tmdb);
}

function posterHomeIds(tmdb) { return posterHomeMenu(tmdb)[0]; }
function posterHomeNames(tmdb) { return posterHomeMenu(tmdb)[1]; }

function isFollowHomeEnabled(tmdb) {
    const ids = posterHomeIds(tmdb);
    const zArr = u0c(u0k(tmdb), ids, []);
    for (let i = 0; i < ids.length; i++) {
        if (ids[i] === 'poster_follow') return zArr[i];
    }
    return true;
}

function isHomeMenuReady(tmdb) {
    const cfg = tmdb ? homeCfgM : homeCfgL;
    const str = tmdb ? extTmdb : extDouban;
    return cfg !== null || str === null || str === '';
}

function setFollowHomeEnabled(tmdb, enable) {
    if (!isHomeMenuReady(tmdb)) return false;
    const ids = posterHomeIds(tmdb);
    const zArr = u0c(u0k(tmdb), ids, []);
    for (let i = 0; i < ids.length; i++) {
        if (ids[i] === 'poster_follow') {
            zArr[i] = enable;
            return u0m(u0k(tmdb), ids, zArr, []);
        }
    }
    return false;
}

// ============================ 设置面板条目（posterSettingVods） ============================

function posterSettingVods() {
    const c = cfgLoad();
    const isT = cfgIsTMDB(c);
    const count = oI(behStatus(), 'count', 0);
    const out = [];
    const sourceText = (c.a === 1 ? 'TMDB' : '豆瓣') + ' · ' +
        (c.a !== 1 ? '豆瓣模式' : (cfgTMDBReady(c) ? 'TMDB已配置 · ' + c.h : 'TMDB缺少Token'));
    out.push(kv('poster_source', '内容来源', ICON_BASE + 'strategy.jpg', sourceText, { action: 'poster_source' }));
    out.push(kv('poster_tmdb_menu', 'TMDB接口', ICON_BASE + 'go.jpg',
        isT ? cfgTMDBDesc(c) + ' · ' + cfgHostDesc(c) : '豆瓣模式下暂不使用', { action: 'poster_tmdb_menu' }));
    out.push(kv('home_menu_manage', '首页分类', ICON_BASE + 'home0.jpg', u0g(u0k(isT), posterHomeIds(isT), []), { action: 'home_menu_manage' }));
    out.push(kv('poster_display', '海报样式', ICON_BASE + 'sort0.jpg', c.j === 1 ? '宽图卡片' : '竖版海报', { action: 'poster_display' }));
    const fdText = (isFollowHomeEnabled(isT) ? '已开启 · ' : '已关闭 · ') +
        (c.k === 1 ? ('海报展示 · ' + (c.j === 1 ? '宽图卡片' : '竖版海报')) : '列表展示');
    out.push(kv('poster_follow_display', '追更展示', ICON_BASE + 'update.jpg', fdText, { action: 'poster_follow_display' }));
    out.push(kv('poster_ai', 'AI推荐设置', ICON_BASE + 'aiMatch.jpg', cfgAIDesc(c, behP()), { action: 'poster_ai' }));
    const aiText = (cfgAIReady(c) ? '已配置 · ' + c.s : '未配置 · 默认DeepSeek') +
        (count > 0 ? ' · 缓存' + count + '部' : '');
    out.push(kv('poster_ai_manage', 'AI模型与更新', ICON_BASE + 'go.jpg', aiText, { action: 'poster_ai_manage' }));
    out.push(kv('poster_help', '使用帮助', ICON_BASE + 'help.jpg', '数据源、推荐和播放说明', { action: 'poster_help' }));
    out.push(kv('poster_reset', '恢复默认', ICON_BASE + 'recovery.jpg', '重置海报墙设置，保留个人记录', { action: 'poster_reset' }));
    return out;
}

// ============================ 设置入口表（p022z.P1.c0） ============================

const ACTION_TABLE = {
    'poster_personal': true, 'poster_ai': true, 'poster_experience': true,
    'poster_fallback': true, 'poster_source': true, 'poster_tmdb_menu': true,
    'poster_image': true, 'poster_reset': true, 'poster_token': true, 'poster_tmdb': true,
    'home_menu_manage': true, 'poster_follow_display': true, 'poster_ai_config': true,
    'poster_ai_manage': true, 'poster_calendar': true, 'poster_region': true,
    'poster_help': true, 'poster_main': true, 'poster_follow_manage': true,
    'poster_mirror': true, 'poster_api': true, 'poster_ai_profile': true, 'poster_display': true,
};

// ============================ 实例状态 ============================

let homeCfgL = null;   // l：豆瓣 classes 配置
let homeCfgM = null;   // m：TMDB classes 配置
let cfgVersion = 0;    // n
let singleton = null;  // o
let extDouban = '';    // i
let extTmdb = '';      // j
const tmdbCache = new Map(); // c：TMDB 响应缓存（10 分钟，>80 清空）
let cachedHome = null; // b：HomeResult

// ============================ 首页配置（v / w / y / z） ============================

/** PianDan.v(z)：classes 配置解析（ext 注入 URL 时拉取）。 */
function homeCfg(c, tmdb) {
    const cached = tmdb ? homeCfgM : homeCfgL;
    const url = tmdb ? extTmdb : extDouban;
    if (cached) return cached;
    const ver = cfgVersion;
    if (url === null || url === '') return null;
    let parsed = null;
    try {
        const body = wget(2000, url, {});
        const o = JSON.parse(body);
        if (homeCfgValid(o, tmdb)) parsed = o;
    } catch (e) { }
    if (ver === cfgVersion) {
        if (tmdb) homeCfgM = parsed; else homeCfgL = parsed;
    }
    return parsed;
}

/** y()：配置指纹。 */
function homeFingerprint() {
    return JSON.stringify([
        storeGet('smart_poster_wall_config'),
        storeGet('poster_douban_home_menu'),
        storeGet('poster_tmdb_home_menu'),
        behN(),
    ]);
}

/** z(str,str2)：指纹是否一致。 */
function fingerprintMatch(key, source) {
    const c = cfgLoad();
    if (c.o && cfgAIReady(c)) {
        return key === discoveryFingerprint(c, behSnapshot(), oI(behM(), 'refreshGeneration', 0)) &&
            source === sourceFingerprint(c);
    }
    return false;
}

// ============================ Vod 列表构建（H / J / L） ============================

/** L()：海报样式。 */
function posterStyle(c) { return styleRect(c.j === 1 ? 1.78 : 0.68); }

/** [H] 豆瓣条目 → vod。 */
function doubanVods(arr, c) {
    const out = [];
    if (!arr) return out;
    const style = posterStyle(c || cfgLoad());
    for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (!o || typeof o !== 'object') continue;
        const title = oS(o, 'title', '');
        let pic = '';
        try {
            const p = oObj(o, 'pic');
            const normal = p ? oS(p, 'normal', '') : '';
            pic = cfgTrim(normal) === '' ? '' : normal + DOUBAN_PIC_SUFFIX;
        } catch (e) {
            pic = '';
        }
        if (title === '' || pic === '') continue;
        let remark = '';
        try {
            const r = oObj(o, 'rating');
            const v = r ? oS(r, 'value', '') : '';
            remark = v === '' ? '' : '评分 ' + v;
        } catch (e) {
            remark = '';
        }
        out.push(kv('msearch:' + title, title, pic, remark, { style: style }));
    }
    return out;
}

/** [J] TMDB 条目 → vod。 */
function tmdbVods(arr, tag, followMark) {
    const c = cfgLoad();
    const out = [];
    if (!arr) return out;
    for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (!o || typeof o !== 'object') continue;
        const title = k0s(o, 'title', k0s(o, 'name', ''));
        if (title === '') continue;
        let pic = oS(o, 'poster_path', '');
        const backdrop = oS(o, 'backdrop_path', '');
        const wide = c.j === 1 && backdrop !== '';
        if (wide) pic = backdrop;
        if (pic === '') continue;
        const date = k0s(o, 'release_date', k0s(o, 'first_air_date', ''));
        const parts = [];
        if (followMark) {
            let d = '';
            if (date === null || date.length < 10) d = '';
            else if (date === g0(0)) d = '今日更新';
            else if (date === g0(1)) d = '明日更新';
            else d = date.substring(5) + ' 更新';
            if (d !== '') parts.push(d);
            const g = genreNames(o);
            if (g !== '') parts.push(g);
            const s = scoreText(o);
            if (s !== '') parts.push(s);
            parts.push('追更');
        } else {
            if (date.length >= 4) parts.push(date.substring(0, 4));
            const g = genreNames(o);
            if (g !== '') parts.push(g);
            const s = scoreText(o);
            if (s !== '') parts.push(s);
            if (tag === 'calendar') parts.push('追更');
        }
        const extra = { style: styleRect(wide ? 1.78 : 0.68) };
        const v = kv(msearchId(title, date), title, buildTmdbImageUrl(pic, c.d), joinC(' · ', parts), extra);
        if (date.length >= 4) v.vod_year = date.substring(0, 4);
        v.vod_content = oS(o, 'overview', '');
        out.push(v);
    }
    return out;
}

// ============================ 追更条目 → Vod（s） ============================

/** s(o, o2)：TMDB 详情 → 追更记录。 */
function followRecord(c, detail, old) {
    const id = oI(detail, 'id', old ? oI(old, 'tmdbId', 0) : 0);
    const firstAir = k0s(detail, 'first_air_date', old ? oS(old, 'firstAirDate', '') : '');
    const next = oObj(detail, 'next_episode_to_air');
    const last = oObj(detail, 'last_episode_to_air');
    let sched = old ? oArr(old, 'schedule') : null;
    const rec = {
        tmdbId: id,
        name: k0s(detail, 'name', old ? oS(old, 'name', '') : ''),
        originalName: k0s(detail, 'original_name', old ? oS(old, 'originalName', '') : ''),
        firstAirDate: firstAir,
        year: firstAir.length >= 4 ? firstAir.substring(0, 4) : '',
        posterPath: k0s(detail, 'poster_path', old ? oS(old, 'posterPath', '') : ''),
        backdropPath: k0s(detail, 'backdrop_path', old ? oS(old, 'backdropPath', '') : ''),
        overview: k0s(detail, 'overview', old ? oS(old, 'overview', '') : ''),
        status: k0s(detail, 'status', old ? oS(old, 'status', '') : ''),
        nextAirDate: next ? oS(next, 'air_date', '') : '',
        nextSeason: next ? oI(next, 'season_number', 0) : 0,
        nextEpisode: next ? oI(next, 'episode_number', 0) : 0,
        lastAirDate: last ? oS(last, 'air_date', '') : '',
        lastSeason: last ? oI(last, 'season_number', 0) : 0,
        lastEpisode: last ? oI(last, 'episode_number', 0) : 0,
        schedule: sched || [],
        language: c.g,
        checkedAt: Date.now(),
    };
    if (oI(rec, 'tmdbId', 0) > 0 && oI(rec, 'nextSeason', 0) > 0) {
        try {
            const eps = oArr(tmdbApi(c, '/tv/' + rec.tmdbId + '/season/' + rec.nextSeason, G(), 0), 'episodes');
            const future = [];
            for (let i = 0; eps && i < eps.length; i++) {
                const e = eps[i];
                const d = e && typeof e === 'object' ? oS(e, 'air_date', '') : '';
                if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d >= g0(0)) {
                    future.push({ date: d, season: oI(e, 'season_number', rec.nextSeason), episode: oI(e, 'episode_number', 0) });
                }
            }
            rec.schedule = future;
        } catch (e) { }
    }
    return rec;
}

// ============================ TMDB API（c0） ============================

/** c0(path, params, timeout)：TMDB 请求（10 分钟缓存 + K 校验）。 */
function tmdbApi(c, path, params, timeoutMs) {
    if (!cfgTMDBReady(c)) throw new Error('请先在设置中心配置TMDB Token');
    const q = Object.assign({}, params);
    if (!('language' in q)) q.language = c.g;
    if (!('region' in q)) q.region = c.h;
    if (!('include_adult' in q)) q.include_adult = 'false';
    let base = c.c === null || c.c === undefined ? '' : String(c.c);
    if (base === '') base = '';
    else while (base.endsWith('/')) base = base.substring(0, base.length - 1);
    let url = base + (path.startsWith('/') ? path : '/' + path);
    let qs = '';
    for (const k of Object.keys(q)) {
        const v = q[k];
        if (v !== null && v !== undefined && String(v) !== '') {
            if (qs.length > 0) qs += '&';
            qs += enc(String(k)) + '=' + enc(String(v));
        }
    }
    if (qs !== '') url = url + '?' + qs;
    const headers = { 'Accept': 'application/json', 'User-Agent': TMDB_UA };
    headers['Authorization'] = 'Bearer ' + c.b;
    const isList = !/^\/(movie|tv)\/[0-9]+(\/season\/[0-9]+)?$/.test(path);
    const key = jHash(c.b) + '|' + url;
    const now = Date.now();
    let entry = tmdbCache.get(key);
    if (!entry || now - entry.a >= 600000) {
        const body = timeoutMs > 0 ? wget(timeoutMs, url, headers) : xget(url, null, headers);
        const o = tmdbCheck(body, isList);
        if (tmdbCache.size > 80) tmdbCache.clear();
        tmdbCache.set(key, { a: now, b: body });
        return o;
    }
    try {
        return tmdbCheck(entry.b, isList);
    } catch (e) {
        tmdbCache.delete(key);
        const body = timeoutMs > 0 ? wget(timeoutMs, url, headers) : xget(url, null, headers);
        const o = tmdbCheck(body, isList);
        if (tmdbCache.size > 80) tmdbCache.clear();
        tmdbCache.set(key, { a: now, b: body });
        return o;
    }
}

/** h0(path)：Trakt 请求。 */
function traktApi(c, path) {
    const url = 'https://api.trakt.tv' + path;
    const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': TMDB_UA,
        'trakt-api-version': '2',
        'trakt-api-key': TRAKT_KEY,
    };
    const body = xget(url, null, headers);
    if (body === null || cfgTrim(body) === '') throw new Error('Trakt未返回数据');
    const t = cfgTrim(body);
    if (t.startsWith('{')) {
        const o = JSON.parse(t);
        if (oS(o, 'error', '').length > 0) {
            let msg = oS(o, 'error_description', '');
            if (msg === '') {
                msg = oS(o, 'error', '');
                if (msg === '') msg = 'Trakt请求失败';
            }
            throw new Error(msg);
        }
        // Java 落到下段 { 分支 → 抛 error_description/error
        let msg2 = oS(o, 'error_description', '');
        if (msg2 === '') {
            msg2 = oS(o, 'error', '');
            if (msg2 === '') msg2 = 'Trakt返回异常';
        }
        throw new Error(msg2);
    }
    return JSON.parse(t);
}

/** b(arr, type, sort, page, limit)：Trakt 榜单 → TMDB 详情。 */
function traktFill(c, out, type, sort, page, limit) {
    const path = '/' + type + '/' + sort + '?limit=' + limit + '&page=' + page;
    const arr = traktApi(c, path);
    const idKey = type === 'shows' ? 'tv' : 'movie';
    const itemKey = type === 'shows' ? 'show' : 'movie';
    for (let i = 0; arr && i < arr.length && out.length < 20; i++) {
        let o = arr[i];
        const inner = o && typeof o === 'object' ? oObj(o, itemKey) : null;
        if (inner) o = inner;
        const ids = o && typeof o === 'object' ? oObj(o, 'ids') : null;
        const id = ids ? oI(ids, 'tmdb', 0) : 0;
        if (id > 0) out.push(tmdbApi(c, '/' + idKey + '/' + id, G(), 0));
    }
}

// ============================ Discover 变体（Y/Z/a0/b0/f0/p） ============================

/** Y(page, type)：华语 discover。 */
function discoverChina(c, page, type) {
    const q = G('page', String(page), 'sort_by', 'popularity.desc', 'vote_count.gte', '2', 'with_original_language', 'zh');
    q['with_origin_country'] = 'CN';
    return tmdbApi(c, '/discover/' + type, q, 0);
}

/** Z(page, map)：电影 discover。 */
function discoverMovie(c, page, map) {
    const q = G('page', String(page), 'include_video', 'false', 'sort_by', movieSort(fget('sort', fget('order_rule', 'T', map), map)));
    const genre = genreToId(fget('类型', fget('genre', '', map), map));
    const area = fget('地区', fget('area', '', map), map);
    const year = fget('年代', '', map);
    if (genre !== '') q['with_genres'] = genre;
    const rc = regionCode(area);
    if (rc !== '') q['with_origin_country'] = rc;
    if (/^\d{4}$/.test(year)) q['primary_release_year'] = year;
    if (fget('sort', '', map) === 'S' || fget('sort', '', map) === 'rank') q['vote_count.gte'] = '50';
    return tmdbApi(c, '/discover/movie', q, 0);
}

/** a0(page, genre, area, map)：剧集 discover。 */
function discoverTv(c, page, genre, area, map) {
    let sort;
    const s = fget('sort', 'T', map);
    if (s === 'R') sort = 'first_air_date.desc';
    else sort = s === 'S' ? 'vote_average.desc' : 'popularity.desc';
    const q = G('page', String(page), 'sort_by', sort);
    if (genre !== '') q['with_genres'] = genre;
    const rc = regionCode(area);
    if (rc !== '') q['with_origin_country'] = rc;
    const year = fget('年代', '', map);
    if (/^\d{4}$/.test(year)) q['first_air_date_year'] = year;
    if (fget('sort', '', map) === 'S') q['vote_count.gte'] = '30';
    return tmdbApi(c, '/discover/tv', q, 0);
}

/** b0(page, media, map)：order_rule discover。 */
function discoverOrder(c, page, media, map) {
    const rule = fget('order_rule', 'popularity', map);
    let sort;
    if (rule === 'time') sort = media === 'movie' ? 'primary_release_date.desc' : 'first_air_date.desc';
    else sort = rule === 'rating' ? 'vote_average.desc' : 'popularity.desc';
    const q = G('page', String(page), 'sort_by', sort, 'include_video', 'false', 'vote_count.gte', rule === 'rating' ? '100' : '5');
    let genre = fget('genre', 'all', map);
    const isMovie = media === 'movie';
    if (genre !== null && genre !== undefined && genre !== '' && genre !== 'all') {
        switch (genre) {
            case 'action': genre = isMovie ? '28' : '10759'; break;
            case 'comedy': genre = '35'; break;
            case 'horror': genre = '27'; break;
            case 'fantasy': genre = isMovie ? '14' : '10765'; break;
            case 'crime': genre = '80'; break;
            case 'drama': genre = '18'; break;
            case 'scifi': genre = isMovie ? '878' : '10765'; break;
            case 'documentary': genre = '99'; break;
            case 'animation': genre = '16'; break;
            case 'romance': genre = '10749'; break;
            case 'mystery': genre = '9648'; break;
            default: genre = /^\d+$/.test(genre) ? genre : ''; break;
        }
    } else {
        genre = '';
    }
    if (genre !== '') q['with_genres'] = genre;
    const rc = regionCode(fget('region', '', map));
    if (rc !== '') q['with_origin_country'] = rc;
    return tmdbApi(c, '/discover/' + media, q, 0);
}

/** f0(page, map)：平台 discover。 */
function discoverPlatform(c, page, map) {
    let sortBy = fget('sort_by', '', map);
    let media = fget('media', 'tv', map);
    if (sortBy !== '') media = sortBy.startsWith('movie') ? 'movie' : 'tv';
    const isMovie = media === 'movie';
    let sort = 'popularity.desc';
    const raw = fget('sort', 'T', map);
    if (raw !== 'popularity.desc' && raw !== 'vote_average.desc') {
        if (raw === 'first_air_date.desc') {
            if (isMovie) sort = 'primary_release_date.desc';
            else sort = 'first_air_date.desc';
        } else if (raw !== 'primary_release_date.desc') {
            if (isMovie) sort = movieSort(raw);
            else sort = raw === 'R' ? 'first_air_date.desc' : (raw === 'S' ? 'vote_average.desc' : 'popularity.desc');
        } else {
            sort = raw;
        }
    } else {
        sort = raw;
    }
    const q = G('page', String(page), 'sort_by', sort, 'watch_region', fget('watch_region', c.h, map));
    if (sortBy === 'tv_anime') q['with_genres'] = '16';
    if (sortBy === 'tv_variety') q['with_genres'] = '10764|10767';
    if (sortBy === 'tv_drama') q['without_genres'] = '16,10764,10767';
    const platform = fget('platform', '', map);
    if (platform !== '') {
        if (isMovie || !isTvPlatform(platform)) q['with_watch_providers'] = platform;
        else q['with_networks'] = platform;
    }
    return tmdbApi(c, isMovie ? '/discover/movie' : '/discover/tv', q, 0);
}

/** p(map)：FlixPatrol TOP10 抓取。 */
function flixpatrol(c, map) {
    let platform = fget('platform', '8', map);
    let plat = 'netflix';
    if (platform === '337' || platform === 'disney') plat = 'disney';
    else if (platform === '350' || platform === 'apple-tv') plat = 'apple-tv';
    else if (platform === '9' || platform === 'amazon-prime') plat = 'amazon-prime';
    else if (platform === '384' || platform === '1899' || platform === 'hbo') plat = 'hbo';
    else if (platform === '15' || platform === 'hulu') plat = 'hulu';
    let region = fget('sort_by', 'united-states', map);
    if (region === 'world' || region === 'japan' || region === 'taiwan' || region === 'hong-kong' ||
        region === 'south-korea' || region === 'united-kingdom') {
        // 原值
    } else if (region === 'JP' || region === '日本') region = 'japan';
    else if (region === 'TW' || region === '台湾') region = 'taiwan';
    else if (region === 'HK' || region === '香港') region = 'hong-kong';
    else if (region === 'KR' || region === '韩国') region = 'south-korea';
    else if (region === 'GB' || region === '英国') region = 'united-kingdom';
    else region = 'united-states';
    const media = fget('media', fget('mediaType', 'tv', map), map);
    const html = xget('https://flixpatrol.com/top10/' + plat + '/' + region + '/', null, { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)' });
    const $ = docLoad(html, '');
    const out = [];
    $('.card-table tbody tr').each(function () {
        if (out.length >= 10) return false;
        const a = $(this).find('td:nth-child(3) a, td a').first();
        if (a.length === 0) return;
        const title = a.text().replace(/\s+/g, ' ').trim();
        if (title === '') return;
        const results = oArr(tmdbApi(c, '/search/' + media, G('query', title, 'page', '1'), 0), 'results');
        const first = results && results.length > 0 ? results[0] : null;
        if (first) out.push(first);
    });
    return { results: out, total_pages: 1, total_results: out.length };
}

// ============================ 推荐解析（O / P） ============================

/** O(o, c)：单条推荐解析 → {vod, reason} 或 null。 */
function resolveRecommend(c, o) {
    if (!o || typeof o !== 'object') return null;
    const isT = cfgIsTMDB(c);
    let found = null;
    let kvod = null;
    if (isT) {
        const type = oS(o, 'type', '');
        const title = behC(oS(o, 'title', ''));
        const orig = behC(oS(o, 'originalTitle', ''));
        const year = oS(o, 'year', '');
        const r1 = oArr(tmdbApi(c, '/search/multi', G('query', oS(o, 'title', ''), 'page', '1'), 0), 'results');
        const arr1 = [];
        for (let i = 0; r1 && i < r1.length; i++) {
            const e = r1[i];
            if (e && typeof e === 'object') arr1.push(e);
        }
        found = bestMatch(arr1, type, title, orig, year, true);
        if (!found) {
            if (!(orig === '' || orig === title)) {
                const r2 = oArr(tmdbApi(c, '/search/multi', G('query', oS(o, 'originalTitle', ''), 'page', '1'), 0), 'results');
                const arr2 = [];
                for (let i = 0; r2 && i < r2.length; i++) {
                    const e = r2[i];
                    if (e && typeof e === 'object') arr2.push(e);
                }
                found = bestMatch(arr2, type, title, orig, year, true);
            }
        }
        if (found) {
            const list = tmdbVods([found], 'recommend', false);
            kvod = list.length > 0 ? list[0] : null;
        }
    } else {
        const type = oS(o, 'type', '');
        const titleC = behC(oS(o, 'title', ''));
        const origC = behC(oS(o, 'originalTitle', ''));
        const year = oS(o, 'year', '');
        const arr1 = [];
        try { doubanSearch(oS(o, 'title', ''), arr1); } catch (e) { }
        found = bestMatch(arr1, type, titleC, origC, year, false);
        if (!found && behC(oS(o, 'originalTitle', '')) !== behC(oS(o, 'title', ''))) {
            const arr2 = [];
            try { doubanSearch(oS(o, 'originalTitle', ''), arr2); } catch (e) { }
            found = bestMatch(arr2, type, titleC, origC, year, false);
        }
        if (found) {
            const name = oS(found, 'title', '');
            const cover = oS(found, 'cover_url', '');
            if (name === '' || cover === '') {
                kvod = null;
            } else {
                const rating = oObj(found, 'rating');
                let remark;
                if (rating && oD(rating, 'value', 0) > 0) remark = '评分 ' + oS(rating, 'value', '');
                else remark = '豆瓣推荐';
                const fy = oS(found, 'year', '');
                kvod = kv(msearchId(name, fy), name, cover + DOUBAN_PIC_SUFFIX, remark, { style: posterStyle(c) });
                kvod.vod_year = fy;
            }
        }
    }
    if (!kvod) return null;
    const reason = oS(o, 'reason', '');
    kvod.vod_remarks = reason;
    return { vod: kvod, reason: reason };
}

/** P(arr, c)：推荐批量验证（Java 线程池 → JS 串行）。 */
function resolveAll(c, arr) {
    const out = [];
    let done = 0;
    const total = arr ? arr.length : 0;
    for (let i = 0; arr && i < arr.length; i++) {
        const item = arr[i];
        try {
            const r = resolveRecommend(c, item);
            if (r) out.push(r);
        } catch (e) { }
        done++;
        // Java: InitOrigin.run(new M(...)) 进度回调 → JS no-op
    }
    return out.slice(0, 18);
}

// ============================ AI 触发（U / R / cancel） ============================

/** U(z)：触发 AI 更新（Java 后台线程；JS 调度点 no-op，语义保留）。 */
function triggerAI(c, empty) {
    const gen = aiGeneration;
    if (empty) {
        // Java: InitOrigin.run(new U1(1, successAt)) → 进度 UI；JS no-op。
    }
    // Java: InitOrigin.execute(new M(this, gen, 0)) → AI 生成后台任务；JS no-op。
}

function cancelAiUpdates() {
    aiGeneration++;
    aiRefreshFlag = false;
}

function refreshAiNow() {
    const c = cfgLoad();
    if (!c.o || !cfgAIReady(c) || !behP()) return false;
    triggerAI(c, true);
    return true;
}

function onBehaviorRecorded() {
    if (singleton) schedAIRefresh();
}

/** addFollow(o)：公共静态入口（其他类引用）。 */
function addFollow(o) {
    const inst = singleton;
    const id = o ? oI(o, 'id', oI(o, 'tmdbId', 0)) : 0;
    if (inst && id > 0) {
        try {
            const c = cfgLoad();
            const detail = tmdbApi(c, '/tv/' + id, G(), 0);
            if (oI(detail, 'id', 0) !== id) return false;
            return behS(followRecord(c, detail, o));
        } catch (e) { }
    }
    return false;
}

/** searchFollowCandidates(str)：公共静态入口。 */
function searchFollowCandidates(str) {
    const inst = singleton;
    const q = str === null ? '' : cfgTrim(str);
    if (!inst || q === '') return [];
    try {
        const c = cfgLoad();
        const r = oArr(tmdbApi(c, '/search/tv', G('query', q, 'page', '1'), 0), 'results');
        return r || [];
    } catch (e) {
        return [];
    }
}

// ============================ 主页内容（E / g） ============================

/** g(v)：filters（追更排期组）。 */
function filtersOf(c, v) {
    const src = v ? oObj(v, 'filters') : null;
    const filters = src ? jCopy(src) : {};
    if (cfgTMDBReady(c) || behN() > 0) {
        filters['poster_follow'] = [fgroup('range', '排期', [
            fval('全部', 'all'), fval('今日更新', 'today'), fval('明日更新', 'tomorrow'),
            fval('未来7天', '7'), fval('未来30天', '30'), fval('待官宣', 'pending'), fval('已完结', 'ended'),
        ])];
    }
    return filters;
}

/** E()：home 内容。 */
function homeBuild() {
    const c = cfgLoad();
    const v = homeCfg(c, cfgIsTMDB(c));
    const classes = [];
    if (c.p && c.o && cfgAIReady(c)) {
        classes.push(cls('poster_recommend', 'AI推荐', null, null));
    }
    const isT = cfgIsTMDB(c);
    const key = u0k(isT);
    const table = homeMenuTable(v, isT);
    const ids = table[0];
    const names = table[1];
    const order = u0e(key, ids, []);
    for (const idx of order) {
        const id = ids[idx];
        if (id !== 'poster_follow') {
            classes.push(cls(id, names[idx], null, null));
        } else if (cfgTMDBReady(c) || behN() !== 0) {
            const st = c.k === 0 ? styleList() : posterStyle(c);
            classes.push(cls('poster_follow', names[idx], null, st));
        }
    }
    classes.push(cls('poster_setting', '智能海报墙', null, null));
    let list;
    if (isT) {
        try {
            let l = tmdbVods(oArr(tmdbApi(c, '/trending/all/day', G('page', '1'), 6000), 'results'), 'trend', false);
            if (l.length > 20) l = l.slice(0, 20);
            list = l;
        } catch (e) {
            const errList = tmdbErrorVods(e && e.message ? e.message : '');
            recordMedia(errList);
            return resHome(classes, errList, filtersOf(c, v));
        }
    } else {
        try {
            const body = wget(6000, 'https://frodo.douban.com/api/v2/subject_collection/subject_real_time_hotest/items?apikey=' + DOUBAN_KEY, doubanHeaders());
            const items = oArr(JSON.parse(body), 'subject_collection_items');
            if (!items) throw new Error('豆瓣响应缺少首页列表，请稍后重试');
            list = doubanVods(items, c);
        } catch (e) {
            const msg = e && e.message ? e.message : '请检查网络后重新进入片单';
            list = [kv('poster_source', '豆瓣加载失败', ICON_BASE + 'go.jpg', msg, { action: 'poster_source' })];
        }
    }
    recordMedia(list);
    return resHome(classes, list, filtersOf(c, v));
}

/** V()：弹出缓存的 HomeResult。 */
function popHome() {
    const r = cachedHome;
    cachedHome = null;
    return r;
}

let pseudoTid = 1; // HomeResult.d 线程 id（JS 单线程固定值）
let bootMonotonic = Date.now();

// ============================ 分类（$host$f9d7235748f992e0） ============================

/** poster_setting 分支。 */
function catPosterSetting(pg) {
    const list = posterSettingVods();
    recordMedia(list);
    return resPage(list, pageOf(pg), 1, 20, list.length);
}

/** poster_recommend 分支。 */
function catPosterRecommend(c, pg) {
    const page = pageOf(pg);
    if (!c.o || !cfgAIReady(c)) return resJust([]);
    const snap = behSnapshot();
    const ai = behM();
    const resolved = oArr(ai, 'resolvedItems');
    const seen = {};
    const plays = oArr(snap, 'plays');
    for (let i = 0; plays && i < plays.length; i++) {
        const p = plays[i];
        const t = behC(p && typeof p === 'object' ? oS(p, 'title', '') : '');
        if (t !== '') seen[t] = true;
    }
    const searches = oArr(snap, 'searches');
    for (let i = 0; searches && i < searches.length; i++) {
        const s = searches[i];
        const t = behC(s && typeof s === 'object' ? oS(s, 'key', oS(s, 'text', '')) : '');
        if (t !== '') seen[t] = true;
    }
    const recList = [];
    for (let i = 0; resolved && i < resolved.length; i++) {
        const item = resolved[i];
        const vodO = item && typeof item === 'object' ? oObj(item, 'vod') : null;
        if (!vodO) continue;
        const name = behC(oS(vodO, 'vod_name', ''));
        if (name === '' || seen[name]) continue;
        seen[name] = true;
        const reason = oS(item, 'reason', '');
        if (reason !== '') vodO.vod_remarks = reason;
        recList.push(vodO);
    }
    const resolvedSource = oS(ai, 'resolvedSource', '');
    const staleSource = (resolved && resolved.length > 0) ? (sourceFingerprint(c) !== resolvedSource) : false;
    const staleReq = oL(ai, 'requestedAt', 0) > oL(ai, 'successAt', 0);
    const profile = oObj(ai, 'profile');
    const noProfile = !(profile && Object.keys(profile).length > 0);
    if (page === 1) {
        if (behP()) {
            if (recList.length > 0 && !noProfile) {
                // 近 6h 有播放则不调度刷新（Java while 扫描 plays 语义）
                const now = Date.now();
                let hasRecent = false;
                for (let i = 0; plays && i < plays.length; i++) {
                    const p = plays[i];
                    const lastAt = p && typeof p === 'object' ? oL(p, 'lastAt', 0) : 0;
                    if (lastAt <= now && lastAt >= now - 21600000) { hasRecent = true; break; }
                }
                if (!hasRecent && !staleSource && !staleReq && oB(ai, 'stale', false)) schedAIRefresh();
            }
            triggerAI(c, recList.length === 0);
        } else if (oB(ai, 'stale', false)) {
            schedAIRefresh();
        }
    }
    const size = recList.length;
    const total = size + 1;
    const pageCount = Math.floor((size + 18) / 18);
    let from = Math.min(total, (page - 1) * 18);
    const to = Math.min(total, from + 18);
    const out = [];
    const pageRecs = []; // 本页推荐条目（arrayList4，不含画像卡）
    while (from < to) {
        if (from === 0) {
            const title = (!profile || Object.keys(profile).length <= 0)
                ? ((oS(ai, 'status', '') === 'loading' || oS(ai, 'status', '') === 'resolving') ? '正在生成...' : '生成口味画像')
                : oS(profile, 'title', '画像已生成');
            out.push(kv('poster_ai_profile', '我的口味画像', ICON_BASE + 'aiMatch.jpg', title,
                { action: 'poster_ai_profile', style: posterStyle(c) }));
        } else {
            const it = recList[from - 1];
            out.push(it);
            pageRecs.push(it);
        }
        from++;
    }
    // 推荐关键词回写（Java synchronized 块：arrayList4 与 recommended 不一致时重建）
    if (pageRecs.length > 0) {
        try {
            const h = behH();
            const recommended = oArr(h, 'recommended');
            if (!behLMatch(recommended, pageRecs)) {
                const arr = [];
                const set = {};
                const now2 = Date.now();
                for (const item of pageRecs) {
                    const g = behG(120, behF2(item ? item.vod_name || '' : ''));
                    const k = behC(g);
                    if (k !== '' && !set[k]) {
                        set[k] = true;
                        arr.push({ key: k, title: g, lastAt: now2 });
                        if (arr.length >= 30) break;
                    }
                }
                for (let i = 0; recommended && i < recommended.length && arr.length < 30; i++) {
                    const o = recommended[i];
                    if (o && typeof o === 'object' && !set[oS(o, 'key', '')]) {
                        set[oS(o, 'key', '')] = true;
                        arr.push(o);
                    }
                }
                h.recommended = arr;
                behV(h);
            }
        } catch (e) { }
    }
    recordMedia(out);
    return resPage(out, page, pageCount, 18, total);
}

/** poster_follow 分支（排期筛选 + 分页 + filters）。 */
function catPosterFollowInner(c, valid, pg, map) {
    let range = String(fget('range', '', map) || '').trim();
    if (range === '') range = String(fget('filter_range', '', map) || '').trim();
    if (range === '') range = String(fget('poster_follow_range', '', map) || '').trim();
    if (range === '') range = String(fget('排期', '', map) || '').trim();
    let r5;
    if (range === '全部' || range.toLowerCase() === 'all') r5 = 'all';
    else if (range === '今日更新' || range.toLowerCase() === 'today') r5 = 'today';
    else if (range === '明日更新' || range.toLowerCase() === 'tomorrow') r5 = 'tomorrow';
    else if (range === '未来7天' || range.toLowerCase() === '7d') r5 = '7';
    else if (range === '未来30天' || range.toLowerCase() === '30d') r5 = '30';
    else if (range === '待官宣' || range.toLowerCase() === 'pending') r5 = 'pending';
    else if (range === '已完结' || range.toLowerCase() === 'ended') r5 = 'ended';
    else if (range === '') r5 = 'all';
    else r5 = range;
    const today = g0(0);
    const tomorrow = g0(1);
    const out = [];
    const manageStyle = c.k === 0 ? styleList() : posterStyle(c);
    out.push(kv('poster_follow_manage', '管理我的追更', ICON_BASE + 'update.jpg',
        '已订阅 ' + behN() + ' 部', { action: 'poster_follow_manage', style: manageStyle }));
    for (const o of valid) {
        let keep;
        if (r5 === 'all') keep = true;
        else {
            const nad = oS(o, 'nextAirDate', '');
            const lad = oS(o, 'lastAirDate', '');
            if (r5 === 'today') keep = nad === today || lad === today;
            else if (r5 === 'tomorrow') keep = nad === tomorrow;
            else if (r5 === '7' || r5 === '30') {
                const until = g0((r5 === '7' ? 7 : 30) - 1);
                keep = nad.length >= 10 && nad >= today && nad <= until;
            } else if (r5 === 'pending') {
                keep = nad.length < 10 && !isEnded(oS(o, 'status', ''));
            } else if (r5 === 'ended') {
                keep = isEnded(oS(o, 'status', ''));
            } else keep = true;
        }
        if (!keep) continue;
        const name = oS(o, 'name', '');
        let pic = oS(o, 'posterPath', '');
        const backdrop = oS(o, 'backdropPath', '');
        if ((c.j !== 1 && backdrop !== '') || pic === '') pic = backdrop;
        if (name === '' || pic === '') continue;
        const firstAir = oS(o, 'firstAirDate', '');
        const nad = oS(o, 'nextAirDate', '');
        let remark;
        if (nad.length < 10) {
            if (lad === today) {
                const ls = oI(o, 'lastSeason', 0);
                const le = oI(o, 'lastEpisode', 0);
                remark = (ls <= 0 || le <= 0) ? '今日已更新' : '今日已更新 · S' + pad2(ls) + 'E' + pad2(le);
            } else {
                remark = isEnded(oS(o, 'status', '')) ? '已完结' : '待官宣';
            }
        } else {
            let base;
            if (nad === today) base = '今日更新';
            else if (nad === tomorrow) base = '明日更新';
            else base = nad.substring(5) + ' 更新';
            const ns = oI(o, 'nextSeason', 0);
            const ne = oI(o, 'nextEpisode', 0);
            remark = (ns > 0 && ne > 0) ? base + ' · S' + pad2(ns) + 'E' + pad2(ne) : base;
        }
        const style = c.k === 0 ? styleList() : posterStyle(c);
        const v = kv(msearchId(name, firstAir), name, buildTmdbImageUrl(pic, c.d), remark, { style: style });
        if (firstAir.length >= 4) v.vod_year = firstAir.substring(0, 4);
        v.vod_content = oS(o, 'overview', '');
        out.push(v);
    }
    const page = pageOf(pg);
    const size = out.length;
    const pageCount = Math.max(1, Math.floor((size + 19) / 20));
    const from = Math.min(size, (page - 1) * 20);
    const to = Math.min(size, from + 20);
    const slice = out.slice(from, to);
    recordMedia(slice);
    const filters = {};
    filters['poster_follow'] = [fgroup('range', '排期', [
        fval('全部', 'all'), fval('今日更新', 'today'), fval('明日更新', 'tomorrow'),
        fval('未来7天', '7'), fval('未来30天', '30'), fval('待官宣', 'pending'), fval('已完结', 'ended'),
    ])];
    const r = JSON.parse(resPage(slice, page, pageCount, 20, size));
    r.filters = filters;
    return JSON.stringify(r);
}

/** anime（豆瓣源）分支：bgm/anilist/mal/bili。 */
function catAnime(c, pg, map) {
    const page = pageOf(pg);
    const src = fget('anime_source', 'bili', map);
    const list = [];
    if (src === 'cal') {
        const cal = JSON.parse(xget('https://api.bgm.tv/calendar', null, null));
        let idx = 7;
        if (fget('cal_day', 'today', map) === 'today') {
            const dow = new Date().getDay(); // 0=周日
            idx = dow === 0 ? 7 : dow;
        } else {
            idx = pageOf(fget('cal_day', '1', map));
        }
        let items = [];
        for (let i = 0; i < cal.length; i++) {
            const day = cal[i];
            const wd = day && typeof day === 'object' ? oObj(day, 'weekday') : null;
            if (wd && oI(wd, 'id', 0) === idx) {
                items = oArr(day, 'items') || [];
                break;
            }
        }
        for (let i = 0; i < items.length && list.length < 20; i++) {
            const it = items[i];
            if (!it || typeof it !== 'object') continue;
            const img = oObj(it, 'images');
            const rating = oObj(it, 'rating');
            const name = k0s(it, 'name_cn', k0s(it, 'name', ''));
            const pic = img ? k0s(img, 'large', k0s(img, 'common', '')) : '';
            if (name === '' || pic === '') continue;
            const score = rating ? oD(rating, 'score', 0) : 0;
            list.push(kv('msearch:' + name, name, pic,
                score > 0 ? fmt1f(score) : 'Bangumi', { style: posterStyle(c) }));
        }
    } else if (src === 'anilist') {
        const q = 'query($page:Int,$perPage:Int){Page(page:$page,perPage:$perPage){media(type:ANIME,sort:' +
            fget('anilist_sort', 'TRENDING_DESC', map) + '){title{native romaji english}seasonYear coverImage{large}}}}';
        const body = '{' +
            '"query":' + JSON.stringify(q) + ',' +
            '"variables":{"page":' + page + ',"perPage":20}}';
        const resp = xpost('https://graphql.anilist.co', body, null);
        const data = oObj(JSON.parse(resp.content), 'data');
        const pgO = data ? oObj(data, 'Page') : null;
        const media = pgO ? oArr(pgO, 'media') : null;
        for (let i = 0; media && i < media.length; i++) {
            const m = media[i];
            if (!m || typeof m !== 'object') continue;
            const title = oObj(m, 'title');
            const cover = oObj(m, 'coverImage');
            const name = title ? k0s(title, 'native', k0s(title, 'romaji', k0s(title, 'english', ''))) : '';
            const pic = cover ? oS(cover, 'large', '') : '';
            if (name === '' || pic === '') continue;
            const y = oI(m, 'seasonYear', 0);
            list.push(kv('msearch:' + name, name, pic, y > 0 ? String(y) : 'AniList', { style: posterStyle(c) }));
        }
    } else if (src === 'mal') {
        const sort = fget('mal_sort', 'airing', map);
        let url = 'https://api.jikan.moe/v4/top/anime?';
        url += sort === 'movie' ? 'type=movie' : 'filter=' + enc(sort);
        url += '&page=' + page + '&limit=20';
        const data = oArr(JSON.parse(xget(url, null, null)), 'data');
        for (let i = 0; data && i < data.length; i++) {
            const m = data[i];
            if (!m || typeof m !== 'object') continue;
            const img = oObj(m, 'images');
            const jpg = img ? oObj(img, 'jpg') : null;
            const name = oS(m, 'title', '');
            const pic = jpg ? oS(jpg, 'image_url', '') : '';
            if (name === '' || pic === '') continue;
            const score = oD(m, 'score', 0);
            list.push(kv('msearch:' + name, name, pic, score > 0 ? fmt1f(score) : 'MAL', { style: posterStyle(c) }));
        }
    } else {
        const body = xget('https://api.bilibili.com/pgc/web/rank/list?day=3&season_type=' + enc(fget('bili_sort', '1', map)), null,
            { 'User-Agent': TMDB_UA, 'Referer': 'https://www.bilibili.com/' });
        const o = JSON.parse(body);
        let arr = null;
        const result = oObj(o, 'result');
        if (result) arr = oArr(result, 'list');
        if (!arr && oObj(o, 'data')) arr = oArr(oObj(o, 'data'), 'list');
        for (let i = 0; arr && i < arr.length; i++) {
            const m = arr[i];
            if (!m || typeof m !== 'object') continue;
            const ep = oObj(m, 'new_ep');
            const name = oS(m, 'title', '');
            const pic = oS(m, 'cover', '');
            if (name === '' || pic === '') continue;
            let remark = k0s(m, 'index_show', 'Bilibili');
            if (ep) remark = k0s(ep, 'index_show', remark);
            list.push(kv('msearch:' + name, name, pic, remark, { style: posterStyle(c) }));
        }
    }
    recordMedia(list);
    return resPage(list, page, list.length === 0 ? 1 : page + 1, 20, list.length);
}

// ============================ TMDB 处理器（W） ============================

function tmdbHandler(c, handler, pg, map) {
    const page = pageOf(pg);
    let data;
    switch (handler) {
        case 'rank_list_movie': {
            const kind = fget('榜单', 'popular', map);
            if (kind === 'now_playing' || kind === 'movie_showing') data = tmdbApi(c, '/movie/now_playing', G('page', String(page)), 0);
            else if (kind === 'upcoming' || kind === 'movie_soon') data = tmdbApi(c, '/movie/upcoming', G('page', String(page)), 0);
            else if (kind === 'top_rated' || kind === 'movie_classic') data = tmdbApi(c, '/movie/top_rated', G('page', String(page)), 0);
            else if (kind === 'trending') data = tmdbApi(c, '/trending/movie/week', G('page', String(page)), 0);
            else data = tmdbApi(c, '/movie/popular', G('page', String(page)), 0);
            break;
        }
        case 'tv_hot': {
            const kind = fget('type', 'popular', map);
            if (kind === 'airing_today') data = tmdbApi(c, '/tv/airing_today', G('page', String(page)), 0);
            else if (kind === 'on_the_air') data = tmdbApi(c, '/tv/on_the_air', G('page', String(page)), 0);
            else if (kind === 'top_rated') data = tmdbApi(c, '/tv/top_rated', G('page', String(page)), 0);
            else data = tmdbApi(c, '/tv/popular', G('page', String(page)), 0);
            break;
        }
        case 'anime_cn':
            data = discoverTv(c, page, '16', '中国大陆', map);
            break;
        case 'show_hot': {
            const q = G('page', String(page), 'with_genres', '10764|10767', 'include_null_first_air_dates', 'false', 'sort_by', 'popularity.desc');
            const rc = regionCode(fget('sort_by', fget('地区', '中国大陆', map), map));
            if (rc !== '') q['with_origin_country'] = rc;
            const lt = fget('list_type', 'hot', map);
            if (lt === 'today') {
                const t = g0(0);
                q['air_date.gte'] = t;
                q['air_date.lte'] = t;
            } else if (lt === 'tomorrow') {
                const t = g0(1);
                q['air_date.gte'] = t;
                q['air_date.lte'] = t;
            } else if (lt === 'trend') {
                const d = new Date();
                d.setFullYear(d.getFullYear() - 5);
                q['first_air_date.gte'] = fmtDate(d);
            } else if (lt === 'top') {
                q['sort_by'] = 'vote_average.desc';
                q['vote_count.gte'] = '15';
            }
            data = tmdbApi(c, '/discover/tv', q, 0);
            break;
        }
        case 'hot_gaia':
            data = discoverMovie(c, page, map);
            break;
        case 'calendar': {
            const day = fget('day', 'week', map);
            const from = g0(0);
            const to = day === 'today' ? from : (day === 'tomorrow' ? g0(1) : g0(Math.max(0, c.i - 1)));
            const q = G('page', String(page), 'sort_by', 'first_air_date.asc', 'air_date.gte', from, 'air_date.lte', to, 'include_null_first_air_dates', 'false');
            const type = fget('type', 'all', map);
            if (type === 'anime') q['with_genres'] = '16';
            if (type === 'variety') q['with_genres'] = '10764|10767';
            if (type === 'documentary') q['with_genres'] = '99';
            const rc = regionCode(fget('area', '', map));
            if (rc !== '') q['with_origin_country'] = rc;
            data = tmdbApi(c, '/discover/tv', q, 0);
            break;
        }
        case 'tv': {
            let genre = fget('类型', '', map);
            let gid = '99';
            if (genre !== null && genre !== undefined) {
                switch (genre) {
                    case '儿童': gid = '10762'; break;
                    case '动作': gid = '10759'; break;
                    case '剧情': gid = '18'; break;
                    case '动画': gid = '16'; break;
                    case '喜剧': gid = '35'; break;
                    case '家庭': gid = '10751'; break;
                    case '悬疑': gid = '9648'; break;
                    case '犯罪': gid = '80'; break;
                    case '科幻': gid = '10765'; break;
                    case '综艺': case '真人秀': gid = '10764'; break;
                    case '纪录片': gid = '99'; break;
                    case '脱口秀': gid = '10767'; break;
                    default: gid = /^\d+$/.test(genre) ? genre : ''; break;
                }
            } else {
                gid = '';
            }
            data = discoverTv(c, page, gid, fget('地区', '', map), map);
            break;
        }
        case 'anime': {
            const s = fget('tmdb_sort', 'trending', map);
            let sort;
            if (s === 'new') sort = 'first_air_date.desc';
            else sort = s === 'top' ? 'vote_average.desc' : 'popularity.desc';
            const q = G('page', String(page), 'with_genres', '16', 'include_null_first_air_dates', 'false', 'sort_by', sort);
            if (s === 'top') q['vote_count.gte'] = '80';
            const rc = regionCode(fget('地区', '日本', map));
            if (rc !== '') q['with_origin_country'] = rc;
            data = tmdbApi(c, '/discover/tv', q, 0);
            break;
        }
        case 'genre': {
            const src = fget('sort_by', 'all', map);
            if (src === 'movie') data = discoverOrder(c, page, 'movie', map);
            else if (src === 'tv') data = discoverOrder(c, page, 'tv', map);
            else data = mergeResults(discoverOrder(c, page, 'movie', map), discoverOrder(c, page, 'tv', map));
            break;
        }
        case 'movie': {
            const src = fget('movie_source', '', map);
            if (src === '') data = discoverMovie(c, page, map);
            else if (src === 'yearly') {
                const d = new Date();
                data = tmdbApi(c, '/discover/movie', G('page', String(page),
                    'primary_release_year', fget('yearly_sort', String(d.getFullYear()), map),
                    'sort_by', 'vote_average.desc', 'vote_count.gte', '100', 'include_video', 'false'), 0);
            } else if (src === 'genre') {
                data = tmdbApi(c, '/discover/movie', G('page', String(page),
                    'with_genres', genreToId(fget('genre_sort', '科幻', map)),
                    'sort_by', 'popularity.desc', 'include_video', 'false'), 0);
            } else {
                const g = fget('general_sort', 'popular', map);
                if (g === 'top_rated') data = tmdbApi(c, '/movie/top_rated', G('page', String(page)), 0);
                else if (g === 'now_playing') data = tmdbApi(c, '/movie/now_playing', G('page', String(page)), 0);
                else if (g === 'upcoming') data = tmdbApi(c, '/movie/upcoming', G('page', String(page)), 0);
                else if (g === 'revenue' || g === 'box_office') data = tmdbApi(c, '/discover/movie', G('page', String(page), 'sort_by', 'revenue.desc'), 0);
                else if (g === 'oscar') data = tmdbApi(c, '/discover/movie', G('page', String(page), 'sort_by', 'vote_average.desc', 'with_keywords', '818', 'vote_count.gte', '1000'), 0);
                else data = tmdbApi(c, '/movie/popular', G('page', String(page)), 0);
            }
            break;
        }
        case 'top10': {
            if (page === 1) {
                try {
                    const p = flixpatrol(c, map);
                    const pr = oArr(p, 'results');
                    if (!pr || pr.length <= 0) {
                        data = top10Fallback(c, page, map);
                    } else {
                        data = p;
                    }
                } catch (e) {
                    data = top10Fallback(c, page, map); // Java 空 catch（JADX 丢弃重复块，按同分支兜底）
                }
            } else {
                data = top10Fallback(c, page, map);
            }
            break;
        }
        case 'trend': {
            const hub = fget('hub_source', 'tmdb', map);
            if (hub === 'rt') {
                const rtSort = fget('rt_sort', 'rt_movies_home', map);
                let url;
                if (rtSort === 'rt_movies_theater') url = 'https://www.rottentomatoes.com/browse/movies_in_theaters/sort:popular?minTomato=75';
                else if (rtSort === 'rt_movies_best') url = 'https://www.rottentomatoes.com/browse/movies_at_home/sort:critic_highest?minTomato=90';
                else if (rtSort === 'rt_tv_popular') url = 'https://www.rottentomatoes.com/browse/tv_series_browse/sort:popular?minTomato=75';
                else if (rtSort === 'rt_tv_new') url = 'https://www.rottentomatoes.com/browse/tv_series_browse/sort:newest?minTomato=75';
                else url = 'https://www.rottentomatoes.com/browse/movies_at_home/sort:popular?minTomato=75';
                const html = xget(url, null, { 'User-Agent': TMDB_UA });
                const $ = docLoad(html, '');
                const titles = [];
                $('[data-qa=discovery-media-list-item-title], [data-qa=list-item-title], .js-tile-link .p--small').each(function () {
                    const t = $(this).text().replace(/\s+/g, ' ').trim();
                    if (t !== '' && titles.indexOf(t) < 0) titles.push(t.replace(/\s\(\d{4}\)$/, ''));
                });
                let media = 'movie';
                if (rtSort.indexOf('tv') >= 0) media = 'tv';
                const found = [];
                let i = (page - 1) * 15;
                while (i < titles.length && found.length < 15) {
                    const r = oArr(tmdbApi(c, '/search/' + media, G('query', titles[i], 'page', '1'), 0), 'results');
                    const first = r && r.length > 0 ? r[0] : null;
                    if (first) found.push(first);
                    i++;
                }
                data = wrapResults(found, page);
            } else if (hub === 'trakt') {
                const tt = fget('traktType', 'all', map);
                const ts = fget('trakt_sort', 'trending', map);
                const arr = [];
                if (tt === 'all') {
                    traktFill(c, arr, 'movies', ts, page, 10);
                    traktFill(c, arr, 'shows', ts, page, 10);
                } else {
                    traktFill(c, arr, tt === 'movies' ? 'movies' : 'shows', ts, page, 20);
                }
                data = wrapResults(arr, page);
            } else {
                let media = fget('mediaType', fget('media', 'all', map), map);
                if (media !== 'movie' && media !== 'tv') media = 'all';
                let time = fget('time', 'day', map);
                const is = fget('imdb_sort', '', map);
                let t2 = is === 'trending_week' ? 'week' : time;
                if (is === 'trending_day') t2 = 'day';
                const isPop = is === 'popular';
                if (isPop || is === 'top_rated') {
                    if (media === 'all') {
                        data = mergeResults(
                            tmdbApi(c, '/movie/' + is, G('page', String(page)), 0),
                            tmdbApi(c, '/tv/' + is, G('page', String(page)), 0));
                    } else {
                        data = tmdbApi(c, '/' + media + '/' + is, G('page', String(page)), 0);
                    }
                } else if (is === 'china_tv') {
                    data = discoverChina(c, page, 'tv');
                } else if (is === 'china_movie') {
                    data = discoverChina(c, page, 'movie');
                } else {
                    if (t2 !== 'week') t2 = 'day';
                    data = tmdbApi(c, '/trending/' + media + '/' + t2, G('page', String(page)), 0);
                }
            }
            break;
        }
        case 'documentary': {
            if (fget('media', 'movie', map) === 'tv') {
                data = discoverTv(c, page, '99', fget('地区', '', map), map);
            } else {
                const m2 = Object.assign({}, map);
                m2['类型'] = '纪录片';
                data = discoverMovie(c, page, m2);
            }
            break;
        }
        case 'rank_list_tv': {
            const kind = fget('榜单', 'popular', map);
            if (kind === 'airing_today') data = tmdbApi(c, '/tv/airing_today', G('page', String(page)), 0);
            else if (kind === 'on_the_air') data = tmdbApi(c, '/tv/on_the_air', G('page', String(page)), 0);
            else if (kind === 'top_rated' || kind === 'tv_global_best_weekly' || kind === 'tv_chinese_best_weekly') data = tmdbApi(c, '/tv/top_rated', G('page', String(page)), 0);
            else if (kind === 'trending') data = tmdbApi(c, '/trending/tv/week', G('page', String(page)), 0);
            else data = tmdbApi(c, '/tv/popular', G('page', String(page)), 0);
            break;
        }
        case 'platform':
            data = discoverPlatform(c, page, map);
            break;
        default:
            data = tmdbApi(c, '/trending/all/day', G('page', String(page)), 0);
            break;
    }
    const list = tmdbVods(oArr(data, 'results'), handler, handler === 'calendar');
    const pc = oI(data, 'total_pages', MAXI);
    const total = oI(data, 'total_results', MAXI);
    recordMedia(list);
    return resPage(list, page, pc, 20, total);
}

function top10Fallback(c, page, map) {
    const m2 = Object.assign({}, map);
    if (fget('platform', '', m2) === '') m2['platform'] = '8';
    if (fget('media', '', m2) === '') m2['media'] = 'tv';
    if (!isTvPlatform(fget('platform', '', m2))) m2['watch_region'] = 'US';
    m2['sort'] = 'T';
    return discoverPlatform(c, page, m2);
}

// ============================ 豆瓣处理器（j） ============================

function doubanHandler(c, handler, pg, map) {
    const page = pageOf(pg);
    const start = (page - 1) * 20;
    const sortM = sortParam('T', map);
    let url;
    let listKey;
    switch (handler) {
        case 'rank_list_movie': {
            let coll = fget('榜单', 'movie_real_time_hotest', map);
            if (coll === 'now_playing') coll = 'movie_showing';
            else if (coll === 'upcoming') coll = 'movie_soon';
            else if (coll === 'top_rated') coll = 'movie_classic';
            else if (!(coll !== null && coll.startsWith('movie_'))) coll = 'movie_real_time_hotest';
            url = 'https://frodo.douban.com/api/v2/subject_collection/' + coll + '/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        }
        case 'tv_hot': {
            let coll = fget('type', 'tv_hot', map);
            if (coll === 'top_rated') coll = 'tv_global_best_weekly';
            else if (coll === 'tv_hot' || coll === 'tv_domestic' || coll === 'tv_american' || coll === 'tv_japanese' || coll === 'tv_korean') coll = coll;
            else coll = 'tv_hot';
            url = 'https://frodo.douban.com/api/v2/subject_collection/' + coll + '/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        }
        case 'anime_cn':
            url = 'https://frodo.douban.com/api/v2/tv/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortParam('R', map) + '&tags=' + enc('动画,中国大陆') + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        case 'show_hot': {
            let coll = fget('type', '', map);
            if (coll === '') coll = fget('list_type', 'hot', map) === 'top' ? 'show_global_best_weekly' : 'show_hot';
            url = 'https://frodo.douban.com/api/v2/subject_collection/' + coll + '/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        }
        case 'hot_gaia': {
            let sort = fget('sort', '', map);
            if (sort !== 'recommend' && sort !== 'time' && sort !== 'rank') {
                sort = sortParam('T', map) === 'S' ? 'rank' : (sortParam('T', map) === 'R' ? 'time' : 'recommend');
            }
            const area = fget('area', '全部', map);
            url = 'https://frodo.douban.com/api/v2/movie/hot_gaia?apikey=' + DOUBAN_KEY + '&sort=' + sort + '&area=' + enc(area) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'calendar':
            url = 'https://frodo.douban.com/api/v2/subject_collection/tv_hot/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        case 'tv': {
            const tags = tagsOf(map);
            url = 'https://frodo.douban.com/api/v2/tv/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags === '' ? '电视剧' : tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'anime': {
            const area = fget('地区', '', map);
            let tags = area === '' ? '动画' : '动画,' + area;
            const year = fget('年代', '', map);
            if (year !== '') tags = tags + ',' + year;
            url = 'https://frodo.douban.com/api/v2/tv/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'genre': {
            const src = fget('sort_by', 'all', map);
            const genre = genreEnToCn(fget('genre', '', map));
            const region0 = fget('region', '', map);
            const media = src === 'tv' ? 'tv' : 'movie';
            let region;
            if (region0 === null || region0 === undefined || region0 === '' || region0 === 'all') region = region0;
            else if (region0 === 'cn') region = '中国大陆';
            else if (region0 === 'hk') region = '香港';
            else if (region0 === 'tw') region = '台湾';
            else if (region0 === 'hktw') region = '港澳台';
            else if (region0 === 'jp') region = '日本';
            else if (region0 === 'kr') region = '韩国';
            else if (region0 === 'jpkr') region = '日韩';
            else if (region0 === 'th') region = '泰国';
            else if (region0 === 'apac') region = '亚洲';
            else if (region0 === 'us') region = '美国';
            else if (region0 === 'gb') region = '英国';
            else if (region0 === 'europe') region = '欧洲';
            else region = region0 === 'latin' ? '西语' : region0;
            let tags = joinD(genre, region);
            if (media === 'tv' && tags === '') tags = '电视剧';
            url = 'https://frodo.douban.com/api/v2/' + media + '/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'movie': {
            let tags = tagsOf(map);
            if (tags === '') {
                const src = fget('movie_source', 'general', map);
                tags = src === 'genre' ? genreEnToCn(fget('genre_sort', '', map)) : (src === 'yearly' ? fget('yearly_sort', '', map) : '');
            }
            url = 'https://frodo.douban.com/api/v2/movie/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'top10':
            url = 'https://frodo.douban.com/api/v2/subject_collection/subject_real_time_hotest/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        case 'trend': {
            const db = fget('db_sort', '', map);
            let pair = null;
            if (db === 'db_tv_cn') pair = ['国产剧', 'tv'];
            else if (db === 'db_variety') pair = ['综艺', 'tv'];
            else if (db === 'db_movie') pair = ['热门', 'movie'];
            else if (db === 'db_tv_us') pair = ['美剧', 'tv'];
            if (!pair) {
                url = 'https://frodo.douban.com/api/v2/subject_collection/subject_real_time_hotest/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
                listKey = 'subject_collection_items';
            } else {
                url = 'https://frodo.douban.com/api/v2/' + pair[1] + '/recommend?apikey=' + DOUBAN_KEY + '&sort=T&tags=' + enc(pair[0]) + '&start=' + start + '&count=20';
                listKey = 'items';
            }
            break;
        }
        case 'documentary': {
            const media = fget('media', 'movie', map) === 'tv' ? 'tv' : 'movie';
            const tags = joinD('纪录片', tagsOf(map));
            url = 'https://frodo.douban.com/api/v2/' + media + '/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        case 'rank_list_tv': {
            let coll = fget('榜单', 'tv_real_time_hotest', map);
            if (coll === 'top_rated') coll = 'tv_global_best_weekly';
            else if (coll !== null && (coll.startsWith('tv_') || coll.startsWith('show_'))) coll = coll;
            else coll = 'tv_real_time_hotest';
            url = 'https://frodo.douban.com/api/v2/subject_collection/' + coll + '/items?apikey=' + DOUBAN_KEY + '&start=' + start + '&count=20';
            listKey = 'subject_collection_items';
            break;
        }
        case 'platform': {
            const sb = fget('sort_by', '', map);
            const media = sb === 'movie' ? 'movie' : 'tv';
            let tags;
            if (sb === '' || sb === 'tv_drama') tags = '电视剧';
            else if (sb === 'tv_anime') tags = '动画';
            else if (sb === 'tv_variety') tags = '综艺';
            else tags = '';
            url = 'https://frodo.douban.com/api/v2/' + media + '/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
        default: {
            // 兜底：筛选值逗号串（去掉尾逗号）作为 tags
            let sb = '';
            for (const k of Object.keys(map)) {
                if (k !== 'sort' && String(map[k]) !== '') {
                    sb += String(map[k]) + ',';
                }
            }
            const tags = trimEnd1(sb) || '';
            url = 'https://frodo.douban.com/api/v2/movie/recommend?apikey=' + DOUBAN_KEY + '&sort=' + sortM + '&tags=' + enc(tags) + '&start=' + start + '&count=20';
            listKey = 'items';
            break;
        }
    }
    const body = xget(url, null, doubanHeaders());
    const o = JSON.parse(body);
    const list = doubanVods(oArr(o, listKey));
    const total = Math.max(oI(o, 'total', 0), list.length + start);
    const pc = Math.max(page, Math.floor((total + 19) / 20));
    recordMedia(list);
    return resPage(list, page, pc, 20, total);
}

// ============================ 协议实现 ============================

function initImpl(ext) {
    const c = cfgLoad();
    if (ext !== null && ext !== undefined && cfgTrim(ext) !== '') {
        try {
            const t = cfgTrim(ext);
            const o = t.startsWith('http') ? JSON.parse(wget(2000, t, {})) : JSON.parse(ext);
            if (oArr(o, 'classes')) {
                const isT = oS(o, 'mode', '') === 'tmdb';
                if (homeCfgValid(o, isT)) {
                    const cur = isT ? homeCfgM : homeCfgL;
                    const curExt = isT ? extTmdb : extDouban;
                    if (cur === null || curExt !== '' || JSON.stringify(cur) !== JSON.stringify(o)) {
                        if (isT) { homeCfgM = o; extTmdb = ''; }
                        else { homeCfgL = o; extDouban = ''; }
                        cfgVersion++;
                    }
                }
            } else {
                const home = oObj(o, 'home');
                const src = home || o;
                const douban = oS(src, 'douban', '');
                const tmdb = oS(src, 'tmdb', '');
                let changed = false;
                if (douban !== '' && douban !== extDouban) {
                    extDouban = douban;
                    homeCfgL = null;
                    changed = true;
                }
                if (tmdb !== '' && tmdb !== extTmdb) {
                    extTmdb = tmdb;
                    homeCfgM = null;
                    changed = true;
                }
                if (changed) cfgVersion++;
            }
        } catch (e) { }
    }
    singleton = {};
    // Java: a.l 追更提醒后台任务（RunnableC0341a case7）→ JS no-op
    return '';
}

function homeImpl(filter) {
    popHome();
    const fp = homeFingerprint();
    const ver = cfgVersion;
    const body = homeBuild();
    cachedHome = { a: body, b: fp, c: ver, d: pseudoTid, e: Date.now() - bootMonotonic };
    return body;
}

function homeVodImpl() {
    const r = popHome();
    if (r && r.d === pseudoTid && (Date.now() - bootMonotonic) - r.e < 1000 && r.c === cfgVersion && r.b === homeFingerprint()) {
        return r.a;
    }
    return homeBuild();
}

function categoryImpl(tid, pg, filter, extend) {
    popHome();
    const c = cfgLoad();
    let map = extend && typeof extend === 'object' ? extend : {};
    let handler = String(tid === undefined || tid === null ? '' : tid);
    if (handler === 'poster_setting') return catPosterSetting(pg);
    if (handler === 'poster_recommend') return catPosterRecommend(c, pg);
    if (handler !== 'poster_follow') {
        const v = homeCfg(c, cfgIsTMDB(c));
        const classes = v ? oArr(v, 'classes') : null;
        let found = null;
        if (classes) {
            for (let i = 0; i < classes.length; i++) {
                const o = classes[i];
                if (o && typeof o === 'object' && handler === oS(o, 'id', '')) {
                    found = o;
                    break;
                }
            }
        }
        if (found) {
            const defaults = oObj(found, 'defaults');
            const merged = {};
            if (defaults) {
                for (const k of Object.keys(defaults)) merged[k] = oS(defaults, k, '');
            }
            for (const k of Object.keys(map)) merged[k] = map[k];
            handler = oS(found, 'handler', handler);
            map = merged;
        }
        const animeDouban = handler === 'anime' && fget('anime_source', 'bili', map) !== 'tmdb';
        if (!animeDouban) {
            const doubanTrend = handler === 'trend' && fget('hub_source', '', map) === 'douban';
            if (!doubanTrend && cfgIsTMDB(c)) {
                try {
                    return tmdbHandler(c, handler, pg, map);
                } catch (e) {
                    const errList = tmdbErrorVods(e && e.message ? e.message : '');
                    recordMedia(errList);
                    return resPage(errList, 1, 1, 0, 1);
                }
            }
            return doubanHandler(c, handler, pg, map);
        }
        return catAnime(c, pg, map);
    }
    return catPosterFollowInner(c, posterFollowValid(c), pg, map);
}

function posterFollowValid(c) {
    const followsAll = behO2();
    const valid = [];
    const staleList = [];
    const now = Date.now();
    const today = g0(0);
    for (let i = 0; i < followsAll.length; i++) {
        const o = followsAll[i];
        if (o && typeof o === 'object' && oI(o, 'tmdbId', 0) > 0) {
            if (c.g === oS(o, 'language', '')) {
                const checkedAt = oL(o, 'checkedAt', 0);
                let needRefresh;
                if (checkedAt <= 0 || checkedAt > now || now - checkedAt >= 21600000) needRefresh = true;
                else {
                    const nad = oS(o, 'nextAirDate', '');
                    needRefresh = nad.length >= 10 && nad < today;
                }
                if (needRefresh) staleList.push(o);
            } else {
                staleList.push(o);
            }
            valid.push(o);
        }
    }
    if (staleList.length > 0 && cfgTMDBReady(c) && !followScanFlag) {
        followScanFlag = true;
        // Java: InitOrigin.execute(new RunnableC0242b(this, staleList, 9)) → 后台刷新；JS no-op。
    }
    valid.sort(cmpFollowKey);
    return valid;
}

function detailImpl(id) {
    const str = id === undefined || id === null ? '' : String(id);
    if (!str.startsWith('msearch:')) {
        if (ACTION_TABLE[str]) {
            // Java: AbstractC0302v0.g0(str, runnable) → 打开设置弹窗；JS 宿主无 UI，no-op。
        }
        return '';
    }
    const q = str.substring(8).trim();
    behX(q);
    const v = kv(str, q, ICON_BASE + 'pansou.jpg', '打开影视软件搜索');
    v.vod_content = '如果没有自动打开搜索，就复制片名到搜索入口：' + q;
    v.vod_play_from = '搜索';
    v.vod_play_url = q + '$' + str;
    recordMedia([v]);
    return detailData(v);
}

function searchImpl(key, quick, pg) {
    const c = cfgLoad();
    const page = pageOf(pg);
    if (page === 1 && c.m) {
        const cKey = behC(key);
        let dup = true;
        if (cKey === '' || cKey !== pendSearchKey || Date.now() > pendSearchAt) dup = false;
        if (dup || Date.now() > pendSearchAt) {
            pendSearchKey = '';
            pendSearchAt = 0;
        }
        if (!dup) {
            behJ(key);
            onBehaviorRecorded();
        }
    }
    return resJust([]);
}

function actionImpl(action) {
    popHome();
    if (!ACTION_TABLE[String(action)]) return '';
    // Java: InitOrigin.run(P1.c0(str)) → 设置弹窗；JS 宿主无 UI，no-op。
    return '';
}

// ============================ 导出 ============================

export default {
    init(ext) {
        return initImpl(ext === undefined ? '' : (ext || ''));
    },
    home(filter) {
        return homeImpl(filter);
    },
    homeVod() {
        return homeVodImpl();
    },
    category(tid, pg, filter, extend) {
        return categoryImpl(tid, pg, filter, extend || {});
    },
    detail(id) {
        return detailImpl(id);
    },
    search(key, quick, pg) {
        return searchImpl(key, quick, pg);
    },
    action(action) {
        return actionImpl(action);
    },
    // play / proxy：Java PianDan 未实现，按协议不导出
};

// ---- 公共静态入口（其他类引用；保留 Java public static 语义） ----
export {
    onBehaviorRecorded, addFollow, searchFollowCandidates, refreshAiNow, cancelAiUpdates,
    posterHomeIds, posterHomeMenu, posterHomeNames, posterSettingVods,
    isFollowHomeEnabled, isHomeMenuReady, setFollowHomeEnabled,
    isEnded as A, isTvPlatform as B, joinC as C, joinD as D, mergeResults as F, G,
    pageOf as I, tmdbCheck as K, tmdbErrorVods as M, schedPut as N, wrapResults as Q,
    schedAIRefresh as R, scoreText as S, msearchId as T, regionCode as X, addFilter as a,
    discoveryFingerprint as c, sourceFingerprint as d, genreToId as d0, doubanSearch as e,
    movieSort as e0, bestMatch as f, g0, schedMerge as h, arrClone as i, homeCfgValid as i0,
    fget as j0, genreEnToCn as k, k0s as k0, sortAlias as l, sortParam as m, tagsOf as n,
    enc as o, todaySummary as q, followSortKey as r, genreNames as t, doubanHeaders as u,
    homeCfg as v, wget as w, homeMenuTable as x, homeFingerprint as y, fingerprintMatch as z,
};

// 供 golden 对拍使用（不进壳协议）
export const __pianDan = {
    cfgLoad, behH, behJ, behX, tmdbApi, doubanHandler, tmdbHandler,
};
