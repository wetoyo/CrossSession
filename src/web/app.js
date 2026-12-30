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

const state = { status: null, group: null, tab: 'people', members: [], tasks: [], files: [], messages: [], earlier: 0, limit: 50, seen: new Map(), all: false, ended: false }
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
  const inputs = fields.map(({ label, name, options, big, value = '', ...rest }) => {
    const input = options
      ? el('select', { name }, options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)))
      : el(big ? 'textarea' : 'input', { name, value, autocomplete: 'off', ...rest })
    return el('label', {}, label, input)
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

// People, then each agent that is running.
const receivers = () => state.members.flatMap((m) => [
  ...(m.you ? [] : [[m.member, person(m.member).name]]),
  ...[...new Set([...m.agents, ...m.ready])].map((a) => [`${m.member}/${a}`, m.you ? `Your ${a}` : `${person(m.member).name}'s ${a}`])
])

const newTask = () => ask({
  title: 'New task', action: 'Add task',
  fields: [
    { label: 'Task', name: 'title', required: true, maxLength: 200 }, { label: 'Details (optional)', name: 'detail', big: true, maxLength: 16000 },
    { label: 'For', name: 'to', options: [['', 'Whoever claims it'], ...everyone(), ...receivers().filter(([v]) => v.includes('/'))] }
  ],
  run: async (d) => { await api('task_add', { group: state.group, title: d.title, detail: d.detail, ...(d.to && { assign_to: d.to }) }) }
})

async function startSettings () {
  const now = await attempt(() => post('/auto-start-config', { group: state.group }))
  if (!now) return
  ask({
    title: 'Start my agents for tasks', action: 'Save',
    text: 'An agent starts by itself when a task here is given to you or to it, then closes when it is done.\n\nYour own tasks: any of your agents. They edit without asking and aren\'t locked to the folder.\n\nOther people\'s tasks: only Claude, locked to the folder and unable to run commands. Check what it changed before you run it.',
    fields: [
      { label: 'Start for', name: 'who', value: now.who ?? 'nobody', options: [['nobody', 'Nothing'], ['me', 'My own tasks'], ['members', 'Tasks from everyone in the group']] },
      { label: 'Folder they work in', name: 'folder', value: now.folder ?? '', placeholder: 'D:\\Projects\\site', maxLength: 1000, spellcheck: false },
      { label: 'For other people, at most', name: 'per_day', value: String(now.perDay ?? 10), options: [['3', '3 tasks a day'], ['10', '10 tasks a day'], ['30', '30 tasks a day'], ['100', '100 tasks a day']] },
      { label: 'For other people, keep for me', name: 'floor', value: String(now.floor ?? 50), options: [['10', '10% of my usage'], ['25', '25% of my usage'], ['50', '50% of my usage'], ['75', '75% of my usage']] }
    ],
    run: async (d) => {
      await post('/auto-start-group', { group: state.group, who: d.who, folder: d.folder.trim(), per_day: Number(d.per_day), floor: Number(d.floor) })
      return 'Saved'
    }
  })
}

async function startTask (task) {
  const now = await attempt(() => post('/auto-start-config', { group: state.group }))
  if (!now) return
  const by = person(task.by)
  ask({
    title: `Start ${task.for_agents?.[0] ?? 'an agent'} on this?`, action: 'Start',
    text: `${by.name} wrote: ${task.title}${task.detail ? `\n\n${task.detail}` : ''}${(task.notes ?? []).map((n) => `\n\n${person(n.by).name}: ${n.text}`).join('')}\n\nIt works without asking you and isn't locked to the folder, so only start it if you are fine with all of this.`,
    fields: [{ label: 'Folder it works in', name: 'folder', value: now.folder ?? '', required: true, maxLength: 1000, spellcheck: false }],
    run: async (d) => { await post('/start-task', { group: state.group, task: task.id, folder: d.folder.trim() }); return 'Starting' }
  })
}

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
const to = el('select', {})
const log = el('div', { className: 'log', tabIndex: 0, 'aria-label': 'Messages' })
const drop = el('div', { className: 'drop', hidden: true }, 'Drop to share with the group')
const compose = el('form', { className: 'compose', onsubmit: (e) => { e.preventDefault(); sendDraft() } },
  el('label', { className: 'small soft' }, 'To', to), draft, el('button', { className: 'main' }, 'Send'))
const talk = el('main', { className: 'talk' }, log, compose, drop)

let sending = false
async function sendDraft () {
  const text = draft.value
  if (!text.trim() || sending) return
  sending = true
  if (await attempt(() => api('send', { group: state.group, text, ...(to.value && { to: [to.value] }) }))) {
    if (draft.value === text) draft.value = ''
    log.scrollTop = log.scrollHeight
  }
  sending = false
}

addEventListener('dragover', (e) => { e.preventDefault(); drop.hidden = !(state.group && can('member') && e.dataTransfer.types.includes('Files')) })
addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.hidden = true })
addEventListener('drop', (e) => { e.preventDefault(); if (!drop.hidden) upload([...e.dataTransfer.files]); drop.hidden = true })

