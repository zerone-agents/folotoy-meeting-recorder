# 蓝牙配置会议服务 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** 让出厂录音卡无需服务器即可录音，支持 Agent 经蓝牙首次绑定、换绑、清除和逐条迁移，并让旧设备在换钥后继续原迁移。

**Architecture** 固件独立恢复 Wi-Fi、服务、管理身份和录音归属。Agent 持久保存操作进度，服务端按操作 ID 处理签发与清理。四种服务变更共用准备、提交、终止和确认流程。

**Tech Stack** ESP32-C3、ESP-IDF 5.5.3、C11、NVS、LittleFS、Python 3、Node.js 22.13.0、SQLite。

**Spec** [设计 e091dbd](../specs/2026-12-14-ble-meeting-service-design.md)，代码基线 b29732d。本文是计划，方框均为待执行项。

## Global Constraints

- 先读 firmware/AGENTS.md。只在独立工作区实施。正式包无会议地址、专用信任材料、令牌、预配 NVS 或维护入口。仅在明确授权的空白测试机验证全擦除，已有设备只刷应用区。
- NVS 24 KiB，应用区 0x300000，分片消息不超过 6144 字节。先实测最坏空间，不足则停止集成并调整布局，禁止改分区、自动格式化或占用录音预留。
- 配置页手动开启 BLE，录音优先，试连 60 秒。不开周期窗口。管理密钥、远端令牌及管理员凭据隔离。不得把真实凭据或会议内容写入仓库、日志及测试夹具。
- 先部署兼容服务端，再启用新绑定。旧服务支持原绑定继续运行。跨端验收只用隔离 A/B 和合成音频。量产防回滚不在原型保证范围内。
- 下文路径 F、T、P 分别代表 firmware/main、firmware/tests/meeting、firmware/tools。新增 C 模块同名 .c/.h，加入 F/CMakeLists.txt 和 P/validate.sh，主机测试独立编译，新增 Python 测试也须逐个接入 --static。C 签名中的 ctx 统一展开为 meeting_service_ctx *ctx，由任务 3 在 F/meeting_service_context.h 定义，持有可替换的存储、认证、时钟及网络回调，返回 int 时 0 成功，非零为具名错误，协议状态码另列。
- 以下任务每次先加入测试并确认预期失败，再实现并复跑。缺依赖、环境故障或其他测试失败都不算反例成立。每次提交只暂存该任务文件并执行 git diff --cached --check。

## Review Focus

- 旧钥已通过认证但回调延迟到换钥后，提交前须重验代次（任务 5）。
- 相同域名重新绑定也不自动放行旧录音（任务 8）。
- 服务指针写成功但结果丢失，不得撤销正在使用的凭据（任务 4、7）。
- NVS 已存多条撤销待办时仍有空间安全终止，空间不足不改旧值（任务 1、4）。
- 首次绑定后断电，区分首建未完成与下界后来丢失（任务 6）。

## 文件和依赖

执行前在 server/ 运行 `npm ci`，确认依赖安装成功。用 `bash firmware/tools/validate.sh --static` 建立固件主机基线。任务 1 验证资源。任务 2 提供服务端协议。任务 3 交付离线录音和独立联网。任务 4 定义固件与 Agent 共用的事务语义，任务 5、6 分别交付旧机迁移和首次校时。任务 7 接通 Agent 与服务端，任务 8 完成录音隔离。在任务 9 前新服务变更只允许在测试入口调用。任务 10 做实机验收。

### 任务 1　测量双槽、恢复日志与录音抢占资源

**文件**　F/meeting_service_budget、T/test_service_budget.c、P/validate.sh

**接口**　新增 int meeting_service_budget_check(size_t free_entries, size_t required_entries, size_t reserve_entries)。

