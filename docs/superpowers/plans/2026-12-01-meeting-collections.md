# 连续录音合集与增量纪要 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将同设备时间连续的录音归为可追溯合集，逐段增量更新纪要，并安全更新驾驶舱里的同一条记录。

**Architecture:** 源录音、ASR 版本与合集累计版本分开保存；归集和发布用短数据库事务，模型与下载在事务外执行。两端通过不可变快照、单调来源版本、非终态内容撤销及永久墓碑协作。先交付兼容旧事件的驾驶舱，再部署默认关闭合集模式的会议服务，通过跨服务验收后激活。

**Tech Stack:** 会议服务：Node.js ≥22.13.0、ESM、SQLite、Hono、现有 Agent Runtime 和 StepFun 适配器；驾驶舱：Next.js、TypeScript、Drizzle/PostgreSQL 17、Vitest。保持现有轻量工作台，不改固件。

**Spec:** [已通过用户复审的设计](../specs/2026-12-01-meeting-collections-design.md)。执行时同时阅读设计和本计划；设计决定产品语义，本计划固定模块接口、任务边界和验证方法。

## Global Constraints

- 执行方式沿用用户选择的“本会话直接实施”：计划审核后使用 `superpowers:executing-plans`，不重新选择执行方式。
- 会议服务基线 `ac817b636c5dc48e08341460059f213c013f544e` / `v0.1.20`；驾驶舱规划基线 `b21413d5bd291964f2fbe01284040fa480f07c4e`。开工重新核对 HEAD；若有变化先核对相关差异，不覆盖其他工作。
- 原会议工作区存在无关修改。实施分别建立 `codex/` 隔离分支；驾驶舱使用独立可写检出。本文代码路径以各仓库根目录为准，命令明确工作目录。
- 自动归集只取服务端认证得到的 `owner`、可信开始时间和校验音频时长；间隔 **0–300 秒，含边界**。不改上传确认，不拼接音频，不对有效转录重复 ASR。
- 首段总结；后段只输入上一版结构化累计纪要和新段转录。保留 meeting-minutes 结构、空 tools、65,536 输出 token、200,000 码点输入上限及现有 1 MiB 响应/诊断限制；不得偷偷截断或恢复小阈值分批。
- 保留期按源段首次成功纪要覆盖时间计时，起点不可重置；到期等同删除入口。处理状态、追加、编辑、重试和恢复不得延期。
- 旧单段分享不扩权；新分享冻结版本与成员。驾驶舱人工字段、任务和本地乐观锁版本独立于上游版本。
- 合集开关持久保存、迁移后默认关闭，不新增必填环境变量；接收端能力未确认不得启用。旧任务冻结原处理模式。
- 不在本地构建 Docker 镜像。常规测试不调用真实模型、不投递生产订阅；真实内容验收另用用户指定且授权的已有转录，明确记录证据边界。

## Review Focus

1. 删除 B 后重建失败、旧下载晚到、重建成功：旧正文不得复活，同 ID 可接收更高安全版本；覆盖历史拆合来源（任务 2、5、11）。
2. `transcribed` / 重处理失败段到期，以及读取拒绝导致事务回滚：返回拒绝时墓碑、撤销水位和 outbox 必须已经提交（任务 5、9）。
3. 迟到桥接、同时间歧义、人工拆分后新段到达：成员唯一、顺序和稳定 ID 正确，人工调整不被自动推翻（任务 4、7）。
4. 模型响应晚到或租约丢失，同时追加、删除、重转录：拒绝旧发布，复用有效前缀，完整保留旧条目的去向（任务 6、7）。
5. 新内容先于撤销、迁移后旧事件晚到、旧备份恢复：先落安全屏障，保持人工字段且拒绝旧内容回写，不因恢复延后到期（任务 2、3、8、9、11）。

---

## 文件与接口地图

以下是新增模块边界；已有大文件只接入调用，不顺手全面重构。测试辅助代码放在测试目录，不暴露生产故障注入接口。

