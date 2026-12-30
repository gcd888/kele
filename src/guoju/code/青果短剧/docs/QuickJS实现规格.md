# 青果短剧 QuickJS 接口源 — 实现规格（逆向沉淀）

> 算法蓝本：`code/demo/青果短剧/src/com/github/catvod/spider/Qingguoduanju.java`（真机验证版）
> 参考：`E:\HelloWorld\project\guoju\case\hongguoTV-tsukiyo`（server/vendor/hongguo.cjs、kotlin-tv Signer/V5Constants/AesV3）
> 本文档 = QuickJS 版唯一实现依据；全部代码从零编写，不 import 任何共享 lib。
> 金标：`code/demo/青果短剧/test/golden.json`（种子随机数 + 固定时钟，搜索签名头逐字节断言）。

---

## 0. 运行时契约（gjc_engine QuickJsSpiderEngine）

- 模块为 ESM，`export default { init, home, homeVod, category, detail, search, play, proxy }`。
- `init/home` 同步无 IO；其余 async。`req` 恒返回 Promise，全部调用点 `await`。
- 宿主注入：`req(url, opts)` / `local.get(key,sub)` `local.set(key,sub,val)` `local.delete(key,sub)` / `getProxy(true)` / `console.log`。
- `req` opts：`method`(小写)、`headers`、`bodyB64`(二进制 body=base64)、`postType`、`timeout`、`buffer:2`(响应二进制, content=base64)、`headers` 含 Content-Type 时才发 body（必须兜底设置）。
- 响应：`res.content`（文本或 base64）、`res.headers`。
- proxy 返回 `[status, contentType, body, headers, isBinary?]`；body 二进制时给 base64 且第 5 位=1。
- 壳把 `vod_play_url` 的分集 id 原样传给 `play(flag,id)` → 必须纯数字 vid。
- 引擎 45s 中断预算：`play()` 内 `await stream()` 完成取流；proxy 首窗用窗口缓存+预取（西红柿真机教训：懒取流首窗 18-23s 必超时）。
- `getProxy(true)` 返回带 `?do=js` 的壳代理基址，剥掉后拼 `?do=play|danmu&siteKey=...&vid=...`。

## 1. 模块划分（全部从零写）

| 文件 | 内容 |
|---|---|
| `qg_sign.js` | 字节工具、utf8、base64、MD5/SHA512/SM3、AES(CBC/CTR)、gzip(stored)、protobuf(writer)、签名全家桶（branch0/v5/argus551/ladon/dm弹幕四件套）、ttEncrypt、decryptUrl/deriveKey |
| `qingguoduanju.js` | Spider 入口、设备注册/持久化、Web SSR 解析、App 搜索、App 目录、取流形态轮换、CENC(moov/tenc/trun/saiz/saio)分段解密代理、弹幕 |

## 2. 端点与 UA 常量

```
SITE          = https://hongguoduanju.com
H5_ALBUM_URL  = https://novelquickapp.com/hongguo/ug/pages/video-album-share
SEARCH_API    = https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v   (App搜索)
REG_URL       = https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1
V5_CURRENT    = https://reading.snssdk.com/novel/player/video_model/v1/      (POST 单集 current-v5)
V5_PRELOAD    = https://reading.snssdk.com/novel/player/multi_video_model/preload/v1  (POST preload-v5)
V5_VIDEO_TAB  = https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1  (GET get-v5)
VIDEO_TAB_URL = https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/ (GET get-argus)
V1_URL        = https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/v1/  (POST v1-argus)
V5_DIRECTORY  = https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/ (GET 详情分集)
DM_HOST       = https://api5-normal-sinfonlineb.fqnovel.com  (弹幕 /novel/commentapi/comment/list/{vid}/v1/)

APP_UA    = com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)
VIDEO_UA  = com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)
PLAYER_UA = com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)
V5_UA     = com.phoenix.read/74532 (Linux; U; Android 12; zh_CN_#Hans; PGT-AN10; Build/V417IR;tt-ok/3.12.13.20)
H5_UA     = Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36
DM_UA     = 同 VIDEO_UA
REG_UA    = 同 VIDEO_UA（text() 默认 UA 即 VIDEO_UA + Accept-Language: zh-CN,zh;q=0.9）
```

## 3. 基础工具规格

- 字节：`hexToBytes/bytesToHex/bytesToB64/b64ToBytes(b64url兼容)/concatBytes/randomBytes`。
- utf8 手写（QuickJS 不保证 TextEncoder）：`utf8ToBytes/bytesToUtf8`。
- 32 位整型：`rol32/ror32`、`le32/be32/i32be`；64 位用 BigInt：`le64/putLe64/word64le`；128 位 BigInt BE 计数器。
- **gzip（压缩）**：实现 gzip 容器 + **stored（无压缩）deflate 块**（xcompress 免实现全 deflate；gzip 规范允许 stored，服务端 zlib 可解）。CRC32 查表实现。用于设备注册 body 与播放 body（`Content-Encoding: gzip`）。
- URL 编码双口径：
  - `enc()`：java URLEncoder 语义（空格→%20、保留 ~）
  - `pythonUrlEncode(map)`：签名专用（保留 A-Za-z0-9-_.~*，其余 %XX 大写）；**签名与 URL 必须同一份字节**。

