'use strict'

/*
 * WireUp on Android: the loopback web server that the Android WebView loads.
 *
 * This is the Android counterpart of the packaged-mode server inside
 * electron/main.cjs. It runs inside the app's built-in Linux environment
 * (proot + Ubuntu) and does the same three jobs:
 *   - serve the built SPA (frontend/dist) with a history fallback,
 *   - proxy /api* (HTTP and WebSocket) to the local FastAPI backend,
 *   - host the ESP Wi-Fi / Android Snake bridges that Vite serves in dev,
 *     reusing electron/local-bridges.cjs unchanged.
 * It adds /__wireup_health, which the Android shell polls before it shows
 * the UI, and /__wireup_backend_down, the same error page the desktop shows.
 */

const fs = require('fs')
const http = require('http')
const path = require('path')
const { createLocalBridges } = require('./local-bridges.cjs')

const HOST = '127.0.0.1'
const PORT = Number(process.env.WIREUP_UI_PORT || 5280)
const BACKEND_PORT = Number(process.env.BACKEND_PORT || 8000)
const AGENT_PORT = Number(process.env.AGENT_PORT || 4097)
const APP_DIR = __dirname
const DIST_DIR = path.resolve(process.env.WIREUP_DIST_DIR || path.join(APP_DIR, 'dist'))
const LOG_DIR = process.env.WIREUP_LOG_DIR || '/root/wireup-data/logs'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.uf2': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch])
}

function backendPath(req) {
  try {
    const url = new URL(req.url, `http://${HOST}`)
    return `${url.pathname}${url.search}`
  } catch {
    return req.url
  }
}

function backendHeaders(headers, includeUpgrade) {
  const out = {}
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase()
    if (lower === 'host') continue
    if (!includeUpgrade && HOP_BY_HOP.has(lower)) continue
    out[key] = value
  }
  out.host = `${HOST}:${BACKEND_PORT}`
  return out
}

function probe(port, route, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = http.get({ host: HOST, port, path: route, timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { if (body.length < 2048) body += chunk.slice(0, 2048 - body.length) })
      res.on('end', () => {
        const status = res.statusCode || 0
        finish({ up: status >= 200 && status < 300, port, status, detail: body.trim().slice(0, 180) || `HTTP ${status}` })
      })
      res.on('error', () => finish({ up: false, port, status: res.statusCode || 0, detail: 'Response interrupted.' }))
    })
    req.on('timeout', () => { req.destroy(); finish({ up: false, port, status: null, detail: `Timed out after ${timeoutMs} ms.` }) })
    req.on('error', (error) => finish({ up: false, port, status: null, detail: error?.message || 'Connection failed.' }))
  })
}

function readText(file, max = 4096) {
  try { return fs.readFileSync(file, 'utf8').slice(-max).trim() } catch { return '' }
}

async function health() {
  const [backend, agent] = await Promise.all([probe(BACKEND_PORT, '/api/health'), probe(AGENT_PORT, '/health')])
  return {
    ui: { up: true, port: PORT },
    backend,
    agent,
    opencode: readText(path.join(LOG_DIR, 'opencode-version.txt'), 200) || null,
    arduino: readText(path.join(LOG_DIR, 'arduino-cli-version.txt'), 200) || null,
    arduinoSetup: readText(path.join(LOG_DIR, 'arduino-setup.status'), 400) || null,
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

function proxyHttpRequest(req, res) {
  const upstream = http.request({
    host: HOST,
    port: BACKEND_PORT,
    method: req.method,
    path: backendPath(req),
    headers: backendHeaders(req.headers, false),
  }, (upstreamRes) => {
    res.statusCode = upstreamRes.statusCode || 502
    res.statusMessage = upstreamRes.statusMessage || ''
    for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
      const key = upstreamRes.rawHeaders[i]
      const value = upstreamRes.rawHeaders[i + 1]
      if (HOP_BY_HOP.has(key.toLowerCase())) continue
      if (key.toLowerCase() === 'set-cookie') {
        const previous = res.getHeader(key)
        res.setHeader(key, previous ? [].concat(previous, value) : value)
      } else {
        res.setHeader(key, value)
      }
    }
    upstreamRes.pipe(res)
  })
  upstream.on('error', (error) => {
    if (res.headersSent || res.writableEnded) { res.destroy(); return }
    sendJson(res, 502, { error: 'wireup-mcp backend is unavailable', port: BACKEND_PORT, detail: error?.message || 'Connection failed.' })
  })
  req.on('aborted', () => upstream.destroy())
  res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
  req.pipe(upstream)
}

function writeUpstreamResponseToSocket(socket, upstreamRes) {
  if (socket.destroyed) return
  let head = `HTTP/1.1 ${upstreamRes.statusCode || 502} ${upstreamRes.statusMessage || ''}\r\n`
  for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
    const key = upstreamRes.rawHeaders[i]
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    if (key.toLowerCase() === 'content-length') continue
    head += `${key}: ${upstreamRes.rawHeaders[i + 1]}\r\n`
  }
  socket.write(`${head}\r\n`)
  upstreamRes.pipe(socket)
}

