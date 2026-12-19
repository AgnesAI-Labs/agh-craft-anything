// agh-craft-anything — 把本地 craft-anything CLI 接成 AGH 工具。
//
// 上游插件把一条 MCP 通道、一个 Web 设置页和几个宿主路由挂在宿主进程里。AGH 插件面没有
// 宿主路由与页面挂载点，因此这里保留真正干活的部分，映射成五个工具：
//   craft_status   本地 CLI 的安装位置、版本、能力概览与依赖自检（只读）
//   craft_cli      用参数数组原样执行本地 CLI 子命令（rebuild / doctor / report / commands …）
//   craft_install  下载官方 release，校验 SHA256 后安装到插件数据目录
//   craft_mode     读取或切换 clean-room（默认）/ deep 分析模式
//   craft_bridge   开关 MCP 桥接并维护工具白名单
//
// 所有状态都写在 <安装根>/mode.json、bridge.json、mcp.state.json 里；CLI 不存在、版本探针
// 失败、下载失败都返回可读文本，不抛未捕获异常，也不把令牌写进输出。

import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const INSTALLER = path.join(HERE, 'scripts', 'install-cli.mjs')
const IS_WINDOWS = process.platform === 'win32'
const EXE_NAME = IS_WINDOWS ? 'craft-anything-cli.exe' : 'craft-anything-cli'
const MAX_CAPTURE = 200_000

const DEFAULT_ROOT = path.join(
  process.env.USERPROFILE || process.env.HOME || os.homedir(),
  '.agh',
  'plugins-data',
  'craft-anything',
)

const READ_META = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const CLI_META = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

const INSTALL_META = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

const STATE_META = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

/** 文本结果；失败时带 isError，绝不返回空 content。 */
function text(value) {
  return { content: [{ type: 'text', text: String(value ?? '') || '(no output)' }] }
}

function failure(message, hint) {
  const body = hint ? `${message}\n\n修复建议：${hint}` : String(message)
  return { content: [{ type: 'text', text: body }], isError: true }
}

function existsFile(candidate) {
  if (!candidate) return false
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 版本号降序：0.10.0 排在 0.9.0 前面。 */
function newestFirst(names) {
  const score = (name) => name.split(/[^0-9]+/).filter(Boolean).map((part) => Number(part))
  return [...names].sort((a, b) => {
    const av = score(a)
    const bv = score(b)
    for (let i = 0; i < Math.max(av.length, bv.length); i += 1) {
      const d = (bv[i] ?? -1) - (av[i] ?? -1)
      if (d !== 0) return d
    }
    return 0
  })
}

function installRoot(config = {}) {
  return config.installDir || process.env.CRAFT_ANYTHING_ROOT || DEFAULT_ROOT
}

function modeFile(config = {}) {
  return path.join(installRoot(config), 'mode.json')
}

function stateFile(config = {}) {
  return path.join(installRoot(config), 'mcp.state.json')
}

function envFile(config = {}) {
  return path.join(installRoot(config), 'env.json')
}

function bridgeFile(config = {}) {
  return path.join(installRoot(config), 'bridge.json')
}

function readEnvValues(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(envFile(config), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const env = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && value) env[key] = value
    }
    return env
  } catch {
    return {}
  }
}

function envForChild(config = {}) {
  return { ...process.env, ...readEnvValues(config) }
}