| 仓库 | 新增文件/目录 | 责任；现有接入点 |
| --- | --- | --- |
| 两端 | `docs/contracts/meeting-collection-events-v1.json` | 同一份正反例契约夹具，包含普通更新、撤销、终态、原单段删除与冲突载荷 |
| 驾驶舱 | `src/server/meeting/collection-event.ts`、`collection-source.ts` | 事件校验；持久屏障和下载后 CAS；由 `folotoy-webhook.ts` 调用 |
| 驾驶舱 | `scripts/smoke-collection-webhook.ts` | 接入现有 `scripts/smoke-real-db.ts` 的真实数据库并发场景，复用其临时库生命周期 |
| 驾驶舱 | Drizzle 新迁移及对应 meta | 修改 `src/server/db/schema.ts`，存来源屏障、事件 hash、替代关系和人工改名标记 |
| 会议服务 | `server/src/collections/schema.mjs`、`grouping.mjs`、`store.mjs` | 数据迁移、纯时间归集、成员事务与预览；`MeetingStore.collections` 为边界 |
| 会议服务 | `server/src/recording-lifecycle.mjs` | 删除/到期、依赖失效和事务性读写检查；由旧 store、routes、maintenance 及合集共享 |
| 会议服务 | `server/src/runtime-request.mjs`、`collections/minutes.mjs` | 提取原有有界 Runtime 调用；累计输出、条目去向和跨源证据校验 |
| 会议服务 | `server/src/collections/worker.mjs` | 合集租约、逐段检查点、发布；共享现有 worker-pool 并发预算 |
| 会议服务 | `server/src/collections/shares.mjs`、`events.mjs`、`routes.mjs` | 冻结分享、事务 outbox、订阅能力与管理/公开接口 |
| 会议服务 | `server/src/collections/restore.mjs` | 新状态的验证、恢复、保留期权威回放；接入现有 restore/backup |
| 会议服务 | `server/src/collection-transcript-format.mjs`、`collection-ui.mjs` | 按原段组合 TXT；合集浏览/编辑/拆合交互，接入原 `ui.mjs` |

### 固定契约

- `SourceSnapshot = {snapshotId, collectionId, revision, membershipEpoch, members:[{recordingId, transcriptVersion}], inputHash}`；有序 members 是完整模型输入依赖，不能用最终引用代替。
- `CollectionEventV1 = {protocolVersion:1, event, eventId, sourceType:'collection', collectionId, sourceVersion, revokedThroughVersion, ...}`。版本都是非负安全整数，`sourceVersion>=1`、`0<=revokedThroughVersion<=sourceVersion`。内容事件另有 `snapshot:SourceSnapshot`、`title`、`completedAt`、`shareUrl`、受权限控制的 `downloadUrls`；完成快照版本必须高于撤销水位。
- `event` 取设计中的四类生命周期事件或 `meeting.minutes.completed`；merged 必须带 `mergedIntoCollectionId`。原单段终态用 `{protocolVersion:1,event:'meeting.recording.deleted',sourceType:'recording',eventId,meetingId}`，不强行给旧单段内容补版本。
- 内容载荷可带 `supersedes:[{sourceType:'recording'|'collection',id}]`，只接受同一已认证来源且已验证的替代关系；集合中的录音 ID 不自动代表获准下载全文。
- 自动归集改变成员时可先发送带替代关系的 changed 事件；接收端不能等新纪要成功才隐藏被吸收来源。`members` 与来源替代关系独立：删除源内容用完整依赖索引决定清理，不以是否在当前列表中为准。
- 接收端使用 `collection:<collectionId>` / 原 recording ID 两种来源键。`sourceVersion` 不是累计 `revision`，成员变化/撤销也消耗事件版本。payload hash 为固定字段规范化 JSON 的 SHA-256，两端使用同一契约夹具校验；同事件 ID 或同来源版本不同 hash 都拒绝。
- 受控下载返回快照身份响应头 `X-Meeting-Snapshot-Id` / `X-Meeting-Input-Hash`，接收端核对后才提交正文；它们不扩大原分享权限。默认不下载未授权逐字稿。
- `CollectionStore` 构造为 `new CollectionStore(meetingStore, {retentionSeconds})`，附在 `MeetingStore.collections`；只共享同一 SQLite 连接，不能嵌套 `BEGIN`。`...InTx` 方法只在调用方事务内执行，绝不外调模型/网络。
- `Group = {recordingIds:string[]}` 按可信开始时间排序；不可信单段保持自身。`ChangeSet = {affectedCollectionIds,createdCollectionIds,retiredCollectionIds}`；`Preview = {change,expectedEpochs,groups,supersedes,warnings}`，`expectedEpochs` 是 collectionId→membershipEpoch 映射；预览仅为管理员展示，不取代提交时重验权限、设备归属和版本。
- `withLiveInputs(db, recordingIds, retentionSeconds, fn)` 拥有短事务，使用一次数据库 UTC 秒：若失效，写失效状态/outbox并 **COMMIT 后** 抛 `content_unavailable`；若有效在同事务执行同步 `fn(db, nowSeconds)`。`invalidateRecordingsInTx(db, ids, reason, nowSeconds)` 不自行提交；用于显式删除和前者。所有数据读取/发布以这个边界或同等原子路径调用。

## Task 1：驾驶舱事件契约、来源状态与可重入迁移

**Files:** 新增两端契约 JSON、驾驶舱 `collection-event.ts`、`test/collection-event.test.ts`、`test/collection-schema.test.ts`；修改驾驶舱 `src/server/db/schema.ts`；用 `npm run db:generate` 产生新的 `drizzle/*` 迁移及 meta（不修改历史迁移）。

