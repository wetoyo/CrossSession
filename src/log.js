// A group is a set of signed operations. Each author has their own hash chain; every peer that holds the same
// operations computes the same members, roles and tasks, whatever order they arrived in.
import { z } from 'zod'
import { hash, hex, unhex, sign, verify } from './crypto.js'

export const MAX_OP_BYTES = 80 * 1024
export const MAX_OPS_PER_AUTHOR = 50_000
export const MAX_FILE = 4 * 1024 ** 3
const MAX_CLOCK_JUMP = 1_000_000

export const ROLES = ['none', 'reader', 'member', 'admin', 'owner']
export const rank = (role) => ROLES.indexOf(role)

const id = z.string().regex(/^[0-9a-f]{64}$/)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const text = z.string().max(16000)
const line = z.string().max(120)
const agent = z.string().max(60)
export const STATUSES = ['open', 'doing', 'blocked', 'done', 'dropped']

const DATA = {
  create: z.strictObject({ name: line, about: z.string().max(500), key: id, by: line }),
  invite: z.strictObject({ pk: id, role: z.enum(['reader', 'member']), max: count.min(1).max(1000), exp: count }),
  revoke: z.strictObject({ pk: id }),
  // `after` is the target's last operation the issuer had seen: anything later falls under the new role.
  admit: z.strictObject({ m: id, role: z.enum(['reader', 'member']), name: line, inv: id, after: count }),
  role: z.strictObject({ m: id, role: z.enum(['reader', 'member', 'admin']), after: count }),
  remove: z.strictObject({ m: id, after: count }),
  leave: z.strictObject({}),
  title: z.strictObject({ m: id, title: line }),
  msg: z.strictObject({ text, to: z.array(id).max(50), re: id.nullable(), agent }),
  task: z.strictObject({ title: z.string().max(200), detail: text, to: id.nullable(), agent }),
  claim: z.strictObject({ task: id, agent }),
  update: z.strictObject({ task: id, status: z.enum(STATUSES).optional(), to: id.nullable().optional(), note: z.string().max(4000).optional(), agent }),
  file: z.strictObject({ name: z.string().max(200), size: count.max(MAX_FILE), root: id, note: z.string().max(1000), agent })
}
const GOVERNANCE = new Set(['create', 'invite', 'revoke', 'admit', 'role', 'remove', 'leave'])

const OP = z.strictObject({
  v: z.literal(1), g: id.nullable(), a: id, n: count.min(1), p: id.nullable(), c: count.min(1), t: count,
  k: z.enum(Object.keys(DATA)), d: z.unknown()
})
const WIRE = z.strictObject({ b: z.string().max(MAX_OP_BYTES), s: z.string().regex(/^[0-9a-f]{128}$/) })

// The signature covers the exact bytes sent, so there is no re-serialising to disagree about.
export function openOp (wire, { trusted = false } = {}) {
  const { b, s } = WIRE.parse(wire)
  const digest = hash('op', b)
  const op = OP.parse(JSON.parse(b))
  op.d = DATA[op.k].parse(op.d)
  if (!trusted && !verify(digest, unhex(s), unhex(op.a))) throw new Error('bad signature')
  return { ...op, id: hex(digest), wire: { b, s } }
}

export function sealOp (fields, keyPair) {
  const b = JSON.stringify({ v: 1, ...fields, a: hex(keyPair.publicKey) })
  return openOp({ b, s: hex(sign(hash('op', b), keyPair.secretKey)) })
}

const byOrder = (x, y) => x.c - y.c || (x.id < y.id ? -1 : 1)

export class Log {
  constructor (group) {
    this.group = group
    this.ops = [] // in arrival order
    this.byId = new Map()
    this.chains = new Map() // author -> their operations, index = n - 1
    this.forks = new Set()
    this.gov = null
    this._view = null
  }

  head (author) { return this.chains.get(author)?.length ?? 0 }

  heads () { return Object.fromEntries([...this.chains].map(([a, ops]) => [a, ops.length])) }

  // 'ok' | 'dup' | 'gap' (something before it is missing) | 'no' (not allowed, at least not with what we know now)
  add (op) {
    if (this.byId.has(op.id)) return 'dup'
    if (!this.ops.length) {
      if (op.k !== 'create' || op.id !== this.group || op.n !== 1 || op.g !== null || op.p !== null) return 'gap'
    } else {
      if (op.g !== this.group || op.k === 'create') return 'no'
      const chain = this.chains.get(op.a) ?? []
      if (op.n <= chain.length) { this.forks.add(op.a); return 'no' }
      if (op.n > chain.length + 1) return 'gap'
      const prev = chain.at(-1)
      if (op.p !== (prev?.id ?? null)) { this.forks.add(op.a); return 'no' }
      const last = prev?.c ?? 0
      if (op.c <= last || op.c > last + MAX_CLOCK_JUMP) return 'no'
      if (op.n > MAX_OPS_PER_AUTHOR || this.roleAt(op.a, op.n) === 'none') return 'no'
    }
    this.ops.push(op)
    this.byId.set(op.id, op)
    if (!this.chains.has(op.a)) this.chains.set(op.a, [])
    this.chains.get(op.a).push(op)
    if (GOVERNANCE.has(op.k)) this.gov = computeGovernance(this.ops.filter((o) => GOVERNANCE.has(o.k)))
    this._view = null
    return 'ok'
  }

  static isGovernance (op) { return GOVERNANCE.has(op.k) }


