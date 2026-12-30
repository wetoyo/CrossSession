// Stands in for a real agent that was started by itself: connects over MCP, claims, writes a file, finishes.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [kind, task] = process.argv.slice(2)
const prompt = fs.readFileSync(0, 'utf8')
const mcp = new Client({ name: kind, version: '1' })
await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'], env: process.env }))
await mcp.callTool({ name: 'task_claim', arguments: { group: 'Work', task } })
fs.appendFileSync('worker.txt', JSON.stringify({ kind, prompt }) + '\n')
if (prompt.includes('HANG')) await new Promise((resolve) => setTimeout(resolve, 60_000))
if (!prompt.includes('GIVE UP')) await mcp.callTool({ name: 'task_update', arguments: { group: 'Work', task, status: 'done' } })
await mcp.close()
