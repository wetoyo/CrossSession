import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { CLI, run, root, env, agent, until, setup, teardown } from './network.js'
import { command } from '../src/worker.js'

test.before(setup)
test.after(teardown)

test('other people\'s work only ever runs in the restricted mode', () => {
  const line = JSON.stringify(command('claude', 'EVIL', 'C:/x/guest.json'))
  for (const part of ['--restricted', '--strict-mcp-config', 'Read,Edit,Write,Glob,Grep', '.git/**']) assert.ok(line.includes(part), part)
  assert.ok(!command('claude', 'EVIL', 'x').file.includes('EVIL'))
  assert.throws(() => command('codex', 'x', 'y'), /Only Claude/)
  assert.throws(() => command('agy', 'x', 'y'), /Only Claude/)
})

test('closed agents start when they are given a task', async (t) => {
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const runs = () => fs.existsSync(path.join(project, 'worker.txt')) ? fs.readFileSync(path.join(project, 'worker.txt'), 'utf8').trim().split('\n').map(JSON.parse) : []
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1500))
  const usage = (claude) => fs.writeFileSync(path.join(root, 'ann-usage.json'), JSON.stringify({ claude: [{ name: 'week', left: claude, resets: Date.now() + 1e7 }], codex: [{ name: 'week', left: 80, resets: Date.now() + 1e7 }] }))
  usage(70)
  const ann = await agent('ann', 'other-tool') // nothing called claude, codex or agy is open
  const bob = await agent('bob', 'codex')
  await ann('set_name', { name: 'Ann' })
  await ann('group_create', { name: 'Work' })
  await bob('group_join', { code: (await ann('group_invite')).code })
  const annId = (await bob('members')).members.find((m) => !m.you).member

  const url = new URL((await run(process.execPath, [CLI, 'open', '--print'], { env: env('ann') })).stdout.trim())
  let token
  const post = async (where, body) => {
    const res = await fetch(url.origin + where, { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error)
    return data
  }
  token = (await post('/login', { code: url.hash.slice(1) })).token
  const allow = (who, more = {}) => post('/auto-start-group', { group: 'Work', who, folder: project, floor: 50, per_day: 3, ...more })
  const status = async (id) => (await ann('tasks', { all: true })).tasks.find((x) => x.id === id)
  const done = (id) => until(async () => (await status(id))?.status === 'done', 'done')
  const ready = (want) => until(async () => (await bob('members')).members.find((m) => !m.you).ready.join() === want, `ready: ${want}`)

  await t.test('nothing starts until it is allowed, and not in too large a folder', async () => {
    await assert.rejects(ann('task_add', { title: 'x', assign_to: 'codex' }), /No member/)
    await bob('task_add', { title: 'Early', assign_to: `${annId}/claude` })
    await pause()
    assert.deepEqual(runs(), [])
    await assert.rejects(allow('me', { folder: path.parse(root).root }), /too much/)
    await assert.rejects(allow('me', { folder: path.join(root, 'ann') }), /too much/)
  })

  await t.test('my own tasks start the agent I name', async () => {
    await allow('me')
    const task = await ann('task_add', { title: 'Mine', detail: 'do it', assign_to: 'codex' })
    await done(task.id)
    assert.equal(runs().length, 1)
    assert.deepEqual([runs()[0].kind, runs()[0].guest], ['codex', false])
  })

  await t.test('other people\'s tasks do not, unless I allow that', async () => {
    await ready('')
    await bob('task_add', { title: 'Theirs', assign_to: `${annId}/claude` })
    await pause()
    assert.equal(runs().length, 1)
  })

  await t.test('when allowed, theirs run boxed in', async () => {
    await allow('members')
    await ready('claude')
    const task = await bob('task_add', { title: 'Theirs', detail: 'make a file', assign_to: `${annId}/claude` })
    await done(task.id)
    const { kind, guest, tools, tried } = runs()[1]
    assert.deepEqual([kind, guest], ['claude', true])
    assert.deepEqual(tools.sort(), ['file_share', 'task_claim', 'task_update'])
    assert.match(tried.outside, /Only files in this folder/)
    assert.match(tried.otherTask, /Only your own task/)
    assert.match(tried.reassign, /Only your own task/)
    assert.match(tried.inside, /result\.txt/)
    await until(async () => (await bob('files')).files.some((f) => f.name === 'result.txt'), 'bob gets the result')
  })

  await t.test('theirs for codex waits for my OK', async () => {
    const task = await bob('task_add', { title: 'For codex', assign_to: `${annId}/codex` })
    await until(async () => await status(task.id), 'arrives')
    await pause()
    assert.equal(runs().length, 2)
    await post('/start-task', { group: 'Work', task: task.id, folder: project })
    await done(task.id)
    assert.equal(runs()[2].kind, 'codex')
  })

  await t.test('the usage I keep and the daily limit hold', async () => {
    usage(40)
    await until(async () => (await ann('usage')).agents[0].limits[0].percent_left === 40, 'usage drops')
    const waits = await bob('task_add', { title: 'Later', assign_to: `${annId}/claude` })
    await until(async () => await status(waits.id), 'arrives')
    await pause()
    assert.equal(runs().length, 3)
    usage(90)
    await done(waits.id)
    const third = await bob('task_add', { title: 'Third', assign_to: annId })
    await done(third.id)
    const over = await bob('task_add', { title: 'Fourth', assign_to: `${annId}/claude` })
    await until(async () => await status(over.id), 'arrives')
    await pause()
    assert.equal((await status(over.id)).status, 'open')
  })
})
