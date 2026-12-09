/**
 * 发布准备与校验：把当前工作区的版本变成「可以被插件市场列出并安装」的状态。
 *
 *   node publish.mjs check                 # 只检查，不改任何东西
 *   node publish.mjs build                 # 重建两份索引（读 package.json 版本）
 *   node publish.mjs build --git <url> <commit> [--dir <path>]
 *
 * 不执行任何联网发布动作：`npm publish` 与 `git push` 由你本人跑（需要你的账号）。
 * 本脚本只保证「索引里声明的东西」与「实际产物」一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.dirname(here)
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const [command = 'check', ...rest] = process.argv.slice(2)

const say = (text = '') => console.log(text)
const problems = []
const notes = []

/** 这个包名在公共 registry 上是否已被占用。 */
async function checkName(name) {
  try {
    const response = await fetch(`https://registry.npmjs.org/${name}`, { method: 'HEAD' })
    if (response.status === 404) return { free: true }
    if (response.status === 200) return { free: false, status: response.status }
    return { free: null, status: response.status }
  } catch (error) {
    return { free: null, reason: error instanceof Error ? error.message : String(error) }
  }
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

function tarball() {
  const dir = path.join(packageRoot, 'dist')
  if (!fs.existsSync(dir)) return undefined
  const wanted = `${manifest.name}-${manifest.version}.tgz`
  return fs.existsSync(path.join(dir, wanted)) ? path.join(dir, wanted) : undefined
}

async function check() {
  say(`包名      ${manifest.name}`)
  say(`版本      ${manifest.version}`)
  say(`依赖      ${Object.keys(manifest.dependencies ?? {}).length === 0 ? '无（零依赖）' : Object.keys(manifest.dependencies).join(', ')}`)
  say(`客户端    ${manifest.dsh?.client ? `web · immediately=${manifest.dsh.client.immediately}` : '无'}`)
  say()

  const nameCheck = await checkName(manifest.name)
  if (nameCheck.free === true) say(`包名占用  未被占用 ✓`)
  else if (nameCheck.free === false) problems.push(`包名 ${manifest.name} 已被别人占用（HTTP ${nameCheck.status}），必须改名`)
  else say(`包名占用  无法确认（${nameCheck.reason}）`)

  const tgz = tarball()
  if (tgz === undefined) problems.push(`dist/ 里没有 ${manifest.name}-${manifest.version}.tgz，先跑 pnpm pack --pack-destination dist`)
  else say(`打包产物  ${path.relative(packageRoot, tgz)}（${fs.statSync(tgz).size} B）`)

  const site = path.join(here, 'site')
  for (const flavour of ['npm', 'git']) {
    const file = path.join(site, flavour, 'index.json')
    if (!fs.existsSync(file)) { problems.push(`缺少 site/${flavour}/index.json，先跑 publish.mjs build`); continue }
    const index = JSON.parse(fs.readFileSync(file, 'utf8'))
    const version = index.plugins?.[0]?.versions?.[0]
    if (version?.version !== manifest.version) problems.push(`site/${flavour}/index.json 声明 ${version?.version}，与 package.json 的 ${manifest.version} 不一致`)
    else say(`索引 ${flavour}   ${version.source.type === 'git' ? `commit ${String(version.source.commit).slice(0, 8)}…` : '公共 npm'} ✓`)
  }

  const commit = gitCommit()
  say(`git 提交  ${commit === undefined ? '不在 git 仓库里（git 来源不可用，npm 不受影响）' : `${commit.slice(0, 8)}…`}`)

  const npmLogin = (() => {
    try {
      execFileSync('npm', ['whoami'], { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      return true
    } catch {
      return false
    }
  })()
  if (npmLogin) say(`npm 登录   已登录 ✓`)
  else notes.push('npm 未登录：发布前跑 `npm login`（或设置 NPM_TOKEN）')

  say()
  if (problems.length > 0) {
    say('阻塞项：')
    for (const item of problems) say(`  ✗ ${item}`)
  } else {
    say('可以发布。')
  }
  if (notes.length > 0) {
    say('提示：')
    for (const item of notes) say(`  · ${item}`)
    }
  return problems.length === 0
}

function build() {
  // 在 DSH 的 Electron 里 process.execPath 是本体 exe，不是 node，必须用注入的可执行路径。
  const runtime = process.env.DSH_NODE_EXECUTABLE ?? process.execPath
  execFileSync(runtime, [path.join(here, 'build-index.mjs'), ...rest], { cwd: here, stdio: 'inherit' })
  say()
  execFileSync(runtime, [path.join(here, 'validate-index.mjs'),
    path.join(here, 'site', 'npm', 'index.json') + '=https://example.test/npm/index.json',
    path.join(here, 'site', 'git', 'index.json') + '=https://example.test/git/index.json',
  ], { cwd: here, stdio: 'inherit' })
}

if (command === 'build') build()
else if (command === 'check') {
  const ok = await check()
  process.exit(ok ? 0 : 1)
} else {
  say('用法: node publish.mjs [check|build] [--git <url> <commit>] [--dir <path>]')
  process.exit(1)
}