## 4. 哈希与 AES

- MD5：标准实现（x-ss-stub、gorgon、ladon key 派生）。
- SHA512：标准实现（decryptUrl、ttEncrypt）。
- SM3：按 Java sm3() 逐行（IV/T/P1/P0/64 轮）。自检向量 `sm3("abc")=66c7f0f4a2f5...`（golden.sm3abc）。
- AES-128：查表法 keySchedule(44 words) + EncryptBlock（CENC CTR 用）；CBC 用块级 ECB 核拼（enc/dec NoPadding + PKCS7 封装）。

## 5. 搜索签名栈（branch0，App 搜索专用）

输入：query（pythonUrlEncode 产物）、body=null(搜索 GET)、ts=khronos。

1. `querySm3 = sm3(query)`；`bodyMd5 = body?md5(body):16字节0`（占位=16 字节零，**不是空**）。
2. `getIv(iv,data)`：奇偶交替两种混淆步（见 Java L2487）。
3. `ivOf = getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), le32(ts))`。
4. `branchOf = (ivOf & 15) % 3`；**抖动 `_rticket` = now+offset (0..127) 凑 branch==0**，query 里的 `ts`=秒 与 `_rticket`=毫秒(ticket)。
5. `hashF13branch0`：IVV1_LIST[(iv&15)/3] + CHOSEN 表 + HASH_TABLE(64 项 ror32(t, count+1))；seed pad、128×int 展开循环、init ror、56/96/100/101 轮主循环（d 数组 unshift/pop）、ret=fold16+le32(sumMd5)。
6. 头：`x-ladon/x-argus = base64(be32(ts))/base64(le32(ts))`（占位）、`x-gorgon = xGorgon(query,null,ts,random<65536)`（RC4 变体：key={0x4a,0x40,0x16,rand>>8,0x47,0x6c,0x01,rand&255} 非交换 KSA + 扭转循环，头 `8404 rand.lo rand.hi 40 01`）、`x-helios = helios(ts,"1588093228","8662")`（34 轮 ARX 表驱动，md5(le32(rand)+"8662") 派生，明文 ts-license-aid PKCS7，前缀 le32(rand)）、`x-medusa = buildMedusa(url,null,ts,deviceId)`。
7. 其余头：x-ss-req-ticket/x-tt-request-tag:t=0;n=0/sdk-version:2/passport-sdk-version:50561/x-xs-from-web:0/x-khronos/x-tt-dt:空 + APP_UA。
8. buildMedusa：message proto（f1=f7e85ffa...、f2=3、f4="8662"、f5=deviceId、f6="1588093228"、f7="7.1.3.32"、f8="v04.06.04-ml-android"、f9=67503104、f10=4001000000000000、f12=ts、f13=hashF13branch0、f14=sm3(query)[0:6]、f15=nested{1:111,2:10,3:694367,5:586952199}、f16="AXYQOS6n2m60x1fVZHIrH3iol"、f17=ts、f19=sm3(query+md5(body)+"none")、f20="none"、f21=312、f23=env(f6"v04.06.04.03-bugfix"/f7=pid 10001+rand2000/f1=launch 100+rand21/f12=deviceProto/f13={now,-2,200}/f14"7.1.3.32")、f24=cmr JSON）、xmxor(APP_SIGN_KEY 派生)、反转、le32(~d2) 逐字节 xor、packed=0x35+le32(xmRand)+le32(check)+transformed+2 字节、AesV3(key=f1593376...,iv=1fe109a4...) 加密、prefix=versionB(03000000+f1magic) 逐 4 字节 le32(w^ts)、tail={rand.lo,rand.hi,0,1} → base64。
   - **protoFieldSint 用 zigzag**；float 字段(16-21) = le32(float bits)；deviceProto 38 字段固定值（Java L2745-2760 原样）。
   - APP_SIGN_KEY = 8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5
   - AesV3(旧)：SBOX=Base64 大常量（Java L2805），wordSize=khronos&3，inits={0xca025ddc,...}，8 轮 keyExpansion+3 轮 block（addCon/sub/shift/shiftCon/aesMix 顺序见 L2892-2948），通用 31×8 位循环 wire/compact 旧口径（L2975-3010）。

## 6. v5 播放签名栈（current-v5/preload-v5/get-v5/directory 共用）

