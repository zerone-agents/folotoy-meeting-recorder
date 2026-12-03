# Recording End Time Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 固件持久上报包含暂停的录音会话结束时间，使相邻录音按真实会话间隔归集，同时保持旧录音、确认和删除语义兼容。

**Architecture:** 在可信开始时间上绑定本次启动的单调时钟，停止时冻结结束值，写入独立 NVS 元数据并通过有效 seal 决定是否可用。服务端新增明确的 v2 提交路径，将结束字段与音频收据一起持久化；归集、预览和跨度展示共享区间计算，缺失结束仍兼容估算。

**Tech Stack:** ESP32-C3 / ESP-IDF 5.5.3、C、NVS、LittleFS、现有 SCR1/Opus 与 HTTPS；Node.js ≥22.13、Hono、SQLite、现有轻量页面与 Node test runner。

**Spec:** [录音实际结束时间与合集连续性](../specs/2026-12-03-recording-end-time-design.md)，2026-12-03 用户评审通过：Standards 0、Spec 0。代码基线 `c6a0945ad10d0cb96247d4e6242b32518a03fe2e`，设计提交 `2902541`。

**Status:** 2026-12-03 本会话完成任务 1–7 和任务 8 的本地构建、文档部分；服务发布、生产部署和新版设备验收尚未执行。详见 [验收记录](../../../research/2026-12-03-recording-end-time-validation.md)。复核修订记录与构建产物以该记录为准。

## Global Constraints

- UTC 为整数秒；新固件已知结束时间范围 `1735689600..4102444800`；旧未知结束 MR01/MCF1 和服务端保留 `946684800..4102444800` 兼容范围。`endedAt` 非空必须有可信开始、且不早于开始。
- `endedAt = recordedAt + floor((stop_monotonic_ms - start_monotonic_ms) / 1000)`。暂停计入会话跨度；音频 `duration_ms` 和 ASR 相对时间保持原义。
- 归集条件仍为 `0 <= B.start - end(A) <= 300`。音频时长与会话跨度最多容许 **2 秒**量化差，不放宽归集阈值或夹平负间隔；30 分钟限制仍为有效音频时长。
- 新/旧结束缺失均兼容估算；元数据损坏不是缺失。没有匹配有效 seal 不发布设备结束时间；不得用重启或上传时间回填。
- 不改写 SCR1 文件头、不改变上传字节流/摘要、不复制整段音频，不新增周期写入。
- 非空结束必须走 `/meetings/:id/audio/v2` 或 `/meetings/:id/finalize/v2`，不得降级旧提交路径。既有全局 `X-Meeting-Protocol-Version` 仍为 **1**；v2 是提交路径版本，不改该头为 2。
- 收据、持久确认及删除证明绑定完整时间元数据；未确认、冲突或读回不确定均保留本地音频。旧 MR01/MR02、MCF1 可读，不承诺新数据可被旧固件读写。
- 不改历史人工边界、已发布正文/快照、有效转录；迁移不自动全库重分组、不调用模型或补投订阅。
- 先升级服务端再刷设备应用分区，保留录音和配置；本计划不授权自动合并、发版或修改生产部署。沿用已有刷机授权，物理断电仍需用户配合。
- 不在本地构建 Docker 镜像；复用云端 CI。测试默认使用合成音频、临时数据库和假供应商，真实模型/订阅验收单独记录。
- 保留原工作区未提交内容。代码在隔离分支 `codex/recording-end-time` 实施，按任务只暂存相关文件；执行前遵循 `firmware/AGENTS.md`、匹配的 Passport 技能及开发指南。

## Review Focus

1. 保存排空超时后重试或恢复采集、旧代次迟到：不能后移已冻结结束或污染下一条录音（任务 4）。
2. MR03 已写但 seal 未写、确认写入后掉电、MCF1 待清理升级：恢复后的 manifest 和删除权限必须一致（任务 4、5、7）。
3. 旧服务会忽略未知字段：v2 未支持时绝不能先走旧路由确认，再形成永久元数据冲突；确认丢失后只按原 ID 重试（任务 2、6、7）。
4. 转义键名重复、重复 HTTP 头、结束值与有效音频矛盾：不能被解析器折叠成有效或缺失时间（任务 1、2、6）。
5. 含长暂停的迟到桥接/重叠、旧备份覆盖新确认、打开旧纪要版本：区间范围、恢复屏障和历史内容不能互相矛盾（任务 1、3、7）。

