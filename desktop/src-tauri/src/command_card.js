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
    .delta { display:inline-flex; gap:5px; font:var(--small); font-variant-numeric:tabular-nums; white-space:nowrap; }
    .plus { color:var(--green-text); }
    .minus { color:var(--red); }
    .change-row { display:flex; align-items:center; gap:8px; width:100%; min-width:0; justify-content:start;
      text-align:left; font:var(--small); padding:7px 8px; }
    .change-row .subject { min-width:0; flex:1; white-space:nowrap; text-overflow:ellipsis; overflow:hidden; unicode-bidi:isolate; }
    .change-row .scope { flex:0 1 auto; max-width:32%; color:var(--text-3); }
    .change-row .state { flex:none; color:var(--text-2); font-weight:600; }
    .change-row .state::before { content:'±'; color:var(--ink); margin-right:6px; font:600 15px/1 var(--font-mono); }
    .change-row::after { content:'›'; color:var(--text-3); font:600 16px/1 var(--font-mono); }
    .change-row[aria-expanded=true]::after { transform:rotate(90deg); }
    .edited { display:flex; flex-wrap:wrap; gap:2px 12px; flex:1 0 100%; min-width:0; padding:0 8px 4px; }
    .files { flex:1 0 100%; min-width:0; max-height:40vh; overflow:auto; overscroll-behavior:contain; padding:0 8px 4px; }
    .files p { margin:4px 0; color:var(--text-3); }
    .file, .all { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; }
    .file .open-file { flex:1 1 150px; }
    .file .said { color:var(--text-3); }
    .files .refused { flex:1 0 100%; margin:0 0 4px; color:var(--ochre); }
    .files .act { font:var(--small); font-weight:600; padding:1px 8px; }
    .all { justify-content:flex-end; padding:2px 0 4px; }
    button.open-file { min-width:0; max-width:100%; padding:2px 0; border:0; background:none; color:var(--ink); font:12.5px/18px var(--font-mono);
      text-align:left; direction:ltr; unicode-bidi:isolate; overflow-wrap:anywhere; }
    button.open-file:enabled:hover { text-decoration:underline; }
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
    /* Decisions stay in view. The command and the reasons scroll above them. */
    footer { position:sticky; bottom:0; background:var(--sheet);
      border-top:1px solid var(--line); margin-top:10px; padding-top:10px; }
    .risk { flex:1 1 270px; color:var(--ochre); }
    .controls { margin-left:auto; gap:7px; }
    .change { color:var(--ink); font:var(--small); font-weight:600; border:0; padding:3px 4px; }
    .approve { background:var(--ink); border-color:transparent; color:var(--on-ink); }
    .approve:enabled:hover { color:var(--on-ink); filter:brightness(1.1); }
    .error { color:var(--red); }
    .why { flex:1 1 270px; color:var(--text-2); }
    :host([configuring]) { max-height:min(65vh, max(46vh, 100vh - 260px)); }
    @media (max-height:640px) {
      :host([configuring]), :host([reviewing]) { max-height:65vh; }
      article:is(.picker,.pending) { margin-top:4px; padding-block:6px; }
      article footer { margin-top:6px; padding-top:6px; }
      article p, article .modes { margin-block:4px; }
      .pending pre { margin-block:4px; padding-block:6px; }
    }
    .picker header code { flex:1 1 auto; text-align:right; }
    input[type=checkbox] { margin:0; accent-color:var(--ink); width:15px; height:15px; }
    .edit-consent, .changes label { display:flex; align-items:center; gap:8px; font-weight:600; cursor:pointer; padding:6px 0; }
    .changes strong::before { content:'±'; }
    .changes header { gap:8px; }
    .changes .state { font:var(--label); }
    .changes .file { margin-top:10px; border:1px solid var(--line); border-radius:var(--r-control); overflow:hidden; }
    .file-title { display:flex; flex-wrap:wrap; gap:5px 10px; align-items:baseline; background:var(--paper-2); padding:6px 10px; }
    .file-title .open-file { flex:1 1 150px; }
    .file-title code { min-width:0; flex:1 1 150px; overflow-wrap:anywhere; }
    .file .status { padding:4px 10px; color:var(--text-2); }
    .file label { margin:0 10px; }
    .changes pre { color:var(--text); white-space:pre; margin:0; padding:0; border-radius:0; overflow:auto; }
    .changes pre span { display:block; min-width:max-content; padding:0 9px; }
    .changes pre .plus { background:var(--green-soft); }
    .changes pre .minus { background:var(--red-soft); }
    .changes pre .context { color:var(--text-2); }
    .changes .off pre { opacity:.58; }
    .changes .change-row { margin-top:6px; }
    .changes .turn { padding-top:10px; }
    .changes .turn + .turn { border-top:1px solid var(--line); margin-top:12px; }
    .turn-title { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 10px; font:var(--label); }
    .turn-title time { margin-left:auto; color:var(--text-3); font:var(--small); }
    .changes .activity code { display:block; white-space:pre-wrap; overflow-wrap:anywhere; }
    .changes .jump { display:flex; gap:6px; overflow:auto; padding:3px; }
    .changes .jump button { flex:none; max-width:80%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .changes .snapshot { margin:9px 0; padding:8px 0; border-radius:var(--r-control); }
    .changes .request { white-space:pre-wrap; margin:9px 0; color:var(--text); }
    .changes details summary { cursor:pointer; padding:6px 0; color:var(--ink); }
    .changes .check-line { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 10px; }
    .changes .check-line small { color:var(--text-3); overflow-wrap:anywhere; }
    .changes .check-line { margin:5px 0; padding:6px 9px; border-left:3px solid var(--ink);
      background:var(--ink-soft); border-radius:4px; }
    .changes .check-line.stale { border-color:var(--ochre); background:var(--paper-2); }
    .changes .check-line .why { flex-basis:100%; }
    .changes .check-line summary { color:var(--text-2); padding:0; }
    .changes .results > summary { display:flex; flex-wrap:wrap; gap:4px 10px; color:var(--text-2); }
    .changes .check-line details { flex-basis:100%; }
    .changes .diff-mark { color:inherit; font-weight:700; border-radius:2px;
      background:color-mix(in srgb, currentColor 20%, transparent); }
    .changes .snapshot-label { margin-top:10px; font:var(--label); color:var(--text-2); }
    .changes .export { width:100%; min-height:100px; color:var(--text); font:13px/18px var(--font-mono);
      border:1px solid var(--line); background:var(--code-bg); border-radius:var(--r-control); }
    .changes footer { padding-bottom:8px; }
    .changes.awaiting .diff { max-height:min(24vh, 260px); overflow:auto; }
    .changes.awaiting header code { min-width:0; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .changes.awaiting footer { padding-bottom:0; gap:5px; }
    .changes.awaiting footer .why { flex-basis:auto; }
    .changes.awaiting .controls { gap:5px; }
    .changes.awaiting .controls button { padding:5px 9px; }
    .link strong::before { content:none; }
    .link .path { display:block; font-size:14px; padding:9px 10px; margin:9px 0 6px;
      border-radius:var(--r-control); background:var(--code-bg); }
    .link .why { font:var(--label); }
    .link .change { padding-left:0; }
    .link .here { display:flex; flex-wrap:wrap; gap:4px 16px; }
    .link .unsaved { margin:9px 0; padding:8px 11px; border-left:3px solid var(--ochre); background:var(--paper-2); border-radius:4px; }
    .link .unsaved p { margin:0; }
    .link .unsaved ul { margin:4px 0; padding-left:18px; max-height:16vh; overflow:auto; overflow-wrap:anywhere; }
    .folders { margin:9px 0; border:1px solid var(--line); border-radius:var(--r-control); overflow:hidden; }
    .folders .known { max-height:34vh; overflow:auto; overscroll-behavior:contain; padding:4px; }
    .folders h4 { margin:6px 8px 2px; font:var(--label); color:var(--text-2); }
    .folders p { margin:6px 8px; }
    .folders .known-folder { display:flex; align-items:center; gap:9px; width:100%; min-height:32px; padding:5px 8px; border:0;
      background:transparent; text-align:left; font:var(--ui); font-weight:500; }
    .folders .known-folder:enabled:hover { background:var(--hover); color:var(--text); }
    .folders .known-folder span { flex:1; min-width:0; overflow-wrap:anywhere; }
    .folders .known-folder small { font:var(--small); color:var(--text-2); }
    .folders .known-folder > small { flex:none; color:var(--text-3); }
    .folders .explore { border-top:1px solid var(--line); border-radius:0; padding-left:12px; }
    .link summary { cursor:pointer; font:var(--small); color:var(--text-2); }
    /* Keep a permission change away from a pending Run once button. */
    .reviews:not(:empty) ~ .config .controls { order:-1; margin-left:0; }
    /* An open panel covers the questions of a turn, never the fact that one waits. */
    .waiting { display:none; position:sticky; top:0; z-index:1; align-items:center; gap:10px; padding:6px 14px;
      background:var(--ink-soft); border-radius:var(--r-card); color:var(--ink); font-weight:600; }
    .waiting button { margin-left:auto; }
    .reviews[hidden]:not(:empty) + .waiting { display:flex; }
    .modes { display:flex; background:var(--paper-2); border-radius:var(--r-control); padding:3px; margin:9px 0; }
    .modes button { flex:1; padding:4px; background:transparent; color:var(--text-2); border:0; }
    .modes [aria-pressed=true] { color:var(--ink); background:var(--sheet); box-shadow:var(--shadow-sm); }
    .code .modes { flex-wrap:wrap; }
    .code .summary { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:8px 0; }
    .code .summary p { margin:0; flex:1 1 200px; }
    .code .summary small { font:var(--label); color:var(--ink); }
    .code .modes button { min-height:30px; }
    .code .modes button[aria-pressed=false]:hover { color:var(--text); background:var(--hover); }
    .picker.link .location { font:var(--small); color:var(--text-2); overflow:hidden; text-overflow:ellipsis;
      white-space:nowrap; min-width:0; max-width:42%; }
    .picker.link .location + .change { margin-left:auto; }
    .code label { display:flex; align-items:center; gap:7px; cursor:pointer; padding:4px 0; }
    .scope-tools, .path-list, .path-nav, .entry { display:flex; gap:6px; align-items:center; }
    .scope-tools { justify-content:space-between; flex-wrap:wrap; }
    .scope-tools button, .path-list button, .path-nav button, .entry button {
      display:flex; align-items:center; gap:8px; padding:5px 8px; border:0;
      font:var(--small); background:transparent; min-width:0; color:var(--text); }
    .scope-tools button { color:var(--ink); font-weight:600; }
    .scope-tools button:hover, .entry button:hover, .path-nav button:hover { background:var(--hover); }
    .scope-tools .browse { background:var(--ink-soft); }
    .browse::after, .nest::after { content:''; margin:0 3px 0 auto; width:6px; height:6px; flex:none;
      border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:rotate(-45deg); }
    .browse[aria-expanded=true]::after { transform:rotate(45deg); }
    .dir::before { content:''; flex:none; width:16px; height:14px; background:var(--ink);
      clip-path:polygon(0 7%,38% 7%,51% 24%,100% 24%,100% 96%,0 96%,0 7%,10% 18%,10% 84%,90% 84%,90% 35%,46% 35%,34% 18%,10% 18%); }
    .path-list { flex-wrap:wrap; max-height:12vh; overflow:auto; }
    .path-list:not(:empty) { padding:5px 2px; }
    .path-list button { background:var(--paper-2); gap:5px; max-width:100%; }
    .path-list button::after { content:'×'; color:var(--text-2); }
    .path-list span, .entry span, .path-nav span { text-align:left; direction:ltr; unicode-bidi:isolate;
      white-space:pre-wrap; overflow-wrap:anywhere; }
    .path-browser { margin-top:5px; border:1px solid var(--line); border-radius:var(--r-control); overflow:hidden; }
    .path-nav { background:var(--paper-2); padding:3px 6px; }
    .path-nav button { flex:none; color:var(--ink); font-weight:600; }
    .path-nav span { color:var(--text-2); font:var(--label); margin:4px; }
    .path-entries { max-height:clamp(110px,21vh,260px); overflow:auto; overscroll-behavior:contain; padding:4px; }
    .path-entries p { margin:5px 8px; color:var(--text-2); }
    .entry { gap:0; border-radius:var(--r-control); }
    .entry:has([aria-checked=true]) { background:var(--ink-soft); }
    .entry button { min-height:31px; }
    .entry button:last-child { flex:1; }
    .entry button[role=checkbox]::before { content:''; width:14px; height:14px; flex:none;
      border:1px solid var(--line-strong); border-radius:4px; }
    .entry button[aria-checked=true]::before { content:'✓'; background:var(--ink); color:var(--on-ink);
      border-color:var(--ink); font:700 12px/14px var(--font-ui); text-align:center; }
    .entry small { font:var(--label); color:var(--text-2); }
    .entry button[role=checkbox] small { margin-left:auto; }
    .code [aria-disabled=true] { opacity:.5; cursor:default; }
    .picker.code [hidden] { display:none; }
    @container chat (max-width:640px) {
      :host { width:calc(100% - 24px); }
      article { padding:10px; }
      footer { gap:8px; }
    }
  `
  const modeStyle = controls + `
    :host { display:inline-flex; flex:none; gap:3px; }
    button { display:flex; align-items:center; gap:6px; height:32px; padding:0 8px; font-weight:500;
      background:transparent; color:var(--text-2); border-color:transparent; }
    button:enabled:hover { background:var(--hover); border-color:transparent; }
    button::before { content:'>_'; font:600 13px/1 var(--font-mono); color:var(--text-2); }
    button[aria-expanded=true], .auto, .full { color:var(--ink); background:var(--ink-soft); }
    button.code::before, button.link-code::before { content:'‹›'; font-size:16px; }
    button.view-changes::before { content:'±'; color:var(--ink); font-size:16px; }
    button.code.selected { color:var(--ink); background:var(--ink-soft); border-radius:var(--r-control) 0 0 var(--r-control); }
    button.reset { margin-left:-3px; background:var(--ink-soft); color:var(--ink); border-radius:0 var(--r-control) var(--r-control) 0; padding:0 6px; font-size:17px; }
    button.reset::before { content:none; }
    button[hidden] { display:none; }
    @media (max-width:760px) { button { height:44px; padding-inline:6px; } }
    @container chat (max-width:580px) { button::before, button.code::before, button.link-code::before { content:none; } }
  `
  const folderStyle = controls + `
    .group { display:flex; align-items:center; min-width:0; max-width:100%; border-radius:var(--r-control); }
    button { display:flex; align-items:center; gap:6px; min-width:0; height:32px; padding:0 7px;
      font-weight:500; max-width:210px; color:var(--text-2); background:transparent; border-color:transparent; }
    button:enabled:hover { background:var(--hover); border-color:transparent; }
    button::before { content:''; flex:none; width:15px; height:14px; background:currentColor;
      clip-path:polygon(0 7%,38% 7%,51% 24%,100% 24%,100% 96%,0 96%,0 7%,10% 18%,10% 84%,90% 84%,90% 35%,46% 35%,34% 18%,10% 18%); }
    span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; direction:ltr; unicode-bidi:isolate-override; }
    .linked { color:var(--ink); background:var(--ink-soft); }
    .linked button { color:inherit; }
    .manage { flex:none; justify-content:center; width:28px; padding:0; }
    .manage::before { background:none; clip-path:none; width:7px; height:7px; margin-top:-3px;
      border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:rotate(45deg); }
    button[aria-expanded=true] { background:var(--hover); color:var(--ink); }
    .missing { color:var(--ochre); }
    @media (max-width:760px) { button { height:44px; } .manage { width:32px; } }
    @container chat (max-width:580px) {
      button { padding:0 5px; }
      .linked .browse::before { content:none; }
      .workspace span { display:none; }
    }
  `
  const traceStyle = controls + `
    :host { display:block; min-width:0; color:var(--text-2); font:var(--small); overflow-wrap:anywhere; }
    :host([hidden]), :host([folded]), [hidden], .row[folded] {display:none}
    :host([collapsed]) ::slotted(.thinking) { display:none; }
    .history { display:flex; align-items:center; gap:9px; max-width:100%; min-height:30px; padding:3px 4px;
      border:0; background:transparent; color:var(--text-2); font:var(--small); text-align:left; }
    .history:hover { background:var(--hover); }
    .history::before { content:'>_'; font:600 12px/16px var(--font-mono); text-align:center;
      border:1px solid currentColor; border-radius:4px; width:19px; flex:none; }
    .history::after { content:'›'; color:var(--text-3); font:600 16px/1 var(--font-mono); }
    .history[aria-expanded=true]::after { transform:rotate(90deg); }
    .history strong { flex:none; font-weight:550; }
    .history span { flex:0 0 auto; max-width:42%; color:var(--ochre); font-weight:550; }
    .history code { white-space:pre; text-overflow:ellipsis; overflow:hidden; color:var(--text-3); }
    .row { display:flex; align-items:baseline; gap:9px; min-height:24px; }
    .row:has(.edited, .files) { flex-wrap:wrap; row-gap:0; }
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
    denied:'Denied', failed:'Failed', blocked:'Blocked', unknown:'Unknown' }

  function checkLabel(job) {
    const state = job.evidence?.state
    if (job.status === 'running') return job.stop_requested ? 'Stopping…'
      : job.started_at_ms == null ? 'Preparing check' : 'Checking'
    if (job.status === 'pending') return 'Awaiting approval'
    const outcome = job.exit_code == null ? labels[job.status] || 'Unknown' : 'Exit ' + job.exit_code
    const scope = {earlier_version:'Files changed since', partial:'Files unchanged since', not_run:'Not run'}
    return outcome + ' · ' + (scope[state] || 'Files not compared')
  }

  // One subscription per chat. Live turns and saved receipts are just placement
  // targets. None can start, approve or supply parameters for a native job.
  const slots = new Map()
  // The text of an unsent draft can return when switching chats. Remember
  // only that its scope expired, never the paths or the one-use consent.
  const expired = new Set()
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
    if (s.viewChanges) s.viewChanges.disabled = stale
    if (s.code) s.code.disabled = s.reset.disabled = stale
    if (s.folder) s.folder.disabled = stale
    if (s.browse) s.browse.disabled = stale
    for (const b of s.panel.querySelectorAll('button:not(.changes button)')) b.disabled = stale
  }

  async function send(s, action, args) {
    s.busy = true
    setStale(s, true)
    s.error.textContent = ''
    s.revision++
    try {
      await invoke(action, args)
      if (active(s) && (action === 'command_mode' || action === 'command_link')) closePicker(s)
      if (action === 'command_link' && args.token) tellLinked(s)
    } catch (error) {
      s.error.textContent = String(error)
    } finally {
      s.busy = false
      refresh(s)
    }
  }

  function approval(s, job) {
    // `network` is there when the command runs without it.
    const { id, workdir, model, background, reason, command, policy_reason, network } = job
    const box = node('article', null, 'pending')
    const header = node('header')
    header.setAttribute('role', 'status')
    const lines = command.split(/\r\n?|\n/).length
    header.append(node('strong', 'Run this command?'), node('span', model + ' · ' + (background ? 'Background' : 'Foreground') + (lines > 1 ? ' · ' + lines + ' lines' : '')))
    const folder = node('div', null, 'folder')
    folder.append(node('span', 'Folder'), node('code', workdir),
      button(s, 'Change folder…', 'change', () => send(s, 'command_folder', { id })))
    box.append(header, node('p', reason), folder)
    if (policy_reason) box.append(node('p', policy_reason, 'why'))
    box.append(node('pre', command))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const decide = approve => send(s, 'command_decide', { id, workdir, command, approve })
    actions.append(button(s, 'Deny', '', () => decide(false)), button(s, 'Run once', 'approve', () => decide(true)))
    footer.append(node('span', (network ? 'Uses your files, SSH agent and keyring. The network is off for this message.'
      : 'Uses your files, network, SSH agent and keyring.') + ' The model receives the output. Square cannot undo shell commands.', 'risk'), actions)
    box.append(footer)
    return box
  }

  // Ask opens a linked folder only once the user agrees, for one message or the conversation.
  function readRequest(s, {turn, model}) {
    const {workspace, provider, epoch} = s.data
    const box = node('article', null, 'pending link'), header = node('header')
    header.setAttribute('role', 'status')
    header.append(node('strong', 'Let Square read this folder?'), node('span', model))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const decide = (allow, remember) => send(s, 'command_read', {epoch, turn, allow, remember})
    actions.append(button(s, 'Deny', '', () => decide(false, false)),
      button(s, 'This message', '', () => decide(true, false)),
      button(s, 'This conversation', 'approve', () => decide(true, true)))
    footer.append(node('span', 'Reading only. You still review each edit and command.', 'why'), actions)
    box.append(header, node('code', workspace, 'path'), node('p', recipientLabel(provider) +
      ' receives the files that Square opens for your request. Common credential files are left out.'), footer)
    return box
  }

  const modes = { ask:'Ask', auto:'Auto', full:'Full access' }
  const recipientLabel = value => value === 'openrouter' ? 'OpenRouter' : value === 'mistral'
    ? 'Mistral' : value || 'Your model provider'

  /** The keyboard is in a text of the page: linking a folder takes time, and the user may have gone on typing. */
  const typing = () => !!document.activeElement?.matches('input, textarea, [contenteditable="true"]')
  function closePicker(s) {
    s.config.replaceChildren()
    s.pending.hidden = false
    s.host.removeAttribute('configuring')
    s.opener?.setAttribute('aria-expanded', 'false')
    if (!typing()) s.opener?.focus({preventScroll:true})
    s.opener = null
    s.undecided = ''
  }
  /** The user has just linked a folder here: the page shows its files. */
  function tellLinked(s) {
    if (active(s)) s.folderHost?.dispatchEvent(new Event('linked'))
  }

  /** Files of the folder linked here with unsaved text. The page holds the text, so it names them. */
  function unsavedHere(s) {
    const {linked, revision} = s.data, prefix = 'folder:' + revision + ':', paths = []
    if (!linked || !revision) return paths
    for (const key of window.squareUnsavedPaths?.() ?? [])
      if (typeof key === 'string' && key.startsWith(prefix)) paths.push(key.slice(prefix.length))
    return paths
  }
  /** Those left behind when `folder` is linked instead. The page carries on the texts of a repository inside the folder
   * linked now once that repository is linked itself (FOLDER_RELINKED in folder.ts). */
  function leftBehind(s, folder) {
    const inside = s.data.workspace.replace(/\/$/, '') + '/'
    const kept = folder.startsWith(inside) ? folder.slice(inside.length) + '/' : null
    return unsavedHere(s).filter(path => kept === null || !path.startsWith(kept))
  }

  function unsavedNote(paths) {
    const box = node('div', null, 'unsaved'), names = node('ul')
    box.setAttribute('role', 'alert')
    for (const path of paths) names.append(node('li', path))
    box.append(node('p', paths.length === 1 ? 'This file has unsaved changes:' : 'These files have unsaved changes:'), names,
      node('p', 'The text stays open for you to copy, but it can no longer be saved in the current folder. To save it there, cancel first.'))
    return box
  }

  // The page can open a conversation or browse Square storage. Only the
  // trusted card can choose a checkout and confirm its one-use native token.
  let newFolderChat
  /** Open the menu. A conversation is needed first: its link belongs to it. */
  function linkMenu(s, opener) {
    if (s.chat) return s.opener === opener ? closePicker(s) : folderPanel(s, null, opener)
    s.folderHost.dispatchEvent(new CustomEvent('newfolder', {
      detail: id => { if (active(s)) newFolderChat = id },
    }))
  }

  /** `action`: the system's picker, or a folder of the menu. `direct`: link it without another question, unless
   * unsaved text would be left behind. `epoch` is the one the menu was drawn with, so what it said still holds. */
  async function pickFolder(s, action = 'command_pick', args = {}, direct = false) {
    if (!s.chat) return linkMenu(s)
    const epoch = args.epoch ?? s.data.epoch
    s.busy = true
    setStale(s, true)
    s.error.textContent = ''
    s.revision++
    try {
      const selected = await invoke(action, {...args, epoch})
      // Never go on in another conversation: the next request would be made there.
      if (active(s) && selected) {
        if (direct && !leftBehind(s, selected.path).length) {
          await invoke('command_link', {epoch, token:selected.token})
          if (active(s)) closePicker(s)
          tellLinked(s)
        } else {
          folderPanel(s, selected)
          s.undecided = 'Link the folder or cancel, then send your message.'
        }
      }
    } catch (error) {
      s.error.textContent = String(error)
    } finally {
      s.busy = false
      refresh(s)
    }
  }

  /** Link a repository that the explorer shows inside the linked folder. The bridge calls it on a real click on a Link
   * button (data-square-act), with what that button named. */
  async function linkNested({folder, path}) {
    const s = session
    if (!s?.chat || !s.folder || s.busy || s.stale) throw Error('Square is still checking this folder. Try again.')
    if (!s.data.linked || s.data.revision !== folder) throw Error('This conversation is now linked to another folder.')
    await pickFolder(s, 'command_nested', {path}, true)
  }

  const dates = new Intl.RelativeTimeFormat('en', {numeric:'auto'})
  function ago(ms) {
    const day = at => new Date(at).setHours(0, 0, 0, 0)
    const days = Math.min(0, Math.round((day(ms) - day(Date.now())) / 86400000))
    if (days < -30) return new Date(ms).toLocaleDateString('en', {day:'numeric', month:'short', year:'numeric'})
    const text = dates.format(days, 'day')
    return text[0].toUpperCase() + text.slice(1)
  }

  /** The folders of the project, then the others, then the system's picker. */
  function folderList(s, epoch) {
    const box = node('div', null, 'folders'), lists = node('div', null, 'known')
    const wait = node('p', 'Looking for your folders…', 'why')
    lists.append(wait)
    box.append(lists, button(s, 'Explore…', 'known-folder dir explore', () => pickFolder(s, 'command_pick', {epoch})))
    // The page knows which conversations are in the project. That only sorts the list.
    let project = []
    s.folderHost.dispatchEvent(new CustomEvent('projectchats', {
      detail: ids => { project = Array.from(ids, String) },
    }))
    const row = folder => {
      const {id, path, place, chats, linked_ms, inside_storage} = folder
      const b = button(s, null, 'known-folder dir', () => pickFolder(s, 'command_known', {epoch, id, path}, true))
      const text = node('span'), end = chats ? chats + (chats === 1 ? ' conversation' : ' conversations') : ago(linked_ms)
      text.append(node('bdi', folderName(path)), ' ', node('small', place + (inside_storage ? ' · in the Square workspace, visible to its other chats' : '')))
      b.append(text, node('small', end))
      b.title = path
      b.setAttribute('aria-label', 'Link ' + folderName(path) + ' · ' + path + ' · ' + end)
      return b
    }
    invoke('command_folders', {epoch, project}).then(found => {
      if (!active(s) || !box.isConnected) return
      lists.replaceChildren()
      for (const [title, folders] of [['Already used in this project', found.project], ['Recent', found.recent]]) {
        if (!folders.length) continue
        const group = node('div')
        group.setAttribute('role', 'group')
        group.setAttribute('aria-label', title)
        group.append(node('h4', title))
        for (const folder of folders) group.append(row(folder))
        lists.append(group)
      }
      if (s.stale) setStale(s, true)
      if (!lists.childElementCount) lists.append(node('p', 'Folders you link will be listed here.', 'why'))
    }).catch(() => { wait.textContent = 'Your folders could not be listed. Explore… still works.' })
    return box
  }

  function accessText({mode, allow_edits}) {
    return mode === 'full' ? 'Full access · Commands can run outside this folder without approval.'
      : mode === 'auto' ? 'Auto · ' + (allow_edits ? 'Routine edits are automatic.' : 'Review edits first.')
      : 'Ask · Square asks before it reads files, edits them or runs a command.'
  }

  function folderPanel(s, selected, opener = s.folder) {
    const {workspace, branch, linked, disconnected, epoch, provider} = s.data
    const box = node('article', null, 'picker link')
    const header = node('header')
    header.append(node('strong', selected ? 'Link this folder to the conversation?' : disconnected
      ? 'Reconnect this folder' : linked ? 'Linked folder' : s.chat ? 'Link a folder' : 'Square workspace'))
    const ref = selected ? selected.branch : branch
    if (ref) header.append(node('code', ref))
    box.append(header)
    const unsaved = selected ? leftBehind(s, selected.path) : []
    if (selected || linked || !s.chat) box.append(node('code', selected?.path || workspace, 'path'))
    if (selected) {
      box.append(node('p', recipientLabel(provider) + ' · ' + accessText(selected)))
      if (selected.inside_storage) box.append(node('p', 'This folder is also visible to other workspace chats.', 'why'))
      if (unsaved.length) box.append(unsavedNote(unsaved))
    } else if (disconnected) {
      box.append(node('p', 'The folder moved or changed. Choose it again or unlink it before running commands.'))
    } else if (!linked) {
      box.append(node('p', 'Link a folder to work on local code in this chat.'))
    }
    if (!selected && linked) {
      const here = node('div', null, 'here')
      if (!disconnected) here.append(
        button(s, revealLabel, 'change', () => send(s, 'command_reveal', {epoch})),
        button(s, 'Focus next message…', 'change', () => codePanel(s)))
      here.append(button(s, 'Unlink', 'change', () => unlinkFolder(s, epoch)))
      box.append(here)
    }
    const footer = node('footer'), actions = node('div', null, 'controls')
    if (!selected && s.chat) {
      box.append(folderList(s, epoch),
        node('p', 'With a linked folder: ' + recipientLabel(provider) + ' · ' + accessText(s.data), 'why'))
    }
    if (s.data.jobs.some(j => j.status === 'running'))
      box.append(node('p', 'Running commands stay in their original folders.', 'why'))
    if (!selected) footer.append(button(s, 'Switch Square workspace…', 'change', () => {
      closePicker(s)
      s.folderHost.dispatchEvent(new Event('workspace'))
    }))
    if (selected) {
      actions.append(button(s, 'Cancel', '', () => closePicker(s)),
        button(s, unsaved.length ? 'Change folder anyway' : 'Link folder', 'approve',
          () => send(s, 'command_link', {epoch, token:selected.token})))
    } else {
      actions.append(button(s, 'Done', '', () => closePicker(s)))
      if (!s.chat) actions.append(button(s, 'Link folder…', 'approve', () => linkMenu(s)))
    }
    footer.append(actions)
    box.append(footer)
    // The keyboard goes to the menu, not to one of its buttons: a key held down must not choose a folder.
    const menu = !selected && s.chat
    if (menu) box.tabIndex = -1
    openPicker(s, box, opener, menu ? box : unsaved.length ? actions.firstChild : actions.lastChild)
  }

  function unlinkFolder(s, epoch) {
    const unsaved = unsavedHere(s), unlink = () => send(s, 'command_link', {epoch, token:null})
    if (!unsaved.length) return unlink()
    const box = node('article', null, 'picker link'), header = node('header')
    header.append(node('strong', 'Unlink this folder?'))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const cancel = button(s, 'Cancel', '', () => closePicker(s))
    actions.append(cancel, button(s, 'Unlink anyway', 'approve', unlink))
    footer.append(actions)
    box.append(header, node('code', s.data.workspace, 'path'), unsavedNote(unsaved), footer)
    openPicker(s, box, s.folder, cancel)
    s.undecided = 'Unlink the folder or cancel, then send your message.'
  }

  const revealLabel = /Mac/.test(navigator.platform) ? 'Show in Finder' : 'Show in file manager'
  function folderName(path) {
    return path.split(/^Win/.test(navigator.platform) ? /[\\/]/ : '/').pop() || path
  }

  function showFolder(s, host, root) {
    const {workspace, linked, disconnected, epoch, branch} = s.data
    const version = JSON.stringify([workspace, linked, disconnected, epoch, branch])
    if (s.folder?.getRootNode() === root && s.version === version) return
    s.version = version
    s.folderHost = host
    const split = linked && !disconnected
    const group = node('div', null, split ? 'group linked' : 'group')
    s.browse = null
    if (split) {
      const browse = button(s, null, 'browse', () => host.dispatchEvent(new Event('files')))
      browse.append(node('span', folderName(workspace)))
      browse.title = 'Browse ' + folderName(workspace) + ' · ' + workspace
      browse.setAttribute('aria-label', browse.title)
      group.append(browse)
      s.browse = browse
    }
    const b = button(s, null, disconnected ? 'missing' : split ? 'manage' : 'workspace', () => {
      if (s.opener === b) closePicker(s)
      else folderPanel(s)
    })
    if (!split) b.append(node('span', disconnected ? 'Reconnect folder' : 'Workspace'))
    b.title = (disconnected ? 'Reconnect folder' : split ? 'Manage linked folder' : 'Square workspace') + ' · ' + workspace + (branch ? ' · ' + branch : '')
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-expanded', 'false')
    if (s.opener === s.folder && s.folder) closePicker(s)
    s.folder = b
    group.append(b)
    root.replaceChildren(node('style', folderStyle), group)
    if (s.chat && s.chat === newFolderChat) {
      newFolderChat = null
      queueMicrotask(() => { if (active(s)) folderPanel(s) })
    }
  }

  function configure(s) {
    if (s.opener === s.toggle) return closePicker(s)
    // Keep the reviewed workspace and epoch together. A refresh with a
    // different grant discards this whole panel, including unsubmitted edits.
    const { workspace, epoch, mode, provider, login_changed, allow_edits } = s.data
    const recipient = recipientLabel(provider)
    const box = node('article', null, 'picker'), header = node('header')
    header.append(node('strong', 'Command permissions'), node('span', 'All chats · All workspaces', 'why'))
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
      const clearSaved = next === 'ask' && mode === 'ask' && s.data.inactive_choice
      if (next === 'ask') {
        body.append(node('p', 'Review each command and edit first. Square also asks once before it reads a linked folder.'))
        if (clearSaved) body.append(node('p', 'A saved choice is inactive. Clear it to keep Ask even when you reconnect or restart.', 'why'))
        if (s.data.disconnected) body.append(node('p', 'Reconnect the folder to run commands.', 'why'))
        else if (!s.data.can_elevate) body.append(node('p', 'Auto and Full need a provider key and an eligible folder.', 'why'))
      } else {
        const description = next === 'auto'
          ? 'Square can read filtered workspace files, including hidden ones, and visible files in your home folder. It can run isolated tests, clone public repositories from links you send and query GitHub with your current CLI account. Other commands need approval.'
          : 'Square can run any command, change or delete files, and use the network, SSH agent and keyring without asking.'
        body.append(node('p', description),
          node('p', 'The selected provider (' + recipient + ') receives command output, which may include private files and GitHub data.', 'why'))
        if (renew) body.append(node('p', 'Your GitHub CLI configuration changed. Renew Auto to use the current account on future messages.', 'why'))
        if (next === 'full') body.append(node('p', 'Square cannot undo shell commands. Limited or resumed requests may still need review.', 'why'))
      }
      const edit = next === 'auto' ? node('input') : null
      if (edit) {
        edit.type = 'checkbox'
        edit.checked = !!allow_edits
        const label = node('label', null, 'edit-consent')
        label.append(edit, 'Allow reversible edits in all linked folders')
        body.append(label, node('p', 'Square can create and edit regular text files. Deletions and sensitive changes still need review.', 'why'))
        listen(edit, 'change', updateActions)
      }
      function updateActions() {
        actions.replaceChildren(cancel)
        const changed = edit && edit.checked !== !!allow_edits
        s.undecided = next === mode && !changed ? '' : 'Confirm the new permission or cancel, then send your message.'
        cancel.textContent = next === mode && !changed ? 'Done' : 'Cancel'
        note.textContent = next === 'ask' && (mode !== 'ask' || clearSaved)
          ? 'Clears saved access across Square Desktop.'
          : 'Remembered after restart, even if you switch providers.'
        if (next === mode && !renew && !changed && !clearSaved) return
        note.textContent += ' Applies to new messages. Pending commands are cancelled.'
        const label = clearSaved ? 'Clear saved access' : renew ? 'Renew Auto' : next === mode ? 'Save changes'
          : next === 'ask' ? 'Ask every time' : next === 'auto' ? 'Enable Auto' : 'Enable full access'
        actions.append(button(s, label, 'approve', () =>
          send(s, 'command_mode', { workspace, epoch, mode:next, allow_edits:edit?.checked })))
      }
      updateActions()
    }
    for (const [id, label] of Object.entries(modes)) {
      if (id !== 'ask' && (s.data.disconnected || !s.data.can_elevate)) continue
      tabs.append(button(s, label, id, () => select(id)))
    }
    select(mode)
    openPicker(s, box, s.toggle, tabs.querySelector('[aria-pressed=true]'))
  }

  function openPicker(s, box, opener, focus) {
    s.opener?.setAttribute('aria-expanded', 'false')
    s.opener = opener
    if (opener !== s.toggle) s.undecided = ''
    listen(box, 'keydown', e => {
      if (e.key === 'Escape' && !s.busy && !s.stale) closePicker(s)
    })
    s.pending.hidden = true
    s.host.setAttribute('configuring', '')
    s.config.replaceChildren(box)
    opener.setAttribute('aria-expanded', 'true')
    box.scrollIntoView({block:'nearest'})
    if (!typing()) focus?.focus({preventScroll:true})
  }

  const intents = { inspect:'Inspect', plan:'Plan', review:'Review', edit:'Edit' }
  function expireCode(s) {
    if (s.inspection) expired.add(s.chat)
    s.inspection = null
  }

  function clearReminder(s) {
    expired.delete(s.chat)
    s.reminder.replaceChildren()
  }

  function showReminder(s) {
    if (!expired.has(s.chat)) return
    const box = node('article', null, 'controls')
    box.setAttribute('role', 'alert')
    box.append(node('span', 'The selection expired. Open Focus next message in the folder menu or clear the selection.', 'why'),
      button(s, 'Clear selection', '', () => clearReminder(s)))
    s.reminder.replaceChildren(box)
  }

  function chooseCode(s, selection) {
    s.inspection = selection
    const b = s.code
    b.hidden = !selection
    b.classList.toggle('selected', !!selection)
    const targets = selection?.targets
    const paths = targets?.map(t => t.path ? t.path + (t.kind === 'tree' ? '/' : '') : 'Linked folder')
    const label = selection?.intent === 'edit_only' ? 'Edit · No shell' : intents[selection?.intent]
    b.textContent = selection?.review_token ? 'Review snapshot'
      : selection ? label + (targets[0].path ? ' · ' + targets.length : '') : 'Code'
    b.title = selection ? 'Next message · ' + label + ' · ' + paths.join(', ')
                        : 'Inspect code or focus the next message'
    b.setAttribute('aria-label', selection ? b.title : 'Code · ' + b.title)
    s.reset.hidden = !selection
  }

  function pathPicker(s, changed) {
    const {epoch, workspace} = s.data
    const chosen = new Map((s.inspection?.targets || []).filter(t => t.path).map(t => [t.path, t.kind]))
    let limited = !!chosen.size
    const box = node('div'), tools = node('div', null, 'scope-tools')
    const browse = button(s, '', 'browse dir', () => {
      if (!browser.hidden) {
        browser.hidden = true
      } else {
        limited = true
        browser.hidden = false
        open(directory)
      }
      update()
    })
    const whole = button(s, 'Entire folder', '', () => {
      limited = false
      chosen.clear()
      browser.hidden = true
      update()
      browse.focus()
    })
    tools.append(browse, whole)
    const selection = node('div', null, 'path-list'), browser = node('div', null, 'path-browser')
    const nav = node('div', null, 'path-nav'), entries = node('div', null, 'path-entries')
    browser.hidden = true
    browser.append(nav, entries)
    box.append(tools, selection, browser)

    let directory = '', revision = 0
    function update() {
      browse.textContent = chosen.size ? chosen.size + ' selected' : 'Choose files or folders'
      browse.setAttribute('aria-expanded', String(!browser.hidden))
      whole.hidden = !limited
      selection.replaceChildren()
      for (const [path,kind] of chosen) {
        const remove = button(s, '', kind === 'tree' ? 'dir' : '', () => {
          chosen.delete(path)
          update()
          browse.focus()
        })
        remove.setAttribute('aria-label', 'Remove ' + path)
        remove.append(node('span', path))
        selection.append(remove)
      }
      const parent = [...chosen].find(([path, kind]) =>
        kind === 'tree' && (directory === path || directory.startsWith(path + '/')))?.[0]
      for (const toggle of entries.querySelectorAll('[role=checkbox]')) {
        const included = !!parent && toggle.dataset.ignored !== 'true'
        toggle.setAttribute('aria-checked', String(included || chosen.get(toggle.value) === toggle.dataset.kind))
        toggle.setAttribute('aria-disabled', String(included))
        toggle.title = included ? 'Included with ' + parent + '/' : ''
      }
      changed()
    }

    function row({path,kind,ignored}) {
      const tree = kind === 'tree'
      const item = node('div', null, 'entry')
      const name = node('span', folderName(path))
      // Ignored directories can be navigated to explicitly select a file.
      if (!(tree && ignored)) {
        const toggle = button(s, '', '', () => {
          if (toggle.getAttribute('aria-disabled') === 'true') return
          if (chosen.get(path) === kind) chosen.delete(path)
          else chosen.set(path, kind)
          update()
        })
        toggle.setAttribute('role', 'checkbox')
        toggle.setAttribute('aria-label', (tree ? 'Folder ' : 'File ') + path + (ignored ? ' (ignored)' : ''))
        toggle.value = path
        toggle.dataset.kind = kind
        toggle.dataset.ignored = String(!!ignored)
        if (!tree) toggle.append(name)
        item.append(toggle)
      }
      if (tree) {
        const enter = button(s, '', 'nest dir', () => open(path))
        enter.setAttribute('aria-label', 'Open ' + path)
        enter.append(name)
        item.append(enter)
      }
      if (ignored) item.lastChild.append(node('small', 'Ignored'))
      return item
    }

    async function open(path) {
      directory = path
      const version = ++revision
      const parent = path.split('/').slice(0, -1).join('/')
      const up = button(s, '← Back', '', () => open(parent))
      const here = node('span', path || folderName(workspace))
      here.setAttribute('aria-live', 'polite')
      nav.replaceChildren(...(path ? [up] : []), here)
      entries.replaceChildren(node('p', 'Loading…'))
      if (path) up.focus({preventScroll:true})
      else browse.focus({preventScroll:true})
      const current = () => version === revision && active(s) && box.isConnected && s.data.epoch === epoch
      try {
        const result = await invoke('command_changes', {epoch, request:{verb:'browse', directory:path}})
        if (!current()) return
        const order = new Intl.Collator(undefined, {numeric:true})
        const rows = result.entries.sort((a,b) => a.kind === b.kind
          ? order.compare(a.path, b.path) : a.kind === 'tree' ? -1 : 1)
        entries.replaceChildren()
        for (const entry of rows) entries.append(row(entry))
        if (!rows.length) entries.append(node('p', 'No selectable items here.'))
        entries.scrollTop = 0
        update()
      } catch {
        if (!current()) return
        const retry = button(s, 'Try again', 'change', () => open(path))
        const failure = node('p', 'Could not open this folder. ')
        failure.setAttribute('role', 'alert')
        failure.append(retry)
        entries.replaceChildren(failure)
      }
    }
    return {
      box, update,
      targets: () => limited ? Array.from(chosen, ([path,kind]) => ({path,kind})) : [{path:'', kind:'tree'}],
      limited: () => limited,
    }
  }

  function codePanel(s) {
    if (s.opener === s.code) return closePicker(s)
    const { workspace, mode, allow_edits } = s.data
    const box = node('article', null, 'picker link code'), header = node('header')
    const location = node('span', folderName(workspace), 'location')
    location.title = workspace
    header.append(node('strong', 'Focus next message'), location)
    const tabs = node('div', null, 'modes'), description = node('p')
    const summary = node('div', null, 'summary'), access = node('small')
    summary.append(description, access)
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Code task')
    let intent = s.inspection?.intent || 'inspect'
    const shell = node('input'), shellLabel = node('label')
    shell.type = 'checkbox'
    shell.checked = intent !== 'edit_only'
    if (!shell.checked) intent = 'edit'
    shellLabel.append(shell, 'Allow shell commands for this message')
    const picker = pathPicker(s, () => select(intent))
    const footer = node('footer'), actions = node('div', null, 'controls')
    const confirm = button(s, '', 'approve', () => {
      const targets = intent === 'edit' ? [{path:'', kind:'tree'}] : picker.targets()
      if (!targets.length) return
      clearReminder(s)
      chooseCode(s, {intent:intent === 'edit' && !shell.checked ? 'edit_only' : intent, targets, approved:true})
      closePicker(s)
    })
    function select(id) {
      intent = id
      for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.className === id))
      const editing = id === 'edit'
      picker.box.hidden = editing
      shellLabel.hidden = !editing
      description.textContent = {
        inspect:'Explore how the code works.',
        plan:'Outline changes and how to test them.',
        review:'Find issues and suggest fixes.',
        edit:mode === 'full' ? 'Apply edits automatically.' : mode === 'auto' && allow_edits
          ? 'Apply routine edits automatically.' : 'Review edits before applying.',
      }[id]
      access.textContent = editing ? 'Entire folder' : 'Read only'
      confirm.textContent = editing ? (picker.limited() ? 'Use entire folder for Edit' : 'Use Edit for next message')
        : 'Use ' + intents[id] + ' once'
      confirm.setAttribute('aria-disabled', String(!editing && !picker.targets().length))
    }
    for (const [id, text] of Object.entries(intents)) tabs.append(button(s, text, id, () => select(id)))
    actions.append(button(s, 'Cancel', '', () => closePicker(s)), confirm)
    footer.append(actions)
    box.append(header, tabs, summary, picker.box, shellLabel, footer)
    picker.update()
    openPicker(s, box, s.code.hidden ? s.folder : s.code, tabs.querySelector('[aria-pressed=true]'))
  }

  function showMode(s, root) {
    const { mode, workspace, epoch, linked, disconnected } = s.data
    if (s.viewChanges) s.viewChanges.hidden = !hasChanges(s)
    if (s.toggle?.parentNode === root && s.epoch === epoch && s.workspace === workspace && s.mode === mode) return
    if (s.opener) closePicker(s)
    if (s.epoch !== epoch) expireCode(s)
    showReminder(s)
    if (s.mode && s.mode !== mode) s.notice.textContent = modes[mode] + ' applies from your next message.'
    s.mode = mode
    s.workspace = workspace
    s.epoch = epoch
    const b = button(s, mode === 'full' ? 'Full' : modes[mode], mode, () => configure(s))
    b.title = 'Desktop commands · ' + (mode === 'ask' ? 'Ask every time' : modes[mode])
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-expanded', 'false')
    s.toggle = b
    root.replaceChildren(node('style', modeStyle))
    s.code = s.reset = s.viewChanges = null
    if (linked && !disconnected) {
      s.code = button(s, 'Code', 'code', () => codePanel(s))
      s.code.setAttribute('aria-expanded', 'false')
      s.reset = button(s, '×', 'reset', () => {
        if (s.opener) closePicker(s)
        chooseCode(s, null)
        s.folder?.focus()
      })
      s.reset.title = 'Clear Code selection'
      s.reset.setAttribute('aria-label', s.reset.title)
      chooseCode(s, s.inspection)
      s.viewChanges = button(s, 'Edits', 'view-changes', () => {
        if (s.opener === s.viewChanges) closePicker(s)
        else if (!inEditor(s, null)) changesPanel(s, null, s.viewChanges)
      })
      s.viewChanges.hidden = !hasChanges(s)
      root.append(s.viewChanges, s.code, s.reset)
    } else if (!disconnected) {
      const link = button(s, 'Link folder', 'link-code', () => linkMenu(s, link))
      link.setAttribute('aria-expanded', 'false')
      link.title = 'Choose a local folder to inspect, plan, review or edit code'
      root.append(link)
    }
    root.append(b)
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
    const evidence = node('pre', null, 'output')
    body.append(command, folder, reason, meta, evidence, warning, output)
    details.append(summary, body)
    const stop = button(s, 'Stop', 'stop', () => send(s, 'command_stop', { id }))
    const link = button(s, 'Link folder…', '', () => pickFolder(s))
    row.append(details, stop, link)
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
        warning.textContent = data.truncated ? (data.omitted_bytes
          ? data.omitted_bytes + ' earlier bytes omitted.' : 'Earlier output was truncated.') : ''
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
      if (!job.check && status === job.status && status !== 'running' && status !== 'pending') return
      status = job.status
      stop.hidden = status !== 'running'
      stop.disabled = !!job.stop_requested
      link.hidden = !job.cloned
      output.hidden = status === 'pending' || status === 'denied' || status === 'blocked'
      const lines = job.command.split('\n')
      set(script, lines.length > 1 ? lines[0] + ' … (' + lines.length + ' lines)' : job.command)
      set(command, job.command)
      set(folder, job.workdir)
      set(reason, [...new Set([job.reason, job.policy_reason].filter(Boolean))].join(' · '))
      const exit = job.exit_code == null ? '' : ' · Exit ' + job.exit_code
      const mode = job.full ? 'Full access' : job.automatic ? 'Automatic' : status === 'pending' ? 'Approval required' : 'Manual review'
      const stamp = ms => new Date(ms).toLocaleString()
      const times = [job.started_at_ms && 'Started ' + stamp(job.started_at_ms),
        job.ended_at_ms && 'Ended ' + stamp(job.ended_at_ms)].filter(Boolean)
      set(meta, [mode, job.background ? 'Background' : 'Foreground', job.model + exit, ...times,
        status === 'running' && !job.stop_requested && 'Pausing the chat leaves this process running.',
        'Job ' + id].filter(Boolean).join(' · '))
      evidence.hidden = !job.check
      if (job.check) {
        const inputs = job.evidence?.inputs || []
        set(evidence, [inputs.length ? 'Observed paths only. Other inputs are unverified.' : 'No inputs verified.',
          ...inputs.map(i => i.path + ' · ' + i.state + ' · ' + (i.absent ? 'absent' : i.digest || 'unknown'))].join('\n'))
      }
      const time = Number.isFinite(job.elapsed_ms) && status !== 'pending'
        ? ' · ' + (job.elapsed_ms < 100 ? '<0.1' : (job.elapsed_ms / 1000).toFixed(1)) + ' s' : ''
      const state = job.stop_requested && status === 'running' ? 'Stopping…' : labels[status]
      set(label, (job.check ? checkLabel(job) : state + (status === 'failed' ? exit : '')) + time)
      if (label.className !== status) label.className = status
      read()
    }}
  }

  // Proposal data and the exact selected diff come from the broker, never
  // from transcript markup. A trace slot is only a place to put a button.
  const states = {proposed:'Proposed', applied:'Applied by Square', partial:'Partially applied',
    needs_recovery:'Needs recovery', changed:'Changed since', undone:'Undone', unchanged:'No changes applied'}

  function localActivity(s, job) {
    return job.chat === s.chat && job.current_turn && job.turn_id && (job.check || job.tracked_changes?.length)
  }
  function hasChanges(s) {
    return s.changes.length > 0 || !!s.review?.commands.length || s.data.jobs.some(job => localActivity(s, job))
  }

  // IDs and activity come from the trusted list. Unknown turns stay separate.
  function changeGroups(s) {
    const groups = new Map()
    function get(key) {
      if (!groups.has(key)) groups.set(key, {key, items:[], jobs:[], commands:[]})
      return groups.get(key)
    }
    for (const item of s.changes) get(item.turn_id || item).items.push(item)
    for (const job of s.data.jobs) if (localActivity(s, job)) get(job.turn_id).jobs.push(job)
    for (const command of s.review?.commands || []) get(command.turn || command).commands.push(command)
    return groups
  }

  // Use the same literal rendering for the proposal, inverse and fixed review.
  // Highlight the changed middle of an isolated line replacement. Never rewrite
  // the patch or replace the original +/- markers with color alone.
  function diffBlock(text, cls) {
    const pre = node('pre', null, cls)
    pre.dir = 'ltr'
    const plain = text.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
      c => '\\u' + c.codePointAt(0).toString(16).padStart(4, '0'))
    const rows = plain.replace(/\n$/, '').split('\n')
    function highlight(line, kind, from, to) {
      const span = node('span', line.slice(0, from), kind)
      if (from < to) span.append(node('mark', line.slice(from, to), 'diff-mark'))
      span.append(line.slice(to))
      pre.append(span)
    }
    // Keep multi-line additions and deletions together, even for whole files.
    for (let i = 0; i < rows.length;) {
      const line = rows[i], next = rows[i + 1]
      if (line.startsWith('-') && next?.startsWith('+') && !rows[i + 2]?.startsWith('+')
          && !(line.startsWith('--- ') && next.startsWith('+++ '))) {
        let a = 1, b = 0
        while (a < line.length && line[a] === next[a]) a++
        while (b < Math.min(line.length, next.length) - a && line.at(-1-b) === next.at(-1-b)) b++
        // Avoid splitting UTF-16 surrogate pairs between nodes.
        if (/[\uDC00-\uDFFF]/.test(line[a])) a--
        if (b && /[\uDC00-\uDFFF]/.test(line.at(-b))) b--
        highlight(line, 'minus', a, line.length - b)
        highlight(next, 'plus', a, next.length - b)
        i += 2
        continue
      }
      const kind = line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : 'context'
      let end = i + 1
      while (end < rows.length && rows[end][0] === line[0]) end++
      pre.append(node('span', rows.slice(i, end).join('\n') || ' ', kind))
      i = end
    }
    return pre
  }
  function delta(item) {
    const totals = node('span', null, 'delta')
    if (Object.hasOwn(states, item.status) && !['applied', 'proposed'].includes(item.status)) return totals
    if (Number.isInteger(item.additions)) totals.append(node('span', '+' + item.additions, 'plus'))
    if (Number.isInteger(item.deletions)) totals.append(node('span', '−' + item.deletions, 'minus'))
    return totals
  }
  function summary(items) {
    const paths = new Set(), counts = new Map()
    let additions = 0, deletions = 0, distinct = true
    for (const item of items) {
      counts.set(item.status, (counts.get(item.status) || 0) + 1)
      additions += item.additions
      deletions += item.deletions
      for (const path of item.paths) {
        if (paths.has(path)) distinct = false
        paths.add(path)
      }
    }
    // A previous edit may have been replaced, partially undone or lost.
    // Never present a sum across repeated paths as a net diff.
    const totals = distinct && counts.size === 1 ? {status:items[0].status, additions, deletions} : {}
    const scope = paths.size === 1 ? '1 file' : paths.size + (items.some(i => i.moves?.length) ? ' paths' : ' files')
    const labels = [...counts].map(([key, n]) => states[key] + ' × ' + n).join(' · ')
    return {paths:[...paths], totals, scope, labels}
  }
  // Only this leaves for the page: the path to open, on a real click (button). The page answers whether it showed it, and
  // nothing more. What is still to be approved (a proposal, a command) never goes there: its diff and its buttons stay here.
  function inEditor(s, path) {
    return !!s.folderHost && !s.folderHost.dispatchEvent(new CustomEvent('editor', {detail:path, cancelable:true}))
  }
  function fileButton(s, path, label = path) {
    const open = button(s, label, 'open-file', () => inEditor(s, path))
    open.title = 'Open in the editor · ' + path
    open.setAttribute('aria-label', 'Open ' + label + ' in the editor')
    return open
  }
  function changedFiles(s, items) {
    const done = items.filter(item => item.status !== 'proposed'), names = node('div', null, 'edited')
    const gone = new Set(done.flatMap(item => (item.moves || []).map(pair => pair[0])))
    for (const path of new Set(done.flatMap(item => item.paths))) if (!gone.has(path)) names.append(fileButton(s, path))
    return names
  }
  // Keep and Undo under a reply ask for what To review asks for (review_* in square_changes.py), with the digest of what was
  // listed. Only for the files where nothing but this reply is left to review: elsewhere a click would decide for another.
  async function decide(s, key, verb, request) {
    s.busy = true
    s.revision++
    setStale(s, true)
    s.refused.delete(key)
    const refused = new Map()
    try {
      const {done} = await invoke('command_changes', {epoch:s.data.epoch, request:{verb, ...request.body}})
      for (const item of done) if (item.reason || item.warning) refused.set(request.paths.get(item.id) ?? item.path, item.reason || item.warning)
    } catch (error) {
      for (const path of request.paths.values()) refused.set(path, String(error))
    } finally {
      if (refused.size) s.refused.set(key, refused)
      s.refocus = key
      s.changeStamp = null
      s.busy = false
      refresh(s)
    }
  }
  const asked = rows => ({paths:new Map(rows.map(row => [row.id, row.path])),
    body:{items:rows.map(({id, digest}) => ({id, digest, changes:null}))}})
  function turnFiles(s, group) {
    if (!s.review) return changedFiles(s, group.items)
    const {key} = group, box = node('div', null, 'files'), {files, undone} = s.review
    const done = group.items.filter(item => item.status !== 'proposed')
    const gone = new Set(done.flatMap(item => (item.moves || []).map(pair => pair[0])))
    const names = new Set([...done.flatMap(item => item.paths).filter(path => !gone.has(path)), ...group.commands.flatMap(command => command.files)])
    const act = (label, verb, request, about) => {
      const b = button(s, label, 'act', () => decide(s, key, verb, request))
      b.setAttribute('aria-label', label + ' ' + about)
      return b
    }
    const refused = s.refused.get(key), mine = []
    // What changed while a command ran may be someone else's: its Undo is in the editor, beside what it would take away.
    const touched = new Set(group.commands.flatMap(command => command.files))
    const ran = row => touched.has(row.path) || touched.has(row.was)
    for (const path of names) {
      const line = node('div', null, 'file')
      const row = files.find(row => row.path === path || row.was === path)
      const back = !row && undone.find(item => item.path === path && item.turns.includes(key))
      line.append(fileButton(s, path))
      if (row?.turns.length === 1 && row.turns[0] === key) {
        mine.push(row)
        if (row.can_undo && ran(row)) {
          const look = button(s, 'Review', 'act', () => { if (!inEditor(s, path)) changesPanel(s, null, look, key) })
          look.setAttribute('aria-label', 'Review ' + path)
          line.append(look)
        } else if (row.can_undo) line.append(act('Undo', 'review_undo', asked([row]), path))
        if (row.can_keep) line.append(act('Keep', 'review_keep', asked([row]), path))
        if (row.reason) line.append(node('span', (row.can_undo ? '' : 'Undo unavailable. ') + row.reason, 'refused'))
      } else if (row) line.append(node('span', 'Also changed by another reply', 'said'))
      else if (back) line.append(node('span', 'Undone', 'said'),
        act('Redo', 'review_redo', {paths:new Map([[back.id, path]]), body:{operations:[back.id]}}, path))
      if (refused?.has(path)) line.append(node('span', refused.get(path), 'refused'))
      box.append(line)
    }
    const undo = mine.filter(row => row.can_undo), keep = mine.filter(row => row.can_keep), all = node('div', null, 'all')
    if (undo.length > 1 && !undo.some(ran)) all.append(act('Undo all', 'review_undo', asked(undo), 'of this reply'))
    if (keep.length > 1) all.append(act('Keep all', 'review_keep', asked(keep), 'of this reply'))
    if (all.firstChild) box.prepend(all)
    if (group.commands.length && names.size) box.prepend(node('p', 'What changed while a command ran may also come from another application.'))
    for (const {git, ignored, note} of group.commands) {
      if (git) box.append(node('p', 'Git changed ' + git + (git === 1 ? ' file.' : ' files.')))
      if (ignored.length) box.append(node('p', 'Ignored by Git, so not listed for review: ' + ignored.join(', ')))
      if (note) box.append(node('p', note))
    }
    return box
  }
  function commandRow(s, group) {
    const paths = new Set(group.commands.flatMap(command => command.files)), git = group.commands.reduce((n, command) => n + command.git, 0)
    const row = button(s, null, 'change-row', () => { if (!inEditor(s, null)) changesPanel(s, null, row, group.key) })
    row.append(node('span', paths.size || !git ? paths.size === 1 ? '1 file' : paths.size + ' files' : 'Git', 'state'),
      node('span', 'Changed while a command ran · ' + [...new Set(group.commands.map(command => command.label).filter(Boolean))].join(' · '), 'subject'))
    row.title = 'Show in the editor'
    return row
  }
  function changeRow(s, item, opener, listed = false) {
    const row = button(s, null, 'change-row', () => {
      if (s.opener === row) closePicker(s)
      else changesPanel(s, item, opener || row)
    })
    const label = item.description || item.paths.join(', ')
    const scope = item.paths.length === 1 ? item.paths[0] : summary([item]).scope
    row.append(node('span', item.waiting ? 'Review changes' : states[item.status], 'state'), node('span', label, 'subject'))
    if (!listed) row.append(node('span', scope, 'subject scope'))
    row.append(delta(item))
    row.title = 'View changes · ' + item.paths.join(', ')
    row.setAttribute('aria-expanded', 'false')
    return row
  }
  // Where the changes of a reply are read: at its first file left to review, or at its first file once all is decided. What
  // is still to be approved, recovered or was undone has no such place.
  function editorPath(s, group) {
    if (!group.items.every(item => ['applied', 'partial', 'changed'].includes(item.status))) return null
    const gone = new Set(group.items.flatMap(item => (item.moves || []).map(pair => pair[0])))
    const paths = group.items.flatMap(item => item.paths).filter(path => !gone.has(path))
    const left = s.review?.files.filter(row => row.turns.includes(group.key)) || []
    return left[0]?.path ?? paths[0] ?? null
  }
  function turnRow(s, group) {
    const single = group.items.length === 1 ? group.items[0] : null, path = editorPath(s, group)
    if (path === null && single) return changeRow(s, single, null, true)
    const info = summary(group.items)
    if (path !== null) {
      const row = button(s, null, 'change-row', () => { if (!inEditor(s, path)) changesPanel(s, single, row, single ? null : group.key) })
      row.append(node('span', single ? states[single.status] : info.scope, 'state'),
        node('span', single ? single.description || single.paths.join(', ') : info.labels, 'subject'), delta(single || info.totals))
      row.title = 'Review in the editor · ' + info.paths.join(', ')
      return row
    }
    const row = button(s, null, 'change-row', () => {
      if (s.opener === row) closePicker(s)
      else changesPanel(s, null, row, group.key)
    })
    row.append(node('span', info.scope, 'state'), node('span', info.labels, 'subject'), delta(info.totals))
    row.title = 'View changes · ' + info.paths.join(', ')
    row.setAttribute('aria-expanded', 'false')
    return row
  }
  function activityBlock(jobs) {
    const box = node('details', null, 'activity')
    const paths = new Set(jobs.flatMap(job => job.tracked_changes || []))
    box.append(node('summary', 'Activity during commands · ' + paths.size + (paths.size === 1 ? ' path' : ' paths')),
      node('p', 'Only previously observed paths are compared. Content or metadata changed between samples. Other processes may have made these changes. The files to review and their Undo are under the reply.', 'why'))
    for (const path of paths) box.append(node('code', path))
    return box
  }
  function changesPanel(s, item, opener = s.viewChanges || s.folder, turn = null) {
    const {epoch, workspace} = s.data
    const box = node('article', null, 'picker changes'), header = node('header')
    const done = button(s, 'Close', '', () => closePicker(s))
    const title = node('strong', 'Edits')
    const waiting = item?.waiting && item.status === 'proposed'
    if (waiting && s.decisions.has(item.id)) {
      if (s.opener) closePicker(s)
      s.decisions.get(item.id).open()
      return
    }
    if (!waiting) {
      header.append(title, node('code', workspace))
      if (item || turn) header.append(button(s, 'All changes', 'change', () => changesPanel(s, null, opener)))
      header.append(done)
    }
    box.append(header)
    if (!item) {
      box.append(node('p', 'Edits that you or another app made outside Square are not listed.', 'why'))
      const sections = new Map()
      // Only replace the activity portion on check transitions. Preserve
      // focus and scroll position on change buttons during ordinary polling.
      s.updateChanges = groups => {
        if (!box.isConnected) { s.updateChanges = null; return }
        for (const [key, section] of sections) if (!groups.has(key)) {
          section.remove()
          sections.delete(key)
        }
        for (const {key, items, jobs, commands} of groups.values()) {
          if (turn && key !== turn) continue
          let section = sections.get(key)
          if (!section) {
            section = node('section', null, 'turn')
            const heading = node('div', null, 'turn-title')
            const info = summary(items)
            const date = items[0]?.created_at_ms || jobs[0]?.started_at_ms
            if (items.length) heading.append(node('b', info.scope), delta(info.totals))
            else heading.append(node('b', 'Command activity'))
            for (const {files, label} of commands) heading.append(node('span', label + ' · ' + files.join(', '), 'why'))
            if (date) heading.append(node('time', new Date(date).toLocaleString()))
            section.append(heading)
            for (const change of items) section.append(changeRow(s, change, opener))
            section.append(node('div'))
            sections.set(key, section)
            box.append(section)
          }
          const activity = section.lastElementChild
          const stamp = JSON.stringify(jobs.map(j => [j.id, j.status, j.started_at_ms, j.stop_requested, j.evidence?.state]))
          if (stamp === activity.stamp) continue
          activity.stamp = stamp
          activity.replaceChildren()
          const results = jobs.filter(j => j.check)
          if (results.length) checks(activity, results)
          if (jobs.some(j => j.tracked_changes?.length)) activity.append(activityBlock(jobs))
        }
      }
      openPicker(s, box, opener, done)
      s.updateChanges(changeGroups(s))
      return
    }

    const {id} = item
    const body = node('div'), status = node('div'), footer = node('footer')
    status.setAttribute('role', 'status')
    if (waiting) {
      // Like a pending command, stay in the chat without taking focus or
      // displacing the user's folder picker and follow-up composer.
      box.classList.add('pending', 'awaiting')
      title.setAttribute('role', 'status')
      const directory = node('code', folderName(workspace))
      directory.title = workspace
      const details = node('div')
      body.className = 'diff'
      const show = expanded => {
        details.hidden = !expanded
        title.textContent = expanded ? 'Review changes' : 'Changes pending'
        toggle.textContent = expanded ? 'Minimize' : 'Review'
        toggle.setAttribute('aria-expanded', String(expanded))
      }
      const toggle = button(s, '', 'change', () => show(details.hidden))
      header.append(title, directory, delta(item), toggle)
      details.append(body, status, footer)
      box.append(details)
      show(true)
      s.decisions.set(id, {box, open() { show(true); toggle.focus() }})
      s.pending.prepend(box)
    } else {
      box.append(body, status, footer)
      openPicker(s, box, opener, done)
    }

    let loading = false
    const current = () => active(s) && box.isConnected && s.data.epoch === epoch
    const fetchChange = request => invoke('command_changes', {epoch, request:{id, ...request}})
    const say = (text, error = false) => {
      status.className = error ? 'error' : 'why'
      status.textContent = text
    }
    function offerPatch(patch) {
      // WebViews can silently decline a download. Keep a selectable copy
      // in the card even when the download click appeared to succeed.
      const copy = node('textarea', null, 'export')
      copy.readOnly = true
      copy.value = patch
      copy.setAttribute('aria-label', 'Exported patch')
      const select = button(s, 'Select patch text', 'change', () => {copy.focus(); copy.select()})
      status.replaceChildren(node('p', 'If the download did not start, copy the patch below.'), copy, select)
      try {
        const a = node('a')
        a.href = URL.createObjectURL(new Blob([patch], {type:'text/plain;charset=utf-8'}))
        a.download = 'square-changes.patch'
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 0)
      } catch {
        copy.focus()
        copy.select()
      }
      status.scrollIntoView({block:'nearest'})
    }
    async function commit(request) {
      if (loading || !current()) return
      loading = true
      s.busy = true
      s.revision++
      setStale(s, true)
      say('Working…')
      try {
        const result = await fetchChange(request)
        if (!current()) return
        if (request.verb === 'export') {
          if (typeof result.patch !== 'string') throw Error('Could not export this selection.')
          offerPatch(result.patch)
        } else {
          if (!waiting) closePicker(s)
          s.notice.textContent = result.message || ''
          s.changeStamp = null
        }
      } catch (error) {
        if (current()) say(String(error), true)
      } finally {
        loading = s.busy = false
        refresh(s)
      }
    }
    function checks(target, results) {
      if (!Array.isArray(results)) return
      if (!results.length) {
        target.append(node('p', 'No check results recorded for this request.', 'why'))
        return
      }
      const fold = node('details', null, 'results'), line = node('summary')
      line.append(node('b', results.length === 1 ? '1 check' : results.length + ' checks'),
        node('span', results.map(checkLabel).join(', ')))
      fold.append(line)
      target.append(fold)
      target = fold
      for (const job of results) {
        const earlier = job.evidence?.state === 'earlier_version'
        const row = node('div', null, 'check-line' + (earlier ? ' stale' : ''))
        row.append(node('b', checkLabel(job)))
        if (Number.isFinite(job.started_at_ms)) row.append(node('small', new Date(job.started_at_ms).toLocaleTimeString()))
        if (earlier) row.append(node('span', 'A file that Square follows changed after this check. Run it again to check the current version.', 'why'))
        else if (job.evidence?.state === 'partial') row.append(node('span', 'The files that Square follows are the ones checked. Others were not compared.', 'why'))
        const details = node('details')
        details.append(node('summary', 'Check details'), node('small', 'Job ' + job.id))
        if (job.command) details.append(node('code', job.command))
        for (const input of job.evidence?.inputs || []) {
          details.append(node('div', input.path + ' · ' + input.state))
        }
        row.append(details)
        target.append(row)
      }
    }
    async function review() {
      if (loading || !current()) return
      loading = true
      say('Preparing snapshot…')
      try {
        const view = await fetchChange({verb:'review'})
        if (!current()) return
        if (view.id !== id || !Array.isArray(view.paths)) throw Error('This change is unavailable.')
        title.textContent = 'Review snapshot'
        body.replaceChildren(node('p', view.description), node('p', view.warning, 'why'))
        if (view.intent) body.append(node('div', 'Original request', 'snapshot-label'), node('p', view.intent, 'request'))
        checks(body, view.checks)
        const details = node('details')
        details.append(node('summary', 'Technical details and file versions'),
          node('pre', JSON.stringify({checks:view.checks, versions:view.versions}, null, 2)))
        body.append(details, node('div', 'Applied changes', 'snapshot-label'), diffBlock(view.patch, 'snapshot'))
        footer.replaceChildren(button(s, 'Back', '', () => preview(false)))
        say('')
        if (view.token) {
          say('Your next message sends the original request, this diff and check details to the same model. The review excludes chat history and raw logs. It cannot run commands or edit files.')
          footer.append(button(s, 'Use in next message', 'approve', () => {
            if (!current() || !s.code) return
            chooseCode(s, {intent:'review', review_token:view.token, approved:true,
              targets:view.paths.map(path => ({kind:'file', path}))})
            clearReminder(s)
            closePicker(s)
            s.code.focus()
          }))
        }
        header.scrollIntoView({block:'nearest'})
      } catch (error) {
        if (current()) say(String(error), true)
      } finally {
        loading = false
      }
    }
    function draw(view, undoing, focusId) {
      const proposed = view.status === 'proposed'
      const selectable = proposed || undoing
      if (waiting && proposed) header.querySelector('.delta').replaceWith(delta(view))
      else title.textContent = undoing ? 'Preview undo' : states[view.status]
      body.replaceChildren(node('p', view.description))
      if (!selectable) {
        // The signed preview narrows check observations to this receipt.
        // Keep it separate from live, turn-wide activity in the overview.
        const snapshot = node('div', null, 'turn-title')
        snapshot.append(node('span', 'Status as of ' + new Date().toLocaleTimeString(), 'why'),
          button(s, 'Refresh status', 'change', () => preview(false)))
        body.append(snapshot)
      }
      if (!undoing) {
        const jobs = s.data.jobs.filter(j => localActivity(s, j) && j.turn_id === item.turn_id && j.tracked_changes?.length)
        if (jobs.length) body.append(activityBlock(jobs))
      }
      if (view.warning) body.append(node('p', view.warning, 'risk'))
      if (proposed && !view.writable) body.append(node('p', 'Read only. You can export this patch.', 'why'))
      if (!selectable && view.files.some(f => f.hunks?.length)) body.append(node('div', 'Diff as applied', 'snapshot-label'))
      else if (!selectable && view.status === 'applied') body.append(node('p', 'Saved diff unavailable.', 'why'))
      const choices = [], picked = [], jump = node('nav', null, 'jump')
      if (view.files.length > 1) {
        jump.setAttribute('aria-label', 'Jump to file')
        body.append(jump)
      }
      for (const file of view.files) {
        const group = node('section', null, 'file')
        const top = node('div', null, 'file-title')
        const name = file.to ? file.path + ' → ' + file.to : file.path
        if (view.files.length > 1) {
          group.tabIndex = -1
          const link = button(s, name, 'change', () => {
            group.focus({preventScroll:true})
            group.scrollIntoView({block:'start'})
          })
          link.title = name
          jump.append(link)
        }
        const kinds = {edit:'Edit', create:'Create', move:'Move', delete:'Delete'}
        top.append(node('span', kinds[file.kind] || file.kind || 'File', 'state'),
          selectable ? node('code', name) : fileButton(s, file.to || file.path, name), delta(file))
        if (!selectable && file.can_undo && view.files.length > 1) {
          top.append(button(s, 'Undo file…', 'change', () => {
            const paths = new Set([file.path])
            // A prerequisite cannot be reverted while a dependent still needs it.
            for (const path of paths) {
              for (const pair of view.moves || []) if (pair.includes(path)) pair.forEach(p => paths.add(p))
              for (const [dependent, required] of Object.entries(view.dependencies || {})) {
                if (required.includes(path)) paths.add(dependent)
              }
            }
            preview(true, {paths:view.files.filter(f => f.can_undo && paths.has(f.path)).map(f => f.path)})
          }))
        }
        group.append(top)
        if (file.existing) group.append(node('div', 'Existing changes · ' + file.existing, 'status'))
        if (file.status) group.append(node('div', file.status, 'status'))
        for (const [index, hunk] of (file.hunks || []).entries()) {
          const part = node('div', null, selectable && !hunk.selected ? 'off' : '')
          if (selectable) {
            const check = node('input'), label = node('label')
            check.type = 'checkbox'
            check.checked = !!hunk.selected
            const text = file.hunks.length > 1 ? 'Hunk ' + (index + 1) + ' of ' + file.hunks.length : 'Include file'
            check.setAttribute('aria-label', text + ' · ' + name)
            label.append(check, text)
            part.append(label)
            choices.push({path:file.path, hunk, check})
            if (hunk.selected) picked.push(hunk.id)
            listen(check, 'change', event => {
              const enabled = check.checked
              check.checked = !!hunk.selected
              if (!event.isTrusted || !current() || s.stale || s.busy || loading) return
              const next = new Set(picked)
              // Keep both sides of a move together. Follow the actual
              // prerequisite IDs when selecting or excluding dependent edits.
              const pair = undoing ? view.moves?.find(paths => paths.includes(file.path)) : null
              for (const option of choices) {
                if (option.hunk.id !== hunk.id && !pair?.includes(option.path)) continue
                if (enabled) next.add(option.hunk.id)
                else next.delete(option.hunk.id)
              }
              for (let size = -1; size !== next.size;) {
                size = next.size
                for (const {hunk} of choices) if (next.has(hunk.id)) {
                  for (const dep of hunk.depends_on || []) if (!next.has(dep)) {
                    if (enabled) next.add(dep)
                    else next.delete(hunk.id)
                  }
                }
              }
              preview(undoing, selection(next), hunk.id)
            })
          }
          if (hunk.diff) part.append(diffBlock(hunk.diff))
          group.append(part)
        }
        body.append(group)
      }
      if (!undoing && view.status === 'applied') checks(body, view.checks)
      function selection(ids) {
        if (!undoing) return {selected:[...ids]}
        const hunks = Object.create(null)
        for (const {path, hunk} of choices) {
          hunks[path] ??= []
          if (ids.has(hunk.id)) hunks[path].push(hunk.id)
        }
        return {paths:Object.keys(hunks), hunks}
      }
      const actions = node('div', null, 'controls')
      const execute = (label, verb, cls = '') => button(s, label, cls, () =>
        commit({verb, digest:view.digest, ...selection(new Set(picked))}))
      const note = selectable ? picked.length + ' of ' + choices.length + ' selected'
        : item.paths.length === 1 ? '1 file' : item.paths.length + ' files'
      footer.replaceChildren(node('span', note, 'why'), actions)
      if (proposed && picked.length && view.digest) actions.append(execute('Export patch', 'export', waiting ? 'change' : ''))
      if (undoing) actions.append(button(s, 'Cancel', '', () => preview(false)))
      else if (proposed) actions.append(button(s, waiting ? 'Skip' : 'Discard proposal', '', () => commit({verb:'discard'})))
      else if (view.can_undo) actions.append(button(s, 'Undo…', '', () => preview(true)))
      if (!undoing && view.status === 'applied') {
        actions.append(button(s, view.retry_review ? 'Retry review…' : 'Review changes…', '', review))
      }
      if (picked.length && view.digest) {
        if (undoing) actions.append(execute('Undo selected', 'undo', 'approve'))
        else if (view.writable) actions.append(execute(waiting ? 'Apply and continue' : 'Apply selected', 'apply', 'approve'))
      }
      const focus = choices.find(c => c.hunk.id === focusId)
      if (focus) focus.check.focus({preventScroll:true})
      else if (undoing) header.scrollIntoView({block:'nearest'})
    }
    async function preview(undoing, args = {}, focusId) {
      if (loading || !current()) return
      loading = true
      say('Preparing preview…')
      try {
        const view = await fetchChange({verb:undoing ? 'preview_undo' : 'preview', ...args})
        if (!current()) return
        if (view.id !== id || !Array.isArray(view.files)) throw Error('The preview is no longer available.')
        draw(view, undoing, focusId)
        say('')
      } catch (error) {
        if (current()) {
          say(String(error), true)
          if (waiting && !body.childElementCount) footer.replaceChildren(
            button(s, 'Skip', '', () => commit({verb:'discard'})),
            button(s, 'Retry preview', 'change', () => preview(false)))
        }
      } finally {
        loading = false
      }
    }
    preview(false)
  }

  function clearChanges(s) {
    for (const {box} of s.decisions.values()) box.remove()
    s.decisions.clear()
    for (const row of s.changeRows.values()) row.remove()
    s.changeRows.clear()
    s.changes = []
    s.review = null
    if (s.config.querySelector('.changes')) closePicker(s)
  }

  async function loadChanges(s, data, revision) {
    const {epoch, change_version} = data
    const stamp = data.linked && !data.disconnected && s.chat && change_version != null
      ? JSON.stringify([epoch, change_version]) : null
    if (s.changeStamp === stamp) return
    clearChanges(s)
    if (s.epoch !== epoch) s.notice.textContent = ''
    s.changeStamp = null
    if (!stamp) return
    try {
      const result = await invoke('command_changes', {epoch, request:{verb:'list'}})
      if (!active(s) || revision !== s.revision) return
      s.changes = result.changes.filter(item => item.id && Object.hasOwn(states, item.status))
      for (const id of s.checked) if (!s.changes.some(item => item.id === id && item.preflight)) s.checked.delete(id)
      // The signed bridge attaches the editor's current unsaved paths.
      // Only the runtime can decide whether the live edit may auto-apply.
      // Never replay an uncertain write. Re-read the journal or show the diff.
      const check = s.changes.find(item => item.status === 'proposed' && item.preflight && !s.checked.has(item.id))
      if (check) {
        s.checked.add(check.id)
        s.changes = []
        try {
          await invoke('command_changes', {epoch, request:{verb:'preflight', id:check.id}})
        } catch (error) {
          if (active(s) && revision === s.revision) s.notice.textContent = String(error)
        }
        s.dirty = true
        return
      }
      // Without it, the card names the files and the editor does the rest.
      const review = await invoke('command_changes', {epoch, request:{verb:'review_list'}}).catch(() => null)
      if (!active(s) || revision !== s.revision) return
      s.review = review
      s.changeStamp = stamp
    } catch (error) {
      if (active(s) && revision === s.revision) s.notice.textContent = 'Changes unavailable. ' + String(error)
    }
  }

  // Under the calls of a saved reply, outside those that are folded away.
  function commandSlot(saved, commands) {
    const root = commands.map(command => saved.get(command.id)).filter(Boolean).at(-1)
    return root && (slots.get(root.host.closest('square-command-group')) || root)
  }
  function showChanges(s, changes, turns, orphan, saved, ends) {
    const grouped = new Set(), groups = changeGroups(s)
    s.updateChanges?.(groups)
    for (const group of groups.values()) {
      if (!group.items.length && !group.commands.length) continue
      // Under the text of the reply; before it is written, where the change was made.
      const target = ends.get(group.key) || group.items.map(i => changes.get(i.id)).find(Boolean) || turns.get(group.key)
        || commandSlot(saved, group.commands) || orphan
      if (!target) continue
      for (const item of group.items) grouped.add(item.id)
      if (group.items.length && !group.commands.length && group.items.every(item => item.waiting)) continue // Already visible at the composer.
      if (!s.changeRows.has(group.key)) {
        const row = node('div', null, 'row')
        row.append(group.items.length ? turnRow(s, group) : commandRow(s, group), turnFiles(s, group))
        s.changeRows.set(group.key, row)
      }
      const row = s.changeRows.get(group.key)
      if (row.parentNode !== target) target.append(row)
      if (s.refocus === group.key) {
        s.refocus = null
        row.querySelector('.files button.act, .files button')?.focus({preventScroll:true})
      }
    }
    return grouped
  }

  // The live turn has one trace with several native rows. Saved steps have
  // one trace per call, sometimes backed only by a transcript receipt.
  // Fold presentation only. Never move a job or hide a control to stop it.
  const histories = new WeakMap()
  function foldHistory(root, entries) {
    const past = entries.filter(e => ['finished', 'failed', 'denied', 'blocked', 'cancelled'].includes(e.status))
    let toggle = histories.get(root)
    if (past.length > 1 && !toggle) {
      toggle = node('button', null, 'history')
      toggle.type = 'button'
      toggle.append(node('strong'), node('span'), node('code'))
      const reading = past.some(e => e.element.querySelector('details[open]') ||
        slots.get(e.element)?.querySelector('details[open]'))
      toggle.setAttribute('aria-expanded', String(reading))
      listen(toggle, 'click', () => {
        toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'))
        place()
      })
      root.prepend(toggle)
      histories.set(root, toggle)
    }
    if (toggle) {
      toggle.hidden = past.length < 2
      if (!toggle.hidden) {
        const [count, warning, preview] = toggle.children
        const failed = past.filter(e => e.status === 'failed').length
        const skipped = past.filter(e => e.status !== 'finished' && e.status !== 'failed').length
        const set = (el, text) => { if (el.textContent !== text) el.textContent = text }
        set(count, past.length + ' commands')
        set(warning, [failed && failed + ' failed', skipped && skipped + ' interrupted'].filter(Boolean).join(' · '))
        warning.hidden = !warning.textContent
        set(preview, past.at(-1).preview)
      }
    }
    const collapsed = !!toggle && !toggle.hidden && toggle.getAttribute('aria-expanded') !== 'true'
    root.host.toggleAttribute('collapsed', collapsed)
    const folded = new Set(collapsed ? past : [])
    for (const entry of entries) entry.element.toggleAttribute('folded', folded.has(entry))
  }

  function render(s) {
    if (!active(s) || !s.data) return
    const saved = new Map(), turns = new Map(), changes = new Map(), unfinished = new Map()
    const traces = new Map(), groups = [], ends = new Map()
    const callKey = (turn, call) => JSON.stringify([turn, call])
    let orphan
    for (const [host, root] of slots) {
      if (host.getAttribute('chat') !== s.chat) continue
      if (host.localName === 'square-command-group') {
        groups.push(host)
        continue
      }
      if (host.localName === 'square-command-folder') {
        showFolder(s, host, root)
        continue
      }
      if (host.localName === 'square-command-mode') {
        showMode(s, root)
        continue
      }
      if (host.hasAttribute('end')) {
        ends.set(host.getAttribute('turn'), root)
        continue
      }
      const job = host.getAttribute('job')
      traces.set(root, [])
      const turn = host.getAttribute('turn'), call = host.getAttribute('call')
      if (host.hasAttribute('change')) changes.set(host.getAttribute('change'), root)
      else if (job) saved.set(job, root)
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
    const grouped = showChanges(s, changes, turns, orphan, saved, ends)
    for (const item of s.changes) {
      if (item.status === 'proposed' && item.waiting && !s.decisions.has(item.id)) changesPanel(s, item)
    }
    const seen = new Set(), pending = new Set()
    if (s.data.reading) {
      const id = 'read ' + s.data.reading.turn, key = JSON.stringify([s.data.epoch, s.data.reading])
      pending.add(id)
      if (s.cards.get(id)?.key !== key) {
        const box = readRequest(s, s.data.reading)
        s.cards.get(id)?.box.remove()
        s.pending.prepend(box)
        s.cards.set(id, { key, box })
      }
    }
    for (const job of s.data.jobs.slice().reverse()) {
      const { id, status, workdir, command } = job
      if (job.chat !== s.chat || !s.chat || !id || !command || !workdir || !Object.hasOwn(labels, status) || seen.has(id)) continue
      if (status === 'pending' && !job.automatic) {
        pending.add(id)
        // Recreate buttons whenever the reviewed request changes. No approval
        // survives a folder change, and no refresh can overwrite a newer choice.
        const key = JSON.stringify([workdir, command, job.reason, job.policy_reason, job.model, job.background, job.network])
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
      if (entry.row.parentNode !== target) {
        // A saved call folds its host, whereas the live turn folded this row.
        entry.row.removeAttribute('folded')
        target.append(entry.row)
      }
      entry.update(job)
      traces.get(target).push({ element:entry.row, status:job.check || job.cloned ? 'separate' : status,
        preview:command.split('\n', 1)[0] })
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
      const hidden = empty && ((!host.hasAttribute('call') && !host.hasAttribute('change'))
        || host.getAttribute('chat') === s.chat && grouped.has(host.getAttribute('change')))
      const fallback = root.querySelector('slot')
      if (host.hidden !== hidden) host.hidden = hidden
      if (fallback.hidden === empty) fallback.hidden = !empty
      if (!host.hasAttribute('call') && traces.has(root)) foldHistory(root, traces.get(root))
    }
    for (const group of groups) {
      const calls = Array.from(group.children).filter(el => el.localName === 'square-command-trace')
      foldHistory(slots.get(group), calls.map(element => {
        const live = traces.get(slots.get(element))?.[0]
        return { element, status:live?.status ?? element.getAttribute('outcome'),
          preview:live?.preview ?? element.getAttribute('preview') }
      }))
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
      await loadChanges(s, data, revision)
      if (!active(s) || revision !== s.revision) return
      s.data = data
      render(s)
      s.host.toggleAttribute('reviewing', s.cards.size > 0 || s.decisions.size > 0)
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
  // The page's own button for the menu of folders (FolderPanel.tsx). Only a real click opens it: it lists the user's folders.
  listen(window, 'click', event => {
    const s = session
    if (!event.isTrusted || !s?.chat || !s.folder || s.busy || s.stale || !(event.target instanceof Element)) return
    if (event.target.closest('button[data-square-link]')) folderPanel(s)
  })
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
  for (const name of ['square-command-mode', 'square-command-trace', 'square-command-group', 'square-command-folder']) {
    customElements.define(name, class extends HTMLElement {
      static observedAttributes = ['chat', 'turn', 'job', 'call', 'change', 'outcome', 'preview']
      #root = attach(this, {mode:'closed'})
      connectedCallback() {
        if ((name === 'square-command-trace' || name === 'square-command-group') && !this.#root.firstChild) {
          this.#root.append(node('style', traceStyle), node('slot'))
          this.hidden = name === 'square-command-trace' && !this.hasAttribute('call') && !this.hasAttribute('change')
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
        expireCode(session)
        clearTimeout(session.timer)
        clearChanges(session)
        for (const entry of session.rows.values()) entry.row.remove()
        session.toggle?.remove()
        session.code?.remove()
        session.viewChanges?.remove()
        session.reset?.remove()
        session.folder?.remove()
        this.#root.replaceChildren()
        session = null
      }
      if (!this.isConnected || chat === null) return
      const warning = node('div', null, 'error'), error = node('div', null, 'error')
      warning.setAttribute('role', 'alert')
      error.setAttribute('role', 'alert')
      const pending = node('div', null, 'reviews'), config = node('div', null, 'config'), reminder = node('div')
      const waiting = node('div', null, 'waiting')
      waiting.setAttribute('role', 'status')
      const notice = node('div', null, 'why')
      notice.setAttribute('role', 'status')
      this.#root.append(node('style', styles), warning, error, reminder, pending, waiting, config, notice)
      session = { host:this, panel:this.#root, chat, warning, error, reminder, pending, config, rows:new Map(),
        cards:new Map(), changes:[], changeRows:new Map(), refused:new Map(), decisions:new Map(), checked:new Set(), notice, revision:0 }
      const s = session
      waiting.append(node('span', 'Square is waiting for your answer.'), button(s, 'Show', '', () => closePicker(s)))
      refresh(session)
    }
  })

  return {
    linkNested,
    permission: () => session && active(session) && !expired.has(session.chat) && session.toggle?.isConnected && !session.stale &&
      !session.busy && !session.undecided && !session.config.querySelector('.picker.code')
      ? { ...session.data, inspection:session.inspection } : null,
    // Why the page must not send without a receipt, or nothing. An answer on a card is not the message that a
    // selection is for. Without a receipt it could not use the linked folder, so the user clears the selection first.
    pending: answering => session?.undecided || (answering
      ? session?.inspection && active(session) ? 'A Focus selection is set for your next message. Clear it, then send your answers.' : ''
      : expired.has(visibleChat()) || session &&
        (expired.has(session.chat) || session.inspection || session.config.querySelector('.picker.code'))
        ? 'Review your Code selection and send it directly from the composer without a skill.' : ''),
    sent: selection => {
      if (session && active(session)) session.notice.textContent = ''
      if (selection && session && active(session) && session.inspection === selection) chooseCode(session, null)
    },
  }
}
