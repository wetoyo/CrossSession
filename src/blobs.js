// Files are cut into chunks. A file's id covers its size and every chunk hash, so any member can serve any chunk and
// a changed byte is caught straight away.
import fs from 'node:fs'
import path from 'node:path'
import { hash, hex } from './crypto.js'
import { MAX_FILE } from './log.js'

export const CHUNK = 256 * 1024
const PEER_WINDOW = 8
const chunksIn = (size) => Math.ceil(size / CHUNK)
const rootOf = (size, manifest) => hex(hash('file', size, manifest))

async function readChunk (handle, i, size) {
  const buf = Buffer.alloc(Math.min(CHUNK, size - i * CHUNK))
  let got = 0
  while (got < buf.length) {
    const { bytesRead } = await handle.read(buf, got, buf.length - got, i * CHUNK + got)
    if (!bytesRead) return null
    got += bytesRead
  }
  return buf
}

export class Blobs {
  constructor (dir) {
    this.dir = path.join(dir, 'blobs')
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.active = new Map()
  }

  file (root) { return path.join(this.dir, root) }
  has (root) { return fs.existsSync(this.file(root)) }

  // Keeps its own copy, so members can still fetch it after the original changes or moves.
  async add (source) {
    const tmp = path.join(this.dir, `add-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    try {
      await fs.promises.copyFile(source, tmp, fs.constants.COPYFILE_FICLONE)
      const { size } = await fs.promises.stat(tmp)
      if (size > MAX_FILE) throw new Error('Files can be at most 4 GB.')
      const handle = await fs.promises.open(tmp)
      const hashes = []
      try {
        for (let i = 0; i < chunksIn(size); i++) hashes.push(hash('chunk', await readChunk(handle, i, size)))
      } finally { await handle.close() }
      const manifest = Buffer.concat(hashes)
      const root = rootOf(size, manifest)
      if (!this.has(root)) {
        await fs.promises.writeFile(this.file(root) + '.m', manifest)
        await fs.promises.rename(tmp, this.file(root))
      }
      return { root, size }
    } finally { await fs.promises.rm(tmp, { force: true }) }
  }

  // i = -1 is the list of chunk hashes.
  async read (root, i) {
    if (!this.has(root)) return null
    const { size } = await fs.promises.stat(this.file(root))
    if (i === -1) return fs.promises.readFile(this.file(root) + '.m')
    if (i < 0 || i >= chunksIn(size)) return null
    const handle = await fs.promises.open(this.file(root))
    try { return await readChunk(handle, i, size) } finally { await handle.close() }
  }

  progress (root, size) { return this.active.get(`${root}-${size}`)?.got ?? null }

  // peers(): current [{ key, request(i) -> Promise<Buffer> }]. Resumes a partial download by re-checking what is on disk.
  fetch (root, size, peers) {
    const key = `${root}-${size}` // someone could list a real file with a false size
    let job = this.active.get(key)
    if (job) return job
    job = { got: 0, total: size, error: null, stopped: false }
    job.promise = this._fetch(root, size, peers, job).catch((e) => { job.error = e }).finally(() => this.active.delete(key))
    this.active.set(key, job)
    return job
  }

  async _fetch (root, size, peers, job) {
    if (this.has(root)) return
    const count = chunksIn(size)
    const bad = new Set()
    const candidates = () => peers().filter((p) => !bad.has(p.key))

    let manifest = null
    for (const peer of candidates()) {
      const reply = await peer.request(-1).catch(() => null)
      if (reply?.length === count * 32 && rootOf(size, reply) === root) { manifest = reply; break }
    }
    if (!manifest) throw new Error('Nobody who is online right now has this file. Try again when the sender is connected.')
    const valid = (i, buf) => hash('chunk', buf).equals(manifest.subarray(i * 32, i * 32 + 32))

    const part = this.file(root) + `-${size}.part`
    const handle = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600)
    try {
      const todo = []
      const onDisk = (await handle.stat()).size
      for (let i = 0; i < count; i++) {
        const buf = i * CHUNK < onDisk ? await readChunk(handle, i, size) : null
        if (buf && valid(i, buf)) job.got += buf.length
        else todo.push(i)
      }
      todo.reverse()
      const worker = async (peer) => {
        while (todo.length && !bad.has(peer.key) && !job.stopped) {
          const i = todo.pop()
          const buf = await peer.request(i).catch(() => null)
          if (!buf || !valid(i, buf)) { bad.add(peer.key); todo.push(i); return }
          await handle.write(buf, 0, buf.length, i * CHUNK)
          job.got += buf.length
        }
      }
      while (todo.length && !job.stopped) {
        const now = candidates()
        if (!now.length) throw new Error('The connection to everyone with this file was lost. Ask again to continue where it stopped.')
        await Promise.all(now.flatMap((p) => Array.from({ length: PEER_WINDOW }, () => worker(p))))
      }
      if (job.stopped) throw new Error('Stopped.')
      await handle.truncate(size)
    } finally { await handle.close() }
    await fs.promises.writeFile(this.file(root) + '.m', manifest)
    await fs.promises.rename(part, this.file(root))
  }

  async export (root, dir, name) {
    await fs.promises.mkdir(dir, { recursive: true })
    const { name: base, ext } = path.parse(name)
    for (let i = 0; i < 1000; i++) {
      const target = path.join(dir, i ? `${base} (${i})${ext}` : name)
      try {
        await fs.promises.copyFile(this.file(root), target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      } catch (e) { if (e.code === 'EEXIST') continue; throw e }
      // Same "came from the internet" mark a browser sets, so Windows warns before running it.
      if (process.platform === 'win32') await fs.promises.writeFile(`${target}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {})
      return target
    }
    throw new Error('Too many files with that name in the folder.')
  }

  async close () {
    const jobs = [...this.active.values()]
    for (const job of jobs) job.stopped = true
    await Promise.all(jobs.map((j) => j.promise))
  }
}
