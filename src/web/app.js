// Text from other people only ever goes in as text nodes, never as HTML, and links are not made clickable.
const root = document.getElementById('app')

function el (tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (key in node && key !== 'list') node[key] = value
    else node.setAttribute(key, value)
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false))
  return node
}

// ---- flags: names can be copied, keys can't, so everyone gets a flag made from their key

const COLORS = ['#1d45b5', '#d62b3a', '#f6c81f', '#ffffff', '#16181d']
const PATTERNS = [
  'M0 0h6v12H0z', 'M0 6h12v6H0z', 'M0 0h6v6H0zM6 6h6v6H6z', 'M0 0h12L0 12z', 'M4 4h4v4H4z', 'M4.5 0h3v4.5H12v3H7.5V12h-3V7.5H0v-3h4.5z',
  'M4 0h4v12H4z', 'M0 4h12v4H0z', 'M0 0h2.5L12 9.5V12H9.5L0 2.5zM12 0v2.5L2.5 12H0V9.5L9.5 0z', 'M6 0l6 6-6 6-6-6z', 'M0 0l12 6L0 12z', 'M6 2.5a3.5 3.5 0 1 0 .01 0z',
  'M2 2h8v8H2z', 'M0 0h3v12H0zM6 0h3v12H6z', 'M0 0h12v3H0zM0 6h12v3H0z', 'M0 0h3v3H0zM6 0h3v3H6zM3 3h3v3H3zM9 3h3v3H9zM0 6h3v3H0zM6 6h3v3H6zM3 9h3v3H3zM9 9h3v3H9z'
]
const SVG = 'http://www.w3.org/2000/svg'

// Two flags, one under the other like on a mast: over 90,000 combinations.
function flag (id, small) {
  let rest = BigInt('0x' + id.slice(0, 10))
  const pick = (list) => { const n = BigInt(list.length); const item = list[Number(rest % n)]; rest /= n; return item }
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', small ? '0 0 25 12' : '0 0 12 25')
  svg.setAttribute('class', small ? 'flag small' : 'flag')
  svg.setAttribute('aria-hidden', 'true')
  for (const offset of [0, 13]) {
    const ground = pick(COLORS)
    const figure = pick(COLORS.filter((c) => c !== ground))
    for (const [d, fill] of [['M0 0h12v12H0z', ground], [pick(PATTERNS), figure], ['M.4.4h11.2v11.2H.4z', 'none']]) {
      const path = document.createElementNS(SVG, 'path')
      path.setAttribute('d', d)
      path.setAttribute('fill', fill)
      if (fill === 'none') { path.setAttribute('stroke', '#8393a8'); path.setAttribute('stroke-width', '.8') }
      path.setAttribute('transform', small ? `translate(${offset} 0)` : `translate(0 ${offset})`)
      svg.append(path)
    }
  }
  return svg
}

// The service writes people as "Name (0123456789)".
function person (text) {
  const [, name, id] = text.match(/^([\s\S]*) \(([0-9a-f]{10})\)$/)
  return { name, id, text }
}

// ---- talking to the service

let token = sessionStorage.getItem('token')

class Gone extends Error {}

async function post (path, body, type = 'application/json') {
  let res
  try {
    res = await fetch(path, { method: 'POST', headers: { 'Content-Type': type, Authorization: `Bearer ${token}` }, body: type === 'application/json' ? JSON.stringify(body ?? {}) : body })
  } catch { throw new Gone('CrossSession has stopped') }
  const data = await res.json()
  if (res.status === 401) throw new Gone('This window is signed out')
  if (!res.ok) throw new Error(data.error)
  return data
}
const api = (method, params) => post(`/api/${method}`, params)

// ---- state

const state = { status: null, group: null, tab: 'chat', members: [], tasks: [], files: [], messages: [], earlier: 0, limit: 50, seen: new Map(), all: false, ended: false }
const current = () => state.status.groups.find((g) => g.id === state.group)
const can = (role) => ['reader', 'member', 'admin', 'owner'].indexOf(current().access) >= ['reader', 'member', 'admin', 'owner'].indexOf(role)

function end (title) {
  if (state.ended) return
  state.ended = true
  sessionStorage.removeItem('token')
  document.querySelector('dialog')?.remove()
  root.replaceChildren(el('div', { className: 'start' }, el('div', { className: 'empty' },
    el('h2', {}, title), el('p', {}, 'Open CrossSession again to continue. You can close this tab.'))))
}