---

## 文件与接口地图

已有大文件只增加必要接入，不整体重构。下列新名字在任务间固定。

| 单元 | 文件 | 责任 |
| --- | --- | --- |
| 服务端时间规则 | 新增 `server/src/recording-time.mjs` | 时间归一化、与音频时长校验、可信区间解析 |
| v2 JSON | 新增 `server/src/upload-manifest.mjs` | 有界扁平 JSON 的严格解析，拒绝解码后重复键 |
| 服务端持久化 | `server/src/{store,routes,restore,backup,tombstone}.mjs` | 新列、两条提交、收据、删除和恢复 |
| 合集/页面 | `server/src/collections/{grouping,store,minutes,admin,shares}.mjs`、`collection-ui.mjs`、`ui.mjs` | 统一区间与成员详情，保留历史快照 |
| 固件时间类型 | 新增 `firmware/main/meeting_recording_time.h` | 开始、结束与可信级别的跨层值类型 |
| 固件纯时钟状态 | 新增 `firmware/main/meeting_record_timing.[ch]` | 文件/代次绑定、冻结、恢复采集与重置 |
| 固件保存 | `meeting_network.[ch]`、`sc_core.c`、`sc_store.[ch]`、`meeting_record*` | 同锁采样、MR03、seal 门槛及恢复读取 |
| 固件确认与上传 | `meeting_receipt*`、`meeting_confirmation*`、`meeting_delete_proof*`、`meeting_cleanup_files.c`、`meeting_upload*`、`meeting_online_session*`、`meeting_store_upload*`、`meeting_runtime*`、`meeting_worker*`、`meeting_https.c` | 时间跨层传递、MCF2 与旧格式兼容、v2 不降级 |
| 可见状态 | `meeting_network.[ch]`、`sc_ui.c`、`assets/fonts/meeting_font*` | 服务不支持时提示“服务需升级”，不改变 Wi-Fi 图标含义 |
| 验证 | `firmware/tools/validate.sh`、`firmware/main/CMakeLists.txt`、既有两端测试目录 | 纳入新模块、强制运行关键 JSON 回执检查 |

时间类型固定为 `meeting_recording_time { bool recorded_at_present; int64_t recorded_at; uint8_t time_trust; bool ended_at_present; int64_t ended_at; }`；缺失字段数值为 0。`meeting_record` 和 `meeting_manifest` 保持原字段，并各追加 `ended_at_present/ended_at`，避免改动既有字段布局假设；磁盘编码始终显式进行。

## Task 1：服务端时间值、持久确认与恢复

**Files:** 新增 `server/src/recording-time.mjs`、`server/test/recording-time.test.mjs`；修改 `server/src/{store,restore,backup,tombstone}.mjs`、`server/test/{store,restore,backup,retention,collection-restore}.test.mjs`、`server/test/collection-fixtures.mjs`。

**Interfaces:** `normalizeRecordingTime(input):{recordedAt,timeTrust,endedAt}|null`（非法返回 null）；`recordingTimeFitsDuration(time,durationSeconds):boolean`；`recordingInterval({recorded_at,ended_at,time_trust,duration_ms}):{start,end,source:'device'|'estimated'}|null`。`MeetingStore.finalize(owner,id,manifest,token,validateAudio)` 和 `putAudio(owner,id,data,manifest,token,validateAudio)` 签名不变，manifest 新增 endedAt。

- [x] 写失败测试 `ended time is immutable across commit retry and recovery`：非空结束上传后 SQL、receipt、重复请求值相同；只改 endedAt 返回 conflict，原音频/收据不变。写 `legacy absence is null but corruption is rejected`，覆盖 null/缺省、可信条件、非法类型、范围、倒退。写 `audio duration tolerates two seconds only`：跨度 18 秒/有效音频 20 秒通过，跨度 17 秒失败；不限制含暂停的会话跨度到 1800 秒。

