import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, keyPair, hex, unhex } from './crypto.js'
import { Log, openOp } from './log.js'

export const dataDir = () => path.resolve(process.env.CROSSSESSION_HOME || path.join(os.homedir(), '.crosssession'))

export function writePrivate (file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600, flush: true })
  fs.renameSync(tmp, file)
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }

export class Store {
  constructor (dir = dataDir()) {
    this.dir = dir
    this.groupsDir = path.join(dir, 'groups')
    fs.mkdirSync(this.groupsDir, { recursive: true, mode: 0o700 })
  }

  // The seed is this person's identity in every group. A damaged file throws rather than silently making a new one.
  identity (defaultName) {
    const file = path.join(this.dir, 'identity.json')
    let saved = readJson(file)
    if (!saved) {
      saved = { name: defaultName, seed: hex(randomBytes(32)) }
      writePrivate(file, JSON.stringify(saved))
    }
    if (!/^[0-9a-f]{64}$/.test(saved.seed)) throw new Error(`${file} is damaged`)
    return { name: saved.name, keyPair: keyPair(unhex(saved.seed)) }
  }

  setName (name) {
    const file = path.join(this.dir, 'identity.json')
    writePrivate(file, JSON.stringify({ ...readJson(file), name }))
  }

  groups () {
    return fs.readdirSync(this.groupsDir).filter((n) => /^[0-9a-f]{64}$/.test(n))
      .map((id) => ({ id, meta: readJson(path.join(this.groupsDir, id, 'meta.json')) })).filter((g) => g.meta)
  }

  saveMeta (id, meta) {
    fs.mkdirSync(path.join(this.groupsDir, id), { recursive: true, mode: 0o700 })
    writePrivate(path.join(this.groupsDir, id, 'meta.json'), JSON.stringify(meta))
  }

  deleteGroup (id) { fs.rmSync(path.join(this.groupsDir, id), { recursive: true, force: true }) }

  loadLog (id) {
    const log = new Log(id)
    const file = path.join(this.groupsDir, id, 'ops.jsonl')
    if (!fs.existsSync(file)) return log
    const buf = fs.readFileSync(file)
    let start = 0
    // A crash can leave half a line at the end; keep everything before it.
    for (let end; (end = buf.indexOf(10, start)) !== -1; start = end + 1) {
      try {
        if (log.add(openOp(JSON.parse(buf.toString('utf8', start, end)), { trusted: true })) !== 'ok') break
      } catch { break }
    }
    if (start < buf.length) {
      fs.copyFileSync(file, `${file}.damaged`)
      fs.truncateSync(file, start)
    }
    return log
  }

  // Flushed before anything is sent: reusing one of our own sequence numbers after a crash would fork our chain.
  append (id, ops, { flush = false } = {}) {
    if (!ops.length) return
    fs.appendFileSync(path.join(this.groupsDir, id, 'ops.jsonl'), ops.map((o) => JSON.stringify(o.wire) + '\n').join(''), { mode: 0o600, flush })
  }
}
