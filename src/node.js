import { EventEmitter } from 'node:events'
import Hyperswarm from 'hyperswarm'
import { z } from 'zod'
import { hash, hex, unhex, keyPair, randomBytes, sign, verify, encodeInvite, decodeInvite } from './crypto.js'
import { Log, openOp, sealOp, rank } from './log.js'
import { Blobs, CHUNK } from './blobs.js'
import { cleanLine } from './sanitize.js'

const MAX_JSON = 1024 * 1024
const BATCH = 512 * 1024
const REQUEST_TIMEOUT = 20_000
const STRANGER_TIMEOUT = 20_000
const MAX_SERVING = 64

const id = z.string().regex(/^[0-9a-f]{64}$/)
const int = z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)
const WIRE = z.discriminatedUnion('k', [
  z.object({ k: z.literal('hello'), toks: z.array(id).max(500) }),
  z.object({ k: z.literal('join'), g: id, pk: id, proof: z.string().regex(/^[0-9a-f]{128}$/), name: z.string().max(120) }),
  z.object({ k: z.literal('refused'), g: id, why: z.enum(['invite', 'removed']), by: id.optional() }),
  z.object({ k: z.literal('have'), g: id, heads: z.record(id, int.min(0)),
    agents: z.array(z.string().max(60)).max(20).optional(),
    board: z.array(z.object({ agent: z.string().max(60), state: z.string().max(20), doing: z.string().max(200), ago: int })).max(20).optional()
  }),
  z.object({ k: z.literal('ops'), g: id, ops: z.array(z.unknown()).max(5000) }),
  z.object({ k: z.literal('want'), id: int, g: id, root: id, i: int }),
  z.object({ k: z.literal('no'), id: int })
])

class Peer {
  constructor (node, conn) {
    this.node = node
    this.conn = conn
    this.key = hex(conn.remotePublicKey)
    this.theirTokens = new Set()
    this.groups = new Set() // ids both sides proved they know
    this.requests = new Map()
    this.nextId = 1
    this.serving = 0
    this.joinTries = 0
    this.boards = new Map() // group id -> what their agents are doing
    this.inbox = Promise.resolve()
  }

  send (msg) {
    if (this.conn.destroyed) return true
    return this.conn.write(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]))
  }

  sendChunk (reqId, buf) {
    const head = Buffer.alloc(5)
    head[0] = 1
    head.writeUInt32BE(reqId, 1)
    this.conn.write(Buffer.concat([head, buf]))
  }

  drained () {
    return new Promise((resolve) => {
      const done = () => { this.conn.off('drain', done); this.conn.off('close', done); resolve() }
      this.conn.on('drain', done)
      this.conn.on('close', done)
    })
  }

  async sendOps (g, ops) {
    let batch = []
    let bytes = 0
    const flush = async () => {
      if (batch.length && !this.send({ k: 'ops', g, ops: batch }) && !this.conn.destroyed) await this.drained()
      batch = []; bytes = 0
    }
    for (const { wire } of ops) {
      // Up to three bytes per character once encoded.
      const len = JSON.stringify(wire).length * 3
      if (bytes + len > BATCH || batch.length >= 4000) await flush()
      batch.push(wire); bytes += len
    }
    await flush()
  }

  request (g, root, i) {
    return new Promise((resolve, reject) => {
      const reqId = this.nextId++ % 0xffffffff
      const timer = setTimeout(() => finish(new Error('timeout')), REQUEST_TIMEOUT)
      const finish = (err, buf) => { clearTimeout(timer); this.requests.delete(reqId); err ? reject(err) : resolve(buf) }
      this.requests.set(reqId, finish)
      if (this.conn.destroyed) return finish(new Error('closed'))
      this.send({ k: 'want', id: reqId, g, root, i })
    })
  }
}

export class Node extends EventEmitter {
  constructor (store, { bootstrap, defaultName = 'someone' } = {}) {
    super()
    this.setMaxListeners(0)
    this.store = store
    const me = store.identity(cleanLine(defaultName, 40) || 'someone')
    this.name = me.name
    this.keyPair = me.keyPair
    this.id = hex(me.keyPair.publicKey)
    this.blobs = new Blobs(store.dir)
    this.groups = new Map() // id -> { id, meta, log, discovery }
    this.peers = new Set()
    this.board = () => [] // (group) -> what our agents in it are doing
    this.swarm = new Hyperswarm({ keyPair: me.keyPair, ...(bootstrap && { bootstrap }) })
    this.swarm.on('connection', (conn) => this._connect(conn))
    for (const { id, meta } of store.groups()) this._open(id, meta)
  }