```js
const S = 1796000000;
assert.equal(recordingTimeFitsDuration({recordedAt:S,timeTrust:'trusted',endedAt:S+18},20),true);
assert.equal(recordingTimeFitsDuration({recordedAt:S,timeTrust:'trusted',endedAt:S+17},20),false);
assert.equal(normalizeRecordingTime({recordedAt:S,timeTrust:'trusted',endedAt:S-1}),null);
```

- [x] 从 `server/` 运行 `node --test test/recording-time.test.mjs test/store.test.mjs test/restore.test.mjs test/backup.test.mjs test/retention.test.mjs test/collection-restore.test.mjs`，确认新断言因能力缺失失败。
- [x] 实现三个纯函数及可重复迁移 `meetings.ended_at INTEGER`。两条提交在确认前校验同一组时间并完整比较；非空结束需要校验器返回的有效时长，缺少返回值时直接用现成 `validateAudioStructure(audio)`，不得跳过。查询/取消等所有 receipt 经统一函数输出。补齐 `job/adminGet/adminPage/adminList` 等显式列投影、删除 SQL 和墓碑完整性检查。
- [x] 扩展恢复：安全状态库保持只读，通过 `PRAGMA table_info` 把旧库缺列投影为 `NULL AS ended_at`，仅迁移输出副本。测试旧备份/最新非空确认不能静默恢复为 null、字段差异拒绝、删除后字段清空、旧库重复迁移和保留期起点不变；重跑前述命令通过。有效音频测试使用 `addAudioSource`/`sampleOgg()`，不用假字符串证明时长校验。
- [x] 仅提交本任务文件，消息 `feat: persist immutable recording end metadata`。

## Task 2：v2 上传入口和严格解析

**Files:** 新增 `server/src/upload-manifest.mjs`、`server/test/upload-manifest.test.mjs`、`server/test/recording-end-routes.test.mjs`；修改 `server/src/routes.mjs`、`server/test/{routes,whole-audio}.test.mjs`。

**Interfaces:** `parseFinalizeManifest(text:string):object`，非法抛 `SyntaxError`，由路由映射为 400。固定路由 `PUT /meetings/:id/audio/v2`、`POST /meetings/:id/finalize/v2`；共用任务 1 的 store；整文件 v2 响应头 `X-Meeting-Upload-Mode: whole-v2`，旧入口保留 `whole-v1`。

- [x] 写 `v2 commits identical timing through whole and chunk uploads`，验证两种协议返回 `endedAt`、查询及取消返回同一字段。写 `escaped duplicate endedAt is invalid`，载荷含 `"endedAt"` 和 `"end\u0065dAt"`；重复同值也拒绝。补非有限/字符串/负数时间、重复合并 HTTP 头、空头、请求取消、跨设备访问和 header protocol version 仍为 1 的反例。

```js
assert.throws(() => parseFinalizeManifest(String.raw`{"endedAt":1796000380,"end\u0065dAt":1796000380}`),SyntaxError);
assert.equal(receipt.manifest.endedAt,1796000380);
assert.equal(response.headers.get('X-Meeting-Protocol-Version'),'1');
```

- [x] 在 `server/` 运行 `node --test test/upload-manifest.test.mjs test/recording-end-routes.test.mjs test/routes.test.mjs test/whole-audio.test.mjs`，预期新路径 404 或解析断言失败。
- [x] 为 v2 实现有界扁平 JSON 解析：复用 `bounded(req,8192)`，逐个完整解析键和值，按解码后的键拒重，限定既有 manifest 字段加 endedAt；不用正则数原始键名，也不改变全部管理接口 JSON 处理。HTTP endedAt 使用十进制整数严格解析；复用原认证、权限、请求时限和事务。`validateUploadedAudio` 返回已有 `{format,durationSeconds}`，避免重复转换。
- [x] 重跑测试通过；验证旧入口仍接受旧设备且回执增加 null 不影响旧字段，v2 缺结束也为 null。对非法结束值不留下新确认或覆盖既有数据；整文件与分块相同 ID 的跨协议重试仍幂等。
- [x] 提交，消息 `feat: add versioned upload commits for recording end time`。