常量：
```
V5_MAGIC    = 2d4b4fca49750d433fb5ae2c226dcc56
V5_LICENSE  = "646637794"
V5_FIELD21  = 312   （377 判无效签名 → 200/0B）
V5_SIGN_KEY = b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d
V5_SBOX     = 2048 字节 hex（Java L170-186；wordSize=ts&3 段选 256）
V5_PROCESS_NONCE = base64url(randomBytes(18)) 去 '='   （进程内固定）
V5_PROCESS_STARTED = 启动毫秒                       （进程内固定）
```

- `hashF13v5`：分支必须 `(ivOf&15)==12`；ivV1=0x9d4a97c2 固定；chosen={96,1,3,4,0,6,5,2,0,7,7}；tt[i]=ror32(HASH_TABLE[i],(count+1)&255)；sumMd5 后 `|0x20`。
- `branchOfV5(q,body,ts)`：==12 ? 0 : 1；**抖动 offset 0..1023**。
- `heliosV5(ts)` = helios(ts,"646637794","8662")。
- `medusaV5(url,body,ts,values)`：message f1=V5_MAGIC/f2=5/f4=aid("8662")/f5=device_id/f6=V5_LICENSE/f7=version_name(7.4.5.32)/f8="v04.10.03-ml-android"/f9=0x040a0300/f10=8字节0/f13=hashF13v5/f15=nested{1,1,1,5:1}/f21=V5_FIELD21/f23=env(f6="v04.10.03.04-bugfix"/f8=channel/f12=deviceInfo{1:1,2:2,3:aid,4:device_id,5:V5_PROCESS_NONCE,6:!noperm!,12:"Asia/Shanghai,8",13:"zh_CN",22:os_version,25:V5_PROCESS_STARTED,30/32:device_type,31/34:"HONOR"}/f14=version)/f24=cmr2 JSON；nonce 派生 hash=sm3(V5_SIGN_KEY||le32(nonce)||V5_SIGN_KEY)，seed=le32(~(((high<<11)|(nonce>>>24))^(high>>>5)^high))，check=0x18000001|sm3[0]&63<<14|f13[0]&63<<8，packed 首字节 0xca；外层 AES 密钥 = md5(V5_SIGN_KEY[0:16]) / iv = md5(V5_SIGN_KEY[16:32])，AesV3 v5 分支（inits5={0xbbb5de72,0xd4638d5b,0x92a5f73b,0x89f8a1c9}、cons5/orders5 表、wire={6,5,3,4,2,7,1,0} compact={1,7,3,6,2,0,4,5}）；prefix=le32(5)||V5_MAGIC ^ le32(ts)。
- 头三件套仅 `x-khronos/x-helios/x-medusa`；POST 时加 Content-Type: application/json; charset=utf-8 + x-ss-stub=md5(gzip body) 大写。
- 播放参数集见 §8 形态表；x-ss-stub 参与分支（POST 用 gzip 后 body 的 MD5）。

## 7. 旧 Argus 播放签名（get-argus/v1-argus 兜底形态）

- argus551：bean（f1=1077940818/f2=2/f3=rand/f4="8662"/f5=deviceId/f6="1611921764"/f7=version_name/f8="v04.04.05-ov-android"/f9=134744640/f10=8零/f11=0/f12=ts*2/f13=sm3(stub或16零)[0:6]/f14=sm3(query)[0:6]/f15={1,1,1,7:0xC792ECCC}/f16=""/f20=none/f21=738/f23={NX551J,8196,4:0x80E0D800}/f25=2）→ pkcs7 → Simon128/256(72轮, key=fc78e0a9...) → MAGIC8 xor + 反转 + "ao" → pkcs7 → AES-CBC(d31e3718...,ea180a03...) → f2 81 前缀 → b64。
  - **Simon keyExpansion 两处混合均为右旋**（ror 3 / ror 1；误抄左旋整包报废）。
  - Z 常量 0x3DC94C3A046D678B；x-ladon(播放真签名)=ladon(ts,1611921764,"8662",rand4)：data=pkcs7("ts-licenseId-8662")，34 轮 ARX（b=k^(a+ror(b,8)); a=b^rol(a,3)），key=md5hex ascii(rnd4+"8662")，输出 rand4+blocks。
- 头：x-ss-req-ticket/x-khronos/x-ladon(真)/x-argus(真)+stub(POST)+Cookie(注册下发)。

## 8. 业务链路

