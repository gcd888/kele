/**
 * Node mock 宿主 smoke 测试：
 *   node test/smoke.mjs [live]
 * 默认只做语法/静态烟测（home 同步入口 + 模块加载）；
 * 传 live 时用 fetch 实现 req 全链路实测（homeVod/category/search/detail/play/proxy）。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

// ---------- 宿主 mock ----------
const store = new Map();
globalThis.local = {
    get(key, sub) { return store.has(key) ? store.get(key) : null; },
    set(key, sub, val) { store.set(key, String(val)); },
    delete(key, sub) { store.delete(key); },
};
globalThis.getProxy = (localFlag) => 'http://127.0.0.1:9978/proxy?do=js';
globalThis.console = console;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpFetch(url, opts) {
    const headers = Object.assign({}, opts.headers || {});
    let body;
    if (opts.bodyB64) {
        body = Buffer.from(opts.bodyB64, 'base64');
    } else if (opts.body) {
        body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
        if (opts.postType === 'json') headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
    const res = await fetch(url, {
        method: (opts.method || 'get').toUpperCase(),
        headers,
        body: body,
        redirect: 'follow',
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const respHeaders = {};
    res.headers.forEach((v, k) => { respHeaders[k] = v; });
    if (opts.buffer === 2) {
        return { content: buf.toString('base64'), headers: respHeaders };
    }
    return { content: buf.toString('utf8'), headers: respHeaders };
}

async function main() {
    const live = process.argv.includes('live');
    const distArg = process.argv.find((a) => a.startsWith('--dir='));
    const testRoot = distArg ? distArg.slice(6) : ROOT;
    const mod = await import(pathToFileURL(path.join(testRoot, 'qingguoduanju.js')).href);
    const spider = mod.default;
    console.log('[smoke] module loaded ok');

    // 静态：蓝图 v5 签名金标（AesV3 v5 载体 / hashF13v5 / medusaV5 / heliosV5 字节级比对）
    const sign = await import(pathToFileURL(path.join(testRoot, 'qg_sign.js')).href);
    const golden = JSON.parse(fs.readFileSync(path.join(HERE, 'v5_golden.json'), 'utf8'));
    let carrierPass = 0;
    for (const row of golden.carrier) {
        const a = new sign.AesV3(sign.hexToBytes(row.key), row.ts, true);
        if (sign.bytesToHex(a.encrypt(sign.hexToBytes(row.source), sign.hexToBytes(row.iv))) === row.encrypted) carrierPass++;
    }
    if (carrierPass !== golden.carrier.length) throw new Error('v5 carrier 金标失败 ' + carrierPass + '/' + golden.carrier.length);
    let f13Pass = 0;
    for (const row of golden.f13) {
        const out = sign.hashF13v5(sign.hexToBytes(row.query), sign.hexToBytes(row.body), row.ts);
        if (sign.bytesToHex(out.slice(0, 16)) === row.digest) f13Pass++;
    }
    if (f13Pass !== golden.f13.length) throw new Error('v5 f13 金标失败 ' + f13Pass + '/' + golden.f13.length);
    sign.setClock(() => 1800000000000);
    sign.setRandSource(() => 0.5);
    sign.setV5ProcessIdentity('synthetic', 1800000000000);
    const env = golden.envelope;
    const who = {};
    for (const k of env.queryOrder) who[k] = env.identity[k];
    const bodyG = new Uint8Array(Buffer.from(env.body, 'base64'));
    const tsG = 1800000000;
    const valsG = Object.assign({}, who, { _rticket: '1800000000003' });
    const qsG = env.queryOrder.map((k) => k + '=' + valsG[k]).join('&') + '&_rticket=1800000000003';
    const urlG = 'https://example.test/model?' + qsG;
    const medG = sign.medusaV5(urlG, bodyG, tsG, valsG);
    const helG = sign.heliosV5(tsG);
    sign.setClock(Date.now);
    sign.setRandSource(Math.random);
    sign.setV5ProcessIdentity(null, 0);
    if (medG !== env.headers['x-medusa'] || helG !== env.headers['x-helios']) {
        throw new Error('v5 medusa/helios 金标不一致');
    }
    console.log('[smoke] v5 golden vectors OK (carrier=' + carrierPass + ', f13=' + f13Pass + ', medusa/helios exact)');

    // 静态：home() 同步入口
    const home = spider.home(true);
    const hj = JSON.parse(home);
    console.log('[smoke] home class=' + hj.class.map((c) => c.type_id).join(','));
    console.log('[smoke] home filters=' + Object.keys(hj.filters).join(','));

    if (!live) {
        console.log('[smoke] PASS (static)');
        return;
    }

    globalThis.req = httpFetch;

    // live: 分类
    const cat = await spider.category('hot', '1', true, {});
    const cl = JSON.parse(cat);
    console.log('[live] category hot items=' + cl.list.length + ' first=' + (cl.list[0] ? cl.list[0].vod_name + ' | ' + cl.list[0].vod_id : 'N/A'));
    if (!cl.list.length) throw new Error('category hot 0 items');

    // live: 搜索
    const kwIdx = process.argv.indexOf('kw');
    const kw = kwIdx >= 0 ? process.argv[kwIdx + 1] : '总裁';
    const sr = await spider.search(kw, false, '1');
    const sl = JSON.parse(sr);
    console.log('[live] search kw=' + kw + ' items=' + sl.list.length + ' first=' + (sl.list[0] ? sl.list[0].vod_name + ' | ' + sl.list[0].vod_id : 'N/A'));
    if (!sl.list.length) throw new Error('search 0 items');

    // live: 详情
    const sidIdx = process.argv.indexOf('sid');
    const sid = sidIdx >= 0 ? process.argv[sidIdx + 1] : sl.list[0].vod_id;
    const dt = await spider.detail(sid);
    const dl = JSON.parse(dt);
    const vod = dl.list[0];
    const eps = vod.vod_play_url.split('#');
    console.log('[live] detail id=' + sid + ' name=' + vod.vod_name + ' eps=' + eps.length + ' first=' + eps[0]);
    if (!eps.length) throw new Error('detail 0 eps');

    // live: play（取流 + 预热）
    const firstVid = eps[0].split('$')[1];
    const t0 = Date.now();
    const pl = await spider.play('青果短剧', firstVid);
    const pj = JSON.parse(pl);
    console.log('[live] play vid=' + firstVid + ' cost=' + (Date.now() - t0) + 'ms url=' + pj.url);
    if (!pj.url) throw new Error('play url empty: ' + (pj.msg || ''));

    // live: proxy 首窗（Range 0-1MB）解密验证
    const win = await spider.proxy({ do: 'play', vid: firstVid, __range: 'bytes=0-' });
    const status = win[0];
    const bodyB64 = win[2];
    console.log('[live] proxy window status=' + status + ' bytes=' + (bodyB64 ? Math.floor(bodyB64.length * 3 / 4) : 0) + ' hdr=' + JSON.stringify(win[3]));
    if (status !== 206 && status !== 200) throw new Error('proxy window status=' + status);
    if (!bodyB64 || bodyB64.length < 1000) throw new Error('proxy window body too small');
    const head = Buffer.from(bodyB64, 'base64').subarray(4, 8).toString('ascii');
    console.log('[live] proxy window head4=' + head + ' (ftyp/moov expected after header)');
    if (!/ftyp|moov|free|mdat|stiz|avc/.test(head) && head !== '\u0000\u0000\u0000') {
        console.log('[live] WARN head4=' + JSON.stringify(head));
    }

    // live: 弹幕（单窗冒烟，不拉满 40 窗）
    const dmStart = Date.now();
    const dmRes = await spider.proxy({ do: 'danmu', vid: firstVid });
    console.log('[live] danmu status=' + dmRes[0] + ' bytes=' + (dmRes[2] ? dmRes[2].length : 0)
        + ' dTags=' + (dmRes[2] ? (dmRes[2].match(/<d /g) || []).length : 0)
        + ' cost=' + (Date.now() - dmStart) + 'ms');

    console.log('[smoke] PASS (live)');
}

main().then(
    () => process.exit(0),
    (e) => { console.error('[smoke] FAIL ' + (e && e.stack || e)); process.exit(1); }
);
