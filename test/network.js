// A private test network with real background services, driven through the real MCP server and CLI.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

export const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url))
export const run = promisify(execFile)
export const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crosssession-'))
export let testnet
export const env = (who) => ({ ...process.env, CLAUDE_PID: '', CROSSSESSION_HOME: path.join(root, who), CROSSSESSION_BOOTSTRAP: JSON.stringify(testnet.bootstrap), CROSSSESSION_FAKE_GRACE: '300', CROSSSESSION_FAKE_WORKER: fileURLToPath(new URL('./fake-worker.js', import.meta.url)), CROSSSESSION_FAKE_USAGE: path.join(root, `${who}-usage.json`) })
const links = []

export async function agent (who, name) {
  const mcp = new Client({ name, version: '1' })
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: env(who), cwd: root, stderr: 'inherit' }))
  links.push(mcp)
  const call = async (tool, args = {}) => {
    const { isError, content: [{ text }, notice] } = await mcp.callTool({ name: tool, arguments: args })
    call.notice = notice?.text ?? null
    const [, tag, body] = text.match(/^<(peer-data-\w+)>\n([\s\S]*)\n<\/\1>$/)
    assert.ok(tag)
    if (isError) throw new Error(JSON.parse(body).error)
    return JSON.parse(body)
  }
  call.mcp = mcp
  return call
}

export async function until (fn, what) {
  for (let i = 0; i < 75; i++) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  assert.fail(`timed out: ${what}`)
}

export async function setup () { testnet = await createTestnet(3) }

export async function teardown () {
  await Promise.all(links.map((l) => l.close()))
  await Promise.all(fs.readdirSync(root).filter((n) => fs.existsSync(path.join(root, n, 'identity.json')))
    .map((who) => run(process.execPath, [CLI, 'stop'], { env: env(who) }).catch(() => {})))
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
}
