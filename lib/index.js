/**
 * dsh-env-facts —— 只读的环境事实层。
 *
 * 定位：一层「现场接口」，不是第二份真相。
 * 权威数据都在磁盘上（profile 的 package.json、cordis.patch.yml），这里只做
 * 「发现 + 归一化 + 补语义」，不复制、不落库、不写入任何文件。
 *
 * 为什么需要它：回答「现在装了什么插件」「关键目录在哪」「宿主跑的是什么版本」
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

function collectRuntime(profile) {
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

  const runtimeText = `${
    host.electron ? `electron ${host.electron}` : `node ${host.node}`
  }，宿主 pid ${host.pid}，已跑 ${Math.round(uptimeSeconds / 60)} 分钟`

  return {
    ok: true,
    host,
    summary: runtimeText,
    source: ['process'],
    warnings: [],
  }
}

/* ───────────────────────── 工具 ───────────────────────── */

const TOOL_DESCRIPTION = `读 DSH 当前的环境事实：插件装了什么、关键目录在哪、宿主进程是哪个。
只读、不写盘、不访问网络。

用它代替现场考古：不要每次回答「我装了什么插件」「宿主是什么版本」都去翻目录、看日志。
三个域：
- plugins     profile 的 dependencies / dsh.profile.bundles / 每个包的实际 version 与软链目标，外加不一致告警
- paths       DSH_HOME、profile、plugin-src、integrations 等关键路径的存在性与大小
- runtime     宿主 pid / 启动时间 / node 或 electron 版本 / profile / 工作目录 / web 端口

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
                ? collectRuntime(profile)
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
