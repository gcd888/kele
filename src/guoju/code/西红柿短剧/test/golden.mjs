/**
 * golden.mjs — 西红柿短剧签名栈金标验证（Node 直跑：node test/golden.mjs）
 *
 * 三路 oracle：
 *  1. Java 探针（test/java_golden.txt，javac 编译 demo + 种子化 V5_RAND 固定随机序列）：
 *     ladon/argus551(空/非空 stub)/heliosV5/medusaV5/hashF13v5/branchOfV5 搜索 ts/deriveKey。
 *  2. 标准向量：SM3(GB/T)、AES FIPS-197、node crypto(md5/sha512/aes-128-ctr/gunzip)。
 *  3. 青果同源栈对拍（同算法交叉验证）：helios/hashF13v5/branchOfV5/xmxor/AesV3/
 *     ttEncrypt/deriveKey/dm四件套/playerArgus/playerLadon。
 *
 * 全部逐字节断言；任一失败即退出码 1。
 */

import { readFileSync } from 'node:fs';
import { createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as S from '../xhs_sign.js';
import * as G from '../../青果短剧/qg_sign.js';

const HERE = dirname(fileURLToPath(import.meta.url));

let passed = 0;
const failures = [];

function eq(name, actual, expect) {
    const a = typeof actual === 'string' ? actual : Buffer.from(actual).toString('hex');
    const e = typeof expect === 'string' ? expect : Buffer.from(expect).toString('hex');
    if (a === e) { passed++; }
    else {
        failures.push(name);
        console.log(`FAIL ${name}\n  expect=${e.substring(0, 128)}${e.length > 128 ? '...' : ''}\n  actual=${a.substring(0, 128)}${a.length > 128 ? '...' : ''}`);
    }
}

function ok(name, cond) {
    if (cond) passed++;
    else { failures.push(name); console.log(`FAIL ${name}`); }
}

// ---------- Java 探针输出解析 ----------

const javaTxt = readFileSync(join(HERE, 'java_golden.txt'), 'utf-8');
const jv = {};
for (const line of javaTxt.split(/\r?\n/)) {
    const m = /^([A-Z_0-9]+)=(.*)$/.exec(line);
    if (m) jv[m[1]] = m[2];
}
ok('java_golden.txt 解析完整', !!(jv.NONCE && jv.MEDUSA && jv.HELIOS && jv.LADON && jv.MTS));

// ---------- java.util.Random(12345) 序列复现 ----------

function javaRandom(seed) {
    const M = (1n << 48n) - 1n;
    const MUL = 0x5DEECE66Dn;
    const ADD = 0xBn;
    let s = BigInt.asUintN(48, BigInt(seed) ^ MUL);
    return () => {
        s = (s * MUL + ADD) & M;
        const hi = Number(s >> 22n);          // next(26)
        s = (s * MUL + ADD) & M;
        const lo = Number(s >> 21n);          // next(27)
        return Number((BigInt(hi) << 27n) + BigInt(lo)) * Math.pow(2, -53);
    };
}

// ---------- 1. 标准向量 ----------

eq('sm3("abc")', S.sm3('abc'),
    '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
eq('sm3("")', S.sm3(new Uint8Array(0)),
    '1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b');
eq('sm3 长消息(跨块)', S.sm3('a'.repeat(200)), createHash('sm3').update('a'.repeat(200)).digest('hex'));
eq('md5 utf8', S.md5Bytes('西红柿短剧0123456789'), createHash('md5').update('西红柿短剧0123456789', 'utf8').digest());
eq('sha512 utf8', S.sha512Bytes('测试串-tt-9'), createHash('sha512').update('测试串-tt-9', 'utf8').digest());

// AES FIPS-197
{
    const key = new Uint8Array(16); for (let i = 0; i < 16; i++) key[i] = i;
    const pt = hexToBytesU('00112233445566778899aabbccddeeff');
    const w = S.aes128KeySchedule(key);
    eq('AES FIPS-197 encrypt', S.aes128EncryptBlock(w, pt), '69c4e0d86a7b0430d8cdb78070b4c55a');
    const ct = hexToBytesU('69c4e0d86a7b0430d8cdb78070b4c55a');
    eq('AES FIPS-197 decrypt', S.aes128DecryptBlock(w, ct), '00112233445566778899aabbccddeeff');
}

// AES-CBC 往返 + node 对拍
{
    const key = new Uint8Array(16).fill(0x2b);
    const iv = new Uint8Array(16).fill(0x07);
    const data = new Uint8Array(48); for (let i = 0; i < 48; i++) data[i] = (i * 7 + 3) & 255;
    const enc = S.aesCbc(key, iv, data, true);
    const ref = createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false).update(data);
    eq('AES-CBC 对拍 node', enc, ref);
    eq('AES-CBC 解密往返', S.aesCbc(key, iv, enc, false), data);
}

// AES-CTR 对拍 node
{
    const key = new Uint8Array(16); for (let i = 0; i < 16; i++) key[i] = (i * 3 + 1) & 255;
    const cb = new Uint8Array(16); for (let i = 0; i < 16; i++) cb[i] = (0x10 * i) & 255;
    let c = 0n; for (let i = 0; i < 16; i++) c = (c << 8n) | BigInt(cb[i]);
    const data = new Uint8Array(100); for (let i = 0; i < 100; i++) data[i] = (i * 11) & 255;
    const mine = S.aesCtrDecrypt(key, c, 0, data);
    const ref = createDecipheriv('aes-128-ctr', key, cb).update(data);
    eq('AES-CTR 对拍 node', mine, ref);
}

// b64 padding 边界（青果教训）
{
    for (let n = 0; n <= 6; n++) {
        const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 37 + 9) & 255;
        eq('b64 往返 len=' + n, S.b64ToBytes(S.bytesToB64(b)), b);
    }
    eq('b64 URL-safe 解码', S.b64ToBytes('aGVsbG8'), new Uint8Array(Buffer.from('hello')));
    eq('b64 标准解码', S.b64ToBytes('aGVsbG8='), new Uint8Array(Buffer.from('hello')));
    eq('b64 带 -_ 输入', S.b64ToBytes('-_8'), new Uint8Array([0xfb, 0xff]));
}

