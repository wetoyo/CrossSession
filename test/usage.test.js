import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fromClaude, fromCodex, fromAgy } from '../src/usage.js'
import { root, agent, until, setup, teardown } from './network.js'

test.before(setup)
test.after(teardown)

const soon = Date.now() + 3600_000
const set = (left) => {
  const file = path.join(root, 'ann-usage.json')
  fs.writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(Object.entries(left).map(([k, v]) => [k, [{ name: '5 hours', left: v, resets: soon }]]))))
  fs.renameSync(file + '.tmp', file)
}
const shows = (who, name, left) => until(async () => (await who('usage')).agents.find((a) => a.agent === name)?.limits[0].percent_left === left, `${name} at ${left}`)

test('each tool\'s own numbers are read correctly', () => {
  assert.deepEqual(fromClaude({ rate_limits: { five_hour: { used_percentage: 41.5, resets_at: 100 }, seven_day: { used_percentage: 20, resets_at: 200 } } }),
    [{ name: '5 hours', left: 58, resets: 100_000 }, { name: 'week', left: 80, resets: 200_000 }])
  assert.deepEqual(fromClaude({}), [])
  assert.deepEqual(fromCodex({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 2 } } }).map((w) => [w.name, w.left]), [['5 hours', 95], ['week', 0]])
  const bucket = (window, f, d) => ({ window, remaining_fraction: f, reset_time: `2027-01-0${d}T00:00:00Z` })
  assert.deepEqual(fromAgy({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [bucket('weekly', 0.989, 6), bucket('5h', 0.5, 1)] }] } } }).map((w) => [w.name, w.left]), [['5 hours', 50], ['week', 98]])
  assert.deepEqual(fromAgy({}), [])
})

test('the Claude status line prints usage, keeps a copy, and ignores bad input', () => {
  const run = (input) => execFileSync(process.execPath, [fileURLToPath(new URL('../src/claude-status.js', import.meta.url))], { input, encoding: 'utf8', env: { ...process.env, CROSSSESSION_HOME: path.join(root, 'line') } })
  assert.equal(run(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: 9e9 } } })), '60% of 5 hours left\n')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'line', 'claude-usage.json'), 'utf8'))[0].left, 60)
  assert.equal(run('not json'), '')
})

test('work is handed over when usage is low', async (t) => {
  set({ claude: 60, codex: 40, agy: 90 })
  const claude = await agent('ann', 'claude-code')
  await claude('group_create', { name: 'Work' })
  const codex = await agent('ann', 'codex')
  const agy = await agent('ann', 'antigravity')
  const second = await agent('ann', 'claude-code')
  await Promise.all([codex, agy, second].map((a) => a('status')))
  const G = { group: 'Work' }
  const find = async (id) => (await codex('tasks', G)).tasks.find((x) => x.id === id)

  await t.test('it is told, and the one with the most left takes over', async () => {
    const task = await claude('task_add', { ...G, title: 'Parser' })
    await claude('task_claim', { ...G, task: task.id })
    assert.equal(claude.notice, null)
    await claude('inbox')
    const waiting = claude('inbox', { wait_seconds: 20 })
    set({ claude: 8, codex: 40, agy: 90 })
    await waiting // stops waiting early
    assert.match(claude.notice, /usage is low: 8% of 5 hours left.*call handoff/)
    const other = await codex('task_add', { ...G, title: 'Other' })
    await assert.rejects(claude('task_claim', { ...G, task: other.id }), /too low/)

    assert.equal((await claude('handoff', { summary: 'Lexer done, grammar left' })).handed_to, 'agy')
    assert.match(claude.notice, /handed off/)
    const now = await find(task.id)
    assert.equal(now.status, 'open')
    assert.deepEqual(now.for_agents, ['agy'])
    await assert.rejects(codex('task_claim', { ...G, task: task.id }), /meant for agy/)
    assert.ok((await agy('inbox')).groups.flatMap((g) => g.events).some((e) => e.type === 'task_changed' && e.task.notes?.at(-1).text === '@agy Lexer done, grammar left'))
    assert.equal((await agy('task_claim', { ...G, task: task.id })).claimed, true)
  })

  await t.test('running out passes tasks on without the agent', async () => {
    set({ claude: 8, codex: 40, agy: 0 })
    const moved = await until(async () => (await codex('tasks', G)).tasks.find((x) => x.title === 'Parser' && x.for_agents?.[0] === 'codex'), 'passed to codex')
    assert.match(moved.notes.at(-1).text, /agy ran out of usage/)
    assert.equal((await codex('task_claim', { ...G, task: moved.id })).claimed, true)
  })

  await t.test('closing while low passes tasks on too, and waits if nobody can take it', async () => {
    set({ claude: 8, codex: 5, agy: 0 })
    await shows(second, 'codex', 5)
    await codex.mcp.close()
    const left = await until(async () => (await second('tasks', G)).tasks.find((x) => x.title === 'Parser' && x.status === 'open'), 'opened again')
    assert.equal(left.for_agents, undefined)
    assert.match(left.assigned_to, /^someone/) // still only this user's agents
  })

  await t.test('work that is not a task stays private', async () => {
    const { tasks: [task] } = await claude('handoff', { title: 'Fix the site', summary: 'Folder D:/site, header left' })
    assert.equal(task.group, 'My agents')
    await claude('handoff', { title: 'Second', summary: 'x' })
    assert.equal((await claude('status')).groups.filter((g) => g.name === 'My agents').length, 1)
    await assert.rejects(claude('handoff', { summary: 'x', to: 'bob' }), /other agents/)
  })
})
