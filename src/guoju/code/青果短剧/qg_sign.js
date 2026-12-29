/**
 * qg_sign.js — 青果短剧（红果/番茄 novelread aid=8662）签名栈，QuickJS 纯 JS 从零实现。
 *
 * 算法依据：code/demo/青果短剧/src/com/github/catvod/spider/Qingguoduanju.java（真机验证版）
 * 规格文档：docs/QuickJS实现规格.md（实现前必读；本文档与代码一一对应）
 * 金标：code/demo/青果短剧/test/golden.json（种子随机数 + 固定时钟，搜索签名头逐字节断言）
 *
 * 不依赖任何宿主全局（无 CryptoJS/pako/TextEncoder），QuickJS 兼容：
 *  - 64 位运算全部 BigInt；32 位位运算用 |0 回绕
 *  - utf8 手写编解码；gzip 采用 stored（无压缩）deflate 块，合法 gzip 容器
 *
 * 可注入随机源/时钟：setRandSource(fn)/setClock(fn)，供金标测试固定序列复现。
 */

// ============================ 注入点（金标测试用） ============================

let RAND_SRC = Math.random;
let CLOCK_SRC = () => Date.now();

export function setRandSource(fn) { RAND_SRC = fn; }
export function setClock(fn) { CLOCK_SRC = fn; }
export function rnd() { return RAND_SRC(); }
export function nowMs() { return CLOCK_SRC(); }

// ============================ 字节工具 ============================

export function bytesToHex(b) {
    let s = '';
    for (let i = 0; i < b.length; i++) s += (b[i] & 255).toString(16).padStart(2, '0');
    return s;
}

export function hexToBytes(h) {
    const out = new Uint8Array(h.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
}

const B64T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64I = (() => {
    const t = new Int16Array(128).fill(-1);
    for (let i = 0; i < 64; i++) t[B64T.charCodeAt(i)] = i;
    return t;
})();

// 双字符查表（4096 项，模块加载一次性构建）：减少 4 段字符串逐段相加产生的海量临时串
const B64PAIR = (() => {
    const p = new Array(4096);
    for (let i = 0; i < 64; i++) {
        for (let j = 0; j < 64; j++) p[i * 64 + j] = B64T[i] + B64T[j];
    }
    return p;
})();
const B64CODE = (() => {
    const u = new Uint8Array(64);
    for (let i = 0; i < 64; i++) u[i] = B64T.charCodeAt(i);
    return u;
})();
const B64_CC_BUF = new Array(8192);

export function bytesToB64(b) {
    const len = b.length;
    if (len === 0) return '';
    // 短输入（如 16B counter）：零 TypedArray 分配短串路径
    if (len <= 48) {
        let s = '';
        let i = 0;
        for (; i + 3 <= len; i += 3) {
            const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
            s += B64PAIR[n >>> 12] + B64PAIR[n & 4095];
        }
        if (i < len) {
            if (i + 1 < len) {
                const n = (b[i] << 16) | (b[i + 1] << 8);
                s += B64PAIR[n >>> 12] + B64T[(n >>> 6) & 63] + '=';
            } else {
                s += B64PAIR[b[i] << 4] + '==';
            }
        }
        return s;
    }
    // 大输入：写入复用 charCode 缓冲再分块 String.fromCharCode（8192 code/次，零中间子串分配）
    const parts = [];
    let pos = 0;
    const cc = B64_CC_BUF;
    const flush = () => {
        if (pos > 0) {
            parts.push(String.fromCharCode.apply(null, pos === cc.length ? cc : cc.slice(0, pos)));
            pos = 0;
        }
    };
    const lim = len - (len % 3);
    for (let i = 0; i < lim; i += 3) {
        const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
        cc[pos] = B64CODE[n >>> 18];
        cc[pos + 1] = B64CODE[(n >>> 12) & 63];
        cc[pos + 2] = B64CODE[(n >>> 6) & 63];
        cc[pos + 3] = B64CODE[n & 63];
        pos += 4;
        if (pos === cc.length) flush();
    }
    const rem = len - lim;
    if (rem !== 0) {
        const b0 = b[lim], b1 = rem === 2 ? b[lim + 1] : 0;
        const n = (b0 << 16) | (b1 << 8);
        cc[pos] = B64CODE[n >>> 18];
        cc[pos + 1] = B64CODE[(n >>> 12) & 63];
        cc[pos + 2] = rem === 2 ? B64CODE[(n >>> 6) & 63] : 61;
        cc[pos + 3] = 61;
        pos += 4;
    }
    flush();
    return parts.length === 1 ? parts[0] : parts.join('');
}

export function b64ToBytes(s) {
    // 预分配 Uint8Array 流式解码（替代 100 万次 push 普通数组再拷贝，QuickJS 下提速两个数量级）：
    // 忽略 '=' 与所有非字母表字符（含空白），URL-safe -/_ 视同 +/；位流累加天然等价于按 4 字符组/余 2/余 3 切分。
    s = String(s);
    const len = s.length;
    const out = new Uint8Array(Math.floor(len * 3 / 4) + 3);
    let o = 0, acc = 0, bits = 0;
    for (let i = 0; i < len; i++) {
        const c = s.charCodeAt(i);
        let v;
        if (c >= 65 && c <= 90) v = c - 65;
        else if (c >= 97 && c <= 122) v = c - 71;
        else if (c >= 48 && c <= 57) v = c + 4;
        else if (c === 43 || c === 45) v = 62;
        else if (c === 47 || c === 95) v = 63;
        else continue;
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (acc >> bits) & 255;
        }
    }
    return o === out.length ? out : out.subarray(0, o);
}

export function utf8ToBytes(s) {
    const out = [];
    for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
            c = 0x10000 + ((c - 0xd800) << 10) | (s.charCodeAt(i + 1) - 0xdc00);
            i++;
        }
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
}

export function bytesToUtf8(b) {
    let s = '';
    for (let i = 0; i < b.length;) {
        const c = b[i] & 255;
        let ch;
        if (c < 0x80) { ch = c; i += 1; }
        else if (c < 0xe0) { ch = ((c & 31) << 6) | (b[i + 1] & 63); i += 2; }
        else if (c < 0xf0) { ch = ((c & 15) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63); i += 3; }
        else {
            ch = ((c & 7) << 18) | ((b[i + 1] & 63) << 12) | ((b[i + 2] & 63) << 6) | (b[i + 3] & 63);
            i += 4;
        }
        if (ch >= 0x10000) {
            ch -= 0x10000;
            s += String.fromCharCode(0xd800 + (ch >> 10), 0xdc00 + (ch & 1023));
        } else s += String.fromCharCode(ch);
    }
    return s;
}

export function concatBytes(...parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

export function randomBytes(len) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (rnd() * 256) & 255;
    return out;
}

export function uuid4() {
    const b = randomBytes(16);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const h = bytesToHex(b);
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

export function pkcs7Pad(data) {
    const pad = 16 - (data.length % 16);
    const out = new Uint8Array(data.length + pad);
    out.set(data);
    out.fill(pad, data.length);
    return out;
}

// ---- 32 位 ----

export function rol32(v, n) { n &= 31; return ((v << n) | (v >>> (32 - n))) | 0; }
export function ror32(v, n) { n &= 31; return ((v >>> n) | (v << (32 - n))) | 0; }

export function le32(v) {
    v = v | 0;
    return new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
}

export function be32(v) {
    v = v | 0;
    return new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
}

export function i32be(b, at) {
    return (((b[at] & 255) << 24) | ((b[at + 1] & 255) << 16) | ((b[at + 2] & 255) << 8) | (b[at + 3] & 255)) | 0;
}

export function i32le(b, at) {
    return (((b[at] & 255)) | ((b[at + 1] & 255) << 8) | ((b[at + 2] & 255) << 16) | ((b[at + 3] & 255) << 24)) | 0;
}

// ---- 64 位（BigInt） ----

export function word64le(b, at) {
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i] & 255);
    return v;
}

export function le64(b, at) { return word64le(b, at); }

export function putLe64(out, at, v) {
    for (let i = 0; i < 8; i++) out[at + i] = Number((BigInt.asUintN(64, v) >> BigInt(8 * i)) & 255n);
}

export function bitCount32(n) {
    n = n | 0;
    let c = 0;
    while (n !== 0) { c += n & 1; n >>>= 1; }
    return c;
}

// ---- URL 编码 ----

/** 签名/URL 统一编码：保留 A-Za-z0-9-_.~*，其余 %XX 大写（pythonUrlEncode 1:1）。 */
export function pyEnc(v) {
    const bytes = utf8ToBytes(String(v));
    let s = '';
    for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i] & 255;
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
            || c === 45 || c === 95 || c === 46 || c === 126 || c === 42) s += String.fromCharCode(c);
        else s += '%' + c.toString(16).toUpperCase().padStart(2, '0');
    }
    return s;
}

export function pyEncodeQuery(map) {
    const parts = [];
    for (const k of Object.keys(map)) parts.push(pyEnc(k) + '=' + pyEnc(map[k]));
    return parts.join('&');
}

/** java URLEncoder 语义（空格→%20、保留 ~）；官网接口参数用。 */
export function enc(v) {
    return pyEnc(v).replace('%20', '%20'); // pyEnc 已满足 URLEncoder+空格%20 口径（~ 与 * 均为服务端可接受保留）
}

/** query 参数取值（Go url.Values.Get 语义，取不到回空串）。 */
export function queryParamValue(query, name) {
    if (query == null) return '';
    for (const part of String(query).split('&')) {
        const eq = part.indexOf('=');
        const k = eq < 0 ? part : part.substring(0, eq);
        if (k !== name) continue;
        const v = eq < 0 ? '' : part.substring(eq + 1);
        try { return decodeURIComponent(v); } catch (e) { return v; }
    }
    return '';
}

// ============================ MD5 ============================

const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = new Int32Array(64);
for (let i = 0; i < 64; i++) MD5_K[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) | 0;

