# 固件发布与下载

固件以 `firmware-v<主版本>.<次版本>.<修订号>` 命名，例如 `firmware-v0.1.0`。固件内嵌版本为 `0.1.0`。服务端容器继续使用 `v*` 标签发布。

## 下载与校验

在 [GitHub Releases](https://github.com/zerone-agents/folotoy-meeting-recorder/releases) 打开所需的 `Meeting Recorder Firmware vX.Y.Z` 版本，下载同一发行版的附件。

- `meeting-recorder-firmware-vX.Y.Z-full.bin` 是中文完整镜像，沿用原文件名。
- `meeting-recorder-firmware-vX.Y.Z-en-full.bin` 是英文完整镜像。两版按键和录音格式相同，语言在构建时确定，安装时二选一。旧版 Release 可能只有中文。
- `SHA256SUMS` 用于校验下载文件。下载两份镜像后运行 `shasum -a 256 -c SHA256SUMS`。只下载一份时，在下载目录对该文件运行 `shasum -a 256 文件名`，与清单中同名文件的摘要比对。
- `firmware-release.json` 和 `firmware-release-en.json` 分别记录中文和英文镜像的语言、固件版本、源码提交、构建工具版本、下载文件哈希和烧录起始地址。

完整镜像从 `0x0` 烧录，会覆盖配置所在的区域。保留录音和配置时，应先备份所需数据，并按已验证的分段写入流程操作。当前固件需要预先制备的兼容录音存储。自动上传还需要自建会议服务和设备首次制备。 [烧录与数据说明](../firmware/docs/development/engineering/firmware-layout.zh_CN.md#烧录与已存数据) · [会议服务部署](../deploy/README.md)

## 本地验证语言

在已激活 ESP-IDF 的 `firmware/` 目录执行以下命令。省略 `MEETING_LANGUAGE` 默认构建中文，构建英文时指定 `en`。每次构建会更新同一个 `build/FoloToy-AI-Passport-full.bin`，下次构建前请先复制需要保留的镜像。CI 使用独立的构建目录。

```sh
MEETING_LANGUAGE=en MEETING_FIRMWARE_VERSION=0.0.0 \
  MEETING_EXTRA_SDKCONFIG_DEFAULTS="$PWD/sdkconfig.meeting-upload.defaults" \
  ./tools/validate.sh --firmware
```

## 发布新版本

对将要发布的源码提交创建新的固件标签并推送。例如从已确认的提交发布 `0.1.0`。

```sh
git tag -a firmware-v0.1.0 <源码提交> -m 'Meeting Recorder Firmware v0.1.0'
git push origin refs/tags/firmware-v0.1.0
```

工作流使用 ESP-IDF 5.5.3 和仓库中的会议录音构建配置，并行构建中文和英文固件。两份完整镜像的内嵌版本、界面语言、摘要和源码提交均通过校验后，才会发布到同一个 GitHub Release。涉及固件或发布工作流的 PR 会先以 `0.0.0` 做构建检查，产物保留 7 天，正式固件通过 Release 留存。 [固件发布工作流](../.github/workflows/firmware-release.yml)

后续版本使用新的标签递增发布。重跑工作流时，GitHub CLI 会拒绝覆盖同标签已发布的 Release。如果上传中断并留下草稿，先检查草稿及附件，再决定是否继续该次发布。

## v0.1.3：实际会话结束时间

v0.1.3 会在停止采集时记录实际会话结束时间，暂停包含在会话跨度内，保存排空和上传等待不计入。旧录音、断电后没有有效封口的录音保持结束未知。上传带结束时间的录音需要服务端 v2 提交入口，因此必须先按 [部署说明](../deploy/README.md) 更新至服务端 v0.1.22 或更新兼容版本并验证 `/health`，再刷设备。

本次升级保留录音和配置，只刷**同一验证构建的应用镜像**至 `0x10000`；先只读核对设备身份和分区表。不要用完整镜像、不要擦除 NVS 或录音分区。正式版本标签为 `firmware-v0.1.3`，固件内嵌版本为 `0.1.3`；使用该 Release 的已校验产物，不将开发构建描述作为正式版本。

新固件可读旧 MR01/MR02 录音元数据和 MCF1 确认；新写入使用 MR03/MCF2，不承诺旧固件可读。需要回退时先核对卡上未清理录音与确认格式，不能因上传受阻改刷旧固件或擦除录音。

本地完整构建、主机及跨语言 HTTP 测试已完成。2026-12-03 在服务端 v0.1.22 上完成长暂停后保存、结束时间上报、两段自动归组、上传确认清理及累计版本页面实测：两段有效音频54.20秒，会话跨度621秒，真实间隔11秒。详见[实机验收记录](../research/2026-12-03-recording-end-time-device-validation.md)。实测开发构建与发布源代码一致，但正式版本由CI重新构建；其最终二进制未在本轮再次刷机。真实断电和30分钟续录仍未在新版重测，构建身份与既有门禁见[实施验收记录](../research/2026-12-03-recording-end-time-validation.md)。