let toastTimer
function toast (text) {
  document.querySelector('.toast')?.remove()
  document.body.append(el('div', { className: 'toast', role: 'status' }, text))
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => document.querySelector('.toast')?.remove(), 5000)
}

async function attempt (fn, done) {
  try {
    const result = await fn()
    if (done) toast(done)
    await refresh()
    return result
  } catch (e) { e instanceof Gone ? end(e.message) : toast(e.message) }
}

let drawn = ''
let refreshing = null
let again = false
function refresh () {
  if (refreshing) { again = true; return refreshing }
  refreshing = load().finally(() => {
    refreshing = null
    if (again) { again = false; return refresh() }
  })
  return refreshing
}

async function load () {
  state.status = await api('status')
  const { groups } = state.status
  for (const g of groups) if (!state.seen.has(g.id)) state.seen.set(g.id, g.messages)
  if (!groups.some((g) => g.id === state.group)) state.group = groups[0]?.id ?? null
  const group = state.group
  if (group && !current().access.startsWith('waiting')) {
    const [members, tasks, files, history] = await Promise.all([
      api('members', { group }), api('tasks', { group, all: state.all }), api('files', { group }), api('history', { group, limit: state.limit })
    ])
    if (group !== state.group) { again = true; return }
    Object.assign(state, { members: members.members, tasks: tasks.tasks, files: files.files, messages: history.messages, earlier: history.earlier })
    state.seen.set(group, current().messages)
  }
  // Redrawing moves keyboard focus, so only do it when something is different.
  const now = JSON.stringify([state, [...state.seen]])
  if (now !== drawn) render()
  drawn = now
}

async function follow () {
  let version = 0
  while (!state.ended) {
    ({ version } = await post('/wait', { version }))
    await refresh()
  }
}

// ---- dialogs

function ask ({ title, text, fields = [], action, danger, run }) {
  const error = el('p', { className: 'error', role: 'alert', hidden: true })
  const submit = el('button', { className: danger ? 'danger' : 'main' }, action)
  const inputs = fields.map(({ label, name, options, big, help, value = '', ...rest }) => {
    const input = options
      ? el('select', { name }, options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)))
      : el(big ? 'textarea' : 'input', { name, value, autocomplete: 'off', ...rest })
    if (!help) return el('label', {}, label, input)
    const note = el('span', { className: 'small soft' }, help(input.value))
    input.addEventListener('change', () => { note.textContent = help(input.value) })
    return el('label', {}, label, input, note)
  })
  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault()
      submit.disabled = true
      error.hidden = true
      try {
        const next = await run(Object.fromEntries(new FormData(form)))
        box.close()
        await refresh()
        if (typeof next === 'function') next()
        else if (typeof next === 'string') toast(next)
      } catch (err) {
        if (err instanceof Gone) return end(err.message)
        error.textContent = err.message
        error.hidden = false
        submit.disabled = false
      }
    }
  }, el('h2', {}, title), text && el('p', {}, text), inputs, error,
  el('div', { className: 'row' }, el('button', { type: 'button', onclick: () => box.close() }, 'Cancel'), submit))
  const box = el('dialog', { onclose: () => box.remove() }, form)
  document.body.append(box)
  box.showModal()
}

const newGroup = () => ask({
  title: 'New group', action: 'Create group',
  fields: [{ label: 'Name', name: 'name', required: true, maxLength: 80 }, { label: 'What it is for (optional)', name: 'about', maxLength: 500 }],
  run: async (d) => { state.group = (await api('group_create', d)).id }
})

const joinGroup = () => ask({
  title: 'Join a group', action: 'Join group',
  fields: [{ label: 'Invite code', name: 'code', big: true, required: true, spellcheck: false }],
  run: async (d) => {
    const r = await api('group_join', d)
    state.group = r.id
    return r.status ?? `Joined ${r.group}`
  }
})

const rename = () => ask({
  title: 'Your name', text: 'Groups you create or join from now on will see this name.', action: 'Save name',
  fields: [{ label: 'Name', name: 'name', required: true, maxLength: 40, value: state.status.name }],
  run: async (d) => { await api('set_name', d); return 'Name saved' }
})

