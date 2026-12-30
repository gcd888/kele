# 西红柿短剧 QuickJS 接口源 — 实现规格（逆向沉淀）

> 算法蓝本：`code/demo/西红柿短剧/src/com/github/catvod/spider/Xihongshiduanju.java`（真机验证版，2026-11-28 形态）
> **唯一蓝本**；旧 `code/西红柿短剧back/xihongshiduanju.js` 明令禁止参考（已废弃）。
> 工程参考：`code/青果短剧/`（同一引擎已验证 QuickJS 实现；v5 栈常量与西红柿 1:1 同源）。
> 本文档 = QuickJS 版唯一实现依据；全部代码从零编写，零 lib 依赖。

---

## 0. 运行时契约（gjc_engine QuickJsSpiderEngine，与青果同引擎）

- ESM `export default { init, home, homeVod, category, detail, search, play, proxy }`；`init/home` 同步，其余 async。
- 宿主注入：`req(url,opts)` 恒 Promise（opts：`method` 小写、`headers`、`bodyB64` 二进制 body、`buffer:2` 响应 base64、`timeout`）；**headers 含 Content-Type 时才发 body，必须兜底设置**。
- `local.get/set/delete(key, sub)`（sub 传 `''`）；`getProxy(true)` 返回带 `?do=js` 的壳代理基址。
- proxy 返回 `[status, contentType, base64Body, headers, isBinary?]`（二进制 body 第 5 位=1）。
- 壳把 `vod_play_url` 分集 id 原样传 `play(flag,id)` → **必须纯数字 vid**。
- 引擎 45s 中断预算 → `play()` 内 `await stream()` 完成取流 + prepare 预热 + 首窗预取（西红柿真机教训：懒取流首窗 18-23s 必超时）。
- `_cencDecrypt` 宿主函数 feature-detect（真机纯 JS 1MB 窗 ~44s → 宿主 ~50ms）；纯 JS 兜底必须保留。

## 1. 模块划分

| 文件 | 内容 |
|---|---|
| `xhs_sign.js` | 字节/utf8/base64、MD5/SHA512/SM3、AES-128(CBC/CTR)、gzip(stored)、protobuf writer、Simon 128/64、argus551、ladon、v5 栈（branchOfV5/hashF13v5/heliosV5/xmxor/AesV3-v5/medusaV5）、ttEncrypt、deriveKey、弹幕四件套（dmGorgonSeed/dmGorgon/dmLadon/dmArgus） |
| `xihongshiduanju.js` | Spider 入口、设备注册（novelapp 1967）、伪分类/App 搜索、详情（video_detail POST + 目录兜底）、形态轮换取流、spade CENC 分段解密代理、弹幕 |

## 2. 端点与 UA 常量（Java L103-149 1:1）

```
SEARCH_API  = https://api5-normal-lf.fqnovel.com/reading/bookapi/search/tab/v/          (GET  551签名)
DETAIL_API  = https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/  (POST 551签名)
STREAM_API  = https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/   (POST v1-argus 兜底)
REG_API     = https://log.snssdk.com/service/2/device_register/                          (POST 免签名)
V5_CURRENT  = https://reading.snssdk.com/novel/player/video_model/v1/                    (POST current-v5 首选)
V5_PRELOAD  = https://reading.snssdk.com/novel/player/multi_video_model/preload/v1        (POST preload-v5)
V5_DIRECTORY= https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/directory/all_items/v/ (GET 详情分集兜底)
DM_HOST     = https://api5-normal-sinfonlineb.fqnovel.com                                (弹幕 /novel/commentapi/comment/list/{vid}/v1/)

SEARCH_UA = com.dragon.read/65132 (Linux; U; Android 10; zh_CN; MI 12; Build/MMB29M; Cronet/TTNetVersion:9ac8d95c 2024-11-25 QuicVersion:3f326df4 2024-11-14)
DETAIL_UA = com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002;tt-ok/3.12.13.20)
STREAM_UA = com.xs.fm/632 (Linux; U; Android 15; zh_CN; 23049RAD8C; Build/AQ3A.250226.002; tt-ok/3.12.13.20)  ←注意 Accept 后多一空格口径按 Java 原串
V5_UA     = com.dragon.read/7727526 (Linux; U; Android 13; zh_CN; MI 12; Build/SKQ1.211006.001;tt-ok/3.12.13.20)
REG_UA    = SEARCH_UA
DM_UA     = com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)

LICENSE_ID = 1611921764
CATS = [热播,逆袭,战神,甜宠,虐恋,重生,穿越,赘婿,神豪,萌宝,都市,古装,玄幻,悬疑,复仇]
PAGE_SIZE = 20
SITE_KEY = xihongshiduanju
```

