// How much each agent on this PC has left, asked through its own official command. No login data is read, and it costs nothing.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const LOW = 10 // percent left
const EMPTY = 1
const EVERY = 120_000
const TICK = 10_000
const RETRY = 30 * 60_000 // for a tool that isn't installed or doesn't answer

const span = (minutes) => minutes === 10080 ? 'week' : minutes % 60 ? `${minutes} min` : `${minutes / 60} hours`
const windowOf = (name, left, resets) => ({ name, left: Math.max(0, Math.min(100, Math.floor(left))), resets })
const usable = (w) => Number.isFinite(w.left) && Number.isFinite(w.resets)

export function fromClaude (status) {
  return [['5 hours', status.rate_limits?.five_hour], ['week', status.rate_limits?.seven_day]]
    .filter(([, w]) => w).map(([name, w]) => windowOf(name, 100 - w.used_percentage, w.resets_at * 1000)).filter(usable)
}

export function fromCodex (result) {
  return [result.rateLimits?.primary, result.rateLimits?.secondary]
    .filter(Boolean).map((w) => windowOf(span(w.windowDurationMins), 100 - w.usedPercent, w.resetsAt * 1000)).filter(usable)
}

export function fromAgy (output) {
  const groups = output.command?.data?.groups ?? []
  const group = groups.find((g) => /gemini/i.test(g.name)) ?? groups[0]
  return (group?.buckets ?? []).map((b) => windowOf(b.window === 'weekly' ? 'week' : b.window === '5h' ? '5 hours' : b.window, b.remaining_fraction * 100, Date.parse(b.reset_time)))
    .filter(usable).sort((a, b) => a.resets - b.resets)
}

export const summary = (windows) => windows.map((w) => `${w.left}% of ${w.name} left`).join(', ')

// The commands are fixed text; on Windows codex is a .cmd file, which needs a shell.
function run (command, args, onStart, onLine) {
  return new Promise((resolve, reject) => {
    const shell = process.platform === 'win32' && command === 'codex'
    const child = spawn(shell ? [command, ...args].join(' ') : command, shell ? [] : args, { shell, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let text = ''
    const stop = () => {
      child.stdin.end()
      if (child.exitCode === null && process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
      else child.kill()
    }
    const timer = setTimeout(() => { stop(); reject(new Error('no answer')) }, 30_000)
    const finish = (value) => { clearTimeout(timer); resolve(value) }
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => {
      text += chunk
      if (text.length > 1e6) { stop(); return reject(new Error('too much output')) }
      if (!onLine) return
      let end
      while ((end = text.indexOf('\n')) !== -1) {
        const line = text.slice(0, end)
        text = text.slice(end + 1)
        let value
        try { value = onLine(JSON.parse(line), child) } catch { continue }
        if (value) { finish(value); stop(); return }
      }
    })
    child.on('close', () => { clearTimeout(timer); onLine ? reject(new Error('stopped')) : resolve(text) })
    onStart ? onStart(child) : child.stdin.end()
  })
}

async function askCodex () {
  const send = (child, message) => child.stdin.write(JSON.stringify(message) + '\n')
  return fromCodex(await run('codex', ['app-server'],
    (child) => send(child, { id: 1, method: 'initialize', params: { clientInfo: { name: 'crosssession', version: '1' } } }),
    (message, child) => {
      if (message.id === 1) { send(child, { method: 'initialized' }); send(child, { id: 2, method: 'account/rateLimits/read' }) }
      return message.id === 2 ? message.result ?? {} : null
    }))
}

const askAgy = async () => fromAgy(JSON.parse(await run('agy', ['usage', '--json'])))

export class Usage {
  constructor (dir, { wanted, onChange }) {
    this.dir = dir
    this.wanted = wanted // which agents someone wants to know about right now
    this.onChange = onChange
    this.data = new Map()
    this.next = new Map()
    this.fake = process.env.CROSSSESSION_FAKE_USAGE // for tests
    this.timer = setInterval(() => this.check(), this.fake ? 200 : TICK)
    this.timer.unref()
  }

  check () {
    if (this.fake) {
      try { for (const [kind, windows] of Object.entries(JSON.parse(fs.readFileSync(this.fake, 'utf8')))) this._set(kind, windows) } catch {}
      return
    }
    const wanted = this.wanted()
    if (wanted.includes('claude')) {
      try { this._set('claude', JSON.parse(fs.readFileSync(path.join(this.dir, 'claude-usage.json'), 'utf8'))) } catch {}
    }
    for (const [kind, ask] of [['codex', askCodex], ['agy', askAgy]]) {
      if (!wanted.includes(kind) || (this.next.get(kind) ?? 0) > Date.now()) continue
      this.next.set(kind, Date.now() + EVERY)
      ask().then((windows) => this._set(kind, windows), () => this.next.set(kind, Date.now() + RETRY))
    }
  }

  _set (kind, windows) {
    if (JSON.stringify(windows) === JSON.stringify(this.data.get(kind))) return
    this.data.set(kind, windows)
    this.onChange()
  }

  // Leaves out limits that have started over since we last heard.
  of (kind) { return (this.data.get(kind) ?? []).filter((w) => w.resets > Date.now()) }

  left (kind) {
    const windows = this.of(kind)
    return windows.length ? Math.min(...windows.map((w) => w.left)) : null
  }

  low (kind) { const left = this.left(kind); return left !== null && left <= LOW }
  empty (kind) { const left = this.left(kind); return left !== null && left <= EMPTY }

  all () {
    return [...this.data.keys()].filter((k) => this.of(k).length).sort()
      .map((agent) => ({ agent, low: this.low(agent), limits: this.of(agent).map((w) => ({ limit: w.name, percent_left: w.left, resets: new Date(w.resets).toISOString() })) }))
  }

  close () { clearInterval(this.timer) }
}
