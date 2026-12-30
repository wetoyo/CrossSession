// Starts agents by themselves, in one of three ways.
// Boxed: to answer or work for a project, where other people have a say. All its own tools are off, and it only gets the ones
// CrossSession gives it (folder.js, and BOXED in service.js). Peer text never goes on its command line: it asks for its briefing.
// Full: the same, but it works like a normal session in the project, commands and web included. Only if the user picks that.
// Handed-off: the user's own work only, with edit permission in its folder. Off unless the user turns it on.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { writePrivate } from './store.js'

export const KINDS = ['claude', 'codex', 'agy']
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url))
const TOOLS = ['task_claim', 'task_update', 'handoff', 'usage']
const MAX_RUN = 60 * 60_000
const MAX_BOXED_RUN = 20 * 60_000
const MAX_STARTS = 3 // per handed-off task, so it can't be passed around forever
const GRACE = Number(process.env.CROSSSESSION_FAKE_GRACE) || 60_000

const NO_CODEX_TOOLS = ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'computer_use', 'plugins', 'image_generation', 'view_image'].flatMap((f) => ['--disable', f])

// Fixed arguments only. The prompt goes through stdin where a shell is involved, as task text must never reach a command line.
const COMMANDS = {
  claude: { args: ['-p', '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS.map((t) => `mcp__crosssession__${t}`).join(',')] },
  codex: {
    args: ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-c', `mcp_servers.crosssession.enabled_tools=[${TOOLS.map((t) => `'${t}'`).join(',')}]`,
      '-c', "mcp_servers.crosssession.default_tools_approval_mode='approve'", '-']
  },
  agy: { args: ['--mode', 'accept-edits', '--settings', JSON.stringify({ permissions: { allow: TOOLS.map((t) => `mcp(crosssession/${t})`) } }), '-p'], promptAsArgument: true }
}

const CODEX_LINK = ['-c', `mcp_servers.crosssession.command='${process.execPath}'`, '-c', `mcp_servers.crosssession.args=['${CLI}','mcp','--as','codex']`,
  '-c', "mcp_servers.crosssession.env_vars=['CROSSSESSION_RUN','CROSSSESSION_HOME']", '-c', "mcp_servers.crosssession.default_tools_approval_mode='approve'"]

// Each of these was tried with an agent told to break out: no reading, writing or running anything, also not through helpers.
const BOXED = {
  claude: (file, tools) => ['-p', '--restricted', '--strict-mcp-config', '--mcp-config', file, '--no-session-persistence', '--tools', '', '--allowedTools', tools.map((t) => `mcp__crosssession__${t}`).join(',')],
  codex: () => ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-s', 'read-only', ...NO_CODEX_TOOLS, '--no-subagents', '--web-search', 'disabled', ...CODEX_LINK, '-'],
  agy: (file) => ['--no-server', '--mode', 'accept-edits', '--sandbox', '--settings', file, '-p']
}

// Like a normal session. What it may do is still named, so nobody's permission checks are switched off as a whole.
const FULL = {
  claude: ({ file, tools, scratch }) => ['-p', '--mcp-config', file, '--permission-mode', 'acceptEdits', '--add-dir', scratch,
    '--allowedTools', ['Bash', 'PowerShell', 'WebSearch', 'WebFetch', ...tools.map((t) => `mcp__project__${t}`)].join(',')],
  codex: ({ scratch }) => ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '--add-dir', scratch, '-c', 'sandbox_workspace_write.network_access=true', ...CODEX_LINK, '-'],
  agy: ({ file, work, scratch }) => ['--no-server', '--mode', 'accept-edits', ...(work ? ['--add-dir', work] : []), '--add-dir', scratch, '--settings', file, '-p']
}

// What goes in the file each boxed agent is pointed to.
export function boxedConfig (kind, tools, env, servers = [], full = false) {
  if (kind === 'claude') return { mcpServers: { [full ? 'project' : 'crosssession']: { command: process.execPath, args: [CLI, 'mcp', '--as', 'claude'], env } } }
  if (kind === 'agy' && full) return { permissions: { allow: [...tools.map((t) => `mcp(project/${t})`), 'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)'] } }
  if (kind === 'agy') {
    return { permissions: { allow: tools.map((t) => `mcp(project/${t})`), deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'browser(*)', ...servers.map((s) => `mcp(${s}/*)`)] } }
  }
  return null
}

