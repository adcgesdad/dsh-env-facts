/**
 * dsh-env-facts —— 只读的环境事实层。
 *
 * 定位：一层「现场接口」，不是第二份真相。
 * 权威数据都在磁盘上（profile 的 package.json、cordis.patch.yml、unlag 日志），这里只做
 * 「发现 + 归一化 + 补语义」，不复制、不落库、不写入任何文件。
 *
 * 为什么需要它：回答「现在装了什么插件」「关键目录在哪」「刚才那次重载成功了吗」
 * 这类问题，如果每次都要现场翻目录、比对文件时间，那就又慢又容易记错。
 * 这里把那些动作固定成三个域，输出带 refreshedAt 与 source。
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/* ───────────────────────── 配置 ───────────────────────── */

const DEFAULTS = {
  profile: '',
  pluginsTtlMs: 60_000,
  pathsTtlMs: 60_000,
  runtimeTtlMs: 15_000,
}

function loadConfig(config = {}) {
  const source = config && typeof config === 'object' ? config : {}
  const profile = typeof source.profile === 'string' ? source.profile.trim() : ''
  return {
    profile: profile || (process.env.DSH_PROFILE || 'desktop'),
    pluginsTtlMs: positiveInt(source.pluginsTtlMs, DEFAULTS.pluginsTtlMs),
    pathsTtlMs: positiveInt(source.pathsTtlMs, DEFAULTS.pathsTtlMs),
    runtimeTtlMs: positiveInt(source.runtimeTtlMs, DEFAULTS.runtimeTtlMs),
  }
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/* ───────────────────────── 小工具 ───────────────────────── */

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function iso(ms) {
  if (!Number.isFinite(ms)) return null
  try {
    return new Date(ms).toISOString()
  } catch {
    return null
  }
}

/** 软链目标归一成能直接 existsSync 的绝对路径（去掉 Windows 的 \\?\ 前缀）。 */
function normalizeLinkTarget(target, linkPath) {
  if (typeof target !== 'string' || !target) return null
  const stripped = target.replace(/^\\\\\?\\/, '')
  return isAbsolute(stripped) ? stripped : resolve(dirname(linkPath), stripped)
}

function describeDir(path) {
  if (!existsSync(path)) return { exists: false, kind: null, size: null, mtime: null }
  try {
    const st = statSync(path)
    return {
      exists: true,
      kind: st.isDirectory() ? 'dir' : 'file',
      size: st.isDirectory() ? null : st.size,
      mtime: iso(st.mtimeMs),
    }
  } catch (e) {
    return { exists: true, kind: null, size: null, mtime: null, error: e.message }
  }
}

/* ───────────────────────── 域：plugins ───────────────────────── */

function collectPlugins(profile) {
  const warnings = []
  const root = join(dshHome(), 'profiles', profile)
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) {
    return { ok: false, message: `找不到 profile 配置：${pkgPath}` }
  }

  let pkg
  try {
    pkg = readJson(pkgPath)
  } catch (e) {
    return { ok: false, message: `解析 ${pkgPath} 失败：${e.message}` }
  }

  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const nodeModules = join(root, 'node_modules')
  const items = []

  for (const name of Object.keys(deps)) {
    const dir = join(nodeModules, ...name.split('/'))
    const item = {
      name,
      declared: deps[name],
      version: null,
      link: false,
      linkTarget: null,
      inBundles: bundles.includes(name),
      note: null,
    }

    try {
      const st = lstatSync(dir)
      item.link = st.isSymbolicLink()
      if (item.link) {
        try {
          item.linkTarget = normalizeLinkTarget(readlinkSync(dir), dir)
        } catch {
          item.linkTarget = null
        }
      }
    } catch {
      item.note = 'node_modules 里没有这个包'
      warnings.push(`${name} 写在 dependencies 里，但 node_modules 找不到`)
    }

    const innerPkg = join(dir, 'package.json')
    if (existsSync(innerPkg)) {
      try {
        const inner = readJson(innerPkg)
        item.version = typeof inner.version === 'string' ? inner.version : null
      } catch (e) {
        item.note = `包内 package.json 解析失败：${e.message}`
      }
    } else if (!item.note) {
      item.note = '包里没有 package.json'
    }

    if (item.link && item.linkTarget && !existsSync(item.linkTarget)) {
      item.note = `软链目标不存在：${item.linkTarget}`
      warnings.push(`${name} 的软链断了`)
    }

    items.push(item)
  }

  const depNames = new Set(Object.keys(deps))
  const bundleOnly = bundles
    .filter((name) => !depNames.has(name))
    .map((name) => ({ name, builtin: name.startsWith('@deepseek-ai/') }))
  const notInBundles = Object.keys(deps).filter((name) => !bundles.includes(name))

  if (notInBundles.length > 0) {
    warnings.push(
      `${notInBundles.join('、')} 在 dependencies 里但不在 dsh.profile.bundles —— 改了文件宿主不会应用`,
    )
  }

  const linked = items.filter((item) => item.link).length
  return {
    ok: true,
    items,
    bundleOnly,
    notInBundles,
    summary: `${Object.keys(deps).length} 个第三方依赖（${linked} 个链到本地源码），${bundles.length} 个 bundle 条目（其中 ${bundleOnly.length} 个不是依赖）`,
    source: [pkgPath, nodeModules],
    warnings,
  }
}

