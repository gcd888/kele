/**
 * ALLLive.js — 🌟┆星河┆共影（直播聚合，JS 版，catvod JsSpider 协议）
 *
 * 移植自：kele/src/ysc/diy/摸鱼儿/readable_sources/com/github/catvod/spider/ALLLive.java
 *（2815 行主类，$host$xxx = 真实逻辑；FishCrypto.beginHostEntry/endHostEntry 与 Init.init 丢弃）
 * + 依赖 merge 类（raw_base/sources）：
 *   p018v/b（平台表 + vod 构造 + URLEncoder）、p018v/c（房间详情 c.a / 取流 c.b）、
 *   p018v/d（状态：直播集合 d、分类缓存 k/l）、p001b/g（Result）/k（Vod）/b（class）、
 *   A/C0239a（alllive_* 存储五件套）、A/C0246c0（站点页 C0246c0.k / 分类 g / 空页 b）、
 *   A/C0261h0（搜索文件夹缓存）、S/e（关注开播状态 h/f/g）、A/X1（m 拼网关 + x 门禁）、
 *   ProxyOrigin.buildLiveCoverUrl（封面本地代理包装）。
 *
 * 网关（关键移植结论）：
 *   API base = C0299u0.x().E()。E() 为反射混淆，经 dispatchers.json 还原：
 *   = XOR 解码（C0299u0.f154short, off=1520, len=C0002.f158^532=17, key=2187）→ "http://127.0.0.1:"
 *     + this.a（public volatile int a = 5266，全源无改写点）→ "http://127.0.0.1:5266"。
 *   即星河共影的直播聚合 API（/alllive/sites、/alllive/recommend、/alllive/rooms、/alllive/detail、
 *   /alllive/all_play_urls、/alllive/categories、/alllive/search_all、/alllive/danmaku/ws）
 *   由鱼壳 App 的本地聚合服务（端口 5266）提供，非公网站点。JS 壳无该服务时，行为与 Java
 *   「本地服务未启动」完全一致：X1.x 探活失败 → 一律 null → 各分支回退空页/错误详情；
 *   storage 驱动分支（_settings/_follows 空态/_history/_categories）不受影响。
 *
 * 与 Java 的差异（逻辑 1:1，以下为 JS 壳约束下的必要映射）：
 *  - C0297t1.h/j（fish 文件存储）→ 壳 local KV（键 = 文件名，值为 JSON 字符串）；
 *  - z0()/A0() 探活（反射混淆，TTL 常量不可静态还原）→ GET {base}/alllive/sites 判 code==0，
 *    结果缓存 30s（对齐 X1.x 自定义 base 分支的同路由探活 + Result 侧 30s 节拍）；
 *  - 所有 Android UI（action 的 10 个设置弹窗、关注提醒 toast、开播提醒、B 站扫码登录、
 *    关注询问弹窗）→ 无 Activity 环境，按 Java 分支语义 return ""（协议输出等价）；
 *  - p000a.A.j().q()（B 站登录态）→ 恒 false（"未登录" 文案分支）；
 *  - S.e.g 异步开播刷新（含 2 次退避重试 + toast）→ homeVod 首次触发同步单次尽力探测；
 *  - N1.d / AbstractC0280n1.o（弹幕上下文登记，服务在线才生效的展示性副作用）→ no-op；
 *  - AbstractC0302v0 图标系列（N1.u + 文件名）→ N1.u 来自 fish 远程配置 iconBase 键
 *   （默认空串；静态字符串表证实在产配置为 https://open.wya6.com/d/down/2026/，按此固定）；
 *  - g.o 的 Integer.MAX_VALUE（limit/total 未知）→ 9999（沿用 FishCloud.js 壳约定）；
 *  - org.json → JSON.parse + 手工构造；optString(k,d) → (o[k]!==undefined? String : d)。
 *
 * 宿主依赖：req（muCore httpGet）、console、local（KV）、getProxy（可选，封面代理）。
 */

import { httpGet, bodyOf, homeData, vod, pageData, detailData, playData, javaUrlEncode, tryParse, log } from './muCore.js';

// ============================ 常量（p018v.b.a / C0299u0 / N1） ============================

/** p018v.b.a：五平台表 [site, 中文名]。 */
const PLATFORMS = [
    ['huya', '虎牙'],
    ['douyu', '斗鱼'],
    ['douyin', '抖音'],
    ['kuaishou', '快手'],
    ['bilibili', '哔哩'],
];

/** C0299u0.E()：本地聚合网关（"http://127.0.0.1:" + a=5266，反编译源无改写点）。 */
const GW_BASE = 'http://127.0.0.1:5266';

/** N1.u：图标基址（fish 远程配置 iconBase；产配置值，见文件头差异说明）。 */
const ICON_BASE = 'https://open.wya6.com/d/down/2026/';

const CAT_CACHE_TTL = 5 * 60 * 1000;   // C0246c0.g：分类缓存 300000ms
const ALIVE_TTL = 30 * 1000;           // z0/A0 探活缓存（近似，见头注释）

function icon(name) { return ICON_BASE + name; }
function iconBili() { return icon('bili.jpg'); }        // AbstractC0302v0.h
function iconSort() { return icon('sort0.jpg'); }       // AbstractC0302v0.I / H1
function iconFilter() { return icon('filter.jpg'); }    // AbstractC0302v0.S
function iconFollow() { return icon('guanzhu.jpg'); }   // AbstractC0302v0.U
function iconHome() { return icon('home0.jpg'); }       // AbstractC0302v0.c0
function iconSettings() { return icon('settings.jpg'); }// AbstractC0302v0.z1
function iconDanmu() { return icon('danmu.jpg'); }      // AbstractC0302v0.D
function iconHelp() { return icon('help.jpg'); }        // AbstractC0302v0.a0
function iconHealth() { return icon('health0.jpg'); }   // AbstractC0302v0.Z