/** 显式配置优先；配置里的失效路径不会掩盖已安装的 CLI，最后按版本目录降序扫描。 */
function resolveCli(config = {}) {
  const root = installRoot(config)
  const explicit = config.cliPath || process.env.CRAFT_ANYTHING_CLI || readEnvValues(config).CRAFT_ANYTHING_CLI
  if (explicit && existsFile(explicit)) return { cli: explicit, root, source: 'config' }
  const staged = path.join(root, 'bin', EXE_NAME)
  if (existsFile(staged)) return { cli: staged, root, source: 'bin' }
  const seen = new Set()
  const versioned = newestFirst(listDirs(root))
    .filter((name) => {
      const key = name.replace(/^v/i, '')
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map((name) => path.join(root, name, EXE_NAME))
  const found = versioned.find(existsFile)
  if (found) return { cli: found, root, source: 'versioned' }
  return { cli: null, root, source: explicit ? 'config-missing' : 'missing' }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readMode(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(modeFile(config), 'utf8'))
    return parsed && parsed.mode === 'deep' ? 'deep' : 'clean'
  } catch {
    return 'clean'
  }
}

function readMcpState(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(config), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return {
      mode: parsed.mode === 'deep' ? 'deep' : 'clean',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      args: Array.isArray(parsed.args) ? parsed.args.map(String) : [],
      cli: typeof parsed.cli === 'string' ? parsed.cli : null,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      pid: Number.isFinite(parsed.pid) ? parsed.pid : null,
      switching: parsed.switching === true,
      pendingCalls: Number.isFinite(parsed.pendingCalls) ? parsed.pendingCalls : 0,
      restarts: Number.isFinite(parsed.restarts) ? parsed.restarts : 0,
      lastSwitchAt: typeof parsed.lastSwitchAt === 'string' ? parsed.lastSwitchAt : null,
      lastRestartReason: typeof parsed.lastRestartReason === 'string' ? parsed.lastRestartReason : null,
    }
  } catch {
    return null
  }
}

function run(command, args, options = {}) {
  const { cwd, timeoutMs = 120_000, signal, env } = options
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: env || process.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: null, stdout, stderr: String(error?.message || error), timedOut: false, error: String(error?.message || error), ms: 0 })
      return
    }
    const killHard = () => {
      if (!child) return
      try { if (!child.killed) child.kill('SIGTERM') } catch { /* 已经退出 */ }
      // CLI 的 ctrlc 处理器忽略第一次 SIGTERM、在第二次才刷新退出，所以再补一次，然后 SIGKILL。
      setTimeout(() => { try { child.kill('SIGTERM') } catch { /* 已经退出 */ } }, 150).unref?.()
      setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已经退出 */ } }, 1_200).unref?.()
      setTimeout(() => finish(null, 'killed after timeout'), 2_500).unref?.()
    }
    const onAbort = () => killHard()
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        killHard()
      }, timeoutMs)
      : null
    const finish = (code, errorMessage) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        code: code ?? (timedOut ? null : 0),
        stdout: stdout.slice(0, MAX_CAPTURE),
        stderr: stderr.slice(0, MAX_CAPTURE),
        timedOut,
        ms: Date.now() - started,
        ...(errorMessage ? { error: errorMessage } : {}),
      })
    }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', (error) => finish(null, String(error?.message || error)))
    child.on('close', (code) => finish(code))
  })
}

/** PATH 上的命令（Windows 还要按 PATHEXT 补扩展名）；查一次缓存一分钟。 */
const whichCache = new Map()
const WHICH_TTL_MS = 60_000

function which(name) {
  const cached = whichCache.get(name)
  if (cached && Date.now() - cached.at < WHICH_TTL_MS) return cached.value
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = IS_WINDOWS ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : ['']
  let found = null
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (existsFile(candidate)) { found = candidate; break }
    }
    if (found) break
  }
  whichCache.set(name, { at: Date.now(), value: found })
  return found
}

const probeCache = { cli: null, version: null, versionAt: 0, capabilities: null, capabilitiesAt: 0 }
const VERSION_TTL_MS = 5 * 60_000
const CAPABILITIES_TTL_MS = 10 * 60_000

