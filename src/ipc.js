// Link between the background service and the local tools: a named pipe (Windows) or a socket in the private data folder.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dataDir, writePrivate } from './store.js'

// Read once, so a service that keeps running through an update still reports the version it really is.
const VERSION = process.env.CROSSSESSION_FAKE_VERSION || JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const older = (a, b) => (a ?? '0').localeCompare(b, 'en', { numeric: true }) < 0

const MAX_LINE = 4 * 1024 * 1024

export function endpoint (dir) {
  if (process.platform !== 'win32') return path.join(dir, 'service.sock')
  return `\\\\.\\pipe\\crosssession-${createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0, 24)}`
}

function token (dir, create) {
  const file = path.join(dir, 'local-token')
  if (create && !fs.existsSync(file)) writePrivate(file, randomBytes(32).toString('hex'))
  return fs.readFileSync(file, 'utf8')
}

const mac = (key, side, a, b) => createHmac('sha256', key).update(`${side}|${a}|${b}`).digest('hex')
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

function lines (socket, onLine) {
  let chunks = []
  let size = 0
  socket.on('data', (buf) => {
    let at
    while ((at = buf.indexOf(10)) !== -1) {
      const text = Buffer.concat([...chunks, buf.subarray(0, at)]).toString()
      chunks = []; size = 0
      buf = buf.subarray(at + 1)
      try { onLine(JSON.parse(text)) } catch { socket.destroy() }
    }
    chunks.push(buf); size += buf.length
    if (size > MAX_LINE) socket.destroy()
  })
  socket.on('error', () => {})
  return (msg) => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + '\n') }
}

// Both sides prove they can read the token file, so neither another user's program nor a fake service gets in.
export async function serve (dir, service) {
  const key = token(dir, true)
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    const nonce = randomBytes(16).toString('hex')
    let session = null
    const timer = setTimeout(() => session || socket.destroy(), 5000)
    socket.on('close', () => { clearTimeout(timer); sockets.delete(socket); if (session) service.end(session) })
    const send = lines(socket, (msg) => {
      if (!session) {
        if (!same(msg.mac, mac(key, 'client', nonce, msg.nonce))) return socket.destroy()
        session = service.session(msg.client, { was: msg.was, folder: msg.folder, run: msg.run, pid: msg.pid })
        return send({ mac: mac(key, 'server', nonce, msg.nonce), name: session.agent, version: VERSION })
      }
      // Opening the window is for the person at this PC, so it isn't one of the operations agents get as tools.
      const result = msg.method === 'open_window' ? service.openWindow() : msg.method === 'listen' ? service.listen(session) : service.call(session, msg.method, msg.params)
      result.then(
        (result) => send({ id: msg.id, result, notice: service.notice(session) }),
        (e) => send({ id: msg.id, error: e.name === 'ZodError' ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : e.message })
      )
    })
    send({ nonce })
  })
  const address = endpoint(dir)
  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(address, () => { server.off('error', reject); resolve() })
  })
  try { await listen() } catch (e) {
    if (e.code !== 'EADDRINUSE' || process.platform === 'win32' || await alive(address)) throw e
    fs.unlinkSync(address) // left behind by a crash
    await listen()
  }
  return { close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve) }) }
}

const alive = (address) => new Promise((resolve) => {
  const s = net.connect(address, () => { s.destroy(); resolve(true) })
  s.on('error', () => resolve(false))
})

function connect (dir, client, was) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint(dir))
    const mine = randomBytes(16).toString('hex')
    const calls = new Map()
    let nonce = null
    let link = null
    let ready = false
    let nextId = 1
    const timer = setTimeout(() => socket.destroy(new Error('The local service did not answer.')), 5000)
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(timer)
      reject(new Error('The local service refused the connection.'))
      for (const { reject } of calls.values()) reject(new Error('The local service stopped.'))
      calls.clear()
    })
    const send = lines(socket, (msg) => {
      if (!nonce) {
        nonce = String(msg.nonce)
        return send({ client, was, folder: process.cwd(), run: process.env.CROSSSESSION_RUN, pid: Number(process.env.CLAUDE_PID) || process.ppid, nonce: mine, mac: mac(token(dir), 'client', nonce, mine) })
      }
      if (!ready) {
        if (!same(msg.mac, mac(token(dir), 'server', nonce, mine))) return socket.destroy()
        ready = true
        clearTimeout(timer)
        link = {
          name: msg.name,
          version: msg.version,
          get open () { return !socket.destroyed },
          close: () => socket.end(),
          call: (method, params) => new Promise((resolve, reject) => {
            if (socket.destroyed) return reject(new Error('The local service stopped.'))
            const id = nextId++
            calls.set(id, { resolve, reject })
            send({ id, method, params })
          }),
          notice: null
        }
        return resolve(link)
      }
      const call = calls.get(msg.id)
      calls.delete(msg.id)
      link.notice = msg.notice ?? null
      if (call) msg.error === undefined ? call.resolve(msg.result) : call.reject(new Error(msg.error))
    })
  })
}

function startService (dir) {
  const script = fileURLToPath(new URL('./daemon.js', import.meta.url))
  const env = { ...process.env, CROSSSESSION_HOME: dir }
  const options = { detached: true, windowsHide: true, stdio: 'ignore', cwd: dir, env }
  const direct = () => spawn(process.execPath, [script], options).unref()
  if (process.platform !== 'win32') return direct()
  // On Windows a child also inherits our caller's output pipe, and whoever reads it would wait until the service ends.
  // Start-Process doesn't pass it on. The paths go through the environment, so nothing in them is run as code.
  const command = 'Start-Process -WindowStyle Hidden -FilePath $env:XS_NODE -ArgumentList (\'"\' + $env:XS_SCRIPT + \'"\')'
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    ...options, detached: false, env: { ...env, XS_NODE: process.execPath, XS_SCRIPT: script }
  }).on('error', direct).unref()
}

export async function client (name, { start = true, dir = dataDir(), was } = {}) {
  try {
    const link = await connect(dir, name, was)
    if (!start || !older(link.version, VERSION)) return link
    // Left running from before an update: replace it, or old and new parts would be mixed.
    await link.call('service_stop').catch(() => {})
    link.close()
    for (let i = 0; i < 50 && await alive(endpoint(dir)); i++) await new Promise((resolve) => setTimeout(resolve, 200))
  } catch (e) {
    if (!start || !['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  startService(dir)
  let error
  for (let i = 0; i < 75; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    try { return await connect(dir, name, was) } catch (e) { error = e }
  }
  throw new Error(`The local service did not start (${error.message}). See ${path.join(dir, 'service.log')}`)
}