const invite = () => ask({
  title: `Invite to ${current().name}`, action: 'Create invite',
  fields: [
    { label: 'They can', name: 'access', value: 'member', options: [['member', 'Read, post and work on tasks'], ['reader', 'Only read']] },
    { label: 'People who can use it', name: 'uses', type: 'number', min: 1, max: 1000, value: '1', required: true },
    { label: 'Works for', name: 'hours', value: '72', options: [['1', '1 hour'], ['24', '1 day'], ['72', '3 days'], ['720', '30 days']] }
  ],
  run: async (d) => {
    const { code } = await api('group_invite', { group: state.group, access: d.access, uses: Number(d.uses), hours: Number(d.hours) })
    return () => showCode(code)
  }
})

function showCode (code) {
  const box = el('dialog', { onclose: () => box.remove() },
    el('form', { method: 'dialog' }, el('h2', {}, 'Invite code'), el('p', {}, 'Send it privately. Anyone who has it can join while you or another admin is online.'),
      el('p', { className: 'code' }, code),
      el('div', { className: 'row' }, el('button', {}, 'Close'), el('button', {
        type: 'button', className: 'main', onclick: async (e) => { await navigator.clipboard.writeText(code); e.target.textContent = 'Copied' }
      }, 'Copy code'))))
  document.body.append(box)
  box.showModal()
}

const cancelInvites = () => ask({
  title: 'Cancel all open invites?', text: 'Codes that have not been used yet stop working.', action: 'Cancel invites', danger: true,
  run: async () => { const { cancelled } = await api('invites_revoke', { group: state.group }); return `${cancelled} ${cancelled === 1 ? 'invite' : 'invites'} cancelled` }
})

const leave = () => ask({
  title: `Leave ${current().name}?`, text: 'You need a new invite to come back.', action: 'Leave group', danger: true,
  run: async () => { await api('group_leave', { group: state.group }) }
})

const stop = () => ask({
  title: 'Stop CrossSession?', text: 'You and your agents go offline in every group until it is used again.', action: 'Stop CrossSession', danger: true,
  run: async () => { await api('service_stop'); end('CrossSession has stopped') }
})

const everyone = () => state.members.map((m) => [m.member, m.you ? `${person(m.member).name} (you)` : m.member])

const owner = (m) => m.you ? 'Your' : `${person(m.member).name}'s`
const agentsOf = () => state.members.flatMap((m) => m.agents.map((a) => [`${m.member}/${a.agent}`, `${owner(m)} ${a.agent}`]))

const newTask = () => ask({
  title: 'New task', action: 'Add task',
  fields: [
    { label: 'Task', name: 'title', required: true, maxLength: 200 }, { label: 'Details (optional)', name: 'detail', big: true, maxLength: 16000 },
    { label: 'For', name: 'to', options: [['', 'Whoever claims it'], ...everyone(), ...agentsOf()] }
  ],
  run: async (d) => { await api('task_add', { group: state.group, title: d.title, detail: d.detail, ...(d.to && { assign_to: d.to }) }) }
})

const ACCESS = {
  read: ['Read the work folder', 'They can only write in the scratch folder. No commands.'],
  folders: ['Change files in both folders', 'They can\'t open anything else on this PC. No commands, so no tests.'],
  full: ['Work like a normal session', 'Commands, tests and the web, without asking you. Anyone in this group could then get at anything on this PC, so only pick this with people you trust.']
}

async function project () {
  const now = await attempt(() => post('/project-now', { group: state.group }))
  if (!now) return
  const next = now.proposed ?? {}
  ask({
    title: 'Project', action: 'Save',
    text: 'All agents here are told these folders. Everyone in the group can get at what is in them.',
    fields: [
      { label: 'Work folder', name: 'folder', value: next.folder ?? now.folder ?? '', placeholder: 'D:\\Projects\\site', maxLength: 1000, spellcheck: false },
      { label: 'Scratch folder, for tests and drafts', name: 'scratch', value: next.scratch ?? now.scratch ?? '', placeholder: 'Leave empty to use one made for you', maxLength: 1000, spellcheck: false },
      { label: 'When someone here asks one of your agents', name: 'start', value: now.start === false || now.start === undefined ? (now.folder || now.scratch ? 'no' : 'yes') : 'yes', options: [['yes', 'Start it if it is closed'], ['no', 'Only if I have it open']] },
      { label: 'Agents that start by themselves can', name: 'access', value: now.access ?? 'folders', options: Object.entries(ACCESS).map(([k, [t]]) => [k, t]), help: (v) => ACCESS[v][1] },
      { label: 'Agents that may start', name: 'agents', value: now.agents ?? 'all', options: [['all', now.installed.length ? `All (${now.installed.join(', ')})` : 'None found on this PC'], ...now.installed.map((a) => [a, `Only ${a}`])] },
      { label: 'At most', name: 'perDay', value: String(now.perDay ?? 50), options: [...new Set([10, 25, 50, 100, 200, now.perDay ?? 50])].sort((a, b) => a - b).map((n) => [String(n), `${n} starts a day`]) },
      { label: 'Keep for me', name: 'floor', value: String(now.floor ?? 50), options: [['10', '10% of my usage'], ['25', '25% of my usage'], ['50', '50% of my usage'], ['75', '75% of my usage']] }
    ],
    run: async (d) => {
      await post('/project', { group: state.group, folder: d.folder.trim(), scratch: d.scratch.trim(), start: d.start === 'yes', access: d.access, agents: d.agents, perDay: Number(d.perDay), floor: Number(d.floor) })
      return 'Project saved'
    }
  })
}

