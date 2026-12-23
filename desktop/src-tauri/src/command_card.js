// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Installed before the workspace loads. Only this closure receives desktop IPC.
(invoke) => {
  const attach = Function.call.bind(Element.prototype.attachShadow)
  const listen = Function.call.bind(EventTarget.prototype.addEventListener)
  const create = document.createElement.bind(document)
  const createSvg = document.createElementNS.bind(document, 'http://www.w3.org/2000/svg')
  const node = (tag, text, cls) => {
    const el = create(tag)
    if (text != null) el.textContent = text
    if (cls) el.className = cls
    return el
  }
  const shape = (tag, attributes, cls) => {
    const el = createSvg(tag)
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value)
    if (cls) el.setAttribute('class', cls)
    return el
  }
  // The interface's status square (frontend Square.tsx and its rules in shell.css), drawn here because the page's
  // styles stop at a shadow root. A working square fills and turns on the page's shared cycle of 4.2 s.
  const BOX = { x:2.75, y:2.75, width:10.5, height:10.5, rx:1 }
  function square(look) {
    const svg = shape('svg', { width:14, height:14, viewBox:'0 0 16 16', 'aria-hidden':'true' }, 'sq sq-' + look)
    if (look === 'running') {
      svg.style.setProperty('--sq-phase', -(Date.now() % 4200) + 'ms')
      const turn = shape('g', {}, 'sq-turn')
      turn.append(shape('rect', BOX, 'sq-box'), shape('rect', { x:4.25, y:4.25, width:7.5, height:7.5, rx:0.75 }, 'sq-pulse'))
      svg.append(turn)
      return svg
    }
    svg.append(shape('rect', BOX, look === 'complete' || look === 'full' ? 'sq-fill' : 'sq-box'))
    if (look === 'partial') svg.append(shape('rect', { x:2.75, y:8.5, width:10.5, height:4.75 }, 'sq-fill'))
    if (look === 'error') svg.append(shape('path', { d:'M8 5v3.6M8 10.6v.4' }, 'sq-mark'))
    if (look === 'spent') svg.append(shape('path', { d:'M5.2 8h5.6' }, 'sq-mark'))
    return svg
  }
  const controls = `
    * { box-sizing:border-box; }
    button { font:var(--ui); font-weight:600; color:var(--text); background:var(--sheet);
      cursor:pointer; padding:5px 13px; border:1px solid var(--line); border-radius:var(--r-control); }
    button:disabled { opacity:.55; cursor:default; }
    button:enabled:hover { border-color:var(--line-strong); color:var(--ink); }
    :focus-visible { outline:2px solid var(--ink); outline-offset:2px; }
    pre, code { font:13px/18px var(--font-mono); white-space:pre-wrap; font-variant-ligatures:none;
      direction:ltr; unicode-bidi:isolate-override; tab-size:4; }
    .approve { background:var(--ink); border-color:transparent; color:var(--on-ink); }
    .approve:enabled:hover { color:var(--on-ink); filter:brightness(1.1); }
    .danger, .danger:enabled:hover { background:var(--red); color:var(--paper); }
    .sq { flex:none; overflow:visible; }
    .sq-box { fill:none; stroke:currentColor; stroke-width:1.5; }
    .sq-fill { fill:currentColor; stroke:currentColor; stroke-width:1.5; stroke-linejoin:round; }
    .sq-mark { fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; }
    .sq-complete, .sq-running, .sq-ready, .sq-partial { color:var(--ink); }
    .sq-ready .sq-box { stroke-dasharray:1.2 2.2; }
    .sq-waiting { color:var(--ochre); }
    .sq-error, .sq-full { color:var(--red); }
    .sq-spent { color:var(--text-3); }
    .sq-empty { color:var(--text-2); }
    .sq-pulse { fill:currentColor; animation:sq-pulse 4.2s ease-in-out var(--sq-phase, 0s) infinite; }
    .sq-turn { transform-box:view-box; transform-origin:8px 8px; animation:sq-turn 4.2s ease-in-out var(--sq-phase, 0s) infinite; }
    @keyframes sq-pulse { 0%, 86%, 100% { y:11.75px; height:0px; } 21%, 64% { y:4.25px; height:7.5px; } 43% { y:8px; height:3.75px; } }
    @keyframes sq-turn { 0%, 86% { transform:rotate(0deg); } 100% { transform:rotate(90deg); } }
    @media (prefers-reduced-motion: reduce) { .sq-pulse, .sq-turn { animation:none; } }
    [hidden] { display:none !important; }
  `
  // A command waiting for the user, drawn in place under the reply that asked for it (or above the composer when no
  // reply shows it). Every rule is under .request, so that it looks the same in either shadow root.
  const askStyle = `
    .request { margin:4px 0 10px; padding:12px 14px; border:1px solid color-mix(in srgb, var(--ochre) 35%, transparent);
      border-radius:var(--r-card); background:var(--ochre-soft); color:var(--text); font:var(--small); overflow-wrap:anywhere; }
    .request:focus { outline:none; }
    .request:focus-visible { outline:2px solid var(--ink); outline-offset:2px; }
    .request .request-line { display:grid; grid-template-columns:14px minmax(0, 1fr) auto; align-items:center; column-gap:9px; }
    .request .purpose { margin:0; overflow:visible; font:var(--writing); color:var(--text); white-space:pre-wrap; }
    .request .state { color:var(--ochre); font-weight:700; white-space:nowrap; }
    .request .request-body { display:grid; gap:8px; margin:6px 0 0 23px; }
    .request .command { margin:0; padding:9px 12px; max-height:30vh; overflow:auto; border:1px solid var(--line);
      border-radius:var(--r-control); background:var(--paper); color:var(--text); }
    .request p { margin:0; color:var(--text-2); white-space:pre-wrap; }
    .request code { color:var(--text-2); }
    .request .change { margin-left:6px; padding:0 2px; border:0; background:none; color:var(--ink); font:var(--small);
      font-weight:600; text-decoration:underline; text-underline-offset:2px; }
    .request footer { display:flex; flex-wrap:wrap; align-items:center; gap:8px 10px; margin:2px 0 0; padding:0; border:0; }
    .request .risk { flex:1 1 240px; color:var(--text-3); }
    .request .controls { display:flex; gap:7px; margin-left:auto; }
  `
  const styles = controls + askStyle + `
    :host { display:block; flex:none; min-height:0; max-height:46vh; margin:0 auto; overflow:auto;
      width:min(var(--measure), 100% - 48px); overscroll-behavior:contain;
      font:var(--small); color:var(--text); overflow-wrap:anywhere; }
    article { background:var(--sheet); border:1px solid var(--line); border-radius:var(--r-card);
      padding:12px 14px; margin-top:6px; box-shadow:var(--shadow-sm); }
    header, footer, .controls { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; }
    header { color:var(--text-2); font:var(--label); }
    strong { display:flex; align-items:center; gap:8px; font:var(--ui); font-weight:650; color:var(--text); }
    strong::before { content:'>_'; font:700 13px/22px ui-monospace, monospace; color:var(--ink);
      width:26px; border-radius:5px; background:var(--ink-soft); text-align:center; }
    p { margin:6px 0; white-space:pre-wrap; }
    code { flex:1 1 160px; min-width:0; }
    footer { border-top:1px solid var(--line); margin-top:10px; padding-top:10px; }
    .controls { margin-left:auto; gap:7px; }
    .error { color:var(--red); }
    :host([configuring]) { max-height:min(65vh, max(46vh, 100vh - 260px)); }
    .picker header code { flex:1 1 auto; text-align:right; }
    /* Keep a permission change away from a pending Run once button. */
    .reviews:not(:empty) + div .controls { order:-1; margin-left:0; }
    .modes { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:8px; margin:10px 0; }
    .modes button { display:flex; flex-direction:column; align-items:stretch; gap:2px; padding:10px 12px 12px;
      background:transparent; color:var(--text-2); font:var(--small); text-align:left; }
    .modes button:enabled:hover { color:var(--text-2); }
    .modes b { display:flex; align-items:center; gap:8px; margin-bottom:4px; font:var(--ui); font-weight:650; color:var(--text); }
    .modes .full b { color:var(--red); }
    .modes .reach { display:flex; flex-direction:column; gap:2px; }
    .modes button[aria-pressed=true] { border-color:var(--ink); background:var(--ink-soft); box-shadow:inset 0 0 0 1px var(--ink); }
    .modes button.full[aria-pressed=true] { border-color:var(--red); background:var(--red-soft); box-shadow:inset 0 0 0 1px var(--red); }
    .modes .heading { margin-top:6px; font:var(--label); font-weight:650; color:var(--text-3); }
    .modes ul { margin:0; padding-left:16px; }
    .modes p { margin:0; }
    .scope { margin:0; font:var(--ui); color:var(--text); }
    .share { margin:4px 0 0; color:var(--text-2); }
    @container chat (max-width:640px) {
      :host { width:calc(100% - 24px); }
      article { padding:10px; }
      footer { gap:8px; }
      .modes { grid-template-columns:minmax(0, 1fr); }
    }
  `
  const modeStyle = controls + `
    :host { display:inline-flex; flex:none; align-items:center; gap:4px; }
    button { display:flex; align-items:center; gap:6px; height:32px; padding:0 10px; font-weight:400; }
    .glyph { font:600 13px/1 var(--font-mono); color:var(--text-2); }
    button[aria-expanded=true], .auto { color:var(--ink); background:var(--ink-soft); }
    .auto .glyph { color:var(--ink); }
    .full, .full:enabled:hover { color:var(--red); background:var(--red-soft); border-color:color-mix(in srgb, var(--red) 40%, transparent); }
    .full .glyph { color:var(--red); }
    .short { display:none; }
    .wait { min-width:26px; height:26px; padding:0 8px; justify-content:center; border:0; border-radius:999px;
      background:var(--ochre-soft); color:var(--ochre); font:var(--small); font-weight:700; }
    .wait:enabled:hover { color:var(--ochre); box-shadow:inset 0 0 0 1px var(--ochre); }
    @container chat (max-width:720px) { .long { display:none; } .short { display:inline; } }
    @media (max-width:760px) { button { height:44px; } .wait { height:44px; border-radius:var(--r-control); } }
  `
  const traceStyle = controls + askStyle + `
    :host { display:block; min-width:0; color:var(--text-2); font:var(--small); overflow-wrap:anywhere; }
    .row { display:flex; align-items:flex-start; gap:9px; }
    details { flex:1; min-width:0; }
    summary { display:grid; grid-template-columns:14px minmax(0, max-content) minmax(0, 1fr) auto auto; align-items:center;
      column-gap:9px; min-height:26px; cursor:pointer; list-style:none; }
    summary::-webkit-details-marker { display:none; }
    .mark { display:flex; }
    .purpose { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; color:var(--text); }
    summary:hover .purpose { text-decoration:underline; text-decoration-color:var(--line-strong); text-underline-offset:3px; }
    summary code { overflow:hidden; white-space:pre; text-overflow:ellipsis; color:var(--text-3); }
    .state { white-space:nowrap; }
    .running .state { color:var(--ink); }
    .pending .state, .warning { color:var(--ochre); }
    .failed .state, .blocked .state { color:var(--red); }
    .time { min-width:4ch; color:var(--text-3); text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }
    .stop { margin-top:1px; background:transparent; color:var(--red); font:var(--small); padding:1px 8px; }
    .details { display:grid; gap:6px; margin:4px 0 10px 23px; }
    .details pre { margin:0; padding:8px 11px; border-radius:var(--r-control); background:var(--code-bg); color:var(--text); }
    .meta { margin:0; color:var(--text-2); }
    .meta code { color:var(--text-2); }
    .output { max-height:24vh; overflow:auto; overscroll-behavior:contain; }
  `
  const labels = { pending:'Waiting for you', running:'Running', finished:'Finished', cancelled:'Stopped',
    denied:'Denied', failed:'Failed', blocked:'Blocked' }
  const look = job => job.status === 'pending' ? (job.automatic ? 'ready' : 'waiting')
    : job.status === 'running' ? 'running' : job.status === 'finished' ? 'complete'
    : job.status === 'failed' || job.status === 'blocked' ? 'error' : 'spent'

  // One subscription per chat. Live turns and saved receipts are just placement
  // targets. None can start, approve or supply parameters for a native job.
  const slots = new Map()
  let session
  const visibleChat = () => /^#\/?free\/([^/?]+)/.exec(location.hash)?.[1] || ''
  const active = s => session === s && s.host.isConnected && visibleChat() === s.chat
  function button(s, label, cls, click) {
    const b = node('button', label, cls)
    b.type = 'button'
    b.disabled = !!s.stale
    listen(b, 'click', e => {
      if (!e.isTrusted || e.detail > 1 || !active(s) || !b.isConnected || b.disabled || s.busy || s.stale) return
      click()
    })
    return b
  }

  // Requests and Stop buttons also sit in the conversation's trace rows, outside this panel.
  function setStale(s, stale) {
    s.stale = stale
    if (s.toggle) s.toggle.disabled = stale
    for (const root of [s.panel, ...[...s.cards.values()].map(card => card.box), ...[...s.rows.values()].map(entry => entry.row)]) {
      for (const b of root.querySelectorAll('button')) b.disabled = stale
    }
  }

  async function send(s, action, args) {
    s.busy = true
    setStale(s, true)
    s.error.textContent = ''
    s.revision++
    try {
      await invoke(action, args)
      if (active(s) && action === 'command_mode') closePicker(s)
    } catch (error) {
      s.error.textContent = String(error)
    } finally {
      s.busy = false
      refresh(s)
    }
  }

  function approval(s, job) {
    const { id, workdir, model, background, reason, command, policy_reason } = job
    const box = node('div', null, 'request')
    box.tabIndex = -1
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', 'Command waiting for your approval')
    const head = node('div', null, 'request-line'), state = node('span', labels.pending, 'state')
    state.setAttribute('role', 'status')
    head.append(square('waiting'), node('p', reason, 'purpose'), state)
    const lines = command.split(/\r\n?|\n/).length
    const where = node('p')
    where.append('Runs in ', node('code', workdir),
      button(s, 'Change folder…', 'change', () => send(s, 'command_folder', { id })))
    const body = node('div', null, 'request-body')
    body.append(node('pre', command, 'command'), where)
    if (policy_reason) body.append(node('p', policy_reason))
    body.append(node('p', ['Proposed by ' + model, background ? 'In the background' : '', lines > 1 ? lines + ' lines' : ''].filter(Boolean).join(' · ')))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const decide = approve => send(s, 'command_decide', { id, workdir, command, approve })
    actions.append(button(s, 'Deny', '', () => decide(false)), button(s, 'Run once', 'approve', () => decide(true)))
    footer.append(node('span', 'Runs with your permissions, including files, network, SSH agent and keyring access. The model receives the output.', 'risk'), actions)
    body.append(footer)
    box.append(head, body)
    return box
  }

  const modes = { ask:'Ask first', auto:'Auto', full:'Full access' }
  // What each mode lets run on its own and what it still brings to the user, in the picker's columns.
  const reach = {
    ask: [['Nothing.'], ['Every command.']],
    auto: [['Reading the files of this folder, hidden ones included but not passwords and keys, and the visible files of your home folder.',
      'Running your Python tests on a temporary copy, without network.', 'Cloning public repositories from links you send.', 'GitHub queries with your current CLI account.'],
    ['Every other command.']],
    full: [['Any command, including changing or deleting files and using the network, SSH agent and keyring.'],
      ['Commands of a reply that was paused and resumed, and commands your message rules out, such as using the network.']],
  }
  const gauges = { ask:'empty', auto:'partial', full:'full' }

  function closePicker(s) {
    s.config.replaceChildren()
    s.pending.hidden = false
    s.host.removeAttribute('configuring')
    s.toggle?.setAttribute('aria-expanded', 'false')
    s.toggle?.focus({preventScroll:true})
  }

  function configure(s) {
    if (s.config.childElementCount) return closePicker(s)
    // Keep the reviewed workspace and epoch together. A refresh with a
    // different grant discards this whole panel, including unsubmitted edits.
    const { workspace, epoch, mode, provider, login_changed } = s.data
    const recipient = provider === 'openrouter' ? 'OpenRouter' : provider === 'mistral' ? 'Mistral' : 'Your model provider'
    const box = node('article', null, 'picker'), header = node('header')
    header.append(node('strong', 'Command permissions'), node('code', workspace))
    const tabs = node('div', null, 'modes'), scope = node('p', null, 'scope'), share = node('p', null, 'share')
    const footer = node('footer')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Command mode')
    const actions = node('div', null, 'controls')
    const cancel = button(s, 'Cancel', '', () => closePicker(s))
    footer.append(actions)
    box.append(header, tabs, scope, share, footer)
    function select(next) {
      for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.className === next))
      const renew = next === 'auto' && mode === 'auto' && login_changed
      scope.textContent = next === 'auto' ? 'Remembered for all chats here with this provider and API key.'
        : next === 'full' ? 'All chats here until you switch workspaces or quit.' : 'Applies to new messages in all chats here.'
      share.textContent = [
        next !== 'ask' && recipient + ' receives command output, which may include private files and GitHub data.',
        renew && 'Your GitHub CLI configuration changed. Renew Auto to use the current account on future messages.',
        mode === 'auto' && next !== 'auto' && 'This clears saved Auto access.',
        s.cards.size && 'Pending requests still need review.',
      ].filter(Boolean).join(' ')
      share.hidden = !share.textContent
      actions.replaceChildren(cancel)
      cancel.textContent = next === mode ? 'Done' : 'Cancel'
      if (next !== mode || renew) {
        const label = renew ? 'Renew Auto' : next === 'ask' ? 'Ask every time' : next === 'auto' ? 'Enable Auto' : 'Enable full access'
        actions.append(button(s, label, next === 'full' ? 'approve danger' : 'approve', () =>
          send(s, 'command_mode', { workspace, epoch, mode:next })))
      }
    }
    for (const [id, label] of Object.entries(modes)) {
      const b = button(s, null, id, () => select(id)), about = node('span', null, 'reach')
      about.id = 'reach-' + id
      const [alone, asks] = reach[id]
      const list = items => {
        if (items.length === 1) return node('p', items[0])
        const ul = node('ul')
        ul.append(...items.map(item => node('li', item)))
        return ul
      }
      const title = node('b')
      title.append(square(gauges[id]), label)
      about.append(node('span', 'Runs without asking', 'heading'), list(alone), node('span', 'Asks you first', 'heading'), list(asks))
      b.append(title, about)
      b.setAttribute('aria-label', label)
      b.setAttribute('aria-describedby', about.id)
      tabs.append(b)
    }
    select(mode)
    listen(box, 'keydown', e => {
      if (e.key === 'Escape' && !s.busy && !s.stale) closePicker(s)
    })
    s.pending.hidden = true
    s.host.setAttribute('configuring', '')
    s.config.append(box)
    s.toggle.setAttribute('aria-expanded', 'true')
    box.scrollIntoView({block:'nearest'})
    tabs.querySelector('[aria-pressed=true]').focus({preventScroll:true})
  }

  const chipLabels = { ask:'ask first', auto:'Auto', full:'full access' }
  function showMode(s, root) {
    const { mode, workspace, epoch } = s.data
    if (s.toggle?.parentNode === root && s.epoch === epoch && s.workspace === workspace && s.mode === mode) return
    s.config.replaceChildren()
    s.pending.hidden = false
    s.host.removeAttribute('configuring')
    s.mode = mode
    s.workspace = workspace
    s.epoch = epoch
    const b = button(s, null, mode, () => configure(s))
    b.append(node('span', '>_', 'glyph'), node('span', 'Commands: ' + chipLabels[mode], 'long'), node('span', modes[mode], 'short'))
    b.title = 'Command permissions · ' + modes[mode]
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-expanded', 'false')
    s.toggle = b
    // The count of requests waiting brings the first one into view. It decides nothing.
    const wait = node('button', null, 'wait')
    wait.type = 'button'
    listen(wait, 'click', e => {
      const first = s.cards.values().next().value?.box
      if (!e.isTrusted || !active(s) || !first) return
      if (s.config.childElementCount && first.parentNode === s.pending) closePicker(s)
      first.scrollIntoView({block:'center'})
      first.focus({preventScroll:true})
    })
    s.wait = wait
    root.replaceChildren(node('style', modeStyle), b, wait)
    showWaiting(s)
  }

  function showWaiting(s) {
    if (!s.wait) return
    const count = s.cards.size
    s.wait.hidden = !count
    if (s.wait.textContent !== String(count)) s.wait.textContent = String(count)
    s.wait.title = count === 1 ? 'A command is waiting for you' : count + ' commands are waiting for you'
    s.wait.setAttribute('aria-label', s.wait.title)
  }

  // A row follows its job across the handoff from the live turn to the saved
  // tool result. Fetch output only when expanded, once more on terminal state.
  function trace(s, id) {
    const row = node('div', null, 'row'), details = node('details'), summary = node('summary')
    const mark = node('span', null, 'mark'), purpose = node('span', null, 'purpose'), script = node('code')
    const label = node('span', null, 'state'), time = node('span', null, 'time'), body = node('div', null, 'details')
    const command = node('pre'), where = node('p', null, 'meta'), folder = node('code')
    const how = node('p', null, 'meta'), why = node('p', null, 'meta')
    const warning = node('div', null, 'warning'), output = node('pre', null, 'output')
    where.append('In ', folder)
    output.tabIndex = 0
    output.setAttribute('aria-label', 'Command output')
    summary.append(mark, purpose, script, label, time)
    body.append(command, where, how, why, warning, output)
    details.append(summary, body)
    const stop = button(s, 'Stop', 'stop', () => send(s, 'command_stop', { id }))
    row.append(details, stop)
    let status, drawn, loading = false, complete = false
    async function read() {
      if (!active(s) || !details.open || complete || loading || output.hidden) return
      loading = true
      const phase = status
      try {
        const data = await invoke('command_output', { id })
        if (!active(s) || !details.open || !row.isConnected) return
        const follow = output.scrollHeight - output.clientHeight - output.scrollTop < 4
        const text = data.output || (phase === 'running' ? 'Waiting for output…' : 'No output.')
        if (text !== output.textContent) {
          output.textContent = text
          if (follow) output.scrollTop = output.scrollHeight
        }
        warning.textContent = data.truncated ? 'Earlier output was truncated.' : ''
        complete = phase !== 'running'
      } catch (error) {
        warning.textContent = 'Could not load output. ' + String(error)
      } finally {
        loading = false
        if (phase !== status) read()
      }
    }
    listen(details, 'toggle', read)
    const set = (el, text) => { if (el.textContent !== text) el.textContent = text }
    return { row, update(job) {
      if (status === job.status && status !== 'running' && status !== 'pending') return
      status = job.status
      if (row.className !== 'row ' + status) row.className = 'row ' + status
      if (drawn !== look(job)) {
        drawn = look(job)
        mark.replaceChildren(square(drawn))
      }
      stop.hidden = status !== 'running'
      output.hidden = status === 'pending' || status === 'denied' || status === 'blocked'
      const lines = job.command.split(/\r\n?|\n/)
      set(purpose, job.reason || lines[0])
      set(script, lines.length > 1 ? lines[0] + ' … (' + lines.length + ' lines)' : job.command)
      set(command, job.command)
      set(folder, job.workdir)
      const exit = job.exit_code == null ? '' : 'Exit ' + job.exit_code
      const decided = job.full ? 'Allowed by full access' : job.automatic ? 'Allowed by Auto'
        : status === 'pending' ? 'Waiting for your approval' : status === 'denied' ? 'You denied it'
        : status === 'cancelled' && !Number.isFinite(job.elapsed_ms) ? 'Stopped before it ran' : 'You approved it'
      set(how, [decided, job.background ? 'In the background' : '', job.model, exit].filter(Boolean).join(' · '))
      set(why, job.policy_reason && job.policy_reason !== job.reason ? job.policy_reason : '')
      why.hidden = !why.textContent
      set(label, (status === 'pending' && job.automatic ? 'Starting' : labels[status]) + (status === 'failed' && exit ? ' · ' + exit : ''))
      set(time, Number.isFinite(job.elapsed_ms) && status !== 'pending'
        ? (job.elapsed_ms < 100 ? '<0.1' : (job.elapsed_ms / 1000).toFixed(1)) + ' s' : '')
      read()
    }}
  }
  function render(s) {
    if (!active(s) || !s.data) return
    const saved = new Map(), turns = new Map(), unfinished = new Map()
    const callKey = (turn, call) => JSON.stringify([turn, call])
    let orphan
    for (const [host, root] of slots) {
      if (host.getAttribute('chat') !== s.chat) continue
      if (host.localName === 'square-command-mode') {
        showMode(s, root)
        continue
      }
      const job = host.getAttribute('job')
      const turn = host.getAttribute('turn'), call = host.getAttribute('call')
      if (job) saved.set(job, root)
      else if (turn && call) {
        // A save can arrive before the tool receipt. Only a unique call in
        // this turn may bridge that interval. Commands or names can repeat.
        const key = callKey(turn, call)
        unfinished.set(key, unfinished.has(key) ? null : root)
      }
      else if (!host.hasAttribute('call')) {
        if (turn) turns.set(turn, root)
        else orphan = root
      }
    }
    const seen = new Set(), pending = new Set()
    for (const job of s.data.jobs.slice().reverse()) {
      const { id, status, workdir, command } = job
      if (job.chat !== s.chat || !s.chat || !id || !command || !workdir || !Object.hasOwn(labels, status) || seen.has(id)) continue
      let card
      if (status === 'pending' && !job.automatic) {
        pending.add(id)
        // Recreate buttons whenever the reviewed request changes. No approval
        // survives a folder change, and no refresh can overwrite a newer choice.
        const key = JSON.stringify([workdir, command, job.reason, job.policy_reason, job.model, job.background])
        const old = s.cards.get(id)
        card = old
        if (old?.key !== key) {
          card = { key, box:approval(s, job) }
          if (old) old.box.replaceWith(card.box)
          else s.pending.append(card.box)
          s.cards.set(id, card)
        }
      }
      const target = saved.get(id) || unfinished.get(callKey(job.turn_id, job.call_id)) || turns.get(job.turn_id) ||
        (status === 'pending' || status === 'running' ? orphan : null)
      if (!target) {
        if (card && card.box.parentNode !== s.pending) s.pending.append(card.box)
        continue
      }
      seen.add(id)
      if (!s.rows.has(id)) s.rows.set(id, trace(s, id))
      const entry = s.rows.get(id)
      if (entry.row.parentNode !== target) target.append(entry.row)
      entry.update(job)
      // A request waiting for the user takes its line's place, under the reply that asked for it.
      entry.row.hidden = !!card
      if (card && card.box.previousSibling !== entry.row) entry.row.after(card.box)
    }
    for (const [id, entry] of s.rows) if (!seen.has(id)) {
      entry.row.remove()
      s.rows.delete(id)
    }
    for (const [id, entry] of s.cards) if (!pending.has(id)) {
      entry.box.remove()
      s.cards.delete(id)
    }
    showWaiting(s)
    for (const [host, root] of slots) if (host.localName === 'square-command-trace') {
      const empty = !root.querySelector('.row')
      const hidden = empty && !host.hasAttribute('call'), fallback = root.querySelector('slot')
      if (host.hidden !== hidden) host.hidden = hidden
      if (fallback.hidden === empty) fallback.hidden = !empty
    }
  }

  async function refresh(s) {
    if (!active(s)) return
    clearTimeout(s.timer)
    if (s.loading || s.busy) { s.dirty = true; return }
    const revision = s.revision
    s.loading = true
    s.dirty = false
    try {
      const data = await invoke('command_list')
      if (!active(s) || revision !== s.revision) return
      if (!Array.isArray(data.jobs) || !Object.hasOwn(modes, data.mode) || !data.workspace || !data.epoch) {
        throw Error('Invalid command state.')
      }
      s.data = data
      render(s)
      setStale(s, false)
      s.warning.textContent = ''
    } catch (error) {
      if (!active(s) || revision !== s.revision) return
      setStale(s, true)
      s.warning.textContent = 'Could not refresh desktop commands. ' + String(error)
    } finally {
      s.loading = false
      if (active(s)) {
        const running = s.data?.jobs.some(job => job.status === 'running')
        const delay = s.dirty ? 0 : document.hidden ? 15000 : running ? 1000 : s.stale ? 2500 : 10000
        s.timer = setTimeout(() => refresh(s), delay)
      }
    }
  }

  function changed() {
    if (session) refresh(session)
  }
  listen(window, 'square-command-changed', changed)
  listen(window, 'hashchange', changed)
  listen(document, 'visibilitychange', changed)
  listen(window, 'focus', changed)

  // Batch React's connect, disconnect and attribute updates in one microtask.
  let queued = false
  function place() {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (session) render(session)
    })
  }
  for (const name of ['square-command-mode', 'square-command-trace']) {
    customElements.define(name, class extends HTMLElement {
      static observedAttributes = ['chat', 'turn', 'job', 'call']
      #root = attach(this, {mode:'closed'})
      connectedCallback() {
        if (name === 'square-command-trace' && !this.#root.firstChild) {
          this.#root.append(node('style', traceStyle), node('slot'))
          this.hidden = !this.hasAttribute('call')
        }
        slots.set(this, this.#root)
        place()
      }
      attributeChangedCallback() { place() }
      disconnectedCallback() { slots.delete(this); place() }
    })
  }

  customElements.define('square-commands', class extends HTMLElement {
    static observedAttributes = ['chat']
    #root = attach(this, {mode:'closed'})
    connectedCallback() { this.#sync() }
    attributeChangedCallback() { this.#sync() }
    disconnectedCallback() { this.#sync() }
    #sync() {
      const chat = this.getAttribute('chat')
      if (session?.host === this) {
        if (this.isConnected && session.chat === chat) return
        clearTimeout(session.timer)
        for (const entry of session.rows.values()) entry.row.remove()
        for (const card of session.cards.values()) card.box.remove()
        session.toggle?.remove()
        session.wait?.remove()
        this.#root.replaceChildren()
        session = null
      }
      if (!this.isConnected || chat === null) return
      const warning = node('div', null, 'error'), error = node('div', null, 'error')
      warning.setAttribute('role', 'alert')
      error.setAttribute('role', 'alert')
      const pending = node('div', null, 'reviews'), config = node('div')
      this.#root.append(node('style', styles), warning, error, pending, config)
      session = { host:this, panel:this.#root, chat, warning, error, pending, config, rows:new Map(), cards:new Map(), revision:0 }
      refresh(session)
    }
  })

  return () => session && active(session) && session.toggle?.isConnected && !session.stale &&
    !session.busy && !session.config.childElementCount ? session.data : null
}
