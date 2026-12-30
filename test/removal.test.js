import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Node } from '../src/node.js'
import { Store } from '../src/store.js'
import { root, testnet, agent, until, setup, teardown } from './network.js'

test.before(setup)
test.after(teardown)

test('a removed member stops receiving, and can be invited back', async () => {
  const [ann, bob, cat] = await Promise.all(['ann', 'bob', 'cat'].map((who) => agent(who, 'test')))
  await ann('group_create', { name: 'Build' })
  const { code: open } = await ann('group_invite', { uses: 5 })
  await bob('group_join', { code: open })
  await cat('group_join', { code: open })
  const bobId = (await bob('members')).members.find((m) => m.you).member

  await ann('member_remove', { member: bobId })
  await until(async () => (await cat('members')).members.length === 2, 'cat sees the removal')
  await until(async () => /removed/.test((await bob('status')).groups[0].notice), 'bob is told')
  await assert.rejects(bob('group_join', { code: open }), /refused/) // the open invite was cancelled
  await ann('send', { text: 'private now' })
  await until(async () => (await cat('history')).messages.some((m) => m.text === 'private now'), 'cat gets it')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const hidden = await bob('history').catch(() => ({ messages: [] }))
  assert.ok(!hidden.messages.some((m) => m.text === 'private now'))

  const { code } = await ann('group_invite')
  assert.equal((await bob('group_join', { code })).access, 'member')
  await until(async () => (await bob('history')).messages.some((m) => m.text === 'private now'), 'bob is back')
})

test('someone with the group key but a cancelled invite gets nothing, and garbage is survived', async () => {
  const eve = await agent('eve', 'test')
  await eve('group_create', { name: 'Vault' })
  await eve('send', { text: 'secret plan' })
  const { code } = await eve('group_invite')
  assert.equal((await eve('invites_revoke')).cancelled, 1)

  const mallory = new Node(new Store(path.join(root, 'mallory')), { bootstrap: testnet.bootstrap })
  try {
    const group = mallory.join(code)
    await until(() => group.notice, 'mallory is refused')
    const [peer] = mallory.peers
    let bytes = 0
    peer.conn.on('data', (buf) => { bytes += buf.length })
    peer.send({ k: 'have', g: group.id, heads: {} })
    peer.send({ k: 'want', id: 1, g: group.id, root: group.id, i: -1 })
    peer.send({ k: 'ops', g: group.id, ops: [] })
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(bytes, 0)
    assert.equal(group.log.ops.length, 0)

    const closed = new Promise((resolve) => peer.conn.on('close', resolve))
    peer.conn.write(Buffer.from('garbage'))
    await closed
    assert.equal((await eve('history')).messages[0].text, 'secret plan')
  } finally { await mallory.close() }
})