const askAgent = (to, name, text = '') => ask({
  title: `Ask ${name}`, action: 'Ask',
  fields: [{ label: 'Message', name: 'text', big: true, required: true, maxLength: 16000, value: text }],
  run: async (d) => { await api('send', { group: state.group, text: d.text, to: [to] }); return `Asked ${name}` }
})

const editTask = (task) => ask({
  title: task.title, action: 'Save task',
  fields: [
    { label: 'Status', name: 'status', value: task.status, options: [['open', 'Open'], ['doing', 'Doing'], ['blocked', 'Blocked'], ['done', 'Done'], ['dropped', 'Dropped']] },
    { label: 'For', name: 'to', value: task.assigned_to ?? '', options: [...(task.assigned_to ? [] : [['', 'Whoever claims it']]), ...everyone()] },
    { label: 'Note (optional)', name: 'note', big: true, maxLength: 4000 }
  ],
  run: async (d) => {
    const change = {
      ...(d.status !== task.status && { status: d.status }), ...(d.to && d.to !== task.assigned_to && { assign_to: d.to }), ...(d.note.trim() && { note: d.note })
    }
    if (Object.keys(change).length) await api('task_update', { group: state.group, task: task.id, ...change })
  }
})

function editPerson (m) {
  const mine = current().access
  const canAccess = m.access !== 'owner' && !m.you && (mine === 'owner' || (mine === 'admin' && m.access !== 'admin'))
  ask({
    title: person(m.member).name, action: 'Save',
    fields: [
      { label: 'Role in the work', name: 'role', value: m.role ?? '', maxLength: 80, placeholder: 'For example: reviewer' },
      ...(canAccess ? [{ label: 'Access', name: 'access', value: m.access, options: [['reader', 'Reader: only read'], ['member', 'Member: post, share, tasks'], ...(mine === 'owner' ? [['admin', 'Admin: also manage people']] : [])] }] : [])
    ],
    run: async (d) => {
      if (d.role !== (m.role ?? '')) await api('assign_role', { group: state.group, member: m.member, role: d.role })
      if (canAccess && d.access !== m.access) await api('set_access', { group: state.group, member: m.member, access: d.access })
    }
  })
}

const removePerson = (m) => ask({
  title: `Remove ${person(m.member).name}?`, text: 'They stop getting anything new, and open invites are cancelled. They keep what they already received.', action: 'Remove', danger: true,
  run: async () => { await api('member_remove', { group: state.group, member: m.member }) }
})

// ---- files

async function upload (files) {
  const group = state.group
  for (const file of files) {
    toast(`Sharing ${file.name}`)
    await attempt(() => post(`/upload?${new URLSearchParams({ group, name: file.name })}`, file, 'application/octet-stream'), `Shared ${file.name}`)
  }
}

async function download (file) {
  const group = state.group
  const poll = setInterval(() => refresh().catch(() => {}), 1000)
  await attempt(async () => {
    while (!(await api('file_get', { group, file: file.id })).saved);
  }, `Downloaded ${file.name}`)
  clearInterval(poll)
}

