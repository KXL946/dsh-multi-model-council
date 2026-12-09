/**
 * 生成可直接托管的插件市场索引（format 1）。
 *
 * 产出两个文件，内容只差在 `source`：
 *
 *   site/npm/index.json   —— 版本来源是公共 npm。`npm publish` 之后即可用。
 *   site/git/index.json   —— 版本来源是 Git 仓库里的固定 commit（无需 npm 账号）。
 *
 * 用法：
 *   node build-index.mjs                      # 读 package.json 的版本，写占位仓库
 *   node build-index.mjs --git <url> <commit> # 指定 Git 来源
 *
 * 两个文件都能直接丢到 GitHub Pages / Cloudflare Pages / 任意静态托管，
 * 索引源填那个 URL 即可被 DSH 的「插件市场 → 索引源」读取。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.dirname(here)
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const icon = fs.readFileSync(path.join(packageRoot, 'icon.svg'))

const args = process.argv.slice(2)
const gitUrl = args[0] === '--git' ? args[1] : 'https://github.com/OWNER/REPO.git'
const gitCommit = args[0] === '--git' ? (args[2] ?? '0'.repeat(40)) : '0'.repeat(40)
/** 包在仓库里的相对目录；仓库根目录留空。`--dir <path>` 指定。 */
const dirFlag = args.indexOf('--dir')
const repositoryDirectory = dirFlag >= 0 ? args[dirFlag + 1] : undefined

const title = { en: 'Multi-model collaboration', zh: '多模型协同' }
const description = {
  en: 'Hands one question to several models inside one DSH Session — parallel, vote, debate, pipeline, or rule routing — and folds the result back into the conversation.',
  zh: '在同一个会话里把议题交给多个模型协同处理（并行／投票／辩论／接力／路由），并把结果折回对话。',
}

function baseIndex(source) {
  return {
    format: 1,
    title: { en: 'Multi-model council market', zh: '多模型协同 · 插件源' },
    description: {
      en: 'One bundle: multi-model collaboration for DSH.',
      zh: '一个插件：DSH 的多模型协同。',
    },
    metadata: {
      categories: { models: { title: { en: 'Models', zh: '模型' } } },
      labels: {
        'multi-model': { title: { en: 'Multi-model', zh: '多模型' } },
        'host-only': { title: { en: 'Host only', zh: '仅 Host' } },
        'zero-dependency': { title: { en: 'Zero dependency', zh: '零依赖' } },
      },
      sortKeys: {},
    },
    plugins: [
      {
        name: manifest.name,
        title,
        description,
        icon: `data:image/svg+xml;base64,${icon.toString('base64')}`,
        author: manifest.author ?? undefined,
        homepage: manifest.homepage ?? undefined,
        // 只给网页 URL；`directory` 表示包在仓库里的相对路径，仓库根目录时必须省略。
        repository: {
          url: gitUrl.replace(/\.git$/, '').replace(/^ssh:\/\/git@/, 'https://'),
          ...repositoryDirectory === undefined ? {} : { directory: repositoryDirectory },
        },
        metadata: {
          category: 'models',
          keywords: manifest.keywords ?? [],
          labels: ['multi-model', 'host-only', 'zero-dependency'],
          sortKeys: {},
        },
        versions: [
          {
            version: manifest.version,
            publishTimestamp: Math.floor(Date.now() / 1000),
            source,
            engines: { dsh: '>=0.2.0' },
          },
        ],
      },
    ],
  }
}

const now = new Date()
const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z')

const outputs = [
  ['npm', baseIndex({ type: 'npm' })],
  ['git', baseIndex({ type: 'git', url: gitUrl, commit: gitCommit })],
]

for (const [dir, index] of outputs) {
  const target = path.join(here, 'site', dir)
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  fs.writeFileSync(path.join(target, 'icon.svg'), icon)
  console.log(`${path.relative(packageRoot, path.join(target, 'index.json'))}  (${stamp})`)
}

// 包内容摘要，便于核对「这个 tgz 与 market 里声明的版本一致」。
const tgz = fs.readdirSync(path.join(packageRoot, 'dist'))
  .filter(file => file.endsWith('.tgz') && file.startsWith(`${manifest.name}-${manifest.version}`))
if (tgz.length > 0) {
  const bytes = fs.readFileSync(path.join(packageRoot, 'dist', tgz[0]))
  const digest = crypto.createHash('sha512').update(bytes).digest('base64')
  console.log(`\n${tgz[0]}  ${bytes.length} bytes\n  integrity sha512-${digest}`)
} else {
  console.log('\n(还没打包：先 pnpm pack --pack-destination dist)')
}

console.log(`\n索引源地址示例：`)
console.log(`  https://<你的用户名>.github.io/<仓库名>/npm/index.json`)
console.log(`  https://<你的用户名>.github.io/<仓库名>/git/index.json`)