**Interfaces:** `parseCollectionEvent(value:unknown):CollectionEventV1|RecordingDeletedEvent`；`eventPayloadHash(event):string`。新增独立 `meeting_sources` 表，以认证来源 + sourceKey 唯一，存 seen/applied/revoked、lifecycle、snapshot、supersededBy、meeting row ID；内容可为空。`meeting_source_events` 存 eventId、sourceVersion、hash、pending/applied/conflict、attemptId；永久墓碑不依赖业务会议行存在。原 `meetings.version` 仍只用于人工编辑。

- [ ] 写失败测试 `collection lifecycle validates without share URLs`：`assert.equal(parseCollectionEvent(revokedFixture).event,'meeting.collection.content_revoked')`；拒绝负数/溢出版本、水位高于版本、未知合集事件、缺快照内容和同版本变更正文。记录所有支持事件的正例，原无版本单段事件继续由旧路径处理。
- [ ] 在驾驶舱运行 `npm test -- test/collection-event.test.ts test/collection-schema.test.ts`，预期缺新模块/表失败，不把无关依赖失败当红灯证据。
- [ ] 实现解析/hash及迁移；为旧单段来源建立映射，迁移已有非默认标题为人工改名，保留日期/确认状态/任务。来源标题单独保存，可撤销，不能将其复制成不可清理的人工字段；真实人工改名的内容按现有人工数据策略保留。
- [ ] 重跑上述测试；迁移两次不重复来源、不重置人工版本/标记。真实迁移约束在任务 2 的 PostgreSQL 门禁补验。
- [ ] 两仓库分别提交各自契约/迁移/测试：`docs: freeze collection event v1 fixtures`（会议仓库）、`feat: model versioned meeting sources`（驾驶舱）。仅暂存本任务文件。

## Task 2：接收端两阶段提交、撤销与永久终态

**Files:** 新增驾驶舱 `collection-source.ts`、`test/collection-source.test.ts`、`scripts/smoke-collection-webhook.ts`；修改 `folotoy-webhook.ts`、`scripts/smoke-real-db.ts`、`test/3c-meeting-webhook.test.ts`。

**Interfaces:** `acceptSourceEvent(db,event,sourceIdentity):Promise<{action:'fetch'|'done'|'stale',attemptId?,sourceKey}>` 事务提交屏障；`commitSourceContent(db,{event,attemptId,minutes,transcript,snapshotId,inputHash}):Promise<'applied'|'stale'>` 二次 CAS。`receiveFolotoyWebhook` 保持既有入口。PG 测试函数 `smokeCollectionWebhook(db):Promise<void>` 由已有临时数据库脚本调用。

- [ ] 写 `revoke 13 blocks late 12 and permits safe 14`：准备已应用 `[A,B]@12`，接收撤销 13 后断言 `minutes===null`、`revokedThroughVersion===13`；14 下载先失败，12 晚返回仍拒绝；14 重试成功后再到 13，断言 `appliedContentVersion===14` 且正文只含 A。再测完成14先到、撤销先于第一条内容、终态先到、同版本不同hash和重复ACK丢失。
- [ ] 运行 `npm test -- test/collection-source.test.ts test/3c-meeting-webhook.test.ts`，预期旧接收器忽略撤销/回写过期正文等断言失败。
- [ ] 实现来源行锁/唯一约束及两个独立事务；先清理水位内正文、自动标题、链接和历史/缓存，再在事务外下载。使用尝试 ID + 当前事件版本 + 水位 + 终态 + 快照 CAS；事件完成与正文同事务提交。来源身份由现有认证入口决定，不取 payload 自报值。保留当前下载超时，增加有限流读取；限额 1 MiB/文件，超限记录可重试错误、不提交部分正文。
- [ ] 运行上述快测及 `npm run smoke:realdb`。真实 PG 用可控制下载 Promise 验证两个并行 webhook、进程边界后重试、唯一冲突与事务回滚；旧 `fakeDb` 不具备锁/回滚语义，不能替代这个门禁。现有 CI `realdb` 使用 PostgreSQL 17，直接运行扩展后的 smoke；本地无 PG 时让 CI 执行，不为本任务构建镜像。
- [ ] 提交本任务文件，消息 `feat: fence collection delivery and content revocation`。

## Task 3：驾驶舱兼容展示、人工字段与能力声明

**Files:** 修改驾驶舱 `src/server/meeting/meeting.ts`、`subscription.ts`、`src/server/api/capabilities.ts`、`src/app/(app)/meetings/page.tsx`、`src/app/(app)/meetings/[id]/page.tsx`、`src/app/api/v1/meetings/[id]/route.ts`、`src/app/api/v1/meetings/subscription/route.ts`；测试 `3c-meeting.test.ts`、`3c-subscription.test.ts`、`3c-subscription-route.test.ts`、`collection-source.test.ts`。

