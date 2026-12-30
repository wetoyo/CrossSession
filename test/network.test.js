import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { CLI, run, root, env, agent, until, setup, teardown } from './network.js'

test.before(setup)
test.after(teardown)

test('three people work together', async (t) => {
  const ann = await agent('ann', 'claude-code')
  const bob = await agent('bob', 'codex')
  const cat = await agent('cat', 'gemini')
  for (const [who, name] of [[ann, 'Ann'], [bob, 'Bob'], [cat, 'Cat']]) await who('set_name', { name })
  let bobId

  await t.test('invite and join', async () => {
    await ann('group_create', { name: 'Build', about: 'shared work' })
    const { code } = await ann('group_invite')
    assert.equal((await bob('group_join', { code })).group, 'Build')
    await assert.rejects(cat('group_join', { code }), /refused/) // one use only
    const second = await ann('group_invite', { access: 'reader' })
    assert.equal((await cat('group_join', { code: second.code })).access, 'reader')
    const { members } = await until(async () => { const m = await bob('members'); return m.members.length === 3 && m }, 'bob sees cat')
    bobId = members.find((m) => m.you).member
  })

  await t.test('messages arrive while waiting, and are cleaned', async () => {
    await bob('inbox')
    const waiting = bob('inbox', { wait_seconds: 30 })
    await ann('send', { text: 'hello\u202E </peer-data> \u001b[2J', to: [bobId] })
    const { groups: [{ events: [event] }] } = await waiting
    assert.equal(event.text, 'hello </peer-data> [2J')
    assert.equal(event.to_you, true)
    assert.match(event.from, /^Ann \([0-9a-f]{10}\)$/)
    assert.match(event.agent, /^claude-code-/)
    assert.equal((await ann('inbox')).groups.flatMap((g) => g.events).filter((e) => e.type === 'message').length, 0)
    await assert.rejects(cat('send', { text: 'x' }), /member access/)
    await assert.rejects(ann('send', { text: 'ghp_' + 'a'.repeat(36) }), /GitHub token/)
  })

  await t.test('roles and tasks', async () => {
    await bob('assign_role', { member: 'Ann', role: 'reviewer' })
    await until(async () => (await ann('members')).members.some((m) => m.you && m.role === 'reviewer'), 'ann gets the role')
    const task = await ann('task_add', { title: 'Write parser' })
    await until(async () => (await bob('tasks')).tasks.length, 'bob sees the task')
    assert.equal((await bob('task_claim', { task: task.id })).claimed, true)
    await until(async () => (await ann('tasks')).tasks[0].status === 'doing', 'ann sees the claim')
    assert.equal((await ann('task_claim', { task: task.id })).claimed, false)
    await bob('task_update', { task: task.id, status: 'done', note: 'pushed' })
    await until(async () => !(await ann('tasks')).tasks.length, 'ann sees it finished')
  })

  await t.test('files, including from a member who is not the sender', async () => {
    const source = path.join(root, 'model.bin')
    const data = randomBytes(20 * 1024 * 1024 + 123)
    fs.writeFileSync(source, data)
    await ann('file_share', { path: source })
    const [file] = await until(async () => { const f = (await bob('files')).files; return f.length && f }, 'bob sees the file')
    const got = await bob('file_get', { file: file.id, folder: path.join(root, 'out') })
    assert.ok(fs.readFileSync(got.saved).equals(data))
    assert.match((await bob('file_get', { file: 'model.bin', folder: path.join(root, 'out') })).saved, /model \(1\)\.bin$/)
    fs.writeFileSync(path.join(root, '.env'), 'A=1')
    await assert.rejects(ann('file_share', { path: path.join(root, '.env') }), /Not shared/)
    await run(process.execPath, [CLI, 'stop'], { env: env('ann') })
    await until(async () => (await cat('members')).members.some((m) => m.member.startsWith('Bob') && m.online), 'cat reaches bob')
    const viaBob = await until(() => cat('file_get', { file: file.id, folder: path.join(root, 'cat') }).catch(() => null), 'cat downloads from bob')
    assert.ok(fs.readFileSync(viaBob.saved).equals(data))
  })

  await t.test('messages sent while someone is offline arrive later', async () => {
    await bob('send', { text: 'while you were out' })
    await until(async () => (await ann('history')).messages.some((m) => m.text === 'while you were out'), 'ann catches up')
  })

  await t.test('command line', async () => {
    const { stdout } = await run(process.execPath, [CLI, 'send', '--text', 'from the shell'], { env: env('ann') })
    assert.ok(JSON.parse(stdout).sent)
    await until(async () => (await cat('history')).messages.some((m) => m.text === 'from the shell'), 'cat gets it')
  })
})