### 8.1 设备注册（搜索/播放共用身份；local 持久化 + 软拒自愈）
- body = ttEncrypt(gzip(手拼 JSON))；JSON 顺序敏感（Java L3184-3237 模板原样：magic_tag/header/…/_gen_time；aid 8662、73932/7.3.9.32、device_model 25053RT47C 等）。
- ttEncrypt：REG_MAGIC(74 63 05 10 00 00) || rnd[32] || AES-128-CBC(key=h[0:16],iv=h[16:32])，h=SHA512(SHA512(rnd)||SPADE_CONST hex)，明文=PKCS7(SHA512(data)||data)。SPADE_CONST = 4dd4c2e6…dd58（hex 96 字节）。
- 头：Content-Type: application/octet-stream;tt-data=a / log-encode-type: gzip / x-ss-dp: 8662 / x-ss-req-ticket:now / x-vc-bdturing-sdk-version: 4.0.3.cn / lc:101 / sdk-version:2 / passport-sdk-version:5051452 / x-neptune:-8|50:51:59:30:40:47:49:39 / x-ss-stub=md5(body)大写 / Accept-Encoding: identity / VIDEO_UA。
- 响应 device_id(_str)/install_id(_str)；捕获 Set-Cookie 的 install_id/ttreq/store-region(-src) 拼成 Cookie 头备用。
- 存 local：{device_id,install_id,cookie,cdid,openudid,clientudid}；进程缓存 + 并发去重 + 空响应自愈重注册。

### 8.2 home/homeVod/category（官网 SSR）
- 分类：hot → `/category?tab=1&sort_type=1[&page=N]`；real-drama/comic-drama/ai-drama → `/category/{type}[/{slug}][?page=N]`（TYPE_FILTERS slug 表照抄 Java L3592-3604）。
- 解析 `extractRouter`（`_ROUTER_DATA` 后 `{` 起、括号配对+字符串感知扫描）→ loaderData → `category_page|category_$` → recommendList（或 categoryData.recommendList）→ cards()（video_data 包裹兼容，series_id 纯数字 1-30 位，badge=episode_right_text||全 N 集，tags ≤5 个 " · " 连接）→ pagination.totalPages 上限 100。
- homeVideoContent = 热播第一页。

### 8.3 search（App 主路 + 官网兜底）
- App：appDeviceParams（72232/7.2.2.32 表，Java L2282-2311 顺序）+ query/count=20/offset=(page-1)*20/tab_type=11/bookshelf_search_plan=4/use_correct=true/user_is_login=0 + ts/_rticket；翻页带 search_id/passback（缓存 key=kw|page，TTL 5min，顺序回放）。
- 解析：search_tabs[tab_type==11].data[].{自身,lynx_data.cell_data[]} → video_data → series_id||book_id||search_result_id（**15~30 位纯数字才收**）、标题 search_high_light.title.text||title||cell_name、badge=全N集||rec_text||sub_title、简介 video_desc；has_more/search_id/passback 回填。
- 空响应（设备失效）→ 重注册重试一次；否则官网兜底 `GET /api/search/result?aid=8662&query=&pageNum=`（600ms 退避 2 次；searchList → cards()；totalPages）。

### 8.4 detail（App 目录主路 + H5/官网兜底）
- App 目录：V5_DIRECTORY + playbackValuesV5Preload 精简集 + book_id + v5Jitter(无body) → data.item_data_list[].item_id（或 item_list）→ vids 全集；data.book_info（book_name/thumb_url/book_abstract_v2）。
- H5 album：`H5_ALBUM_URL?video_id=` H5_UA → unescapeHtml(&quot; 等) → `"series_data"` 平衡扫描 → sd；`"chapter_ids"` → vids 兜底。
- 官网 SSR `/detail?series_id=`：detail_page.seriesDetail（缺 key 扫 loaderData）→ vid_list/episodeVids。
- 输出 {code:1,list:[{vod_id,vod_name,vod_pic,vod_content,vod_remarks:"全 N 集",type_id:"hot",type_name:"短剧",vod_play_from:"青果短剧",vod_play_url:"第01集$vid#…"}]}。
- play_from 固定"青果短剧"；dmVidSeries[vid]=series 映射。

### 8.5 取流 stream(vid)（形态矩阵）
- 顺序：记忆优先 + 兜底序 current-v5 → preload-v5 → get-v5 → get-argus → v1-argus；每形态 2 次、间隔 700ms；记忆形态连败 2 次清空；argus 形态败后重注册设备。
- current-v5：POST V5_CURRENT，body={"video_id":vid,"biz_param":{device_level:2,…}} gzip；参数集=playbackValuesV5Preload(74532/25053RT47C/os16)；校验 data.video_id==vid；data.video_model 兼容 video_model_data[vid]。
- preload-v5：POST V5_PRELOAD，body={"biz_param":{device_level:2,…},"mixed_video_id_map":{"1004":[vid]},"dr_scene":"preload"} gzip；响应 data.video_model_data[vid].video_model。
- get-v5：GET V5_VIDEO_TAB，参数集=74532/PGT-AN10/os12/channel=vivo_8662_64+video_id=vid+video_id_type=0+device_level=1+need_all_video_definition=1+need_mp4_align=0+use_os_player=0+video_platform=1024+source=0+from_video_id=；UA=V5_UA。
- get-argus：GET VIDEO_TAB_URL，参数=playbackValues(73932)+同上播放字段；真 argus/ladon 头+Cookie；rows[vid] 缺失时取第一个 row。
- v1-argus：POST V1_URL，body={biz_param:{device_level:3,…},mixed_video_id_map:{1004:[vid]}}（非 gzip）；playbackValues+分支抖动(带body branch)。
- video_model.fallback_api 三形态兼容（string/array/object）；GET fallback → video_info.data：key_seed + video_list。
- 清晰度：排除 codec 含 bytevc2/bvc2，qualityNumber(quality_desc||height||vheight||quality||key)，降序取 ≤1080 最高档，否则最低档。
- main_url → decryptUrl(b64, seed)；spade_a → deriveKey → StreamInfo{url,key,quality}；缓存 TTL 30min、按 vid 去重。
- decryptUrl：raw=b64(main_url)，信封校验 len≥20、raw[0]=0xa8、raw[2]=1、raw[3]=0；h=SHA512(SHA512(seed)||SPADE_CONST)；plain=AES-128-CBC-NoPadding(h[0:16],h[16:32],raw[4:4+n*16])；去 PKCS7 + 尾部 \0。
- deriveKey(spade_a)：见 Java L1833-1850（len=min(raw.len-(r0^r1^r2)+47, raw.len-1)；奇偶交替位翻转链 -21-bitCount(i)+prev^old；work[1:33] 当 hex 字符串 → 16 字节 key）。