**Interfaces:** 来源状态由 `getMeetingSource(db,meetingId):Promise<SourceView|null>` 返回（新增在 `collection-source.ts`）；SourceView 包含 lifecycle、stale、coverage、members、supersededBy，屏障后无正文。订阅申请声明 `capabilities:['meeting-collections-v1']`，不伪造服务端已批准；旧订阅需重新声明/管理员确认。

- [ ] 写 `four collection updates preserve one human-edited row`：`assert.equal(currentRows.length,1)`；人工 title/heldAt/status/taskIds/localVersion 不被四次内容更新覆盖。写 `legacy source superseded before late delivery`：旧行保留任务但不再列为当前会议，晚到原单段内容不解除替代标记；未知来源不得用 payload 替代他人条目。
- [ ] 运行 `npm test -- test/3c-meeting.test.ts test/3c-subscription.test.ts test/3c-subscription-route.test.ts test/collection-source.test.ts`，确认新增断言失败。
- [ ] 实现显式人工改名写入；列表隐藏被收纳来源，详情显示分段链接/版本覆盖与“内容已撤回，等待重建”。内容清理时不删除会议业务行、不触发 tasks 外键级联。能力只声明接收器已实现的协议；旧无版本单段内容保持兼容但服从墓碑/替代标记。
- [ ] 上述快测通过后执行 `npm test`、`npm run build`；浏览器在任务 11 对照真实页面检查。全量测试/build 不等于 PostgreSQL 或跨服务验收。
- [ ] 提交本任务文件，消息 `feat: display collection sources without overwriting user metadata`。此时驾驶舱可独立发布，仍兼容未升级的会议服务。

## Task 4：会议服务数据迁移、归集及人工纠正

**Files:** 新增 `server/src/collections/{schema,grouping,store,events}.mjs`、`server/test/{collection-schema,collection-grouping,collection-membership}.test.mjs`、`server/test/collection-fixtures.mjs`；修改 `server/src/store.mjs`。

**Interfaces:** `migrateCollections(db,{restoreMode=false}={})`；`groupRecordings(records,{gapSeconds=300}={}):Group[]` 是纯函数。CollectionStore 提供 `reconcileOwner(owner):ChangeSet`、`previewMembership(change):Preview`、`applyMembership(change,expectedEpochs):ChangeSet`。`Change` 是 merge/split/dissolve 的显式录音有序列表；Preview 含来源替代及版本影响。`appendCollectionEventInTx(db,collectionId,event,details):EventRef` 分配合集事件版本并入 outbox；`appendRecordingDeletedInTx(db,recordingId):EventRef[]` 为曾外发的原单段来源创建幂等删除待办。测试工厂 `collectionFixture(t):{store,addSource,close}`，addSource 接受 owner/start/trust/duration/state/transcript/minutes，使用真实临时 SQLite。

- [ ] 写 `trusted gap includes 300 but excludes 301`，断言 `groupRecordings([A,B300]).length===1`、`[A,B301]===2`；对不同 owner、负间隔、同开始、未验证、缺时长也断言分组。成员测试覆盖 B→A 乱序、桥接、重复上传、原锚点拆分、并发追加及手动拆分后的下一轮 reconcile 不变。
- [ ] 在会议仓库 `server/` 运行 `node --test test/collection-schema.test.mjs test/collection-grouping.test.mjs test/collection-membership.test.mjs`，预期新模块缺失或旧模型无法表达成员而失败。
- [ ] 建立 collections/current_members/revisions/revision_inputs/edits/jobs/shares/events/outbox/delivered_sources 表及唯一索引；正文与无正文依赖/安全元数据分开。持久字段包含 membershipEpoch、anchor、manualManaged、processingMode、sourceVersion、revokedThroughVersion。已有记录迁移为 singleton，不调用模型/补投；合法旧纪要复用为首段版本。新增录音先 singleton，只由已接受的 collections 模式任务在验证时长后触发自动重算；模式off时新接受的legacy任务不触发归集。事务只查写库。人工修改 CAS 失败返回409，改变后的组 manualManaged=true，合并保留最早创建 ID；解散保留源段并转为人工单段组。
- [ ] 重跑三项测试及 `node --test test/store.test.mjs test/whole-audio.test.mjs`；重复迁移成员不重复、模式仍关闭、上传回执不等待归集/模型。
- [ ] 提交本任务文件，消息 `feat: add stable recording collections and membership transactions`。

## Task 5：统一删除、逐段保留期和所有内容访问门禁

**Files:** 新增 `server/src/recording-lifecycle.mjs`、`server/test/collection-lifecycle.test.mjs`、`collection-retention.test.mjs`；修改 `collections/schema.mjs`、`collections/store.mjs`、旧 `store.mjs`、`index.mjs`、`maintenance.mjs`、`routes.mjs`、`subscriptions.mjs`、`retention.test.mjs`、`share-routes.test.mjs`。