## 3. 签名栈（xhs_sign.js）

### 3.1 argus551（搜索/详情/详情分集兜底外的 POST 真签名；Java argusSign L378）
- bean：f1=1077940818、f2=2、f3=randField>>>0、f4=utf8(aid||1967)、f5=deviceId、f6="1611921764"、f7=qp(query,"version_name")、f8="v04.04.05-ov-android"、f9=134744640、f10=8 零字节、f11=0、f12=(ts<<1)>>>0、f13=sm3(stubHex?hex(stubHex):16零)[0:6]、f14=sm3(query)[0:6]、f15={v1:1,v2:1,v3:1,v7:0xC792ECCC}、f16=installId||""、f20="none"、f21=738、f23={s1:"NX551J",v2:8196,v4:0x80E0D800}、f25=2。
- 编码：pkcs7 → Simon72（key=SIGN_KEY le64×4，SIGN_KEY=fc78e0a9...c5304）→ MAGIC8 xor（首 8 不动）→ 整体反转 → +"ao" → pkcs7 → AES-CBC(d31e3718...,ea180a03...) → 前缀 F2 81 → b64。
- **varint 截断 32 位**（PB writer `v & 0xffffffff`）；f12 = ts*2 无符号。

### 3.2 x-ladon（Java ladon L478，全 LE）
- data=utf8("ts-licenseId-aid")；md5hex=md5(rnd4||utf8(aid)) ASCII hex；34 轮扩表（x8=rotr(b8,8)+b0^i → push 队列 → ^rotl(b0,3) 回写）；块加密 d1=k^(d0+rotr(d1,8)); d0=d1^rotl(d0,3)；输入恒 pad（padVal 填满再覆 data）→ 输出 rnd4||blocks b64。
- 金标：ladon(1700000000, 1611921764, 1967, [1,2,3,4]) = "AQIDBKM7Y7bWnOIUXmTybD6/MpGbuge4sBwUJsyHVivhtMsH"（demo main() 自带）。

### 3.3 playerHeaders（Java L519；搜索/详情/v1-argus 共用）
- aid=query 的 "aid"（默认 1967）；stub=body?md5Hex(body):""；deviceId=query 的 "device_id"。
- 头：`x-ss-req-ticket=ts*1000`（**秒对齐**）、`x-khronos=ts`、`x-ladon=ladon(ts,LICENSE_ID,aid,rnd4)`、`x-argus=argusSign(query,stub,ts,aid,deviceId,"",randInt)`、stub 非空加 `x-ss-stub`。
- 无分支抖动（551 无 branch 概念）。