// gzip 对拍 node zlib
{
    const data = new Uint8Array(150000); for (let i = 0; i < data.length; i++) data[i] = (i * 13) & 255;
    eq('gzip 解压对拍(150KB)', gunzipSync(S.gzipStore(data)), data);
    eq('gzip 解压对拍(空)', gunzipSync(S.gzipStore(new Uint8Array(0))), new Uint8Array(0));
}

// pyEnc / queryParamValue
eq('pyEnc 空格', S.pyEnc('MI 12'), 'MI%2012');
eq('pyEnc 保留集', S.pyEnc('a*b~c-d_e.f'), 'a*b~c-d_e.f');
eq('pyEnc 中文', S.pyEnc('短剧'), '%E7%9F%AD%E5%89%A7');
eq('pyEnc 斜杠', S.pyEnc('a/b'), 'a%2Fb');
ok('queryParamValue aid', S.queryParamValue('a=1&aid=1967&c=2', 'aid') === '1967');
ok('queryParamValue 缺失', S.queryParamValue('a=1', 'aid') == null);
ok('queryParamValue 解码', S.queryParamValue('q=%E7%9F%AD%E5%89%A7', 'q') === '短剧');
ok('uuid4 格式', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(S.uuid4()));

// ---------- 2. Java 探针向量 ----------

eq('ladon Java 金标', S.ladon(1700000000, 1611921764, 1967, new Uint8Array([1, 2, 3, 4])), jv.LADON);

const PROBE_Q = 'iid=7397450988462912346&device_id=7397450988462912345&aid=1967&app_name=novelapp&version_name=6.5.1.32';
eq('argus551 stub 非空', S.argusSign(PROBE_Q, 'd41d8cd98f00b204e9800998ecf8427e', 1700000000, 1967,
    '7397450988462912345', '7397450988462912346', 123456789), jv.ARGUS_FULL);
eq('argus551 stub 空', S.argusSign(PROBE_Q, '', 1700000000, 1967,
    '7397450988462912345', '', 123456789), jv.ARGUS_EMPTY);

// argus551 与青果 playerArgus 对拍（同随机注入：f3 与青果内部 rnd() 同序列首抽）
{
    const randField = Math.trunc(javaRandom(777)() * 4294967296.0) >>> 0;
    G.setRandSource(javaRandom(777));
    const aQg = G.playerArgus(PROBE_Q, '', 1700000000, '1967', '7397450988462912345');
    const aMine = S.argusSign(PROBE_Q, '', 1700000000, 1967, '7397450988462912345', '', randField);
    eq('argus551 青果对拍', aMine, aQg);
}