export function md5Bytes(input) {
    const data = typeof input === 'string' ? utf8ToBytes(input) : input;
    const bitLen = data.length * 8;
    const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
    padded.set(data);
    padded[data.length] = 0x80;
    // 64 位 LE 长度：低 32 位 + 高 32 位（>>> 移位数会 mod 32，必须分开处理）
    for (let i = 0; i < 4; i++) padded[padded.length - 8 + i] = (bitLen >>> (8 * i)) & 255;
    const lenHi = Math.floor(bitLen / 4294967296);
    for (let i = 0; i < 4; i++) padded[padded.length - 4 + i] = (lenHi >>> (8 * i)) & 255;
    let a0 = 0x67452301 | 0, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476 | 0;
    const m = new Int32Array(16);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) m[i] = i32le(padded, off + i * 4);
        let a = a0, b = b0, c = c0, d = d0;
        for (let i = 0; i < 64; i++) {
            let f, g;
            if (i < 16) { f = (b & c) | (~b & d); g = i; }
            else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
            else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
            else { f = c ^ (b | ~d); g = (7 * i) & 15; }
            const tmp = d;
            d = c;
            c = b;
            const x = (a + f + MD5_K[i] + m[g]) | 0;
            b = (b + ((x << MD5_S[i]) | (x >>> (32 - MD5_S[i])))) | 0;
            a = tmp;
        }
        a0 = (a0 + a) | 0;
        b0 = (b0 + b) | 0;
        c0 = (c0 + c) | 0;
        d0 = (d0 + d) | 0;
    }
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
        out[i] = (a0 >>> (8 * i)) & 255;
        out[4 + i] = (b0 >>> (8 * i)) & 255;
        out[8 + i] = (c0 >>> (8 * i)) & 255;
        out[12 + i] = (d0 >>> (8 * i)) & 255;
    }
    return out;
}

export function md5Hex(input) { return bytesToHex(md5Bytes(input)); }

export function md5HexUpper(input) { return md5Hex(input).toUpperCase(); }

// ============================ SHA-512 ============================

const SHA512_K = [
    0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
    0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
    0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
    0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
    0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
    0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
    0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
    0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
    0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
    0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
    0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
    0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
    0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
    0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
    0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
    0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
    0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
    0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
    0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
    0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

export function sha512Bytes(input) {
    const data = typeof input === 'string' ? utf8ToBytes(input) : input;
    const bitLen = BigInt(data.length) * 8n;
    const padded = new Uint8Array((((data.length + 16) >> 7) + 1) << 7);
    padded.set(data);
    padded[data.length] = 0x80;
    for (let i = 0; i < 16; i++) padded[padded.length - 1 - i] = Number((bitLen >> BigInt(8 * i)) & 255n);
    let h = [
        0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
        0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
    ];
    const w = new Array(80);
    const M64 = (1n << 64n) - 1n;
    const rotr = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & M64;
    for (let off = 0; off < padded.length; off += 128) {
        for (let i = 0; i < 16; i++) {
            let v = 0n;
            for (let k = 0; k < 8; k++) v = (v << 8n) | BigInt(padded[off + i * 8 + k] & 255);
            w[i] = v;
        }
        for (let i = 16; i < 80; i++) {
            const s0 = rotr(w[i - 15], 1) ^ rotr(w[i - 15], 8) ^ (w[i - 15] >> 7n); // SHA-512: SHR7（SHA-256 才是 SHR3）
            const s1 = rotr(w[i - 2], 19) ^ rotr(w[i - 2], 61) ^ (w[i - 2] >> 6n);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & M64;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 80; i++) {
            const S1 = rotr(e, 14) ^ rotr(e, 18) ^ rotr(e, 41);
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + S1 + ch + SHA512_K[i] + w[i]) & M64;
            const S0 = rotr(a, 28) ^ rotr(a, 34) ^ rotr(a, 39);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) & M64;
            hh = g; g = f; f = e; e = (d + t1) & M64;
            d = c; c = b; b = a; a = (t1 + t2) & M64;
        }
        const nh = [a, b, c, d, e, f, g, hh];
        h = h.map((x, i) => (x + nh[i]) & M64);
    }
    const out = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
        for (let k = 7; k >= 0; k--) {
            out[i * 8 + k] = Number(h[i] & 255n);
            h[i] >>= 8n;
        }
    }
    return out;
}

// ============================ SM3 ============================

export function sm3(input) {
    const data = typeof input === 'string' ? utf8ToBytes(input) : input;
    let iv = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e];
    const bitLen = BigInt(data.length) * 8n;
    const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
    padded.set(data);
    padded[data.length] = 0x80;
    // 64 位 BE 长度（BigInt 移位无 mod-32 问题）
    for (let i = 0; i < 8; i++) padded[padded.length - 1 - i] = Number((bitLen >> BigInt(8 * i)) & 255n);
    const w = new Int32Array(68);
    const w1 = new Int32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = i32be(padded, off + i * 4);
        for (let i = 16; i < 68; i++) {
            const p1in = w[i - 16] ^ w[i - 9] ^ rol32(w[i - 3], 15);
            const p1 = p1in ^ rol32(p1in, 15) ^ rol32(p1in, 23);
            w[i] = (p1 ^ rol32(w[i - 13], 7) ^ w[i - 6]) | 0;
        }
        for (let i = 0; i < 64; i++) w1[i] = w[i] ^ w[i + 4];
        let a = iv[0], b = iv[1], c = iv[2], d = iv[3], e = iv[4], f = iv[5], g = iv[6], h = iv[7];
        for (let j = 0; j < 64; j++) {
            const j16 = j < 16;
            const tj = j16 ? 0x79cc4519 : 0x7a879d8a;
            const ff = j16 ? (a ^ b ^ c) : ((a & b) | (a & c) | (b & c));
            const gg = j16 ? (e ^ f ^ g) : ((e & f) | (~e & g));
            const ss1 = rol32((rol32(a, 12) + e + rol32(tj, j % 32)) | 0, 7);
            const ss2 = ss1 ^ rol32(a, 12);
            const tt = (ff + d + ss2 + w1[j]) | 0;
            const dd = (gg + h + ss1 + w[j]) | 0;
            d = c;
            c = rol32(b, 9);
            b = a;
            a = tt;
            h = g;
            g = rol32(f, 19);
            f = e;
            e = (dd ^ rol32(dd, 9) ^ rol32(dd, 17)) | 0;
        }
        const nh = [a, b, c, d, e, f, g, h];
        iv = iv.map((x, i) => (x ^ nh[i]) | 0);
    }
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) out.set(be32(iv[i]), i * 4);
    return out;
}

// ============================ AES-128 ============================

const AES_SBOX = new Uint8Array([
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);
const AES_RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

export function aes128KeySchedule(key) {
    const w = new Int32Array(44);
    for (let i = 0; i < 4; i++) w[i] = i32be(key, i * 4);
    for (let i = 4; i < 44; i++) {
        let t = w[i - 1];
        if (i % 4 === 0) {
            t = ((t << 8) | (t >>> 24)) | 0;
            t = ((AES_SBOX[(t >>> 24) & 255] << 24) | (AES_SBOX[(t >>> 16) & 255] << 16)
                | (AES_SBOX[(t >>> 8) & 255] << 8) | AES_SBOX[t & 255]) | 0;
            t = (t ^ ((AES_RCON[i / 4 - 1] << 24) | 0)) | 0;
        }
        w[i] = (w[i - 4] ^ t) | 0;
    }
    return w;
}

function aesMul(v, m) {
    let r = 0, x = v, k = m;
    while (k) {
        if (k & 1) r ^= x;
        x = ((x << 1) ^ ((x & 0x80) ? 0x1b : 0)) & 255;
        k >>= 1;
    }
    return r & 255;
}

/** AES-128 单块加密（counter/ECB 核，16B → 16B）。 */
export function aes128EncryptBlock(w, block) {
    const s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = block[i] ^ ((w[i >> 2] >>> (24 - (i % 4) * 8)) & 255);
    for (let round = 1; round <= 10; round++) {
        const t = new Uint8Array(16);
        for (let c = 0; c < 4; c++) {
            const b0 = AES_SBOX[s[4 * c]];
            const b1 = AES_SBOX[s[4 * ((c + 1) % 4) + 1]];
            const b2 = AES_SBOX[s[4 * ((c + 2) % 4) + 2]];
            const b3 = AES_SBOX[s[4 * ((c + 3) % 4) + 3]];
            if (round < 10) {
                t[c * 4] = (aesMul(b0, 2) ^ aesMul(b1, 3) ^ b2 ^ b3) & 255;
                t[c * 4 + 1] = (b0 ^ aesMul(b1, 2) ^ aesMul(b2, 3) ^ b3) & 255;
                t[c * 4 + 2] = (b0 ^ b1 ^ aesMul(b2, 2) ^ aesMul(b3, 3)) & 255;
                t[c * 4 + 3] = (aesMul(b0, 3) ^ b1 ^ b2 ^ aesMul(b3, 2)) & 255;
            } else {
                t[c * 4] = b0; t[c * 4 + 1] = b1; t[c * 4 + 2] = b2; t[c * 4 + 3] = b3;
            }
        }
        for (let i = 0; i < 16; i++) s[i] = t[i] ^ ((w[round * 4 + (i >> 2)] >>> (24 - (i % 4) * 8)) & 255);
    }
    return s;
}

function aesInvSboxByte(b) {
    // 查表逆 S 盒（懒构建）
    if (!AES_INV_SBOX) {
        AES_INV_SBOX = new Uint8Array(256);
        for (let i = 0; i < 256; i++) AES_INV_SBOX[AES_SBOX[i]] = i;
    }
    return AES_INV_SBOX[b & 255];
}
let AES_INV_SBOX = null;

const AES_MUL2 = (() => {
    const t = new Uint8Array(256);
    for (let i = 0; i < 256; i++) t[i] = ((i << 1) ^ ((i & 0x80) ? 0x1b : 0)) & 255;
    return t;
})();

function gmul(v, m) {
    let r = 0, x = v, k = m;
    while (k) {
        if (k & 1) r ^= x;
        x = AES_MUL2[x];
        k >>= 1;
    }
    return r & 255;
}

/** AES-128 单块解密（InvShiftRows+InvSubBytes+InvMixColumns，CBC 解密用）。 */
export function aes128DecryptBlock(w, block) {
    let s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = block[i] ^ ((w[40 + (i >> 2)] >>> (24 - (i % 4) * 8)) & 255);
    for (let round = 9; round >= 1; round--) {
        // InvShiftRows + InvSubBytes
        const t = new Uint8Array(16);
        for (let c = 0; c < 4; c++) {
            // 行 r 右移 r：目标 t[4*((c+r)%4)+r] = s[4*c+r]
            for (let r = 0; r < 4; r++) t[4 * ((c + r) % 4) + r] = aesInvSboxByte(s[4 * c + r]);
        }
        // AddRoundKey(round)
        for (let i = 0; i < 16; i++) t[i] ^= ((w[round * 4 + (i >> 2)] >>> (24 - (i % 4) * 8)) & 255);
        // InvMixColumns
        s = new Uint8Array(16);
        for (let c = 0; c < 4; c++) {
            const a0 = t[c * 4], a1 = t[c * 4 + 1], a2 = t[c * 4 + 2], a3 = t[c * 4 + 3];
            s[c * 4] = (gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9)) & 255;
            s[c * 4 + 1] = (gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13)) & 255;
            s[c * 4 + 2] = (gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11)) & 255;
            s[c * 4 + 3] = (gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14)) & 255;
        }
    }
    const out = new Uint8Array(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) out[4 * ((c + r) % 4) + r] = aesInvSboxByte(s[4 * c + r]);
    }
    for (let i = 0; i < 16; i++) out[i] ^= ((w[i >> 2] >>> (24 - (i % 4) * 8)) & 255);
    return out;
}