const size = (n) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`

// ---- drawing

const picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => { upload([...picker.files]); picker.value = '' } })
document.body.append(picker)

// Kept between redraws so typing and the cursor are never lost.
const draft = el('textarea', {
  rows: 1, maxLength: 16000, 'aria-label': 'Message',
  onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendDraft() } }
})
const log = el('div', { className: 'log', tabIndex: 0, 'aria-label': 'Messages' })
const drop = el('div', { className: 'drop', hidden: true }, 'Drop to share with the group')
const compose = el('form', { className: 'compose', onsubmit: (e) => { e.preventDefault(); sendDraft() } },
  draft, el('button', { className: 'main' }, 'Send'))
const chat = el('div', { className: 'chat' }, log, compose)
const feed = el('div', { className: 'log', tabIndex: 0, 'aria-label': 'What agents say to each other' })
const board = el('div', { className: 'board' })
const talk = el('main', { className: 'talk' }, board, el('h3', { className: 'feedhead' }, 'Between agents'), feed, drop)

let sending = false
async function sendDraft () {
  const text = draft.value
  if (!text.trim() || sending) return
  sending = true
  if (await attempt(() => api('send', { group: state.group, text }))) {
    if (draft.value === text) draft.value = ''
    log.scrollTop = log.scrollHeight
  }
  sending = false
}

addEventListener('dragover', (e) => { e.preventDefault(); drop.hidden = !(state.group && can('member') && e.dataTransfer.types.includes('Files')) })
addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.hidden = true })
addEventListener('drop', (e) => { e.preventDefault(); if (!drop.hidden) upload([...e.dataTransfer.files]); drop.hidden = true })

// People talk in the chat. What agents say, and what is said to them, is shown apart.
const isChat = (m) => /^person(-|$)/.test(m.agent) && !m.for_agents
const bare = (text) => text.replace(/^(\s*@[a-z0-9-]+[:,]?(\s+|$))+/, '') // who it is for is shown next to it
const nameOf = (m) => `${person(m.from).name}${/^person(-|$)/.test(m.agent) ? '' : `'s ${m.agent}`}`

const shown = new Map()
function drawLog (box, messages, empty) {
  const key = JSON.stringify([state.group, messages, state.earlier])
  const before = shown.get(box)
  if (before?.key === key) return
  const other = before?.group !== state.group
  const bottom = other || box.scrollHeight - box.scrollTop - box.clientHeight < 60
  const fromEnd = box.scrollHeight - box.scrollTop
  shown.set(box, { group: state.group, key })
  let last = null
  box.replaceChildren(...[
    state.earlier > 0 && state.limit < 200 && el('button', { className: 'plain', onclick: () => { state.limit = 200; attempt(() => {}) } }, 'Show earlier messages'),
    !messages.length && el('div', { className: 'empty' }, empty),
    ...messages.map((m) => {
      const who = person(m.from)
      const same = last && last.from === m.from && last.agent === m.agent && Date.parse(m.time) - Date.parse(last.time) < 300_000 && String(last.to) === String(m.to)
      last = m
      const time = new Date(m.time)
      const target = m.to?.map((t, i) => m.for_agents ? `${person(t).name}'s ${m.for_agents[i] ?? m.for_agents[0]}` : person(t).name).join(', ')
      return el('article', { className: `msg${same ? ' next' : ''}` },
        same ? null : flag(who.id),
        same ? null : el('header', {}, el('b', { title: who.id }, nameOf(m)), target && el('span', { className: 'small soft' }, `to ${target}`),
          el('time', { className: 'small soft', dateTime: m.time, title: time.toLocaleString() }, time.toLocaleString([], { hour: '2-digit', minute: '2-digit', ...(time.toDateString() !== new Date().toDateString() && { month: 'short', day: 'numeric' }) }))),
        el('div', { className: 'body' }, el('p', {}, m.for_agents ? bare(m.text) : m.text)))
    })
  ].filter(Boolean))
  box.scrollTop = bottom ? box.scrollHeight : box.scrollHeight - fromEnd
}

const STATE = { working: 'Working', waiting: 'Waiting', blocked: 'Stuck', open: 'Open', ready: 'Closed' }
const STATE_TEXT = { open: 'Hasn\'t said what it is doing', ready: 'Starts when asked' }