## Task 3：共享录音区间、合集与页面

**Files:** 修改 `server/src/collections/{grouping,store,minutes,admin,shares}.mjs`、`server/src/{collection-ui,ui}.mjs`；测试 `server/test/{collection-grouping,collection-membership,collection-migration,collection-minutes,collection-routes,collection-ui,collection-share,collection-transcript,ui-workflow}.test.mjs`。

**Interfaces:** 全部区间判断消费任务 1 的 `recordingInterval(row)`；预览与成员详情增加 `endedAt:number|null`、`interval:{start,end,source}|null`。单段 `recordingTime` 增加 endedAt/interval。新累计结果 `coverage.wallClockSource:'device'|'estimated'|null`；时间不可靠时跨度仍为 null。新分组依据 `rule:'trusted-gap-v2'`。

- [x] 写长暂停反例：A 的 `start=S,duration_ms=20000,ended_at=S+380`；B 的 `start=S+440,duration_ms=20000,ended_at=S+460`。断言归组为一组、有效总时长为 40 秒、会话跨度 460 秒；去掉 A.ended_at 时按旧规则保持两组。写同 owner 的 gap 0/300/301、实际重叠、相同起点、跨日、迟到桥接和手动边界，断言 `affectedAutomaticRecords` 包含实际需重算的全部成员。

```js
assert.deepEqual(groupRecordings([A,B]).map(g=>g.recordingIds),[['A','B']]);
assert.equal(groupRecordings([{...A,ended_at:null},B]).length,2);
assert.equal(recordingInterval(A).end,S+380);
assert.equal(minutes.coverage.durationSeconds,40);
assert.equal(minutes.coverage.wallClockSeconds,460);
```

- [x] 在 `server/` 运行 `node --test test/collection-grouping.test.mjs test/collection-membership.test.mjs test/collection-migration.test.mjs test/collection-minutes.test.mjs test/collection-routes.test.mjs test/collection-ui.test.mjs test/collection-share.test.mjs test/collection-transcript.test.mjs test/ui-workflow.test.mjs`，确认新时间判断/展示断言失败。
- [x] 替换 gap、overlap、affected-component 的独立估算；basis 记录原始输入、采用的结束点及来源。把 endedAt 传给纪要输入元数据与新分享快照；新 coverage 墙钟跨度取最后一段结束，任一采用估算则来源标 estimated。页面预览直接用成员 interval；详情文案区分“会话结束”“结束时间（估算）”“有效录音时长”，侧栏和 ASR 时间格式不变。
- [x] 测试打开已有 v1 纪要和分享时正文、TXT 字节及 input hash 不变；人工名称、编辑草稿、手动分组和版本屏障不被迁移或新 UI 改写。默认/历史版本的时间说明与其覆盖成员一致。重跑上述命令，通过后再做任务 7 的浏览器检查。
- [x] 提交，消息 `feat: group recordings by observed session end`。

## Task 4：固件时钟冻结、MR03 与封口恢复

**Files:** 新增 `firmware/main/meeting_recording_time.h`、`meeting_record_timing.[ch]`、`firmware/tests/meeting/test_record_timing.c`；修改 `meeting_network.[ch]`、`sc_core.c`、`sc_store.[ch]`、`meeting_record.[ch]`、`meeting_record_nvs.[ch]`、`main/CMakeLists.txt`、`tools/validate.sh`；测试 `test_network.c`、`test_record.c`、`test_record_nvs.c`、`test_store_cleanup_integration.c`（以上短名均位于 firmware 对应目录）。

**Interfaces:**

