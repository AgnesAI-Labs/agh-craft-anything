---
name: craft-anything-workflow
description: 用本地 craft-anything CLI 研究与复刻网站、应用或游戏，按 clean-room / deep 模式取证并核对报告。
---

# Craft Anything 工作流

本技能配合 `craft_status`、`craft_cli`、`craft_install`、`craft_mode`、`craft_bridge` 使用。
所有动作都在本机执行，目标站点或程序的真实内容由 CLI 采集。

## 1. 先自检

1. `craft_status`（必要时 `refresh: true`）确认 CLI 是否已安装、版本、工具集数量，以及编码智能体与
   Ghidra 是否就绪。
2. 未安装时用 `craft_install` 安装官方构建：下载来源按延迟排序，`SHA256SUMS.txt` 校验不通过就拒绝安装。
   Windows 上没有可用的交叉平台安装器，请按 README 手工安装 portable zip，或用 `CRAFT_ANYTHING_CLI`
   指向已有二进制。
3. 依赖缺失（`claude` 编码智能体、Ghidra、Java、GDB、Chromium）时，先跑一次
   `craft_cli` `["doctor"]`，按它给出的命令安装；`rebuild` 必须有编码智能体。

## 2. 选模式

- `clean`（clean-room，默认）：只使用访客能看到的内容，不读取目标内部代码或文件。对外部目标做公开研究时用它。
- `deep`：允许读取代码、文件与页面源码，仅限自有或有授权的目标。
- 用 `craft_mode` 读取或切换；桥接是常驻的 stdio 服务器，切换只换 CLI 子进程：在途调用先排空，切换期间到达的调用排队后用原 id 重放，最后发 `notifications/tools/list_changed`。`CRAFT_ANYTHING_DRAIN_MS` 控制排空上限（默认 20 秒）。

## 3. 取证与复刻

1. 先研究再动手：用 `craft_cli` 的 `commands`、`capabilities` 了解可用子命令与工具集。
2. 复刻时用
   `craft_cli` `["rebuild","<目标 URL 或程序路径>","<要复刻的什么>","--rounds","1","--project-folder","<目录>"]`。
   `--rounds` 越大越慢；先用 1 轮跑通流程，再逐步增加。
3. 长时间任务给足 `timeoutMs`（例如 600000）；被取消时子进程会被结束，重跑前先确认上次的产物目录。
4. 需要的工具集不在默认集合里时，用 `craft_bridge` 的 `allow` 白名单放开（例如 `["core_*","session_*"]`），
   完成后收回到最小集合。`enabled: false` 会整体移除 `mcp__craft__*` 工具。
   桥接由 `mcp.json` 声明的 stdio 服务器启动（`scripts/mcp-server.cjs`），配置与排查见 `SETUP.md`。

## 4. 核对结果

- 每次 rebuild 后读 `craft_cli` `["report"]` 的输出与项目目录里的证据文件，确认每一轮都留下可核对的证据。
- 结论只写证据支持的差异；没有证据的相似性不要写成已复刻。
- 报告里不要写入令牌、Cookie 或私有数据；需要凭据时放在本机环境变量或 CLI 自己的配置里。
