import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { CLI, run, root, env, agent, until, setup, teardown } from './network.js'

test.before(setup)
test.after(teardown)

const link = async () => new URL((await run(process.execPath, [CLI, 'open', '--print'], { env: env('ann') })).stdout.trim())

function request (url, { method = 'POST', headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', ...headers } }, async (res) => {
      let text = ''
      for await (const chunk of res) text += chunk
      resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) })
    })
    req.on('error', reject)
    req.end(method === 'GET' ? undefined : body)
  })
}

test('the window is only usable from its own one-time link', async () => {
  const ann = await agent('ann', 'claude-code')
  await ann('group_create', { name: 'Build' })
  const url = await link()
  assert.equal(url.hostname, '127.0.0.1')
  const { origin } = url
  const code = url.hash.slice(1)

  const page = await request(origin, { method: 'GET' })
  assert.equal(page.status, 200)
  assert.match(page.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/)
  assert.ok(!page.headers['access-control-allow-origin'])
  assert.equal((await request(origin, { method: 'GET', headers: { host: 'evil.example' } })).status, 403) // DNS rebinding
  assert.equal((await request(origin + '/..%2f..%2fpackage.json', { method: 'GET' })).status, 404)

  const login = (headers) => request(origin + '/login', { headers, body: JSON.stringify({ code }) })
  assert.equal((await login({ origin: 'https://evil.example' })).status, 403) // another website
  assert.equal((await login({})).status, 403)
  const { token } = (await login({ origin })).json()
  assert.equal((await login({ origin })).status, 401) // the code works once

  const authorization = `Bearer ${token}`
  assert.equal((await request(origin + '/api/status', { headers: { origin } })).status, 401)
  assert.equal((await request(origin + '/api/status', { headers: { origin, authorization: 'Bearer x' } })).status, 401)
  assert.equal((await request(origin + '/api/status', { headers: { origin: 'https://evil.example', authorization } })).status, 403)
  assert.equal((await request(origin + '/api/status', { headers: { origin, authorization, 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await request(origin + '/api/status', { headers: { origin, authorization } })).json().groups[0].name, 'Build')
  assert.equal((await request(origin + '/api/constructor', { headers: { origin, authorization } })).status, 400)

  const upload = (name, body) => request(`${origin}/upload?${new URLSearchParams({ name })}`, { headers: { origin, authorization, 'content-type': 'application/octet-stream' }, body })
  assert.equal((await upload('../../notes.txt', 'hello')).json().name, 'notes.txt')
  assert.match((await upload('.env', 'A=1')).json().error, /Not shared/)
  assert.match((await upload('a.txt', 'ghp_' + 'a'.repeat(36))).json().error, /GitHub token/)
  assert.deepEqual(fs.readdirSync(path.join(root, 'ann', 'uploads')), [])
})

test('the first command starts the service and still finishes for whoever reads its output', { timeout: 30_000 }, async () => {
  const { stdout } = await run(process.execPath, [CLI, 'status'], { env: env('new') })
  assert.equal(JSON.parse(stdout).name, 'someone')
})

test('an older service left running is replaced after an update', { timeout: 30_000 }, async () => {
  const start = (version) => run(process.execPath, [CLI, 'start'], { env: { ...env('upd'), CROSSSESSION_FAKE_VERSION: version } })
  const url = async (version) => new URL((await run(process.execPath, [CLI, 'open', '--print'], { env: { ...env('upd'), CROSSSESSION_FAKE_VERSION: version } })).stdout.trim()).origin
  await start('0.4.0')
  const old = await url('0.4.0')
  const fresh = await url('0.10.0')
  assert.notEqual(fresh, old)
  assert.equal(await url('0.10.0'), fresh)
  assert.equal(await url('0.4.0'), fresh) // an older copy doesn't push out a newer one
})

test('an agent can stop the service but not open the window, and the next use starts it again', async () => {
  const ann = await agent('ann', 'claude-code')
  const { tools } = await ann.mcp.listTools()
  assert.ok(tools.some((t) => t.name === 'service_stop'))
  assert.ok(!tools.some((t) => t.name === 'open_window'))
  const { origin } = await link()
  assert.equal((await ann('service_stop')).stopped, true)
  await until(() => request(origin, { method: 'GET' }).then(() => false, () => true), 'the window is gone')
  assert.equal((await until(() => ann('status').catch(() => null), 'it starts again')).groups[0].name, 'Build')
})