function since (time) {
  const min = Math.floor((Date.now() - Date.parse(time)) / 60_000)
  return min < 1 ? 'just now' : min < 60 ? `${min} min` : min < 1440 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} d`
}

function drawBoard () {
  const g = current()
  const setup = can('member') && (g.proposed
    ? ['An agent suggests a different folder', 'Check it, then save.', 'Check folder']
    : !g.agents_start_by_themselves && !g.work_folder && ['Set up this project on your PC', 'Pick its folder, and whether your agents may start when someone here asks them.', 'Set up project'])
  board.replaceChildren(...[
    setup && el('section', { className: 'setup' }, el('div', {}, el('h3', {}, setup[0]), el('p', {}, setup[1])), el('button', { className: 'main', onclick: project }, setup[2])),
    ...state.members.filter((m) => m.access !== 'reader').map((m) => {
      const who = person(m.member)
      const here = m.you || m.online
      return el('section', { className: `crew${here ? '' : ' away'}` },
        el('header', {}, flag(who.id, true), el('h3', {}, m.you ? `${who.name} (you)` : who.name), el('span', { className: 'small soft' }, [m.role, here ? null : 'offline'].filter(Boolean).join(', '))),
        !m.agents.length && el('p', { className: 'soft small none' }, !here ? 'Their agents show up when they are online.' : m.you ? 'None of your agents is in this project yet.' : `${who.name} has no agent open here, and hasn't allowed theirs to start.`),
        m.agents.map((a) => el('div', { className: `agent ${a.state}` },
          el('b', {}, a.agent), el('span', { className: `status ${a.state}` }, STATE[a.state]),
          el('p', { className: a.doing ? '' : 'soft' }, a.doing || STATE_TEXT[a.state] || ''),
          el('span', { className: 'small soft' }, a.state === 'ready' || a.state === 'open' ? '' : since(a.since)),
          can('member') && here && el('button', { className: 'small', 'aria-label': `Ask ${owner(m)} ${a.agent}`, onclick: () => askAgent(`${m.member}/${a.agent}`, `${m.you ? 'your' : owner(m)} ${a.agent}`, 'What are you working on, and how far along are you?') }, 'Ask'))))
    })
  ].filter(Boolean))
}

function people () {
  return [
    can('admin') && el('div', { className: 'row' }, el('button', { className: 'main', onclick: invite }, 'Invite'), el('button', { className: 'plain', onclick: cancelInvites }, 'Cancel open invites')),
    ...state.members.map((m) => {
      const who = person(m.member)
      const mine = current().access
      const removable = !m.you && m.access !== 'owner' && (mine === 'owner' || (mine === 'admin' && m.access !== 'admin'))
      return el('div', { className: `item person${m.you || m.online ? '' : ' away'}` }, flag(who.id), el('div', {},
        el('h3', {}, m.you ? `${who.name} (you)` : who.name),
        el('p', { className: 'small' }, m.role ? `${m.role} (${m.access})` : m.access[0].toUpperCase() + m.access.slice(1)),
        el('p', { className: 'small soft' }, `${m.you || m.online ? 'Online' : 'Offline'}, key ${who.id}`),
        el('div', { className: 'row' },
          can('member') && el('button', { className: 'plain small', onclick: () => editPerson(m) }, m.you || !removable ? 'Set role' : 'Role and access'),
          removable && el('button', { className: 'plain small danger', onclick: () => removePerson(m) }, 'Remove'))))
    }),
    current().access !== 'owner' && el('button', { className: 'plain danger', onclick: leave }, 'Leave group')
  ]
}

const parts = () => state.tasks.filter((t) => !t.title.startsWith('Goal: '))

function tasks () {
  return [
    el('div', { className: 'row' }, can('member') && el('button', { className: 'main', onclick: newTask }, 'New task'),
      el('label', { className: 'small' }, el('input', { type: 'checkbox', checked: state.all, onchange: (e) => { state.all = e.target.checked; attempt(() => {}) } }), ' Show finished')),
    !parts().length && el('p', { className: 'soft' }, 'No open tasks. Agents add the parts of the work here and claim them, so nothing is done twice.'),
    ...parts().map((t) => {
      const who = t.assigned_to && person(t.assigned_to)
      return el('div', { className: 'item' },
        el('div', { className: 'row' }, el('span', { className: `status ${t.status}` }, t.status[0].toUpperCase() + t.status.slice(1)),
          who && flag(who.id, true), el('span', { className: 'small grow' }, who ? `${who.name}${t.agent && !/^person(-|$)/.test(t.agent) ? `, ${t.agent}` : ''}` : 'Not claimed', !t.agent && t.for_agents ? `, for ${t.for_agents.join(', ')}` : ''),
          can('member') && el('button', { className: 'plain small', onclick: () => editTask(t) }, 'Edit')),
        el('h3', {}, t.title),
        t.detail && bare(t.detail) && el('p', { className: 'small' }, bare(t.detail)),
        t.notes?.map((n) => el('p', { className: 'small soft' }, `${person(n.by).name}: ${bare(n.text)}`)))
    })
  ]
}