**Interfaces:** 使用固定契约中的 `withLiveInputs` / `invalidateRecordingsInTx`；`expireRecordings(db,retentionSeconds):{invalidated:string[],failed:string[]}` 每段独立短事务。`startRetentionInTx(db,recordingIds,nowSeconds,basis):void` 只填 NULL；basis 为成功覆盖或设计规定的两类迁移基准。`MeetingStore` 构造接收 retentionSeconds，所有调用方用同一配置，避免 router 检查与 worker 检查不一致。

- [ ] 写 `transcribed source expires exactly at first coverage deadline`：完成首次覆盖后 ASR 重试进入 transcribed/failed，`now===start+days*86400` 必须删除；追加/编辑/重处理/拆合不变 start。写 `expired read rejection commits invalidation`：暂停 maintenance，访问旧单段/合集/分享后拒绝，重新打开 DB 断言 deleting、水位、outbox 存在。无成功覆盖保持 NULL；缺 completed_at 的有效历史用持久迁移时间，两次迁移不延后。
- [ ] 运行 `node --test test/collection-lifecycle.test.mjs test/collection-retention.test.mjs test/retention.test.mjs test/share-routes.test.mjs`，确认旧 completed-only 扫描和旧读路径反例失败。
- [ ] 删除遍历完整输入依赖及已投递来源，不只当前成员/引用；B 从 C1→C2 后删除同时撤销两者及原单段来源。部分删除保留 C 同 ID并升水位，末段删除永久终态；粗粒度撤销后的安全版本重新校验可重发，不调用额外 LLM。阻止旧任务/待发正文，清理历史/编辑/诊断/分享/缓存；外部撤销目标元数据继续保留。旧 beginDelete、维护到期均委托统一入口。
- [ ] 对所有旧 admin result/audio/minutes/versions/diagnostics、公开 share、分享创建、已物化投递、成员修改和任务提交添加同一数据库期限门禁。测试删除重建失败、清理失败再启动、期限关闭/延长不复活、部分到期重建期间剩余段再到期；上述命令全绿。
- [ ] 提交本任务文件，消息 `fix: unify collection invalidation and per-recording retention`。新合集读写和订阅方法在任务 7–8 必须调用同一入口，不复制清理逻辑。

## Task 6：累计纪要结构、稳定条目和跨源证据

**Files:** 新增 `server/src/runtime-request.mjs`、`collections/minutes.mjs`、`server/test/collection-minutes.test.mjs`；修改 `runtime-minutes.mjs`、`evidence.mjs`、`markdown-minutes.mjs`、`runtime-integration.test.mjs`、`runtime-privacy.test.mjs`。

**Interfaces:** `requestRuntimeMinutes(host,{runtimeKey,prompt,signal,onFailure}):Promise<object>` 提取现有有界调用；`createCollectionMinutesAdapter(host,runtimeKey,{cacheScope}):({previous,next,snapshot},options)=>Promise<CollectionMinutes>`；`validateCollectionMinutes(raw,{previous,snapshot,transcripts}):CollectionMinutes`。CollectionMinutes 沿用讨论/行动项/结论结构，条目带稳定 itemId、evidence，另有对每个旧 ID 的 keep/update/merge/supersede 去向表；服务器生成覆盖范围/时长/日期，允许总有效时长 >1800 秒。复用旧首段纪要时，以原机器版本和条目位置确定初始 itemId，补齐录音身份引用后校验，不改原版本。

- [ ] 写 `four segments amend owners without losing old actions`：记录 mock 请求，`assert.equal(asrCalls,4)` 由任务7集成补验；本任务断言每次 prompt 只含 previous+next，旧 actionId 都有去向，修改项同时包含旧依据和新依据。引用 recording/version/segment/码点范围/原文任一不符即拒绝；合法匹配不自动标记人工核验。
- [ ] 运行 `node --test test/collection-minutes.test.mjs test/runtime-integration.test.mjs test/runtime-privacy.test.mjs`，预期缺累计验证器/单段1800秒限制失败。
- [ ] 提取传输而不改旧单段调用语义；以前一累计版为数据输入，验证旧 ID 完整去向及证据所属快照。累计 prompt 超200000码点、响应超1MiB、合法JSON但finish_reason=length/无完成事件均失败，不保存部分有效纪要。沿用 max_tokens=65536、空工具和配置共用规则；诊断默认限额入库并绑定完整输入依赖，不含正文 stderr。
- [ ] 上述测试全绿，并运行 `node --test test/runtime-minutes.test.mjs test/minutes.test.mjs test/evidence.test.mjs`；补 emoji/中文范围、稳定ID重复、旧项凭空消失、无新证据修改结论、超长输入边界等反例。
- [ ] 提交本任务文件，消息 `feat: generate cumulative minutes with traceable item updates`。