/** AES-128-CBC-NoPadding 加解密。mode='CBC'。 */
export function aesCbc(key, iv, data, encrypt) {
    const w = aes128KeySchedule(key);
    const n = data.length & ~15;
    const out = new Uint8Array(n);
    let prev = new Uint8Array(iv);
    const buf = new Uint8Array(16);
    for (let at = 0; at < n; at += 16) {
        if (encrypt) {
            for (let i = 0; i < 16; i++) buf[i] = data[at + i] ^ prev[i];
            prev = aes128EncryptBlock(w, buf);
            out.set(prev, at);
        } else {
            const dec = aes128DecryptBlock(w, data.subarray(at, at + 16));
            for (let i = 0; i < 16; i++) out[at + i] = dec[i] ^ prev[i];
            prev = new Uint8Array(data.subarray(at, at + 16));
        }
    }
    return out;
}

export function aesCbcEncPad(key, iv, data) {
    return aesCbc(key, iv, pkcs7Pad(data), true);
}

export function aesCbcDecPad(key, iv, data) {
    const dec = aesCbc(key, iv, data, false);
    const pad = dec[dec.length - 1] & 255;
    if (pad < 1 || pad > 16) return dec;
    return dec.subarray(0, dec.length - pad);
}

/**
 * CENC 样本 AES-CTR 解密：counter128 为 128 位 BigInt BE 初值，skip 为首块内偏移。
 * 与输入等长返回。
 */
export function aesCtrDecrypt(key, counter128, skip, data) {
    const w = aes128KeySchedule(key);
    const out = new Uint8Array(data.length);
    let counter = BigInt.asUintN(128, counter128);
    const M = (1n << 128n) - 1n;
    let pos = 0;
    let first = true;
    while (pos < data.length) {
        const cb = new Uint8Array(16);
        let c = counter;
        for (let i = 15; i >= 0; i--) { cb[i] = Number(c & 255n); c >>= 8n; }
        const ks = aes128EncryptBlock(w, cb);
        const start = first ? skip : 0;
        first = false;
        for (let i = start; i < 16 && pos < data.length; i++, pos++) {
            out[pos] = data[pos] ^ ks[i];
        }
        counter = (counter + 1n) & M;
    }
    return out;
}

// ============================ gzip（stored 块，合法 gzip 容器） ============================

const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c;
    }
    return t;
})();

function crc32(data) {
    let c = -1;
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

/**
 * gzip 压缩（stored/无压缩 deflate 块）：65535 字节一个块，BTYPE=00。
 * 服务端 zlib/deflate 均可解，无需实现动态哈夫曼压缩。
 */
export function gzipStore(data) {
    const blocks = Math.max(1, Math.ceil(data.length / 65535)) || 1;
    const out = new Uint8Array(10 + 5 * blocks + data.length + 8);
    let at = 0;
    // gzip 头：magic 1f 8b / CM=8 / FLG=0 / MTIME=0 / XFL=0 / OS=255
    out[at++] = 0x1f; out[at++] = 0x8b; out[at++] = 8; out[at++] = 0;
    out[at++] = 0; out[at++] = 0; out[at++] = 0; out[at++] = 0;
    out[at++] = 0; out[at++] = 255;
    if (data.length === 0) {
        out[at++] = 1; // BFINAL=1 BTYPE=00
        out[at++] = 0; out[at++] = 0; out[at++] = 255; out[at++] = 255; // LEN/NLEN
    } else {
        for (let off = 0; off < data.length; off += 65535) {
            const len = Math.min(65535, data.length - off);
            const last = off + len >= data.length ? 1 : 0;
            out[at++] = last;
            out[at++] = len & 255;
            out[at++] = (len >> 8) & 255;
            out[at++] = (~len) & 255;
            out[at++] = ((~len) >> 8) & 255;
            out.set(data.subarray(off, off + len), at);
            at += len;
        }
    }
    const crc = crc32(data);
    out[at++] = crc & 255; out[at++] = (crc >>> 8) & 255; out[at++] = (crc >>> 16) & 255; out[at++] = (crc >>> 24) & 255;
    out[at++] = data.length & 255; out[at++] = (data.length >>> 8) & 255; out[at++] = (data.length >>> 16) & 255; out[at++] = (data.length >>> 24) & 255;
    return out.subarray(0, at);
}

// ============================ protobuf writer ============================

function pbVarint(out, n) {
    // n 视为无符号 32 位（与蓝本 varint 截断口径一致）
    let v = BigInt.asUintN(32, BigInt(n));
    while (v >= 128n) {
        out.push(Number(v & 127n) | 128);
        v >>= 7n;
    }
    out.push(Number(v));
}

/** 拼接型 proto（蓝本 proto()）：传入已编码字段段。 */
export function protoBytes(...parts) {
    return concatBytes(...parts);
}

/** varint 字段（argus551 口径：非 zigzag）。 */
export function pbFieldVarint(idx, value) {
    const out = [];
    pbVarint(out, idx << 3);
    pbVarint(out, value);
    return new Uint8Array(out);
}

/** sint 字段（medusa 口径：标准 zigzag）。 */
export function pbFieldSint(idx, value) {
    const out = [];
    pbVarint(out, idx << 3);
    const z = (BigInt(value) << 1n) ^ (BigInt(value) >> 63n);
    // zigzag 结果按 64 位无符号 varint 编码（蓝本 value<<1 ^ value>>63 后走 varint）
    let v = BigInt.asUintN(64, z);
    while (v >= 128n) {
        out.push(Number(v & 127n) | 128);
        v >>= 7n;
    }
    out.push(Number(v));
    return new Uint8Array(out);
}

export function pbFieldBytes(idx, body) {
    if (body == null) return new Uint8Array(0);
    const out = [];
    pbVarint(out, (idx << 3) | 2);
    pbVarint(out, body.length);
    return concatBytes(new Uint8Array(out), body);
}

export function pbFieldStr(idx, value) {
    if (value == null || value === '') return new Uint8Array(0);
    return pbFieldBytes(idx, utf8ToBytes(String(value)));
}

export function pbFieldFloat(idx, value) {
    // f32 位模式 LE（蓝本 protoFieldFloat）
    const f = new Float32Array(1);
    f[0] = value;
    const bits = new Int32Array(f.buffer)[0] | 0;
    const out = [];
    pbVarint(out, (idx << 3) | 5);
    return concatBytes(new Uint8Array(out), le32(bits));
}

// ============================ Simon 128/256（72 轮，全 LE，右旋混合） ============================

const Z64 = 0x3dc94c3a046d678bn;
const U64M = (1n << 64n) - 1n;

function rotl64(x, n) {
    const b = BigInt.asUintN(64, x);
    return BigInt.asUintN(64, (b << BigInt(n)) | (b >> BigInt(64 - n)));
}
function rotr64(x, n) {
    const b = BigInt.asUintN(64, x);
    return BigInt.asUintN(64, (b >> BigInt(n)) | (b << BigInt(64 - n)));
}

export function simonKeyExpansion(k4) {
    const key = new Array(72);
    for (let i = 0; i < 4; i++) key[i] = BigInt.asUintN(64, k4[i]);
    for (let i = 4; i < 72; i++) {
        let tmp = rotr64(key[i - 1], 3) ^ key[i - 3];
        tmp = tmp ^ rotr64(tmp, 1);
        const bit = (Z64 >> BigInt((i - 4) % 62)) & 1n;
        key[i] = BigInt.asUintN(64, key[i - 4] ^ (U64M ^ tmp) ^ bit ^ 3n);
    }
    return key;
}

export function simonEncryptBytes(data, ke) {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 16) {
        let a = word64le(data, i);
        let b = word64le(data, i + 8);
        for (let r = 0; r < ke.length; r++) {
            const f = rotl64(b, 1) & rotl64(b, 8);
            const nb = BigInt.asUintN(64, a ^ f ^ rotl64(b, 2) ^ ke[r]);
            a = b;
            b = nb;
        }
        putLe64(out, i, a);
        putLe64(out, i + 8, b);
    }
    return out;
}

// ============================ hashF13 branch0（App 搜索/旧协议签名核） ============================

const IVV1_LIST = [0xc4a78580, 0xb3c0fd39, 0xc58c5686, 0xc9aa3ba7, 0xf5a7adf2, 0x963c2ed1];
const CHOSEN = [
    [101, 5, 7, 6, 3, 2, 1, 0, 5, 4, 3],
    [96, 0, 6, 7, 5, 3, 2, 1, 5, 4, 4],
    [96, 7, 6, 2, 1, 4, 0, 5, 4, 3, 5],
    [99, 3, 6, 2, 4, 5, 1, 0, 0, 7, 6],
    [96, 0, 5, 6, 7, 3, 1, 2, 5, 4, 4],
    [100, 2, 0, 3, 5, 4, 6, 7, 2, 1, 5],
];
const HASH_TABLE = [
    0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be,
    0xb41ad638, 0x34180eb8, 0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51,
    0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288, 0x2c077f0a, 0xda0dcad0,
    0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
    0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6,
    0x736f8650, 0x6560306c, 0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032,
    0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3, 0xe1d0b866, 0xbaa3dcb8,
    0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
    0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2,
    0xab0b3b86, 0x3d5dfb14, 0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1,
    0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
];

function getIv(iv, data) {
    let value = iv | 0;
    for (let i = 0; i < data.length; i++) {
        if ((i & 1) === 0) value = ((value >>> 4) ^ value ^ (value << 6) ^ (data[i] & 255)) | 0;
        else value = (~((value >>> 7) ^ value ^ ((data[i] & 255) | (value << 12)))) | 0;
    }
    return value | 0;
}

export function ivOf(querySm3, bodyMd5, ts) {
    return getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), le32(ts));
}

export function branchOf(query, ts) {
    return (ivOf(sm3(query), ZERO16, ts) & 15) % 3;
}

