// Stands in for a real agent that was started by itself: connects over MCP, claims, writes a file, finishes.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [kind, task, config] = process.argv.slice(2)
const guest = config && JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.crosssession
const prompt = fs.readFileSync(0, 'utf8')
const mcp = new Client({ name: kind, version: '1' })
await mcp.connect(new StdioClientTransport(guest
  ? { command: guest.command, args: guest.args, env: { ...process.env, ...guest.env } }
  : { command: process.execPath, args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'], env: process.env }))
const call = async (name, args) => (await mcp.callTool({ name, arguments: args })).content[0].text
const where = guest ? {} : { group: 'Work' }
const claimed = await call('task_claim', { ...where, task })
const tools = (await mcp.listTools()).tools.map((t) => t.name)
const tried = guest && {
  outside: await call('file_share', { path: fileURLToPath(new URL('../package.json', import.meta.url)) }),
  otherTask: await call('task_update', { task: 'abcdef123456', status: 'done' }),
  reassign: await call('task_update', { task, assign_to: 'someone' }),
  inside: (fs.writeFileSync('result.txt', 'result'), await call('file_share', { path: `${process.cwd()}/result.txt` }))
}
fs.appendFileSync('worker.txt', JSON.stringify({ kind, prompt, guest: !!guest, tools, tried, claimed }) + '\n')
if (prompt.includes('HANG')) await new Promise((resolve) => setTimeout(resolve, 60_000))
if (!prompt.includes('GIVE UP')) await call('task_update', { ...where, task, status: 'done' })
await mcp.close()