### 3.4 v5 栈（current-v5/preload-v5/directory 共用；常量与青果 1:1）
```
V5_MAGIC=2d4b4fca49750d433fb5ae2c226dcc56  V5_LICENSE="646637794"  V5_FIELD21=312
V5_SIGN_KEY=b23c2a47...9489d  V5_SBOX=2048B hex（wordSize=ts&3 段选 256）
V5_PROCESS_NONCE=b64url(randomBytes(18)) 去'='  V5_PROCESS_STARTED=进程启动 ms
```
- `branchOfV5(q,body,ts)`：ivOf(sm3(q),bodyMd5||16零,ts)&15==12 → 0。
- `hashF13v5`：分支必须 ==12；ivV1=0x9d4a97c2；chosen={96,1,3,4,0,6,5,2,0,7,7}；HASH_TABLE 64 项 ror32(t,(count+1)&255)；sumMd5 后 |0x20。
- **抖动同秒约束**（青果实测教训）：offset 上限=(ts+1)*1000-now-1；头构建复用抖动的 ts；失败抛错不硬发。
- `heliosV5(ts, aid)`：helios(ts,"646637794",aid)（34 轮 ARX，md5(le32(rand)||utf8(aid)) 派生，明文 ts-license-aid pkcs7，前缀 le32(rand)，rot 61/8）。
- `medusaV5(url,body,ts,who)`：message f1=V5_MAGIC/f2=5/f3=rand/f4=who.aid/f5=device_id/f6=V5_LICENSE/f7=version_name/f8="v04.10.03-ml-android"/f9=0x040a0300/f10=8零/f12=ts/f13=hashF13v5/f14=sm3(q)[0:6]/f15=nested{1,1,1,5:1}/f17=ts/f20="none"/f21=312/f23=env(f6="v04.10.03.04-bugfix"/f8=channel/f12=deviceInfo{1:1,2:2,3:aid,4:device_id,5:V5_PROCESS_NONCE,6:!noperm!,12:"Asia/Shanghai,8",13:"zh_CN",22:os_version,25:V5_PROCESS_STARTED,30/32:device_type,31/34:"HONOR"})/f14=version/f24=cmr JSON；nonce 派生 hash=sm3(KEY||le32(nonce)||KEY)、seed=le32(~(((high<<11)|(nonce>>>24))^(high>>>5)^high))、check=0x18000001|(sm3[0]&63)<<14|(f13[0]&63)<<8、packed 首字节 0xca；xmxor(message,hash) → flags 前缀 → 反转 → ^seed[(~i)&3] → AesV3-v5(key=md5(KEY[0:16]),iv=md5(KEY[16:32])) → prefix=le32(5)||V5_MAGIC ^ le32(ts) → tail={nonce.lo,nonce.hi,0,1} → b64。
- v5 头三件套仅 `x-khronos/x-helios/x-medusa`；POST 加 Content-Type + `x-ss-stub=md5(gzip body) 大写`。

### 3.5 ttEncrypt（注册体加密；SPADE 与青果一致）
- TT_MAGIC(74 63 05 10 00 00) || rnd[32] || AES-128-CBC(key=h[0:16],iv=h[16:32],PKCS7(SHA512(data)||data))；h=SHA512(SHA512(rnd)||SPADE_B64解码)。
- SPADE_B64 = "TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA=="（=青果 SPADE_CONST 同值）。

### 3.6 弹幕四件套（与青果 1:1；金标已逐字节校验过）
- dmGorgonSeed=md5(query)[0:4]+stub[0:4]+cookieMd5[0:4]+00010704+be32(ts)；dmGorgon 0x8404 RC4 变体（key={4a,param,16,second,47,6c,param>>8,first}，KSA 无交换+扭转循环，头 84 04 first second param.lo param.hi）。
- dmLadon(ts,salt)：md5(salt||"8662") ascii → 34 轮 ARX，明文 "ts-1611921764-3019"。
- dmArgus（secret=ac1adaae...，derived=sm3(secret||3ccc567b||secret)，simon 72 轮右旋混合，mask d04ffdffd04ffdff，容器 a6e783ee7001100918||rev||567b，AES-CBC-PKCS5 key=md5(secret[0:16]) iv=md5(secret[16:32])，前缀 3ccc）。

## 4. 设备注册（Java registerDevice L603；novelapp 1967）

- 身份：cdid=uuid4、openudid=hex16、clientudid=uuid4。
- body = ttEncrypt(gzip(JSON))；JSON 手拼保序：
  - header：display_name=番茄小说 / update_version_code="65132"(串) / manifest_version_code="65132"(串) / aid=1967(数) / channel=xiaomi_1967_64 / package=com.dragon.read / app_version=6.5.1.32 / version_code="65132"(串) / sdk_version=v04.04.05-ov-android / sdk_target_version=29(数) / os=Android / os_version="10"(串) / os_api="29"(串) / device_model=MI 12 / device_brand=Xiaomi / device_manufacturer=Google / device_category=phone / cpu_abi=arm64-v8a / release_build=uuid / density_dpi="560"(串) / display_density=mdpi / resolution=1440x2392 / language=zh / mac=大写随机 / timezone=8(数) / access=wifi / not_request_sender=0(数) / carrier=CHINA MOBILE / mcc_mnc=46007 / rom=EMUI-<uuid13> / rom_version=<uuid2> / sig_hash=md5(uuid) / openudid / clientudid / sim_serial_number=[] / region=CN / tz_name=Asia/Shanghai / tz_offset=28800(数) / sim_region=cn
  - payload：magic_tag=ss_app_log / header / _gen_time
