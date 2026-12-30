import test from 'node:test'
import assert from 'node:assert/strict'
import { keyPair, hex, decodeInvite, encodeInvite, randomBytes } from '../src/crypto.js'
import { Log, sealOp, openOp } from '../src/log.js'
import { cleanText, cleanFilename, cleanLine, findSecret, isSecretFile } from '../src/sanitize.js'

const Z = '0'.repeat(64)
const pk = (k) => hex(k.publicKey)
const msg = (text) => ({ text, to: [], re: null, agent: 'test' })

function setup (...roles) {
  const owner = keyPair()
  const genesis = sealOp({ g: null, n: 1, p: null, c: 1, t: 1, k: 'create', d: { name: 'g', about: '', key: Z, by: 'owner' } }, owner)
  const log = new Log(genesis.id)
  assert.equal(log.add(genesis), 'ok')
  const people = roles.map((role) => {
    const k = keyPair()
    put(log, owner, 'admit', { m: pk(k), role: role === 'admin' ? 'member' : role, name: role, inv: Z, after: 0 })
    if (role === 'admin') put(log, owner, 'role', { m: pk(k), role, after: 0 })
    return k
  })
  return { log, owner, people }
}
function put (log, who, k, d) { const op = log.write(k, d, who); assert.equal(log.add(op), 'ok'); return op }
function copy (log) { const l = new Log(log.group); for (const op of log.ops) assert.equal(l.add(op), 'ok'); return l }
const texts = (log) => log.view.messages.map((m) => m.d.text)

test('tampered, forged and malformed operations are refused', () => {
  const { log, people: [bob] } = setup('member')
  const op = log.write('msg', msg('hi'), bob)
  assert.throws(() => openOp({ ...op.wire, b: op.wire.b.replace('hi', 'yo') }), /signature/)
  assert.throws(() => openOp({ ...op.wire, extra: 1 }))
  assert.throws(() => sealOp({ g: log.group, n: 1, p: null, c: 9, t: 1, k: 'msg', d: { ...msg('x'), admin: true } }, bob))
  assert.equal(log.add(log.write('msg', msg('stranger'), keyPair())), 'no')
})

test('readers cannot post and members cannot administrate', () => {
  const { log, people: [reader, member] } = setup('reader', 'member')
  put(log, reader, 'msg', msg('nope'))
  put(log, member, 'role', { m: pk(member), role: 'admin', after: 0 })
  put(log, member, 'remove', { m: pk(reader), after: 0 })
  assert.deepEqual(texts(log), [])
  assert.equal(log.role(pk(member)), 'member')
  assert.equal(log.role(pk(reader)), 'reader')
})

test('admins cannot touch other admins or the owner, or make admins', () => {
  const { log, owner, people: [a, b, c] } = setup('admin', 'admin', 'member')
  put(log, a, 'remove', { m: pk(b), after: 0 })
  put(log, a, 'remove', { m: pk(owner), after: 0 })
  put(log, a, 'role', { m: pk(c), role: 'admin', after: 0 })
  assert.deepEqual([b, owner, c].map((k) => log.role(pk(k))), ['admin', 'owner', 'member'])
})

test('a removed member cannot post by back-dating, and earlier messages stay', () => {
  const { log, owner, people: [bob] } = setup('member')
  put(log, bob, 'msg', msg('before'))
  const offline = copy(log)
  const late = put(offline, bob, 'msg', msg('late'))
  put(log, owner, 'remove', { m: pk(bob), after: log.head(pk(bob)) })
  assert.equal(log.add(late), 'no')
  // A peer that got the late message before hearing of the removal ends up at the same result.
  assert.equal(offline.add(log.ops.at(-1)), 'ok')
  assert.deepEqual(texts(offline), ['before'])
  assert.deepEqual(texts(log), ['before'])
})

test('a demoted admin cannot act with an old clock', () => {
  const { log, owner, people: [admin, bob] } = setup('admin', 'member')
  const stale = copy(log)
  put(log, owner, 'role', { m: pk(admin), role: 'member', after: 0 })
  const op = put(stale, admin, 'remove', { m: pk(bob), after: 0 })
  log.add(op)
  stale.add(log.ops.find((o) => o.k === 'role' && o.d.role === 'member'))
  assert.equal(log.role(pk(bob)), 'member')
  assert.equal(stale.role(pk(bob)), 'member')
})

test('removing someone cancels open invites', () => {
  const { log, owner, people: [bob] } = setup('member')
  const inv = pk(keyPair())
  put(log, owner, 'invite', { pk: inv, role: 'member', max: 5, exp: 9e12 })
  put(log, owner, 'remove', { m: pk(bob), after: 0 })
  assert.equal(log.gov.invites.get(inv).revoked, true)
})

test('two agents claiming one task: every copy agrees on one winner', () => {
  const { log, owner, people: [a, b] } = setup('member', 'member')
  const task = put(log, owner, 'task', { title: 't', detail: '', to: null, agent: 'o' })
  const l1 = copy(log); const l2 = copy(log)
  const c1 = put(l1, a, 'claim', { task: task.id, agent: 'a' })
  const c2 = put(l2, b, 'claim', { task: task.id, agent: 'b' })
  l1.add(c2); l2.add(c1)
  assert.equal(l1.view.tasks.get(task.id).agent, l2.view.tasks.get(task.id).agent)
})

test('a rewritten history is flagged', () => {
  const { log, people: [bob] } = setup('member')
  const other = copy(log)
  put(log, bob, 'msg', msg('one'))
  assert.equal(log.add(put(other, bob, 'msg', msg('two'))), 'no')
  assert.ok(log.forks.has(pk(bob)))
})

test('text, names and file names are cleaned', () => {
  assert.equal(cleanText('a\u001b[31mb\u202Ec\u200Bd\u{E0041}\r\ne'), 'a[31mbcd\ne')
  assert.equal(cleanLine('  a\n<b> c '), 'a b c')
  for (const [bad, good] of [['../../etc/passwd', 'passwd'], ['C:\\x\\a.txt', 'a.txt'], ['a.txt:evil', 'a.txt_evil'], ['CON.txt', '_CON.txt'], ['..', 'file'], ['x.exe. .', 'x.exe'], ['.bashrc', 'bashrc']]) assert.equal(cleanFilename(bad), good)
  assert.ok(findSecret('key: ghp_' + 'a'.repeat(36)))
  assert.equal(findSecret('nothing here'), null)
  assert.ok(isSecretFile('.env') && isSecretFile('.env.local') && isSecretFile('server.pem') && !isSecretFile('.env.example') && !isSecretFile('a.txt'))
})

test('invite codes survive a round trip and reject typos', () => {
  const code = encodeInvite({ group: Z, key: Z, seed: randomBytes(32) })
  assert.equal(decodeInvite(` ${code}\n`).group, Z)
  assert.throws(() => decodeInvite(code.slice(0, -3) + 'abc'))
  assert.throws(() => decodeInvite('hello'))
})