// branchOfV5 搜索 ts 与 Java 探针一致（跨 sm3/getIv/le32 全链）
const MQ = 'aid=1967&app_name=novelapp&device_id=7397450988462912345';
const MBODY = utf8U('{"video_id":"7123456789"}');
{
    let mts = -1;
    for (let ts = 1700000000; ts < 1700000200; ts++) {
        if (S.branchOfV5(MQ, MBODY, ts) === 0) { mts = ts; break; }
    }
    eq('branchOfV5 搜索 MTS', String(mts), jv.MTS);
    let dts = -1;
    for (let ts = 1700000000; ts < 1700000200; ts++) {
        if (S.branchOfV5('aid=8662&app_name=novelread&device_id=7397450988462912345&book_id=712345',
            new Uint8Array(0), ts) === 0) { dts = ts; break; }
    }
    eq('branchOfV5 搜索 DTS', String(dts), jv.DTS);
    // 青果同源对拍
    eq('branchOfV5 青果对拍', String(G.branchOfV5(MQ, MBODY, Number(jv.MTS))), '0');
}

// heliosV5 / medusaV5：注入同进程身份 + 同随机序列
{
    const seq = javaRandom(12345);
    S.setRandSource(seq);
    S.setV5ProcessIdentity(jv.NONCE, Number(jv.STARTED));
    eq('heliosV5 Java 金标', S.heliosV5(Number(jv.MTS), '1967'), jv.HELIOS);
    const url = 'https://reading.snssdk.com/novel/player/video_model/v1/?' + MQ;
    eq('medusaV5 Java 金标',
        S.medusaV5(url, MBODY, Number(jv.MTS), {
            aid: '1967', device_id: '7397450988462912345', version_name: '7.72.75.26',
            channel: 'xiaomi_1967_64', os_version: '13', device_type: 'MI 12',
        }), jv.MEDUSA);
}

// helios 青果对拍（同算法同常量，同随机注入）
{
    const seq = javaRandom(42);
    S.setRandSource(seq);
    const mine = S.helios(1700000100, '646637794', '1967');
    G.setRandSource(javaRandom(42));
    const ref = G.helios(1700000100, '646637794', '1967');
    eq('helios 青果对拍', mine, ref);
}

eq('hashF13v5 Java 金标',
    bytesToHexU(S.hashF13v5(S.sm3(utf8U('aid=8662&app_name=novelread&device_id=7397450988462912345&book_id=712345')),
        new Uint8Array(16), Number(jv.DTS))), jv.HASHF13);
{
    // 青果同源对拍
    const qsm3 = S.sm3(utf8U('aid=8662&app_name=novelread&device_id=7397450988462912345&book_id=712345'));
    eq('hashF13v5 青果对拍',
        bytesToHexU(S.hashF13v5(qsm3, new Uint8Array(16), Number(jv.DTS))),
        bytesToHexU(G.hashF13v5(qsm3, new Uint8Array(16), Number(jv.DTS))));
}

eq('deriveKey Java 金标', bytesToHexU(S.deriveKey(jv.SPADEIN)), jv.DERIVEKEY);
{
    const seq = javaRandom(9);
    S.setRandSource(seq);
    const mine = bytesToHexU(S.ttEncrypt(utf8U('{"k":1}')));
    G.setRandSource(javaRandom(9));
    eq('ttEncrypt 青果对拍', mine, bytesToHexU(G.ttEncrypt(utf8U('{"k":1}'))));
    // ttEncrypt 自洽解包：rnd → derived → AES 解密 → PKCS7 → SHA512 前缀 + 明文
    S.setRandSource(javaRandom(9));
    const enc = S.ttEncrypt(utf8U('{"k":1}'));
    ok('ttEncrypt MAGIC 前缀', enc[0] === 0x74 && enc[1] === 0x63 && enc[2] === 0x05
        && enc[3] === 0x10 && enc[4] === 0 && enc[5] === 0);
    const rndB = enc.slice(6, 38);
    const derived = S.sha512Bytes(S.concatBytes(S.sha512Bytes(rndB), S.b64ToBytes(S.SPADE_CONST_B64)));
    const body = S.aesCbc(derived.slice(0, 16), derived.slice(16, 32), enc.slice(38), false);
    const pad = body[body.length - 1];
    const plain = body.slice(0, body.length - pad);
    eq('ttEncrypt 自洽解包 SHA512 前缀', plain.slice(0, 64), S.sha512Bytes(utf8U('{"k":1}')));
    eq('ttEncrypt 自洽解包 明文', plain.slice(64), utf8U('{"k":1}'));
}

