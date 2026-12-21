/**
 * smoke.mjs — 西红柿短剧 QuickJS 全链路实测（Node mock 宿主）
 *
 * 用法：node test/smoke.mjs
 * mock 宿主：req(fetch 实现：method/headers/bodyB64/buffer:2)/local(Map)/getProxy/console；
 * 不注入 _cencDecrypt → 强制纯 JS 解密路径（CENC 窗口真解密验证）。
 *
 * 链路：init → home → homeVod → category(热播) → search(战神) → detail(sid)
 *   → play(vid)（取流+prepare 预热）→ proxy 首窗（206 + 解密 head4=ftyp）→ 弹幕单窗 XML。
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------- mock 宿主 ----------

const localStore = new Map();
globalThis.local = {
    get(key, sub) { return localStore.get(key + '|' + (sub || '')) || ''; },
    set(key, sub, value) { localStore.set(key + '|' + (sub || ''), String(value)); },
    delete(key, sub) { localStore.delete(key + '|' + (sub || '')); },
};
globalThis.getProxy = (ignore) => 'http://127.0.0.1:9978/proxy?do=js';

let reqLog = [];
globalThis.req = async (url, opts = {}) => {
    const method = String(opts.method || 'get').toLowerCase();
    const headers = {};
    for (const k in (opts.headers || {})) headers[k] = opts.headers[k];
    const init = { method: method.toUpperCase(), headers };
    if (opts.bodyB64) init.body = Buffer.from(opts.bodyB64, 'base64');
    const t0 = Date.now();
    try {
        const res = await fetch(url, init);
        const buf = Buffer.from(await res.arrayBuffer());
        const cost = Date.now() - t0;
        reqLog.push(`${method.toUpperCase()} ${res.status} ${url.substring(0, 96)} len=${buf.length} ${cost}ms`);
        const out = { status: res.status, headers: {}, content: '' };
        for (const [k, v] of res.headers) out.headers[k] = v;
        if (Number(opts.buffer) === 2) out.content = buf.toString('base64');
        else out.content = buf.toString('utf8');
        return out;
    } catch (e) {
        reqLog.push(`${method.toUpperCase()} ERR ${url.substring(0, 96)} ${e.message}`);
        return { status: 0, headers: {}, content: '' };
    }
};

const origLog = console.log;
console.log = (...a) => origLog('  ', ...a);

// ---------- 加载 Spider（可传产物目录做二次 live 验证：node test/smoke.mjs <distDir>） ----------

const distDir = process.argv[2] || '';
const mainPath = distDir
    ? join(distDir, 'xihongshiduanju.js')
    : join(HERE, '..', 'xihongshiduanju.js');
const spider = (await import(pathToFileURL(mainPath).href)).default;

let failed = 0;
function check(name, cond, extra) {
    if (cond) origLog(`PASS ${name}${extra ? '  ' + extra : ''}`);
    else { failed++; origLog(`FAIL ${name}${extra ? '  ' + extra : ''}`); }
}

// ---------- 1. init / home ----------

spider.init({});
const home = spider.home();
const homeJ = JSON.parse(home || '{}');
check('home 伪分类', (homeJ.class || []).length >= 10, `cats=${(homeJ.class || []).length}`);

// ---------- 2. homeVod ----------

const homeVod = JSON.parse((await spider.homeVod()) || '{}');
check('homeVod 短剧首页', (homeVod.list || []).length > 0, `items=${(homeVod.list || []).length}`);
origLog('req 统计:', reqLog.length, '条');

// ---------- 3. category ----------

const cat = JSON.parse((await spider.category('战神', '1')) || '{}');
check('category 战神', (cat.list || []).length > 0, `items=${(cat.list || []).length}`);

// ---------- 4. search ----------

const search = JSON.parse((await spider.search('重生', '1', '1')) || '{}');
check('search 重生', (search.list || []).length > 0, `items=${(search.list || []).length}`);
const first = (search.list || [])[0] || {};
origLog('search 首条:', first.vod_name, first.vod_id, first.vod_remarks || '');

// ---------- 5. detail ----------

const sid = first.vod_id || (homeVod.list || [])[0]?.vod_id;
check('取到 series_id', /^\d+$/.test(String(sid || '')), `sid=${sid}`);
const detail = JSON.parse((await spider.detail(sid)) || '{}');
const dv = (detail.list || [])[0] || {};
const eps = String(dv.vod_play_url || '').split('#').filter(Boolean);
check('detail 分集', eps.length > 0, `eps=${eps.length} name=${dv.vod_name}`);
const firstVid = eps.length ? eps[0].split('$')[1] : '';
check('分集 vid 纯数字', /^\d+$/.test(String(firstVid || '')), `vid=${firstVid}`);

// ---------- 6. play ----------

const play = JSON.parse((await spider.play('西红短剧', firstVid)) || '{}');
check('play url 代理', String(play.url || '').includes('proxy://do=play'), `url=${String(play.url).substring(0, 72)}`);
check('play 弹幕地址', String(play.danmaku || '').includes('do=danmu'), 'danmaku ok');

// ---------- 7. proxy 首窗（206 + 解密验证） ----------

const win = await spider.proxy({ do: 'play', vid: firstVid, __range: 'bytes=0-' });
if (Array.isArray(win)) {
    const [status, ctype, b64, hdrs] = win;
    const body = Buffer.from(b64, 'base64');
    check('proxy 206', status === 206, `status=${status} len=${body.length} type=${ctype}`);
    check('proxy Content-Range', !!(hdrs && hdrs['Content-Range']), String(hdrs && hdrs['Content-Range']));
    const head4 = body.subarray(4, 8).toString('latin1');
    check('解密/明文头 ftyp', head4 === 'ftyp', `head8=${body.subarray(0, 8).toString('latin1').replace(/[^\x20-\x7e]/g, '?')}`);
    check('窗大小 1MB', body.length === 1048576, `len=${body.length}`);
    // 第二窗（预取缓存命中路径）
    const t1 = Date.now();
    const win2 = await spider.proxy({ do: 'play', vid: firstVid, __range: 'bytes=1048576-' });
    check('proxy 第二窗', Array.isArray(win2) && win2[0] === 206, `cost=${Date.now() - t1}ms`);
} else {
    check('proxy 返回窗口', false, String(win).substring(0, 120));
}

// ---------- 8. 弹幕单窗 XML ----------

const dm = await spider.proxy({ do: 'danmu', vid: firstVid });
const dmText = Buffer.from(dm[2], 'base64').toString('utf8');
check('弹幕 XML 头', dmText.startsWith('<?xml'), `len=${dmText.length} status=${dm[0]}`);
origLog('弹幕样例:', dmText.substring(dmText.indexOf('<d p='), dmText.indexOf('<d p=') + 120));

// ---------- 汇总 ----------

origLog('\n===== req 日志（最近 20 条） =====');
for (const l of reqLog.slice(-20)) origLog('  ', l);
origLog(`\nsmoke: ${8 - failed}/8 核心检查通过${failed ? `，${failed} 项失败` : '，全部通过'}`);
process.exit(failed ? 1 : 0);