- `bool meeting_network_trusted_time_anchor(int64_t *epoch_seconds,uint64_t *monotonic_ms)` 同锁取值；原 trusted_time API 保留 wrapper。
- `bool meeting_record_timing_begin(meeting_record_timing *,uint32_t file_id,uint64_t generation,bool trusted,int64_t epoch,uint64_t monotonic_ms)`；`bool meeting_record_timing_freeze(meeting_record_timing *,uint32_t file_id,uint64_t generation,uint64_t monotonic_ms,meeting_recording_time *out)`；`bool meeting_record_timing_resume(meeting_record_timing *,uint32_t file_id,uint64_t generation)`；`void meeting_record_timing_reset(meeting_record_timing *)`。
- `bool meeting_record_nvs_end_timed(nvs_handle_t,uint32_t file_id,uint8_t intent,const meeting_recording_time *)`；`esp_err_t sc_store_end_timed(uint32_t ui_end_time,uint8_t intent,const meeting_recording_time *)`；原 end_intent/sc_store_end 保留未知结束 wrapper，不能伪造已知值。
- `bool sc_store_record_timing(uint32_t file_id,const meeting_snapshot *,meeting_recording_time *out)` 在来源已固定、快照已校验时使用；旧 `sc_store_record_time` 仅保留开始时间读取。

- [x] 写 `freeze includes pauses and survives drain retry`：可信 S、单调 1000ms 开始，在 381000ms freeze 得 S+380，再在 501000ms 重试仍 S+380；错误 file/generation 返回 false 且状态不变。实际 resume 后再 freeze 可更新未提交结束。未知开始/单调倒退产生成功冻结但 ended_at_present=false，区别于错代次失败。MR03/NVS 测试覆盖 ends 与 intent 同次提交、模糊写回后相同值重试、改结束拒绝。

```c
assert(meeting_record_timing_begin(&clock,7,1,true,1796000000LL,1000));
assert(meeting_record_timing_freeze(&clock,7,1,381000,&time));
assert(time.ended_at_present && time.ended_at==1796000380LL);
assert(meeting_record_timing_freeze(&clock,7,1,501000,&time));
assert(time.ended_at==1796000380LL);
assert(!meeting_record_timing_freeze(&clock,7,2,501000,&time));
```

- [x] 在 firmware 目录定向编译新纯模块：`cc -std=c11 -Wall -Wextra -Werror -Imain tests/meeting/test_record_timing.c main/meeting_record_timing.c -o /private/tmp/meeting-record-timing-test`，运行产物并确认新增断言失败。其余定向编译复用 validate.sh 对应现有 cc 行；不要使用不存在的测试组选项。
- [x] 实现 MR03 48 字节显式布局：0..35 沿用 MR02，36..43 存结束秒，44..47 为 CRC；读 MR01/MR02 结束未知。新建文件时绑定 identity 并递增会话代次，暂停/继续沿用该会话代次；实际停止成功后、writer drain 前 freeze，暂停直接保存同样冻结；只有确实恢复采集才 resume，未成功停止不能提前冻结。结束 intent 与时间一次提交且回读；不增加每帧/周期 NVS 写入。
- [x] 扩展真实文件/NVS store 集成：分别在元数据前、元数据后/seal 前、seal 后失败/重启，断言对外 unknown/unknown/原值；seal 身份/帧数/字节/原因不匹配拒绝，不重写头、不凭恢复补造 seal。现有 loss/incomplete 原因和续录状态保持。激活 IDF 后运行 `./firmware/tools/validate.sh --static`，新测试和既有恢复测试都通过，关键 JSON 检查不得 SKIP。
- [x] 提交，消息 `feat: freeze and persist recording session end time`。

## Task 5：完整时间跨层传递、MCF2 与删除证明

**Files:** 修改 `firmware/main/meeting_receipt*`、`meeting_confirmation*`、`meeting_delete_proof*`、`meeting_cleanup_files.c`、`meeting_upload.[ch]`、`meeting_upload_session.[ch]`、`meeting_online_session.[ch]`、`meeting_store_upload.[ch]`、`meeting_runtime.[ch]`、`meeting_worker.c`、`sc_store.[ch]`；对应 tests/meeting 的 upload/session/runtime/worker/receipt/confirmation/delete_proof/cleanup/retirement 测试及 `test_store_cleanup_integration.c`。

**Interfaces:**