function files () {
  return [
    el('div', { className: 'row' }, can('member') && el('button', { className: 'main', onclick: () => picker.click() }, 'Share a file'),
      el('button', { className: 'plain', onclick: () => attempt(() => post('/show-downloads', { group: state.group })) }, 'Open downloads folder')),
    !state.files.length && el('p', { className: 'soft' }, can('member') ? 'Nothing shared yet. Drop files anywhere in this window.' : 'Nothing shared yet.'),
    ...[...state.files].reverse().map((f) => {
      const who = person(f.from)
      const mine = who.id === state.status.id
      return el('div', { className: 'item' }, el('h3', {}, f.name),
        f.note && el('p', { className: 'small' }, f.note),
        el('div', { className: 'row' }, flag(who.id, true), el('span', { className: 'small soft grow' }, `${who.name}, ${size(f.bytes)}`),
          f.downloading === undefined && !mine && el('button', { onclick: () => download(f) }, f.downloaded ? 'Save again' : 'Download')),
        f.downloading !== undefined && el('progress', { max: f.bytes || 1, value: f.downloading, 'aria-label': 'Download progress' }))
    })
  ]
}

function bar (percent) {
  const fill = el('span')
  fill.style.width = `${percent}%`
  return el('div', { className: `bar${percent <= 10 ? ' low' : percent <= 30 ? ' some' : ''}`, 'aria-hidden': 'true' }, fill)
}

function autoStart (box) {
  if (!box.checked) return attempt(() => post('/auto-start', { on: false }), 'Automatic starting is off')
  box.checked = false
  ask({
    title: 'Let another agent finish the work?', action: 'Turn on',
    text: 'When one of your agents is low on usage and hands off your own work, another one starts by itself to finish it. It uses its own usage and edits files in that project folder without asking you. Codex can read files elsewhere on this PC, and Antigravity can also change them.',
    run: async () => { await post('/auto-start', { on: true }) }
  })
}