export function branchOfBody(query, body, ts) {
    const bodyMd5 = body && body.length ? md5Bytes(body) : ZERO16;
    return (ivOf(sm3(query), bodyMd5, ts) & 15) % 3;
}

const ZERO16 = new Uint8Array(16);

function sumMd5(d) {
    let check = 0x20220420 | 0;
    for (let i = 0; i < 12; i++) {
        const temp = ((check >>> ((i & 1) === 0 ? 3 : 5)) ^ check) | 0;
        check = (i & 1) === 0
            ? ((d[i] & 255) ^ (check << 7)) | 0
            : (~((d[i] & 255) | (check << 11))) | 0;
        check = (check ^ temp) | 0;
    }
    return ((check | 4) ^ 0x1000000) | 0;
}

function hashF13Core(querySm3, bodyMd5, ts, ivV1Override, chosenOverride, tailOr) {
    const iv = ivOf(querySm3, bodyMd5, ts);
    const index = (iv & 15) / 3;
    const ivV1 = ivV1Override != null ? ivV1Override : IVV1_LIST[index];
    const chosen = chosenOverride != null ? chosenOverride : CHOSEN[index];
    const count = (ivV1 + ts) | 0;
    const tt = new Int32Array(64);
    for (let i = 0; i < 64; i++) tt[i] = ror32(HASH_TABLE[i] | 0, (count + 1) & 31);
    const shift = (count + 2) & 7;
    const seed = [0xfa, 0x45, 0x61, 0xd7];
    const pad = new Uint8Array(4);
    for (let i = 0; i < 4; i++) pad[i] = (((seed[i] | (seed[i] << 8)) >> shift) & 255);
    const data = concatBytes(querySm3, bodyMd5, le32(ts), pad, hexToBytes('00000000000001a0'));
    const di = new Int32Array(128);
    for (let i = 0; i < 16; i++) di[i] = i32be(data, i * 4);
    for (let i = 0; i < 112; i++) {
        const x = di[i + 1];
        const y = di[i + 14];
        const r1 = rol32(x, 14) ^ rol32(x, 25) ^ (x >>> 3);
        const r2 = rol32(y, 13) ^ rol32(y, 15) ^ (y >>> 10);
        di[16 + i] = (di[i] + di[i + 9] + r1 + r2) | 0;
    }
    let init = [0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f,
        984304912, 3005047866 | 0, 2874125293 | 0, 2152413264 | 0];
    for (let i = 0; i < 8; i++) init[i] = ror32(init[i], count & 31);
    const d = init.slice();
    for (let i = 0; i < chosen[0]; i++) {
        const base = ivV1 + i;
        const n1 = (((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]) | 0;
        const n2 = (rol32(d[chosen[1]], 26) ^ rol32(d[chosen[1]], 21) ^ rol32(d[chosen[1]], 7)) | 0;
        const n4 = (di[base & 127] + n1 + n2 + tt[base & 63] + d[chosen[5]]) | 0;
        const n5 = (rol32(d[chosen[2]], 30) ^ rol32(d[chosen[2]], 19) ^ rol32(d[chosen[2]], 10)) | 0;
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
    return concatBytes(folded, le32((sumMd5(folded) | tailOr) | 0));
}

/** branch0 hashF13（App 搜索 medusa f13）。 */
export function hashF13branch0(querySm3, bodyMd5, ts) {
    return hashF13Core(querySm3, bodyMd5, ts, null, null, 0);
}

/** v5 hashF13：分支必须 (iv&15)==12；ivV1 固定 0x9d4a97c2；尾部校验和 |0x20。 */
export function hashF13v5(querySm3, bodyMd5, ts) {
    const iv = ivOf(querySm3, bodyMd5, ts);
    if ((iv & 15) !== 12) throw new Error('v5 hashF13 branch != 12: ' + (iv & 15));
    return hashF13Core(querySm3, bodyMd5, ts, 0x9d4a97c2 | 0, [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7], 0x20);
}

export function branchOfV5(query, body, ts) {
    const bodyMd5 = body && body.length ? md5Bytes(body) : ZERO16;
    return (ivOf(sm3(query), bodyMd5, ts) & 15) === 12 ? 0 : 1;
}

// ============================ x-gorgon（0x8404 RC4 变体） ============================

function reverseByte(b) {
    b &= 255;
    return (((b & 1) << 7) | ((b & 2) << 5) | ((b & 4) << 3) | ((b & 8) << 1)
        | ((b & 16) >>> 1) | ((b & 32) >>> 3) | ((b & 64) >>> 5) | ((b & 128) >>> 7)) & 255;
}

export function xGorgon(query, body, ts, random) {
    const input = concatBytes(
        md5Bytes(query).subarray(0, 4),
        body && body.length ? md5Bytes(body).subarray(0, 4) : new Uint8Array(4),
        new Uint8Array(4),
        le32(67503104),
        be32(ts),
    );
    const key = [0x4a, 0x40, 0x16, (random >> 8) & 255, 0x47, 0x6c, 0x01, random & 255];
    const s = new Int32Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % 8]) & 255;
        s[i] = s[j]; // 非标准 KSA（无交换），蓝本原样
    }
    const out = new Uint8Array(input.length);
    let i2 = 0;
    j = 0;
    for (let n = 0; n < input.length; n++) {
        i2 += 1;
        const x = s[i2];
        j += x; // 蓝本 j 不回绕，仅取索引时 &255
        const y = s[j & 255];
        s[i2] = y;
        out[n] = (input[n] & 255) ^ s[(y + y) & 255];
    }
    for (let k = 0; k < out.length; k++) {
        const value = ((out[k] >>> 4) | ((out[k] << 4) & 255)) & 255;
        const next = out[k + 1 < out.length ? k + 1 : 0] & 255;
        const reversed = reverseByte((next ^ value) & 255);
        out[k] = (~reversed ^ 20) & 255;
    }
    const head = new Uint8Array([0x84, 0x04, random & 255, (random >> 8) & 255, 0x40, 0x01]);
    return bytesToHex(concatBytes(head, out));
}

// ============================ x-helios（34 轮 ARX，long→BigInt LE） ============================

export function helios(ts, license, aid) {
    license = license || '1588093228';
    aid = aid || '8662';
    const random = (rnd() * 4294967296.0) >>> 0;
    const md5hex = utf8ToBytes(md5Hex(concatBytes(le32(random), utf8ToBytes(aid))));
    const w0 = word64le(md5hex, 0);
    const w1 = word64le(md5hex, 8);
    const queue = [word64le(md5hex, 16), word64le(md5hex, 24)];
    const table = [w0];
    let b0 = w0;
    let b8 = w1;
    for (let i = 0; i < 34; i++) {
        let x8 = BigInt.asUintN(64, rotr64(b8, 8) + b0);
        x8 = BigInt.asUintN(64, x8 ^ BigInt(i));
        queue.push(x8);
        x8 = BigInt.asUintN(64, x8 ^ rotr64(b0, 61));
        table.push(x8);
        b0 = x8;
        b8 = queue.shift();
    }
    const text = utf8ToBytes(ts + '-' + license + '-' + aid);
    const padding = 16 - (text.length % 16);
    const padded = new Uint8Array(text.length + padding).fill(padding);
    padded.set(text, 0);
    const parts = [le32(random)];
    for (let at = 0; at < padded.length; at += 16) {
        let a = word64le(padded, at);
        let b = word64le(padded, at + 8);
        for (let i = 0; i < 34; i++) {
            b = BigInt.asUintN(64, table[i] ^ BigInt.asUintN(64, a + rotr64(b, 8)));
            a = BigInt.asUintN(64, b ^ rotr64(a, 61));
        }
        parts.push(new Uint8Array(8));
        putLe64(parts[parts.length - 1], 0, a);
        parts.push(new Uint8Array(8));
        putLe64(parts[parts.length - 1], 0, b);
    }
    return bytesToB64(concatBytes(...parts));
}

export function heliosV5(ts) {
    return helios(ts, '646637794', '8662');
}

// ============================ x-medusa（旧协议 buildMedusa） ============================

/** 旧协议 AES 变体 sbox（2048 字节，base64 原样照抄蓝本）。 */
const SBOX_B64 = '+n0Ia5xZs0sEXznQOEqRmQBnpiCf9U2Ccybu3xhmgzOAAxn72f6uqqmwUsYL83klTni0NqxdGieeiNu9PGPsSRXBMB/cuFbUbM3KCUPINaPvHvSW0vwOcnuUhNHqRVpiAj/TEoE0K91+5ijypUYTATsh9mE3KSoN7Yyvv51cuyR2D3XkU4nhmI2xmmVwT1RMWKtub4sjxAcRDLrPoKSO2AU9FLLadMPX577Wf95IFj6FkKFVt3dCIsmGUC4X+WQxLJvxbRxEaOPpqJOXyzJX6+Vxaq3AzMfF/WAdoi1Hp+JRaV56zgpBtpWP97mH4DoGEIq1+FvV8LyS/3wvwugbQOwb2r26mJEMsiuDQTRn+wrYdrVGBVlhI3WQhyrjUBVMrLF5667llUcEaPCGPVGLD8qO5LlO8hKCvA7V9+8oJc9bXelqVQLhM76T5/WtnT45JKji+hdX0HoNCDDWuKON/QeaxB5uImSX0h2wv0VmP2zd2yeApxHcpsVS+MC2yFwAc2B7oBkTqsk1SEvTpM2fmfMQREBUfin0Bh+iq6EvPPavhWI2IX9e3yAas7Tm/3KEj2UmlFp36kN4x0rMLBRrxuh0U/zUHM4xcAMYjJY4MonxOl/X+alpt2M3WMI7w3HLnpIBigtNiJu7T21v4P6lSd5WFgntnMEt7oF92XzRLkJbTcGmXepE/UVOG6E/0YnhfS+q26utWcuxzpooyeD2cDlK1/8w9d28VzsRjbLuALbmGlp8+d7EzS6Au7lMpZ+ECMZvQmzwJ+eLOpxR+2chdUExp8ogQyq3v9l68rX4jCwjg0+PYKAEEzcU4wHFY2ZcdIHfWL1okD3SszT0GZMyKdZJrg1L2AeerB4tC0C4crp2EHGo5FYdSP7lwkeR2ocmnR+Ia8CYviUJlzOjhRZef9xuVOn3qcjow3fQgivsAmKKkg4+sA8F8/GWeDiGNhg8JM8KtFPMYWWkx5TVFX5t73kiNRJqjlIGVXtGZFCV4gzt0xcDopuZ6xz8r9Rzafpf9ywev8jh8592gHFIqpStZPuJxmDDMrNN0uBE3V+oscdoIzTJbRJ/t+sVvqnReJOgDJKk10fjisJwqyZBmnmn2BSFj8BvVtCMEbkuPOKdzw7eA11GPs04Qw8zWtkaZWwiO/wwpojqN6K0jY5RnNZA7vn4hPSul+nKCkVnVwQvg1zVxcSCtqORmB9KrJaBbssbCQivGJVJfVTt+hYxOtq4ZvWl8f4QAQZ0zGPffCgl9s6yT4vlvIdpu4YhBwA25wtQWZsc6GJYGWHyvSdeuh3mmUI9DSq13Fsp8C1MU3tqc04/df9LoTUXVXI5INOw/e8C7Hd+5CvbkMEFnnrUUmskEw==';

