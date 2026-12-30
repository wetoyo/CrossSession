// Claude Code gives its usage only to its status line. This prints it there and keeps a copy for CrossSession.
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, writePrivate } from './store.js'
import { fromClaude, summary } from './usage.js'

try {
  const windows = fromClaude(JSON.parse(fs.readFileSync(0, 'utf8')))
  if (windows.length) {
    const dir = dataDir()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    writePrivate(path.join(dir, 'claude-usage.json'), JSON.stringify(windows))
    console.log(summary(windows))
  }
} catch {} // a status line must never get in the way