  _open (id, meta) {
    const group = { id, meta, log: this.store.loadLog(id), discovery: null }
    this.groups.set(id, group)
    if (!meta.left) group.discovery = this.swarm.join(hash('topic', unhex(meta.key)), { server: true, client: true })
    return group
  }

  // ---- connections

  _connect (conn) {
    const peer = new Peer(this, conn)
    this.peers.add(peer)
    conn.on('error', () => {})
    conn.on('close', () => {
      this.peers.delete(peer)
      this.emit('change')
      for (const finish of [...peer.requests.values()]) finish(new Error('closed'))
    })
    conn.on('data', (buf) => {
      try { this._receive(peer, buf) } catch { conn.destroy() } // anything malformed ends the connection
    })
    const timer = setTimeout(() => { if (!peer.groups.size) conn.destroy() }, STRANGER_TIMEOUT)
    conn.on('close', () => clearTimeout(timer))
    this._hello(peer)
  }

  // Proves we know a group's key without naming the group. It is bound to this connection and sender, so it can't be
  // replayed, and a peer learns nothing about groups it isn't in.
  _token (group, peer, sender) {
    return hex(hash('hello', unhex(group.meta.key), peer.conn.handshakeHash, unhex(sender)))
  }

  _hello (peer) {
    const live = [...this.groups.values()].filter((g) => !g.meta.left).slice(0, 500)
    peer.send({ k: 'hello', toks: live.map((g) => this._token(g, peer, this.id)) })
    this._match(peer)
  }

  _match (peer) {
    for (const group of this.groups.values()) {
      if (group.meta.left || peer.groups.has(group.id)) continue
      if (!peer.theirTokens.has(this._token(group, peer, peer.key))) continue
      peer.groups.add(group.id)
      this.emit('change')
      this._greet(peer, group)
    }
  }

  _greet (peer, group) {
    if (group.meta.invite) {
      const inv = keyPair(unhex(group.meta.invite))
      peer.send({ k: 'join', g: group.id, pk: hex(inv.publicKey), proof: hex(sign(this._joinProof(group, peer, this.id), inv.secretKey)), name: this.name })
    } else if (rank(group.log.role(peer.key)) > 0) {
      this._have(peer, group)
    }
  }

  // What we have, so they can send the rest. Members also learn what our agents in this group are doing.
  _have (peer, group) {
    const board = this.board(group).slice(0, 20)
    // `agents` is for versions from before there was a board.
    peer.send({ k: 'have', g: group.id, heads: group.log.heads(), agents: board.map((b) => b.agent), board })
  }

  // Our agents changed. Several changes at once are sent as one.
  announce () {
    this.emit('change')
    this.announcing ??= setTimeout(() => { this.announcing = null; this._announce() }, 150)
  }

  _announce () {
    for (const peer of this.peers) {
      for (const group of [...peer.groups].map((g) => this.groups.get(g))) {
        if (!group.meta.invite && rank(group.log.role(peer.key)) > 0) this._have(peer, group)
      }
    }
  }

  boardOf (group, key) {
    return [...this.peers].find((p) => p.key === key && p.groups.has(group.id))?.boards.get(group.id) ?? []
  }

  _joinProof (group, peer, joiner) {
    return hash('join', unhex(group.id), peer.conn.handshakeHash, unhex(joiner))
  }