const V5_SBOX_HEX =
    '53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d' +
    'f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a' +
    '80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d' +
    'd12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912' +
    '38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65' +
    'b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe' +
    '1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8' +
    '94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc' +
    'd759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d' +
    'e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e' +
    '47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28' +
    '8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5' +
    'd09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9' +
    '1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f' +
    'd830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168' +
    '1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e';

export const V5_MAGIC = hexToBytes('2d4b4fca49750d433fb5ae2c226dcc56');
export const V5_LICENSE = '646637794';
export const V5_FIELD21 = 369;
export const V5_SIGN_KEY = hexToBytes(
    'b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d');

/** medusa AES 变体（蓝本 cjs AesV3 1:1；v5=true 时换 v5 表/轮常量/位循环口径）。 */
export class AesV3 {
    constructor(key, khronos, v5) {
        this.v5 = !!v5;
        const wordSize = khronos & 3;
        const boxSrc = this.v5 ? hexToBytes(V5_SBOX_HEX) : b64ToBytes(SBOX_B64);
        this.box = boxSrc.slice(wordSize * 256, (wordSize + 1) * 256);
        const cons = [[1, 0, 2, 3], [1, 3, 0, 2], [0, 1, 3, 2], [1, 0, 2, 3]];
        const cons2 = [[1, 0, 2, 3], [2, 0, 3, 1], [0, 1, 3, 2], [1, 0, 2, 3]];
        const orders = [
            [0, 9, 14, 11, 4, 13, 2, 7, 8, 1, 6, 15, 12, 5, 10, 3],
            [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
            [0, 9, 14, 7, 4, 13, 2, 11, 8, 1, 6, 3, 12, 5, 10, 15],
            [0, 9, 14, 11, 4, 13, 2, 7, 8, 1, 6, 15, 12, 5, 10, 3],
        ];
        const cons5 = [[2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0], [2, 3, 1, 0]];
        const orders5 = [
            [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
            [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
            [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
            [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7],
        ];
        this.con2 = this.v5 ? cons5[wordSize] : cons2[wordSize];
        this.order = this.v5 ? orders5[wordSize] : orders[wordSize];
        const inits5 = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9];
        const inits = [0xca025ddc, 0x823dc546, 0xc9420583, 0xc298225f];
        const init = (this.v5 ? inits5 : inits)[wordSize] | 0;
        this.keys = new Array(48);
        const initial = new Uint8Array(16);
        for (let i = 0; i < 4; i++) initial.set(le32(init), i * 4);
        const expanded = new Uint8Array(48);
        for (let i = 0; i < 16; i++) expanded[i] = (initial[i] ^ key[i]) & 255;
        let rounds = 8;
        for (let i = 4; i < 12; i++) {
            const at = 4 * (i - 1);
            let a = expanded[at] & 255;
            let b = expanded[at + 1] & 255;
            let c = expanded[at + 2] & 255;
            let d = expanded[at + 3] & 255;
            if ((i & 3) === 0) {
                const t = ((init >> (rounds & 24)) ^ this.box[b]) & 255; // 蓝本 int 有符号移位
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
        for (let i = 0; i < 48; i++) this.keys[i] = expanded[i] & 255;
    }

    addCon(rows, base) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] ^= this.keys[(base + i) * 4 + this.con2[j]];
        }
    }

    add(rows, base) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] ^= this.keys[(base + i) * 4 + j];
        }
    }

    sub(rows) {
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = this.box[rows[i][j]] & 255;
        }
        const old = rows.map((r) => r.slice());
        for (let i = 0; i < 4; i++) rows[i] = old[this.con2[i]];
    }

    shift(rows) {
        const b = new Array(16);
        for (let i = 0; i < 16; i++) b[i] = rows[(i / 4) | 0][i % 4];
        for (let i = 0; i < 16; i++) rows[(i / 4) | 0][i % 4] = b[this.order[i]];
    }

    shiftCon(rows) {
        const old = rows.map((r) => r.slice());
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) rows[i][j] = old[i][this.con2[j]];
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
                this.mix(rows);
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

    mix(rows) {
        const xt = (x) => (((x << 1) ^ ((x & 128) ? 0x1b : 0)) & 255);
        for (let i = 0; i < 4; i++) {
            const t = (rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]) & 255;
            const u0 = rows[0][i];
            rows[0][i] ^= t ^ xt(rows[0][i] ^ rows[1][i]);
            rows[1][i] ^= t ^ xt(rows[1][i] ^ rows[2][i]);
            rows[2][i] ^= t ^ xt(rows[2][i] ^ rows[3][i]);
            rows[3][i] ^= t ^ xt(rows[3][i] ^ u0);
        }
    }

    encrypt(source, iv) {
        const plaintext = new Uint8Array(32);
        const xorRange = (src, at, len, k) => {
            const out = new Uint8Array(len);
            for (let i = 0; i < len; i++) out[i] = (src[at + i] & 255) ^ (k[i % k.length] & 255);
            return out;
        };
        if (this.v5) {
            // 蓝图 AesV3.kt v5 wire/compact：{6,5,3,4,2,7,1,0}/{1,7,3,6,2,0,4,5}，通用位循环 1:1
            const wire = [6, 5, 3, 4, 2, 7, 1, 0];
            const compact = [1, 7, 3, 6, 2, 0, 4, 5];
            for (let i = 0; i < 31; i++) {
                for (let j = 0; j < 8; j++) {
                    plaintext[i] = (plaintext[i] & 255)
                        | (((source[i * 8 + j] >>> wire[j]) & 1) << compact[j]);
                }
            }
            plaintext[31] = 1;
            const first = this.block(xorRange(plaintext, 0, 16, iv));
            const second = this.block(xorRange(plaintext, 16, 16, first));
            const key = concatBytes(first, second);
            const out = new Uint8Array(source);
            for (let i = 0; i < 31; i++) {
                for (let j = 0; j < 8; j++) {
                    const at = i * 8 + j;
                    out[at] = ((out[at] & ~(1 << wire[j])) & 255)
                        | (((key[i] >>> compact[j]) & 1) << wire[j]);
                }
            }
            return concatBytes(new Uint8Array([key[31]]), out);
        }
        for (let i = 0; i < 31; i++) {
            const at = i * 8;
            const n0 = (source[at] >> 4) & 2;
            const n1 = n0 | (source[at + 1] & 64);
            const n2 = n1 | ((source[at + 2] >> 2) & 1);
            const n3 = n2 | ((source[at + 3] << 3) & 128);
            const n4 = n3 | ((source[at + 4] >> 1) & 4);
            const n5 = n4 | ((source[at + 5] << 3) & 16);
            const n6 = n5 | ((source[at + 6] << 5) & 32);
            const n7 = n6 | ((source[at + 7] >> 4) & 8);
            plaintext[i] = n7 & 255;
        }
        plaintext[31] = 1;
        const key = new Uint8Array(32);
        let previous = new Uint8Array(iv);
        for (let i = 0; i < 32; i += 16) {
            const x = new Uint8Array(16);
            for (let k = 0; k < 16; k++) x[k] = (plaintext[i + k] ^ previous[k]) & 255;
            const value = this.block(x);
            key.set(value, i);
            previous = value;
        }
        const out = new Uint8Array(source);
        for (let i = 0; i < 31; i++) {
            const at = i * 8;
            const k = key[i] & 255;
            out[at] = (out[at] & 0xdf) | ((k << 4) & 32);
            out[at + 1] = (out[at + 1] & 0xbf) | (k & 64);
            out[at + 2] = (out[at + 2] & 0xfb) | ((k << 2) & 4);
            out[at + 3] = (out[at + 3] & 0xef) | ((k >> 3) & 16);
            out[at + 4] = (out[at + 4] & 0xf7) | ((k + k) & 8);
            out[at + 5] = (out[at + 5] & 0xfd) | ((k >> 3) & 2);
            out[at + 6] = (out[at + 6] & 0xfe) | ((k >> 5) & 1);
            out[at + 7] = (out[at + 7] & 0x7f) | ((k << 4) & 128);
        }
        return concatBytes(new Uint8Array([key[31]]), out);
    }
}

// ============================ medusa 组件（xmxor/keyHash/deviceProto） ============================

const APP_SIGN_KEY = hexToBytes(
    '8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5');

