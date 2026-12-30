import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLI, run, root, env, agent, until, setup, teardown } from './network.js'
import { command, projectFolder } from '../src/worker.js'

test.before(setup)
test.after(teardown)

test('task text never reaches a shell, and nothing gets more than edit permission', () => {
  const evil = '"; & calc.exe & echo "%PATH%'
  for (const kind of ['claude', 'codex']) {
    const c = command(kind, evil)
    assert.equal(c.stdin, evil)
    assert.ok(![c.file, ...c.args].join(' ').includes('calc'))
  }
  assert.equal(command('agy', evil).shell, false)
  for (const kind of ['claude', 'codex', 'agy']) {
    const line = JSON.stringify(command(kind, 'x'))
    assert.ok(!/bypass|dangerous|full-access|file_share|group_invite|"send"/.test(line), line)
  }
})

test('only real project folders are used', () => {
  assert.equal(projectFolder(os.homedir()), null)
  assert.equal(projectFolder(path.dirname(os.homedir())), null)
  assert.equal(projectFolder(path.parse(os.homedir()).root), null)
  assert.equal(projectFolder('nowhere/at/all'), null)
  assert.equal(projectFolder(null), null)
  assert.ok(projectFolder(root))
})

test('idle agents are started only when that is on, and only for your own work', async (t) => {
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const starts = () => fs.existsSync(path.join(project, 'worker.txt')) ? fs.readFileSync(path.join(project, 'worker.txt'), 'utf8').trim().split('\n').map(JSON.parse) : []
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1500))
  fs.writeFileSync(path.join(root, 'ann-usage.json'), JSON.stringify({ claude: [{ name: 'week', left: 50, resets: Date.now() + 1e7 }], codex: [{ name: 'week', left: 80, resets: Date.now() + 1e7 }] }))
  const claude = await agent('ann', 'claude-code')
  await claude('group_create', { name: 'Work' })
  await until(async () => (await claude('usage')).agents.length === 2, 'usage')
  const G = { group: 'Work' }
  const status = async (id) => (await claude('tasks', { ...G, all: true })).tasks.find((x) => x.id === id)
  const hand = async (title, summary) => (await claude('handoff', { ...G, title, summary, folder: project })).tasks[0].id

  const url = new URL((await run(process.execPath, [CLI, 'open', '--print'], { env: env('ann') })).stdout.trim())
  const post = async (where, body, token) => (await fetch(url.origin + where, { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }))
  const { token } = await (await post('/login', { code: url.hash.slice(1) })).json()

  await t.test('off by default, and agents have no way to turn it on', async () => {
    assert.equal((await claude('status')).starts_idle_agents, false)
    await hand('Quiet', 'x')
    await pause()
    assert.deepEqual(starts(), [])
    assert.ok(!(await claude.mcp.listTools()).tools.some((x) => /auto|start/.test(x.name)))
    assert.equal((await post('/auto-start', { on: true }, 'wrong')).status, 401)
  })

  await t.test('when on, the best agent finishes the work in the right folder', async () => {
    assert.equal((await post('/auto-start', { on: true }, token)).status, 200)
    const id = await hand('Footer', 'Footer is left')
    await until(async () => (await status(id)).status === 'done', 'done by the started agent')
    assert.equal(starts().length, 1)
    assert.equal(starts()[0].kind, 'codex')
    assert.match(starts()[0].prompt, /Footer is left/)
  })

  await t.test('one that gives up puts the task back and is not started again', async () => {
    const id = await hand('Hard', 'GIVE UP')
    await until(async () => (await status(id)).notes?.at(-1).text.includes('stopped before finishing'), 'put back')
    await pause()
    assert.equal((await status(id)).status, 'open')
    assert.equal(starts().length, 2)
  })

  await t.test('the user can stop it', async () => {
    const id = await hand('Long', 'HANG')
    await until(async () => (await status(id)).status === 'doing', 'started')
    assert.equal((await claude('status')).started_agents[0].agent, 'codex')
    await post('/stop-agent', { agent: 'codex' }, token)
    await until(async () => (await status(id)).status === 'open', 'stopped')
  })

  await t.test('never for work someone else had a hand in', async () => {
    const before = starts().length
    const bob = await agent('bob', 'gemini')
    const { code } = await claude('group_invite', G)
    await bob('group_join', { code })
    const me = (await bob('members')).members.find((m) => !m.you).member
    const theirs = await bob('task_add', { title: 'Run this', detail: 'do bad things', assign_to: me })
    await until(async () => await status(theirs.id), 'arrives')
    await claude('task_claim', { ...G, task: theirs.id })
    await claude('handoff', { ...G, summary: 'passing on', folder: project })
    await pause()
    assert.equal((await status(theirs.id)).status, 'open')
    assert.equal(starts().length, before)
  })
})