### 8.6 proxy（壳本地代理回调）
- `?do=play&siteKey=&vid=` + `__range`(壳注入) / `range`；缺 range 视为 bytes=0-（直连调试分支：全量拼接勿走，QuickJS 45s 预算）。
- SEG_SIZE=1MB；range() 请求 CDN（STREAM_UA=PLAYER_UA，buffer:2）；prepare（moov 头 8MB 兜底）缓存；decrypt 逐窗；206 + Content-Range 回吐 base64（isBinary=1）。
- prepare(moov)：trak→stbl→saiz/saio/stsz/stsc/stco|co64 → 样本 [start,end,encOffset,iv8]；sinf→frma 改写 encv/enca 与 free 清零；header 截到 moovEnd。
- decrypt：header 区间直取；样本二分定位；counter = BE128(iv) + relative/16，skip=relative%16，AES-CTR。
- 预取：服务当前窗时异步预取下一窗（winCache）。
- `?do=danmu&vid=`：dmFetchXml → 200 text/xml（失败 500）。

### 8.7 弹幕
- 参数/头/签名四件套照 §Java dm*（73532 表、device_id/iid 固定 7397450988462912345/46、nonce 11 字节派生 first/second/argusRandom/signCount）。
- dmGorgonSeed=md5(query)[0:4]+stub[0:4]+cookieMd5[0:4]+00010704+be32(ts)；dmGorgon 0x8404 RC4 变体（key={4a,param,16,second,47,6c,param>>8,first}，KSA 无交换 + 扭转：swapped/next/reverseByte^lengthMask）；dmArgus（secret=ac1adaae…，derived=sm3(secret||3ccc567b||secret)，simon 72 轮，mask d04ffdffd04ffdff，容器 a6e783ee7001100918||rev||567b，AES-CBC-PKCS5 key=md5(secret[0:16]) iv=md5(secret[16:32])，前缀 3ccc）；dmLadon(ts,salt=nonce[2:6])（md5(salt||"8662") ascii → 34 轮 ARX，明文 "ts-1611921764-3019"）。
- 窗口循环 40 窗、节流 300+rand200ms、next=extra.next_query_danmaku_list_time、cursor=common_list_info.cursor、去重、B站 XML `<d p="s.00,1,25,16777215">`。

## 9. 验收标准

1. **金标（离线）**：golden.json 种子随机数+固定时钟 → x-gorgon/x-helios/x-medusa/x-ladon/x-argus 逐字节一致；sm3("abc") 一致。
2. **跨实现对拍（离线）**：deriveKey/decryptUrl 用 demo 已知样本（如可取）或结构自检；v5 medusa/helios 与 Java 桌面探针输出比对（可选）。
3. **live（桌面 Node mock 宿主）**：registerDevice → search（两关键字）→ category 三类 → detail（分集数>0）→ play（proxy 首窗 206 解密成功）→ danmu（XML 非空）。任何"200 空体"按风控特征处理（重注册/换形态）。
4. **产物**：build.py 混淆后落 `diy/可乐短剧/lib/`，keledram.json key=qingguoduanju_qjs 不变。

## 10. 已知坑位（实现时必须遵守）

- JSON 手拼保序：注册体、播放 payload。
- `os_version` 注册体必须字符串 "12"。
- x-ss-stub：注册=原始 body MD5 大写；v5 POST=gzip 后 body MD5 大写。
- 签名与 URL 同一 query 字节（pythonUrlEncode）。
- branch 抖动上限：搜索/argus 128 次，v5 1024 次；失败抛错不硬发。
- argus Simon 第二混合右旋；dmArgus 同。
- medusa 的 sint 字段 zigzag、argus 的 varint 非 Zigzag——两套 PB writer 不可混用。
- placeholder 头（x-ladon=be32(ts) b64、x-argus=le32(ts) b64）仅搜索用；播放请求一律真签名，占位+伪造混发必被静默丢弃。
- detail/首页 SSR 空壳（404/500）不阻断主路；弹幕失败不影响播放。
- proxy 全量（无 Range）分支在 QuickJS 真机必超 45s 预算——仅调试。