/** AbstractC0302v0.x0：平台缺省封面。 */
function platformIcon(site) {
    if (site === 'huya') return icon('huya.jpg');
    if (site === 'douyu') return icon('douyu.jpg');
    if (site === 'douyin') return icon('douyin.jpg');
    if (site === 'kuaishou') return icon('kuaishou.jpg');
    return site === 'bilibili' ? iconBili() : iconSort();
}

function logErr(tag, e) { try { console.log('[ALLLiveStorage] ' + tag + ' error: ' + (e && e.message ? e.message : e)); } catch (e2) { } }

// ============================ 存储（C0297t1 → local KV；C0239a 全套） ============================

function kvGet(k, d) {
    try {
        const v = globalThis.local.get(k);
        return (v === undefined || v === null || v === '') ? (d || '') : v;
    } catch (e) { return d || ''; }
}
function kvSet(k, v) { try { globalThis.local.set(k, v); } catch (e) { } }

/** C0239a.j：alllive_config.json。 */
function config() { return tryParse(kvGet('alllive_config.json', '')) || {}; }
/** C0239a.f：启用平台集合（缺省全开）。 */
function enabledSites() {
    try {
        const cfg = tryParse(kvGet('alllive_config.json', ''));
        const arr = cfg && cfg.enabledSites;
        if (arr && arr.length !== undefined) {
            const set = {};
            for (let i = 0; i < arr.length; i++) set[String(arr[i] || '')] = true;
            return set;
        }
    } catch (e) { }
    const set = {};
    for (let i = 0; i < 5; i++) set[PLATFORMS[i][0]] = true;
    return set;
}
/** C0239a.g：弹幕开关（默认 true）。 */
function danmakuEnabled() {
    try { const c = config(); return c.danmaku === undefined ? true : !!c.danmaku; } catch (e) { return true; }
}
/** C0239a.k：收藏分类。 */
function favCats() { const a = tryParse(kvGet('alllive_fav_cats.json', '')); return a && a.length !== undefined ? a : []; }
/** C0239a.l：关注列表。 */
function follows() { const a = tryParse(kvGet('alllive_follows.json', '')); return a && a.length !== undefined ? a : []; }
/** C0239a.m：观看历史。 */
function historyList() { const a = tryParse(kvGet('alllive_history.json', '')); return a && a.length !== undefined ? a : []; }

/** C0239a.b：写观看历史（置顶、去重、99 条上限）。 */
function addHistory(site, roomId, userName, cover, title) {
    if (site === null || site === undefined || roomId === null || roomId === undefined) return;
    try {
        const old = historyList();
        const key = site + '_' + roomId;
        const kept = [];
        for (let i = 0; i < old.length; i++) {
            const o = old[i] || {};
            if (String(o.key || '') !== key) kept.push(o);
        }
        const item = { key: key, site: site, roomId: roomId, userName: userName || '', cover: cover || '', title: title || '', time: Date.now() };
        const next = [item];
        const n = Math.min(kept.length, 99);
        for (let i = 0; i < n; i++) next.push(kept[i]);
        kvSet('alllive_history.json', JSON.stringify(next));
    } catch (e) { logErr('addHistory', e); }
}