// ---------- 3. playerHeaders 结构 ----------

{
    const h = S.playerHeaders(PROBE_Q, null, 1700000000);
    ok('playerHeaders khronos', h['x-khronos'] === '1700000000');
    ok('playerHeaders ticket 秒对齐', h['x-ss-req-ticket'] === '1700000000000');
    ok('playerHeaders ladon 存在', (h['x-ladon'] || '').length > 20);
    ok('playerHeaders argus 存在', (h['x-argus'] || '').length > 40);
    ok('playerHeaders argus F2 81 前缀',
        bytesToHexU(S.b64ToBytes(h['x-argus']).slice(0, 2)) === 'f281');
    ok('playerHeaders GET 无 stub', !h['x-ss-stub']);
    const h2 = S.playerHeaders(PROBE_Q, utf8U('{"a":1}'), 1700000000);
    ok('playerHeaders POST stub=md5(body)', (h2['x-ss-stub'] || '') === createHash('md5').update('{"a":1}').digest('hex'));
}

// ---------- 4. 弹幕四件套：青果对拍（同源逐字节） ----------

{
    const dmQuery = '_rticket=1700000000000&ac=wifi&aid=8662&app_name=novelread&device_id=7397450988462912345';
    const seed = S.dmGorgonSeed(dmQuery, '', '', 1700000000);
    const nonce = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const first = (((nonce[0] & 255) % 7) + 1) << 5;
    const second = 0xe0 | (nonce[1] & 15);
    const argusRandom = ((nonce[6]) | (nonce[7] << 8) | (nonce[8] << 16) | (nonce[9] << 24)) >>> 0;
    const signCount = 2 + ((nonce[10] & 255) % 49) * 2;
    eq('dmGorgonSeed 青果对拍', seed, G.dmGorgonSeed(dmQuery, '', '', 1700000000));
    eq('dmGorgon 青果对拍',
        S.dmGorgon(seed, first, second, 0), G.dmGorgon(seed, first, second, 0));
    eq('dmLadon 青果对拍',
        S.dmLadon(1700000000, nonce.slice(2, 6)), G.dmLadon(1700000000, nonce.slice(2, 6)));
    eq('dmArgus 青果对拍',
        S.dmArgus(dmQuery, '', 1700000000, argusRandom, signCount),
        G.dmArgus(dmQuery, '', 1700000000, argusRandom, signCount));
    ok('dmGorgon 8404 头', S.dmGorgon(seed, first, second, 0).startsWith('8404'));
}

// ---------- 5. AesV3V5 Java 金标（wordSize 0..3 全覆盖） ----------

{
    const aesKey = new Uint8Array(16);
    for (let i = 0; i < 16; i++) aesKey[i] = (i * 5 + 1) & 255;
    const src = new Uint8Array(256);
    for (let i = 0; i < 256; i++) src[i] = (i * 7 + 0xca) & 255;
    const ivA = new Uint8Array(16);
    for (let i = 0; i < 16; i++) ivA[i] = (i * 3) & 255;
    for (let w = 0; w < 4; w++) {
        eq('AesV3V5 Java 金标 wordSize=' + w,
            bytesToHexU(new S.AesV3V5(aesKey, 1700000000 + w).encrypt(src, ivA)), jv['AESV3_' + w]);
    }
}

// ---------- 6. dmProto 结构 ----------

{
    const p = S.dmProto({ 1: 5, 2: 'ab', 3: 300 });
    // field1 varint: 08 05; field2 str: 12 02 61 62; field3 varint 300: 18 ac 02
    eq('dmProto 编码', p, hexToBytesU('0805120261 62 18ac02'.replace(/ /g, '')));
}

// ---------- 汇总 ----------

console.log(`\n金标: ${passed} 通过, ${failures.length} 失败`);
if (failures.length) {
    console.log('失败项: ' + failures.join(', '));
    process.exit(1);
}

// ---- helpers ----

function hexToBytesU(h) { return new Uint8Array(Buffer.from(h, 'hex')); }
function utf8U(s) { return new Uint8Array(Buffer.from(s, 'utf8')); }
function bytesToHexU(b) { return Buffer.from(b).toString('hex'); }