## 11. 实测记录（2026-12-17，Node mock 宿主全链路 + 混淆产物验证）

**全部通过**：category(Web SSR, 24 条) → registerDevice → App 搜索(branch0, 6 条) → appDirectory(v5, 129/820 集)
→ detail → play(get-v5 → fallback → 1080P → spade URL 解密) → proxy 首窗 206 + CENC 解密(head4=ftyp) → 弹幕 XML。
混淆产物（build.py → diy/可乐短剧/lib/）二次验证同链路全通过。

实现中发现并修复的坑（黄金法则：凭记忆转抄不可靠，一律用 oracle 对拍）：

1. **b64ToBytes 对带 `=` padding 的输入完全解错**（`aGVsbG8=` 解出 6 字节垃圾而非 hello 5 字节）。
   原实现先剥离 `=` 再按 `length%4` 回补，导致尾组字节判定错乱。受害面：key_seed（44 字符标准 b64）
   → decryptUrl 乱码；更严重的是 **buffer:2 的 CDN 窗口 base64（壳侧恒带 padding）会解错整个窗口**。
   修复后：按剥离后长度余数分尾组处理（rem=2 出 1 字节 / rem=3 出 2 字节），金标全通过。
   教训：金标测试未覆盖"带 padding 的 decode"——**每个共享原语都要有 padding/边界用例**。
2. **v5 抖动必须同秒约束**：ticket=now+offset 跨秒后 `ticket/1000 ≠ ts`，medusaV5 按新秒算的
   hashF13 分支漂移（实测 12≠15 抛 `v5 hashF13 branch != 12`）。修复：offset 上限 = 同秒剩余毫秒，
   头构建复用抖动的 ts（不再从 ticket 重除）。branch0 抖动同改。
3. **空响应才触发设备重注册**：签名异常（如上面分支抛错）不应触发 rotateDevice（会白白烧一次注册）。
4. **形态矩阵现状**（上游 2026-12）：current-v5 / preload-v5 对任何设备恒 200+0 字节（软拒），
   **get-v5 是唯一放行形态**；矩阵保留其余形态应对上游随时切换。首次 current-v5 两连败会消耗
   一次重注册 + ~1.5s，可接受（取流总耗时 ~3s）。
5. **h5Album scanBalanced 对部分剧报 unbalanced**（非主路，book_info 已提供元数据；待查 H5 页
   内嵌 JSON 是否有嵌套引号转义差异）。


---

## 附：2026-12-29 取流接口源修复记录（对齐蓝图 hongguoTV-tsukiyo）

**现象**：首页/搜索/详情正常，`play` 取流各 v5/v1 形态均返回 HTTP 200 空体（约 100ms 极速返回，网关拒签特征）。

**根因与修复**（对照蓝图 `kotlin-tv` `Signer.kt` / `MobilePlayback.kt` 2026-12-24 更新及金标 `signing-v5-*`）：

1. **v5 Medusa 信封过期**：`field21` 312→369；计数块 `1/1/1/1`→`305/4/694367/1621072674`；新增设备令牌
   `deviceToken = 'A' + processNonce.take(24)`（写 `deviceInfo.f5` 与 `message.f16`）；`deviceInfo` 补齐至 f38
   （36 个字段，含 6 个 float 字段与进程启动时间字段）；`env` 补齐 `envLaunch/envPid` 及 f13 子结构
   `(1=ts, 2=-2, 4=200)`。`medusaV5` 与 `heliosV5` 内 `aid` 固定 `8662`（与请求 query 解耦，同蓝图 `signPlayback`）。
2. **抖动约束纠正**：本节第 11 节旧经验「v5 抖动必须同秒约束」已过时。蓝图 `signPlayback` 在 `ts = now/1000`
   **固定不变**的前提下做 `offset in 0..1023` 循环（`ticket = now + offset` 仅改 `_rticket`）。旧版限制
   `maxOffset = (ts+1)*1000-now-1` 在秒末只剩极少偏移，极易抖动失败。改回 `0..1023` + 固定 `ts` 后金标与 live 全通过。