function proxyUpgrade(req, socket, head) {
  socket.pause()
  const upstream = http.request({
    host: HOST,
    port: BACKEND_PORT,
    method: req.method,
    path: backendPath(req),
    headers: backendHeaders(req.headers, true),
  })
  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    if (socket.destroyed) { upstreamSocket.destroy(); return }
    let response = `HTTP/1.1 ${upstreamRes.statusCode || 101} ${upstreamRes.statusMessage || 'Switching Protocols'}\r\n`
    for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
      const key = upstreamRes.rawHeaders[i]
      const lower = key.toLowerCase()
      if (lower === 'content-length' || lower === 'transfer-encoding') continue
      response += `${key}: ${upstreamRes.rawHeaders[i + 1]}\r\n`
    }
    socket.write(`${response}\r\n`)
    if (upstreamHead?.length) socket.write(upstreamHead)
    if (head?.length) upstreamSocket.write(head)
    socket.resume()
    upstreamSocket.pipe(socket)
    socket.pipe(upstreamSocket)
    socket.on('error', () => upstreamSocket.destroy())
    upstreamSocket.on('error', () => socket.destroy())
    socket.on('close', () => upstreamSocket.destroy())
    upstreamSocket.on('close', () => socket.destroy())
  })
  upstream.on('response', (upstreamRes) => writeUpstreamResponseToSocket(socket, upstreamRes))
  upstream.on('error', () => {
    if (socket.destroyed) return
    const body = JSON.stringify({ error: 'wireup-mcp backend is unavailable', port: BACKEND_PORT })
    socket.end([
      'HTTP/1.1 502 Bad Gateway',
      'Content-Type: application/json; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      'Connection: close',
      '',
      body,
    ].join('\r\n'))
  })
  socket.once('error', () => upstream.destroy())
  if (head?.length) upstream.write(head)
  upstream.end()
}

function serveFile(filePath, res) {
  let stat
  try { stat = fs.statSync(filePath) } catch { return false }
  if (!stat.isFile()) return false
  res.statusCode = 200
  res.setHeader('Content-Type', MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream')
  res.setHeader('Content-Length', stat.size)
  res.setHeader('Cache-Control', path.basename(filePath) === 'index.html' ? 'no-store' : 'public, max-age=3600')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  fs.createReadStream(filePath).pipe(res)
  return true
}

async function sendBackendDown(res) {
  const state = await health()
  const detail = [
    `backend :${BACKEND_PORT} — ${state.backend.up ? 'up' : state.backend.detail}`,
    `agent :${AGENT_PORT} — ${state.agent.up ? 'up' : state.agent.detail}`,
    '',
    readText(path.join(LOG_DIR, 'backend.log'), 3000),
  ].join('\n')
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Backend unavailable · WireUp</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0d12; color:#e6e8ee; font:15px/1.6 system-ui,sans-serif; }
  main { max-width:680px; padding:24px; }
  h1 { font-size:20px; margin:0 0 12px; }
  pre { white-space:pre-wrap; word-break:break-word; padding:12px; border-radius:8px; background:#151924; color:#b9c2d0; font-size:12px; }
  a { color:#8ab4ff; }
</style></head><body><main>
  <h1>Backend is unavailable</h1>
  <p>WireUp needs its local backend inside the app's Linux environment. It did not come up yet.</p>
  <pre>${escapeHtml(detail)}</pre>
  <p><a href="/">Try again</a></p>
</main></body></html>`
  res.statusCode = 503
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

const bridges = createLocalBridges({
  rootDir: APP_DIR,
  pythonPath: process.env.WIREUP_BRIDGE_PYTHON,
  log: (line) => console.log(`[wireup-ui] ${line}`),
})

async function handleRequest(req, res) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${HOST}`).pathname)
  } catch {
    res.statusCode = 400
    res.end('Bad request.')
    return
  }
  if (pathname === '/__wireup_health') {
    sendJson(res, 200, await health())
    return
  }
  if (pathname === '/__wireup_backend_down') {
    await sendBackendDown(res)
    return
  }
  if (await bridges.handleRequest(req, res, pathname)) return
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    proxyHttpRequest(req, res)
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405
    res.setHeader('Allow', 'GET, HEAD')
    res.end('Method not allowed.')
    return
  }
  const target = path.resolve(DIST_DIR, `.${pathname === '/' ? '/index.html' : pathname}`)
  if (target !== DIST_DIR && !target.startsWith(DIST_DIR + path.sep)) {
    res.statusCode = 403
    res.end('Forbidden.')
    return
  }
  if (serveFile(target, res)) return
  if (!path.extname(pathname) && serveFile(path.join(DIST_DIR, 'index.html'), res)) return
  res.statusCode = 404
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end('Not found.')
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    if (res.headersSent || res.writableEnded) return
    res.statusCode = 500
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end(`Local server error: ${error?.message || 'unknown error'}`)
  })
})

server.on('upgrade', (req, socket, head) => {
  let pathname
  try { pathname = new URL(req.url, `http://${HOST}`).pathname } catch { pathname = req.url || '/' }
  if (bridges.handleUpgrade(req, socket, head, pathname)) return
  proxyUpgrade(req, socket, head)
})

const shutdown = () => {
  try { bridges.close() } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

server.listen(PORT, HOST, () => {
  console.log(`[wireup-ui] serving ${DIST_DIR} on http://${HOST}:${PORT} (backend :${BACKEND_PORT}, agent :${AGENT_PORT})`)
})