/* ───────────────────────── 域：paths ───────────────────────── */

function collectPaths(profile) {
  const home = dshHome()
  const candidates = [
    { name: 'DSH_HOME', path: home },
    { name: 'profile', path: join(home, 'profiles', profile) },
    { name: 'plugin-src', path: join(home, 'plugin-src') },
    { name: 'integrations', path: join(home, 'integrations') },
    { name: 'unlag 日志', path: join(home, 'unlag-reload.log') },
    { name: 'unlag 插件', path: join(home, 'profiles', profile, 'node_modules', 'dsh-unlag') },
  ]

  const items = candidates.map((entry) => ({ ...entry, ...describeDir(entry.path) }))
  const missing = items.filter((item) => !item.exists)

  return {
    ok: true,
    items,
    summary: `${items.length} 个关键路径，${missing.length} 个不存在`,
    source: ['process.env.DSH_HOME'],
    warnings: missing.map((item) => `${item.name} 不存在：${item.path}`),
  }
}

/* ───────────────────────── 域：runtime ───────────────────────── */

const UNLAG_STATE_PATH = '/dsh-unlag/state'

/** unlag 的 /state 响应本来就很大（带每个 bundle 的字节与依赖），这里只挑要看的那几项。 */
function pickOperation(operation) {
  if (!operation || typeof operation !== 'object') return null
  return {
    id: operation.id ?? null,
    status: operation.status ?? null,
    requestId: operation.requestId ?? null,
    attempts: operation.attempts ?? null,
    completion: operation.completion ?? null,
    pending: operation.pending ?? null,
    failed: operation.failed ?? null,
    rebuild: operation.rebuild ?? null,
    restart: operation.restart ?? null,
    warnings: Array.isArray(operation.warnings) ? operation.warnings : [],
    carriedEntries: Array.isArray(operation.carriedEntries) ? operation.carriedEntries : [],
    newlyFailed: Array.isArray(operation.newlyFailed) ? operation.newlyFailed : [],
    preexistingInactive: Array.isArray(operation.preexistingInactive) ? operation.preexistingInactive : [],
  }
}