- [ ] 先写测试并接入对应测试入口。test_full_nvs 拒绝剩余量少于写入量加终止预留的请求，断言旧指针未变。test_max_frame 断言 6144 可接收、6145 拒绝。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 按设计盘点双槽、4096 字节 CA、旧配置、Wi-Fi、换钥日志、取消证明和待办。用实际 NVS 页面测量写放大和回收，按测量值预留终止空间。
- [ ] 用隔离测试固件记录分片、TLS、抢占后编码器分配的最大连续堆块与应用大小。无法满足时保留旧配置，阻止后续发布。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: guard service configuration resource limits`。

### 任务 2　交付独立可部署的设备管理接口

**文件**　server/src/device-management.mjs、server/src/routes.mjs、server/src/store.mjs、server/src/backup.mjs、server/src/restore.mjs、server/test/device-management.test.mjs、server/test/restore.test.mjs

**接口**　新增 mountDeviceManagement(app,store,{admin,device,json}) 和 issueDevice(store,actorId,operationId,id,token)，返回 {id,credentialId,revoked}。

- [ ] 先写测试并接入对应测试入口。issuanceReplay 断言响应丢失重试返回同摘要、异参或异主体 409、撤销重放不复活。cancelAfterRevoke 断言旧令牌失效后管理员可取消暂存但不能删除已提交内容。
- [ ] 运行 `npm --prefix server test`，确认新增断言失败或新增接口尚未定义。
- [ ] 按设计实现设备 GET /device/identity、管理员 GET /admin/device-capabilities、GET /admin/device-credentials/:digest、GET/PUT /admin/device-issuances/:operationId 和 PUT /admin/upload-cancellations/:operationId。路径均挂在 /meeting-service。账本与变更同事务，只保存令牌摘要。
- [ ] 扩展安全备份及恢复屏障，验证缺最新账本拒绝上线、旧注册接口兼容、越权失败和取消与确认竞争。通过后先在 A/B 部署。
- [ ] 复跑 `npm --prefix server test`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: add idempotent device issuance and owner-scoped cancellation`。

### 任务 3　打通空白设备离线录音与首次 Wi-Fi

**文件**　F/sc_store.c、F/main.c、F/meeting_restore.c、F/meeting_wifi_boot.c、F/meeting_wifi_operation.c、F/meeting_management_dispatch.c、F/meeting_wifi_command.c、F/meeting_service_boot、F/meeting_service_context.h、F/Kconfig.projbuild、P/meeting_wifi_agent_task.py、P/meeting_wifi_command.py、P/meeting_factory_init.py、T/test_service_boot.c

**接口**　新增 int meeting_service_boot_restore(ctx) 和 int meeting_wifi_first_apply(ctx,const meeting_wifi_command *command)，首次命令限定预期代次 0。

- [ ] 先写测试并接入对应测试入口。test_blank_offline 验证无服务可保存 R0 且会议请求计数为 0。test_first_wifi 验证空槽首次成功为槽 0 代次 1，残留槽、读取错误和错密码不提交。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 隔离 USB 初始化应用和正式包，核对本机、布局、擦除态、在线挑战与屏幕 OK。落盘意图后格式化并读回，生成安装 ID 与独立制备账本。中断不自动重擦。正式应用挂载失败仍可显示恢复页。
- [ ] 拆开 Wi-Fi 与服务启动。Agent 无活动槽时发送首次设置命令，存储异常不得走首次设置。首次设置仅在 RAM 试连 2.4 GHz，取得 IP 后提交，重启按意图与指针恢复。保留原有换网与查询。未配置服务不启动校时或上传，满 30 分钟不续录。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: support offline startup and first Wi-Fi setup`。

### 任务 4　实现通用服务事务与对账

**文件**　F/meeting_service_txn、F/meeting_service_slots、F/meeting_service_nvs、F/meeting_management_query.c、F/meeting_management_ack.c、T/test_service_txn.c

**接口**　在 F/meeting_service_txn.h 定义请求 meeting_service_request 和结果 meeting_service_result（状态、尝试身份、最新代次及终态证明），新增 int meeting_service_step(ctx,const meeting_service_request *request,meeting_service_result *out) 和 int meeting_service_recover(ctx)。请求携带设计第「准备与提交」节的尝试身份、基线及动作。

- [ ] 先写测试并接入对应测试入口。test_unreceived 遍历四种动作，断言查询 22 后能封闭未授权尝试，迟到包被拒。test_uncertain 断言授权可能已发但缺准备记录或 23 时只进维护。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 实现准备、挑战、授权、指针提交、终止与 ACK。按安装身份递增序号，锁内复核。指针写入后即使结果丢失也补记提交，清除提交显式空槽。终态读回后再清理。
- [ ] 对每个写点注入写前失败、写成后报错、重启和损坏，断言同一尝试仅一个终态。用任务 1 预算拒绝无法保留终态的操作。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: reconcile and close service binding attempts`。