  _receive (peer, buf) {
    if (buf[0] === 1) {
      if (buf.length < 5 || buf.length > 5 + CHUNK * 2) throw new Error('bad chunk')
      peer.requests.get(buf.readUInt32BE(1))?.(null, buf.subarray(5))
      return
    }
    if (buf[0] !== 0 || buf.length > MAX_JSON) throw new Error('bad frame')
    const msg = WIRE.parse(JSON.parse(buf.toString('utf8', 1)))
    if (msg.k === 'hello') {
      peer.theirTokens = new Set(msg.toks)
      return this._match(peer)
    }
    if (msg.k === 'no') return peer.requests.get(msg.id)?.(new Error('unavailable'))
    if (!peer.groups.has(msg.g)) return // we may have left while this was on its way
    const group = this.groups.get(msg.g)
    if (!group || group.meta.left) return
    if (msg.k === 'join') return this._onJoin(peer, group, msg)
    if (msg.k === 'refused') return this._onRefused(peer, group, msg)
    if (msg.k === 'ops') {
      this._onOps(peer, group, msg.ops)
      return this._tellIfRemoved(peer, group)
    }

    // Kept even before we know they are a member, as this can arrive just ahead of the log. Only members' agents are shown.
    if (msg.k === 'have') {
      const board = (msg.board ?? (msg.agents ?? []).map((agent) => ({ agent, state: 'open', doing: '', ago: 0 }))).map(({ ago, ...b }) => ({ ...b, since: Date.now() - ago * 1000 }))
      const plain = (list) => JSON.stringify((list ?? []).map(({ since, ...b }) => b))
      const before = peer.boards.get(group.id)
      if (plain(before) !== plain(board)) { peer.boards.set(group.id, board); this.emit('change') }
    }

    // Past this point the peer is asking for the group's content.
    if (rank(group.log.role(peer.key)) === 0) return this._tellIfRemoved(peer, group)
    if (msg.k === 'have') {
      const missing = group.log.ops.filter((op) => op.n > (msg.heads[op.a] ?? 0))
      peer.sendOps(group.id, missing).catch(() => {})
    } else this._onWant(peer, group, msg).catch(() => peer.send({ k: 'no', id: msg.id }))
  }

  // A removed member no longer gets updates, so this is the only way their side finds out.
  _tellIfRemoved (peer, group) {
    const { gov } = group.log
    if (!gov?.names.has(peer.key) || rank(group.log.role(peer.key)) > 0) return
    const last = group.log.ops.findLast((op) => op.d.m === peer.key && op.k === 'remove' && gov.valid.has(op))
    if (last) peer.send({ k: 'refused', g: group.id, why: 'removed', by: last.id })
  }

  _onJoin (peer, group, { pk, proof, name }) {
    if (++peer.joinTries > 20) throw new Error('too many tries')
    const { log } = group
    if (rank(log.role(this.id)) < rank('admin')) return
    if (rank(log.role(peer.key)) === 0) {
      const inv = log.gov.invites.get(pk)
      const open = inv && !inv.revoked && inv.uses < inv.max && inv.exp > Date.now()
      if (!open || !verify(this._joinProof(group, peer, peer.key), unhex(proof), unhex(pk))) {
        return peer.send({ k: 'refused', g: group.id, why: 'invite' })
      }
      this.write(group, 'admit', { m: peer.key, role: inv.role, name: cleanLine(name, 40) || 'someone', inv: pk, after: log.head(peer.key) })
    }
    peer.sendOps(group.id, log.ops).catch(() => {})
  }

  _onRefused (peer, group, { why, by }) {
    if (why === 'invite' && !group.meta.invite) return
    // Someone who hasn't heard yet that we were let back in may still say this.
    if (why === 'removed' && (group.meta.invite || group.log.byId.has(by) || rank(group.log.role(peer.key)) === 0)) return
    group.notice = why === 'invite'
      ? 'The invite was refused: it is used up, expired or revoked. Ask for a new one.'
      : 'Another member says you were removed from this group.'
    this.emit('change', group)
  }

  _onOps (peer, group, wires) {
    const { log } = group
    const added = []
    let gap = false
    for (const wire of wires) {
      const op = openOp(wire)
      const result = log.add(op)
      if (result === 'ok') added.push(op)
      else if (result !== 'dup') gap = true
    }
    if (added.length) this._accepted(group, added, peer)
    // Only ask again after progress, or a rejected operation would be requested forever.
    if (gap && added.length && rank(log.role(peer.key)) > 0) this._have(peer, group)
  }