async function readUnlagState(webUrl) {
  if (!webUrl) return { reached: false, note: '没有 DSH_WEB_URL，跳过 unlag 状态' }

  let url
  try {
    url = new URL(UNLAG_STATE_PATH, webUrl).href
  } catch {
    return { reached: false, note: `DSH_WEB_URL 解析不了：${webUrl}` }
  }

  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(2000) })
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? '2 秒内没应答' : String(e?.message ?? e)
    return { reached: false, url, note: `读不到 unlag 状态（${why}）：${url}` }
  }
  if (!res.ok) return { reached: false, url, note: `unlag 状态接口回了 ${res.status}` }

  let body
  try {
    body = await res.json()
  } catch (e) {
    return { reached: false, url, note: `unlag 状态不是 JSON：${e?.message ?? e}` }
  }

  const served = body?.served && typeof body.served === 'object' ? body.served : null
  return {
    reached: true,
    url,
    version: body?.version ?? null,
    codeStamp: body?.code ?? null,
    switches: {
      plugins: body?.plugins === true,
      page: body?.page === true,
      agentRefresh: body?.agentRefresh === true,
      saved: body?.saved === true,
    },
    served: served ? { status: served.status ?? null, entries: served.entries ?? null, id: served.id ?? null } : null,
    operation: pickOperation(body?.operation),
    boot: {
      rev: body?.boot?.rev ?? null,
      entries: body?.boot?.entries ?? null,
      at: body?.boot?.at ?? null,
    },
    note: null,
  }
}

function describeUnlag(unlag) {
  if (!unlag.reached) return unlag.note ?? 'unlag 状态读不到'
  const parts = []
  if (unlag.version) parts.push(`unlag ${unlag.version}`)
  if (unlag.boot?.rev) {
    parts.push(`插件图 rev ${String(unlag.boot.rev).slice(0, 12)}（${unlag.boot.entries ?? '?'} 条）`)
  }
  if (unlag.operation) {
    const tail = unlag.operation.requestId ? ` ${unlag.operation.requestId}` : ''
    parts.push(`最近一次重载 ${unlag.operation.status ?? '?'}${tail}`)
  }
  return parts.join('，') || 'unlag 状态读到了但没内容'
}

function describeUnlagLog(log) {
  if (!log.exists) return log.note ?? '没有 unlag 日志'
  if (!log.lastReload) return 'unlag 日志在，但没找到重载记录'
  const at = String(log.lastReload.at).replace('T', ' ').slice(0, 19)
  return `最近一次重载 ${at}（${log.lastReload.detail}）`
}

/** 宿主启动后改过的 link 包：正在跑的很可能还是旧代码，这是「改了没生效」最常见的形态。 */
function packageEntryFile(pkgDir) {
  try {
    const pkg = readJson(join(pkgDir, 'package.json'))
    const main = typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main.trim() : ''
    if (main) {
      const entry = join(pkgDir, main)
      if (existsSync(entry)) return entry
    }
  } catch {
    /* 读不到 package.json 就退回默认入口 */
  }
  const fallback = join(pkgDir, 'lib', 'index.js')
  return existsSync(fallback) ? fallback : null
}

function collectStalePackages(profile, effectiveAtMs) {
  const root = join(dshHome(), 'profiles', profile)
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) return []

  let deps
  try {
    deps = readJson(pkgPath)?.dependencies
  } catch {
    return []
  }
  if (!deps || typeof deps !== 'object') return []

  const stale = []
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
    const entry = packageEntryFile(join(root, 'node_modules', ...name.split('/')))
    if (!entry) continue
    try {
      const st = statSync(entry)
      if (st.mtimeMs > effectiveAtMs) {
        stale.push({
          name,
          entry,
          mtime: iso(st.mtimeMs),
          note: '上次启动或刷新之后改过，正在跑的可能是旧代码',
        })
      }
    } catch {
      /* 读不到时间就跳过 */
    }
  }
  return stale
}

function parseReloadCounts(detail) {
  const counts = {}
  for (const m of String(detail).matchAll(/([a-z ]+?)=(\d+)/g)) counts[m[1].trim()] = Number(m[2])
  return counts
}

function readUnlagLog() {
  const path = join(dshHome(), 'unlag-reload.log')
  const base = { path, exists: false, size: null, lines: [], lastReload: null, note: null }
  if (!existsSync(path)) return { ...base, note: `没有 unlag 日志：${path}` }

  try {
    const text = readFileSync(path, 'utf8')
    const lines = text.split(/\r?\n/).filter((line) => line.trim()).slice(-10)
    let lastReload = null
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = lines[i].match(/^(\S+)\s+plugins reloaded \((.*)\)\s*$/)
      if (m) {
        lastReload = { at: m[1], detail: m[2], counts: parseReloadCounts(m[2]) }
        break
      }
    }
    return { ...base, exists: true, size: statSync(path).size, lines, lastReload }
  } catch (e) {
    return { ...base, note: `读不了 unlag 日志：${e?.message ?? e}` }
  }
}