### 任务 5　旧机迁移与迁移中 USB 换钥

**文件**　F/meeting_service_migration、F/meeting_agent_mgmt_device.c、F/meeting_management_credential_nvs.c、F/meeting_management_session.c、F/meeting_restore.c、P/meeting_service_ledger.py、P/meeting_management_recovery.py、T/test_service_migration.c、T/test_service_ledger.py

**接口**　新增 int meeting_migration_recover(ctx) 和 ServiceLedger.rotate(self, installation_id: str, migration_id: str, expected: int, receipt: dict) -> None。复用 meeting_agent_mgmt_maintain 和任务 4 的槽恢复。

- [ ] 先写测试并接入对应测试入口。test_rotate_pending 在意图已写、未建账、待确认、已登记丢回执四阶段注入断电。断言 generation == 2，旧代次 ACK 被拒，原安装 ID、迁移 ID 和下界保留。test_missing_ledger 拒绝已登记设备重新建账。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 按 v1/v2 原绑定导入代次 1，关闭序号 0，禁止首建。电脑 SQLite 事务持久化登记及换钥链，密钥仅入系统凭据库。USB 锁内重读登记阶段，旧回调提交前重验代次。
- [ ] 按设计第 14 项逐写点恢复。g 续办，匹配 g+1 只补记，冲突维护。新密钥重新挑战，待确认更新原行，已登记仅查询回执。完成后用任务 4 测一次换绑。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: resume legacy enrollment across management key rotation`。

### 任务 6　隔离候选时钟并验证服务

**文件**　F/meeting_service_verify、F/meeting_time_proof.c、F/meeting_time_client.c、F/meeting_clock.c、F/meeting_https.c、T/test_service_verify.c

**接口**　新增 int meeting_service_verify_candidate(ctx,const meeting_service_request *request,int64_t *candidate_epoch)，输出仅供任务 4 的本次提交。

- [ ] 先写测试并接入对应测试入口。test_initial_floor 拒绝普通签名首建、授权超过 60 秒、电脑与服务偏差超过 60 秒。test_lost_floor 拒绝日志已封闭时以 T1 恢复丢失的 T2。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 复用现有签名验证，分离验证与设置时钟。HTTP 80 仅同主机挑战，不发令牌。用候选时钟验证 HTTPS 域名、CA、证书期限及任务 2 身份接口，不跟随重定向。
- [ ] 验证错误服务不改旧时间，指针提交后仅匹配首建日志可补写。重启重新校时。验证设备快照回退的可检测冲突并记录不可检测的原型边界。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: verify candidate service before committing trusted time`。

### 任务 7　Agent 管理协议与断线恢复

**文件**　P/meeting_service_agent.py、P/meeting_service_ledger.py、P/meeting_wifi_agent_transport.py、F/meeting_service_command、F/meeting_management_inbox.c、F/meeting_management_dispatch.c、T/test_service_agent.py、T/test_service_command.c

**接口**　新增 ServiceAgent.resume(self, attempt_id: str) -> dict 和 int meeting_service_decode(const uint8_t *data,size_t size,meeting_service_request *out)，交给任务 4 的 meeting_service_step。

- [ ] 先写测试并接入对应测试入口。test_resume_22 断言只查一次未知即对账，23 停止。test_issue_once 断言蓝牙换尝试 ID 不更换签发 ID。test_cross_device 拒绝跨设备、错序和旧会话。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 定义版本化消息和 C/Python 共用向量。复用认证分片，完成查询、绑定、清除、确认及恢复。Agent 从系统凭据库取得 32 字节随机令牌，先记账再签发，发授权前落盘。候选只用自己的凭据。
- [ ] 接入任务 2、5、6。对 v1 使用原端摘要补全，处理旧端离线、ID 占用和回执丢失。确认终态前不撤销可能生效的凭据，校验命令输出及日志无秘密。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: configure meeting services through authenticated BLE`。

### 任务 8　冻结录音归属及交接旧端清理

**文件**　F/meeting_destination、F/sc_core.c、F/sc_store.c、F/meeting_upload_session.c、F/meeting_network.c、F/meeting_delete_workflow.c、P/meeting_service_agent.py、T/test_destination.c、T/test_service_cleanup.py

**接口**　新增 bool meeting_destination_allows(ctx,uint32_t file_id,uint64_t generation) 和 ServiceAgent.migrate(self, recording_id: str, source: str, target_generation: int) -> dict。

- [ ] 先写测试并接入对应测试入口。test_destination 断言 R0、未知归属、同名旧代次都不自动上传，晚到回执不删除或续录。test_cancel_outbox 验证旧服务不可达并先撤销后仍可取消。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 录音开始冻结不可变录音 ID 和目的地，缺记录默认留本地。扫描、发送、回执清理均复核目标及摘要。显式逐条迁移分配目标上传 ID，重试复用，换代失效。
- [ ] 提交前排空上传并双端登记待办，提交后才激活。旧端管理员按原 owner 和上传 ID 清理，核实回执后逐项确认。验证删除竞争、近满、重启、旧端已确认及新录音不饥饿。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: isolate recording destinations and recover old uploads`。

