#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { METHODS } from './service.js'
import { client } from './ipc.js'

const LISTS = new Set(['to'])
const flag = (name) => '--' + name.replaceAll('_', '-')

function help () {
  console.log('crosssession COMMAND [--option value]\n')
  for (const [name, { about, input, boxed }] of Object.entries(METHODS)) {
    if (boxed) continue
    console.log(`  ${name.replaceAll('_', '-')} ${Object.entries(input).map(([k, s]) => s.safeParse(undefined).success ? `[${flag(k)}]` : flag(k)).join(' ')}\n      ${about}`)
  }
  console.log('\n  open     Open the window in your browser\n  connect [claude] [codex] [agy]\n           Connect the agents on this PC, all of them if you name none\n  setup    Show how to connect them by hand\n  mcp      Run as an MCP server\n  start    Start the background service\n  stop     Stop it')
}

const CLI = fileURLToPath(import.meta.url)
const AGENTS = {
  claude: { title: 'Claude Code', add: ['mcp', 'add', '--scope', 'user', 'crosssession', '--'], remove: ['mcp', 'remove', '--scope', 'user', 'crosssession'] },
  codex: { title: 'Codex', add: ['mcp', 'add', 'crosssession', '--'] },
  agy: { title: 'Antigravity', add: ['mcp', 'add', 'crosssession', '--'] }
}

function setup () {
  console.log('Connect every agent found on this PC:\n  node src/cli.js connect\n\nOr one at a time:')
  for (const [name, { title, add }] of Object.entries(AGENTS)) console.log(`  ${title}: ${name} ${add.join(' ')} node "${CLI}" mcp --as ${name}`)
  console.log(`\nAnything else that supports MCP (Cursor, Gemini CLI, Windsurf, Cline, ...):
${JSON.stringify({ mcpServers: { crosssession: { command: 'node', args: [CLI, 'mcp'] } } }, null, 2)}`)
}

// These are .cmd files on Windows, which only run through a shell. Everything is fixed text except our own path.
function runAgent (name, args) {
  if (process.platform !== 'win32') return spawnSync(name, args, { encoding: 'utf8' })
  return spawnSync([name, ...args.map((a) => `"${a}"`)].join(' '), { shell: true, encoding: 'utf8', windowsHide: true })
}

// Claude Code tells only its status line how much usage is left. An existing one is left alone.
function claudeStatusLine () {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')
  const command = `node "${fileURLToPath(new URL('./claude-status.js', import.meta.url)).replaceAll('\\', '/')}"`
  const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  if (settings.statusLine && !settings.statusLine.command?.includes('claude-status.js')) {
    return 'you have your own status line, so its usage is not shown. To change that, have it pass its input to:\n  ' + command
  }
  settings.statusLine = { type: 'command', command }
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.before-crosssession`)
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  return 'usage now shows in its status line'
}

// Lets a message reach a Claude Code session that is open but idle: a waiting hook wakes it. Existing hooks stay.
function claudeHooks () {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')
  const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  settings.hooks ??= {}
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const others = (settings.hooks[event] ?? []).filter((h) => !h.hooks?.some((x) => x.args?.[1] === 'listen' && /[\\/]src[\\/]cli\.js$/.test(x.args[0])))
    settings.hooks[event] = [...others, { hooks: [{ type: 'command', command: 'node', args: [CLI.replaceAll('\\', '/'), 'listen'], timeout: 604800, asyncRewake: true }] }]
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
}

// Runs as that hook. Exit code 2 wakes the session with what is written to stderr.
async function listen () {
  if (/^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '')) process.exit(0) // a scripted run would never end
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  if (JSON.parse(input || '{}').agent_id) process.exit(0) // a helper inside a session
  const pid = Number(process.env.CLAUDE_PID) || process.ppid
  setInterval(() => { try { process.kill(pid, 0) } catch { process.exit(0) } }, 5000) // the session was closed
  for (;;) {
    try {
      const text = await (await client('hook', { start: false })).call('listen')
      if (text) return process.stderr.write(text, () => process.exit(2))
      process.exit(0)
    } catch { await new Promise((resolve) => setTimeout(resolve, 5000)) } // CrossSession isn't running, or restarted
  }
}

function connectAgents (only) {
  if (/["%]/.test(CLI)) throw new Error('Move CrossSession to a folder without " or % in its name.')
  for (const name of only) if (!Object.hasOwn(AGENTS, name)) throw new Error(`Unknown agent ${name}. Choose from ${Object.keys(AGENTS).join(', ')}.`)
  for (const [name, { title, add, remove }] of Object.entries(AGENTS)) {
    if (only.length && !only.includes(name)) continue
    if (runAgent(name, ['--version']).status !== 0) { console.log(`${title}: not found`); continue }
    if (remove) runAgent(name, remove) // it refuses to replace an existing entry
    const { status, stderr } = runAgent(name, [...add, 'node', CLI, 'mcp', '--as', name])
    console.log(`${title}: ${status === 0 ? 'connected' : `failed. ${stderr?.trim()}`}`)
    if (status !== 0) process.exitCode = 1
    else if (name === 'claude') { console.log(`${title}: ${claudeStatusLine()}`); claudeHooks(); console.log(`${title}: messages can reach it while it is open`) }
  }
  console.log('Restart any agent that is already open.')
}

// The link carries a code that works once, for one minute.
function browse (url) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', reject)
    child.on('spawn', () => { child.unref(); resolve() })
  })
}

function parse (input, args) {
  const params = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, '').replaceAll('-', '_')
    if (!args[i].startsWith('--') || !Object.hasOwn(input, key)) throw new Error(`Unknown option ${args[i]}`)
    if (args[i + 1] === undefined) throw new Error(`${args[i]} needs a value`)
    const value = args[i + 1]
    if (LISTS.has(key)) (params[key] ??= []).push(value)
    else if (key === 'path' || key.endsWith('folder')) params[key] = path.resolve(value)
    else params[key] = input[key].safeParse(value).success ? value : value === 'true' ? true : value === 'false' ? false : Number(value)
  }
  return z.strictObject(input).parse(params)
}

async function main () {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (['help', '--help', '-h'].includes(command)) return help()
  if (command === 'setup') return setup()
  if (command === 'mcp') return (await import('./mcp.js')).runMcp(args[0] === '--as' ? args[1] : undefined)
  if (command === 'listen') return listen()
  if (command === 'connect') return connectAgents(args)
  if (command === 'start') { (await client('cli')).close(); return console.log('Running.') }
  if (command === 'open') {
    const link = await client('cli')
    const { url } = await link.call('open_window')
    link.close()
    if (args[0] === '--print') return console.log(url)
    await browse(url)
    return console.log('Opened in your browser.')
  }
  if (command === 'stop') {
    try { await (await client('cli', { start: false })).call('service_stop') } catch (e) { if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e }
    return console.log('Stopped.')
  }
  const method = command.replaceAll('-', '_')
  if (!Object.hasOwn(METHODS, method) || METHODS[method].boxed) throw new Error(`Unknown command ${command}. Try: crosssession help`)
  const params = parse(METHODS[method].input, args)
  const link = await client('cli')
  try { console.log(JSON.stringify(await link.call(method, params), null, 2)) } finally { link.close() }
}

main().catch((e) => {
  console.error(e.name === 'ZodError' ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n') : e.message)
  process.exitCode = 1
})