- URL query（Java 原串保序）：`tt_data=a&os_api=29&device_type=MI%2012&ssmix=a&manifest_version_code=65132&dpi=560&version_name=6.5.1.32&ts=<sec>&cpu_support64=true&app_type=normal&appTheme=light&ac=wifi&host_abi=arm64-v8a&update_version_code=65132&channel=xiaomi_1967_64&_rticket=<now>&device_platform=android&version_code=65132&cdid=<uuid>&os=android&is_android_pad=0&openudid=<hex>&package=com.dragon.read&resolution=1440*2392&os_version=10&language=zh&device_brand=Xiaomi&need_personal_recommend=1&aid=1967&minor_status=0&app_name=novel&mcc_mnc=46007`
- 头：Content-Type=application/octet-stream;tt-data=a / REG_UA / Connection=Keep-Alive / x-tt-request-tag=t=0;n=1 / log-encode-type=gzip / x-ss-req-ticket=now / sdk-version=2 / passport-sdk-version=65132 / x-vc-bdturing-sdk-version=3.7.4.cn / **x-ss-stub=md5(body)大写** / Accept-Encoding=identity。
- 响应 device_id(_str)/install_id(_str)；存 local `xhs_duanju_device_v1`：{device_id,install_id,cdid,openudid}。
- 存档有效性：device_id 匹配 [1-9]\d* 且 cdid 非空，否则重注册。**仅空响应触发软拒重注册**（签名异常不烧注册，青果实测教训）。

## 5. 搜索/分类（551 签名 GET，无分支抖动）

- searchQuery 保序拼接：`iid=<install_id>&device_id=<device_id>&ac=wifi&channel=xiaomi_1967_64&aid=1967&app_name=novelapp&version_code=65132&version_name=6.5.1.32&device_platform=android&os=android&ssmix=a&device_type=FRD-AL10&device_brand=honor&language=zh&os_api=28&os_version=9&manifest_version_code=65132&resolution=1080*1920&dpi=480&update_version_code=65132&cdid=<cdid>&query=<enc(kw)>&offset=<n*20>&count=20&search_source=0`
- 头：SEARCH_UA + Accept-Language + playerHeaders(query,null,ts)。
- 解析 search_tabs[].data[].video_data[] 与 novel_aggregation_card_items[].video_data[]；cardOf：id=series_id、name=series_title||title、badge=episode_right_text||全N集||播放过亿/N万播放、cover=series_cover、intro=series_intro||video_desc；valid=[0-9]{1,30}+标题非空；按 id 去重。
- home=CATS 伪分类（无 filters）；homeVod=搜索"短剧"第 1 页；category/search=搜索 tid/kw 第 page 页（kw ≤80 字）。

## 6. 详情（video_detail POST 主路 + 目录 v5 兜底）

- 主路 detailQuery（novelread 8662/71332 保序）：`iid&device_id&ac=wifi&channel=update_64&aid=8662&app_name=novelread&version_code=71332&version_name=7.1.3.32&device_platform=android&os=android&ssmix=a&device_type=25053RT47C&device_brand=Redmi&language=zh&os_api=36&os_version=16&manifest_version_code=71332&resolution=1280*2772&dpi=520&update_version_code=71332&host_abi=arm64-v8a&dragon_device_type=phone&pv_player=71332&compliance_status=0&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0`
- body（手拼保序）：`{"series_id":sid,"biz_param":{"device_level":3,"need_all_video_definition":true,"need_mp4_align":false,"source":5,"use_os_player":false,"video_id_type":1}}`
- 头：DETAIL_UA + Accept(application/json; charset=utf-8,application/x-protobuf) + Content-Type(application/json) + x-xs-from-web=0 + sdk-version=2 + Accept-Language + playerHeaders(query,body,ts)。
- 解析 code==0 → data.video_data.video_list；vid 纯数字过滤；**vid_index 升序**；元数据 series_title/series_cover/series_intro/episode_right_text。
- 兜底 appDirectoryVids：values（aid=8662 novelread **74532**/7.4.5.32/channel=update_64/25053RT47C/Redmi/os16/36 + iid/cdid/device_id/book_id）+ v5 抖动（GET 无 body；helios aid=8662）→ data.item_data_list[].item_id；元数据缺省时目录 data.book_info 可补（book_name/thumb_url/book_abstract_v2）。
- 输出：`第01集$vid#…`；play_from=西红短剧；dmVidSeries[vid]=series_id。

## 7. 取流（形态轮换；Java stream L2003）