  _accepted (group, ops, from = null) {
    const { log } = group
    this.store.append(group.id, ops, { flush: !from })
    if (group.meta.invite && rank(log.role(this.id)) > 0) {
      delete group.meta.invite
      group.notice = null
      this.store.saveMeta(group.id, group.meta)
    }
    const governance = ops.some(Log.isGovernance)
    for (const peer of this.peers) {
      if (!peer.groups.has(group.id)) continue
      if (governance) this._tellIfRemoved(peer, group)
      if (rank(log.role(peer.key)) === 0) continue
      if (peer !== from) peer.sendOps(group.id, ops).catch(() => {})
      // New rules can make operations acceptable that were turned away before.
      if (governance) this._have(peer, group)
    }
    this.emit('ops', group, ops)
  }

  async _onWant (peer, group, { id, root, i }) {
    const shared = [...group.log.view.files.values()].some((f) => f.d.root === root)
    if (!shared || peer.serving >= MAX_SERVING) return peer.send({ k: 'no', id })
    peer.serving++
    try {
      const buf = await this.blobs.read(root, i)
      buf ? peer.sendChunk(id, buf) : peer.send({ k: 'no', id })
    } finally { peer.serving-- }
  }

  // ---- what the local user can do

  write (group, k, d) {
    if (group.meta.left) throw new Error('You left this group.')
    const op = group.log.write(k, d, this.keyPair)
    if (group.log.add(op) !== 'ok') throw new Error('You are not a member of this group (yet).')
    this._accepted(group, [op])
    return op
  }

  setName (name) {
    this.name = cleanLine(name, 40)
    if (!this.name) throw new Error('Name is empty.')
    this.store.setName(this.name)
  }

  createGroup (name, about) {
    const key = hex(randomBytes(32))
    const op = sealOp({ g: null, n: 1, p: null, c: 1, t: Date.now(), k: 'create', d: { name, about, key, by: this.name } }, this.keyPair)
    this.store.saveMeta(op.id, { key })
    this.store.append(op.id, [op], { flush: true })
    const group = this._open(op.id, { key })
    for (const peer of this.peers) this._hello(peer)
    return group
  }

  invite (group, { role, uses, hours }) {
    const seed = randomBytes(32)
    this.write(group, 'invite', { pk: hex(keyPair(seed).publicKey), role, max: uses, exp: Date.now() + Math.round(hours * 3600_000) })
    return encodeInvite({ group: group.id, key: group.meta.key, seed })
  }

  revokeInvites (group) {
    const open = [...group.log.gov.invites.values()].filter((i) => !i.revoked && i.uses < i.max && i.exp > Date.now())
    for (const inv of open) this.write(group, 'revoke', { pk: inv.pk })
    return open.length
  }

  join (code) {
    const { group: id, key, seed } = decodeInvite(code)
    const known = this.groups.get(id)
    if (known && !known.meta.left && rank(known.log.role(this.id)) > 0 && !known.notice) return known
    if (known && known.meta.key !== key) throw new Error('That invite code does not match the group.')
    const meta = { key, invite: hex(seed) }
    this.store.saveMeta(id, meta)
    let group = known
    if (known) {
      const wasLeft = known.meta.left
      known.meta = meta
      known.notice = null
      if (wasLeft) known.discovery = this.swarm.join(hash('topic', unhex(key)), { server: true, client: true })
    } else group = this._open(id, meta)
    for (const peer of this.peers) {
      if (peer.groups.has(id)) this._greet(peer, group)
      this._hello(peer)
    }
    return group
  }

  async leave (group) {
    if (group.log.gov?.owner === this.id) throw new Error('The owner cannot leave their own group.')
    if (rank(group.log.role(this.id)) > 0) this.write(group, 'leave', {})
    group.meta = { key: group.meta.key, left: true }
    this.store.saveMeta(group.id, group.meta)
    for (const peer of this.peers) peer.groups.delete(group.id)
    await group.discovery?.destroy()
    group.discovery = null
  }

  online (group) {
    return new Set([...this.peers].filter((p) => p.groups.has(group.id)).map((p) => p.key))
  }

  fetchFile (group, file) {
    const { root, size } = file.d
    const peers = () => [...this.peers]
      .filter((p) => p.groups.has(group.id) && rank(group.log.role(p.key)) > 0)
      .map((p) => ({ key: p.key, request: (i) => p.request(group.id, root, i) }))
    return this.blobs.fetch(root, size, peers)
  }

  async close () {
    clearTimeout(this.announcing)
    await this.blobs.close()
    await this.swarm.destroy()
  }
}