## Task 7：ASR 分流、合集租约、检查点与原子发布

**Files:** 新增 `server/src/collections/worker.mjs`、`server/test/collection-worker.test.mjs`、`collection-concurrency.test.mjs`；修改 `collections/store.mjs`、`worker.mjs`、`worker-pool.mjs`、`index.mjs`、`worker-pool.test.mjs`。

**Interfaces:** `CollectionStore.ready():Job[]`、`claim(id,{leaseSeconds}):Lease|null`、`renew(lease):boolean`、`publish(lease,{snapshot,minutes}):boolean`、`retry(lease,code):boolean`。Lease 包含 token/generation/deadline/membershipEpoch/parentRevision/inputHash；`processCollectionOne(store,id,adapters):Promise<boolean>` 与原 processOne 共用并发预算。`rebuildFromValidPrefix(collectionId):{parentRevision,nextRecordingId}|null` 验证全部依赖后取最长不变前缀。

- [ ] 写 `append while old worker returns cannot publish stale result`：断言过期lease publish=false、最新revision不倒退且outbox无重复。四段流程断言 `asrCalls===4`、`standaloneMinutesCalls===0`、`cumulativeCalls===4`；后段先ASR完成仍等待前段。有效历史首段纪要复用时少一次模型调用。
- [ ] 运行 `node --test test/collection-worker.test.mjs test/collection-concurrency.test.mjs test/worker-pool.test.mjs`，确认旧按单段发布路径不满足新断言。
- [ ] 上传接受时冻结 processingMode；旧任务按旧合同收尾，新合集模式 ASR发布到transcribed并通知合集调度。旧模式完成的单段纪要投影到其未被改组的singleton视图，供新工作台读取，不另发合集通知；已归集合并者仅保存原段结果，按当前合集代次决定复用，不能冒充累计版。累计版本、latest指针、首次覆盖起点、事件/outbox在一次受期限/租约保护的事务提交；相同输入hash+模型配置幂等。新增统一job键前缀recording/collection，维持全局默认2、上限4，不给第二类worker再额外开4个。
- [ ] 测试租约接管、续租失败、publish前后崩溃、重复输入、重启恢复、重转录/插入/拆合只重建后缀；手工编辑独立。运行新增测试及 `node --test test/worker.test.mjs test/concurrency.test.mjs test/crash.test.mjs` 全绿。
- [ ] 提交本任务文件，消息 `feat: schedule fenced incremental collection processing`。

## Task 8：不可变分享、生命周期 outbox 与模式激活

**Files:** 新增 `server/src/collections/shares.mjs`、`routes.mjs`、`server/src/collection-transcript-format.mjs`、`server/test/collection-share.test.mjs`、`collection-subscriptions.test.mjs`、`collection-transcript.test.mjs`；修改 `collections/events.mjs`、旧 `routes.mjs`、`subscriptions.mjs`、`subscription-ui.mjs`、`share-ui.mjs`、`index.mjs`。

**Interfaces:** `createCollectionShare(db,{collectionId,revision,includeTranscript,allowDownload,days,retentionSeconds}):Share`、`readCollectionShare(db,token,{kind,retentionSeconds}):FrozenContent`；`formatCollectionTranscript({members}):string` 按段标题+原 `formatTranscript` 原样拼接；`materializeCollectionDelivery(db,eventId,subscriptionId,{retentionSeconds}):Delivery` 冻结令牌/快照/载荷；`activateCollections(db):{enabled:boolean,blockers:Blocker[]}`。所有 retentionSeconds 来自同一服务配置，不各自读环境变量。公开 `/collection-share`、`/collection-share/data`、`/collection-share/download/{minutes,transcript}` 独立于旧 `/share`；管理 `/admin/collections` 系列接口共享原 admin认证。

- [ ] 写 `old share cannot gain appended member`，比较旧单段/旧合集分享在追加前后字节不变；撤销后旧链接不可读。`lifecycle outbox survives failed content retries` 断言内容重试耗尽但撤销仍待投递，ACK丢失重用同eventId；较新安全快照先发仍带旧水位。失效后不能给旧正文换高版本发送。
- [ ] 运行 `node --test test/collection-share.test.mjs test/collection-subscriptions.test.mjs test/collection-transcript.test.mjs test/subscriptions.test.mjs`，预期新接口/事件尚未支持而失败。TXT 新测试逐段与原 formatter 的字节比较，确保首个公开下载已经满足格式契约。
- [ ] 实现权限/期限/依赖门禁与下载快照头；只给授权内容链接，生命周期事件不依赖分享。per-destination撤销待办独立持续重试，退避沿用既有上限，不因内容预算耗尽或模型失败清除。管理界面显示未同步清理目的地。历史源替代事件冻结来源关系，已替代原段停止创建新独立通知；保留旧在途状态交接。
- [ ] 激活检查所有活跃订阅已明确选择合集且能力确认或已停用；未知webhook拒绝启用并列blockers。企业微信合集模式每次新卡片，普通接收端不擅自变语义。新增mode API与订阅配置字段，在迁移后仍off；测试重启保持mode及旧任务冻结模式、旧raw分享/事件完全兼容。
- [ ] 上述测试及 `node --test test/share-store.test.mjs test/share-routes.test.mjs test/wecom.test.mjs` 全绿后提交，消息 `feat: publish versioned collection snapshots and lifecycle events`。

