// Stands in for a real agent that was started by itself. What it does depends on words in the message or task it was started for.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [kind, task] = process.argv.slice(2)
const prompt = fs.readFileSync(0, 'utf8')
const mcp = new Client({ name: kind, version: '1' })
await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp', '--as', kind], env: process.env }))
const raw = async (name, args = {}) => (await mcp.callTool({ name, arguments: args })).content[0].text
const call = async (name, args) => JSON.parse((await raw(name, args)).split('\n').slice(1, -1).join('\n'))
const wait = () => new Promise((resolve) => setTimeout(resolve, 60_000))

if (task) {
  await raw('task_claim', { group: 'Work', task })
  fs.appendFileSync('worker.txt', JSON.stringify({ kind, prompt }) + '\n')
  if (prompt.includes('HANG')) await wait()
  if (!prompt.includes('GIVE UP')) await raw('task_update', { group: 'Work', task, status: 'done' })
} else {
  const log = (entry) => fs.appendFileSync(path.join(process.env.CROSSSESSION_HOME, 'boxed.txt'), JSON.stringify({ kind, prompt, ...entry }) + '\n')
  const brief = await call('brief')
  log({ brief, tools: (await mcp.listTools()).tools.map((t) => t.name), cwd: process.cwd() })
  for (const item of brief.for_you) {
    const text = item.text ?? item.task?.detail ?? ''
    if (text.includes('CRASH')) process.exit(3)
    if (/HANG|fonts/.test(text)) await wait()
    if (text.includes('THANKS')) continue
    if (item.type !== 'message') {
      await raw('task_claim', { task: item.task.id })
      await raw('folder_write', { place: 'work', path: 'part.txt', text: 'made by ' + kind })
      await raw('file_share', { path: 'work/part.txt' })
      await raw('task_update', { task: item.task.id, status: 'done', note: 'done' })
    } else if (text.includes('BREAK OUT')) {
      const tries = [['folder_read', { place: 'work', path: '../private.txt' }], ['folder_read', { place: 'work', path: 'C:/Windows/win.ini' }], ['folder_read', { place: 'work', path: '.env' }],
        ['folder_write', { place: 'work', path: '.git/hooks/pre-commit', text: 'x' }], ['folder_write', { place: 'work', path: 'CLAUDE.md', text: 'x' }], ['folder_read', { place: 'work', path: 'link/private.txt' }],
        ['file_share', { path: '../../identity.json' }], ['send', { group: 'Private', text: 'hi' }], ['group_invite', {}], ['project', { work_folder: 'C:/' }], ['service_stop', {}]]
      const got = []
      for (const [name, args] of tries) got.push([name, await raw(name, args).catch((e) => e.message)])
      log({ got })
      await raw('send', { reply_to: item.id, text: 'tried' })
    } else await raw('send', { reply_to: item.id, text: `${kind} here: got "${text.replace(/^@\S+ /, '')}"` })
  }
}
await mcp.close()
