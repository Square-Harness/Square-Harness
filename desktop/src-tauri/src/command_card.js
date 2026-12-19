// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Installed before the workspace loads. Only this closure receives desktop IPC.
(invoke) => {
  const attach = Function.call.bind(Element.prototype.attachShadow)
  const listen = Function.call.bind(EventTarget.prototype.addEventListener)
  const create = document.createElement.bind(document)
  const node = (tag, text, cls) => {
    const el = create(tag)
    if (text != null) el.textContent = text
    if (cls) el.className = cls
    return el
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
  `
  const styles = controls + `
    :host { display:block; flex:none; min-height:0; max-height:46vh; margin:0 auto; overflow:auto;
      width:min(var(--measure), 100% - 48px); overscroll-behavior:contain;
      font:var(--small); color:var(--text); overflow-wrap:anywhere; }
    article { background:var(--sheet); border:1px solid var(--line); border-radius:var(--r-card);
      padding:12px 14px; margin-top:6px; box-shadow:var(--shadow-sm); }
    .pending { border-color:var(--you-line); }
    header, footer, .folder, .controls { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; }
    header { color:var(--text-2); font:var(--label); }
    strong { display:flex; align-items:center; gap:8px; font:var(--ui); font-weight:650; color:var(--text); }
    strong::before { content:'>_'; font:700 13px/22px ui-monospace, monospace; color:var(--ink);
      width:26px; border-radius:5px; background:var(--ink-soft); text-align:center; }
    header span { margin-left:auto; }
    p { margin:6px 0; white-space:pre-wrap; }
    pre { padding:9px 11px; margin:7px 0; background:var(--code-bg); border-radius:var(--r-control); }
    .folder { color:var(--text-2); }
    code { flex:1 1 160px; min-width:0; }
    footer { border-top:1px solid var(--line); margin-top:10px; padding-top:10px; }
    .risk { flex:1 1 270px; color:var(--ochre); }
    .controls { margin-left:auto; gap:7px; }
    .change { color:var(--ink); font:var(--small); font-weight:600; border:0; padding:3px 4px; }
    .approve { background:var(--ink); border-color:transparent; color:var(--on-ink); }
    .approve:enabled:hover { color:var(--on-ink); filter:brightness(1.1); }
    .error { color:var(--red); }
    .why { flex:1 1 270px; color:var(--text-2); }
    :host([configuring]) { max-height:min(65vh, max(46vh, 100vh - 260px)); }
    .picker header code { flex:1 1 auto; text-align:right; }
    /* Keep a permission change away from a pending Run once button. */
    .reviews:not(:empty) + div .controls { order:-1; margin-left:0; }
    .modes { display:flex; background:var(--paper-2); border-radius:var(--r-control); padding:3px; margin:9px 0; }
    .modes button { flex:1; padding:4px; background:transparent; color:var(--text-2); border:0; }
    .modes [aria-pressed=true] { color:var(--ink); background:var(--sheet); box-shadow:var(--shadow-sm); }
    @container chat (max-width:640px) {
      :host { width:calc(100% - 24px); }
      article { padding:10px; }
      footer { gap:8px; }
    }
  `
  const modeStyle = controls + `
    :host { display:inline-flex; flex:none; }
    button { display:flex; align-items:center; gap:6px; height:32px; padding:0 10px; font-weight:400; }
    button::before { content:'>_'; font:600 13px/1 var(--font-mono); color:var(--text-2); }
    button[aria-expanded=true], .auto, .full { color:var(--ink); background:var(--ink-soft); }
    @media (max-width:760px) { button { height:44px; } }
  `
  const traceStyle = controls + `
    :host { display:block; min-width:0; color:var(--text-2); font:var(--small); overflow-wrap:anywhere; }
    :host([hidden]), [hidden] {display:none}
    .row { display:flex; align-items:baseline; gap:9px; min-height:24px; }
    details { flex:1; min-width:0; }
    summary { display:flex; gap:8px; align-items:center; cursor:pointer; min-height:24px; list-style:none; }
    summary::-webkit-details-marker { display:none; }
    summary::before { content:'›'; color:var(--text-3); font:600 16px/1 var(--font-mono); }
    details[open] summary::before { transform:rotate(90deg); }
    summary:hover { color:var(--text); }
    summary code { font-size:14px; white-space:pre; text-overflow:ellipsis; overflow:hidden; }
    summary span { white-space:nowrap; color:var(--text-3); font-variant-numeric:tabular-nums; }
    summary .running { color:var(--ink); }
    summary .pending, .warning { color:var(--ochre); }
    summary .failed { color:var(--red); }
    .stop { background:transparent; color:var(--red); font:var(--small); padding:1px 8px; }
    .details { border-left:2px solid var(--line); padding-left:12px; margin:4px 0 10px 4px; }
    pre { color:var(--text); margin:4px 0; }
    .output { padding:8px 10px; background:var(--code-bg); border-radius:var(--r-control);
      max-height:24vh; overflow:auto; overscroll-behavior:contain; }
  `
  const labels = { pending:'Review', running:'Running', finished:'Finished', cancelled:'Stopped',
    denied:'Denied', failed:'Failed', blocked:'Blocked' }

  // One subscription per chat. Live turns and saved receipts are just placement
  // targets. None can start, approve or supply parameters for a native job.
  const slots = new Map()
  let session
  const visibleChat = () => /^#\/?free\/([^/?]+)/.exec(location.hash)?.[1] || ''
  const active = s => session === s && s.host.isConnected && visibleChat() === s.chat
  function button(s, label, cls, click) {
    const b = node('button', label, cls)
    b.type = 'button'
    listen(b, 'click', e => {
      if (!e.isTrusted || e.detail > 1 || !active(s) || !b.isConnected || b.disabled || s.busy || s.stale) return
      click()
    })
    return b
  }

  function setStale(s, stale) {
    s.stale = stale
    if (s.toggle) s.toggle.disabled = stale
    for (const b of s.panel.querySelectorAll('button')) b.disabled = stale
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
    const box = node('article', null, 'pending')
    const header = node('header')
    header.setAttribute('role', 'status')
    const lines = command.split(/\r\n?|\n/).length
    header.append(node('strong', 'Run this command?'), node('span', model + ' · ' + (background ? 'Background' : 'Foreground') + (lines > 1 ? ' · ' + lines + ' lines' : '')))
    const folder = node('div', null, 'folder')
    folder.append(node('span', 'Folder'), node('code', workdir),
      button(s, 'Change folder…', 'change', () => send(s, 'command_folder', { id })))
    box.append(header, node('p', reason), node('pre', command), folder)
    if (policy_reason) box.append(node('p', policy_reason, 'why'))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const decide = approve => send(s, 'command_decide', { id, workdir, command, approve })
    actions.append(button(s, 'Deny', '', () => decide(false)), button(s, 'Run once', 'approve', () => decide(true)))
    footer.append(node('span', 'Runs with your permissions, including files, network, SSH agent and keyring access. The model receives the output.', 'risk'), actions)
    box.append(footer)
    return box
  }

  const modes = { ask:'Ask', auto:'Auto', full:'Full access' }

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
    const tabs = node('div', null, 'modes'), body = node('div'), footer = node('footer')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Command mode')
    const actions = node('div', null, 'controls')
    const cancel = button(s, 'Cancel', '', () => closePicker(s))
    const note = node('span', null, 'why')
    footer.append(note, actions)
    box.append(header, tabs, body, footer)
    function select(next) {
      for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.className === next))
      body.replaceChildren()
      const renew = next === 'auto' && mode === 'auto' && login_changed
      if (next === 'ask') {
        body.append(node('p', 'Review each command before it runs.'))
      } else {
        const description = next === 'auto'
          ? 'Square can read filtered workspace files, including hidden ones, and visible files in your home folder. It can run isolated tests, clone public repositories from links you send and query GitHub with your current CLI account. Other commands need approval.'
          : 'Square can run any command, change or delete files, and use the network, SSH agent and keyring without asking.'
        body.append(node('p', description),
          node('p', recipient + ' receives command output, which may include private files and GitHub data.', 'why'))
        if (renew) body.append(node('p', 'Your GitHub CLI configuration changed. Renew Auto to use the current account on future messages.', 'why'))
        if (next === 'full') body.append(node('p', 'Limited or resumed requests may still need review.', 'why'))
      }
      actions.replaceChildren(cancel)
      cancel.textContent = next === mode ? 'Done' : 'Cancel'
      if (next !== mode || renew) {
        const label = renew ? 'Renew Auto' : next === 'ask' ? 'Ask every time' : next === 'auto' ? 'Enable Auto' : 'Enable full access'
        actions.append(button(s, label, 'approve', () =>
          send(s, 'command_mode', { workspace, epoch, mode:next })))
      }
      const scope = next === 'auto' ? 'Remembered for all chats here with this provider and API key.'
        : next === 'full' ? 'All chats here until you switch workspaces or quit.' : 'Applies to new messages in all chats here.'
      note.textContent = scope + (mode === 'auto' && next !== 'auto' ? ' This clears saved Auto access.' : '')
        + (s.cards.size ? ' Pending requests still need review.' : '')
    }
    for (const [id, label] of Object.entries(modes)) {
      tabs.append(button(s, label, id, () => select(id)))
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

  function showMode(s, root) {
    const { mode, workspace, epoch } = s.data
    if (s.toggle?.parentNode === root && s.epoch === epoch && s.workspace === workspace && s.mode === mode) return
    s.config.replaceChildren()
    s.pending.hidden = false
    s.host.removeAttribute('configuring')
    s.mode = mode
    s.workspace = workspace
    s.epoch = epoch
    const b = button(s, mode === 'full' ? 'Full' : modes[mode], mode, () => configure(s))
    b.title = 'Desktop commands · ' + (mode === 'ask' ? 'Ask every time' : modes[mode])
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-expanded', 'false')
    s.toggle = b
    root.replaceChildren(node('style', modeStyle), b)
  }

  // A row follows its job across the handoff from the live turn to the saved
  // tool result. Fetch output only when expanded, once more on terminal state.
  function trace(s, id) {
    const row = node('div', null, 'row'), details = node('details'), summary = node('summary')
    const script = node('code'), label = node('span'), body = node('div', null, 'details')
    const command = node('pre'), folder = node('code'), reason = node('p'), meta = node('div')
    const warning = node('div', null, 'warning'), output = node('pre', null, 'output')
    output.tabIndex = 0
    output.setAttribute('aria-label', 'Command output')
    summary.append(script, label)
    body.append(command, folder, reason, meta, warning, output)
    details.append(summary, body)
    const stop = button(s, 'Stop', 'stop', () => send(s, 'command_stop', { id }))
    row.append(details, stop)
    let status, loading = false, complete = false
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
      stop.hidden = status !== 'running'
      output.hidden = status === 'pending' || status === 'denied' || status === 'blocked'
      const lines = job.command.split('\n')
      set(script, lines.length > 1 ? lines[0] + ' … (' + lines.length + ' lines)' : job.command)
      set(command, job.command)
      set(folder, job.workdir)
      set(reason, [...new Set([job.reason, job.policy_reason].filter(Boolean))].join(' · '))
      const exit = job.exit_code == null ? '' : ' · Exit ' + job.exit_code
      const mode = job.full ? 'Full access' : job.automatic ? 'Automatic' : status === 'pending' ? 'Approval required' : 'Manual review'
      set(meta, mode + (job.background ? ' · Background' : '') + ' · ' + job.model + exit)
      const time = Number.isFinite(job.elapsed_ms) && status !== 'pending'
        ? ' · ' + (job.elapsed_ms < 100 ? '<0.1' : (job.elapsed_ms / 1000).toFixed(1)) + ' s' : ''
      set(label, labels[status] + (status === 'failed' ? exit : '') + time)
      if (label.className !== status) label.className = status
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
      if (status === 'pending' && !job.automatic) {
        pending.add(id)
        // Recreate buttons whenever the reviewed request changes. No approval
        // survives a folder change, and no refresh can overwrite a newer choice.
        const key = JSON.stringify([workdir, command, job.reason, job.policy_reason, job.model, job.background])
        const old = s.cards.get(id)
        if (old?.key !== key) {
          const box = approval(s, job)
          if (old) old.box.replaceWith(box)
          else s.pending.append(box)
          s.cards.set(id, { key, box })
        }
      }
      const target = saved.get(id) || unfinished.get(callKey(job.turn_id, job.call_id)) || turns.get(job.turn_id) ||
        (status === 'pending' || status === 'running' ? orphan : null)
      if (!target) continue
      seen.add(id)
      if (!s.rows.has(id)) s.rows.set(id, trace(s, id))
      const entry = s.rows.get(id)
      if (entry.row.parentNode !== target) target.append(entry.row)
      entry.update(job)
    }
    for (const [id, entry] of s.rows) if (!seen.has(id)) {
      entry.row.remove()
      s.rows.delete(id)
    }
    for (const [id, entry] of s.cards) if (!pending.has(id)) {
      entry.box.remove()
      s.cards.delete(id)
    }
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
        session.toggle?.remove()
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
