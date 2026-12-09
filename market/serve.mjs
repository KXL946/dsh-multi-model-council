/**
 * 一个只服务本工作区的最小 npm registry + 市场索引源。
 *
 *   node serve.mjs [port]
 *
 * 端点：
 *   GET /index.json                                 插件市场索引（format 1）
 *   GET /icon.svg                                   图标
 *   GET /<name>                                     packument
 *   GET /<name>/<version>                           单版本 manifest
 *   GET /<name>/-/<file>.tgz                        tarball
 *   其它路径                                         代理到上游 registry 后透传
 *
 * 代理是必须的：pnpm 的 --registry 对整次安装生效，profile 里其它依赖也要从这里要；
 * 所以未知包一律转发到 COUNCIL_UPSTREAM_REGISTRY（默认 registry.npmmirror.com）。
 *
 * 只读本地 market/ 目录，不落盘。停止即 Ctrl+C。
 */
import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.dirname(here)
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const name = manifest.name
const PORT = Number(process.argv[2] ?? process.env.COUNCIL_MARKET_PORT ?? 3987)
const ORIGIN = `http://127.0.0.1:${PORT}`
const UPSTREAM = (process.env.COUNCIL_UPSTREAM_REGISTRY ?? 'https://registry.npmmirror.com').replace(/\/$/, '')

function tarballs() {
  return fs.readdirSync(here)
    .filter(file => file.endsWith('.tgz') && file.startsWith(`${name}-`))
    .map(file => {
      const full = path.join(here, file)
      const bytes = fs.readFileSync(full)
      return {
        file,
        version: file.slice(name.length + 1, -4),
        size: bytes.length,
        integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
        shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
        mtime: fs.statSync(full).mtimeMs,
      }
    })
    .sort((left, right) => left.version.localeCompare(right.version, undefined, { numeric: true }))
}

function packument() {
  const list = tarballs()
  if (list.length === 0) return undefined
  const versions = {}
  for (const entry of list) {
    versions[entry.version] = {
      ...manifest,
      name,
      version: entry.version,
      dist: {
        tarball: `${ORIGIN}/${name}/-/${entry.file}`,
        integrity: entry.integrity,
        shasum: entry.shasum,
      },
    }
  }
  const latest = list[list.length - 1].version
  return {
    name,
    description: manifest.description,
    'dist-tags': { latest },
    versions,
    time: {
      created: new Date(Math.min(...list.map(entry => entry.mtime))).toISOString(),
      modified: new Date(Math.max(...list.map(entry => entry.mtime))).toISOString(),
      [latest]: new Date(Math.max(...list.map(entry => entry.mtime))).toISOString(),
    },
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, ORIGIN)
  const send = (status, type, body) => {
    response.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    response.end(body)
  }
  const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value))

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(405, { error: 'method not allowed' })
  }

  const pathname = decodeURIComponent(url.pathname)

  if (pathname === '/' || pathname === '/index.json') {
    const indexFile = path.join(here, 'index.json')
    if (!fs.existsSync(indexFile)) return send(404, 'text/plain; charset=utf-8', 'index.json 还没生成，先跑 node build.mjs\n')
    return send(200, 'application/json; charset=utf-8', fs.readFileSync(indexFile))
  }

  if (pathname === '/icon.svg') {
    return send(200, 'image/svg+xml', fs.readFileSync(path.join(packageRoot, 'icon.svg')))
  }

  if (pathname === `/${name}`) {
    const document = packument()
    return document === undefined ? json(404, { error: 'no versions' }) : json(200, document)
  }

  if (pathname.startsWith(`/${name}/-/`)) {
    const file = path.basename(pathname.slice(`/${name}/-/`.length))
    const full = path.join(here, file)
    if (!file.endsWith('.tgz') || !fs.existsSync(full)) return json(404, { error: 'no such tarball' })
    return send(200, 'application/octet-stream', fs.readFileSync(full))
  }

  if (pathname.startsWith(`/${name}/`)) {
    const version = pathname.slice(name.length + 2)
    const document = packument()
    if (document === undefined || document.versions[version] === undefined) return json(404, { error: 'no such version' })
    return json(200, document.versions[version])
  }

  // 其余一律代理到上游 registry：pnpm 的 --registry 覆盖整次安装，profile 里其它依赖也走这里。
  try {
    const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: request.method,
      headers: {
        accept: request.headers.accept ?? 'application/json',
        'user-agent': 'council-market/1.0',
      },
      redirect: 'follow',
    })
    const body = Buffer.from(await upstream.arrayBuffer())
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    response.end(body)
  } catch (error) {
    json(502, { error: `upstream registry unreachable: ${error instanceof Error ? error.message : String(error)}` })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  const versions = tarballs().map(entry => entry.version).join(', ') || '(none)'
  console.log(`[council-market] ${ORIGIN}/index.json`)
  console.log(`[council-market] registry ${ORIGIN}  name=${name}  versions=${versions}`)
})
