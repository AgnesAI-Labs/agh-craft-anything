# craft-anything MCP 桥接配置

本包把本地 `craft-anything-cli` 通过 stdio MCP 桥接成 `mcp__craft__*` 工具，工具集来自 CLI 本身（Essentials 约 30 个，deep 模式最多 321 个）。

## 1. 启动方式

`mcp.json` 已声明服务器 `craft`：

- `transport`：`stdio`
- `command`：`node`
- `args`：`["./scripts/mcp-server.cjs"]`

`scripts/mcp-server.cjs` 会自行完成三件事：

1. 解析 CLI 路径：`CRAFT_ANYTHING_CLI` → `<安装根>/bin/craft-anything-cli[.exe]` → `<安装根>/<版本目录>/craft-anything-cli[.exe]`。
2. 读取 `<安装根>/mode.json`，按 CLI 版本决定是否追加 `--deep` / `--clean-room`。
3. 交给 `scripts/mcp-bridge.cjs` 托管子进程（白名单过滤、`notifications/tools/list_changed`、模式热切换、`mcp.state.json`）。

安装根默认是 `~/.agh/plugins-data/craft-anything`，可用环境变量 `CRAFT_ANYTHING_ROOT` 覆盖。

## 2. 需要你补的路径

如果你的 MCP 客户端不会自动把 `args` 相对路径解析到插件安装目录，请把 `args` 改成绝对路径，例如：

```json
"args": ["/home/you/.agh/packages/agh-craft-anything/scripts/mcp-server.cjs"]
```

插件安装目录可用 `agh package status --json` 查询。本机 Node 必须 ≥ 22（与 `engines.node` 一致）。

## 3. API Key 与凭据

craft-anything CLI 使用本机安装，不需要 API Key。若你自行给 CLI 传额外凭据，请写进 `<安装根>/env.json`（键值对，桥接启动时并入子进程环境），不要把令牌写进 `mcp.json` 或提交到仓库。

## 4. CLI 还没安装时

桥接不会让宿主启动失败：`initialize` 正常应答，`tools/list` 返回空列表，`tools/call` 返回可读错误提示先运行 `craft_install`。安装完成后重载插件（或重启 MCP 会话）即可看到 `mcp__craft__*` 工具。

## 5. 开关与白名单

- `craft_bridge` 写 `<安装根>/bridge.json`：`{"enabled":true,"allow":["core_*"]}`。桥接按它过滤 `tools/list` 并发出 `notifications/tools/list_changed`。
- `craft_mode` 写 `<安装根>/mode.json`，桥接在途调用排空后原地换子进程，不发断开。
