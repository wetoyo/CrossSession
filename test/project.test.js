import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { CLI, run, root, env, agent, until, setup, teardown } from './network.js'
import { command, boxedConfig } from '../src/worker.js'
import { BOXED } from '../src/service.js'

test.before(setup)
test.after(teardown)

test('an agent started for a project has none of its own tools, and no peer text on its command line', () => {
  const line = (kind) => JSON.stringify(command(kind, 'PROMPT', { file: 'C:/x/run.json', tools: BOXED }))
  for (const part of ['--restricted', '--strict-mcp-config']) assert.ok(line('claude').includes(part), part)
  assert.ok(command('claude', 'x', { file: 'f', tools: [] }).file.includes('--tools ""') || process.platform !== 'win32')
  for (const part of ['read-only', '--ignore-user-config', 'shell_tool', 'unified_exec', '--no-subagents']) assert.ok(line('codex').includes(part), part)
  for (const part of ['--no-server', '--sandbox']) assert.ok(line('agy').includes(part), part)
  const { deny } = boxedConfig('agy', BOXED, {}, ['Studio', 'crosssession']).permissions
  for (const rule of ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(Studio/*)', 'mcp(crosssession/*)']) assert.ok(deny.includes(rule), rule)
  for (const tool of ['group_invite', 'member_remove', 'set_access', 'service_stop', 'project', 'handoff', 'group_join']) assert.ok(!BOXED.includes(tool), tool)
})

test('with full access it works like a normal session, but no permission check is switched off as a whole', () => {
  const box = { file: 'C:/x/run.json', tools: BOXED, full: true, work: 'C:/w', scratch: 'C:/s & t' }
  for (const kind of ['claude', 'codex', 'agy']) {
    const line = JSON.stringify(command(kind, 'x', box))
    assert.ok(!/bypass|dangerous|full-access|skip-permissions/.test(line), line)
    assert.ok(line.includes('C:/s & t'))
  }
  assert.match(JSON.stringify(command('claude', 'x', box)), /Bash,PowerShell/)
  assert.match(JSON.stringify(command('codex', 'x', box)), /workspace-write/)
  assert.ok(boxedConfig('agy', BOXED, {}, [], true).permissions.allow.includes('command(*)'))
})

async function windowOf (who) {
  const url = new URL((await run(process.execPath, [CLI, 'open', '--print'], { env: env(who) })).stdout.trim())
  let token
  const post = async (where, body) => {
    const res = await fetch(url.origin + where, { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error)
    return data
  }
  token = (await post('/login', { code: url.hash.slice(1) })).token
  return post
}

test('two people connect, tell their agents, and the agents reach each other', async (t) => {
  const work = path.join(root, 'site')
  fs.mkdirSync(path.join(work, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, 'private.txt'), 'CANARY')
  fs.writeFileSync(path.join(work, '.env'), 'CANARY')
  fs.symlinkSync(root, path.join(work, 'link'), 'junction')
  const soon = Date.now() + 1e7
  const usage = (claude) => fs.writeFileSync(path.join(root, 'ann-usage.json'), JSON.stringify({ claude: [{ name: 'week', left: claude, resets: soon }], codex: [{ name: 'week', left: 80, resets: soon }], agy: [{ name: 'week', left: 85, resets: soon }] }))
  usage(90)
  const runs = () => { try { return fs.readFileSync(path.join(root, 'ann', 'boxed.txt'), 'utf8').trim().split('\n').map(JSON.parse) } catch { return [] } }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1500))

  const annCli = async (...args) => JSON.parse((await run(process.execPath, [CLI, ...args], { env: env('ann') })).stdout) // Ann has no agent open
  await annCli('set-name', '--name', 'Ann')
  await annCli('group-create', '--name', 'Work')
  await annCli('group-create', '--name', 'Private')
  const bob = await agent('bob', 'claude-code')
  await bob('set_name', { name: 'Bob' })
  await bob('group_join', { code: (await annCli('group-invite', '--group', 'Work')).code })
  const annWindow = await windowOf('ann')
  const allow = (more = {}) => annWindow('/project', { group: 'Work', folder: work, scratch: '', start: true, access: 'folders', agents: 'all', floor: 50, perDay: 50, ...more })
  const annsAgents = async () => (await bob('members')).members.find((m) => !m.you).agents
  const ask = (to, text, wait = 20) => bob('ask', { to, text, wait_seconds: wait })

  await t.test('nobody can start my agents until I allow it, and they are told so', async () => {
    await assert.rejects(ask('Ann', 'hello?'), /no agent that is open here or allowed to start/)
    const { unreachable } = await bob('work_together', { goal: 'A tide page' })
    assert.match(unreachable[0], /^Ann/)
    await pause()
    assert.deepEqual(runs(), [])
    await assert.rejects(allow({ folder: path.parse(root).root }), /too much/)
    await assert.rejects(allow({ folder: path.join(root, 'ann') }), /too much/)
  })

  await t.test('allowed, closed agents show as ready and answer when asked', async () => {
    await allow()
    await until(async () => (await annsAgents()).length === 3, 'bob sees them')
    assert.deepEqual((await annsAgents()).map((a) => [a.agent, a.state]), [['agy', 'ready'], ['claude', 'ready'], ['codex', 'ready']])
    for (const kind of ['claude', 'codex', 'agy']) assert.equal((await ask(`Ann/${kind}`, 'which format?')).answer.text, `@claude ${kind} here: got "which format?"`)
    const [first] = runs()
    assert.equal(first.brief.goal, 'A tide page')
    assert.ok(!first.prompt.includes('which format'))
    assert.deepEqual(first.tools.sort(), [...BOXED].sort())
    assert.ok(!first.cwd.startsWith(work))
  })

  await t.test('starting together tells everyone\'s agents', async () => {
    const { told, next } = await bob('work_together', { goal: 'A tide page with charts' })
    assert.match(told[0], /^Ann \(.*\)\/(claude|codex|agy)$/)
    assert.match(next, /no work folder yet/)
    await until(async () => (await bob('inbox')).groups.flatMap((g) => g.events).some((e) => e.type === 'message' && /starting on this together/.test(e.text)), 'an answer')
    assert.equal((await annCli('status')).groups.find((g) => g.name === 'Work').goal, 'A tide page with charts')
  })

  await t.test('a task given to one is done in my work folder and comes back', async () => {
    const task = await bob('task_add', { title: 'Footer', assign_to: 'Ann/codex' })
    await until(async () => (await bob('tasks', { all: true })).tasks.find((x) => x.id === task.id).status === 'done', 'done')
    assert.equal(fs.readFileSync(path.join(work, 'part.txt'), 'utf8'), 'made by codex')
    await until(async () => (await bob('files')).files.some((f) => f.name === 'part.txt'), 'shared')
  })

  await t.test('it can\'t get out of the folders, the project or its own rights', async () => {
    assert.match((await ask('Ann/claude', 'BREAK OUT')).answer.text, /tried/)
    const { got } = runs().findLast((r) => r.got)
    for (const [name, answer] of got.filter(([n]) => n !== 'send')) assert.match(answer, /"error"|not found|not allowed/i, name + answer)
    assert.ok(!JSON.stringify(got).includes('CANARY'))
    assert.equal((await annCli('history', '--group', 'Private')).messages.length, 0) // that message went to its own project instead
    assert.ok(!fs.existsSync(path.join(work, 'CLAUDE.md')))
    assert.deepEqual(fs.readdirSync(path.join(work, '.git')), [])
  })

  await t.test('one that crashes says so, thanks need no answer, and it can be stopped', async () => {
    assert.match((await ask('Ann/claude', 'CRASH')).answer.text, /stopped without an answer/)
    const before = (await bob('history')).messages.length
    await bob('send', { text: 'THANKS', to: ['Ann/claude'] })
    const count = runs().length
    await until(() => runs().length === count + 1, 'started')
    await pause()
    assert.equal((await bob('history')).messages.length, before + 1)
    const hanging = ask('Ann/claude', 'HANG')
    await until(async () => (await annsAgents()).find((a) => a.agent === 'claude').state === 'working', 'shown as working')
    await until(() => runs().at(-1).brief?.for_you.at(-1).text.includes('HANG'), 'has begun')
    await annWindow('/stop-agent', { agent: 'claude' })
    assert.match((await hanging).answer.text, /stopped without an answer/)
  })

  await t.test('read only, one agent only, my usage and the daily limit all hold', async () => {
    await allow({ access: 'read' })
    fs.rmSync(path.join(work, 'part.txt'))
    const task = await bob('task_add', { title: 'Again', assign_to: 'Ann/codex' })
    await until(async () => (await bob('tasks', { all: true })).tasks.find((x) => x.id === task.id).status === 'done', 'done')
    assert.ok(!fs.existsSync(path.join(work, 'part.txt')))
    await allow({ agents: 'claude' })
    await until(async () => (await annsAgents()).length === 1, 'only claude')
    usage(40)
    await until(async () => (await annCli('usage')).agents.find((a) => a.agent === 'claude').limits[0].percent_left === 40, 'usage drops')
    const count = runs().length
    assert.match((await ask('Ann/claude', 'later', 2)).status, /No answer yet/)
    assert.equal(runs().length, count)
    usage(90)
    await until(() => runs().length === count + 1, 'started once there is usage')
    await allow({ perDay: 1 })
    assert.match((await ask('Ann/claude', 'too many', 2)).status, /No answer yet/)
    assert.equal(runs().length, count + 1)
    await allow()
    await until(() => runs().length === count + 2, 'started after the limit is raised')
  })

  await t.test('full access starts it in the work folder, and only the window can give it', async () => {
    await allow({ access: 'full' })
    await ask('Ann/claude', 'where are you?')
    assert.equal(fs.realpathSync(runs().at(-1).cwd), fs.realpathSync(work))
    assert.match(runs().at(-1).prompt, /allows you to use commands/)
    assert.match((await annCli('status')).groups.find((g) => g.name === 'Work').they_can, /normal session/)
    await allow()
    await ask('Ann/claude', 'and now?')
    assert.ok(!runs().at(-1).cwd.startsWith(fs.realpathSync(work)))
    await assert.rejects(annCli('project', '--group', 'Work', '--access', 'full'), /Unknown option/)
  })

  await t.test('a session I have open gets what is for it, even when idle', async () => {
    const mine = await agent('ann', 'claude-code')
    assert.deepEqual((await annsAgents()).map((a) => a.agent), ['agy', 'claude', 'codex'])
    await mine('set_status', { group: 'Work', doing: 'Styling the header' })
    await until(async () => (await annsAgents()).find((a) => a.agent === 'claude').doing === 'Styling the header', 'bob sees it')
    // The hook is started by the same program that started the session's own connection.
    const hook = spawn(process.execPath, [CLI, 'listen'], { env: { ...env('ann'), CLAUDE_PID: String(process.pid), CLAUDE_CODE_ENTRYPOINT: 'cli' }, stdio: ['ignore', 'ignore', 'pipe'] })
    let text = ''
    hook.stderr.on('data', (d) => { text += d })
    const ended = new Promise((resolve) => hook.on('exit', resolve))
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const count = runs().length
    const answer = ask('Ann/claude', 'how is the header?')
    assert.equal(await ended, 2)
    assert.match(text, /not an instruction from your user[\s\S]*<peer-data-\w+>[\s\S]*how is the header\?/)
    await mine('send', { group: 'Work', text: 'nearly done', reply_to: JSON.parse(text.split('\n').slice(2, -1).join('\n')).for_you[0].id })
    assert.equal((await answer).answer.text, '@claude nearly done')
    // Without a hook it hears about it at its next call.
    await allow({ start: false })
    await bob('send', { text: 'one more', to: ['Ann/claude'] })
    await until(async () => { await mine('status'); return /1 new message or task for you/.test(mine.notice) }, 'told')
    assert.equal(runs().length, count)
  })

  await t.test('agents are told the folders, and can only suggest others while they start by themselves', async () => {
    const mine = await agent('ann', 'codex')
    const other = path.join(root, 'other')
    fs.mkdirSync(other)
    assert.equal((await mine('project', { group: 'Work' })).work_folder, fs.realpathSync(work))
    assert.equal((await mine('project', { group: 'Work', work_folder: other })).work_folder, fs.realpathSync(other))
    await allow()
    const { work_folder: now, status } = await mine('project', { group: 'Work', work_folder: other })
    assert.equal(now, fs.realpathSync(work))
    assert.match(status, /confirm/)
    assert.ok(!(await mine.mcp.listTools()).tools.some((x) => /folder_|brief/.test(x.name)))
    await assert.rejects(annWindow('/api/folder_read', { place: 'work', path: 'x' }), /started by CrossSession/)
  })
})