  clockFor (k) {
    const pool = GOVERNANCE.has(k) ? this.gov.valid : this.ops.filter((o) => this.roleAt(o.a, o.n) !== 'none')
    let max = 0
    for (const op of pool) if (op.c > max) max = op.c
    return max + 1
  }

  write (k, d, keyPair) {
    const a = hex(keyPair.publicKey)
    const prev = this.chains.get(a)?.at(-1)
    const last = prev?.c ?? 0
    const c = Math.min(Math.max(this.clockFor(k), last + 1), last + MAX_CLOCK_JUMP)
    return sealOp({ g: this.group, n: (prev?.n ?? 0) + 1, p: prev?.id ?? null, c, t: Date.now(), k, d }, keyPair)
  }

  role (pk) { return this.gov?.current.get(pk) ?? 'none' }

  roleAt (pk, n) { return lookup(this.gov?.timeline.get(pk), n) }

  allowed (op) {
    if (GOVERNANCE.has(op.k)) return this.gov.valid.has(op)
    return rank(this.roleAt(op.a, op.n)) >= rank('member')
  }

  get view () {
    this._view ??= computeView(this)
    return this._view
  }
}

function lookup (entries, n) {
  for (let i = (entries?.length ?? 0) - 1; i >= 0; i--) if (entries[i].after < n) return entries[i].role
  return 'none'
}

function computeGovernance (ops) {
  const genesis = ops[0]
  const owner = genesis.a
  const sorted = ops.slice(1).sort(byOrder)

  // Only the owner makes or unmakes admins, and the owner is one person with one chain. Settling that first means
  // two admins can never cancel each other out, and a demoted admin can't act by back-dating.
  const adminTimeline = new Map()
  const put = (map, pk, entry) => { if (!map.has(pk)) map.set(pk, []); map.get(pk).push(entry) }
  for (const op of sorted) {
    if (op.k === 'leave') put(adminTimeline, op.a, { after: op.n, role: 'none' })
    else if (op.a === owner && op.d.m && op.d.m !== owner) put(adminTimeline, op.d.m, { after: op.d.after, role: op.d.role ?? 'none' })
  }

  const valid = new Set([genesis])
  const timeline = new Map([[owner, [{ after: 0, role: 'owner' }]]])
  const current = new Map([[owner, 'owner']])
  const names = new Map([[owner, genesis.d.by]])
  const invites = new Map()
  const set = (pk, after, role) => { put(timeline, pk, { after, role }); current.set(pk, role) }

  for (const op of sorted) {
    const { d } = op
    const isOwner = op.a === owner
    if (op.k === 'leave') {
      if (isOwner) continue
      set(op.a, op.n, 'none')
    } else {
      if (!isOwner && lookup(adminTimeline.get(op.a), op.n) !== 'admin') continue
      const was = current.get(d.m) ?? 'none'
      if (d.m && (d.m === owner || (!isOwner && was === 'admin'))) continue
      if (op.k === 'invite') {
        if (invites.has(d.pk)) continue
        invites.set(d.pk, { ...d, by: op.a, uses: 0, revoked: false })
      } else if (op.k === 'revoke') {
        if (!invites.has(d.pk)) continue
        invites.get(d.pk).revoked = true
      } else if (op.k === 'admit') {
        if (was !== 'none' && !isOwner) continue
        set(d.m, d.after, d.role)
        names.set(d.m, d.name)
        if (invites.has(d.inv)) invites.get(d.inv).uses++
      } else if (op.k === 'role') {
        if (!isOwner && (d.role === 'admin' || was === 'none')) continue
        set(d.m, d.after, d.role)
        if (d.role !== 'admin') for (const inv of invites.values()) if (inv.by === d.m) inv.revoked = true
      } else if (op.k === 'remove') {
        if (was === 'none' && !isOwner) continue
        set(d.m, d.after, 'none')
        // Otherwise a removed person walks back in under a new key with an invite that is still open.
        for (const inv of invites.values()) inv.revoked = true
      }
    }
    valid.add(op)
  }
  return { owner, valid, timeline, current, names, invites, info: genesis.d }
}

function computeView (log) {
  const titles = new Map()
  const tasks = new Map()
  const files = new Map()
  const messages = []
  for (const op of log.ops.filter((o) => !GOVERNANCE.has(o.k) && log.allowed(o)).sort(byOrder)) {
    const { d } = op
    if (op.k === 'msg') messages.push(op)
    else if (op.k === 'title') titles.set(d.m, d.title)
    else if (op.k === 'file') files.set(op.id, op)
    else if (op.k === 'task') {
      tasks.set(op.id, { id: op.id, title: d.title, detail: d.detail, by: op.a, to: d.to, agent: null, status: 'open', notes: [], meant: d.detail })
    } else {
      const task = tasks.get(d.task)
      if (!task) continue
      if (op.k === 'claim') {
        // Two agents claiming at once: the first in the shared order gets it, on every machine.
        if (task.agent || (task.to && task.to !== op.a) || task.status === 'done' || task.status === 'dropped') continue
        Object.assign(task, { to: op.a, agent: d.agent, status: 'doing' })
      } else {
        if (d.to !== undefined) Object.assign(task, { to: d.to, agent: null, meant: d.note ?? '' })
        if (d.status) task.status = d.status
        if (d.status === 'open') task.agent = null
        if (d.note) task.notes.push({ by: op.a, agent: d.agent, text: d.note })
      }
    }
  }
  return { titles, tasks, files, messages }
}