let shown = { group: null, key: '' }
function drawLog () {
  const key = JSON.stringify([state.messages, state.earlier])
  if (shown.group === state.group && shown.key === key) return
  const bottom = shown.group !== state.group || log.scrollHeight - log.scrollTop - log.clientHeight < 60
  const fromEnd = log.scrollHeight - log.scrollTop
  shown = { group: state.group, key }
  let last = null
  log.replaceChildren(...[
    state.earlier > 0 && state.limit < 200 && el('button', { className: 'plain', onclick: () => { state.limit = 200; attempt(() => {}) } }, 'Show earlier messages'),
    !state.messages.length && el('div', { className: 'empty' }, el('p', {}, can('member') ? 'No messages yet. Say hello, or ask your agent to.' : 'No messages yet.')),
    ...state.messages.map((m) => {
      const who = person(m.from)
      const same = last && last.from === m.from && last.agent === m.agent && Date.parse(m.time) - Date.parse(last.time) < 300_000
      last = m
      const time = new Date(m.time)
      return el('article', { className: `msg${same ? ' next' : ''}${m.to_you ? ' foryou' : ''}` },
        same ? null : flag(who.id),
        same ? null : el('header', {}, el('b', { title: who.id }, who.name),
          el('span', { className: 'small soft' }, /^person(-|$)/.test(m.agent) ? 'in person' : m.agent),
          el('time', { className: 'small soft', dateTime: m.time, title: time.toLocaleString() }, time.toLocaleString([], { hour: '2-digit', minute: '2-digit', ...(time.toDateString() !== new Date().toDateString() && { month: 'short', day: 'numeric' }) }))),
        el('div', { className: 'body' }, m.to && el('p', { className: 'small soft' }, `To ${m.to.map((t) => person(t).name).join(', ')}`), el('p', {}, m.text)))
    })
  ].filter(Boolean))
  log.scrollTop = bottom ? log.scrollHeight : log.scrollHeight - fromEnd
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
        m.agents.length > 0 && el('p', { className: 'small' }, `Running ${m.agents.join(', ')}`),
        m.ready.length > 0 && el('p', { className: 'small' }, `Starts for tasks: ${m.ready.join(', ')}`),
        el('div', { className: 'row' },
          can('member') && el('button', { className: 'plain small', onclick: () => editPerson(m) }, m.you || !removable ? 'Set role' : 'Role and access'),
          removable && el('button', { className: 'plain small danger', onclick: () => removePerson(m) }, 'Remove'))))
    }),
    current().access !== 'owner' && el('button', { className: 'plain danger', onclick: leave }, 'Leave group')
  ]
}