async function collectRuntime(profile) {
  const warnings = []
  const uptimeSeconds = Math.round(process.uptime())
  const startedAtMs = Date.now() - uptimeSeconds * 1000
  const host = {
    pid: process.pid,
    ppid: process.ppid,
    profile,
    execPath: process.execPath,
    cwd: process.cwd(),
    dshHome: dshHome(),
    platform: process.platform,
    arch: process.arch,
    node: process.versions?.node ?? null,
    electron: process.versions?.electron ?? null,
    startedAt: iso(startedAtMs),
    uptimeSeconds,
    webUrl:
      typeof process.env.DSH_WEB_URL === 'string' && process.env.DSH_WEB_URL.trim()
        ? process.env.DSH_WEB_URL.trim()
        : null,
    sessionId: process.env.DSH_SESSION_ID ?? null,
  }

  // 宿主进程的环境变量里通常没有 DSH_WEB_URL（那是给工具子进程的），所以 HTTP state
  // 拿不到是常态；这时退回去读 unlag 自己的日志——重载做没做成，日志写得不比 state 少。
  const state = await readUnlagState(host.webUrl)
  const log = readUnlagLog()
  // 基准取「启动」和「最近一次重载完成」里更晚的那个：刷新过的包不该再算旧。
  const reloadedAtMs = log.lastReload?.at ? Date.parse(log.lastReload.at) : Number.NaN
  const effectiveAtMs = Number.isFinite(reloadedAtMs) ? Math.max(startedAtMs, reloadedAtMs) : startedAtMs
  const stale = collectStalePackages(profile, effectiveAtMs)

  if (!state.reached && state.note) warnings.push(state.note)
  if (state.reached) {
    const op = state.operation
    if (op && op.newlyFailed.length > 0) {
      warnings.push(`最近一次重载有插件没起来：${op.newlyFailed.join('、')}`)
    }
    if (state.served && state.served.status && state.served.status !== 'served') {
      warnings.push(`unlag 自己不在被服务的插件集里（${state.served.status}）`)
    }
  }
  if (log.exists && !state.reached) {
    const failed = log.lastReload?.counts?.['newly not running'] ?? 0
    if (failed > 0) warnings.push(`最近一次重载有 ${failed} 个插件没起来`)
  }
  if (stale.length > 0) {
    warnings.push(`${stale.map((item) => item.name).join('、')} 在宿主启动后改过，正在跑的可能是旧代码`)
  }

  const runtimeText = `${
    host.electron ? `electron ${host.electron}` : `node ${host.node}`
  }，宿主 pid ${host.pid}，已跑 ${Math.round(uptimeSeconds / 60)} 分钟`
  const unlagText = state.reached ? describeUnlag(state) : describeUnlagLog(log)

  return {
    ok: true,
    host,
    unlag: { state, log },
    stale,
    summary: `${runtimeText}；${unlagText}`,
    source: [
      'process',
      log.path,
      host.webUrl ? `${host.webUrl}${UNLAG_STATE_PATH}` : '(宿主没有 DSH_WEB_URL，未读 HTTP state)',
    ],
    warnings,
  }
}

/* ───────────────────────── 工具 ───────────────────────── */