### 任务 9　接入手动配置页及发布检查

**文件**　F/sc_ui.c、F/sc_ui_text.c、F/meeting_management_controller.c、F/meeting_network.c、P/generate_meeting_font.py、P/package_firmware_release.py、T/test_service_ui.c、T/test_service_agent.py

**接口**　新增 int meeting_service_display(ctx,char *out,size_t capacity)，返回可显示的状态与域名，禁止返回凭据。

- [ ] 先写测试并接入对应测试入口。test_service_ui 验证未配置文案、长域名只滚动名称。test_release_defaults 拒绝注入标记域名、维护配置和预配 NVS 的模拟发布包。
- [ ] 运行 `bash firmware/tools/validate.sh --static`，确认新增断言失败或新增接口尚未定义。
- [ ] 仅配置页长按 OK 启停 BLE，显示验证结果、待迁移数量和空间。接入任务 7、8，录音抢占时撤销未提交操作，已提交按指针恢复。
- [ ] 构建正式应用与独立维护包，检查配置、分区、完整镜像、字体覆盖与应用大小。验证正式包无服务专用 CA、公钥、地址及令牌，管理入口不周期广播。
- [ ] 复跑 `bash firmware/tools/validate.sh --static`，新增及既有测试全部通过，退出码 0。
- [ ] 提交 `feat: expose manual service setup and check release defaults`。

### 任务 10　新机、升级与故障验收

**文件**　新增 research/ble-meeting-service-acceptance.md，更新 firmware/README.zh_CN.md 和 deploy/README.md。使用任务 1–9 的正式包、工具和两个隔离服务，记录实际提交、镜像摘要与设备版本。

- [ ] 在 Node 22.13.0 与 ESP-IDF 5.5.3 环境分别执行 `npm --prefix server test`、`bash firmware/tools/validate.sh --static`、`bash firmware/tools/validate.sh --firmware`。要求退出码均为 0，固件验证与归档成功。对照分区表和镜像摘要后才能刷测试设备。
- [ ] 先在授权空白机走完整路径。全擦除制备 → 屏幕确认初始化 → 离线录 R0 → USB 制备管理身份 → BLE 首次配网 → 首次绑定 A → 重启签名校时 → 新录 R1。抓包核对绑定前无服务请求，R1 仅确认后清理，R0 明确选中才迁移。
- [ ] 在旧机测试副本上只更新应用。按设计 13、14 验证旧服务离线、旧机迁移、换钥、丢回执和账本恢复，最后完成 A→B。核对原录音摘要、旧密钥拒绝与管理代次。
- [ ] 对照设计 1–12 执行 A/B 切换、清除和恢复。主机覆盖每个持久写点，实机至少覆盖首次下界写入、换钥凭据写后、服务指针提交前后、上传确认丢失。记录断电证据、BLE 查询结果、TLS 验证结果、两端请求计数和剩余空间。
- [ ] 记录未执行项与阻塞原因。隔离测试和真机结果分栏，未验证的量产及离线防回滚能力不得标记通过。文档写清首次 USB 准备、手动 BLE 入口、服务升级顺序和历史录音授权。
- [ ] 运行 `git diff --check`，确认无敏感正文、设备密钥或访问令牌后提交 `docs: record BLE service setup acceptance and recovery limits`。