3. **`current-v5` 形态对齐 `MobilePlayback.videoModelCurrent`**：query 使用 `version_code=74732` /
   `version_name=7.4.7.32`（`update_version_code`/`manifest_version_code` 同步）；body 改为扁平结构
   `{"video_id":...,"video_id_type":0,"device_level":4,"need_all_video_definition":true,"need_mp4_align":false,"use_os_player":false,"video_platform":1024,"source":4,"from_video_id":""}`；
   UA `okhttp/4.12.0`；兼容解析 `data.video_model` 与 `data.video_model_data[vid].video_model`。第 11 节
   「current-v5/preload-v5 恒软拒、get-v5 唯一放行」结论作废（系旧信封被拒误判）。`preload-v5` 保留多码率阶梯作为次选。
4. **回归锚点**：`test/v5_golden.json` 内置蓝图 carrier 4 条、f13 32 条、playback envelope 金标；`test/smoke.mjs`
   静态段即跑字节级金标比对，`live` 模式跑全链路（proxy 首窗 206 解密 `ftyp`）。注意金标测试后必须恢复
   `setClock(Date.now)`、`setRandSource(Math.random)`、`setV5ProcessIdentity(null, 0)`，避免测试 nonce 污染真实请求。


## 2026-12-30 CENC 首窗超时根因与纯二进制桥修复记录（青果短剧）

- 真机模拟器实测现象：短剧源切到「青果短剧」点播，首窗 1MB 在旧链路耗时 33.3s（`streamFull w@0 cost=33284ms`），远超 ExoPlayer HTTP 读超时（8s）与详情页内嵌预览超时（约 12~13s），播放器触发多次超时重连、报 `Source error`，详情页自动切源到海马剧场（用户观感为青果播不了/串台）。
- 分项计时实测拆解（青果 10643 样本、单窗 1267 重叠样本）：
  1. JS 逐样本 `new Uint8Array(skip+len)` + `bytesToB64` 组包约 5353ms；
  2. `_cencDecrypt`（base64+JSON 1.5MB 过桥 → `Isolate.run` 内 `jsonDecode` + 2534 次 base64Decode + AES + base64Encode → 回传后 JS `b64ToBytes`）往返合计 17930ms；
  3. 窗口响应回传与并发重连重复计算叠加约 10s。
- 重连踩踏放大：ExoPlayer 8s 读超时后重连（8s/9s/11s 连发多路 `proxy do=play`），旧实现 `winCacheTake` 取出即删、解密结果零缓存、无在途合并，4 路 `_streamFullPlay` 并发循环对同窗口各跑各的 23s 解密，把同一个 QuickJS worker isolate 持续塞满。
- 修复（App ≥ 1.0.102 / 1.0.103 + 远端本模块）：
  1. 宿主新增 `_cencDecryptBin(key, counters, meta, buf)` 纯二进制桥：利用 `flutter_qjs_next` 原生 `TypedData` 互转（`Uint8List`↔`Uint8Array` 单次 `memcpy`），`counters` 为 `16B×n` 初始计数器（JS 侧直接字节进位加法写入子视图），`meta` 为 `Uint32Array(3×n)` 的 `[窗口内偏移, skip, 段长]`，`buf` 为已拼 header 的整窗缓冲；宿主在后台 isolate 逐段按 `skip` 相位做 AES-CTR 密钥流 XOR 原位写入并返回整窗 `Uint8List` → JS 直接拿到 `Uint8Array` 返回，**零 base64、零 JSON、零逐样本填充拷贝**。实测 `pack≈1~5ms`，桥调用毫秒级，与旧 `_cencDecrypt` 路径逐字节对拍一致（保留旧桥与纯 JS 兜底分支）。
  2. `proxyPlay` 增加窗口响应 LRU 缓存（6 窗，含已编码 base64 响应数组）与 `winRespInflight` 在途 Promise 合并：并发重连同 `(vid, start)` 共享一次拉流+解密+编码，实测 5 路并发冷请求只触发 1 次解密且响应完全一致。
  3. App `_streamFullPlay` 总窗口预算由 110s 收紧到 45s，避免死连接长时间占用代理循环。


## 2026-12-30（二轮）QuickJS 混淆热循环放大与二进制桥 _encodeData 展开根因及收口