export function xmxor(data, key) {
    const encoded = new Int32Array(data.length);
    for (let i = 0; i < data.length; i++) {
        const at = (i * 4) & 28;
        const d0 = key[at] & 255;
        const d1 = key[at + 1] & 255;
        const v = data[i] & 255;
        let d2 = ((((v << 4) | (v >>> 4)) & 255) + d0) & 511;
        d2 = (~d2) & 255;
        d2 = d2 ^ d1;
        d2 = (((d2 & 255) << 3) | ((d2 & 255) >>> 5)) & 255;
        d2 = (d2 + d1) & 255;
        d2 = (d2 ^ d0) & 255;
        encoded[data.length - i - 1] = (~d2) & 255;
    }
    const last = (encoded[encoded.length - 1] ^ encoded[encoded.length - 2]) & 255;
    const first = encoded[0] & 255;
    encoded[0] = ((~last) + first) & 255;
    encoded[1] = ((encoded[0] ^ encoded[encoded.length - 1] ^ 254) + encoded[1]) & 255;
    encoded[2] = (encoded[2] + ((last - first) ^ (((encoded[1] << 3) | (encoded[1] >>> 5)) & 255) ^ 2)) & 255;
    for (let i = 0; i < encoded.length - 4; i++) {
        const temp = ((((encoded[i + 2] << 3) | ((encoded[i + 2] >>> 5) & 255)) & 255)
            ^ encoded[i + 1] ^ (i + 3)) & 511;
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

export function keyHash(random) {
    const input = concatBytes(APP_SIGN_KEY, le32(random), APP_SIGN_KEY);
    const hash = sm3(input);
    const d1 = (random >> 16) & 255;
    const d2 = (((d1 << 11) | (random >>> 24)) ^ (d1 >> 5) ^ d1) | 0;
    return [hash, le32(~d2)];
}

/** medusa 旧协议 deviceProto（38 字段固定值，蓝本 L2745-2760 原样）。 */
export function deviceProto(deviceId) {
    return protoBytes(
        pbFieldSint(1, 1), pbFieldSint(2, 2), pbFieldStr(3, '8662'),
        pbFieldStr(4, deviceId), pbFieldStr(5, 'Ai6svO3PyrwDOUSmO6ZcResxu'),
        pbFieldStr(6, '!noperm!'), pbFieldSint(7, -888888), pbFieldSint(8, -888888),
        pbFieldSint(9, 3), pbFieldSint(10, -888888), pbFieldStr(11, '!notset!'),
        pbFieldStr(12, 'Asia/Shanghai,8'), pbFieldStr(13, 'zh_CN'), pbFieldSint(14, 4),
        pbFieldFloat(16, 255.24993896484375), pbFieldFloat(17, 35.58599090576172),
        pbFieldFloat(18, 3.467449188232422), pbFieldFloat(19, 3.467449188232422),
        pbFieldFloat(20, 255.1754913330078), pbFieldFloat(21, 42.17544174194336),
        pbFieldStr(22, '16'), pbFieldSint(23, 41), pbFieldSint(24, 36),
        pbFieldSint(25, 1728388016635), pbFieldSint(26, 1728388016635),
        pbFieldSint(27, 1728388016635), pbFieldSint(28, 1728388016637),
        pbFieldSint(29, -1), pbFieldStr(30, '25053RT47C'), pbFieldStr(31, 'Redmi'),
        pbFieldStr(32, '25053RT47C'), pbFieldStr(33, '25053RT47C'), pbFieldStr(34, 'Xiaomi'),
        pbFieldStr(35, 'Redmi'), pbFieldStr(36, 'Redmi'), pbFieldSint(38, 31),
    );
}

const MEDUSA_CMR_JSON = '{"cmr":16777216,"cmr2":16777216,"un_h":1879194040,"vpn":0,'
    + '"kd":0,"fkd":3672518972,"pd":-1872573247,"dyn":"","do":0,"tk":true}';

/** 旧协议 medusa（App 搜索）：url=完整 URL，body=null；deviceId=注册设备号。 */
export function buildMedusa(url, body, khronos, deviceId) {
    const bodyMd5 = body && body.length ? md5Bytes(body) : ZERO16;
    const query = url.substring(url.indexOf('?') + 1);
    const querySm3 = sm3(query);
    const queryBodyTs = hashF13branch0(querySm3, bodyMd5, khronos);
    const nested = protoBytes(pbFieldSint(1, 111), pbFieldSint(2, 10),
        pbFieldSint(3, 694367), pbFieldSint(5, 586952199));
    const messageRand = (rnd() * 4294967296.0) >>> 0;
    const envLaunch = Math.trunc(rnd() * 21) + 100;
    const envPid = Math.trunc(rnd() * 2000) + 10001;
    const env = protoBytes(
        pbFieldSint(1, envLaunch), pbFieldSint(2, 146331399), pbFieldSint(3, 146331396),
        pbFieldSint(5, 7), pbFieldStr(6, 'v04.06.04.03-bugfix'), pbFieldSint(7, envPid),
        pbFieldBytes(12, deviceProto(deviceId)),
        pbFieldBytes(13, protoBytes(pbFieldSint(1, Math.trunc(nowMs() / 1000)),
            pbFieldSint(2, -2), pbFieldSint(4, 200))),
        pbFieldStr(14, '7.1.3.32'));
    const queryHash = sm3(concatBytes(utf8ToBytes(query), bodyMd5, utf8ToBytes('none')));
    const message = protoBytes(
        pbFieldBytes(1, hexToBytes('f7e85ffad7d7dc3bd62ac87057cf6118')),
        pbFieldSint(2, 3),
        pbFieldSint(3, messageRand >>> 0), // 蓝本 & 0xFFFFFFFFL：无符号 32 位参与 zigzag
        pbFieldStr(4, '8662'),
        pbFieldStr(5, deviceId),
        pbFieldStr(6, '1588093228'),
        pbFieldStr(7, '7.1.3.32'),
        pbFieldStr(8, 'v04.06.04-ml-android'),
        pbFieldSint(9, 67503104),
        pbFieldBytes(10, hexToBytes('4001000000000000')),
        pbFieldSint(12, khronos | 0),
        pbFieldBytes(13, queryBodyTs),
        pbFieldBytes(14, querySm3.slice(0, 6)),
        pbFieldBytes(15, nested),
        pbFieldStr(16, 'AXYQOS6n2m60x1fVZHIrH3iol'),
        pbFieldSint(17, khronos | 0),
        pbFieldBytes(19, queryHash),
        pbFieldStr(20, 'none'),
        pbFieldSint(21, 312),
        pbFieldBytes(23, env),
        pbFieldStr(24, MEDUSA_CMR_JSON));
    const random = (rnd() * 4294967296.0) >>> 0;
    const kh = keyHash(random);
    let transformed = concatBytes(hexToBytes('4001000000000000'), xmxor(message, kh[0]));
    for (let i = 0, j = transformed.length - 1; i < j; i++, j--) {
        const t = transformed[i]; transformed[i] = transformed[j]; transformed[j] = t;
    }
    for (let i = 0; i < transformed.length; i++) transformed[i] ^= kh[1][(byteInvert(i)) & 3];
    const check = (((querySm3[0] & 63) << 14) | 0x18000001 | ((queryBodyTs[0] & 63) << 8)) | 0;
    const xmRand = (rnd() * 4294967296.0) >>> 0;
    const packed = concatBytes(new Uint8Array([0x35]),
        le32(xmRand), le32(check), transformed,
        new Uint8Array([(random >>> 16) & 255, (random >>> 24) & 255]));
    const encrypted = new AesV3(hexToBytes('f1593376766ea98d34f31b057a9d5be4'), khronos)
        .encrypt(packed, hexToBytes('1fe109a4125283f418de9e051a969e12'));
    const versionB = hexToBytes('03000000f7e85ffad7d7dc3bd62ac87057cf6118');
    const prefix = new Uint8Array(20);
    for (let i = 0; i < 20; i += 4) {
        const w = (versionB[i] & 255) | ((versionB[i + 1] & 255) << 8)
            | ((versionB[i + 2] & 255) << 16) | ((versionB[i + 3] & 255) << 24);
        prefix.set(le32((w ^ khronos) | 0), i);
    }
    const tail = new Uint8Array([random & 255, (random >> 8) & 255, 0, 1]);
    return bytesToB64(concatBytes(prefix, tail, encrypted));
}

function byteInvert(i) {
    // Java (byte)(~i) 的低 2 位：~i = -i-1；JS (～i)&3 == (i+1) 补码低 2 位
    return (~i) & 255;
}

// ============================ v5 medusa ============================

let V5_PROCESS_NONCE = null;
let V5_PROCESS_STARTED = 0;

function v5ProcessIdentity() {
    if (V5_PROCESS_NONCE == null) {
        V5_PROCESS_NONCE = bytesToB64(randomBytes(18)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
        V5_PROCESS_STARTED = nowMs();
    }
}

export function setV5ProcessIdentity(nonce, started) {
    V5_PROCESS_NONCE = nonce;
    V5_PROCESS_STARTED = started;
}

const MEDUSA_CMR_V5_JSON = '{"cmr":16777216,"cmr2":16777216,"un_h":11,"vpn":0,'
    + '"kd":0,"dyn":"","do":1,"tk":true}';

/**
 * v5 medusa（播放/目录）：url=完整 URL，body=gzip 原字节（或 null），ts=khronos，
 * who=query 参数映射（aid/device_id/version_name/channel/os_version/device_type）。
 */
export function medusaV5(url, body, ts, who) {
    v5ProcessIdentity();
    const queryStr = url.substring(url.indexOf('?') + 1);
    const querySm3 = sm3(utf8ToBytes(queryStr));
    const bodyMd5 = body && body.length ? md5Bytes(body) : new Uint8Array(16);
    const f13 = hashF13v5(querySm3, bodyMd5, ts);
    const flags = new Uint8Array(8);
    const version = who.version_name || '';
    const brand = who.device_brand || 'HONOR';
    const type = who.device_type || '';
    // 2026-12-24 起对齐蓝图 Signer.medusaV5：f21=369，计数块 305/4/694367/1621072674，
    // 设备令牌 f5/f16（'A' + 24 字符 nonce），36 字段 deviceInfo 与完整 env 信封，aid 恒为 8662。
    const nonceToken = (V5_PROCESS_NONCE.length === 25 && V5_PROCESS_NONCE.charAt(0) === 'A')
        ? V5_PROCESS_NONCE
        : 'A' + (V5_PROCESS_NONCE + 'AAAAAAAAAAAAAAAAAAAAAAAA').slice(0, 24);
    const envLaunch = Math.trunc(rnd() * 21) + 100;
    const envPid = Math.trunc(rnd() * 2000) + 10001;
    const deviceInfo = protoBytes(
        pbFieldSint(1, 1), pbFieldSint(2, 2), pbFieldStr(3, '8662'),
        pbFieldStr(4, who.device_id || ''), pbFieldStr(5, nonceToken),
        pbFieldStr(6, '!noperm!'),
        pbFieldSint(7, -888888), pbFieldSint(8, -888888), pbFieldSint(9, 3), pbFieldSint(10, -888888),
        pbFieldStr(11, '!notset!'), pbFieldStr(12, 'Asia/Shanghai,8'), pbFieldStr(13, 'zh_CN'), pbFieldSint(14, 4),
        pbFieldFloat(16, 0), pbFieldFloat(17, 0), pbFieldFloat(18, 0),
        pbFieldFloat(19, 0), pbFieldFloat(20, 0), pbFieldFloat(21, 0),
        pbFieldStr(22, who.os_version || ''), pbFieldSint(23, 41), pbFieldSint(24, 36),
        pbFieldSint(25, V5_PROCESS_STARTED), pbFieldSint(26, V5_PROCESS_STARTED),
        pbFieldSint(27, V5_PROCESS_STARTED), pbFieldSint(28, nowMs()),
        pbFieldSint(29, -1), pbFieldStr(30, type), pbFieldStr(31, brand), pbFieldStr(32, type), pbFieldStr(33, type),
        pbFieldStr(34, brand), pbFieldStr(35, brand), pbFieldStr(36, brand), pbFieldSint(38, 31));
    const env = protoBytes(
        pbFieldSint(1, envLaunch), pbFieldSint(2, 247235599), pbFieldSint(3, 247235596),
        pbFieldSint(5, 7), pbFieldStr(6, 'v04.10.03.04-bugfix'), pbFieldSint(7, envPid),
        pbFieldStr(8, who.channel || ''),
        pbFieldBytes(12, deviceInfo),
        pbFieldBytes(13, protoBytes(pbFieldSint(1, ts), pbFieldSint(2, -2), pbFieldSint(4, 200))),
        pbFieldStr(14, version));
    const nested = protoBytes(pbFieldSint(1, 305), pbFieldSint(2, 4),
        pbFieldSint(3, 694367), pbFieldSint(5, 1621072674));
    const messageRand = Math.trunc(rnd() * 4294967296.0) >>> 0;
    const message = protoBytes(
        pbFieldBytes(1, V5_MAGIC),
        pbFieldSint(2, 5),
        pbFieldSint(3, messageRand),
        pbFieldStr(4, '8662'),
        pbFieldStr(5, who.device_id || ''),
        pbFieldStr(6, V5_LICENSE),
        pbFieldStr(7, version),
        pbFieldStr(8, 'v04.10.03-ml-android'),
        pbFieldSint(9, 0x040a0300),
        pbFieldBytes(10, flags),
        pbFieldSint(12, ts),
        pbFieldBytes(13, f13),
        pbFieldBytes(14, querySm3.slice(0, 6)),
        pbFieldBytes(15, nested),
        pbFieldStr(16, nonceToken),
        pbFieldSint(17, ts),
        pbFieldStr(20, 'none'),
        pbFieldSint(21, V5_FIELD21),
        pbFieldBytes(23, env),
        pbFieldStr(24, MEDUSA_CMR_V5_JSON));
    const nonce = (rnd() * 4294967296.0) >>> 0;
    const hash = sm3(concatBytes(V5_SIGN_KEY, le32(nonce), V5_SIGN_KEY));
    const high = (nonce >>> 16) & 255;
    const seedV = ~(((high << 11) | (nonce >>> 24)) ^ (high >>> 5) ^ high);
    const seed = le32(seedV);
    let transformed = concatBytes(flags, xmxor(message, hash));
    for (let i = 0, j = transformed.length - 1; i < j; i++, j--) {
        const t = transformed[i]; transformed[i] = transformed[j]; transformed[j] = t;
    }
    for (let i = 0; i < transformed.length; i++) transformed[i] ^= seed[byteInvert(i) & 3];
    const check = (0x18000001 | ((querySm3[0] & 63) << 14) | ((f13[0] & 63) << 8)) | 0;
    const xmRand = (rnd() * 4294967296.0) >>> 0;
    const packed = concatBytes(new Uint8Array([0xca]),
        le32(xmRand), le32(check), transformed,
        new Uint8Array([(nonce >>> 16) & 255, (nonce >>> 24) & 255]));
    const encrypted = new AesV3(md5Bytes(V5_SIGN_KEY.slice(0, 16)), ts, true)
        .encrypt(packed, md5Bytes(V5_SIGN_KEY.slice(16, 32)));
    const prefix = concatBytes(le32(5), V5_MAGIC);
    const tsLe = le32(ts);
    for (let i = 0; i < prefix.length; i++) prefix[i] ^= tsLe[i & 3];
    const tail = new Uint8Array([nonce & 255, (nonce >>> 8) & 255, 0, 1]);
    return bytesToB64(concatBytes(prefix, tail, encrypted));
}

// ============================ argus 551（播放真签名/兜底形态） ============================

const PLAYER_SIGN_KEY = hexToBytes(
    'fc78e0a9657a0c748ce51559903ccf03510e51d3cff232d71343e88a321c5304');
const PLAYER_AES_KEY = hexToBytes('d31e3718288a1027baab59f146a09a9c');
const PLAYER_AES_IV = hexToBytes('ea180a0336ed352fcd24e4d50018ae54');
const PLAYER_MAGIC8 = new Uint8Array([0xf2, 0xf7, 0xfc, 0xff, 0xf2, 0xf7, 0xfc, 0xff]);
const PLAYER_TAIL9 = new Uint8Array([0xea, 0xfb, 0x2c, 0xfe, 0x85, 0x68, 0x51, 0x91, 0x54]);
export const PLAYER_LICENSE_ID = 1611921764;

/**
 * x-argus 551：bean → pkcs7 → Simon → MAGIC8 框架 → pkcs7 → AES-CBC → f2 81 前缀 → b64。
 * query/stub/ts/aid/deviceId 与最终 URL 强绑定（上游校验真伪）。
 */
export function playerArgus(query, stubHex, ts, aid, deviceId) {
    const pb = [];
    const put = (...parts) => { for (const p of parts) pb.push(p); };
    put(pbFieldVarint(1, 1077940818));
    put(pbFieldVarint(2, 2));
    put(pbFieldVarint(3, ((rnd() * 4294967296.0) >>> 0)));
    put(pbFieldBytes(4, utf8ToBytes(String(aid || '8662'))));
    put(pbFieldBytes(5, utf8ToBytes(deviceId == null ? '' : deviceId)));
    put(pbFieldBytes(6, utf8ToBytes(String(PLAYER_LICENSE_ID))));
    const vn = queryParamValue(query, 'version_name');
    put(pbFieldBytes(7, utf8ToBytes(vn == null ? '' : vn)));
    put(pbFieldBytes(8, utf8ToBytes('v04.04.05-ov-android')));
    put(pbFieldVarint(9, 134744640));
    put(pbFieldBytes(10, new Uint8Array(8)));
    put(pbFieldVarint(11, 0));
    put(pbFieldVarint(12, (ts * 2) >>> 0));
    const stubSrc = stubHex ? hexToBytes(stubHex) : ZERO16;
    put(pbFieldBytes(13, sm3(stubSrc).slice(0, 6)));
    put(pbFieldBytes(14, sm3(utf8ToBytes(query == null ? '' : query)).slice(0, 6)));
    const n15 = protoBytes(pbFieldVarint(1, 1), pbFieldVarint(2, 1), pbFieldVarint(3, 1),
        pbFieldVarint(7, 0xC792ECCC));
    put(pbFieldBytes(15, n15));
    put(pbFieldBytes(16, new Uint8Array(0))); // installId 固定空串
    put(pbFieldStr(20, 'none'));
    put(pbFieldVarint(21, 738));
    const n23 = protoBytes(pbFieldBytes(1, utf8ToBytes('NX551J')), pbFieldVarint(2, 8196),
        pbFieldVarint(4, 0x80E0D800));
    put(pbFieldBytes(23, n23));
    put(pbFieldVarint(25, 2));

    const bean = concatBytes(...pb);
    const ke = simonKeyExpansion([word64le(PLAYER_SIGN_KEY, 0), word64le(PLAYER_SIGN_KEY, 8),
        word64le(PLAYER_SIGN_KEY, 16), word64le(PLAYER_SIGN_KEY, 24)]);
    const encPb = simonEncryptBytes(pkcs7Pad(bean), ke);
    const un = concatBytes(PLAYER_MAGIC8, encPb, PLAYER_TAIL9);
    const buf = new Uint8Array(un.length);
    buf.set(PLAYER_MAGIC8, 0);
    for (let i = 8; i < un.length; i++) buf[i] = (un[i] & 255) ^ (PLAYER_MAGIC8[i % 8] & 255);
    for (let i = 0, j = buf.length - 1; i < j; i++, j--) {
        const t = buf[i]; buf[i] = buf[j]; buf[j] = t;
    }
    const framed = new Uint8Array(buf.length + 2);
    framed.set(buf);
    framed[buf.length] = 0x61; // 'a'
    framed[buf.length + 1] = 0x6f; // 'o'
    const encrypted = aesCbc(PLAYER_AES_KEY, PLAYER_AES_IV, pkcs7Pad(framed), true);
    return bytesToB64(concatBytes(new Uint8Array([0xf2, 0x81]), encrypted));
}

/** x-ladon（播放真签名）：data=pkcs7("ts-license-aid")，key=md5(rnd4+aid) ascii，34 轮 ARX。 */
export function playerLadon(ts, license, aid) {
    license = String(license || PLAYER_LICENSE_ID);
    aid = aid || '8662';
    const salt = randomBytes(4);
    const ascii = utf8ToBytes(md5Hex(concatBytes(salt, utf8ToBytes(aid))));
    const queue = [word64le(ascii, 16), word64le(ascii, 24)];
    let left = word64le(ascii, 0);
    let right = word64le(ascii, 8);
    const keys = new Array(34);
    for (let i = 0; i < 34; i++) {
        keys[i] = left;
        const next = BigInt.asUintN(64, (rotr64(right, 8) + left) ^ BigInt(i));
        queue.push(next);
        left = BigInt.asUintN(64, next ^ rotl64(left, 3));
        right = queue.shift();
    }
    const data = pkcs7Pad(utf8ToBytes(ts + '-' + license + '-' + aid));
    const parts = [salt];
    for (let at = 0; at < data.length; at += 16) {
        let a = word64le(data, at);
        let b = word64le(data, at + 8);
        for (let i = 0; i < 34; i++) {
            b = BigInt.asUintN(64, keys[i] ^ BigInt.asUintN(64, a + rotr64(b, 8)));
            a = BigInt.asUintN(64, b ^ rotl64(a, 3));
        }
        const o = new Uint8Array(16);
        putLe64(o, 0, a);
        putLe64(o, 8, b);
        parts.push(o);
    }
    return bytesToB64(concatBytes(...parts));
}

// ============================ spade 解密（播放地址/密钥） ============================

export const SPADE_CONST_HEX =
    '4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f'
    + '49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58';

/** 播放地址信封解密：raw=b64(main_url)，SHA512(SHA512(seed)||SPADE) → AES-128-CBC-NoPadding。 */
export function decryptUrl(value, seed) {
    const raw = b64ToBytes(value);
    if (raw.length < 20 || (raw[0] & 255) !== 0xa8 || (raw[2] & 255) !== 1 || (raw[3] & 255) !== 0) {
        throw new Error('unsupported url envelope');
    }
    const h = sha512Bytes(concatBytes(sha512Bytes(seed), hexToBytes(SPADE_CONST_HEX)));
    const n = Math.floor((raw.length - 4) / 16) * 16;
    const plain = aesCbc(h.slice(0, 16), h.slice(16, 32), raw.slice(4, 4 + n), false);
    let end = plain.length;
    const padding = plain[end - 1] & 255;
    if (padding >= 1 && padding <= 16 && padding <= end) end -= padding;
    while (end > 0 && (plain[end - 1] & 255) === 0) end--;
    return bytesToUtf8(plain.slice(0, end));
}

/** spade_a → 16 字节 CENC 密钥（蓝本 MediaCrypto.deriveKey 位翻转链）。 */
export function deriveKey(value) {
    const raw = b64ToBytes(value);
    if (raw.length < 3) throw new Error('key too short');
    const u = (b) => b & 255;
    const length = Math.min(raw.length - (u(raw[0]) ^ u(raw[1]) ^ u(raw[2])) + 47, raw.length - 1);
    if (length < 33) throw new Error('key length ' + length);
    const work = raw.slice(1, 1 + length);
    let a = 85, b = 246;
    for (let i = 0; i < work.length; i++) {
        const old = u(work[i]);
        const previous = (i & 1) !== 0 ? a : b;
        if ((i & 1) !== 0) a = old;
        else b = old;
        work[i] = (-21 - bitCount32(i) + (previous ^ old)) & 255;
    }
    const key = hexToBytes(bytesToUtf8(work.slice(1, 33)));
    if (key.length !== 16) throw new Error('derived key size ' + key.length);
    return key;
}

// ============================ 设备注册 ttEncrypt ============================

const REG_MAGIC = new Uint8Array([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]);

/** MAGIC || rnd[32] || AES-128-CBC(SHA512(SHA512(rnd)+KDF_SALT), PKCS7(SHA512(data)||data))。 */
export function ttEncrypt(data) {
    const rndBytes = randomBytes(32);
    const derived = sha512Bytes(concatBytes(sha512Bytes(rndBytes), hexToBytes(SPADE_CONST_HEX)));
    const body = concatBytes(sha512Bytes(data), data);
    const padding = 16 - (body.length % 16);
    const padded = new Uint8Array(body.length + padding);
    padded.set(body);
    padded.fill(padding, body.length);
    return concatBytes(REG_MAGIC, rndBytes,
        aesCbc(derived.slice(0, 16), derived.slice(16, 32), padded, true));
}

// ============================ 弹幕签名（dm* 系列） ============================

const DM_ARGUS_SECRET = 'ac1adaae95a7af94a5114ab3b3a97dd80050aa0a39314c40528caec95256c28c';

/** proto 编码：Number/BigInt→varint，其余→length-delimited utf8（tsukiyo 1:1）。 */
export function dmProto(fields) {
    const pushVarint = (n) => {
        let v = BigInt.asUintN(64, BigInt(n));
        while (v > 127n) { out.push(Number(v & 127n) | 128); v >>= 7n; }
        out.push(Number(v));
    };
    const out = [];
    for (const tag of Object.keys(fields)) {
        const t = parseInt(tag, 10);
        const value = fields[tag];
        if (typeof value === 'number' || typeof value === 'bigint') {
            pushVarint(t << 3);
            pushVarint(typeof value === 'bigint' ? value : BigInt(Math.trunc(value)));
        } else {
            const bytes = value instanceof Uint8Array ? value : utf8ToBytes(String(value));
            pushVarint((t << 3) | 2);
            pushVarint(bytes.length);
            for (const b of bytes) out.push(b);
        }
    }
    return new Uint8Array(out);
}

/** gorgon 种子 20 字节：md5(query)[0:4]+stub[0:4]+cookieMd5[0:4]+00010704+BE32(ts)。 */
export function dmGorgonSeed(query, stub, cookie, ts) {
    const body = /^[0-9a-f]{32}$/i.test(stub) ? hexToBytes(stub.substring(0, 8)) : new Uint8Array(4);
    const ck = cookie ? md5Bytes(cookie).slice(0, 4) : new Uint8Array(4);
    return concatBytes(md5Bytes(query).slice(0, 4), body, ck,
        hexToBytes('00010704'), be32(ts | 0));
}

/** X-Gorgon 0x8404 RC4 变体（金标逐字节校验口径）。 */
export function dmGorgon(seed, first, second, parameter) {
    const input = seed.slice();
    const key = [0x4a, parameter & 255, 0x16, second, 0x47, 0x6c, (parameter >>> 8) & 255, first & 255];
    const box = new Int32Array(256);
    for (let i = 0; i < 256; i++) box[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + box[i] + key[i % 8]) & 255;
        box[i] = box[j];
    }
    j = 0;
    for (let n = 0; n < input.length; n++) {
        const i = (n + 1) & 255;
        j = (j + box[i]) & 255;
        box[i] = box[j];
        input[n] = (input[n] & 255) ^ box[(box[i] + box[j]) & 255];
    }
    const lengthMask = (~input.length) & 255;
    for (let i = 0; i < input.length; i++) {
        const v = input[i] & 255;
        const swapped = ((v << 4) | (v >>> 4)) & 255;
        const next = input[(i + 1) % input.length] & 255;
        const reversed = reverseByte((swapped ^ next) & 255);
        input[i] = (reversed ^ lengthMask) & 255;
    }
    const head = new Uint8Array([0x84, 4, first & 255, second & 255, parameter & 255, (parameter >>> 8) & 255]);
    return bytesToHex(concatBytes(head, input));
}

/** X-Ladon（simon 34 轮 + md5(salt|8662) ascii 密钥；明文 ts-1611921764-3019）。 */
export function dmLadon(ts, salt) {
    const ascii = utf8ToBytes(bytesToHex(md5Bytes(concatBytes(salt, utf8ToBytes('8662')))));
    const queue = [word64le(ascii, 16), word64le(ascii, 24)];
    let left = word64le(ascii, 0);
    let right = word64le(ascii, 8);
    const keys = new Array(34);
    for (let i = 0; i < 34; i++) {
        keys[i] = left;
        const next = BigInt.asUintN(64, (rotr64(right, 8) + left) ^ BigInt(i));
        queue.push(next);
        left = BigInt.asUintN(64, next ^ rotl64(left, 3));
        right = queue.shift();
    }
    const data = pkcs7Pad(utf8ToBytes(ts + '-1611921764-3019'));
    const parts = [salt];
    for (let at = 0; at < data.length; at += 16) {
        let a = word64le(data, at);
        let b = word64le(data, at + 8);
        for (let i = 0; i < 34; i++) {
            b = BigInt.asUintN(64, keys[i] ^ BigInt.asUintN(64, a + rotr64(b, 8)));
            a = BigInt.asUintN(64, b ^ rotl64(a, 3));
        }
        const o = new Uint8Array(16);
        putLe64(o, 0, a);
        putLe64(o, 8, b);
        parts.push(o);
    }
    return bytesToB64(concatBytes(...parts));
}

/** X-Argus（sm3 派生 simon 密钥 + AES-CBC-PKCS5 外层；金标校验口径）。 */
export function dmArgus(query, stub, ts, argusRandom, signCount) {
    const bodyInput = /^[0-9a-f]{32}$/i.test(stub) ? hexToBytes(stub) : new Uint8Array(16);
    const nested = dmProto({ 1: signCount, 2: 1388734, 3: 1388734, 4: 1388734 });
    const message = dmProto({
        1: 0x40401252,
        2: 2,
        3: argusRandom,
        4: '3019',
        6: '1611921764',
        7: '6.8.1.32',
        8: 'v04.07.01-ml-android',
        9: 135135744,
        10: new Uint8Array(8),
        12: BigInt(ts) * 2n,
        13: sm3(bodyInput).slice(0, 6),
        14: sm3(utf8ToBytes(query)).slice(0, 6),
        15: nested,
        20: 'none',
        21: 738,
    });
    const secret = hexToBytes(DM_ARGUS_SECRET);
    const derived = sm3(concatBytes(secret, hexToBytes('3ccc567b'), secret));
    const ke = simonKeyExpansion([word64le(derived, 0), word64le(derived, 8),
        word64le(derived, 16), word64le(derived, 24)]);
    const enc = simonEncryptBytes(pkcs7Pad(message), ke);
    const mask = hexToBytes('d04ffdffd04ffdff');
    const scrambled = new Uint8Array(enc.length);
    for (let i = 0; i < enc.length; i++) scrambled[i] = (enc[i] & 255) ^ (mask[i % 8] & 255);
    const maskScrambled = concatBytes(mask, scrambled);
    const reversed = new Uint8Array(maskScrambled.length);
    for (let i = 0; i < maskScrambled.length; i++) reversed[i] = maskScrambled[maskScrambled.length - 1 - i];
    const container = concatBytes(hexToBytes('a6e783ee7001100918'), reversed, hexToBytes('567b'));
    const key = md5Bytes(secret.slice(0, 16));
    const iv = md5Bytes(secret.slice(16, 32));
    return bytesToB64(concatBytes(hexToBytes('3ccc'), aesCbcEncPad(key, iv, container)));
}

// ============================ 导出 ============================

export default {
    setRandSource, setClock, rnd, nowMs,
    bytesToHex, hexToBytes, bytesToB64, b64ToBytes,
    utf8ToBytes, bytesToUtf8, concatBytes, randomBytes, uuid4, pkcs7Pad,
    rol32, ror32, le32, be32, i32be, i32le, word64le, le64, putLe64, bitCount32,
    pyEnc, pyEncodeQuery, enc, queryParamValue,
    md5Bytes, md5Hex, md5HexUpper, sha512Bytes, sm3,
    aes128KeySchedule, aes128EncryptBlock, aes128DecryptBlock,
    aesCbc, aesCbcEncPad, aesCbcDecPad, aesCtrDecrypt, gzipStore,
    pbFieldVarint, pbFieldSint, pbFieldBytes, pbFieldStr, pbFieldFloat, protoBytes,
    simonKeyExpansion, simonEncryptBytes,
    ivOf, branchOf, branchOfBody, hashF13branch0, hashF13v5, branchOfV5,
    xGorgon, helios, heliosV5, buildMedusa, medusaV5,
    playerArgus, playerLadon, PLAYER_LICENSE_ID,
    SPADE_CONST_HEX, decryptUrl, deriveKey, ttEncrypt,
    dmProto, dmGorgonSeed, dmGorgon, dmLadon, dmArgus,
    V5_MAGIC, V5_LICENSE, V5_FIELD21, V5_SIGN_KEY,
};