- 缓存 TTL 30min + 按 vid 并发去重。
- 形态序（Java 1:1）：**current-v5 ×2 → preload-v5 ×2 → v1-argus ×2**，每形态间隔 700ms。
- current-v5：values=playbackV5（novelapp 1967/7727526/7.72.75.26/xiaomi_1967_64/MI 12/Xiaomi/os13/api29）+ v5 抖动（body=gzip `{"video_id":vid,"biz_param":{detail_page_version:0,device_level:2,disable_digg_stat:false,disable_video_relate_book:false,need_all_video_definition:true,need_mp4_align:false,use_os_player:false,use_server_dns:false,video_platform:1024}}`）→ 头（x-khronos/x-helios("1967")/x-medusa/Content-Type/x-ss-stub=md5(gzip)大写/V5_UA/Accept/Content-Encoding=gzip）→ 校验 data.video_id==vid；video_model 兼容 data.video_model 与 data[vid].video_model；归一化 {"code":0,"data":{"video_model":…}}。
- preload-v5：body=gzip `{"biz_param":{…同上},"mixed_video_id_map":{"1004":[vid]},"dr_scene":"preload"}`；响应原样交 pickStream（data 任一 entry 含 video_model）。
- v1-argus：body（明文 JSON）`{"video_id":vid,"content_type":1004,"biz_param":{detail_page_version:0,device_level:3,disable_digg_stat:false,disable_video_relate_book:false,from_video_id:"",need_all_video_definition:true,need_mp4_align:false,source:4,use_os_player:false,use_server_dns:false,video_platform:3}}`；query=`iid&device_id&aid=1967&app_name=novelapp&version_code=72132&version_name=7.2.1.32&device_platform=android&device_brand=Xiaomi&os_version=13&cdid&_rticket`；头 STREAM_UA + playerHeaders(query,body,ts) + Accept-Encoding=identity；空响应 null。
- **软拒自愈**（青果实测口径，对 demo rotateDevice 语义的收紧）：仅空响应（非异常）触发重注册一次/取流。
- pickStream（Java L1092）：code 校验 → data 扫描任一 entry 含 video_model → data.video_model 平铺兼容 → video_list object/array 双形态 → metaOf(video_meta||q) → 排除 codec 含 bytevc2/bvc2 → main_url 非空 → **score=vwidth*100+bitrate/1000 取最高** → main_url：http 开头直用（cleanUrl），否则 URL-safe b64 解码 → qualityText（quality_desc||definition||height||vheight||quality||vwidth||gear_name||HD）→ spadeOf（顶层 spade_a || encrypt_info.spade_a）→ deriveKey。

## 8. spade CENC 分段解密代理（青果同构，Java prepare/decryptBytes 1:1）

- SEG_SIZE=1MB、HEADER_HINT=8MB、STREAM_TTL=30min；`?do=play&vid=` + `__range`。
- prepare：moov(trak→stbl→saiz/saio/stsz/stsc/stco|co64) → 样本 [start,end,encOffset,iv8]；子样本 subs 解析；moov 改写 encv/enca→frma、sinf→free 清零；header 截到 moovEnd。
- decrypt：header 区间直拼；样本二分定位；counter=BE128(iv)+relative/16（BigInt 128 位回绕），skip=relative%16，AES-CTR；`_cencDecrypt` 宿主加速 + 纯 JS 兜底。
- stream() 内 prepare 预热 + 首窗预取（winCache）；proxy 服务当前窗时预取下一窗；206 + Content-Range 回吐（isBinary=1）。
- `?do=danmu&vid=` → dmFetchXml → 200 text/xml（失败 500）。

## 9. 弹幕（Java dm* L2540-3000，与青果 1:1）

- 参数（TreeMap 字典序）：aid=8662/novelread/73532/7.3.5.32/…/device_id=7397450988462912345/iid=7397450988462912346/_rticket=now。
- nonce 11 字节：first=((n0%7)+1)<<5、second=0xE0|(n1&15)、argusRandom=LE32(nonce[6:10])、signCount=2+(n10%49)*2。
- 头：DM_UA/Accept/X-XS-From-Web=0/Sdk-Version=2/Comment-Source=601/Server-Channel=1000/Content-Type(json)/X-Gorgon/X-Khronos/X-SS-Req-Ticket/X-SS-STUB(空)/X-Argus/X-Ladon。
- 窗口循环：30s 窗、90 条、40 窗上限、节流 300+rand200ms；next=extra.next_query_danmaku_list_time、cursor=common_list_info.cursor、has_more 推进；group_id 匹配 + status==1；B 站 XML `<d p="s.00,1,25,16777215">`。

