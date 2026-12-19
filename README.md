# agh-craft-anything

把本地 `craft-anything-cli` 接成 AGH 工具面：研究与复刻任意网站、应用或游戏，并留下可核对的证据。

## 工具

| 工具 | 作用 |
| --- | --- |
| `craft_status` | 只读报告 CLI 安装路径、版本、能力概览、编码智能体与 Ghidra 状态、MCP 桥接模式 |
| `craft_cli` | 用参数数组原样执行 CLI 子命令（`rebuild`、`doctor`、`report`、`commands`、`capabilities` …） |
| `craft_install` | 下载官方 release，强制校验 `SHA256SUMS.txt` 后安装到插件数据目录 |
| `craft_mode` | 读取或切换 `clean`（clean-room，默认）/ `deep` 分析模式 |
| `craft_bridge` | 开关 MCP 桥接并维护 `mcp__craft__*` 工具白名单 |

附一份 `craft-anything-workflow` 技能：自检 → 选模式 → 取证与复刻 → 核对报告。

## 安装与配置

1. 安装 CLI：`craft_install`（macOS / Linux 用官方 release，哈希不匹配即拒绝安装）。Windows 请使用官方
   portable zip 手工安装，或把 `CRAFT_ANYTHING_CLI` 指向已有 `craft-anything-cli`。
   CLI 通过 `mcp.json` 声明的 stdio 服务器 `craft`（`scripts/mcp-server.cjs` → `scripts/mcp-bridge.cjs`）
   暴露成 `mcp__craft__*` 工具；接入步骤与路径覆盖见 `SETUP.md`。
2. 状态文件位于安装根目录，默认 `~/.agh/plugins-data/craft-anything`：
   - `mode.json`：分析模式；
   - `bridge.json`：桥接开关与工具白名单；
   - `mcp.state.json`：桥接写入的运行状态（当前模式、工具总数/可见数、最近切换时间），工具只读；
   - `env.json`：安装时写入的环境覆盖（如 `CRAFT_ANYTHING_CLI`、`GHIDRA_INSTALL_DIR`）。
3. 安装根目录可用 `CRAFT_ANYTHING_ROOT` 覆盖；单个 CLI 路径用 `CRAFT_ANYTHING_CLI` 覆盖。

## 环境变量

- `CRAFT_ANYTHING_ROOT`：安装根目录。
- `CRAFT_ANYTHING_CLI`：直接指定 CLI 可执行文件（`--force` 安装会忽略它并在安装根目录放一份受管副本）。
- `CRAFT_ANYTHING_DRAIN_MS`：切换模式时等待桥接处理在途调用的时间（默认 20 秒，上限 120 秒）。
- `HTTPS_PROXY` / `HTTP_PROXY`：下载与镜像测速使用的系统代理。

## 说明

上游插件的 Web 设置页、宿主 HTTP 路由与自动更新服务依赖宿主内部接口，AGH 插件面不提供这些挂载点，
因此没有随包移植；同一批状态改由上面五个工具读写。CLI 缺失、探测失败或下载失败一律返回可读错误文本，
不会抛出未捕获异常，也不会写出真实令牌。