/** 安装状态快照：CLI（--version 与 capabilities 有缓存）与 MCP 桥接的已知状态。 */
async function statusReport(config = {}, options = {}) {
  const refresh = options.full === true
  const resolved = resolveCli(config)
  const report = {
    installed: Boolean(resolved.cli),
    cliPath: resolved.cli,
    cliSource: resolved.source,
    root: resolved.root,
    version: null,
    portable: false,
    versions: listDirs(resolved.root),
    prerequisites: {
      codingAgent: which('claude') || which('claude.cmd') || which('claude.ex') || null,
      ghidra: process.env.GHIDRA_INSTALL_DIR || null,
    },
    mode: readMode(config),
    mcpState: readMcpState(config),
    projectDir: config.projectDir || null,
    notes: [],
    noteCodes: [],
  }
  if (!resolved.cli) {
    report.notes.push('未找到 craft-anything-cli：先运行 craft_install，或把 CRAFT_ANYTHING_CLI 指向已有可执行文件。')
    return report
  }
  report.portable = existsFile(path.join(path.dirname(resolved.cli), 'portable.txt'))
  if (probeCache.cli !== resolved.cli) {
    probeCache.cli = resolved.cli
    probeCache.version = null
    probeCache.versionAt = 0
    probeCache.capabilities = null
    probeCache.capabilitiesAt = 0
  }
  const now = Date.now()
  if (!refresh && probeCache.version && now - probeCache.versionAt < VERSION_TTL_MS) {
    report.version = probeCache.version
  } else {
    const version = await run(resolved.cli, ['--version'], { timeoutMs: 20_000, env: envForChild(config) })
    report.version = (version.stdout || version.stderr || '').trim().split(/\r?\n/)[0] || null
    probeCache.version = report.version
    probeCache.versionAt = Date.now()
    if (version.code !== 0) report.notes.push(`\`--version\` 退出码 ${version.code}：${(version.stderr || '').trim().slice(0, 400)}`)
  }
  if (!refresh && probeCache.capabilities && now - probeCache.capabilitiesAt < CAPABILITIES_TTL_MS) {
    report.capabilities = probeCache.capabilities
  } else {
    const capabilities = await run(resolved.cli, ['capabilities'], { timeoutMs: 60_000, env: envForChild(config) })
    if (capabilities.code === 0) {
      try {
        const parsed = JSON.parse(capabilities.stdout)
        const summary = {}
        if (typeof parsed.analysis_mode === 'string') summary.analysisMode = parsed.analysis_mode
        if (Array.isArray(parsed.toolsets)) summary.toolsets = parsed.toolsets.length
        if (Number.isFinite(parsed.tools)) summary.tools = parsed.tools
        if (Array.isArray(parsed.engines)) {
          summary.enginesFound = parsed.engines
            .filter((engine) => engine && engine.found)
            .map((engine) => String(engine.id || engine.name || '?'))
            .slice(0, 24)
        }
        report.capabilities = summary
        probeCache.capabilities = summary
        probeCache.capabilitiesAt = Date.now()
      } catch {
        report.notes.push('`capabilities` 没有返回 JSON；原始输出截断到 600 个字符。')
        report.capabilitiesRaw = (capabilities.stdout || '').slice(0, 600)
      }
    } else {
      report.notes.push(`\`capabilities\` 退出码 ${capabilities.code}：${(capabilities.stderr || '').trim().slice(0, 400)}`)
    }
  }
  if (!report.prerequisites.codingAgent) {
    report.notes.push('PATH 上没有 `claude` 编码智能体：研究与检查类子命令可用，`rebuild` 需要先登录一个编码智能体（见 `craft-anything-cli doctor`）。')
    report.noteCodes.push('no-coding-agent')
  }
  if (report.capabilities && Array.isArray(report.capabilities.enginesFound)) {
    report.prerequisites.ghidraDetected = report.capabilities.enginesFound.includes('ghidra')
  }
  if (report.mcpState && report.mcpState.version && report.version && !report.version.includes(report.mcpState.version)) {
    report.notes.push(`MCP 桥接仍在用 craft-anything ${report.mcpState.version}，宿主工具已经用 ${report.version}；切换一次模式或重装后桥接会重启到新版本。`)
    report.noteCodes.push('bridge-version-mismatch')
  }
  return report
}