const TOOL_DESCRIPTION = `读 DSH 当前的环境事实：插件装了什么、关键目录在哪、宿主进程是哪个。
只读、不写盘；runtime 域只连本机 unlag 的状态接口，不访问外网。

用它代替现场考古：不要每次回答「我装了什么插件」「刚才那次热重载成功了吗」都去翻目录、看日志。
三个域：
- plugins     profile 的 dependencies / dsh.profile.bundles / 每个包的实际 version 与软链目标，外加不一致告警
- paths       DSH_HOME、profile、plugin-src、integrations、unlag 日志等关键路径的存在性与大小
- runtime     宿主 pid / 启动时间 / node 或 electron 版本 / profile / 工作目录 / web 端口，外加 unlag 的开关状态、插件图修订、最近一次热重载的 requestId 与失败项

输出里带 refreshedAt（这份快照是什么时候取的）和 source（读了哪些文件），据此判断是否需要 refresh。
缓存很短（plugins 60s / paths 60s / runtime 15s），刚改过文件就传 refresh: true。`

const DOMAINS = ['plugins', 'paths', 'runtime']

function renderValue(value) {
  const head = String(value?.summary ?? value?.message ?? '')
  const payload = {}
  if (Array.isArray(value?.items) && value.items.length > 0) payload.items = value.items
  if (Array.isArray(value?.bundleOnly) && value.bundleOnly.length > 0) payload.bundleOnly = value.bundleOnly
  if (Array.isArray(value?.notInBundles) && value.notInBundles.length > 0) payload.notInBundles = value.notInBundles
  if (value?.host && typeof value.host === 'object') payload.host = value.host
  if (value?.unlag && typeof value.unlag === 'object') payload.unlag = value.unlag
  if (Array.isArray(value?.stale) && value.stale.length > 0) payload.stale = value.stale
  const body = Object.keys(payload).length > 0 ? JSON.stringify(payload, null, 2) : ''
  const tail =
    Array.isArray(value?.warnings) && value.warnings.length > 0 ? `\n\n注意：\n- ${value.warnings.join('\n- ')}` : ''
  return [{ type: 'text', text: [head, body, tail].filter(Boolean).join('\n\n') }]
}

export function apply(root, config = {}) {
  const live = loadConfig(config)

  root.inject(['tools'], (ctx) => {
    const cache = new Map()

    ctx.tools.register({
      name: 'env_facts',
      description: TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          domain: {
            type: 'string',
            enum: DOMAINS,
            description: '要看哪一类事实：plugins / paths / runtime。',
          },
          refresh: {
            type: 'boolean',
            description: '跳过缓存重新取一遍。刚改过文件、刚装过插件时用它。',
          },
          profile: {
            type: 'string',
            description: 'profile 名，默认用配置或 DSH_PROFILE（通常是 desktop）。',
          },
        },
        required: ['domain'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            domain: { type: 'string' },
            summary: { type: 'string' },
            message: { type: 'string' },
            refreshedAt: { type: 'string' },
            cached: { type: 'boolean' },
          },
          required: ['ok'],
        },
        render: (_args, value) => renderValue(value),
      },
      execute: async (args) => {
        const domain = String(args?.domain ?? '').trim()
        if (!DOMAINS.includes(domain)) {
          return { ok: false, domain, message: `不认识的 domain：${domain || '（空）'}，可用：${DOMAINS.join(' / ')}` }
        }

        const profileArg = String(args?.profile ?? '').trim()
        const profile = profileArg || live.profile
        const refresh = args?.refresh === true
        const ttl =
          domain === 'paths'
            ? live.pathsTtlMs
            : domain === 'runtime'
              ? live.runtimeTtlMs
              : live.pluginsTtlMs
        const key = `${domain}:${profile}`

        const hit = cache.get(key)
        if (!refresh && hit && Date.now() - hit.at < ttl) {
          return { ...hit.value, cached: true }
        }

        let value
        try {
          value =
            domain === 'plugins'
              ? collectPlugins(profile)
              : domain === 'runtime'
                ? await collectRuntime(profile)
                : collectPaths(profile)
        } catch (e) {
          return { ok: false, domain, message: `读 ${domain} 时出错：${e.message}` }
        }

        if (value.ok === false) {
          return { ok: false, domain, message: String(value.message ?? '读取失败') }
        }

        const result = {
          ok: true,
          domain,
          profile,
          refreshedAt: new Date().toISOString(),
          cached: false,
          ...value,
        }
        cache.set(key, { at: Date.now(), value: result })
        return result
      },
    })
  })
}

export default apply
