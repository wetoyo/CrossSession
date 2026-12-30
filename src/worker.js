// Starts an agent by itself to continue handed-off work. Off unless the user turns it on in the window: it works without
// anyone watching, so it gets one task, one folder, edit permission only, and none of the tools that reach other people.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { writePrivate } from './store.js'

const TOOLS = ['task_claim', 'task_update', 'handoff', 'usage']
const MAX_RUN = 60 * 60_000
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

export function command (kind, prompt) {
  const { args, promptAsArgument } = COMMANDS[kind]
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
    try { this.on = JSON.parse(fs.readFileSync(this.file, 'utf8')).autoStart === true } catch {}
  }

  set (on) {
    this.on = on
    writePrivate(this.file, JSON.stringify({ autoStart: on }))
    if (!on) this._clear()
    this.onChange()
  }

  _clear () {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.queue = []
  }

  // Gives an agent that is already running a moment to pick it up first.
  offer (task, folder) {
    const place = projectFolder(folder)
    if (!this.on || !place) return
    const timer = setTimeout(() => { this.timers.delete(timer); this.queue.push({ task, folder: place }); this._next() }, GRACE)
    this.timers.add(timer)
  }

  _next () {
    if (!this.on || this.running || !this.queue.length) return
    const { task, folder } = this.queue.shift()
    const found = this.find(task)
    if (!found || (this.starts.get(task) ?? 0) >= MAX_STARTS) return this._next()
    this.starts.set(task, (this.starts.get(task) ?? 0) + 1)
    this._start({ task, folder, ...found })
  }

  _start ({ task, folder, kind, title, text }) {
    const prompt = `Continue this work, handed over by another of your user's agents. Nobody is watching, so stay inside this folder and stop if something needs a decision.

1. Call the crosssession tool task_claim with task "${task}".
2. Check what is already done, then finish what is left.
3. Call task_update with a note saying what you did, and status "done", or "blocked" if you need the user.
If CrossSession says your usage is low, call handoff.

Task: ${title}

${text}`
    const { file, args, shell, stdin } = process.env.CROSSSESSION_FAKE_WORKER
      ? { file: process.execPath, args: [process.env.CROSSSESSION_FAKE_WORKER, kind, task], shell: false, stdin: prompt }
      : command(kind, prompt)
    const runs = path.join(this.dir, 'runs')
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 })
    const log = fs.openSync(path.join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}.log`), 'w', 0o600)
    const child = spawn(file, args, { shell, cwd: folder, windowsHide: true, stdio: ['pipe', log, log], detached: process.platform !== 'win32' })
    fs.closeSync(log)
    const run = { task, kind, title, child }
    this.running = run
    const timer = setTimeout(() => this.stop(), MAX_RUN)
    let over = false
    const done = () => {
      if (over) return
      over = true
      clearTimeout(timer)
      this.running = null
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

  close () { this.on = false; this._clear(); this.stop() }
}
