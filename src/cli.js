#!/usr/bin/env node
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { METHODS } from './service.js'
import { client } from './ipc.js'

const LISTS = new Set(['to'])
const flag = (name) => '--' + name.replaceAll('_', '-')

function help () {
  console.log('crosssession COMMAND [--option value]\n')
  for (const [name, { about, input }] of Object.entries(METHODS)) {
    console.log(`  ${name.replaceAll('_', '-')} ${Object.entries(input).map(([k, s]) => s.safeParse(undefined).success ? `[${flag(k)}]` : flag(k)).join(' ')}\n      ${about}`)
  }
  console.log('\n  open     Open the window in your browser\n  setup    Show how to connect Claude Code, Codex and other tools\n  mcp      Run as an MCP server\n  start    Start the background service\n  stop     Stop it')
}

function setup () {
  const cli = fileURLToPath(import.meta.url)
  console.log(`Claude Code:
  claude mcp add --scope user crosssession -- node "${cli}" mcp

Codex:
  codex mcp add crosssession -- node "${cli}" mcp

Anything else that supports MCP (Cursor, Gemini CLI, Windsurf, Cline, ...):
${JSON.stringify({ mcpServers: { crosssession: { command: 'node', args: [cli, 'mcp'] } } }, null, 2)}`)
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
    else if (key === 'path' || key === 'folder') params[key] = path.resolve(value)
    else params[key] = input[key].safeParse(value).success ? value : value === 'true' ? true : value === 'false' ? false : Number(value)
  }
  return z.strictObject(input).parse(params)
}

async function main () {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (['help', '--help', '-h'].includes(command)) return help()
  if (command === 'setup') return setup()
  if (command === 'mcp') return (await import('./mcp.js')).runMcp()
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
  if (!Object.hasOwn(METHODS, method)) throw new Error(`Unknown command ${command}. Try: crosssession help`)
  const params = parse(METHODS[method].input, args)
  const link = await client('cli')
  try { console.log(JSON.stringify(await link.call(method, params), null, 2)) } finally { link.close() }
}

main().catch((e) => {
  console.error(e.name === 'ZodError' ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n') : e.message)
  process.exitCode = 1
})