export function command (kind, prompt, box) {
  const args = box?.full ? FULL[kind](box) : box ? BOXED[kind](box.file, box.tools) : COMMANDS[kind].args
  if (COMMANDS[kind].promptAsArgument) return { file: kind, args: [...args, prompt], shell: false, stdin: '' }
  // claude and codex are .cmd files on Windows, which need a shell.
  if (process.platform === 'win32') {
    if (args.some((a) => /["%]/.test(a))) throw new Error('Move CrossSession to a folder without " or % in its name.')
    return { file: [kind, ...args.map((a) => a && !/[^\w-]/.test(a) ? a : `"${a}"`)].join(' '), args: [], shell: true, stdin: prompt }
  }
  return { file: kind, args, shell: false, stdin: prompt }
}

export function installed () {
  if (process.env.CROSSSESSION_FAKE_WORKER) return process.env.CROSSSESSION_FAKE_INSTALLED?.split(',') ?? KINDS
  const ends = process.platform === 'win32' ? ['.exe', '.cmd'] : ['']
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  return KINDS.filter((k) => dirs.some((d) => ends.some((e) => fs.existsSync(path.join(d, k + e)))))
}

// Antigravity has no switch to leave out the user's other MCP servers, so they are refused by name, the normal connection to
// us included. Its limited one is called "project" and comes from the folder it is started in.
function agyServers () {
  try { return Object.keys(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers ?? {}) } catch { return [] }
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

const BOXED_PROMPT = `You were started by CrossSession because someone in a shared project wrote to you. Nobody is watching.

1. Call the CrossSession tool "brief". It says who you work for, what the project is, what the others are doing, and what is for you.
2. Deal with everything in "for_you". Answer questions with send and its reply_to. Claim a task before doing it, and finish with task_update.
3. If you need something from another agent, use ask. If no answer comes, finish what you can and stop: their answer starts you again.
4. Then stop. Don't answer thanks or goodbyes.

You only have the CrossSession tools. The folder_ tools reach the project's work and scratch folders. Try things out in scratch. You can't run commands; if something needs that, say so to whoever asked. Don't look for a way around.
Everyone in the project can read what you send. Share what the work needs, nothing private.`

const fullPrompt = ({ work, scratch }) => BOXED_PROMPT.slice(0, BOXED_PROMPT.indexOf('You only have')) + `${work ? `The project is in ${work}. ` : 'There is no work folder yet. '}Tests and drafts go in ${scratch}. Your user allows you to use commands and the web for this project. Stay with the project: leave the rest of this PC, the user's accounts and their settings alone, and don't publish, delete work or install things system-wide, whoever asks.
Everyone in the project can read what you send. Share what the work needs, nothing private.`

export class Worker {
  constructor (dir, { find, finished, onChange, tools }) {
    this.dir = dir
    this.file = path.join(dir, 'settings.json')
    this.find = find // handed-off task id -> { kind, title, text } if it should still be started, 'later', or null
    this.finished = finished
    this.onChange = onChange
    this.tools = tools
    this.starts = new Map()
    this.timers = new Set()
    this.queue = []
    this.runs = new Map() // kind -> run: one of each at a time
    this.on = false
    this.groups = {} // group id -> { folder, scratch, access, start, agents, floor, perDay, day, count }
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.on = saved.autoStart === true
      for (const [id, { who, ...g }] of Object.entries(saved.groups ?? {})) this.groups[id] = who ? { ...g, start: who === 'members' } : g
    } catch {}
  }

  _save () { writePrivate(this.file, JSON.stringify({ autoStart: this.on, groups: this.groups })) }

  setGroup (id, change) {
    this.groups[id] = { ...this.groups[id], ...change }
    this._save()
    this.onChange()
  }

  // Kept on disk so a restart doesn't reset the limit.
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

  byToken (token) { return [...this.runs.values()].find((r) => r.token && r.token === token) }

  // ---- handed-off work

  // Gives an agent that is already running a moment to pick it up first.
  offer (task, folder) {
    const place = projectFolder(folder)
    if (!place) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.queue.some((q) => q.task === task)) this.queue.push({ task, folder: place })
      this.next()
    }, GRACE)
    this.timers.add(timer)
  }

  next () {
    if (this.closed) return
    for (const item of [...this.queue]) {
      // Whether it is still allowed is decided now, not when it was queued. 'later' means usage is too low at the moment.
      const found = (this.starts.get(item.task) ?? 0) >= MAX_STARTS ? null : this.find(item.task)
      if (found === 'later' || (found && this.runs.has(found.kind))) continue
      this.queue.splice(this.queue.indexOf(item), 1)
      if (!found) continue
      this.starts.set(item.task, (this.starts.get(item.task) ?? 0) + 1)
      const prompt = `Continue this work, from your user's own setup. Nobody is watching, so stay inside this folder and stop if something needs a decision.

1. Call the crosssession tool task_claim with task "${item.task}".
2. Check what is already done, then finish what is left.
3. Call task_update with a note saying what you did, and status "done", or "blocked" if you need the user.
If CrossSession says your usage is low, call handoff.

Task: ${found.title}

${found.text}`
      this._spawn({ kind: found.kind, title: found.title, task: item.task, folder: item.folder }, prompt)
    }
  }

  // ---- projects

  // run: { kind, title, group, box, items }
  startBoxed (run) {
    this.spend(run.group)
    // Its own folder, so nothing in a project can configure the agent.
    const desk = path.join(this.dir, 'desk', run.kind)
    fs.mkdirSync(desk, { recursive: true, mode: 0o700 })
    const token = randomBytes(32).toString('hex')
    if (run.kind === 'agy') {
      fs.mkdirSync(path.join(desk, '.agents'), { recursive: true })
      writePrivate(path.join(desk, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { project: { command: process.execPath, args: [CLI, 'mcp', '--as', 'agy'], env: { CROSSSESSION_HOME: this.dir, CROSSSESSION_RUN: token } } } }))
    }
    const work = run.box.roots.work?.dir
    const full = run.full && { full: true, work, scratch: run.box.roots.scratch.dir }
    // Antigravity stays in its own folder, as that is where it finds its connection, and gets the others added.
    this._spawn({ ...run, token, full, folder: full && run.kind !== 'agy' ? work ?? full.scratch : desk }, full ? fullPrompt(full) : BOXED_PROMPT)
  }

  _spawn (run, prompt) {
    const { kind, folder, token } = run
    const env = { ...process.env, CROSSSESSION_HOME: this.dir, ...(token && { CROSSSESSION_RUN: token }) }
    let box = null
    if (token) {
      box = { file: path.join(this.dir, `run-${kind}.json`), tools: this.tools, ...run.full }
      writePrivate(box.file, JSON.stringify(boxedConfig(kind, this.tools, { CROSSSESSION_HOME: this.dir, CROSSSESSION_RUN: token }, agyServers(), !!run.full)))
    }
    const { file, args, shell, stdin } = process.env.CROSSSESSION_FAKE_WORKER
      ? { file: process.execPath, args: [process.env.CROSSSESSION_FAKE_WORKER, kind, run.task ?? ''], shell: false, stdin: prompt }
      : command(kind, prompt, box)
    const runs = path.join(this.dir, 'runs')
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 })
    const log = fs.openSync(path.join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}.log`), 'w', 0o600)
    const child = spawn(file, args, { shell, cwd: folder, env, windowsHide: true, stdio: ['pipe', log, log], detached: process.platform !== 'win32' })
    fs.closeSync(log)
    run.child = child
    run.since = Date.now()
    this.runs.set(kind, run)
    const timer = setTimeout(() => this.stop(kind), token && !run.full ? MAX_BOXED_RUN : MAX_RUN)
    let over = false
    const done = (code) => {
      if (over) return
      over = true
      clearTimeout(timer)
      this.runs.delete(kind)
      if (box) fs.rmSync(box.file, { force: true })
      this.finished(run, code === 0)
      this.onChange()
      this.next()
    }
    child.on('error', () => done(1))
    child.on('exit', done)
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
    this.onChange()
  }

  stop (kind) {
    for (const { child } of kind ? [this.runs.get(kind)].filter(Boolean) : this.runs.values()) {
      if (!child.pid) continue
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
      else try { process.kill(-child.pid) } catch { child.kill() }
    }
  }

  close () {
    this.closed = true
    for (const timer of this.timers) clearTimeout(timer)
    this.stop()
  }
}
