import fs from 'node:fs'
import path from 'node:path'
import { Store, dataDir } from './store.js'
import { Node } from './node.js'
import { Service } from './service.js'
import { serve } from './ipc.js'
import { Ui } from './ui.js'

// Listening comes first: it is what guarantees only one service uses the data folder.
const dir = dataDir()
const store = new Store(dir)
process.on('uncaughtException', (e) => {
  fs.appendFileSync(path.join(dir, 'service.log'), `${new Date().toISOString()} ${e.stack ?? e}\n`, { mode: 0o600 })
  process.exit(1)
})
const service = new Service(null, stop)
let node = null
let server = null
let ui = null

async function stop () {
  service.stopping = true
  service.usageData?.close()
  service.worker?.close()
  setTimeout(() => process.exit(0), 5000).unref()
  await server?.close()
  await ui?.close()
  await node?.close()
  process.exit(0)
}

const gate = { session: (...args) => service.session(...args), end: (s) => service.end(s), notice: (s) => service.notice(s), call: async (...args) => { await ready; return service.call(...args) }, listen: async (s) => { await ready; return service.listen(s) }, openWindow: async () => { await ready; return (ui ??= new Ui(service)).link() } }
let opened
const ready = new Promise((resolve) => { opened = resolve })
try {
  server = await serve(dir, gate)
} catch (e) {
  if (e.code === 'EADDRINUSE') process.exit(0)
  throw e
}
const bootstrap = process.env.CROSSSESSION_BOOTSTRAP ? JSON.parse(process.env.CROSSSESSION_BOOTSTRAP) : undefined
node = service.node = new Node(store, { bootstrap })
service.startUsage()
opened()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