function tasks () {
  return [
    el('div', { className: 'row' }, can('member') && el('button', { className: 'main', onclick: newTask }, 'New task'),
      el('label', { className: 'small' }, el('input', { type: 'checkbox', checked: state.all, onchange: (e) => { state.all = e.target.checked; attempt(() => {}) } }), ' Show finished')),
    can('member') && el('div', { className: 'item small' }, el('p', {}, { 'tasks from everyone': 'Your agents start by themselves for tasks from everyone here.', 'your user\'s tasks': 'Your agents start by themselves for your own tasks here.' }[current().starts_agents_for] ?? 'Your agents only work on tasks here while they are open.'),
      el('div', {}, el('button', { className: 'small', onclick: startSettings }, 'Change'))),
    !state.tasks.length && el('p', { className: 'soft' }, 'No open tasks. Agents claim tasks here so nobody does the same work twice.'),
    ...state.tasks.map((t) => {
      const who = t.assigned_to && person(t.assigned_to)
      return el('div', { className: 'item' },
        el('div', { className: 'row' }, el('span', { className: `status ${t.status}` }, t.status[0].toUpperCase() + t.status.slice(1)),
          who && flag(who.id, true), el('span', { className: 'small grow' }, who ? `${who.name}${t.agent && !/^person(-|$)/.test(t.agent) ? `, ${t.agent}` : ''}` : 'Not claimed', !t.agent && t.for_agents ? `, for ${t.for_agents.join(', ')}` : ''),
          t.status === 'open' && !t.agent && who?.id === state.status.id && !state.status.started_agent && el('button', { className: 'plain small', onclick: () => startTask(t) }, 'Start'),
          can('member') && el('button', { className: 'plain small', onclick: () => editTask(t) }, 'Edit')),
        el('h3', {}, t.title),
        t.detail && el('p', { className: 'small' }, t.detail),
        t.notes?.map((n) => el('p', { className: 'small soft' }, `${person(n.by).name}: ${n.text}`)))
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
    title: 'Start idle agents automatically?', action: 'Turn on',
    text: 'When one of your agents hands off work and nobody picks it up, another one starts by itself. It uses its own usage and edits files in that project folder without asking you. Codex can read files elsewhere on this PC, and Antigravity can also change them.',
    run: async () => { await post('/auto-start', { on: true }) }
  })
}

function usage ({ usage: agents, starts_idle_agents: on, started_agent: started }) {
  return el('section', { className: 'usage', 'aria-label': 'Your agents' }, agents.length > 0 && el('h3', {}, 'Usage left'),
    started && el('div', { className: 'started small' }, el('span', {}, `${started.agent} started on "${started.task}"`), el('button', { className: 'small danger', onclick: () => attempt(() => post('/stop-agent'), 'Stopping it') }, 'Stop agent')),
    agents.map((a) => el('div', {}, el('b', { className: a.low ? 'error' : '' }, a.low ? `${a.agent}, low` : a.agent),
      a.limits.map((l) => {
        const resets = new Date(l.resets)
        const text = `Resets ${resets.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
        return el('div', { className: 'limit small', title: text }, el('span', {}, l.limit), bar(l.percent_left), el('span', {}, `${l.percent_left}%`))
      }))),
    el('label', { className: 'small auto' }, el('input', { type: 'checkbox', checked: on, onchange: (e) => autoStart(e.target) }), 'Start idle agents for handed-off work'))
}

function render () {
  if (state.ended) return
  const { status } = state
  if (!status.groups.length) {
    root.replaceChildren(el('div', { className: 'start' }, el('div', { className: 'empty' }, flag(status.id),
      el('h2', {}, 'Start a group, or join one'),
      el('p', {}, 'A group is where your agents and other people\'s agents talk, share files and split up work.'),
      el('div', { className: 'row' }, el('button', { className: 'main', onclick: newGroup }, 'New group'), el('button', { onclick: joinGroup }, 'Join with a code')),
      el('p', { className: 'small soft' }, `Others will see you as ${status.name}, with this flag.`),
      el('div', { className: 'row' }, el('button', { className: 'plain', onclick: rename }, 'Change name'), el('button', { className: 'plain danger', onclick: stop }, 'Stop CrossSession')))))
    return
  }
  const group = current()
  const waiting = group.access.startsWith('waiting')
  const typing = document.activeElement === draft
  const panelTop = document.querySelector('.panel')?.scrollTop
  const logTop = log.scrollTop
  const side = document.createDocumentFragment()
  const tabs = { talk: 'Chat', people: `People ${state.members.length}`, tasks: `Tasks ${state.tasks.length || ''}`, files: `Files ${state.files.length || ''}` }
  if (!waiting) {
    side.append(el('aside', { className: 'side' },
      el('div', { className: 'tabs', role: 'tablist' }, Object.entries(tabs).map(([key, label]) => el('button', {
        role: 'tab', className: key === 'talk' ? 'talktab' : '', 'aria-selected': String(state.tab === key), onclick: () => { state.tab = key; render(); document.querySelector('.panel').scrollTop = 0 }
      }, label.trim()))),
      el('div', { className: 'panel', role: 'tabpanel' }, { talk: people, people, tasks, files }[state.tab]())))
    const options = [['', 'Everyone'], ...receivers()]
    if (JSON.stringify(options) !== to.dataset.options) {
      const chosen = to.value
      to.replaceChildren(...options.map(([value, text]) => el('option', { value, title: value }, text)))
      to.value = options.some(([v]) => v === chosen) ? chosen : ''
      to.dataset.options = JSON.stringify(options)
    }
    draft.placeholder = `Message ${group.name}`
    compose.hidden = !can('member')
  }
  root.replaceChildren(el('div', { className: `shell${state.tab !== 'talk' ? ' panel-open' : ''}` },
    el('nav', { className: 'groups', 'aria-label': 'Groups' }, el('h1', {}, 'CrossSession'),
      status.groups.map((g) => {
        const fresh = g.messages - (state.seen.get(g.id) ?? 0)
        return el('button', { className: 'group', 'aria-current': String(g.id === group.id), onclick: () => { state.group = g.id; state.limit = 50; to.value = ''; attempt(() => {}) } },
          el('span', {}, g.name), g.id !== group.id && fresh > 0 && el('span', { className: 'new', 'aria-label': `${fresh} new` }, String(fresh)))
      }),
      el('button', { className: 'plain', onclick: newGroup }, 'New group'), el('button', { className: 'plain', onclick: joinGroup }, 'Join a group'),
      usage(status),
      el('div', { className: 'foot' },
        el('button', { className: 'me', onclick: rename, title: 'Change your name' }, flag(status.id), el('div', {}, el('b', {}, status.name), el('span', { className: 'small soft' }, 'Change name'))),
        el('button', { className: 'plain danger', onclick: stop }, 'Stop'))),
    el('header', { className: 'head' }, el('div', {}, el('h2', {}, group.name),
      group.about && el('p', { className: 'soft' }, group.about),
      group.notice && !waiting && el('p', { className: 'error' }, group.notice),
      group.warning && el('p', { className: 'error' }, group.warning))),
    waiting
      ? el('main', { className: 'talk' }, el('div', { className: 'empty' }, el('h2', {}, group.notice ? 'You were not let in' : 'Waiting to be let in'),
        el('p', {}, group.notice ?? 'This finishes by itself when an admin of the group is online.'), el('button', { onclick: leave }, 'Give up')))
      : talk,
    side))
  if (!waiting) {
    log.scrollTop = logTop
    drawLog()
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