## Task 9：恢复安全状态与升级兼容门禁

**Files:** 新增 `server/src/collections/restore.mjs`、`server/test/collection-restore.test.mjs`；修改 `restore.mjs`、`backup.mjs`、`subscription-restore.mjs`、`collections/schema.mjs`、`store.mjs`、`server/BACKUP.md`、`server/README.md`。

**Interfaces:** `readCollectionSafety(db):CollectionSafety` 校验最新完整安全状态；`restoreCollectionSafetyInTx(target,safety):void` 回放；`migrateCollections(db,{restoreMode:true})` 只建schema，不先生成锁死起点。Safety含处理模式、迁移基准、每源保留起点及证明、最后已应用保留配置、成员/版本依赖、撤销/终态、投递目的地/待办、分享状态；不接受只恢复部分安全表。服务启动持久记录当次保留配置，恢复先按安全库配置处理，正式启动按当前配置再检查，不能将缺失配置误作关闭。

- [ ] 写 `restore cannot replace old retention anchor with restore time`：备份早于删除/撤销/到期，安全状态较新；构造副本后断言 `retentionStartedAt===safetyAnchor` 且已到期正文不可读。缺安全元数据拒绝恢复上线；有证据的从未成功覆盖NULL合法；安全记录有而备份无已确认音频/有效版本时继续failclosed。
- [ ] 运行 `node --test test/collection-restore.test.mjs test/restore.test.mjs test/subscription-restore.test.mjs test/backup.test.mjs`，确认原restore构造迁移/旧状态丢失反例失败。
- [ ] 恢复到新文件，先验证最新安全状态，再结构迁移和权威回放；取消旧租约、保留可用检查点、重放删除/撤销outbox和原始保留起点，执行当前期限检查后才允许启动。恢复失败不污染原库。未来schema版本拒绝启动；发布文档禁止用旧镜像写新库，回滚仅限已验证兼容版本或停机恢复流程。
- [ ] 上述命令全绿；测试重复恢复准备、恢复时删除/待投递、旧分享禁止复活、备份后新增已确认录音缺失拒绝上线。更新兼容矩阵和迁移前一致备份/到期预览说明；不宣称 SQLite WAL、离线旧备份或供应商副本被即时擦除。
- [ ] 提交本任务文件，消息 `fix: preserve collection revocation and retention across restore`。

## Task 10：工作台合集、编辑追溯与共用逐字稿

**Files:** 新增 `server/src/collection-ui.mjs`、`server/test/collection-ui.test.mjs`、`collection-routes.test.mjs`；修改 `ui.mjs`、`collections/store.mjs`、`collections/routes.mjs`、`routes.mjs`，扩展任务8的 `collection-transcript.test.mjs`。

**Interfaces:** 复用任务8的 `formatCollectionTranscript({members})`；新增 `CollectionStore.page(query)`、`detail(id)`、`versions(id)`、`saveEdit(id,{sourceRevision,editRevision,markdown})`、`rename(id,{membershipEpoch,title})`。管理路由 GET列表/详情/versions，PUT minutes/title，POST retry/membership-preview/membership-apply/shares，DELETE以显式模式区分解散与删全部；每个写操作使用相应版本CAS。

- [ ] 写 `collection transcript preserves per-source timing and whitespace`：`assert.equal(downloadText,formatCollectionTranscript(snapshot))`；四段各自时间从原录音起算、段内空格/空行相同，无时间戳不伪造。写 stale edit test：新版到达后旧人工稿保存仍绑定原revision，不能覆盖自动版/其覆盖范围。
- [ ] 运行 `node --test test/collection-ui.test.mjs test/collection-transcript.test.mjs test/collection-routes.test.mjs`，确认旧页面只认识单段而失败。
- [ ] 以已有Router风格控件实现合集列表、全量搜索分页(10/20默认/50/100)、日期MM/DD HH:mm、段数/有效时长/汇总状态；展开段与累计版本。搜索沿用首尾去空格、补零日期及完整未验证时间提示匹配。保留转录左、纪要右的标签顺序、Markdown预览编辑、草稿冲突保护和滚动位置；人工标题优先。手动拆合先预览版本/段序/来源影响，无可信时间必须显式顺序；合集模式未激活时拒绝启动这类新处理。待保存稿先解决，删除全段单独确认。
- [ ] 分享/订阅/工作台下载调用同一formatter；settings/段详情展示逐段保留策略、起点来源/截止时间及“保留期未开始，等待首次纪要完成”。普通失败显示旧有效版覆盖范围，撤销后不回退旧正文。运行新增测试及 `node --test test/admin-pagination.test.mjs test/ui-workflow.test.mjs test/workspace-refinement.test.mjs test/minutes-edit.test.mjs`。
- [ ] 提交本任务文件，消息 `feat: browse and edit traceable meeting collections`。浏览器实际布局与交互留任务11验收，不以HTML字符串断言代替。