## 10. 金标与验收

1. **标准向量**：sm3("abc")/sm3("")、md5、sha512、AES FIPS-197、b64 padding 边界（教训）、gzip roundtrip。
2. **Java 探针**（javac 编译 demo + stubs，确定性函数直出）：ladon 金标、argus551 固定向量、sm3。
3. **青果对拍**（同源算法交叉验证）：medusaV5/hashF13v5/heliosV5/AesV3-v5/xmxor/ttEncrypt/dm* 注入同随机序列逐字节比对。
4. **live（Node mock 宿主）**：注册 → 搜索/分类 → 详情（分集>0）→ play（取流+预热）→ proxy 首窗 206 解密（head4=ftyp）→ 弹幕 XML。
5. **产物**：build.py 混淆落 `diy/可乐短剧/lib/`（obf=[xihongshiduanju.js, xhs_sign.js]，plain=[]），二次 live 验证。

## 11. 已知坑位（继承青果 §10/§11 + Java 注释）

- JSON 手拼保序（注册体/播放 payload）；`os_version` 等注册字段按 Java put 类型（字符串/数字）。
- x-ss-stub：注册=原始 body MD5 大写；v5 POST=gzip 后 body MD5 大写。
- 签名与 URL 同一 query 字节。
- v5 抖动同秒约束（ticket/1000 恒等于 ts）；失败抛错。
- argus Simon 第二混合右旋；dmArgus 同；medusa sint 字段 zigzag、argus varint 非 zigzag——两套 writer 不可混用。
- spade 档位在 encrypt_info 子对象（v5 形态）或顶层（v1 形态），spadeOf 双兼容。
- 仅空响应触发设备重注册。
- proxy 全量（无 Range）分支必超 45s 预算——仅调试。

## 12. 实测记录（2026-12-17 QuickJS 版 live 验收）

### 12.1 验收结果
- 金标 65/65（Java 探针逐字节：ladon/argus551 空与非空 stub/heliosV5/medusaV5/hashF13v5/AesV3V5×4 wordSize/deriveKey；标准向量：SM3/AES FIPS-197/AES-CBC/CTR 对拍 node crypto/gzip 对拍 zlib/b64 padding；青果同源对拍：helios/hashF13v5/branchOfV5/ttEncrypt+自洽解包/deriveKey/dm 四件套/playerArgus）。
- live 8/8：注册（真设备）→ 搜索/分类（551 签名）→ 详情 **video_detail POST 主路直通 1000 集全量** → play → current-v5 取流 1080p（**首选形态一次成功，无需轮换**，Java 2026-11-28 口径仍有效）→ proxy 206 首窗 395ms 解密 head4=ftyp → 第二窗预取命中 460ms → 弹幕 XML（真实弹幕条目，dmArgus/dmLadon/dmGorgon 全过）。
- 混淆产物（diy/可乐短剧/lib，obf=2）二次 live 8/8：换另一部剧（102 集）同样全通，非过拟合。

### 12.2 本轮新增坑位（重写时必读）
1. **大整数精度（致命）**：series_id/vid 19 位，JSON.parse 直接舍入（7712098228769918014→…9918000）→ 详情 101000"pack ret empty"/目录 101104"该书不存在"。修复=`bigNumQuote` tokenizer 式扫描（跳过字符串字面量含 `\"` 转义）给裸大数加引号再 parse。**禁止用正则替换**：响应内嵌 recommend_info/category_schema 等转义 JSON，正则插入的裸引号会破坏外层结构导致 parse 崩、回退普通 parse 照旧舍入。search/detail/directory/stream/video_model/弹幕响应全部走 safeParseBig。
2. **argus551 PB 类对空串恒写零长字段**（PB.utf8→blob 无条件添加；installId 在 playerHeaders 里恒空串 → 真实请求 x-argus 必含空 f16），与 medusa protoFieldStr（空值跳过）语义不同——Java 探针 ARGUS_EMPTY 实证。漏写必挂。
3. **proxy 返回第 3 位恒 base64**（弹幕 XML 文本也要 bytesToB64），isBinary 第 5 位仅二进制 body。
4. ttEncrypt 探针合成向量需先施加位翻转链逆变换（deriveKey 会先变换再 hexOf）。
5. deriveKey/decodeKey 对拍：Java deriveKey 是位翻转链（a=85/b=246 交替更新），照抄勿用青果版口径臆测。

