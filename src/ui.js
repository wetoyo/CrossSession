// The window: a web page served only to this PC. Other websites, other programs and group members must not be able to
// use it, so it needs a one-time link, then a token on every request, and it refuses any other site's requests.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { z } from 'zod'
import { MAX_FILE } from './log.js'

const WEB = fileURLToPath(new URL('./web/', import.meta.url))
// Loaded once at the start, so the page always matches the service that answers it.
const PAGES = { '/': page('index.html', 'text/html'), '/app.js': page('app.js', 'text/javascript'), '/style.css': page('style.css', 'text/css') }
function page (file, type) { return { type, body: fs.readFileSync(path.join(WEB, file)) } }
const LINK_LIFE = 60_000
const MAX_BODY = 256 * 1024
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store'
}

const AUTO = z.strictObject({
  group: z.string().max(120), who: z.enum(['nobody', 'me', 'members']), folder: z.string().max(1000),
  floor: z.number().int().min(10).max(90), per_day: z.number().int().min(1).max(200)
})
const START = z.strictObject({ group: z.string().max(120), task: z.string().max(64), folder: z.string().max(1000) })

class HttpError extends Error { constructor (status, message) { super(message); this.status = status } }

export class Ui {
  constructor (service) {
    this.service = service
    this.codes = new Map()
    this.sessions = new Map()
    this.version = 1
    this.waiting = new Set()
    this.changed = () => { this.version++; for (const wake of [...this.waiting]) wake() }
    service.node.on('ops', this.changed)
    service.node.on('change', this.changed)
    this.server = http.createServer((req, res) => this._handle(req, res))
    this.server.requestTimeout = 0 // a 4 GB upload can take a while
  }

  async link () {
    this.listening ??= new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    await this.listening
    const code = randomBytes(32).toString('base64url')
    for (const [old, until] of this.codes) if (until < Date.now()) this.codes.delete(old)
    this.codes.set(code, Date.now() + LINK_LIFE)
    // After the # so it is never sent in a request line or a referrer.
    return { url: `${this.origin}/#${code}` }
  }

  get origin () { return `http://127.0.0.1:${this.server.address().port}` }

  async _handle (req, res) {
    const reply = (status, type, body) => { res.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` }); res.end(body) }
    try {
      // A page on another domain can be pointed at 127.0.0.1, but its Host header gives it away.
      if (`http://${req.headers.host}` !== this.origin) throw new HttpError(403, 'Wrong address.')
      const url = new URL(req.url, this.origin)
      if (req.method === 'GET') {
        const page = Object.hasOwn(PAGES, url.pathname) && PAGES[url.pathname]
        if (!page) throw new HttpError(404, 'Not found.')
        return reply(200, page.type, page.body)
      }
      if (req.method !== 'POST' || req.headers.origin !== this.origin) throw new HttpError(403, 'Not allowed.')
      reply(200, 'application/json', JSON.stringify(await this._post(req, res, url)))
    } catch (e) {
      if (res.headersSent) return res.destroy()
      res.setHeader('Connection', 'close')
      const message = e.name === 'ZodError' ? e.issues.map((i) => i.message).join(' ') : e.message
      reply(e.status ?? 400, 'application/json', JSON.stringify({ error: message }))
    }
  }

  async _post (req, res, url) {
    if (url.pathname === '/login') {
      const { code } = await body(req)
      const until = this.codes.get(code)
      this.codes.delete(code)
      if (!until || until < Date.now()) throw new HttpError(401, 'This link was already used or is too old.')
      const token = randomBytes(32).toString('base64url')
      this.sessions.set(token, this.service.session('person', { person: true }))
      return { token }
    }
    const session = this.sessions.get(req.headers.authorization?.replace(/^Bearer /, ''))
    if (!session) throw new HttpError(401, 'Signed out.')

    if (url.pathname.startsWith('/api/')) return this.service.call(session, url.pathname.slice(5), await body(req))
    if (url.pathname === '/wait') {
      const { version } = await body(req)
      if (Date.now() - this.service.watched > 60_000) { this.service.watched = Date.now(); this.service.usageData.check() }
      this.service.watched = Date.now()
      if (version === this.version) await this._change(res)
      return { version: this.version }
    }
    if (url.pathname === '/upload') return this._upload(req, url, session)
    // Only here, not among the agents' tools: an agent must not be able to turn this on.
    if (url.pathname === '/auto-start') {
      const { on } = await body(req)
      if (typeof on !== 'boolean') throw new HttpError(400, 'Expected on or off.')
      this.service.worker.set(on)
      return {}
    }
    if (url.pathname === '/auto-start-group') {
      const { group, ...config } = AUTO.parse(await body(req))
      this.service.autoStartIn(group, config)
      return {}
    }
    if (url.pathname === '/auto-start-config') {
      const { group } = await body(req)
      return this.service.worker.groups[this.service.group(group).id] ?? {}
    }
    if (url.pathname === '/start-task') {
      const { group, task, folder } = START.parse(await body(req))
      this.service.startNow(group, task, folder)
      return {}
    }
    if (url.pathname === '/stop-agent') {
      await body(req)
      this.service.worker.stop()
      return {}
    }
    if (url.pathname === '/show-downloads') {
      const { group } = await body(req)
      const dir = this.service.downloads(this.service.group(group))
      await fs.promises.mkdir(dir, { recursive: true })
      // Opens the folder only. Nothing a group member chose is ever passed along.
      const command = { win32: 'explorer.exe', darwin: 'open' }[process.platform] ?? 'xdg-open'
      spawn(command, [dir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
      return {}
    }
    throw new HttpError(404, 'Not found.')
  }

  _change (res) {
    return new Promise((resolve) => {
      const wake = () => { clearTimeout(timer); this.waiting.delete(wake); resolve() }
      const timer = setTimeout(wake, 25_000)
      this.waiting.add(wake)
      res.on('close', wake)
    })
  }

  async _upload (req, url, session) {
    const group = this.service.group(url.searchParams.get('group') ?? undefined)
    this.service.need(group, 'member')
    const name = path.basename(url.searchParams.get('name') ?? '') || 'file' // cleaned when it is shared
    const dir = path.join(this.service.node.store.dir, 'uploads')
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = path.join(await fs.promises.realpath(dir), randomBytes(12).toString('hex'))
    let size = 0
    const limit = new Transform({
      transform (chunk, _, next) {
        size += chunk.length
        next(size > MAX_FILE ? new HttpError(413, 'Files can be at most 4 GB.') : null, chunk)
      }
    })
    try {
      await pipeline(req, limit, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }))
      return await this.service.share(group, tmp, name, '', session)
    } finally { await fs.promises.rm(tmp, { force: true }) }
  }

  async close () {
    this.service.node.off('ops', this.changed)
    this.service.node.off('change', this.changed)
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }
}

async function body (req) {
  if (!/^application\/json\b/.test(req.headers['content-type'])) throw new HttpError(415, 'Expected JSON.')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new HttpError(413, 'Too large.')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString())
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected an object.')
  return value
}
