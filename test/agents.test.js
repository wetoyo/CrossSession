import test from 'node:test'
import assert from 'node:assert/strict'
import { agent, until, setup, teardown } from './network.js'

test.before(setup)
test.after(teardown)

const events = async (who, args) => (await who('inbox', args)).groups.flatMap((g) => g.events)
const texts = async (who) => (await events(who)).filter((e) => e.type === 'message').map((e) => e.text)

test('claude, codex and agy work side by side on one PC', async (t) => {
  const claude = await agent('ann', 'claude-code')
  await claude('group_create', { name: 'Solo' })
  const [codex, agy, second] = [await agent('ann', 'codex-mcp-client'), await agent('ann', 'antigravity'), await agent('ann', 'claude-code')]

  await t.test('each has its own name', async () => {
    const names = await Promise.all([claude, codex, agy, second].map(async (a) => (await a('status')).this_session))
    assert.deepEqual(names, ['claude', 'codex', 'agy', 'claude-2'])
    await Promise.all([codex, agy, second].map((a) => a('tasks')))
    assert.deepEqual((await claude('members')).members[0].agents.map((a) => a.agent), ['agy', 'claude', 'claude-2', 'codex'])
  })

  await t.test('each has its own inbox', async () => {
    await claude('send', { text: 'hello all' })
    for (const other of [codex, agy, second]) assert.deepEqual(await texts(other), ['hello all'])
    assert.deepEqual(await texts(claude), [])
    assert.deepEqual(await texts(codex), [])
  })

  await t.test('a message can be for one of them', async () => {
    const waiting = events(codex, { wait_seconds: 20 })
    await claude('send', { text: 'please review', to: ['codex'] })
    const [got] = await waiting
    assert.equal(got.to_you, true)
    assert.equal(got.text, '@codex please review')
    const [other] = await events(agy)
    assert.equal(other.to_you, false)
    assert.deepEqual(other.for_agents, ['codex'])
  })

  await t.test('tasks go to one agent only', async () => {
    const open = await claude('task_add', { title: 'Anyone' })
    const claims = await Promise.all([claude, codex, agy].map((a) => a('task_claim', { task: open.id })))
    assert.equal(claims.filter((c) => c.claimed).length, 1)
    const meant = await claude('task_add', { title: 'For agy', assign_to: 'agy' })
    await assert.rejects(codex('task_claim', { task: meant.id }), /meant for agy/)
    assert.equal((await agy('task_claim', { task: meant.id })).claimed, true)
  })

  await t.test('another person sees them and can write to one', async () => {
    const bob = await agent('bob', 'codex')
    await claude('set_name', { name: 'Ann' })
    const { code } = await claude('group_invite')
    await bob('group_join', { code })
    const ann = await until(async () => (await bob('members')).members.find((m) => !m.you && m.agents.length === 4), 'bob sees the agents')
    await events(agy)
    await bob('send', { text: 'which format?', to: [`${ann.member}/agy`] })
    const got = await until(async () => (await events(agy)).find((e) => e.text === '@agy which format?'), 'agy gets it')
    assert.equal(got.to_you, true)
    await agy.mcp.close()
    await until(async () => (await bob('members')).members.find((m) => !m.you).agents.length === 3, 'bob sees agy leave')
  })

  await t.test('names and places survive a restart of the service', async () => {
    await events(second)
    await claude('service_stop')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal((await until(() => second('status').catch(() => null), 'restart')).this_session, 'claude-2')
    assert.equal((await claude('status')).this_session, 'claude')
    assert.deepEqual(await texts(second), [])
  })
})