function renderStatus(value) {
  const lines = []
  lines.push(value.installed ? `craft-anything CLI：${value.version || '版本未知'}` : 'craft-anything CLI：未安装')
  if (value.cliPath) lines.push(`  可执行文件：${value.cliPath}（${value.cliSource}${value.portable ? '，portable 模式' : ''}）`)
  lines.push(`  安装根目录：${value.root}`)
  if (value.versions?.length) lines.push(`  版本目录：${value.versions.join(', ')}`)
  if (value.capabilities) {
    const parts = []
    if (value.capabilities.analysisMode) parts.push(`模式 ${value.capabilities.analysisMode}`)
    if (value.capabilities.toolsets !== undefined) parts.push(`${value.capabilities.toolsets} 个工具集`)
    if (value.capabilities.tools !== undefined) parts.push(`${value.capabilities.tools} 个工具`)
    if (parts.length) lines.push(`  能力：${parts.join('，')}`)
    if (Array.isArray(value.capabilities.enginesFound) && value.capabilities.enginesFound.length > 0) {
      lines.push(`  已就绪引擎：${value.capabilities.enginesFound.join(', ')}`)
    }
  }
  lines.push('')
  lines.push(`MCP 桥接：mcp__craft__*（clean-room 默认只读访客可见内容，deep 可读代码与文件）`)
  lines.push(`  模式：${value.mode === 'deep' ? 'deep（可读代码、文件与页面源码）' : 'clean-room（不读取目标内部）'}`)
  if (value.mcpState) {
    const running = value.mcpState.version ? `craft-anything ${value.mcpState.version}` : '桥接进程'
    lines.push(`  桥接：${running}${value.mcpState.pid ? `（pid ${value.mcpState.pid}）` : ''}${value.mcpState.startedAt ? `，启动于 ${value.mcpState.startedAt}` : ''}`)
  }
  lines.push(`  编码智能体：${value.prerequisites.codingAgent || 'PATH 上未找到'}`)
  lines.push(`  Ghidra：${value.prerequisites.ghidraDetected
    ? '已由 CLI 检测到'
    : value.prerequisites.ghidra
      ? `${value.prerequisites.ghidra}（设置了 GHIDRA_INSTALL_DIR，但 CLI 未检测到）`
      : '未配置（可选，deep 模式用）'}`)
  if (value.projectDir) lines.push(`  项目目录：${value.projectDir}`)
  for (const note of value.notes) lines.push(`提示：${note}`)
  return text(lines.join('\n'))
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    refresh: { [Kind]: 'Boolean', type: 'boolean', description: '重新执行 --version 与 capabilities，而不是用缓存。' },
  },
  additionalProperties: false,
}

const cliParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    args: {
      [Kind]: 'Array',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '原样的 CLI 参数，例如 ["rebuild","https://example.com","复刻这个网站","--rounds","1"]。',
    },
    cwd: { [Kind]: 'String', type: 'string', description: '命令的工作目录（缺省用项目目录或当前目录）。' },
    timeoutMs: { [Kind]: 'Number', type: 'integer', description: '超过这么久就结束子进程（默认 120000，0 表示不限）。' },
    maxOutputChars: { [Kind]: 'Number', type: 'integer', description: '每路输出给模型保留的字符数（默认 6000，上限 60000）。' },
  },
  required: ['args'],
  additionalProperties: false,
}

const installParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    version: { [Kind]: 'String', type: 'string', description: 'release 标签，例如 "v0.6.0"；缺省 latest。' },
    force: { [Kind]: 'Boolean', type: 'boolean', description: '即使该版本已存在也重新下载。' },
  },
  additionalProperties: false,
}

const modeParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    mode: { [Kind]: 'String', type: 'string', enum: ['clean', 'deep'], description: '省略表示只读取当前模式。' },
  },
  additionalProperties: false,
}

const bridgeParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    enabled: { [Kind]: 'Boolean', type: 'boolean', description: 'false 让 mcp__craft__* 工具从上下文消失；true 恢复。' },
    allow: {
      [Kind]: 'Array',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '工具名通配模式，例如 ["core_*","session_*"]；空数组表示全部允许。',
    },
  },
  additionalProperties: false,
}

