// 金标测试：种子随机数 + 固定时钟，复现 golden.json 的搜索签名头（逐字节）。
// 用法：node test/golden.mjs
import fs from 'node:fs';
import qg from '../qg_sign.js';

const golden = JSON.parse(fs.readFileSync(
    'E:/HelloWorld/project/kele/src/guoju/code/demo/青果短剧/test/golden.json', 'utf8'));

let fail = 0;
function cmp(name, got, want) {
    const ok = got === want;
    console.log((ok ? 'OK  ' : 'FAIL') + ' ' + name + (ok ? '' : '\n  want=' + want + '\n  got =' + got));
    if (!ok) fail++;
}

// 1. SM3 标准向量
cmp('sm3("abc")', qg.bytesToHex(qg.sm3('abc')), golden.sm3abc);
cmp('sm3("abc") bytes', qg.bytesToHex(qg.sm3(qg.utf8ToBytes('abc'))), golden.sm3abc);

// 2. MD5 标准向量
cmp('md5("")', qg.md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
cmp('md5("abc")', qg.md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');

// 3. SHA-512 标准向量
cmp('sha512("abc")', qg.bytesToHex(qg.sha512Bytes('abc')),
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');

// 4. AES-128 FIPS-197 向量
{
    const w = qg.aes128KeySchedule(qg.hexToBytes('000102030405060708090a0b0c0d0e0f'));
    const enc = qg.aes128EncryptBlock(w, qg.hexToBytes('00112233445566778899aabbccddeeff'));
    cmp('aes-128 ecb encrypt (FIPS-197)', qg.bytesToHex(enc), '69c4e0d86a7b0430d8cdb78070b4c55a');
    const dec = qg.aes128DecryptBlock(w, enc);
    cmp('aes-128 ecb decrypt (FIPS-197)', qg.bytesToHex(dec), '00112233445566778899aabbccddeeff');
}

// 5. gzip stored 容器（Node zlib 可解 = 合法 gzip）
{
    const zlib = await import('node:zlib');
    const payload = qg.utf8ToBytes('{"hello":"红果短剧","n":123}');
    const gz = qg.gzipStore(payload);
    const back = zlib.gunzipSync(Buffer.from(gz));
    cmp('gzip stored roundtrip', back.toString('utf8'), '{"hello":"红果短剧","n":123}');
}

// 6. 金标：搜索签名头（种子随机数 + 固定时钟）
let idx = 0;
qg.setRandSource(() => golden.randoms[idx++]);
qg.setClock(() => golden.ticket);

const ts = golden.khronos;
const values = { ...golden.appDevice };
values.query = golden.keyword;
values.count = '20';
values.offset = '0';
values.tab_type = String(golden.tabType);
values.bookshelf_search_plan = '4';
values.use_correct = 'true';
values.user_is_login = '0';
values.ts = String(ts);
values._rticket = String(golden.ticket);
const query = qg.pyEncodeQuery(values);
cmp('query', query, golden.query);

// 分支自检：该 ticket 应命中 branch 0
cmp('branchOf==0', String(qg.branchOf(query, ts)), '0');

const url = 'https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?' + query;
const gorgonRandom = Math.trunc(qg.rnd() * 65536);           // randoms[0]
const gorgon = qg.xGorgon(query, null, ts, gorgonRandom);     // 消耗 randoms[1] 于 helios
const helios = qg.helios(ts);                                  // randoms[1]
const medusa = qg.buildMedusa(url, null, ts, '1905892595378490'); // randoms[2..6]

cmp('x-gorgon', gorgon, golden.headers['x-gorgon']);
cmp('x-helios', helios, golden.headers['x-helios']);
cmp('x-medusa', medusa, golden.headers['x-medusa']);
// 占位头
cmp('x-ladon(占位)', qg.bytesToB64(qg.be32(ts)), golden.headers['x-ladon']);
cmp('x-argus(占位)', qg.bytesToB64(qg.le32(ts)), golden.headers['x-argus']);

console.log(fail === 0 ? '\n金标全部通过 ✓' : '\n存在 ' + fail + ' 处不一致！');
process.exit(fail === 0 ? 0 : 1);