- `meeting_store_upload(uint32_t file_id,const meeting_online_config *)`、`meeting_runtime_upload(uint32_t file_id,const meeting_online_config *)` 不再接收外部时间。worker 不在 source pin 前自行读取时间；store_upload 在 acquire + prepare_snapshot 后调用任务 4 的 `sc_store_record_timing`。
- online_session、upload_session、三个 upload_manifest 函数、delete_proof_prepare、sc_store_check_confirmation 原三项时间参数统一替换为 `const meeting_recording_time *time`，其余参数及返回类型不变。
- `MEETING_CONFIRMATION_LEGACY_SIZE=140`、`MEETING_CONFIRMATION_SIZE=148`。MCF2 保留旧字段偏移，131 为结束存在位，132..135 为零，136..143 为结束秒，144..147 为 CRC；MCF1 仍按原140字节校验。
- `meeting_confirmation_decode(const uint8_t *,size_t length,meeting_confirmation *)`；IO `read(void *,uint8_t *,size_t capacity,size_t *length):int`、`write_sync(void *,const uint8_t *,size_t length):bool`；encode 输出固定新版大小。两套 confirmation/delete-proof NVS 后端一起升级。

- [x] 写 `legacy confirmation cannot prove a new end`：MCF1 与结束未知 manifest 匹配，不能匹配有结束值；语义相同的旧确认可回读后迁移 MCF2，不因编码字节不同拒绝。新 MCF2 任意 ends/presence/CRC/长度差异不授权清理。写 `confirmation must match durable recording timing`，服务器收据中的结束即使自洽，但与 record/seal 不同，也不能写成本地删除许可。

```c
assert(meeting_confirmation_decode(legacy_mcf1,140,&old));
assert(!old.manifest.ended_at_present);
assert(!meeting_receipt_matches(&new_known_end,&old.manifest,true));
assert(meeting_confirmation_decode(new_mcf2,148,&restored));
assert(meeting_receipt_matches(&new_known_end,&restored.manifest,true));
```

- [x] 运行 `./firmware/tools/validate.sh --static`，记录新增失败。为跨层接口变化同步测试桩原型；签名编译错误须解决后再判断行为断言红绿。
- [x] 实现 manifest 值与相等性、按长度读取、语义比较后等价旧格式迁移；提交与回读检查完整值。sc_store_confirm_upload/check_confirmation/cleanup 从持久源事实重建时间，而非信任传入 receipt 字段。取消/手动删除证明仍用独立命名空间；retirement 的双读和规范化编码核对适配新版。旧快照/恢复投影不会在上传重试时获得新的结束值。
- [x] 重跑 static，覆盖确认写后重启、来源缺失但持久删除证明存在、取消返回 committed、错误旧确认和旧待清理队列。确认无 cJSON/upload_e2e 检查跳过；记录无 seal 时跨重启重传均为 null。
- [x] 提交，消息 `feat: bind recording end to receipts and cleanup proofs`。此时尚未完成 v2 wire 接线，不刷这一中间版本。

## Task 6：固件 v2 传输和不降级提示

**Files:** 修改 `firmware/main/meeting_https.c`、`meeting_upload_protocol.[ch]`、`meeting_upload_session.c`、`meeting_worker.[ch]`、`meeting_network.[ch]`、`sc_ui.c`，需要时用既有生成器更新 `firmware/assets/fonts/meeting_font_16.c`、`meeting_font_chars.txt`；测试 `test_https.c`、`test_upload_protocol.c`、`test_upload_session.c`、`test_receipt_json.c`、`test_upload_e2e.c`、`test_network.c`、`test_worker.c`、`test_ui_chinese.py`。

**Interfaces:** manifest.ended_at_present 决定 v2 路径；whole header 为 `X-Meeting-Ended-At`，分块 JSON 为 endedAt。新增 `MEETING_UPLOAD_UNSUPPORTED`，worker 汇总 `upgrade_required`，网络向现有状态 getter 提供 `MEETING_NETWORK_UPGRADE_REQUIRED`；UI 文案“服务需升级”。继续使用既有退避与录音抢占，不新增轮询任务。

- [x] 写 `known end never commits via v1`：假旧服务拒绝两个 v2 路径，断言没有 `/audio` 或 `/finalize` 的提交、没有确认/删除；未知结束仍用旧路径。写 whole→chunks 后最终路径仍为 finalize/v2、取消/超时不修改结束时间、合法回执必须精确回显、重复 endedAt 即使同值也拒绝。

