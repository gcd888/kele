// 常量校验：从 Java 蓝本程序化提取常量，与 qg_sign.js 手写内容逐字节比对。
// 用法：node check_const.mjs
import fs from 'node:fs';

const JAVA = 'E:/HelloWorld/project/kele/src/guoju/code/demo/青果短剧/src/com/github/catvod/spider/Qingguoduanju.java';
const JS = 'E:/HelloWorld/project/kele/src/guoju/code/青果短剧/qg_sign.js';
const java = fs.readFileSync(JAVA, 'utf8');
const js = fs.readFileSync(JS, 'utf8');

let fail = 0;

function cmp(name, a, b) {
    const ok = a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
    console.log((ok ? 'OK  ' : 'FAIL') + ' ' + name + (ok ? '' : '  java=[' + (a == null ? 'null' : String(a).slice(0, 48) + '…len=' + String(a).length) + '] js=[' + (b == null ? 'null' : String(b).slice(0, 48) + '…len=' + String(b).length) + ']'));
    if (!ok) fail++;
}

/** Java hexOf 多行串联提取。 */
function javaHex(varName) {
    const re = new RegExp(varName + '\\s*=\\s*hexOf\\(\\s*"([0-9a-fA-F]+)"((?:\\s*\\+\\s*\\n?\\s*"[0-9a-fA-F]+")*)\\s*\\)');
    const m = java.match(re);
    if (!m) return null;
    let hex = m[1];
    for (const pm of m[2].matchAll(/"([0-9a-fA-F]+)"/g)) hex += pm[1];
    return hex;
}

/** JS hexToBytes 提取（单/多行）。 */
function jsHex(varName) {
    const re = new RegExp(varName + ' = hexToBytes\\(\\s*\'([0-9a-fA-F]+)\'');
    const m = js.match(re);
    return m ? m[1] : null;
}

/** JS 多行拼接字符串提取。 */
function jsConcatStr(varName) {
    const re = new RegExp(varName + '\\s*=\\s*((?:\'[^\']*\'\\s*\\+?\\s*)+);');
    const m = js.match(re);
    if (!m) return null;
    return m[1].replace(/['+\s]/g, '');
}

cmp('V5_SIGN_KEY', javaHex('V5_SIGN_KEY'), jsHex('V5_SIGN_KEY'));
cmp('V5_MAGIC', javaHex('V5_MAGIC'), jsHex('V5_MAGIC'));
cmp('APP_SIGN_KEY', javaHex('APP_SIGN_KEY'), jsHex('APP_SIGN_KEY'));
cmp('PLAYER_SIGN_KEY', javaHex('PLAYER_SIGN_KEY'), jsHex('PLAYER_SIGN_KEY'));
cmp('SPADE_CONST', (java.match(/String SPADE_CONST =\s*"([0-9a-f]+)"/) || [])[1], jsConcatStr('SPADE_CONST_HEX'));
cmp('V5_SBOX', javaHex('V5_SBOX'), jsConcatStr('V5_SBOX_HEX'));

function numList(text) {
    return text.split(',').map((s) => s.trim()).filter(Boolean).map((s) => parseInt(s.replace(/^0[xX]/, ''), 16));
}

function diffList(name, jArr, sArr) {
    if (!jArr || !sArr || jArr.length !== sArr.length || jArr.some((v, i) => ((v | 0) >>> 0) !== ((sArr[i] | 0) >>> 0))) {
        console.log('FAIL ' + name + ' java=' + (jArr ? jArr.length : 'null') + '项 js=' + (sArr ? sArr.length : 'null') + '项');
        if (jArr && sArr) {
            for (let i = 0; i < Math.max(jArr.length, sArr.length); i++) {
                if ((((jArr[i] || 0) | 0) >>> 0) !== (((sArr[i] || 0) | 0) >>> 0)) {
                    console.log('  @' + i + ' java=' + jArr[i] + ' js=' + sArr[i]);
                }
            }
        }
        fail++;
    } else console.log('OK  ' + name + ' (' + jArr.length + ' 项)');
}

diffList('HASH_TABLE', numList((java.match(/HASH_TABLE = \{([\s\S]*?)\};/) || [])[1]), numList((js.match(/const HASH_TABLE = \[([\s\S]*?)\];/) || [])[1]));
diffList('IVV1_LIST', numList((java.match(/IVV1_LIST = \{([\s\S]*?)\};/) || [])[1]), numList((js.match(/const IVV1_LIST = \[([^\]]+)\];/) || [])[1]));
diffList('CHOSEN', numList((java.match(/int\[\]\[\] CHOSEN = \{([\s\S]*?)\n\s*\};/) || java.match(/CHOSEN = \{([\s\S]*?)\n\s*\};/) || [])[1]), numList((js.match(/const CHOSEN = \[([\s\S]*?)\n\];/) || [])[1]));

const sbJ = (java.match(/SBOX = b64\("([^"]+)"\)/) || [])[1];
const sbS = (js.match(/SBOX_B64 = '([^']+)'/) || [])[1];
cmp('SBOX_B64', sbJ, sbS);

cmp('V5_LICENSE', (java.match(/String V5_LICENSE = "([^"]+)"/) || [])[1], (js.match(/export const V5_LICENSE = '([^']+)'/) || [])[1]);
cmp('V5_FIELD21', (java.match(/final int V5_FIELD21 = (\d+)/) || [])[1], (js.match(/export const V5_FIELD21 = (\d+)/) || [])[1]);
cmp('DM_ARGUS_SECRET', (java.match(/DM_ARGUS_SECRET =\s*"([^"]+)"/) || [])[1], (js.match(/DM_ARGUS_SECRET = '([^']+)'/) || [])[1]);
{
    const m = js.match(/REG_MAGIC = new Uint8Array\(\[([^\]]+)\]\)/);
    const arr = m ? m[1].split(',').map((s) => Number(s.trim())) : null;
    const want = [0x74, 0x63, 0x05, 0x10, 0x00, 0x00];
    const ok = arr && arr.length === 6 && arr.every((v, i) => v === want[i]);
    console.log((ok ? 'OK  ' : 'FAIL') + ' REG_MAGIC' + (ok ? '' : ' js=' + arr));
    if (!ok) fail++;
}

console.log(fail === 0 ? '\n全部常量一致 ✓' : '\n存在 ' + fail + ' 处不一致，必须修复！');
process.exit(fail === 0 ? 0 : 1);