### 12.3 与 demo Java 的已知偏差（均为青果实测教训的移植，算法零偏差）
- v5 抖动加同秒约束（offset 上限=同秒剩余毫秒；demo 是 0..1023 可能跨秒）。
- 软拒重注册收紧为"仅空响应触发一次"（demo 是 v1-argus 全形态失败后才转）。
- 取流前 prepare 预热+首窗预取（demo 在 proxy 首次请求时才做，真机会超 45s 预算）。
- `_cencDecrypt` 宿主加速 + 纯 JS 兜底（demo 纯 Java 无此问题）。
- 目录兜底额外提取 book_info 补元数据（demo 只取 item_id，目录响应自带书名/封面，纯增强）。


---

## 附：2026-12-29 取流接口源修复记录（对齐蓝图 hongguoTV-tsukiyo）

**现象**：搜索/分类/详情（`video_detail`）与弹幕正常，`play` 取流全部形态返回 HTTP 200 空体。

**根因与修复**（对照蓝图 `kotlin-tv` `Signer.kt` / `MobilePlayback.kt` / `DeviceRegister.kt` 及金标 `signing-v5-*`）：

1. **`xhs_sign.js` 三处签名缺陷**：
   - `medusaV5` 旧信封：`field21` 312→369、计数块 `305/4/694367/1621072674`、补 `deviceToken`（f5/f16）、36 字段
     `deviceInfo` 与完整 `env` 信封，`aid` 固定 `8662`。
   - `pbFieldSint` 原先 `BigInt.asUintN(32, z)` 截断为 32 位，会把 `f25` 进程启动毫秒时间戳（约 1.8e12）和
     `f3` 高半区随机数截坏；改为 64 位 `BigInt.asUintN(64, z)`（该函数仅 `medusaV5` 使用，不影响 `argus551`）。
   - 补 `pbFieldFloat`（wire type 5 定长 32 位小端），`heliosV5` 的 `aid` 固定 `8662`。
2. **播放身份与搜索身份分离**：搜索（`aid=1967` `appSearchPage`）与详情（`video_detail`）保留原身份不动；
   取流、`directory` 与 `video_model` 改用独立 `aid=8662` 播放设备（`novelread` / `update_64` / `25053RT47C` /
   `7.1.3.32`（71332），`ttEncrypt` 提交到 `log5-applog-lf.fqnovel.com/service/2/device_register/`，
   `Content-Type: application/octet-stream;tt-data=a` + `log-encode-type: gzip` + `x-ss-stub`）。
   独立持久化键 `xhs_play_device_8662_v1`、独立软拒轮换 `rotatePlayDevice()`（`stream` 空响应软拒改轮此设备）。
3. **抖动与形态**：`v5Jitter` 改为蓝图 `0..1023` + 固定 `ts`（12.3 节「同秒约束」过时作废）。
   `current-v5` 用 `74732/7.4.7.32` + 扁平 body，`preload-v5` 用 `74532/7.4.5.32` + `mixed_video_id_map` body；
   两者统一解析出 `model` 后包装为 `JSON.stringify({ code: 0, data: { video_model: model } })` 供 `pickStream`
   消费（原 `preloadModelV5` 直接返回原始串会因 `pickStream` 找不到 `data.video_model` 而判失败）。UA `okhttp/4.12.0`。
4. **验证**：蓝图金标全过，`test/smoke.mjs`（金标 + home/search/detail/play/proxy 双窗 206 解密/弹幕）全通过。


## 2026-12-30 CENC 首窗超时根因与纯二进制桥修复记录（西红柿短剧）

- 真机模拟器实测现象：短剧源切到「西红柿短剧」点播，首窗 1MB 在旧链路耗时 33.3s（`streamFull w@0 cost=33284ms`），远超 ExoPlayer HTTP 读超时（8s）与详情页内嵌预览超时（约 12~13s），播放器触发多次超时重连、报 `Source error`，详情页自动切源到海马剧场（用户观感为西红柿播不了/串台）。
- 分项计时实测拆解（西红柿实测 4430 样本、单窗 961 样本）：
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