/** C0239a.c：标题清洗（换行/多空格折叠）。 */
function cleanWs(s) {
    const str = s === null || s === undefined ? '' : String(s);
    if (str === '') return '';
    return str.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

// ============================ 工具（p018v.b 静态方法映射） ============================

function str(s) { return (s === undefined || s === null) ? '' : String(s); }
/** optString(k,d)：JSON 值 → 字符串（undefined/null → d）。 */
function optS(o, k, d) {
    if (!o || o[k] === undefined || o[k] === null) return d === undefined ? '' : String(d);
    return String(o[k]);
}
/** optInt(k,d)。 */
function optI(o, k, d) {
    const n = o ? Number(o[k]) : NaN;
    return isNaN(n) ? (d === undefined ? 0 : d) : Math.trunc(n);
}
function optB(o, k, d) {
    if (!o || o[k] === undefined || o[k] === null) return d === undefined ? false : d;
    return !!o[k];
}

/** b.g：平台中文名（未知原样返回）。 */
function platName(site) {
    for (let i = 0; i < 5; i++) if (PLATFORMS[i][0] === site) return PLATFORMS[i][1];
    return site;
}
/** b.i：是否合法平台。 */
function isSite(site) {
    for (let i = 0; i < 5; i++) if (PLATFORMS[i][0] === site) return true;
    return false;
}
/** b.f：URLEncoder.encode(s,"UTF-8")。 */
function enc(s) {
    try { return javaUrlEncode(String(s)); } catch (e) { return String(s); }
}
/** b.h：URL 合法化（// → https:，非法 → ""）。 */
function validUrl(s) {
    let t = (s === null || s === undefined) ? '' : String(s).trim();
    if (t.indexOf('//') === 0) t = 'https:' + t;
    return /^https?:\/\//i.test(t) ? t : '';
}
/** b.k：从 live 数据取封面（cover → user_avatar）。 */
function coverOf(jo) {
    const keys = ['cover', 'user_avatar'];
    for (let i = 0; i < 2; i++) {
        const u = validUrl(optS(jo, keys[i], ''));
        if (u !== '') return u;
    }
    return '';
}

/** ProxyOrigin.buildLiveCoverUrl：封面（可经本地代理 do=alllive_cover 校验回源）。 */
function buildLiveCoverUrl(site, cover, avatar) {
    const fallback = platformIcon(site);
    if (!isSite(site)) return fallback;
    let u = validUrl(cover);
    let u2 = validUrl(avatar);
    if (u === fallback) u = '';
    if (u2 === fallback) u2 = '';
    if (u === '') { u = u2; u2 = ''; }
    if (u === '') return fallback;
    let proxyBase = '';
    try { if (typeof getProxy === 'function') proxyBase = getProxy() || ''; } catch (e) { proxyBase = ''; }
    if (proxyBase === '') return u;
    let out = proxyBase + '?do=alllive_cover&site=' + site + '&url=' + enc(u);
    if (u2 !== '' && u2 !== u) out += '&avatar=' + enc(u2);
    return out;
}

/** b.e（= C0239a.c）：标题清洗。 */
const cleanTitle = cleanWs;

/** 在线人数格式化（b.l / c.a 内联逻辑：>=10000 → %.1f万，固定一位小数）。 */
function fmtOnline(n) {
    if (n >= 10000) return (n / 10000.0).toFixed(1) + '万';
    return String(n);
}

/** g.o(1,1,size,size) 分页（size=0 → limit 未知 → 9999 壳约定）。 */
function pageSame(list) {
    return pageData(list, 1, 1, list.length > 0 ? list.length : 9999, list.length);
}

/** b.l：推荐/分类房间 → vod（含 type_name 缺省图标与 remarks 人数）。 */
function roomVod(site, jo) {
    const roomId = optS(jo, 'room_id', '');
    const title = optS(jo, 'title', '直播间');
    let pic = coverOf(jo);
    if (pic === '') pic = platformIcon(site);
    let userName = optS(jo, 'user_name', '');
    const online = optI(jo, 'online', 0);
    const id = site + '_' + roomId;
    if (userName === '') userName = title;
    const name = platName(site) + ':' + userName;
    const remarks = fmtOnline(online) + '人 · ' + cleanTitle(title);
    return vod(id, name, pic, remarks);
}

/** b.d：收藏分类 → vod（folder + type_name）。 */
function catVod(site, parentId, catId, parentName, catName) {
    let remark = (parentName === null || parentName === undefined || parentName === '') ? '分类' : parentName;
    const id = '_cat_' + site + '_' + parentId + '_' + catId;
    return vod(id, catName, platformIcon(site), remark, { vod_tag: 'folder', type_name: platName(site) });
}

/** b.b：站点分类父目录 → vod（folder + type_name）。 */
function catpVod(n, site, parentId, name) {
    const remark = n > 0 ? n + ' 个分类' : '分类';
    return vod('_catp_' + site + '_' + parentId, name, platformIcon(site), remark, { vod_tag: 'folder', type_name: platName(site) });
}

/** b.c：分类目录占位详情（action/detail 中 _catp_/_cat_ 的回落）。 */
function catPlaceholderVod(id) {
    return {
        vod_id: id,
        vod_name: '请在分类页打开',
        vod_pic: iconSort(),
        vod_remarks: '返回列表后进入该分类',
        vod_play_from: '提示',
        vod_play_url: '请在分类页打开$' + id,
    };
}

/** b.j：取流播放 id 解析（alllive|site|room|q|u 或 site|room|q|u）。 */
function parsePlayId(s) {
    if (s === null || s === undefined || String(s) === '') return null;
    const parts = String(s).split('|');
    let i = 0;
    if (parts.length === 5 && parts[0] === 'alllive') i = 1;
    else if (parts.length === 4) { /* i = 0 */ }
    if (parts[i] === undefined || parts[i] === '') return null;
    if (parts[i + 1] === undefined || parts[i + 1] === '') return null;
    if (parts[i + 2] === undefined || parts[i + 2] === '') return null;
    if (parts[i + 3] === undefined || parts[i + 3] === '') return null;
    const q = parseInt(parts[i + 2], 10);
    const u = parseInt(parts[i + 3], 10);
    if (!isNaN(q) && !isNaN(u) && q >= 0 && u >= 0) return [parts[i], parts[i + 1], parts[i + 2], parts[i + 3]];
    return null;
}

// ============================ API 客户端（X1.m / X1.x + C0299u0.z0 门禁） ============================

const alive = { v: null, t: 0 };   // z0 缓存：null=未探测

/** {base}/alllive/sites 探活（对齐 X1.x 自定义 base 分支；结果缓存 ALIVE_TTL）。 */
function apiAlive() {
    const now = Date.now();
    if (alive.v !== null && now - alive.t < ALIVE_TTL) return alive.v;
    let body = '';
    try { body = bodyOf(httpGet(GW_BASE + '/alllive/sites', {})); } catch (e) { body = ''; }
    const jo = body ? tryParse(body) : null;
    alive.v = !!(jo && optI(jo, 'code', -1) === 0);
    alive.t = now;
    return alive.v;
}

/** X1.x(X1.m(path))：门禁 + GET + code==0 校验；失败返回 null。 */
function apiGet(path) {
    if (!apiAlive()) return null;
    let body = '';
    try { body = bodyOf(httpGet(GW_BASE + '/alllive' + path, {})); } catch (e) { body = ''; }
    if (body === null || body === undefined || body === '') {
        alive.v = false;   // X1.x：空响应 → 标记服务失活（J0）
        return null;
    }
    const jo = tryParse(body);
    if (jo === null) return null;
    if (optI(jo, 'code', -1) !== 0) return null;
    return jo;
}

// ============================ 开播状态（S.e.h(false) + p018v.d.d） ============================

const liveState = {
    d: {},        // p018v.d.d：直播中 roomKey 集合
    e: false,     // p018v.d.e：已完成一次成功加载
    started: false, // S.e.b：homeVod 触发标记（JS 同步单次）
};

/**
 * S.e.h(z)：逐个关注房间探 /alllive/detail → { 直播集合更新, roomKey→data 映射 }。
 * 全部成功（或 z=false）才更新 liveState.d；有失败且 z=true → 返回 null。
 */
function followStates(z) {
    const map = {};
    try {
        const list = follows();
        if (list.length === 0) {
            liveState.d = {};
            return map;
        }
        const set = {};
        let allOk = true;
        for (let i = 0; i < list.length; i++) {
            try {
                const jo = list[i] || {};
                const site = optS(jo, 'site', '');
                const roomId = optS(jo, 'roomId', '');
                if (site !== '' && roomId !== '') {
                    const res = apiGet('/detail?site=' + site + '&room_id=' + enc(roomId));
                    const data = res ? res.data : null;
                    if (!data || typeof data !== 'object') {
                        allOk = false;
                    } else {
                        const key = site + '_' + roomId;
                        if (optB(data, 'status', false)) set[key] = true;
                        map[key] = data;
                    }
                }
            } catch (e) { /* 单条失败跳过 */ }
        }
        if (allOk || !z) liveState.d = set;
        if (allOk || !z) return map;
        return null;
    } catch (e) {
        return null;
    }
}

/** S.e.g（homeVod 触发）的 JS 等价：同步单次尽力探测（无重试/无 toast）。 */
function tryRefreshLiveStates() {
    if (liveState.e || liveState.started) return;
    liveState.started = true;
    try { followStates(true); } catch (e) { /* 忽略 */ }
}

// ============================ 分类/推荐（C0246c0.b / g / k） ============================

const catCache = { k: {}, l: {} };   // p018v.d.k / l：site → categories / 时间戳

/** C0246c0.b(i)：空页（limit/total 未知 → 9999 约定）。 */
function emptyPageAt(i) {
    return pageData([], i, i, 9999, 0);
}

/** C0246c0.g(site)：平台分类树（300s 缓存）。 */
function siteCategories(site) {
    const now = Date.now();
    let cached = catCache.k[site];
    const ts = catCache.l[site];
    if (cached === undefined || ts === undefined || now - ts >= CAT_CACHE_TTL) cached = null;
    if (cached !== null && cached !== undefined) return cached;
    try {
        const res = apiGet('/categories?site=' + site);
        const arr = res ? res.data : null;
        if (arr && arr.length !== undefined) {
            catCache.k[site] = arr;
            catCache.l[site] = now;
        }
        return arr === undefined ? null : arr;
    } catch (e) {
        return null;
    }
}

/** C0246c0.k(i, site)：站点推荐页（page 1 前置分类目录，上限 24；房间上限 page1 时 18）。 */
function sitePage(i, site) {
    if (!isSite(site)) return emptyPageAt(i);
    let data = null;
    try {
        const res = apiGet('/recommend?site=' + site + '&page=' + i);
        data = res ? res.data : null;
    } catch (e) { data = null; }
    const hasMore = !!(data && optB(data, 'has_more', false));
    const items = data && data.items && data.items.length !== undefined ? data.items : null;
    const list = [];
    if (i <= 1) {
        try {
            const cats = siteCategories(site);
            if (cats !== null && cats !== undefined && cats.length !== 0) {
                let n = 0;
                for (let i3 = 0; i3 < cats.length && n < 24; i3++) {
                    const jo = cats[i3] || {};
                    const name = optS(jo, 'name', '');
                    const id = optS(jo, 'id', '');
                    const children = jo.children;
                    if (id !== '' && name !== '' && children && children.length !== undefined && children.length !== 0) {
                        list.push(catpVod(children.length, site, id, name));
                        n++;
                    }
                }
            }
        } catch (e) { /* 分类目录失败不影响房间 */ }
    }
    if (items !== null) {
        const n = i <= 1 ? Math.min(items.length, 18) : items.length;
        for (let i4 = 0; i4 < n; i4++) list.push(roomVod(site, items[i4] || {}));
    }
    const pc = hasMore ? i + 1 : i;
    return pageData(list, i, pc, list.length > 0 ? list.length : 9999, list.length);
}

// ============================ 房间详情 / 取流（p018v.c.a / c.b） ============================

const roomState = { f: null, g: null, h: null, i: null, j: null };   // p018v.d.f/g/h/i/j：最近详情上下文

/**
 * p018v.c.a(site, roomId, id, z)：房间详情（含播放线路）。
 * z=true 时播放 id 带 "alllive|" 前缀（本 spider 全部以 z=false 调用）。
 */
function roomDetail(siteRaw, roomIdRaw, idRaw, z) {
    const site = siteRaw === null || siteRaw === undefined ? '' : String(siteRaw).trim();
    const roomId = roomIdRaw === null || roomIdRaw === undefined ? '' : String(roomIdRaw).trim();
    if (site === '' || roomId === '') return JSON.stringify({ list: [], msg: '房间标识不完整' });
    const strC = (idRaw === null || idRaw === undefined || idRaw === '') ? site + '_' + roomId : idRaw;
    const res = apiGet('/detail?site=' + enc(site) + '&room_id=' + enc(roomId));
    if (res === null) return JSON.stringify({ list: [], msg: '获取房间详情失败' });
    const data = res.data;
    if (!data || typeof data !== 'object') return JSON.stringify({ list: [], msg: '房间数据为空' });
    const status = optB(data, 'status', false);
    const title = optS(data, 'title', '直播间');
    const cover = coverOf(data);
    const userName = optS(data, 'user_name', '');
    const online = optI(data, 'online', 0);
    const introduction = optS(data, 'introduction', '');
    const notice = optS(data, 'notice', '');
    const v = { vod_id: strC };
    v.vod_name = platName(site) + ':' + (userName === '' ? title : userName);
    v.vod_pic = cover;
    v.vod_remarks = status ? '直播中 · ' + fmtOnline(online) + '人' : '未开播';
    const cts = [cleanTitle(title)];
    if (introduction !== '' && introduction !== title) cts.push(introduction);
    if (notice !== '' && notice !== title && notice !== introduction) cts.push(notice);
    let content = '';
    for (let i = 0; i < cts.length; i++) { if (i > 0) content += ' · '; content += cts[i]; }
    v.vod_content = content;
    roomState.f = site; roomState.g = roomId; roomState.h = title; roomState.i = userName; roomState.j = cover;
    if (!status) {
        v.vod_play_from = '提示';
        v.vod_play_url = '当前未开播$' + strC;
        return detailData(v);
    }
    const res2 = apiGet('/all_play_urls?site=' + enc(site) + '&room_id=' + enc(roomId));
    if (res2 === null || !res2.data || res2.data.length === undefined) {
        v.vod_play_from = '提示';
        v.vod_play_url = '获取播放地址失败$' + strC;
        return detailData(v);
    }
    const quals = res2.data;
    const flags = [];
    const urls = [];
    for (let i2 = 0; i2 < quals.length; i2++) {
        const q = quals[i2] || {};
        const quality = optS(q, 'quality', '默认');
        const qUrls = q.urls;
        if (!qUrls || qUrls.length === undefined || qUrls.length === 0) continue;
        flags.push(quality);
        const parts = [];
        for (let i3 = 0; i3 < qUrls.length; i3++) {
            const label = qUrls.length > 1 ? '线路' + (i3 + 1) : '播放';
            const pid = z ? 'alllive|' + site + '|' + roomId + '|' + i2 + '|' + i3 : site + '|' + roomId + '|' + i2 + '|' + i3;
            parts.push(label + '$' + pid);
        }
        urls.push(parts.join('#'));
    }
    if (flags.length === 0) {
        v.vod_play_from = '提示';
        v.vod_play_url = '暂无可用线路$' + strC;
    } else {
        v.vod_play_from = flags.join('$$$');
        v.vod_play_url = urls.join('$$$');
    }
    return detailData(v);
}

/** p018v.c.b(id)：取流（flag/id 来自 detail 的 site|roomId|qIdx|uIdx）。 */
function resolvePlay(id) {
    const ids = parsePlayId(id);
    if (ids === null) return playData('', '', {}, {});
    const site = ids[0];
    const roomId = ids[1];
    let q = 0, u = 0;
    try { q = parseInt(ids[2], 10); u = parseInt(ids[3], 10); if (isNaN(q) || isNaN(u)) return playData('', '', {}, {}); } catch (e) { return playData('', '', {}, {}); }
    let url = '';
    const res = apiGet('/all_play_urls?site=' + site + '&room_id=' + enc(roomId));
    if (res === null) return playData('', '', {}, {});
    const data = res.data;
    if (!data || data.length === undefined || q < 0 || q >= data.length) return playData('', '', {}, {});
    const qObj = data[q] || {};
    const qUrls = qObj.urls;
    if (!qUrls || qUrls.length === undefined || u < 0 || u >= qUrls.length) return playData('', '', {}, {});
    url = String(qUrls[u] === undefined || qUrls[u] === null ? '' : qUrls[u]);
    let danmaku = '';
    if (danmakuEnabled() && site !== 'kuaishou') {
        danmaku = GW_BASE.replace('http://', 'ws://').replace('https://', 'wss://') + '/alllive/danmaku/ws?site=' + enc(site) + '&room_id=' + enc(roomId);
    }
    const headers = {};
    const h = qObj.headers;
    if (h && typeof h === 'object') {
        const ks = Object.keys(h);
        for (let i = 0; i < ks.length; i++) headers[ks[i]] = optS(h, ks[i], '');
    }
    if (roomState.f === site && roomState.g === roomId) {
        addHistory(site, roomId, roomState.i === null ? '' : roomState.i, roomState.j === null ? '' : roomState.j, roomState.h === null ? '' : roomState.h);
    } else {
        addHistory(site, roomId, '', '', '');
    }
    return playData('', url, headers, { danmaku: danmaku });
}

// ============================ Spider 协议实现 ============================

let initExt = '';

/** homeContent → $host$1b26b551389a5dab。 */
function homeContent(filter) {
    const classes = [];
    classes.push({ type_id: '_follows', type_name: '我的关注' });
    classes.push({ type_id: '_categories', type_name: '我的分类' });
    classes.push({ type_id: '_history', type_name: '观看历史' });
    classes.push({ type_id: '_settings', type_name: '站点设置' });
    const enabled = enabledSites();
    for (let i = 0; i < 5; i++) {
        const p = PLATFORMS[i];
        if (enabled[p[0]]) classes.push({ type_id: p[0], type_name: p[1] });
    }
    return homeData(classes, []);
}

/** homeVideoContent → $host$4a0a5542814a3609（触发开播状态刷新，返回空列表）。 */
function homeVideoContent() {
    try {
        if (!liveState.e && !liveState.started) {
            liveState.started = true;
            try { followStates(true); } catch (e) { /* 尽力而为 */ }
        }
    } catch (e) { }
    return JSON.stringify({ list: [] });
}

/** _settings 分支（$host$f9d7235748f992e0 首段）：设置条目列表。 */
function settingsPage() {
    try {
        const arr = [];
        const biliLoggedIn = false;   // p000a.A.j().q()：JS 壳无 B 站登录态
        const cfg = config();
        const searchFolderMode = cfg.searchFolderMode === undefined ? true : !!cfg.searchFolderMode;
        arr.push({ vod_id: 'bili_login', vod_name: biliLoggedIn ? 'B站状态' : 'B站登录', vod_pic: iconBili(), vod_remarks: biliLoggedIn ? '已登录 · 点击查看当前状态' : '未登录 · 登录后可看高画质', action: 'bili_login' });
        arr.push({ vod_id: 'settings', vod_name: '平台管理', vod_pic: iconFilter(), vod_remarks: '开关各直播平台', action: 'settings' });
        arr.push({ vod_id: 'search_display', vod_name: '搜索展示', vod_pic: iconSort(), vod_remarks: searchFolderMode ? '按平台文件夹' : '直接列表', action: 'search_display' });
        arr.push({ vod_id: 'manage_categories', vod_name: '分类管理', vod_pic: iconSort(), vod_remarks: '已收藏 ' + favCats().length + ' 个分类', action: 'manage_categories' });
        arr.push({ vod_id: 'manage_follows', vod_name: '管理关注', vod_pic: iconFollow(), vod_remarks: '已关注 ' + follows().length + ' 位主播', action: 'manage_follows' });
        arr.push({ vod_id: 'manage_history', vod_name: '观看历史', vod_pic: iconHome(), vod_remarks: '共 ' + historyList().length + ' 条记录', action: 'manage_history' });
        arr.push({ vod_id: 'play_settings', vod_name: '关注设置', vod_pic: iconSettings(), vod_remarks: '关注提醒 · 开播提醒', action: 'play_settings' });
        arr.push({ vod_id: 'danmaku_settings', vod_name: '弹幕配置', vod_pic: iconDanmu(), vod_remarks: danmakuEnabled() ? '已开启' : '已关闭', action: 'danmaku_settings' });
        arr.push({ vod_id: 'danmaku_docs', vod_name: '弹幕对接说明', vod_pic: iconHelp(), vod_remarks: 'WebSocket 接口文档', action: 'danmaku_docs' });
        arr.push({ vod_id: 'alllive_help', vod_name: '查看帮助', vod_pic: iconHelp(), vod_remarks: '功能说明与使用指南', action: 'alllive_help' });
        return JSON.stringify({ list: arr, page: 1, pagecount: 1, limit: 20, total: arr.length });
    } catch (e) {
        logErr('settingsPage', e);
        return pageData([], 1, 1, 9999, 1);
    }
}

/** _follows / _follows_live 分支：关注列表（倒序 + 前置管理入口；仅 live 态过滤）。 */
function followsPage(tid) {
    const liveOnly = '_follows_live' === tid;
    const list = [];
    try {
        const stateMap = followStates(false);   // 可为 null（服务不可用且全失败）
        const liveSet = liveState.d;
        const fl = follows();
        for (let i = fl.length - 1; i >= 0; i--) {
            const jo = fl[i] || {};
            const site = optS(jo, 'site', '');
            const roomId = optS(jo, 'roomId', '');
            const key = site + '_' + roomId;
            const isLive = liveSet[key] === true;
            if (liveOnly && !isLive) continue;
            const userName = optS(jo, 'userName', '');
            const stateData = stateMap ? stateMap[key] : undefined;
            let pic = stateData ? coverOf(stateData) : '';
            if (pic === '') pic = optS(jo, 'cover', '');
            const coverUrl = buildLiveCoverUrl(site, pic, stateData ? optS(stateData, 'user_avatar', '') : '');
            const title = optS(jo, 'title', '直播间');
            let siteName = site;
            for (let i2 = 0; i2 < 5; i2++) {
                if (PLATFORMS[i2][0] === site) { siteName = PLATFORMS[i2][1]; break; }
            }
            const name = siteName + ':' + (userName === '' ? title : userName);
            list.push(vod(key, name, coverUrl, isLive ? '直播中 · ' + cleanWs(title) : cleanWs(title)));
        }
        if (!liveOnly) {
            list.unshift(vod('_follows_live', '直播中', iconHealth(), Object.keys(liveSet).length + ' 位主播正在直播', { vod_tag: 'folder' }));
            list.unshift(vod('manage_follows', '解析/管理关注', iconFollow(), '解析分享链接 · 已关注 ' + fl.length + ' 位主播', { action: 'manage_follows' }));
        }
    } catch (e) {
        logErr('loadFollowsAsVod', e);
    }
    return pageSame(list);
}

/** _categories 分支：收藏分类。 */
function categoriesPage() {
    try {
        const enabled = enabledSites();
        const cats = favCats();
        const list = [];
        for (let i = 0; i < cats.length; i++) {
            const jo = cats[i] || {};
            const site = optS(jo, 'site', '');
            if (enabled[site] !== true) continue;
            const parentId = optS(jo, 'parentId', '');
            const catId = optS(jo, 'catId', '');
            const catName = optS(jo, 'catName', '');
            let parentName = optS(jo, 'parentName', '');
            if (parentName === '') parentName = optS(jo, 'siteName', '');
            if (site !== '' && parentId !== '' && catId !== '' && catName !== '') {
                list.push(catVod(site, parentId, catId, parentName, catName));
            }
        }
        return pageSame(list);
    } catch (e) {
        return pageData([], 1, 1, 9999, 1);
    }
}

/** _history 分支：观看历史。 */
function historyPage() {
    const list = [];
    try {
        const hs = historyList();
        for (let i = 0; i < hs.length; i++) {
            const jo = hs[i] || {};
            const site = optS(jo, 'site', '');
            const roomId = optS(jo, 'roomId', '');
            const userName = optS(jo, 'userName', '');
            let pic = optS(jo, 'cover', '');
            if (pic === '') pic = platformIcon(site);
            const title = optS(jo, 'title', '直播间');
            const id = site + '_' + roomId;
            let siteName = site;
            for (let i2 = 0; i2 < 5; i2++) {
                if (PLATFORMS[i2][0] === site) { siteName = PLATFORMS[i2][1]; break; }
            }
            list.push(vod(id, siteName + ':' + (userName === '' ? title : userName), pic, cleanWs(title)));
        }
    } catch (e) {
        logErr('loadHistoryAsVod', e);
    }
    return pageSame(list);
}

/** _fav_<site>_<catId>_<parentId> 分支：收藏分类房间列表。 */
function favRoomPage(tid, page) {
    try {
        const rest = tid.substring(5);
        const i1 = rest.indexOf('_');
        if (i1 < 0) return emptyPageAt(page);
        const site = rest.substring(0, i1);
        const cats = rest.substring(i1 + 1);
        const i2 = cats.lastIndexOf('_');
        if (i2 < 0) return emptyPageAt(page);
        const catId = cats.substring(i2 + 1);
        const parentId = cats.substring(0, i2);
        const res = apiGet('/rooms?site=' + site + '&category_id=' + enc(catId) + '&parent_id=' + enc(parentId) + '&page=' + page);
        const data = res ? res.data : null;
        if (data && typeof data === 'object') {
            const hasMore = optB(data, 'has_more', false);
            const items = data.items;
            const list = [];
            if (items && items.length !== undefined) {
                for (let i = 0; i < items.length; i++) list.push(roomVod(site, items[i] || {}));
            }
            const pc = hasMore ? page + 1 : page;
            return pageData(list, page, pc, list.length > 0 ? list.length : 9999, list.length);
        }
        return emptyPageAt(page);
    } catch (e) {
        return emptyPageAt(page);
    }
}

/** _catp_<site>_<parentId> 分支：父分类下的子分类列表。 */
function catParentPage(tid) {
    try {
        const rest = tid.substring(6);
        const idx = rest.indexOf('_');
        if (idx <= 0) return emptyPageAt(1);
        const site = rest.substring(0, idx);
        const parentId = rest.substring(idx + 1);
        if (!isSite(site) || parentId === '') return emptyPageAt(1);
        const cats = siteCategories(site);
        if (cats === null || cats === undefined) return emptyPageAt(1);
        const list = [];
        for (let i = 0; i < cats.length; i++) {
            const jo = cats[i] || {};
            if (parentId === optS(jo, 'id', '')) {
                const parentName = optS(jo, 'name', '');
                const children = jo.children;
                if (children && children.length !== undefined) {
                    for (let i2 = 0; i2 < children.length; i2++) {
                        const c = children[i2] || {};
                        const cName = optS(c, 'name', '');
                        const cParent = optS(c, 'parent_id', parentName);
                        const cId = optS(c, 'id', '');
                        if (cParent !== '' && cId !== '' && cName !== '') {
                            list.push(catVod(site, cParent, cId, parentName, cName));
                        }
                    }
                }
                break;
            }
        }
        return pageSame(list);
    } catch (e) {
        return emptyPageAt(1);
    }
}

/** _cat_<site>_<parentId>_<catId> 分支：分类房间列表。 */
function catRoomPage(tid, page) {
    try {
        const rest = tid.substring(5);
        const i1 = rest.indexOf('_');
        const i2 = rest.lastIndexOf('_');
        let site = '', parentId = '', catId = '';
        if (i1 <= 0 || i2 <= i1) {
            return emptyPageAt(page);
        }
        site = rest.substring(0, i1);
        parentId = rest.substring(i1 + 1, i2);
        catId = rest.substring(i2 + 1);
        if (!isSite(site) || parentId === '' || catId === '') return emptyPageAt(page);
        const res = apiGet('/rooms?site=' + site + '&category_id=' + enc(catId) + '&parent_id=' + enc(parentId) + '&page=' + page);
        const data = res ? res.data : null;
        if (data && typeof data === 'object') {
            const hasMore = optB(data, 'has_more', false);
            const items = data.items;
            const list = [];
            if (items && items.length !== undefined) {
                for (let i = 0; i < items.length; i++) list.push(roomVod(site, items[i] || {}));
            }
            const pc = hasMore ? page + 1 : page;
            return pageData(list, page, pc, list.length > 0 ? list.length : 9999, list.length);
        }
        return emptyPageAt(page);
    } catch (e) {
        return emptyPageAt(page);
    }
}

/** categoryContent → $host$f9d7235748f992e0。 */
function categoryContent(tid, pg, filter, extend) {
    const t = str(tid);
    if (t.indexOf('_search_folder@@') === 0) {
        // 搜索文件夹：仅 page=1 从缓存展开（C0261h0.c）
        const cached = (pg === '1') ? searchFolderCache[t] : null;
        const list = cached && cached.length !== undefined ? cached : [];
        return JSON.stringify({ list: list });
    }
    let page;
    try {
        page = parseInt(pg, 10);
        if (isNaN(page)) throw new Error('NumberFormatException: ' + pg);
    } catch (e) {
        throw e;   // Java：parseInt 异常向上抛
    }
    if ('_settings' === t) return settingsPage();
    if ('_follows' === t || '_follows_live' === t) return followsPage(t);
    if ('_categories' === t) return categoriesPage();
    if ('_history' === t) return historyPage();
    if (t.indexOf('_fav_') === 0) return favRoomPage(t, page);
    if (t.indexOf('_catp_') === 0) return catParentPage(t);
    if (t.indexOf('_cat_') === 0) return catRoomPage(t, page);
    try {
        return sitePage(page, t);
    } catch (e) {
        return emptyPageAt(page);
    }
}

/** searchContent(str, z, pg) → $host$5abcbf7c29fbb7fe（C0261h0）。 */
const searchFolderCache = {};   // C0261h0.c：_search_folder@@… → vod 列表

function searchContent(key, quick, pg) {
    let page;
    try { page = parseInt(pg, 10); } catch (e) { page = 1; }
    if (isNaN(page)) page = 1;
    if (page <= 1) {
        const ks = Object.keys(searchFolderCache);
        for (let i = 0; i < ks.length; i++) delete searchFolderCache[ks[i]];
    }
    const folderMode = config().searchFolderMode === undefined ? true : !!config().searchFolderMode;
    const now = Date.now();
    const list = [];
    const enabled = enabledSites();
    const res = apiGet('/search_all?keyword=' + enc(key) + '&page=' + page);
    const data = res ? res.data : null;
    if (data && typeof data === 'object') {
        for (let i2 = 0; i2 < 5; i2++) {
            const p = PLATFORMS[i2];
            if (enabled[p[0]] !== true) continue;
            const arr = data[p[0]];
            if (!arr || arr.length === undefined) continue;
            const items = [];
            for (let i3 = 0; i3 < arr.length; i3++) {
                try { items.push(roomVod(p[0], arr[i3] || {})); } catch (e) { /* 单条解析失败跳过 */ }
            }
            if (!folderMode) {
                for (let i4 = 0; i4 < items.length; i4++) list.push(items[i4]);
            } else if (items.length > 0) {
                const fid = '_search_folder@@' + p[0] + '_' + now;
                list.push(vod(fid, p[1] + ' (' + items.length + '个)', platformIcon(p[0]), '', { vod_tag: 'folder' }));
                searchFolderCache[fid] = items;
            }
        }
    }
    return JSON.stringify({ list: list });
}

/** detailContent → $host$6c1ebb3cb60973b4。 */
function detailContent(idList) {
    const id = (idList && idList.length) ? String(idList[0]) : '';
    if ('_follows_live' === id) return detailData(catPlaceholderVod(id));
    if (id.indexOf('_catp_') === 0) return detailData(catPlaceholderVod(id));
    if (id.indexOf('_cat_') === 0) return detailData(catPlaceholderVod(id));
    if ('bili_login' === id || 'settings' === id || 'search_display' === id || 'manage_follows' === id ||
        'manage_history' === id || 'manage_categories' === id || 'play_settings' === id ||
        'danmaku_settings' === id || 'danmaku_docs' === id || 'alllive_help' === id) {
        // Java：弹 Android 设置弹窗后返回 ""（JS 无 Activity，等价空返回）
        return '';
    }
    let site = 'bilibili';
    let roomId = id;
    if (id !== null && id !== undefined) {
        const idx = id.indexOf('_');
        if (idx > 0) {
            site = id.substring(0, idx);
            roomId = id.substring(idx + 1);
        } else {
            site = 'bilibili';
            roomId = id;
        }
    } else {
        site = 'bilibili';
        roomId = '';
    }
    return roomDetail(site, roomId, id, false);
}

/** action → $host$b5d914d976e0069f。 */
function actionContent(action) {
    const a = action === null || action === undefined ? null : action;
    if ('_follows_live' === a) return detailData(catPlaceholderVod(a));
    if (a !== null && a !== undefined && a.indexOf('_catp_') === 0) return detailData(catPlaceholderVod(a));
    if (a !== null && a !== undefined && a.indexOf('_cat_') === 0) return detailData(catPlaceholderVod(a));
    if ('bili_login' === a || 'settings' === a || 'search_display' === a || 'manage_follows' === a ||
        'manage_history' === a || 'manage_categories' === a || 'play_settings' === a ||
        'danmaku_settings' === a || 'danmaku_docs' === a || 'alllive_help' === a) {
        // Android 设置/管理弹窗（bili_login 扫码、平台开关、关注/历史/分类管理、
        // 播放提醒、弹幕配置与文档、帮助页）——JS 无 Activity，分支语义为返回 ""
        return '';
    }
    let site = 'bilibili';
    let roomId = a;
    if (a === null || a === undefined) {
        site = 'bilibili';
        roomId = '';
    } else {
        const idx = a.indexOf('_');
        if (idx > 0) {
            site = a.substring(0, idx);
            roomId = a.substring(idx + 1);
        } else {
            site = 'bilibili';
            roomId = a;
        }
    }
    return roomDetail(site, roomId, a, false);
}

// ============================ 导出（按 Java 实际实现的方法） ============================

export default {
    init(ext) {
        initExt = ext || '';   // Java：Init.init(context)（壳级初始化，丢弃）
        log('ALLLive init ext=' + initExt);
        return '';
    },

    home(filter) {
        return homeContent(filter);
    },

    homeVod() {
        return homeVideoContent();
    },

    category(tid, pg, filter, extend) {
        return categoryContent(tid, pg, filter, extend || {});
    },

    detail(id) {
        return detailContent([String(id)]);
    },

    search(key, quick, pg) {
        return searchContent(key, quick, pg);
    },

    play(flag, id, vipFlags) {
        return resolvePlay(id);
    },

    action(action) {
        return actionContent(action);
    },
};