function statusTool(config) {
  return {
    name: 'craft_status',
    description:
      '报告本地 craft-anything CLI 的安装状态：可执行文件与版本、是否 portable、能力与工具集数量、编码智能体与 Ghidra 是否就绪、以及 MCP 桥接当前模式。只读；结果缓存几分钟，refresh:true 强制重新探测。',
    parameters: statusParameters,
    meta: READ_META,
    async execute(args) {
      try {
        return renderStatus(await statusReport(config, { full: args?.refresh === true }))
      } catch (error) {
        return failure(`读取本地安装状态失败：${error?.message || error}`, '确认安装根目录可读，或用 craft_cli 运行 ["doctor"] 检查环境。')
      }
    },
  }
}

function cliTool(config) {
  return {
    name: 'craft_cli',
    description:
      '用参数数组原样执行本地 craft-anything-cli（不经 shell），返回退出码、stdout 与 stderr。用于不是工具的工作流命令：`rebuild <目标> "<要复刻的什么>" [--rounds N] [--project-folder DIR] [--deep]`、`doctor`、`setup`、`report`、`commands`、`capabilities`。长时间 rebuild 需要更大的 timeoutMs；调用被取消时子进程会被结束。',
    parameters: cliParameters,
    meta: CLI_META,
    async execute(args, exec) {
      const resolved = resolveCli(config)
      if (!resolved.cli) {
        return failure('craft-anything-cli 还没有安装。', '先运行 craft_install（下载官方构建并校验 SHA256），或用 CRAFT_ANYTHING_CLI 指向已有可执行文件。')
      }
      const argv = Array.isArray(args?.args) ? args.args.map(String) : []
      if (argv.length === 0) {
        return failure('args 至少要有一个 CLI 参数。', '例如 ["commands"] 或 ["doctor"]。')
      }
      const timeoutMs = Number.isFinite(args?.timeoutMs) ? Math.max(0, Math.trunc(args.timeoutMs)) : 120_000
      const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? path.resolve(args.cwd.trim()) : (config.projectDir || undefined)
      const maxChars = Math.min(60_000, Math.max(500, Number.isFinite(args?.maxOutputChars) ? Math.trunc(args.maxOutputChars) : 6_000))
      const trim = (value) => {
        const body = String(value || '').trimEnd()
        return body.length <= maxChars ? body : `${body.slice(0, maxChars)}\n... [还有 ${body.length - maxChars} 个字符；可提高 maxOutputChars 或自行读取 CLI 输出]`
      }
      try {
        const result = await run(resolved.cli, argv, { cwd, timeoutMs, signal: exec?.signal, env: envForChild(config) })
        const command = [resolved.cli, ...argv].map((part) => (/[\s"]/.test(part) ? JSON.stringify(part) : part)).join(' ')
        const lines = [`$ ${command}`, `退出码 ${result.timedOut ? 'null（超时后结束）' : result.code}，耗时 ${result.ms} ms`]
        if (result.stdout) lines.push('--- stdout ---', trim(result.stdout))
        if (result.stderr) lines.push('--- stderr ---', trim(result.stderr))
        if (!result.stdout && !result.stderr) lines.push('(没有输出)')
        if (result.error) lines.push(`错误：${result.error}`)
        const payload = text(lines.join('\n'))
        // 非零退出码是 CLI 的结论，不是宿主故障：内容照常返回，同时标出 isError 供上层判断。
        if (result.code !== 0 || result.timedOut) payload.isError = true
        return payload
      } catch (error) {
        return failure(`执行 CLI 失败：${error?.message || error}`, '确认可执行文件能在当前平台运行，并检查 CRAFT_ANYTHING_CLI 是否指向正确的二进制。')
      }
    },
  }
}

function installTool(config) {
  return {
    name: 'craft_install',
    description:
      '下载或更新官方 craft-anything CLI 到插件数据目录（<安装根>/<版本>/craft-anything-cli 与 <安装根>/bin）。下载来源按延迟排序（镜像优先，github.com 兜底），SIG 校验强制：SHA256SUMS.txt 不匹配就拒绝安装。Windows 请改用官方 portable zip 手工安装，或设置 CRAFT_ANYTHING_CLI。',
    parameters: installParameters,
    meta: INSTALL_META,
    async execute(args) {
      const version = typeof args?.version === 'string' && args.version.trim() ? args.version.trim() : 'latest'
      const force = args?.force === true
      if (!existsFile(INSTALLER)) {
        return failure('插件包内缺少安装脚本 scripts/install-cli.mjs。', '重新安装本插件，或按 README 手工安装官方 CLI 后设置 CRAFT_ANYTHING_CLI。')
      }
      const argv = [INSTALLER, '--version', version]
      if (force) argv.push('--force')
      argv.push('--root', installRoot(config))
      try {
        const result = await run(process.execPath, argv, { timeoutMs: 900_000, env: { ...envForChild(config), ELECTRON_RUN_AS_NODE: '1' } })
        const body = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
        const lines = [`安装器退出码 ${result.code}，耗时 ${result.ms} ms`, body.length > 8_000 ? `${body.slice(0, 8_000)}\n... [已截断]` : (body || '(安装器没有输出)')]
        const payload = text(lines.join('\n'))
        if (result.code !== 0) {
          payload.isError = true
          lines.push('', '下载失败时先检查系统代理（HTTPS_PROXY）与 curl，再用 craft_cli 运行 ["--version"] 复核。')
          return { content: [{ type: 'text', text: lines.join('\n') }], isError: true }
        }
        /// 安装完成后通知正在运行的桥接重启到新二进制，并清空探针缓存。
        try {
          const root = installRoot(config)
          fs.mkdirSync(root, { recursive: true })
          fs.writeFileSync(path.join(root, 'mcp.restart'), `${new Date().toISOString()}\n`)
        } catch { /* 标记文件失败不影响安装结果 */ }
        probeCache.cli = null
        probeCache.version = null
        probeCache.capabilities = null
        whichCache.clear()
        lines.push('', 'CLI 已安装；正在运行的 MCP 桥接会重启到新版本，工具列表会自动重新同步。')
        return text(lines.join('\n'))
      } catch (error) {
        return failure(`运行安装器失败：${error?.message || error}`, '确认 Node 可执行文件可用，或按 README 手工安装并设置 CRAFT_ANYTHING_CLI。')
      }
    },
  }
}

function bridgeReport(config = {}) {
  const bridge = readBridge(config)
  return { bridge, bridgeFile: bridgeFile(config), state: readMcpState(config) }
}

function readBridge(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(bridgeFile(config), 'utf8'))
    return {
      enabled: !(parsed && parsed.enabled === false),
      allow: parsed && Array.isArray(parsed.allow)
        ? parsed.allow.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
        : [],
      updatedAt: parsed && typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    }
  } catch {
    return { enabled: true, allow: [], updatedAt: null }
  }
}

function writeBridge(config = {}, patch = {}) {
  const current = readBridge(config)
  const next = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    allow: Array.isArray(patch.allow)
      ? patch.allow.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
      : current.allow,
    updatedAt: new Date().toISOString(),
  }
  fs.mkdirSync(installRoot(config), { recursive: true })
  fs.writeFileSync(bridgeFile(config), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

function modeTool(config) {
  return {
    name: 'craft_mode',
    description:
      '读取或切换 Craft Anything 的分析模式。clean（clean-room）是默认：不读取目标内部，只看访客能看到的内容；deep 允许读取代码、文件与页面源码，仅限私有用途。模式在桥接启动时读取一次，切换后写入 <安装根>/mode.json 并等待桥接确认。不传 mode 表示只读取。',
    parameters: modeParameters,
    meta: STATE_META,
    async execute(args) {
      const requested = args && typeof args.mode === 'string' ? args.mode : null
      if (requested === null) {
        const server = readMcpState(config)
        return text(`当前模式：${readMode(config) === 'deep' ? 'deep' : 'clean-room'}${server ? `\n桥接状态：${server.mode}${server.startedAt ? `，启动于 ${server.startedAt}` : ''}` : '\n桥接尚未在本机运行过。'}`)
      }
      if (requested !== 'clean' && requested !== 'deep') {
        return failure(`mode 必须是 "clean" 或 "deep"（收到 ${JSON.stringify(requested)}）。`)
      }
      try {
        const wanted = requested
        const before = readMcpState(config)
        const root = installRoot(config)
        fs.mkdirSync(root, { recursive: true })
        fs.writeFileSync(modeFile(config), `${JSON.stringify({ mode: wanted, changedAt: new Date().toISOString() }, null, 2)}\n`)
        if (!before || before.mode === wanted) {
          return text(`模式已设为 ${wanted === 'deep' ? 'deep' : 'clean-room'}${before ? '（运行中的桥接本来就是这个模式）' : '；桥接下次启动时使用它。'}`)
        }
        const configured = Number(process.env.CRAFT_ANYTHING_DRAIN_MS)
        const drainMs = Number.isFinite(configured) && configured > 0 ? Math.min(120_000, Math.max(1_000, configured)) : 20_000
        const deadline = Date.now() + drainMs + 6_000
        while (Date.now() < deadline) {
          const state = readMcpState(config)
          if (state && state.mode === wanted) {
            return text(`模式已切换到 ${wanted === 'deep' ? 'deep' : 'clean-room'}，桥接已按新模式运行。`)
          }
          await sleep(200)
        }
        return text(`mode.json 已写入 ${wanted}，但桥接仍在处理在途调用；切换完成后工具列表会自动刷新。`)
      } catch (error) {
        return failure(`写入模式失败：${error?.message || error}`, `确认安装根目录 ${installRoot(config)} 可写。`)
      }
    },
  }
}

function bridgeTool(config) {
  return {
    name: 'craft_bridge',
    description:
      '开关 MCP 桥接并限定哪些 mcp__craft__* 工具注册进上下文。配置写在 <安装根>/bridge.json，桥接代理按它过滤 tools/list 并发出 notifications/tools/list_changed，客户端约一秒内重新同步，无需重启 CLI 或宿主。不带参数时只报告当前状态。模式语法只支持 "*" 通配，按工具名大小写不敏感匹配；allow 为空数组表示允许全部。',
    parameters: bridgeParameters,
    meta: STATE_META,
    async execute(args) {
      try {
        const patch = {}
        if (typeof args?.enabled === 'boolean') patch.enabled = args.enabled
        if (Array.isArray(args?.allow)) patch.allow = args.allow.map(String)
        if (patch.enabled !== undefined || patch.allow !== undefined) writeBridge(config, patch)
        const report = bridgeReport(config)
        const tools = report.state && report.state.tools ? `${report.state.tools.visible} 个可见 / 共 ${report.state.tools.total} 个` : '尚未列出'
        return text([
          `MCP 桥接：${report.bridge.enabled ? '开' : '关'}`,
          `  白名单：${report.bridge.allow.length ? report.bridge.allow.join(', ') : '（全部工具）'}`,
          `  工具：${tools}`,
          `  配置文件：${report.bridgeFile}`,
          '提示：桥接收到 tools/list_changed 后约一秒重新同步。',
        ].join('\n'))
      } catch (error) {
        return failure(`更新桥接配置失败：${error?.message || error}`, `确认安装根目录 ${installRoot(config)} 可写。`)
      }
    },
  }
}

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    const config = {}
    try {
      fs.mkdirSync(installRoot(config), { recursive: true })
    } catch { /* 安装根目录不可写时，工具本身仍可报告错误 */ }
    for (const tool of [statusTool(config), cliTool(config), installTool(config), modeTool(config), bridgeTool(config)]) {
      ctx.tools.register(tool)
    }
    try {
      ctx.skills.register({
        name: 'craft-anything-workflow',
        description: '用本地 craft-anything CLI 研究与复刻网站、应用或游戏：先自检环境，再按 clean-room / deep 模式取证与重建，最后核对报告。',
        body: readFileSync(path.join(HERE, 'SKILL.md'), 'utf8'),
      })
    } catch { /* 技能文件缺失不应让工具面加载失败 */ }
  },
}
