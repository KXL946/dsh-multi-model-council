/**
 * 校验市场索引。
 *
 * 优先用 DSH 自带的解析器（`@deepseek-ai/dsh-plugin-market-index`）——它和宿主
 * 用的是同一份规则；找不到时（在别人的机器上、或在普通 node 里跑）退回内置的
 * 等价检查，保证这个脚本到哪都能用。
 *
 *   node validate-index.mjs <index.json>[=<索引URL>] [...]
 */
import fs from 'node:fs'

const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const MAX_INLINE_ICON_BYTES = 32 * 1024
const SOURCE_TYPES = new Set(['npm', 'git'])

async function loadOfficialParser() {
  const candidates = [
    'file:///D:/dpsk/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js',
    '@deepseek-ai/dsh-plugin-market-index',
  ]
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier)
      if (typeof mod.parseMarketIndex === 'function') return mod
    } catch {
      // 下一个候选；全都失败就走内置校验。
    }
  }
  return undefined
}

/** 内置校验：覆盖宿主解析器里与本插件相关的那些规则。 */
function builtinParse(raw, indexUrl) {
  const fail = (at, reason) => { throw new Error(`${at} ${reason}`) }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('根', '必须是对象')
  if (raw.format !== 1) fail('$.format', '必须是 1')
  const titleOf = (value, at) => {
    if (typeof value === 'string' && value !== '') return value
    if (value && typeof value === 'object' && typeof value.en === 'string') return value.en
    return fail(at, '必须是字符串或本地化对象')
  }
  titleOf(raw.title, '$.title')
  if (raw.description !== undefined) titleOf(raw.description, '$.description')
  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) fail('$.plugins', '必须是非空数组')

  const plugins = raw.plugins.map((plugin, index) => {
    const at = `$.plugins[${index}]`
    if (!PACKAGE_NAME.test(plugin?.name ?? '')) fail(`${at}.name`, '不是合法的 npm 包名')
    if (plugin.icon !== undefined) {
      const icon = String(plugin.icon)
      const inline = icon.startsWith('data:')
      const remote = /^https?:\/\//.test(icon)
      if (!inline && !remote) fail(`${at}.icon`, '必须是 data: 或 http(s) URL')
      if (inline && Math.ceil((icon.length * 3) / 4) > MAX_INLINE_ICON_BYTES) fail(`${at}.icon`, '内联图标超过 32 KiB')
    }
    if (plugin.repository !== undefined) {
      if (!/^https?:\/\//.test(plugin.repository?.url ?? '')) fail(`${at}.repository.url`, '必须是 http(s) URL')
      const directory = plugin.repository.directory
      if (directory !== undefined && !/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/.test(directory)) {
        fail(`${at}.repository.directory`, '必须是相对目录，且不能是 . 或 ..')
      }
    }
    if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) fail(`${at}.versions`, '必须非空')
    const versions = plugin.versions.map((version, vi) => {
      const vat = `${at}.versions[${vi}]`
      if (!/^\d+\.\d+\.\d+([-+].+)?$/.test(version?.version ?? '')) fail(`${vat}.version`, '必须是 SemVer')
      if (!SOURCE_TYPES.has(version?.source?.type)) fail(`${vat}.source.type`, '必须是 npm 或 git')
      if (version.source.type === 'git') {
        if (!/^https?:\/\//.test(version.source.url ?? '')) fail(`${vat}.source.url`, '必须是 http(s) URL')
        if (!/^[a-f0-9]{40}$/.test(version.source.commit ?? '')) fail(`${vat}.source.commit`, '必须是 40 位小写 hex')
      }
      if (version.source.registry !== undefined && !/^https?:\/\//.test(version.source.registry)) {
        fail(`${vat}.source.registry`, '必须是 http(s) URL')
      }
      return version
    })
    return { ...plugin, versions }
  })
  return { format: 1, title: raw.title, plugins }
}

function installTarget(name, version) {
  if (version.source.type === 'npm') {
    return { spec: `${name}@${version.version}`, registry: version.source.registry }
  }
  const path = version.source.path === undefined ? '' : `&path:/${version.source.path}`
  return { spec: `git+${version.source.url.replace(/\.git$/, '')}.git#${version.source.commit}${path}` }
}

const official = await loadOfficialParser()
if (official === undefined) console.log('（未找到 DSH 自带解析器，改用内置校验）')

const targets = process.argv.slice(2)
if (targets.length === 0) {
  console.error('用法: node validate-index.mjs <index.json>[=<索引URL>] [...]')
  process.exit(1)
}

let failed = 0
for (const spec of targets) {
  const [file, url] = spec.includes('=') ? spec.split('=') : [spec, 'https://example.test/index.json']
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const parsed = official === undefined
      ? builtinParse(raw, url)
      : official.parseMarketIndex(raw, url)
    console.log(`\n=== ${file} ===`)
    console.log(`format=${parsed.format}  plugins=${parsed.plugins.length}`)
    for (const plugin of parsed.plugins) {
      const version = plugin.versions[0]
      const target = official === undefined
        ? installTarget(plugin.name, version)
        : official.marketInstallTarget(plugin.name, version)
      const iconBytes = Math.round(((plugin.icon ?? '').length * 3) / 4)
      console.log(`  ${plugin.name}@${version.version}`)
      console.log(`    标签 ${(plugin.metadata?.labels ?? []).join(' / ') || '(无)'}`)
      console.log(`    图标 ${iconBytes} B（上限 ${MAX_INLINE_ICON_BYTES}）`)
      console.log(`    来源 ${version.source.type}${version.source.commit ? ` · ${String(version.source.commit).slice(0, 8)}…` : ' · 客户端默认 registry'}`)
      console.log(`    安装 target=${target.spec}${target.registry ? `  registry=${target.registry}` : ''}`)
    }
  } catch (error) {
    failed++
    console.error(`\n=== ${file} ===\n  FAILED: ${error instanceof Error ? error.message : String(error)}`)
  }
}

if (failed > 0) process.exit(1)
console.log('\n索引校验通过')