## Task 11：跨服务故障验收、受控模型样本和上线交接

**Files:** 新增会议仓库 `server/test/collection-e2e.test.mjs`、`server/test/fixtures/collection-four-parts.json`、`scripts/test-collection-cockpit.mjs`、`docs/meeting-collections-operations.md`、`research/2026-12-01-meeting-collections-acceptance.md`；修改两端 CI 以运行新增检查；驾驶舱 smoke入口沿用任务2。

**Interfaces:** `scripts/test-collection-cockpit.mjs --cockpit-dir <isolated-checkout>` 在临时SQLite和独立PG测试库启动两端本地HTTP入口，使用合成数据/伪模型，触发真实订阅worker及真实webhook；不连接生产URL。新增测试夹具含四段标准文本、时间/版本和预期负责人/决定/取消事项，便于机器断言与人工核对。

- [ ] 写端到端反例：四段正常推进→始终一条驾驶舱当前记录；下载TXT/接收正文逐字相等；删除B→撤销先到且重建失败→旧下载晚到被拒→安全版本重建→同ID恢复。再覆盖历史C1/C2拆合撤销、到期时外发、永久终态先于内容、旧单段转换、接收器重启和模型晚返回；`assert.equal(currentSourceRows,1)`、`assert.equal(cockpitTranscript,workbenchTxt)`、`assert.equal(revokedBodyReadable,false)` 为明确判据。
- [ ] 运行 `node --test test/collection-e2e.test.mjs`（server/）及 `node scripts/test-collection-cockpit.mjs --cockpit-dir <isolated-checkout>`（会议仓库根）；逐个修复集成断言揭示的遗漏，再运行相同用例。若前序实现已使某用例首次通过，如实记录，不人为破坏功能制造红灯，也不把连接/依赖失败当成功复现。
- [ ] 运行会议服务 `npm test`；驾驶舱 `npm test`、`npm run build`、`npm run smoke:realdb`；跨服务脚本在拥有临时PG的CI执行。通过后做桌面/手机浏览器检查：分页/搜索、分段展开、tab顺序、编辑/版本/冲突、拆合预览、撤销空态、滚动位置及人工字段保持。安装依赖只在隔离检出，不构建本地Docker镜像。
- [ ] 模型验收先对四段合成样本调用当前配置并核对语义；再在用户指定已有转录范围内复用ASR、记录输入段/调用次数/引用/覆盖变化，不重新录音或ASR、不默认发往真实驾驶舱。无授权样本/密钥时明确保留该项待验，不把mock通过写成真实模型通过。
- [ ] 编写验收记录，逐项分开单元/真实PG/跨HTTP/模型/浏览器/生产证据。交接顺序：接收端PR与CI→部署接收端→会议服务PR与CI→一致备份与迁移/到期预览→部署服务且模式off→核对订阅能力/选择→双方合成验收→获准后激活→观察首个合集。发布/部署沿用仓库流程，按当时用户授权执行；不自动把设计审批当成生产外发授权。
- [ ] 提交测试与文档，消息 `test: verify collection delivery lifecycle end to end`；完成整分支独立评审，真实模型或生产验收未完成项如实列出。关闭合集模式也不能撤销既有墓碑或切换已接受任务模式，运维文档列明这些限制。

## 自检与交付范围

- 设计1–3节→任务4、10；4–5节→任务6、7、9；6节→任务10；7节→任务1–3、8；8节→任务5、9；9节→每任务测试及任务11。
- 两项已关闭评审要求分别落在任务2/5/11（非终态撤销、历史来源与晚下载）和任务5/9（逐段保留、所有访问门禁、权威恢复），不能降为只测正常流程。
- 各生产模块以任务的接口名为准；前序提供后序使用的 schema、事务边界、事件及输入快照，不用独立草稿字段传递跨任务状态。
- 本文件是实施计划。当前仅核对代码路径和既有测试入口，**尚未运行上述新增测试、模型、浏览器或跨服务验收**。