```c
assert(v1_commit_count==0);
assert(local_audio_exists);
assert(!strcmp(finalize_path,"/meeting-service/meetings/12345678-1234-4123-8123-123456789abc/finalize/v2"));
```

- [x] 运行 static，确认新增路径、回执及 UI 状态断言失败。test_https 用实际 HTTP-client 桩验证发送头、模式头识别和路径，不只匹配源码文本。
- [x] 实现两个提交路径、扩大必要有界 JSON/路径缓冲、发送结束字段；保持全局协议头为1。v2 不支持和缺少结束回显不能变成成功或调用旧提交；whole v2 可在支持 v2 finalize 的条件下走分块，最终仍按完整回执校验。只有明确 v2 路由不支持才显示“服务需升级”；身份不存在、普通断网、代理错误或元数据冲突仍报各自失败，不误报升级。
- [x] 测试 unsupported 状态保留本地文件、暂停/录音仍可用、正常新版确认后错误状态清除；30分钟上传失败不自动误启动下一段。运行 static 及中文字符覆盖检查，若缺字用已验证字体源及生成器补齐，再做任务8的实屏核验。
- [x] 提交，消息 `feat: upload observed end times through v2 commits`。

## Task 7：跨语言、真实 HTTP 与页面回归

**Files:** 新增 `server/test/recording-end-http.test.mjs`、`firmware/tests/meeting/test_end_time_receipt_bridge.c`、`firmware/tests/meeting/test_end_time_http.sh`；修改 `firmware/tools/validate.sh`、`server/test/{collection-e2e,collection-transcript}.test.mjs`；记录到新 `research/2026-12-03-recording-end-time-validation.md`。

**Interfaces:** `test_end_time_http.sh` 编译使用真实 C receipt/confirmation 编解码的测试桥，CLI 为 `bridge expected-manifest.json receipt.json confirmation.bin`，三者是测试临时文件；0 表示精确匹配、MCF2 写入并回读成功，非零表示失败。将可执行路径通过测试专用 `MEETING_TEST_RECEIPT_BRIDGE` 传给 Node HTTP 测试。该脚本是必须运行的跨语言门禁，不暴露生产故障接口；常规 npm test 即使没有 C 桥也必须完成全部 Node HTTP 断言，不能跳过整项测试。

- [x] 写 `real HTTP receipt matches firmware codec after restart`：临时文件库+真实 loopback HTTP、合成 SCR1，分别走 whole/v2 和 chunks+finalize/v2；回执送真实 C 解析器并编解码 MCF2。丢弃一次最终响应，重启服务/重新启动 C 进程后原 ID 重试仍相同。用冻结在 c6a0945 行为的旧端夹具拒绝 v2，核验未 committed；切到新版路由后相同 ID 成功。

```js
assert.equal(response.status,200);
assert.equal(receipt.manifest.endedAt,1796000380);
assert.equal(bridgeResult.status,0);
assert.deepEqual(retriedReceipt.manifest,receipt.manifest);
assert.equal(legacyCommittedCount,0);
```

- [x] 运行 `bash firmware/tests/meeting/test_end_time_http.sh` 和从 server 执行 `node --test test/recording-end-http.test.mjs test/collection-e2e.test.mjs test/collection-transcript.test.mjs`，缺桥、实际 C 解析失败、ACK/结束不一致均须非零失败，不用自造 JS parser 冒充固件验收。
- [x] 接入临时监听器和清理钩子，测试库/文件/端口均隔离；C 桥只验证编解码边界，不声称覆盖 ESP TLS 或无线链路。合集集成用受控时钟驱动长暂停两段反例，保留真实音频时长校验；加入旧快照正文/TXT hash不变和相同合集 ID 的新版订阅事件断言。
- [x] 另将本地 Git 中的 `c6a0945` 服务端导出到临时目录，按其 lockfile 准备依赖，运行同一 v2 拒绝→升级→重试流程，读取旧库确认没有提前 committed，再由新服务迁移该库并确认原 ID。记录实际基线提交和结果；这一步使用真实基线服务，不能用前面的兼容夹具替代，也不构建 Docker。若基线无法启动，明确留下此项未完成，不将夹具结果写成旧版实测。
- [x] 通过后运行 server 的 `npm test` 与激活 IDF 的 `./firmware/tools/validate.sh --static`。在本地浏览器检查展开成员/手动预览的开始结束、跨日与估算提示、旧版本/编辑草稿保护；不调用真实模型，不发生产订阅。记录实际执行的门禁、计数及未覆盖的硬件条件。
- [x] 提交，消息 `test: verify recording end protocol across service and firmware codecs`。