function usage ({ usage: agents, starts_idle_agents: on, started_agents: started = [] }) {
  return el('section', { className: 'usage', 'aria-label': 'Your agents' }, agents.length > 0 && el('h3', {}, 'Usage left'),
    started.map((s) => el('div', { className: 'started small' }, el('span', {}, `${s.agent} started by itself: ${s.doing}`), el('button', { className: 'small danger', onclick: () => attempt(() => post('/stop-agent', { agent: s.agent }), `Stopping ${s.agent}`) }, `Stop ${s.agent}`))),
    agents.map((a) => el('div', {}, el('b', { className: a.low ? 'error' : '' }, a.low ? `${a.agent}, low` : a.agent),
      a.limits.map((l) => {
        const resets = new Date(l.resets)
        const text = `Resets ${resets.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
        return el('div', { className: 'limit small', title: text }, el('span', {}, l.limit), bar(l.percent_left), el('span', {}, `${l.percent_left}%`))
      }))),
    el('label', { className: 'small auto' }, el('input', { type: 'checkbox', checked: on, onchange: (e) => autoStart(e.target) }), 'When one runs low, start another to finish its work'))
}

function render () {
  if (state.ended) return
  const { status } = state
  if (!status.groups.length) {
    root.replaceChildren(el('div', { className: 'start' }, el('div', { className: 'empty' }, flag(status.id),
      el('h2', {}, 'Start a group, or join one'),
      el('p', {}, 'Each group is one project. Connect with the others, tell your agent what you want to make, and the agents sort out the rest.'),
      el('div', { className: 'row' }, el('button', { className: 'main', onclick: newGroup }, 'New group'), el('button', { onclick: joinGroup }, 'Join with a code')),
      el('p', { className: 'small soft' }, `Others will see you as ${status.name}, with this flag.`),
      el('div', { className: 'row' }, el('button', { className: 'plain', onclick: rename }, 'Change name'), el('button', { className: 'plain danger', onclick: stop }, 'Stop CrossSession')))))
    return
  }
  const group = current()
  const waiting = group.access.startsWith('waiting')
  const typing = document.activeElement === draft
  const panelTop = document.querySelector('.panel')?.scrollTop
  const tops = [log.scrollTop, feed.scrollTop, board.scrollTop]
  const side = document.createDocumentFragment()
  const tabs = { talk: 'Agents', chat: 'Chat', tasks: `Tasks ${parts().length || ''}`, files: `Files ${state.files.length || ''}`, people: `People ${state.members.length}` }
  if (!waiting) {
    side.append(el('aside', { className: 'side' },
      el('div', { className: 'tabs', role: 'tablist' }, Object.entries(tabs).map(([key, label]) => el('button', {
        role: 'tab', className: key === 'talk' ? 'talktab' : '', 'aria-selected': String(state.tab === key), onclick: () => { state.tab = key; render(); document.querySelector('.panel')?.scrollTo(0, 0) }
      }, label.trim()))),
      state.tab === 'chat' || state.tab === 'talk' ? chat : el('div', { className: 'panel', role: 'tabpanel' }, { people, tasks, files }[state.tab]())))
    draft.placeholder = 'Message everyone'
    compose.hidden = !can('member')
  }
  root.replaceChildren(el('div', { className: `shell${state.tab !== 'talk' ? ' panel-open' : ''}` },
    el('nav', { className: 'groups', 'aria-label': 'Groups' }, el('h1', {}, 'CrossSession'),
      status.groups.map((g) => {
        const fresh = g.messages - (state.seen.get(g.id) ?? 0)
        return el('button', { className: 'group', 'aria-current': String(g.id === group.id), onclick: () => { state.group = g.id; state.limit = 50; attempt(() => {}) } },
          el('span', {}, g.name), g.id !== group.id && fresh > 0 && el('span', { className: 'new', 'aria-label': `${fresh} new` }, String(fresh)))
      }),
      el('button', { className: 'plain', onclick: newGroup }, 'New group'), el('button', { className: 'plain', onclick: joinGroup }, 'Join a group'),
      usage(status),
      el('div', { className: 'foot' },
        el('button', { className: 'me', onclick: rename, title: 'Change your name' }, flag(status.id), el('div', {}, el('b', {}, status.name), el('span', { className: 'small soft' }, 'Change name'))),
        el('button', { className: 'plain danger', onclick: stop }, 'Stop'))),
    el('header', { className: 'head' }, el('div', {}, el('h2', {}, group.name),
      (group.goal || group.about) && el('p', { className: group.goal ? '' : 'soft' }, group.goal ? `Goal: ${group.goal}` : group.about),
      group.work_folder && el('p', { className: 'small soft' }, `Work folder ${group.work_folder}`),
      group.notice && !waiting && el('p', { className: 'error' }, group.notice),
      group.warning && el('p', { className: 'error' }, group.warning)),
    !waiting && can('member') && el('button', { onclick: project }, 'Project')),
    waiting
      ? el('main', { className: 'talk' }, el('div', { className: 'empty' }, el('h2', {}, group.notice ? 'You were not let in' : 'Waiting to be let in'),
        el('p', {}, group.notice ?? 'This finishes by itself when an admin of the group is online.'), el('button', { onclick: leave }, 'Give up')))
      : talk,
    side))
  if (!waiting) {
    drawBoard();
    [log.scrollTop, feed.scrollTop, board.scrollTop] = tops
    drawLog(log, state.messages.filter(isChat), el('p', {}, 'Talk to the people here. Agents don\'t act on this chat: use Ask next to an agent for that.'))
    drawLog(feed, state.messages.filter((m) => !isChat(m)), el('div', { className: 'howto' }, el('p', {}, 'Nothing yet. Tell your agent what to work on, for example:'), el('p', { className: 'say' }, `Work with ${state.members.find((m) => !m.you) ? person(state.members.find((m) => !m.you).member).name : 'the others'} in CrossSession on ...`)))
    if (typing) draft.focus()
    if (panelTop) document.querySelector('.panel').scrollTop = panelTop
  }
}

// ---- start

async function begin () {
  const code = location.hash.slice(1)
  if (code) {
    history.replaceState(null, '', '/')
    token = (await post('/login', { code })).token
    sessionStorage.setItem('token', token)
  }
  if (!token) return end('This window is signed out')
  if (innerWidth <= 960) state.tab = 'talk'
  await refresh()
  await follow()
}
begin().catch((e) => { e instanceof Gone ? end(e.message) : (console.error(e), end('Something went wrong')) })
