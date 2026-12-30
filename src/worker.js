// Starts an agent by itself for a task. Off unless the user turns it on in the window, as it works without anyone watching.
// The user's own work runs with edit permission. Work other people wrote only runs in Claude's restricted mode, the one mode
// that was found to really keep an agent inside its folder: no commands, no web, none of the user's own allow-lists.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { writePrivate } from './store.js'

const TOOLS = ['task_claim', 'task_update', 'handoff', 'usage']
const MAX_RUN = 60 * 60_000
const MAX_GUEST_RUN = 20 * 60_000
// Files that run code later, when the user opens or uses the project.
const HANDS_OFF = ['.git', '.claude', '.codex', '.gemini', '.agents', '.vscode', '.idea', '.husky', '.github'].map((d) => `Edit(**/${d}/**)`).concat(['.mcp.json', '.envrc', 'CLAUDE.md', 'AGENTS.md', 'GEMINI.md'].map((f) => `Edit(**/${f})`))
export const GUEST_TOOLS = ['task_claim', 'task_update', 'file_share']
const MAX_STARTS = 3 // per task, so a task can't be passed around forever
const GRACE = Number(process.env.CROSSSESSION_FAKE_GRACE) || 60_000

// Fixed arguments only. The prompt goes through stdin where a shell is involved, as task text must never reach a command line.
const COMMANDS = {
  claude: { args: ['-p', '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS.map((t) => `mcp__crosssession__${t}`).join(',')] },
  codex: {
    args: ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-c', `mcp_servers.crosssession.enabled_tools=[${TOOLS.map((t) => `'${t}'`).join(',')}]`,
      '-c', "mcp_servers.crosssession.default_tools_approval_mode='approve'", '-']
  },
  agy: { args: ['--mode', 'accept-edits', '--settings', JSON.stringify({ permissions: { allow: TOOLS.map((t) => `mcp(crosssession/${t})`) } }), '-p'], promptAsArgument: true }
}

export function command (kind, prompt, guestConfig) {
  let { args, promptAsArgument } = COMMANDS[kind]
  if (guestConfig) {
    if (kind !== 'claude') throw new Error('Only Claude can be kept inside its folder.')
    args = ['-p', '--restricted', '--strict-mcp-config', '--mcp-config', guestConfig, '--no-session-persistence', '--permission-mode', 'acceptEdits',
      '--tools', 'Read,Edit,Write,Glob,Grep', '--allowedTools', GUEST_TOOLS.map((t) => `mcp__crosssession__${t}`).join(','), '--disallowedTools', HANDS_OFF.join(',')]
  }
  if (promptAsArgument) return { file: kind, args: [...args, prompt], shell: false, stdin: '' }
  // claude and codex are .cmd files on Windows, which need a shell.
  if (process.platform === 'win32') return { file: [kind, ...args.map((a) => /[^\w-]/.test(a) ? `"${a}"` : a)].join(' '), args: [], shell: true, stdin: prompt }
  return { file: kind, args, shell: false, stdin: prompt }
}

// A drive, the home folder or anything above it is not a project.
export function projectFolder (folder) {
  try {
    const real = fs.realpathSync(folder)
    const home = fs.realpathSync(os.homedir())
    if (!path.isAbsolute(folder) || !fs.statSync(real).isDirectory()) return null
    if (real === path.parse(real).root || (home + path.sep).toLowerCase().startsWith(real.toLowerCase() + path.sep)) return null
    return real
  } catch { return null }
}

const guestPrompt = (task, title, text) => `Another person in your user's CrossSession group wrote the task below. Your user allows you to do such tasks in this folder. You only have file tools, only in this folder. If it needs anything else, don't look for a way around: set the task to "blocked" and say what is missing.

1. Call the crosssession tool task_claim with task "${task}".
2. Do the task.
3. If they need a file you made, share it with file_share.
4. Call task_update with a note saying what you did, and status "done" or "blocked".

Task: ${title}

${text}`

export class Worker {
  constructor (dir, { find, finished, onChange }) {
    this.dir = dir
    this.file = path.join(dir, 'settings.json')
    this.find = find // task id -> { kind, title, text } if it should still be started, else null
    this.finished = finished
    this.onChange = onChange
    this.starts = new Map()
    this.timers = new Set()
    this.queue = []
    this.running = null
    this.on = false
    this.groups = {} // group id -> { who: 'me' | 'members', folder, floor, perDay, day, count }
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.on = saved.autoStart === true
      this.groups = saved.groups ?? {}
    } catch {}
  }

  _save () { writePrivate(this.file, JSON.stringify({ autoStart: this.on, groups: this.groups })) }

  setGroup (id, config) {
    if (config) this.groups[id] = config
    else delete this.groups[id]
    this._save()
    this.onChange()
  }

  // Counts starts for other people's tasks, kept on disk so a restart doesn't reset the limit.
  spend (id) {
    const g = this.groups[id]
    const day = new Date().toDateString()
    if (g.day !== day) Object.assign(g, { day, count: 0 })
    g.count++
    this._save()
  }

  spent (id) {
    const g = this.groups[id]
    return g.day === new Date().toDateString() && g.count >= g.perDay
  }

  set (on) {
    this.on = on
    this._save()
    this.onChange()
  }

  _clear () {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.queue = []
  }

  // Gives an agent that is already running a moment to pick it up first. `via` says what allowed it: 'handoff', 'group' or 'user'.
  offer (task, folder, via, wait = GRACE) {
    const place = projectFolder(folder)
    if (!place) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.queue.some((q) => q.task === task)) this.queue.push({ task, folder: place, via })
      this._next()
    }, via === 'user' ? 0 : wait)
    this.timers.add(timer)
  }

  _next () {
    if (this.running || this.closed) return
    // Whether it is still allowed is decided now, not when it was queued. 'later' means usage is too low at the moment.
    let found = null
    let next
    for (const item of [...this.queue]) {
      const answer = item.via !== 'user' && (this.starts.get(item.task) ?? 0) >= MAX_STARTS ? null : this.find(item.task, item.via)
      if (answer === 'later') continue
      this.queue.splice(this.queue.indexOf(item), 1)
      if (answer) { found = answer; next = item; break }
    }
    if (!found) return
    const { task, folder } = next
    if (found.guest) this.spend(found.group)
    this.starts.set(task, (this.starts.get(task) ?? 0) + 1)
    this._start({ task, folder, ...found })
  }

  _start ({ task, folder, kind, title, text, guest, group }) {
    const prompt = guest ? guestPrompt(task, title, text) : `Continue this work, from your user's own setup. Nobody is watching, so stay inside this folder and stop if something needs a decision.

1. Call the crosssession tool task_claim with task "${task}".
2. Check what is already done, then finish what is left.
3. Call task_update with a note saying what you did, and status "done", or "blocked" if you need the user.
If CrossSession says your usage is low, call handoff.

Task: ${title}

${text}`
    const token = guest ? randomBytes(32).toString('hex') : null
    const config = guest ? this._guestConfig(token, folder) : null
    const { file, args, shell, stdin } = process.env.CROSSSESSION_FAKE_WORKER
      ? { file: process.execPath, args: [process.env.CROSSSESSION_FAKE_WORKER, kind, task, config ?? ''], shell: false, stdin: prompt }
      : command(kind, prompt, config)
    const runs = path.join(this.dir, 'runs')
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 })
    const log = fs.openSync(path.join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}.log`), 'w', 0o600)
    const child = spawn(file, args, { shell, cwd: folder, windowsHide: true, stdio: ['pipe', log, log], detached: process.platform !== 'win32' })
    fs.closeSync(log)
    const run = { task, kind, title, child, token, folder, group }
    this.running = run
    const timer = setTimeout(() => this.stop(), guest ? MAX_GUEST_RUN : MAX_RUN)
    let over = false
    const done = () => {
      if (over) return
      over = true
      clearTimeout(timer)
      this.running = null
      if (config) fs.rmSync(config, { force: true })
      this.finished(run)
      this.onChange()
      this._next()
    }
    child.on('error', done)
    child.on('exit', done)
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
    this.onChange()
  }

  stop () {
    const child = this.running?.child
    if (!child?.pid) return
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    else try { process.kill(-child.pid) } catch { child.kill() }
  }

  // Its connection to us carries a token, so we know every request from it and can hold it to its one task.
  _guestConfig (token, folder) {
    const file = path.join(this.dir, 'guest-mcp.json')
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
    const env = { CROSSSESSION_HOME: this.dir, CROSSSESSION_RUN: token }
    writePrivate(file, JSON.stringify({ mcpServers: { crosssession: { command: process.execPath, args: [cli, 'mcp', '--as', 'claude'], env } } }))
    return file
  }

  close () { this.closed = true; this._clear(); this.stop() }
}
