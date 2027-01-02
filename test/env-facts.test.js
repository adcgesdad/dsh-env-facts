import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import apply from '../lib/index.js'

function fixture(t, config, context) {
  const home = mkdtempSync(join(tmpdir(), 'env-facts-'))
  const env = { DSH_HOME: process.env.DSH_HOME, DSH_PROFILE: process.env.DSH_PROFILE }
  t.after(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(home, { recursive: true, force: true })
  })
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'desktop'
  const root = join(home, 'profiles', 'desktop')
  const modules = join(root, 'node_modules')
  mkdirSync(join(modules, 'a'), { recursive: true })
  const save = (pkg) => writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
  save({ dependencies: { a: '*' }, dsh: { profile: { bundles: ['a'] } } })
  writeFileSync(join(modules, 'a', 'package.json'), '{"version":"1.0.0"}')
  let tool
  apply({ inject: (_, cb) => cb({ get: key => key === 'profileContext' ? context : undefined, tools: { register: value => { tool = value } } }) }, config)
  assert.equal(tool.name, 'env_facts')
  return { home, modules, save, tool, query: (domain, args) => tool.execute({ domain, ...args }) }
}

test('默认仅缓存 plugins，三个域的渲染均包含来源和时效', async t => {
  const { query, tool } = fixture(t)
  for (const domain of ['plugins', 'paths', 'runtime']) {
    const first = await query(domain)
    assert.equal(first.ok, true)
    assert.equal(first.cached, false)
    const next = await query(domain)
    assert.equal(next.cached, domain === 'plugins')
    const text = tool.output.render({}, next)[0].text
    for (const key of ['refreshedAt', 'source', 'cached']) assert.ok(text.includes(JSON.stringify(key)))
    assert.ok(text.includes(next.refreshedAt))
    assert.equal((await query(domain, { refresh: true })).cached, false)
  }
})

test('显式 TTL 继续生效，切换 DSH_HOME 后隔离缓存', async t => {
  const { query, home } = fixture(t, { pathsTtlMs: 10000, runtimeTtlMs: 10000 })
  for (const domain of ['paths', 'runtime']) {
    await query(domain)
    assert.equal((await query(domain)).cached, true)
  }
  process.env.DSH_HOME = join(home, 'other')
  assert.equal((await query('paths')).items[0].exists, false)
  assert.equal((await query('runtime')).host.dshHome, process.env.DSH_HOME)
})

test('宿主身份独立于查询目标和默认值', async t => {
  const { query } = fixture(t)
  const r = await query('runtime', { profile: 'web' })
  assert.equal(r.profile, 'web')
  assert.equal(r.host.profile, 'desktop')
  delete process.env.DSH_PROFILE
  assert.equal((await query('runtime')).host.profile, null)
})

test('拒绝非法域、路径和配置中的越界目录', async t => {
  const { query } = fixture(t, { profile: '..' })
  for (const profile of [undefined, '..', '.', '../other', '..\\other', 'C:dir', '/', 42, '\0']) {
    assert.equal((await query('paths', { profile })).ok, false)
  }
  assert.equal((await query('other')).ok, false)
})

test('刷新获取新数据，失败后不会回退到旧快照', async t => {
  const { query, save, home } = fixture(t)
  assert.equal((await query('plugins')).items[0].version, '1.0.0')
  save({ dependencies: {} })
  assert.equal((await query('plugins', { refresh: true })).items.length, 0)
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), '{')
  assert.equal((await query('plugins', { refresh: true })).ok, false)
  assert.equal((await query('plugins')).ok, false)
})

test('损坏、缺失的包和异常 bundles 不影响正常条目', async t => {
  const { query, modules, save } = fixture(t)
  mkdirSync(join(modules, 'broken'))
  writeFileSync(join(modules, 'broken', 'package.json'), '{')
  save({ dependencies: { a: '*', broken: '*', missing: '*' },
    dsh: { profile: { bundles: [null, 42, 'a', '@deepseek-ai/example'] } } })
  const result = await query('plugins')
  const [a, broken, missing] = result.items
  assert.equal(a.version, '1.0.0')
  assert.equal(a.inBundles, true)
  assert.equal(broken.exists, true)
  assert.ok(broken.note)
  assert.equal(missing.exists, false)
  assert.deepEqual(result.notInBundles, ['broken', 'missing'])
  assert.equal(result.bundleOnly[0].builtin, true)
  assert.doesNotMatch(result.warnings.join(), /不会应用/)
})

test('权限不足时返回未知，不误报缺失', async t => {
  const { query, modules } = fixture(t)
  const original = fs.lstatSync
  const mock = t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === join(modules, 'a')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    return original(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    const [item] = (await query('plugins')).items
    assert.equal(item.exists, null)
    assert.equal(item.link, null)
    assert.match(item.note, /EACCES/)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('符号链接与断链均保留目标', async t => {
  const { query, modules, save } = fixture(t)
  const target = join(modules, 'a')
  symlinkSync(target, join(modules, 'linked'), 'junction')
  save({ dependencies: { linked: '*' } })
  const first = (await query('plugins')).items[0]
  assert.equal(first.link, true)
  assert.equal(first.linkTarget, target)
  assert.equal(first.version, '1.0.0')
  rmSync(target, { recursive: true })
  const broken = (await query('plugins', { refresh: true })).items[0]
  assert.equal(broken.linkTarget, target)
  assert.match(broken.note, /软链目标不存在/)
})

test('宿主 profileContext 优先于环境变量，查询参数只改变目标', async t => {
  const { query } = fixture(t, {}, { name: 'check' })
  assert.equal((await query('paths')).profile, 'check')
  const result = await query('runtime', { profile: 'web' })
  assert.equal(result.host.profile, 'check')
  assert.equal(result.profile, 'web')
  assert.ok(result.source.includes('profileContext.name'))
})