- 一轮二进制桥上线后（App 1.0.101/1.0.103）模拟器 EXO 实测仍失败自动跳海马。毫秒级 logcat 时间线 + 源码 + 真 QuickJS（quickjs-emscripten WASM）基准闭环还原出三层叠加根因：
  1. **重度混淆打残百万字节热循环**：`code/_obf/vendor/obf.mjs` 开启 `controlFlowFlattening(0.5)` + `stringArray(1.0, base64)` + `numbersToExpressions`。`S.b64ToBytes` / `S.bytesToB64` 循环内每次算术与下标变成 CFF 字典闭包调用 + 字符串数组 base64 解码。QuickJS 无 JIT，无法像 V8 那样内联消除：
     - 真 QuickJS（WASM release）实测 1MB：`S.b64ToBytes` 解码 **17.8s（西红柿 16.5s）**、`S.bytesToB64` 编码 **7.5s（西红柿 6.8s）**；logcat 中青果 `prepare stat` 前纯 `b64ToBytes` 阻塞达 **17.7s**（Dart HTTP 在 2.2s 已下完 1MB），`proxy decrypted` 后到 `streamFull w@0` 之间纯 `bytesToB64` 阻塞 **9.2s**。
     - 免混淆 `prepare`/`boxFind` 前旧版受 CFF 拖累，`prepare stat cost=3310ms`。
  2. **`_cencDecryptBin` 传 `Uint8List` 触发跨 isolate 百万 List 展开**：`flutter_qjs_next` 的 `IsolateFunction` 在跨 isolate 前的 `_encodeData` 中执行 `if (data is List) ...` 循环展开（`Uint8List` 也是 `List`），1MB `Uint8List` 被拆成 **1,048,576 个 `int` 的 `List`** 跨 Port 序列化，对端重建百万 `List` 再转百万属性 JS 数组。实测 1MB 窗口 `cenc bin ok totalCost=4183ms`（其中 AES pack 仅 40~91ms），同时卡死主 isolate（9979 代理与 UI 所在 isolate）与 worker isolate。
  3. **代理 `_streamFullBusy` 对重连回 HTTP 500 直接打死播放器**：首窗超 8s → ExoPlayer 8s 读超时重连 → 代理因忙标记回 `500 stream busy` → ExoPlayer 报 `Response code: 500` → `Playback error ... Source error` → `PlayFailMemo.markFailed` 自动切到海马（非加密普通 mp4 直接播出），表现为「青果/西红柿播不了、串台成海马」。
- 修复（全部在自有代码内，不改 `obf.mjs` 全局配置、不动 `qg_sign.js`/`xhs_sign.js`）：
  1. **热路径局部免混淆**：源码在 `localB64ToBytes`/`localBytesToB64` 与 MP4 解析段（`ascii4`/`u32read`/`be64read`/`boxOf`/`boxFind`/`boxChildFind`/`boxStblChild`/`countOf`/`preparedCache`/`prepareFor`/`prepare`）外包 `// javascript-obfuscator:disable` ... `// javascript-obfuscator:enable`。实测该指令完整保留块内函数与常量名及原生算术循环，块外引用按原名调用（`renameGlobals:false` 下顶层函数/import 绑定名不变，块内引用 `utf8ToBytes`/`nowMs`/`range`/`log`/`HEADER_HINT` 安全）。所有 `b64ToBytes(`/`bytesToB64(` 调用点改为本地 `localB64ToBytes`/`localBytesToB64`（编码按 2048 组分段 `chunks` 收集后一次 `join`，防 QuickJS 扁平字符串 O(n²) 拷贝）。
  2. **`_cencDecryptBin` 改走 base64 String 四参桥**：JS 侧 `localBytesToB64` 编码 `key`(16B)/`counters`/`metaBytes`（Uint8Array 按小端写 `[pos, skip, len]`）/`result`；宿主新增 `CryptoBridge.cencDecryptBinBridge` 在 `Isolate.run` 后台 isolate 内完成 base64Decode + `Uint32List` 小端组装 + AES-CTR + base64Encode 返回 String，主 isolate 只收发字符串。非 String 入参自动回退旧 TypedArray 路径；JS 校验输出长度与解码结果，异常回退 `_cencDecrypt`/纯 JS（新旧 App/JS 交错兼容）。
  3. **代理取消同站 500 互斥 + 滑动 45s 预算**：删除 `_streamFullBusy`（同窗口下载/解密/响应已在 JS 侧按 `vid+start` 在途合并与 6 窗 LRU 复用），播放器重连不再收 500；`_streamFullPlay` 每写出一窗 `flush` 成功后续延 45s 预算（`flush` 15s 超时兜底死连接）。
- 验证记录（QuickJS WASM release + `flutter test`）：
  - 真 QuickJS 对混淆产物内 `local*` 基准：1MB 解码 **573ms / 661ms**（对比 `S.b64ToBytes` **19056ms / 17776ms**，快 **27~33 倍**）；1MB 编码 **937ms / 733ms**（对比 `S.bytesToB64` **7514ms / 6783ms**，快 **7~10 倍**）。TV ARM 无 JIT 真机绝对值更高但倍数关系同源。
  - `localBytesToB64` 在 0/1/2/3/4/5/16/17/255/1024/1048576/1048579 字节尺寸上与 Node `Buffer.toString('base64')` **逐字节完全一致**，往返零误差，与 `S.b64ToBytes` 交叉解码一致。
  - 合成 MP4（`moov` 前 4 字节偏移指针 + `stsz/stsc/stco/saiz/saio`）在混淆后模块上跑 `prepare`：正确输出样本区间与 8B IV；`detail/play/proxy/home` 导出均为 function。
  - Dart 单测：`crypto_bridge_test.dart` 20/20 通过（含新增 `cencDecryptBinBridge` 字符串/回退/坏参用例），`js_proxy_server_test.dart` 4/4 通过。