## Task 8：完整构建、分阶段上线与实机验收

**Files:** 更新任务7的验证记录、`docs/firmware-releases.md`、`deploy/README.md`、`server/BACKUP.md`，写清服务端先部署、旧库读取、新结束确认与禁止静默降级。不修改固件官方历史 changelog 来代替功能说明。

**Interfaces:** 交付保留 `Build / Host tests / Device tests / Unverified` 四类证据。刷写只使用本次验证构建中的应用镜像与已核对应用地址 `0x10000`；分区不匹配停止刷写，不使用 full.bin 或 erase_flash。

- [x] 先执行预检：`node --version` 满足 ≥22.13；`idf.py --version` 为 ESP-IDF 5.5.3；`test -f "$IDF_PATH/components/json/cJSON/cJSON.c"` 成功。五个 Passport 技能必须可用；若环境缺失由 setup 技能修复，不能将被跳过的测试写成 PASS。
- [x] 从仓库根运行 `MEETING_EXTRA_SDKCONFIG_DEFAULTS="$PWD/firmware/sdkconfig.meeting-upload.defaults" ./firmware/tools/validate.sh --all`，核对 Host tests PASS、Firmware build PASS、完整镜像校验和关键 JSON 检查未跳过。运行 `npm test`（server目录）及 `git diff --check`。如本地工具链确有阻塞，明确未完成并由已有云端固件CI补验，不在本地构建 Docker。
- [ ] 完成代码审核和授权后的服务端发布，由用户部署或在已经授权的环境部署；验证 `/health` 对应发布版本、两条 v2 的合成上传与确认成功后，再使用 Passport device-test 刷应用。未获发布/部署授权时先交付待验固件和服务端，保持这一项未勾选；不能为完成计划擅自修改线上或假称设备端到端通过。
- [ ] 实机第一轮：录10秒→暂停6分钟→继续10秒→保存，1分钟内开始并保存20秒第二段；记录设备单调值、结束UTC、服务端回执与合集区间。验证40秒左右有效音频、包含暂停的会话跨度、同一合集、上传确认后清理，前中后空间无额外整份占用。再测暂停直接保存与保存后重启补传；物理断电需通知用户操作，故障点精确交错仍以任务4注入测试为证。
- [ ] 实机第二轮：真实录满30分钟自动保存、上传、确认、下一段自动开始；测第一段停止到第二段开始空档，核对它不被算入第一段或有效音频。新版正式链路正常时，再按现有授权用无敏感测试音频验证模型/驾驶舱同一记录更新；无法使用真实模型/接收端时保留未验证状态。
- [x] 更新验证记录，列出服务/固件提交与可读版本、原始日志的脱敏位置、录音身份、三时点及所有未执行项；人工时间观察、主机测试、构建和设备结论分开。提交，消息 `docs: record recording end time acceptance and rollout`。推送/提PR/发布按用户下一步指令执行。

## 执行次序与自查结果

- 任务1→2→3先收口服务；任务4可在任务1接口冻结后独立推进；任务5依赖4，任务6依赖2和5；任务7依赖3和6；任务8依赖前述门禁并按服务端先、设备后的顺序进行。共享文件由同一执行者集成，不能同时修改 store/sc_store/validate.sh。
- 设计第2–4节对应任务1、2、4、5、6；第5节对应任务3；第6–7节对应任务7、8及各故障测试。没有把缺失结束改为禁止归集，也没有增加周期检查点。
- 已检查签名/字段/路由一致性、关键测试覆盖和读写格式兼容；此处原始自查是文档核对；实际执行、修订和门禁结果见验收记录，未勾选的上线/设备项目仍未完成。
