// The only file access an agent gets when it was started by itself. Its own file and command tools are switched off, so
// everything goes through here: two folders, no way out of them, and nothing that would run or reconfigure something later.
import fs from 'node:fs'
import path from 'node:path'
import { cleanText, isSecretFile } from './sanitize.js'

const HIDDEN = new Set(['.git', '.ssh', '.aws', '.gnupg'])
const HANDS_OFF = new Set(['.git', '.claude', '.codex', '.gemini', '.agents', '.agent', '.cursor', '.vscode', '.idea', '.husky', '.github', '.mcp.json', '.envrc', '.npmrc', 'claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.gitattributes', '.gitmodules'])
const SKIP = new Set(['node_modules', '.git'])
const ODD = /[<>:"|?*\u0000-\u001f]|[. ]$|~\d|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i // other spellings Windows accepts for a file
const MAX_READ = 100_000
const MAX_FILE = 1024 * 1024

export const inside = (dir, file) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
export const handsOff = (name) => HANDS_OFF.has(name.toLowerCase())

export class Box {
  // roots: { work: { dir, write }, scratch: { dir, write } }. `keep` is where the old version of a changed file goes.
  constructor (roots, keep) { this.roots = roots; this.keep = keep; this.kept = new Set() }

  resolve (place, name, write = false) {
    const root = this.roots[place]
    if (!root) throw new Error('This project has no work folder yet. Use the scratch folder.')
    if (write && !root.write) throw new Error('The work folder is read only here. Put it in the scratch folder.')
    const dir = fs.realpathSync(root.dir)
    if (path.isAbsolute(name)) throw new Error('Give the path inside the folder, like "src/main.js".')
    const parts = name.split(/[\\/]+/).filter((p) => p && p !== '.')
    for (const part of parts) {
      if (part === '..' || ODD.test(part)) throw new Error('That path is not allowed.')
      if (HIDDEN.has(part.toLowerCase()) || isSecretFile(part) || (write && handsOff(part))) throw new Error('That file is off limits here.')
    }
    const file = path.join(dir, ...parts)
    // A link on the way could lead out, so look at where the part that exists really is.
    let there = file
    while (!fs.existsSync(there) && there !== dir) {
      if (fs.lstatSync(there, { throwIfNoEntry: false })) throw new Error('That path is not allowed.') // a dangling link
      there = path.dirname(there)
    }
    const real = fs.realpathSync(there)
    if (!inside(dir, real)) throw new Error('That path leads out of the folder.')
    for (const part of path.relative(dir, real).split(path.sep)) if (HIDDEN.has(part.toLowerCase()) || (write && handsOff(part))) throw new Error('That file is off limits here.')
    return file
  }

  list (place, name) {
    const dir = this.resolve(place, name)
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !HIDDEN.has(e.name.toLowerCase()) && !isSecretFile(e.name))
    return { files: entries.slice(0, 500).map((e) => e.isDirectory() ? `${e.name}/` : e.name), ...(entries.length > 500 && { more: entries.length - 500 }) }
  }

  text (file) {
    const stat = fs.statSync(file)
    if (!stat.isFile()) throw new Error('That is not a file.')
    if (stat.size > MAX_FILE) throw new Error('That file is too large to open here.')
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes('\0')) throw new Error('That is not a text file.')
    return text
  }

  read (place, name, from = 1) {
    const lines = this.text(this.resolve(place, name)).split('\n')
    const text = lines.slice(from - 1).join('\n')
    const shown = cleanText(text, MAX_READ)
    return { text: shown, lines: lines.length, ...(text.length > MAX_READ && { more: `Cut off. Continue from line ${from + shown.split('\n').length - 1}.` }) }
  }

  write (place, name, text) {
    const file = this.resolve(place, name, true)
    if (Buffer.byteLength(text) > MAX_FILE) throw new Error('That is too large to write here.')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (fs.existsSync(file)) {
      if (!fs.statSync(file).isFile()) throw new Error('That is not a file.')
      if (place === 'work' && !this.kept.has(file)) {
        const copy = path.join(this.keep, path.relative(fs.realpathSync(this.roots.work.dir), file))
        fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 })
        fs.copyFileSync(file, copy)
      }
    }
    this.kept.add(file)
    fs.writeFileSync(file, text)
    return { written: name, bytes: Buffer.byteLength(text) }
  }

  edit (place, name, before, after) {
    const text = this.text(this.resolve(place, name, true))
    // The agent sees plain line ends, so match whichever kind the file has.
    const crlf = text.includes('\r\n')
    const plain = crlf ? text.replaceAll('\r\n', '\n') : text
    const old = before.replaceAll('\r\n', '\n')
    const count = plain.split(old).length - 1
    if (count !== 1) throw new Error(count ? `That text is there ${count} times. Include more around it.` : 'That text is not in the file.')
    const next = plain.replace(old, () => after.replaceAll('\r\n', '\n'))
    return this.write(place, name, crlf ? next.replaceAll('\n', '\r\n') : next)
  }

  search (place, text) {
    const top = this.resolve(place, '')
    const found = []
    const queue = ['']
    for (let seen = 0; queue.length && seen < 5000 && found.length < 100;) {
      const at = queue.shift()
      for (const e of fs.readdirSync(path.join(top, at), { withFileTypes: true })) {
        const name = path.join(at, e.name)
        if (SKIP.has(e.name) || HIDDEN.has(e.name.toLowerCase()) || isSecretFile(e.name) || e.isSymbolicLink()) continue
        if (e.isDirectory()) { queue.push(name); continue }
        seen++
        if (name.toLowerCase().includes(text.toLowerCase())) found.push({ file: name })
        try {
          this.text(path.join(top, name)).split('\n').forEach((line, i) => { if (found.length < 100 && line.includes(text)) found.push({ file: name, line: i + 1, text: cleanText(line.trim(), 200) }) })
        } catch {}
      }
    }
    return { found }
  }
}
