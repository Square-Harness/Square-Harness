// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Installed before the workspace loads. Only this closure receives desktop IPC.
(invoke, saveTyped) => {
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
  function square(look, size = 14) {
    const svg = shape('svg', { width:size, height:size, viewBox:'0 0 16 16', 'aria-hidden':'true' }, 'sq sq-' + look)
    if (look === 'running') {
      svg.style.setProperty('--sq-phase', -(Date.now() % 4200) + 'ms')
      const turn = shape('g', {}, 'sq-turn')
      turn.append(shape('rect', BOX, 'sq-box'), shape('rect', { x:4.25, y:4.25, width:7.5, height:7.5, rx:0.75 }, 'sq-pulse'))
      svg.append(turn)
      return svg
    }
    svg.append(shape('rect', BOX, ['complete', 'full', 'read'].includes(look) ? 'sq-fill' : 'sq-box'))
    if (look === 'partial') svg.append(shape('rect', { x:2.75, y:8.5, width:10.5, height:4.75 }, 'sq-fill'))
    if (look === 'error') svg.append(shape('path', { d:'M8 5v3.6M8 10.6v.4' }, 'sq-mark'))
    if (look === 'spent') svg.append(shape('path', { d:'M5.2 8h5.6' }, 'sq-mark'))
    if (look === 'uncertain') svg.append(shape('path', { d:'M6.2 6.6a1.8 1.8 0 1 1 2.7 1.5c-.6.35-.9.6-.9 1.2M8 11v.3' }, 'sq-mark'))
    return svg
  }
  const plural = (count, word) => count + ' ' + word + (count === 1 ? '' : 's')
  // The app refuses with a text, the change broker with an Error.
  const told = error => error?.message || String(error)
  // Times as the interface writes them (frontend format.ts and ChatView.tsx).
  function duration(ms) {
    const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60)
    return seconds < 1 ? '<1 s' : seconds < 60 ? seconds + ' s' : minutes < 60 ? minutes + ' min ' + seconds % 60 + ' s'
      : Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min'
  }
  function moment(ms) {
    const at = new Date(ms), time = { hour:'2-digit', minute:'2-digit' }
    return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString('en-GB', time)
      : at.toLocaleString('en-GB', { day:'numeric', month:'short', ...time })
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
    .sq-spent, .sq-uncertain { color:var(--text-3); }
    .sq-empty { color:var(--text-2); }
    .sq-read { color:color-mix(in srgb, var(--text-3) 55%, transparent); }
    .sq-uncertain .sq-box { stroke-dasharray:2.2 2; }
    .sq-pulse { fill:currentColor; animation:sq-pulse 4.2s ease-in-out var(--sq-phase, 0s) infinite; }
    .sq-turn { transform-box:view-box; transform-origin:8px 8px; animation:sq-turn 4.2s ease-in-out var(--sq-phase, 0s) infinite; }
    @keyframes sq-pulse { 0%, 86%, 100% { y:11.75px; height:0px; } 21%, 64% { y:4.25px; height:7.5px; } 43% { y:8px; height:3.75px; } }
    @keyframes sq-turn { 0%, 86% { transform:rotate(0deg); } 100% { transform:rotate(90deg); } }
    @media (prefers-reduced-motion: reduce) { .sq-pulse, .sq-turn { animation:none; } }
    [hidden] { display:none !important; }
    .spoken { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; user-select:none; }
    /* An action written as a link. */
    .quiet, .quiet:enabled:hover { padding:0; border:0; background:none; color:var(--ink); font:var(--small); font-weight:600;
      text-decoration:underline; text-decoration-color:color-mix(in srgb, currentColor 45%, transparent); text-underline-offset:3px; }
    .quiet:enabled:hover { text-decoration-color:currentColor; }
    .plus { color:var(--green-text); }
    .minus { color:var(--red); }
    .error { color:var(--red); }
    .controls { display:flex; flex-wrap:wrap; gap:7px; margin-left:auto; }
    /* A box to tick is drawn here: some systems draw their own in white on a dark page. */
    input[type=checkbox], [role=checkbox]::before { appearance:none; display:grid; place-content:center; flex:none; width:15px; height:15px;
      margin:0; border:1px solid var(--line-strong); border-radius:4px; color:var(--on-ink); font:700 12px/1 var(--font-ui); cursor:pointer; }
    [role=checkbox]::before { content:''; }
    input:is(:checked, :indeterminate), [aria-checked=true]::before { border-color:var(--ink); background:var(--ink); }
    input:checked::before, [aria-checked=true]::before { content:'✓'; }
    input:indeterminate::before { content:''; width:7px; height:2px; background:currentColor; }
  `
  // One line of work: its square, what it is for, what it ran or changed, how it ended or what can be done about it, its
  // time or its size, and the mark that it opens. The interface draws saved readings, commands and edits on the same
  // columns (WorkLine.css, .work-line). --inset puts the squares of a reply on one axis with those of its cards.
  const lineStyle = `
    .line { display:grid; grid-template-columns:14px minmax(0, max-content) minmax(0, 1fr) auto minmax(5ch, auto) 10px; align-items:center;
      column-gap:10px; width:100%; min-height:27px; padding:0 var(--inset, 15px); border:0; border-radius:var(--r-control); background:none;
      color:var(--text-2); font:var(--small); font-weight:400; text-align:left; cursor:pointer; list-style:none; }
    .line::-webkit-details-marker { display:none; }
    .line::after { content:'›'; grid-column:6; color:var(--text-3); font:17px/1 var(--font-ui); text-align:center; transition:transform .15s ease; }
    [open] > .line::after, .line[aria-expanded=true]::after { transform:rotate(90deg); }
    .line:enabled:hover { color:var(--text-2); }
    .line .purpose { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; unicode-bidi:isolate; color:var(--text); }
    .line:hover .purpose { color:var(--ink); }
    .line code { overflow:hidden; white-space:pre; text-overflow:ellipsis; color:var(--text-3); }
    [open] > .line .purpose { white-space:pre-wrap; overflow-wrap:anywhere; }
    /* A command given without a reason takes its place, as code. */
    .line .purpose:empty { display:none; }
    .line .purpose:empty + code { grid-column:2 / 4; color:var(--text); }
    [open] > .line .purpose:not(:empty) + .shown-below { visibility:hidden; }
    .line .mark { display:flex; }
    .line .state { display:flex; align-items:center; gap:10px; white-space:nowrap; }
    /* A long file name gives way, never what is said of it. */
    .why .file { display:inline-block; max-width:min(24ch, 18cqi); overflow:hidden; text-overflow:ellipsis; unicode-bidi:isolate; vertical-align:bottom; }
    .line .measure { display:flex; justify-content:flex-end; gap:6px; color:var(--text-3); white-space:nowrap; font-variant-numeric:tabular-nums; }
    .line .strip { display:flex; align-items:center; gap:4px; overflow:hidden; }
    .line .at-work { color:var(--ink); }
    .check { cursor:default; }
    .check::after { content:none; }
    @media (prefers-reduced-motion: reduce) { .line::after { transition:none; } }
    /* What a line opens starts under its words. */
    .details { margin:3px var(--inset, 15px) 12px calc(var(--inset, 15px) + 24px); }
    .details, .stack { display:grid; grid-template-columns:minmax(0, 1fr); gap:8px; }
    .stack { --inset:0px; }
    .stack:empty { display:none; }
    /* :where() leaves .error and .caution their own colour. */
    :where(.details, .request-body) p { margin:0; color:var(--text-2); white-space:pre-wrap; }
    .details p code { color:var(--text-2); }
    /* The exact text of a command, of what it printed or of a change: always on plain paper. */
    .sheet { min-width:0; border:1px solid var(--line); border-radius:var(--r-control); background:var(--paper); color:var(--text); overflow:hidden; }
    .sheet pre { margin:0; padding:8px 12px; }
    .sheet pre + pre { border-top:1px solid var(--line); }
    /* A word of a shell script is never cut at its hyphens, and is drawn in the order of its characters. */
    .script span { display:inline-block; max-width:100%; unicode-bidi:isolate-override; }
    .details .script { max-height:34vh; overflow:auto; overscroll-behavior:contain; }
    .printed { max-height:60vh; overflow:auto; overscroll-behavior:contain; color:var(--text-2); }
    .more-lines, .more-lines:enabled:hover { display:block; width:100%; padding:4px 12px; border:0; border-radius:0; background:var(--code-bg);
      color:var(--ink); font:var(--small); font-weight:600; text-align:left; }
    @container chat (max-width:480px) {
      .line, .details { --inset:0px; }
      /* What a line says once it is open leaves its room to the words. A check of an edit does not open: it takes two rows. */
      .line:not(.check) .why { display:none; }
      .check .state { grid-area:2 / 2 / auto / -1; }
    }
  `
  // A command or an edit waiting for the user, in place under the reply that asked for it (or above the message box when no
  // reply shows it). Its paper is opaque, so that its foot can stay in view over a long text.
  const askStyle = `
    .request { --ask:linear-gradient(var(--ochre-soft), var(--ochre-soft)), var(--paper); margin:5px 0 12px; padding:11px 14px 0;
      border:1px solid color-mix(in srgb, var(--ochre) 35%, transparent); border-radius:var(--r-card); background:var(--ask);
      color:var(--text); font:var(--small); overflow-wrap:anywhere; scroll-margin:8px; }
    .request:focus { outline:none; }
    .request:focus-visible { outline:2px solid var(--ink); outline-offset:2px; }
    .request-line { display:grid; grid-template-columns:14px minmax(0, 1fr) auto; column-gap:10px; }
    .request-line .sq { margin-top:7px; }
    .request-line .purpose { margin:0; font:var(--writing); color:var(--text); white-space:pre-wrap; }
    .request-line .state { color:var(--ochre); font-weight:700; line-height:28px; white-space:nowrap; }
    .request-body { display:grid; grid-template-columns:minmax(0, 1fr); gap:8px; margin:5px 0 0 24px; }
    .request-body .quiet { margin-left:8px; }
    .request-body p code { color:var(--text-2); overflow-wrap:anywhere; }
    /* The answers of a long request stay in view, where they leave room for its text. */
    @media (min-height:600px) { .tall .request-foot { position:sticky; bottom:0; z-index:1; } }
    .request-foot { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px;
      margin-top:11px; margin-inline:-14px; padding:9px 14px 11px 38px; border-radius:0 0 var(--r-card) var(--r-card); background:var(--ask);
      border-top:1px solid color-mix(in srgb, var(--ochre) 22%, transparent); }
    .request-foot .said { flex:1 1 240px; color:var(--text-2); }
    :is(.request-foot, .actions) .error { flex:1 0 100%; }
    :is(.request-foot, .actions) .error:empty { display:none; }
    @container chat (max-width:480px) { .request-body { margin-left:0; } .request-foot { padding-left:14px; } }
  `
  // A change to files, waiting or made: a list of files, and each text as a corrected manuscript, with the line numbers in
  // the margin, old lines struck and new ones after them.
  const changeStyle = `
    .caution { color:var(--ochre); }
    .file + .file { border-top:1px solid var(--line); }
    .file-line { display:flex; align-items:center; gap:10px; min-height:34px; padding:5px 12px; cursor:pointer; list-style:none; }
    .file-line::-webkit-details-marker { display:none; }
    .file-line::after { content:'›'; flex:none; width:10px; color:var(--text-3); font:17px/1 var(--font-ui); text-align:center; }
    .file[open] > .file-line::after { transform:rotate(90deg); }
    .file-line code { flex:0 1 auto; min-width:0; color:var(--text); overflow-wrap:anywhere; }
    .note { flex:1 1 auto; color:var(--text-2); }
    .note.minus { color:var(--red); }
    .file-line .size { flex:none; display:flex; gap:6px; margin-left:auto; font-variant-numeric:tabular-nums; white-space:nowrap; }
    /* A lone file has no line to fold: it is named in full above its text. */
    .which { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 10px; }
    .which .size { display:inline-flex; gap:6px; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .file[open] > .file-line { border-bottom:1px solid var(--line); }
    .place + .place { border-top:1px dashed var(--line-strong); }
    .place > label { display:flex; align-items:center; gap:9px; padding:6px 12px 2px; color:var(--text); font-weight:600; cursor:pointer; }
    .off .text, .gone .text { opacity:.5; }
    .text { padding:5px 0; font:13px/19px var(--font-mono); font-variant-ligatures:none; tab-size:4; direction:ltr; }
    .text > div { display:grid; grid-template-columns:calc(var(--digits) * 1ch + 20px) 20px minmax(0, 1fr); padding-right:12px; }
    .text i { padding-right:8px; color:var(--text-3); font-style:normal; text-align:right; user-select:none; }
    .text i + i { padding:0; text-align:center; }
    .text span { white-space:pre-wrap; overflow-wrap:anywhere; unicode-bidi:isolate-override; }
    .text .gone { background:var(--red-soft); box-shadow:inset 2px 0 0 var(--red); }
    .text .come { background:var(--green-soft); box-shadow:inset 2px 0 0 var(--green); }
    .text .corrected { box-shadow:inset 2px 0 0 var(--ink); }
    .text .gone i { color:var(--red); }
    .text .come i { color:var(--green-text); }
    .text .corrected i { color:var(--ink); }
    .text .gone del { text-decoration:line-through; text-decoration-color:color-mix(in srgb, var(--red) 60%, transparent); }
    .text .corrected del { border-radius:2px; background:color-mix(in srgb, var(--red) 13%, transparent); text-decoration:line-through 1.5px var(--red); }
    .text .come ins { text-decoration:none; }
    .text .corrected ins { border-radius:2px; background:color-mix(in srgb, var(--green) 14%, transparent); text-decoration:none;
      box-shadow:inset 0 -2px 0 color-mix(in srgb, var(--green) 75%, transparent); }
    .text .corrected del + ins { margin-left:3px; }
    .text .far, .text .far:enabled:hover { padding:0 7px; border:0; border-radius:4px; background:var(--ink-soft); color:var(--ink); font:inherit; }
    .text small { grid-column:3; color:var(--text-3); font:var(--label); }
    .text .gap { margin:5px 12px; border-top:1px dashed var(--line-strong); }
    .nothing { padding:7px 12px; }
    /* The undo of an edit has its own buttons. */
    [data-view=undo] > .line .undo { display:none; }
    .actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; }
    .actions:not(:has(button, .error:not(:empty))) { display:none; }
    /* The question under a long edit stays in view, like that of a long request, and so does why it was refused. */
    @media (min-height:600px) { .tall .actions:has(.approve, .error:not(:empty)) { position:sticky; bottom:0; z-index:1; margin-block:-10px -8px; padding-block:16px 8px;
      background:linear-gradient(transparent, var(--paper) 12px); } }
    .actions .said { flex:1 1 240px; }
    .exact > summary { display:flex; align-items:center; gap:7px; padding:3px 0; color:var(--ink); cursor:pointer; list-style:none; }
    .exact > summary::-webkit-details-marker { display:none; }
    .exact > summary::after { content:'›'; width:10px; color:var(--text-3); font:17px/1 var(--font-ui); text-align:center; }
    .exact[open] > summary::after { transform:rotate(90deg); }
    .exact > div { display:grid; gap:3px; padding:2px 0 4px 14px; }
    .heading { margin-top:4px; color:var(--text-2); font:var(--label); font-weight:650; }
    .export { width:100%; min-height:110px; padding:8px 12px; color:var(--text); font:13px/18px var(--font-mono);
      border:1px solid var(--line); background:var(--paper); border-radius:var(--r-control); }
  `
  const styles = controls + lineStyle + askStyle + changeStyle + `
    :host { display:block; flex:none; min-height:0; max-height:46vh; margin:0 auto; overflow:auto;
      width:min(var(--measure), 100% - 48px); overscroll-behavior:contain;
      font:var(--small); color:var(--text); overflow-wrap:anywhere; }
    :host([configuring]) { max-height:min(70vh, max(46vh, 100vh - 230px)); }
    @media (max-height:640px) { :host([configuring]), :host([reviewing]) { max-height:70vh; } }
    article { margin-top:6px; background:var(--sheet); border:1px solid var(--line); border-radius:var(--r-card); box-shadow:var(--shadow-sm); }
    p { margin:0; }
    code { min-width:0; }
    .why { color:var(--text-2); }
    .notice { padding:4px 15px; }
    /* A panel above the message box: a head with the one way out, a body, and a foot that holds the button and every sentence
       that button commits to. The panel scrolls when its place is short; the head and the foot stay. In the smallest window
       the foot covers half of it: what takes the keyboard comes above. */
    :host([configuring]) { scroll-padding:46px 0 50%; }
    .picker { --inset:0px; display:flex; flex-direction:column; }
    .picker > header { position:sticky; top:0; z-index:1; display:flex; align-items:center; gap:12px; min-height:46px; padding:7px 8px 7px 14px;
      border-bottom:1px solid var(--line); border-radius:var(--r-card) var(--r-card) 0 0; background:var(--sheet); }
    .picker h2 { flex:none; margin:0; font:var(--ui); font-weight:650; color:var(--text); }
    .picker > header .note { flex:1; min-width:0; overflow:hidden; color:var(--text-2); text-align:right; text-overflow:ellipsis; white-space:nowrap; }
    .close, .close:enabled:hover { flex:none; width:32px; height:32px; padding:0; border-color:transparent; background:none; color:var(--text-2); font:20px/1 var(--font-ui); }
    .close:enabled:hover { background:var(--hover); color:var(--text); }
    .body { display:grid; gap:10px; padding:12px 14px; }
    .picker > footer:not(:has(button)) { display:none; }
    .picker > footer { position:sticky; bottom:0; display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; padding:9px 14px;
      border-top:1px solid var(--line); border-radius:0 0 var(--r-card) var(--r-card); background:var(--sheet); }
    .picker > footer .said { flex:1 1 280px; color:var(--text); }
    .path { font:13px/18px var(--font-mono); color:var(--text-2); }
    /* Keep a permission change away from a pending Run once button. */
    .reviews:not(:empty) + div .picker > footer .controls { order:-1; margin-left:0; }
    .columns { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:8px; }
    .columns button { display:flex; flex-direction:column; align-items:stretch; gap:3px; padding:10px 12px 12px;
      background:transparent; color:var(--text); font:var(--small); text-align:left; }
    .columns button:enabled:hover { color:var(--text); }
    .columns button[aria-disabled=true] { opacity:.55; cursor:default; border-color:var(--line); }
    .columns b { display:flex; align-items:center; gap:8px; margin-bottom:3px; font:var(--ui); font-weight:650; }
    .columns .full b { color:var(--red); }
    .reach { display:grid; gap:2px; }
    .reach .heading { margin:0; }
    .reach span + .heading { margin-top:6px; }
    .columns button[aria-pressed=true] { border-color:var(--ink); background:var(--ink-soft); box-shadow:inset 0 0 0 1px var(--ink); }
    .columns button.full[aria-pressed=true] { border-color:var(--red); background:var(--red-soft); box-shadow:inset 0 0 0 1px var(--red); }
    .exact ul { margin:0; padding-left:18px; }
    .consent label { display:flex; align-items:center; gap:9px; font-weight:600; cursor:pointer; }
    .consent p { margin-left:24px; color:var(--text-2); }
    .modes { display:flex; flex-wrap:wrap; background:var(--paper-2); border-radius:var(--r-control); padding:3px; }
    .modes button { flex:1; min-height:30px; padding:4px; background:transparent; color:var(--text-2); border:0; }
    .modes button[aria-pressed=false]:hover { color:var(--text); background:var(--hover); }
    .modes [aria-pressed=true] { color:var(--ink); background:var(--sheet); box-shadow:var(--shadow-sm); }
    .code label { display:flex; align-items:center; gap:8px; cursor:pointer; }
    .folder-actions { display:flex; flex-wrap:wrap; gap:7px; }
    .folder-actions button { font-weight:500; }
    .body > .row { --inset:0px; }
    .unsaved { padding:8px 11px; border-left:3px solid var(--ochre); background:var(--paper-2); border-radius:4px; }
    .unsaved ul { margin:4px 0; padding-left:18px; max-height:16vh; overflow:auto; overflow-wrap:anywhere; }
    .folders { border:1px solid var(--line); border-radius:var(--r-control); overflow:hidden; }
    .folders .known { max-height:34vh; overflow:auto; overscroll-behavior:contain; padding:4px; }
    .folders h3 { margin:6px 8px 2px; font:var(--label); color:var(--text-2); }
    .folders p { margin:6px 8px; }
    .folders .known-folder { display:flex; align-items:center; gap:9px; width:100%; min-height:32px; padding:5px 8px; border:0;
      background:transparent; text-align:left; font:var(--ui); font-weight:500; }
    .folders .known-folder:enabled:hover { background:var(--hover); color:var(--text); }
    .folders .known-folder span { flex:1; min-width:0; overflow-wrap:anywhere; }
    .folders .known-folder small { font:var(--small); color:var(--text-2); }
    .folders .known-folder > small { flex:none; color:var(--text-3); }
    .folders .explore { border-top:1px solid var(--line); border-radius:0; padding-left:12px; }
    .reminder { display:flex; align-items:center; gap:10px 14px; padding:9px 14px; }
    .reminder p { flex:1; }
    .scope-tools, .path-list, .path-nav, .entry { display:flex; gap:6px; align-items:center; }
    .scope-tools { justify-content:space-between; flex-wrap:wrap; }
    .scope-tools button, .path-list button, .path-nav button, .entry button {
      display:flex; align-items:center; gap:8px; padding:5px 8px; border:0;
      font:var(--small); background:transparent; min-width:0; color:var(--text); }
    .scope-tools button { color:var(--ink); font-weight:600; }
    .scope-tools button:hover, .entry button:hover, .path-nav button:hover { background:var(--hover); }
    .scope-tools .browse { background:var(--ink-soft); }
    .browse::after, .nest::after { content:'›'; margin-left:auto; color:var(--text-3); font:17px/1 var(--font-ui); }
    .browse[aria-expanded=true]::after { transform:rotate(90deg); }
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
    .entry small { font:var(--label); color:var(--text-2); }
    .entry button[role=checkbox] small { margin-left:auto; }
    .code [aria-disabled=true] { opacity:.5; cursor:default; }
    @container chat (max-width:620px) { :host { width:calc(100% - 24px); } }
    @container chat (max-width:540px) { .columns { grid-template-columns:minmax(0, 1fr); } }
  `
  const modeStyle = controls + `
    :host { display:inline-flex; flex:none; flex-wrap:wrap; align-items:center; gap:4px; }
    button { display:flex; align-items:center; gap:6px; height:32px; padding:0 8px; font-weight:400;
      background:transparent; color:var(--text-2); border-color:transparent; }
    button:enabled:hover { background:var(--hover); border-color:transparent; }
    button[aria-expanded=true]:not(.full) { color:var(--ink); background:var(--ink-soft); }
    .glyph { color:var(--ink); font:600 14px/1 var(--font-mono); }
    .code, .code:enabled:hover { max-width:260px; padding-right:6px; color:var(--ink); background:var(--ink-soft); border-radius:var(--r-control) 0 0 var(--r-control); }
    .code span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .reset, .reset:enabled:hover { margin-left:-4px; padding:0 8px; background:var(--ink-soft); color:var(--ink); border-radius:0 var(--r-control) var(--r-control) 0; font-size:17px; }
    .mode { padding:0 10px; border-color:var(--line); background:var(--sheet); color:var(--text); }
    .mode:enabled:hover { border-color:var(--line-strong); background:var(--sheet); }
    .mode .glyph { color:var(--text-2); font-size:13px; }
    .mode[aria-expanded=true]:not(.full), .auto, .auto:enabled:hover { color:var(--ink); background:var(--ink-soft); }
    .auto .glyph { color:inherit; }
    .full, .full:enabled:hover { color:var(--red); background:var(--red-soft); border-color:color-mix(in srgb, var(--red) 40%, transparent); }
    .full .glyph { color:inherit; }
    .short { display:none; }
    .wait, .wait:enabled:hover { min-width:26px; height:26px; padding:0 10px; justify-content:center; border-radius:999px;
      background:var(--ochre-soft); color:var(--ochre); font:var(--small); font-weight:700; }
    .wait:enabled:hover { box-shadow:inset 0 0 0 1px var(--ochre); }
    @container chat (max-width:720px) { .long { display:none; } .short { display:inline; } }
    @media (max-width:760px) { button { height:44px; } .wait { height:44px; border-radius:var(--r-control); } }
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
    @container chat (max-width:580px) { button { padding:0 5px; } .linked .name::before { content:none; } }
  `
  const traceStyle = controls + lineStyle + askStyle + changeStyle + `
    :host { display:block; min-width:0; color:var(--text); font:var(--small); overflow-wrap:anywhere; }
    :host([hidden]), :host([folded]), .row[folded] { display:none; }
    .row { scroll-margin-top:12px; }
    .ran { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 12px; margin:0 var(--inset, 15px) 6px calc(var(--inset, 15px) + 24px); color:var(--text-2); }
    .ran span { flex:0 1 auto; min-width:0; }
    /* Hundreds of files stay in a few lines. */
    .ran span, .ran-files { max-height:90px; overflow:auto; overscroll-behavior:contain; }
    :host([collapsed]) ::slotted(:is([folded], .thinking:not(.thinking-live, [open]))) { display:none !important; }
    /* The lines of an opened count stand under its words. */
    :host([opened]) ::slotted(*), .row[within] { margin-inline-start:24px !important; }
    /* The last lines a failed check printed, without opening it. */
    .tail { margin:1px var(--inset, 15px) 8px calc(var(--inset, 15px) + 24px); padding-left:10px; border-left:2px solid color-mix(in srgb, var(--red) 45%, transparent); color:var(--text-2); }
  `
  // The edits listed in the notebook, in the rows of its Contents (WorkPanel.css, .contents-row).
  const listStyle = controls + `
    :host { display:block; }
    :host([hidden]) { display:none; }
    button, button:enabled:hover { display:flex; align-items:center; gap:12px; width:100%; min-height:52px; padding:6px 4px 6px 0; border:0;
      border-bottom:1px solid var(--line); border-radius:0; background:none; color:var(--text); font:var(--ui); text-align:left; }
    button:enabled:hover { background:var(--hover); }
    button::after { content:'›'; flex:none; width:10px; color:var(--text-3); font:17px/1 var(--font-ui); text-align:center; }
    .mark { flex:none; display:flex; justify-content:center; width:28px; }
    .edit { flex:1; min-width:0; display:flex; flex-direction:column; overflow-wrap:anywhere; }
    .purpose { font-weight:600; unicode-bidi:isolate; }
    .files { font:var(--small); color:var(--text-2); unicode-bidi:isolate; }
    .now:empty { display:none; }
    .now { flex:none; display:flex; gap:6px; font:var(--small); color:var(--text-2); font-variant-numeric:tabular-nums; white-space:nowrap; }
  `
  const labels = { pending:'Waiting for you', running:'Running', finished:'Finished', cancelled:'Stopped',
    denied:'Denied', failed:'Failed', blocked:'Blocked', unknown:'Unknown' }
  // How a command stands: its square, its word and what else is worth a glance (remark). One that simply ran says only its time.
  // A check whose files changed since keeps its result in grey: it speaks of an earlier version.
  function standing(job) {
    const { status, check, evidence } = job
    if (status === 'pending') return job.automatic ? { look:'ready', word:'Starting' } : { look:'waiting', word:labels.pending }
    if (status === 'running') return { look:'running', word:job.stop_requested ? 'Stopping…' : labels.running }
    const word = status === 'finished' ? check ? 'Passed' : '' : status === 'cancelled' && job.started_at_ms == null ? 'Not run' : labels[status]
    if (check && evidence?.state === 'earlier_version') {
      const changed = (evidence.inputs || []).filter(input => input.state === 'changed')
      return { look:'empty', word, ...changed.length === 1 ? { file:folderName(changed[0].path), note:'changed since' } : { note:(changed.length || 'other') + ' files changed since' } }
    }
    const look = status === 'finished' ? 'complete' : status === 'unknown' ? 'uncertain' : status === 'failed' || status === 'blocked' ? 'error' : 'spent'
    return { look, word, note:job.tracked_changes?.length ? plural(job.tracked_changes.length, 'file') + ' changed' : '' }
  }
  function remark(element, { file, note = '' }) {
    if (element.textContent !== (file ? file + ' ' : '') + note) element.replaceChildren(...(file ? [node('span', file, 'file'), ' '] : []), note)
    element.hidden = !note
  }
  // What a check says about the files as they are now, in the words of its evidence and never more.
  function coverage({ evidence, status }) {
    if (status === 'running' || status === 'pending' || !evidence || evidence.state === 'not_run') return ''
    const of = state => (evidence.inputs || []).filter(input => input.state === state).map(input => input.path)
    const changed = of('changed'), same = of('observed'), unknown = of('unknown')
    const have = list => list.length === 1 ? ' has' : ' have'
    return [
      changed.length ? changed.join(', ') + have(changed) + ' changed since this check, so it speaks of an earlier version.'
        : evidence.state === 'earlier_version' ? 'Other files changed since this check, so it speaks of an earlier version.' : '',
      same.length ? same.join(', ') + have(same) + ' not changed since. What else it depends on is not followed.' : '',
      unknown.length ? 'Could not tell whether ' + unknown.join(', ') + have(unknown) + ' changed since.' : '',
    ].filter(Boolean).join(' ') || 'Square follows no file for this check.'
  }
  // A program's output as a terminal leaves it: a line that rewrote itself in its last state, without colour codes.
  function printed(text) {
    return text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '').split('\n')
      .map(line => line.split('\r').reduce((shown, part) => part + shown.slice(part.length), '')).join('\n')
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

  // Requests and lines also sit in the conversation, outside this panel. A button can be held by its own view as well,
  // while what it would confirm is not settled.
  const held = new WeakSet()
  function hold(s, b, on) {
    if (on) held.add(b)
    else held.delete(b)
    b.disabled = on || !!s.stale
  }
  function setStale(s, stale) {
    s.stale = stale
    const placed = [...s.cards.values(), ...s.decisions.values(), ...s.rows.values(), ...s.past.values(), ...s.edits.values(), ...s.wholes.values()]
    const buttons = [s.panel, ...placed.map(entry => entry.element)].flatMap(root => [...root.querySelectorAll('button')])
    for (const b of [s.toggle, s.code, s.reset, s.folder, s.reveal, ...buttons]) if (b) b.disabled = stale || held.has(b)
  }

  // An error is told where the button is: `said`, or the top of the panel.
  async function send(s, action, args, said = s.error) {
    s.busy = true
    setStale(s, true)
    said.textContent = ''
    s.revision++
    try {
      await invoke(action, args)
      if (active(s) && (action === 'command_mode' || action === 'command_link')) closePicker(s)
      if (action === 'command_link' && args.token) tellLinked(s)
    } catch (error) {
      said.textContent = told(error)
    } finally {
      s.busy = false
      refresh(s)
    }
  }

  // The cells of a line of work, in the order of its columns.
  function cells(line) {
    const [mark, purpose, text, state, measure] = [node('span', null, 'mark'), node('span', null, 'purpose'), node('code'),
      node('span', null, 'state'), node('span', null, 'measure')]
    line.append(mark, purpose, text, state, measure)
    return { mark, purpose, text, state, measure }
  }
  const set = (el, text) => { if (el.textContent !== text) el.textContent = text }
  function mark(el, look) {
    if (el.dataset.look === look) return
    el.dataset.look = look
    el.replaceChildren(square(look))
  }

  const watchHeight = (element, body) => new ResizeObserver(() => element.classList.toggle('tall', element.offsetHeight > innerHeight / 2)).observe(body)
  // The page keeps what the user opens or closes where they clicked it, or where this card `brought` it (readingPlace.ts).
  const toggled = (element, open = true, brought = false) => element.getRootNode().host.dispatchEvent(new CustomEvent('toggle', {detail:{open, brought}}))

  // What waits for the user, in place under its reply: what it is for, what it would do, then the answers.
  function request(kind, purpose, source) {
    const element = node('div', null, 'request'), line = node('div', null, 'request-line'), state = node('span', labels.pending, 'state')
    const body = node('div', null, 'request-body'), foot = node('div', null, 'request-foot')
    const said = node('div', null, 'said'), error = node('p', null, 'error'), actions = node('div', null, 'controls')
    element.tabIndex = -1
    element.setAttribute('role', 'group')
    element.setAttribute('aria-label', kind + ' waiting for your approval')
    state.setAttribute('role', 'status')
    error.setAttribute('role', 'alert')
    line.append(square('waiting'), node('p', purpose, 'purpose'), state)
    foot.append(error, said, actions)
    element.append(line)
    if (source) element.append(node('p', source))
    element.append(body, foot)
    watchHeight(element, body)
    return { element, body, said, error, actions }
  }
  // The exact text of a command. A line breaks between its words, never at a hyphen inside one.
  function script(pre, command) {
    pre.replaceChildren(...command.split(/(\s+)/).filter(Boolean).map(part => part.trim() ? node('span', part) : part))
    return pre
  }
  function approval(s, job) {
    // `network` is there when the command runs without it.
    const { id, workdir, background, reason, command, policy_reason, ask_first, network, model } = job
    // The broker names the provider and model of this call, even if the user
    // has since picked another one in the composer.
    const lines = command.split(/\r\n?|\n/).length
    const { element, body, said, error, actions } = request('Command', reason,
      (model || recipientLabel(s.data.provider)) + ' · ' + plural(lines, 'line'))
    const sheet = node('div', null, 'sheet'), where = node('p')
    sheet.append(script(node('pre', null, 'script'), command))
    where.append('In ', node('code', workdir), button(s, 'Change folder…', 'quiet', () => send(s, 'command_folder', { id }, error)))
    body.append(sheet, where)
    // That Ask first asks for everything needs no line. Any other reason to ask does.
    if (policy_reason && !(ask_first && s.data.mode === 'ask')) body.append(node('p', policy_reason))
    if (background) body.append(node('p', 'It keeps running in the background.'))
    said.append('It runs as you: it can change or delete your files and use ' + (network ? 'your keys, without the network' : 'the network and your keys') + '. Square cannot undo it. The model reads what it prints.')
    const decide = approve => {
      s.decided = id
      send(s, 'command_decide', { id, workdir, command, approve }, error)
    }
    actions.append(button(s, 'Deny', '', () => decide(false)), button(s, 'Run once', 'approve', () => decide(true)))
    return element
  }

  // Ask first opens a linked folder only once the user agrees, for one message or for the conversation.
  function readRequest(s, id, turn) {
    const { workspace, provider, epoch, reading } = s.data
    const { element, body, said, error, actions } = request('Reading', 'Let Square read this folder?', reading.model)
    body.append(node('code', workspace, 'path'))
    said.append(recipientLabel(provider) + ' receives the files that Square opens for your request, without common credential files. You still review each edit and command.')
    const decide = (allow, remember) => {
      s.decided = id
      send(s, 'command_read', { epoch, turn, allow, remember }, error)
    }
    actions.append(button(s, 'Deny', '', () => decide(false, false)), button(s, 'This message', '', () => decide(true, false)),
      button(s, 'This conversation', 'approve', () => decide(true, true)))
    return element
  }

  // A panel above the message box, for the chip that opened it: its title, one way out, a body, and a foot only when
  // something is to be confirmed. What the button commits to is said beside it.
  function panel(s, title, note) {
    const box = node('article', null, 'picker'), header = node('header'), body = node('div', null, 'body')
    const foot = node('footer'), said = node('p', null, 'said'), actions = node('div', null, 'controls')
    const close = button(s, '×', 'close', () => closePicker(s))
    close.setAttribute('aria-label', 'Close')
    header.append(node('h2', title), node('span', note, 'note'), close)
    foot.append(said, actions)
    box.append(header, body, foot)
    return { box, body, said, actions, close }
  }
  /** The keyboard is in a text of the page: linking a folder takes time, and the user may have gone on typing. */
  const typing = () => !!document.activeElement?.matches('input, textarea, [contenteditable="true"]')
  function openPicker(s, box, opener, focus) {
    s.opener?.setAttribute('aria-expanded', 'false')
    s.opener = opener
    s.undecided = ''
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
  function closePicker(s) {
    s.config.replaceChildren()
    s.pending.hidden = false
    s.host.removeAttribute('configuring')
    s.opener?.setAttribute('aria-expanded', 'false')
    if (!typing()) s.opener?.focus({preventScroll:true})
    s.opener = s.far = null
    s.undecided = ''
  }

  const modes = { ask:'Ask first', auto:'Auto', full:'Full access' }
  const gauges = { ask:'empty', auto:'partial', full:'full' }
  // What each mode lets run on its own and what it still brings to the user: in a few words, then in full.
  const reach = {
    ask: ['Nothing.', 'Every command, every change to your files and, once, reading a linked folder.'],
    auto: ['Reading your files, running your Python tests on a copy, cloning a public repository you link, looking things up on GitHub.',
      'Everything else, changes to your files included.'],
    // Auto with the box for reversible edits ticked.
    edits: ['Reading your files, editing them in a way you can undo, running your Python tests on a copy, cloning a public repository you link, looking things up on GitHub.',
      'Everything else, deletions and sensitive changes included.'],
    full: ['Any command and any edit. It can change or delete files, and use the network and your keys.',
      'Only after a pause, after a worker, or when your message sets a limit.'],
  }
  const exactly = {
    auto: [['Reading the files of the folder, hidden ones included, and the visible files of your home folder. Files with common credential names are skipped; others can still contain secrets.',
      'Running your Python tests on a temporary copy, without network.', 'Cloning public repositories from links you send.', 'GitHub queries with your current CLI account.'],
    ['Every other command.', 'Edits in a linked folder, unless you allow them above.']],
    full: [['Any command, including changing or deleting files and using the network, SSH agent and keyring.', 'Edits in a linked folder.'],
      ['Commands of a reply that was paused and resumed, and commands that need the network when your message rules it out.',
        'Commands that follow a worker, commands of a message or a folder that limits the files or sources to use, and requests Square could not fully check.']],
  }
  const recipientLabel = value => value === 'openrouter' ? 'OpenRouter' : value === 'mistral'
    ? 'Mistral' : value || 'Your model provider'

  function configure(s) {
    if (s.opener === s.toggle) return closePicker(s)
    // Keep the reviewed workspace and epoch together. A refresh with a
    // different grant discards this whole panel, including unsubmitted edits.
    const { workspace, epoch, mode, provider, login_changed, allow_edits, disconnected, inactive_choice } = s.data
    const elevate = !disconnected && s.data.can_elevate
    const { box, body, said, actions } = panel(s, 'Command permissions', 'All conversations, all workspaces')
    const columns = node('div', null, 'columns'), consent = node('div', null, 'consent'), exact = node('details', null, 'exact')
    const edit = node('input'), label = node('label'), precise = node('summary'), lists = node('div')
    columns.setAttribute('role', 'group')
    columns.setAttribute('aria-label', 'Command mode')
    edit.type = 'checkbox'
    edit.checked = !!allow_edits
    label.append(edit, 'Allow reversible edits in all linked folders')
    consent.append(label, node('p', 'Square can create and edit regular text files. Deletions and sensitive changes still need your review.'))
    exact.append(precise, lists)
    body.append(columns, consent)
    if (!elevate) body.append(node('p', disconnected ? 'Reconnect the folder to run commands.' : 'Auto and Full access need a provider key and an eligible folder.', 'why'))
    body.append(exact)
    const reaches = []
    let chosen = mode
    function select(next) {
      chosen = next
      for (const update of reaches) update()
      for (const b of columns.children) b.setAttribute('aria-pressed', String(b.className === next))
      consent.hidden = next !== 'auto'
      exact.hidden = !exactly[next]
      if (exactly[next]) {
        const list = items => {
          const ul = node('ul')
          ul.append(...items.map(item => node('li', item)))
          return ul
        }
        const [alone, asks] = exactly[next]
        precise.textContent = 'Exactly what ' + modes[next] + ' allows'
        lists.replaceChildren(node('span', 'Runs without asking', 'heading'), list(alone), node('span', 'Asks you first', 'heading'), list(asks))
      }
      const renew = next === 'auto' && mode === 'auto' && login_changed
      const clearSaved = next === 'ask' && mode === 'ask' && inactive_choice
      const edits = next === 'auto' && edit.checked !== !!allow_edits
      actions.replaceChildren()
      // A message waits for a choice that is neither confirmed nor cancelled.
      s.undecided = next === mode && !edits ? '' : 'Confirm the new permission or cancel, then send your message.'
      if (next === mode && !renew && !clearSaved && !edits) return
      said.textContent = [
        next === 'full' && 'Square cannot undo what a command does.',
        next !== 'ask' && 'What commands print goes to ' + recipientLabel(provider) + ' and can contain private files.',
        renew && 'Your GitHub CLI configuration changed. Renew Auto to use the current account on future messages.',
        clearSaved ? 'A saved choice is inactive. Clear it to keep asking first even when you reconnect or restart.'
          : next === 'ask' ? 'The access saved for all conversations and workspaces is cleared.' : 'The choice stays after a restart, even with another provider.',
        'The change starts with your next message and cancels the requests waiting in every conversation.',
      ].filter(Boolean).join(' ')
      const name = clearSaved ? 'Clear saved access' : renew ? 'Renew Auto' : next === mode ? 'Save changes'
        : next === 'ask' ? 'Ask first' : next === 'auto' ? 'Enable Auto' : 'Enable full access'
      actions.append(button(s, 'Cancel', '', () => closePicker(s)), button(s, name, next === 'full' ? 'approve danger' : 'approve', () =>
        send(s, 'command_mode', { workspace, epoch, mode:next, allow_edits:next === 'auto' ? edit.checked : undefined })))
    }
    listen(edit, 'change', () => select(chosen))
    for (const [id, name] of Object.entries(modes)) {
      const offered = id === 'ask' || elevate
      const b = button(s, null, id, () => { if (offered) select(id) }), about = node('span', null, 'reach'), title = node('b')
      about.id = 'reach-' + id
      title.append(square(gauges[id]), name)
      const alone = node('span'), asks = node('span')
      reaches.push(() => [alone.textContent, asks.textContent] = reach[id === 'auto' && edit.checked ? 'edits' : id])
      about.append(node('span', 'Runs without asking', 'heading'), alone, node('span', 'Asks you first', 'heading'), asks)
      b.append(title, about)
      b.setAttribute('aria-label', name)
      b.setAttribute('aria-describedby', about.id)
      if (!offered) b.setAttribute('aria-disabled', 'true')
      columns.append(b)
    }
    openPicker(s, box, s.toggle)
    select(mode)
    columns.querySelector('[aria-pressed=true]').focus({preventScroll:true})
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
    if (s.chat) return s.opener === opener ? closePicker(s) : folderPanel(s, opener)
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
          linkPanel(s, selected)
        }
      }
    } catch (error) {
      s.error.textContent = told(error)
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
        group.append(node('h3', title))
        for (const folder of folders) group.append(row(folder))
        lists.append(group)
      }
      if (s.stale) setStale(s, true)
      if (!lists.childElementCount) lists.append(node('p', 'Folders you link will be listed here.', 'why'))
    }).catch(() => { wait.textContent = 'Your folders could not be listed. Explore… still works.' })
    return box
  }

  const link = (s, token) => send(s, 'command_link', {epoch:s.data.epoch, token})

  // The folder just picked: what links it, and what then leaves the computer.
  function linkPanel(s, {path, branch, token, mode, allow_edits, inside_storage}) {
    const { box, body, said, actions } = panel(s, 'Link this folder to the conversation?', branch), unsaved = leftBehind(s, path)
    body.append(node('code', path, 'path'), node('p', [accessText({mode, allow_edits}),
      inside_storage && 'The other conversations of this workspace see this folder too.',
      s.data.jobs.some(j => j.status === 'running') && 'Running commands stay in their original folders.',
    ].filter(Boolean).join(' ')))
    if (unsaved.length) body.append(unsavedNote(unsaved))
    said.textContent = destination(s)
    actions.append(button(s, 'Cancel', '', () => closePicker(s)), button(s, unsaved.length ? 'Change folder anyway' : 'Link folder', 'approve', () => link(s, token)))
    openPicker(s, box, s.folder, unsaved.length ? actions.firstChild : actions.lastChild)
    s.undecided = 'Link the folder or cancel, then send your message.'
  }
  const destination = s => 'What the Assistant reads here, and what its commands print, goes to ' + recipientLabel(s.data.provider) + '. Your files stay where they are.'
  const accessText = ({mode, allow_edits}) => mode === 'full' ? 'Full access is on: commands can run outside this folder, without asking.'
    : mode === 'auto' ? 'Auto is on: ' + (allow_edits ? 'routine commands and reversible edits run without asking.' : 'routine commands run without asking, and you review edits first.')
    : 'Square asks before it reads files, edits them or runs a command.'

  function folderPanel(s, opener = s.folder) {
    if (s.opener === opener) return closePicker(s)
    const {workspace, branch, linked, disconnected, epoch} = s.data
    const { box, body, close } = panel(s, disconnected ? 'Reconnect this folder' : linked ? 'Linked folder' : s.chat ? 'Link a folder' : 'Square workspace', branch)
    const choices = node('div', null, 'folder-actions')
    const offer = (label, click, cls = '') => choices.append(button(s, label, cls, click))
    if (linked || disconnected || !s.chat) body.append(node('code', workspace, 'path'))
    if (disconnected) body.append(node('p', 'The folder moved or changed. Choose it again or unlink it before running commands.'))
    else if (!linked) body.append(node('p', s.chat ? 'Link a folder to work on files kept outside the Square workspace.'
      : 'Square keeps your conversations and documents here. Link a folder to work on files kept somewhere else.'))
    if (linked && !disconnected) {
      offer('Focus next message…', () => codePanel(s))
      offer(fileManager, () => send(s, 'command_reveal', {epoch}))
    }
    if (linked || disconnected) offer('Unlink', () => unlinkFolder(s, epoch))
    if (!s.chat) offer('Link folder…', () => linkMenu(s), 'approve')
    offer('Switch Square workspace…', () => {
      closePicker(s)
      s.folderHost.dispatchEvent(new Event('workspace'))
    })
    // A folder of this list is linked by its own click: what that sends is said with it.
    if (s.chat) {
      body.append(folderList(s, epoch), node('p', accessText(s.data) + ' ' + destination(s), 'why'))
      if (s.data.jobs.some(j => j.status === 'running')) body.append(node('p', 'Running commands stay in their original folders.', 'why'))
    }
    body.append(choices)
    // The keyboard goes to the menu, not to one of its folders: a key held down must not choose one.
    openPicker(s, box, opener, close)
  }

  function unlinkFolder(s, epoch) {
    const unsaved = unsavedHere(s), unlink = () => send(s, 'command_link', {epoch, token:null})
    if (!unsaved.length) return unlink()
    const { box, body, actions } = panel(s, 'Unlink this folder?', s.data.branch), cancel = button(s, 'Cancel', '', () => closePicker(s))
    body.append(node('code', s.data.workspace, 'path'), unsavedNote(unsaved))
    actions.append(cancel, button(s, 'Unlink anyway', 'approve', unlink))
    openPicker(s, box, s.folder, cancel)
    s.undecided = 'Unlink the folder or cancel, then send your message.'
  }

  const fileManager = /Mac/.test(navigator.platform) ? 'Show in Finder' : 'Show in file manager'

  function folderName(path) {
    return path.split(/^Win/.test(navigator.platform) ? /[\\/]/ : '/').pop() || path
  }

  // The folder's chip: its name, or the way to link one, then its menu.
  function showFolder(s, host, root) {
    const {workspace, linked, disconnected, branch, epoch} = s.data
    const version = JSON.stringify([workspace, linked, disconnected, epoch, branch])
    if (s.folder?.getRootNode() === root && s.version === version) return
    s.version = version
    s.folderHost = host
    if (s.opener && (s.opener === s.folder || s.opener === s.reveal)) closePicker(s)
    const group = node('div', null, linked && !disconnected ? 'group linked' : 'group')
    const name = disconnected ? null : button(s, null, 'name', () => linked ? host.dispatchEvent(new Event('files')) : linkMenu(s, name))
    const menu = button(s, null, disconnected ? 'missing' : 'manage', () => folderPanel(s))
    const title = (b, text) => {
      b.title = text
      b.setAttribute('aria-label', text)
    }
    if (name) {
      name.append(node('span', linked ? folderName(workspace) : 'Link folder'))
      title(name, linked ? 'Browse ' + folderName(workspace) + ' · ' + workspace : 'Link folder · Work on files kept somewhere else on this computer')
      if (!linked) name.setAttribute('aria-expanded', 'false')
      group.append(name)
    } else menu.append(node('span', 'Reconnect folder'))
    title(menu, (disconnected ? 'Reconnect folder' : linked ? 'Manage linked folder' : 'Square workspace') + ' · ' + workspace + (branch ? ' · ' + branch : ''))
    menu.setAttribute('aria-expanded', 'false')
    group.append(menu)
    s.reveal = name
    s.folder = menu
    root.replaceChildren(node('style', folderStyle), group)
    if (s.chat && s.chat === newFolderChat) {
      newFolderChat = null
      queueMicrotask(() => { if (active(s)) folderPanel(s) })
    }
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
    const box = node('article', null, 'reminder')
    box.setAttribute('role', 'alert')
    box.append(node('p', 'The selection expired. Open Focus next message in the folder menu or clear the selection.'),
      button(s, 'Clear selection', '', () => clearReminder(s)))
    s.reminder.replaceChildren(box)
  }

  function chooseCode(s, selection) {
    s.inspection = selection
    s.code.hidden = s.reset.hidden = !selection
    if (!selection) return
    const paths = selection.targets.filter(target => target.path).map(target => target.path + (target.kind === 'tree' ? '/' : ''))
    const what = selection.review_token ? 'Second reading of an edit' : selection.intent === 'edit_only' ? 'Edit · No commands' : intents[selection.intent]
    s.code.replaceChildren(node('span', what + (selection.review_token || !paths.length ? '' : ' ' + (paths.length === 1 ? paths[0] : plural(paths.length, 'path')))))
    s.code.title = 'Next message · ' + what + ' · ' + (paths.join(', ') || 'Linked folder')
    s.code.setAttribute('aria-label', s.code.title)
  }
  // The user chose what their next message does: the page puts the cursor in its message box.
  function focusNext(s, selection) {
    clearReminder(s)
    chooseCode(s, selection)
    closePicker(s)
    s.folderHost.dispatchEvent(new Event('compose'))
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
      browse.textContent = !limited ? 'Entire folder' : chosen.size ? chosen.size + ' selected' : 'Choose files or folders'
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
        const retry = button(s, 'Try again', 'quiet', () => open(path))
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
    const { box, body, said, actions } = panel(s, 'Focus next message', folderName(workspace))
    const tabs = node('div', null, 'modes'), description = node('p')
    box.classList.add('code')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Code task')
    let intent = s.inspection?.intent || 'inspect'
    const shell = node('input'), shellLabel = node('label')
    shell.type = 'checkbox'
    shell.checked = intent !== 'edit_only'
    if (!shell.checked) intent = 'edit'
    shellLabel.append(shell, 'Allow commands for this message')
    const picker = pathPicker(s, () => select(intent))
    const confirm = button(s, 'Use for next message', 'approve', () => {
      const targets = intent === 'edit' ? [{path:'', kind:'tree'}] : picker.targets()
      if (targets.length) focusNext(s, {intent:intent === 'edit' && !shell.checked ? 'edit_only' : intent, targets, approved:true})
    })
    function select(id) {
      intent = id
      for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.className === id))
      const editing = id === 'edit'
      confirm.textContent = editing ? 'Use entire folder for Edit' : 'Use for next message'
      picker.box.hidden = editing
      shellLabel.hidden = !editing
      description.textContent = {
        inspect:'Reads the files and explains what is there.',
        plan:'Proposes the changes to make and how to check them.',
        review:'Looks for mistakes and suggests corrections.',
        edit:mode === 'full' ? 'Changes the files on its own.' : mode === 'auto' && allow_edits
          ? 'Changes the files. Routine edits apply on their own.' : 'Changes the files. You review each edit first.',
      }[id]
      said.textContent = editing ? 'Edits can reach the whole folder.' : picker.targets().length ? 'Nothing is changed.' : 'Choose at least one file or folder.'
      hold(s, confirm, !editing && !picker.targets().length)
    }
    for (const [id, text] of Object.entries(intents)) tabs.append(button(s, text, id, () => select(id)))
    actions.append(button(s, 'Cancel', '', () => closePicker(s)), confirm)
    body.append(tabs, description, picker.box, shellLabel)
    picker.update()
    openPicker(s, box, s.code.hidden ? s.folder : s.code, tabs.querySelector('[aria-pressed=true]'))
  }

  const chipLabels = { ask:'ask first', auto:'Auto', full:'full access' }
  function showMode(s, root) {
    const { mode, workspace, epoch, linked, disconnected } = s.data
    if (s.toggle?.parentNode === root && s.epoch === epoch && s.workspace === workspace && s.mode === mode) return
    if (s.opener) closePicker(s)
    if (s.epoch !== epoch) expireCode(s)
    showReminder(s)
    if (s.mode && s.mode !== mode) s.notice.textContent = modes[mode] + ' applies from your next message.'
    s.mode = mode
    s.workspace = workspace
    s.epoch = epoch
    const b = button(s, null, 'mode ' + mode, () => configure(s))
    b.append(node('span', '>_', 'glyph'), node('span', 'Commands: ' + chipLabels[mode], 'long'), node('span', modes[mode], 'short'))
    b.title = 'Command permissions · ' + modes[mode]
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-expanded', 'false')
    s.toggle = b
    root.replaceChildren(node('style', modeStyle))
    s.code = s.reset = null
    if (linked && !disconnected) {
      s.code = button(s, null, 'code', () => codePanel(s))
      s.code.setAttribute('aria-expanded', 'false')
      s.reset = button(s, '×', 'reset', () => {
        if (s.opener) closePicker(s)
        chooseCode(s, null)
        s.folder?.focus()
      })
      s.reset.title = 'Do not focus the next message'
      s.reset.setAttribute('aria-label', s.reset.title)
      chooseCode(s, s.inspection)
      root.append(s.code, s.reset)
    }
    // The count of requests waiting brings each of them into view in turn. It decides nothing.
    const wait = node('button', null, 'wait')
    wait.type = 'button'
    wait.append(node('span'), node('span', 'waiting', 'long'))
    listen(wait, 'click', e => {
      if (!e.isTrusted || !active(s)) return
      if (s.config.childElementCount) closePicker(s)
      const list = waiting(s), next = list[(list.indexOf(s.visited) + 1) % list.length]
      if (!next) return
      s.visited = next
      next.scrollIntoView({block:next.offsetHeight > innerHeight / 2 ? 'start' : 'center'})
      next.focus({preventScroll:true})
    })
    s.wait = wait
    root.append(b, wait)
  }
  // The requests waiting for the user, in the order of the page.
  function waiting(s) {
    const place = (box, other) => box.getRootNode() === other.getRootNode() ? box : box.getRootNode().host
    return [...s.decisions.values(), ...s.cards.values()].map(entry => entry.element).filter(box => box.isConnected)
      .sort((a, b) => place(a, b).compareDocumentPosition(place(b, a)) & Node.DOCUMENT_POSITION_PRECEDING ? 1 : -1)
  }
  function showCounts(s) {
    const count = s.cards.size + s.decisions.size
    if (s.wait) {
      s.wait.hidden = !count
      set(s.wait.firstChild, String(count))
      s.wait.title = count !== 1 ? count + ' requests are waiting for you' : (s.data.reading ? 'A question about the folder' : s.cards.size ? 'A command' : 'An edit') + ' is waiting for you'
      s.wait.setAttribute('aria-label', s.wait.title)
    }
  }

  // From a line of the conversation to its files in the editor, where each change has its own Undo and Keep. Only the paths
  // leave for the page, on a real click; it answers whether it showed them. What waits for approval never goes there.
  const inEditor = (s, paths) => !!s.folderHost && !s.folderHost.dispatchEvent(new CustomEvent('editor', {detail:paths, cancelable:true}))
  // The files of a line that are left to review, under their name of now, else all of them. A deleted file with nothing
  // left to review has nothing to show.
  const leftOf = (s, paths) => s.review ? s.review.files.filter(row => paths.includes(row.path) || paths.includes(row.was)).map(row => row.path) : []
  function editorButton(s, whole) {
    let files = []
    const element = button(s, whole ? 'Review all' : 'Open in editor', 'quiet', () => {
      if (!inEditor(s, files)) s.error.textContent = 'These files cannot be shown in the editor.'
    })
    // `all`: the files of the line; `there`: those that can be opened with nothing left to review in them.
    return { element, update(all, there) {
      const left = leftOf(s, all)
      files = left.length ? left : whole ? [] : there
      element.hidden = !files.length
      if (!whole) set(element, left.length > 1 ? 'Review ' + left.length + ' files' : 'Open in editor')
      element.title = (left.length ? 'Review in the editor · ' : 'Open in the editor · ') + files.join(', ')
    } }
  }
  // What is known of the files a command changed (square_review_state.py).
  const ranNote = ({files, git, ignored, note}) => [
    files.length && 'Changed while it ran: ' + files.join(', ') + '. Another program may have done it. They are listed in To review.',
    git && 'Git changed ' + plural(git, 'file') + '.', ignored?.length && 'Ignored by Git, so not listed for review: ' + ignored.join(', ') + '.', note,
  ].filter(Boolean).join(' ')

  // Under the saved line of a command that the native list no longer holds: the files it changed can still be reviewed.
  function ranRow(s) {
    const element = node('div', null, 'row ran'), note = node('span'), open = editorButton(s)
    element.append(note, open.element)
    return { element, update(command) {
      set(note, ranNote(command))
      open.update(command.files, command.files)
    } }
  }

  // A row follows its job across the handoff from the live turn to the saved tool result. What it printed is read only
  // where it shows: under an opened line, and below a check that failed.
  function commandRow(s, id) {
    const element = node('div', null, 'row'), details = node('details'), line = node('summary', null, 'line'), row = cells(line)
    const word = node('span'), note = node('span', null, 'why'), stop = button(s, 'Stop', 'quiet', () => send(s, 'command_stop', { id }))
    const folder = button(s, 'Link folder…', 'quiet', () => folderPanel(s))
    const body = node('div', null, 'details'), sheet = node('div', null, 'sheet'), text = node('pre', null, 'script'), output = node('pre', null, 'printed')
    const [nothing, facts, evidence] = [node('p'), node('p'), node('p')], tail = node('pre', null, 'tail')
    row.text.className = 'shown-below'
    evidence.className = 'ran-files'
    const open = editorButton(s)
    row.state.append(word, note, stop, folder, open.element)
    output.tabIndex = 0
    output.setAttribute('aria-label', 'What the command printed')
    sheet.append(text, output)
    body.append(sheet, nothing, facts, evidence)
    details.append(line, body)
    element.append(details, tail)
    let job, reading = false, complete = false
    // One that could not start says why where another says what it printed.
    const silent = () => job.started_at_ms == null && job.status !== 'failed'
    async function read() {
      const failed = !!job.check && job.status === 'failed' && job.evidence?.state !== 'earlier_version'
      tail.hidden = details.open || !failed || !tail.textContent
      if (!active(s) || complete || reading || silent() || !details.open && !failed) return
      reading = true
      const { status } = job
      try {
        const data = await invoke('command_output', { id })
        if (!active(s) || !element.isConnected) return
        const shown = printed(data.output), follow = output.scrollHeight - output.clientHeight - output.scrollTop < 4
        output.hidden = !shown.trim()
        set(output, shown)
        if (follow) output.scrollTop = output.scrollHeight
        set(tail, shown.trimEnd().split('\n').slice(-4).join('\n'))
        tail.hidden = details.open || !failed || !tail.textContent
        set(nothing, output.hidden ? status === 'running' ? 'Nothing printed yet.' : 'It printed nothing.'
          : data.omitted_bytes ? 'Only the end is kept: the first ' + Math.ceil(data.omitted_bytes / 1024) + ' KB are not shown.' : '')
        complete = status !== 'running'
      } catch (error) {
        set(nothing, 'Could not read what it printed. ' + told(error))
      } finally {
        nothing.hidden = !nothing.textContent
        reading = false
        if (status !== job.status) read()
      }
    }
    listen(details, 'toggle', read)
    return { element, update(next) {
      const { status, started_at_ms, workdir } = job = next, { look, word:said, ...more } = standing(job)
      const running = status === 'running' && !job.stop_requested
      mark(row.mark, look)
      const [first, ...others] = job.command.split('\n')
      set(row.purpose, job.reason)
      set(row.text, first + (others.length ? ' …' : ''))
      set(word, said || labels[status])
      word.className = !said ? 'spoken' : look === 'running' ? 'at-work' : look === 'error' ? 'error' : ''
      remark(note, more)
      stop.hidden = !running
      folder.hidden = !job.cloned
      set(row.measure, Number.isFinite(job.elapsed_ms) && started_at_ms != null ? duration(job.elapsed_ms) : '')
      if (text.textContent !== job.command) script(text, job.command)
      output.hidden ||= silent()
      const about = [
        job.full ? 'Full access allowed it' : job.automatic ? 'Auto allowed it' : status === 'denied' ? 'You denied it'
          : status === 'blocked' || started_at_ms == null ? '' : 'You approved it',
        started_at_ms != null && moment(started_at_ms), 'in ' + folderName(workdir), job.network && 'without the network', job.exit_code ? 'exit code ' + job.exit_code : '',
        job.background && 'in the background', running && 'pausing the conversation leaves it running',
      ].filter(Boolean).join(' · ')
      set(facts, about[0].toUpperCase() + about.slice(1) + (job.policy_reason && (job.automatic && !job.full || status === 'blocked') ? '. ' + job.policy_reason : ''))
      facts.title = workdir
      const command = s.review?.commands.find(entry => entry.id === id) || {files:[]}
      open.update(command.files, command.files)
      set(evidence, [command.files.length ? ranNote(command) : [job.tracked_changes?.length && 'Changed while it ran: ' + job.tracked_changes.join(', ')
        + '. Another program may have done it.', ranNote(command)].filter(Boolean).join(' '),
        job.check && coverage(job)].filter(Boolean).join(' '))
      for (const p of [nothing, facts, evidence]) p.hidden = !p.textContent
      read()
    } }
  }

  // The texts of an edit are drawn as a corrected manuscript. The broker's diff is only cut into lines and never
  // rewritten: what is struck, what is put in and the numbers all come from it.

  // The lines of a diff, counted by its headers, so that a line which looks like a mark of the format stays text.
  function diffLines(diff) {
    const rows = [], lines = diff.split('\n')
    let before = 0, after = 0, gone = 0, come = 0
    if (!lines.at(-1)) lines.pop()
    for (const line of lines) {
      const text = line.slice(1)
      if (line[0] === '\\') rows.at(-1).unfinished = true
      else if (gone || come) {
        if (line[0] === '-') rows.push({ kind:'gone', text, before:before++ })
        else if (line[0] === '+') rows.push({ kind:'come', text, after:after++ })
        else rows.push({ kind:'same', text, before:before++, after:after++ })
        if (line[0] !== '+') gone--
        if (line[0] !== '-') come--
      } else {
        const [, old, now] = line.split(' ').map(range => range.slice(1).split(',').map(Number))
        if (rows.length) rows.push({ kind:'gap' });
        [before, gone] = old;
        [after, come] = now
      }
    }
    // A file whose lines all end in CR LF shows no mark for it.
    if (rows.every(row => row.kind === 'gap' || row.text.endsWith('\r'))) for (const row of rows) row.text = row.text?.slice(0, -1)
    return rows
  }

  // Which items of two lists have no counterpart in the other, by their longest common subsequence.
  function differing(old, now) {
    let head = 0, tail = 0
    while (head < old.length && head < now.length && old[head] === now[head]) head++
    while (tail < Math.min(old.length, now.length) - head && old.at(-1 - tail) === now.at(-1 - tail)) tail++
    const n = old.length - head - tail, m = now.length - head - tail, width = m + 1
    const gone = old.map((_, i) => i >= head && i < head + n), come = now.map((_, j) => j >= head && j < head + m)
    // The table takes 4 bytes a pair: beyond 64 MB the whole middle counts as changed.
    if ((n + 1) * width > 2 ** 24) return [gone, come]
    const common = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      common[i * width + j] = old[head + i] === now[head + j] ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1])
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (old[head + i] === now[head + j]) gone[head + i++] = come[head + j++] = false
      else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) i++
      else j++
    }
    return [gone, come]
  }

  const segments = new Intl.Segmenter(undefined, { granularity:'word' })
  // A line as its words, spaces and signs, a TeX command in one piece.
  function tokens(line) {
    const list = []
    for (const { segment } of segments.segment(line)) {
      if (list.at(-1) === '\\') list[list.length - 1] += segment
      else list.push(segment)
    }
    return list
  }
  // A line that took the place of another as one text, in pieces: words struck, words put in, then what both share.
  // Null when they share too little to be the same sentence (the measure of revisions.py).
  function correction(before, after) {
    const old = tokens(before), now = tokens(after), [gone, come] = differing(old, now), pieces = [{ gone:'', come:'', same:'' }]
    if (2 * gone.filter(out => !out).length < 0.4 * (old.length + now.length)) return null
    for (let i = 0, j = 0; i < old.length || j < now.length;) {
      const from = i, to = j, last = pieces.at(-1)
      while (gone[i]) i++
      while (come[j]) j++
      let struck = old.slice(from, i), put = now.slice(to, j)
      const start = j
      while (i < old.length && !gone[i] && !come[j]) i++, j++
      let same = now.slice(start, j)
      // Words put in or taken out start at a space where they can: "2^{n}[ for every $n$].", not "2^{n}[$ for every $n]$.".
      const [words, other] = put.length ? [put, struck] : [struck, put], turned = other.length ? 0 : words.findIndex(word => !word.trim())
      if (turned > 0 && words.slice(0, turned).every((word, n) => word === same[n])) {
        last.same += words.slice(0, turned).join('')
        words.push(...words.splice(0, turned))
        same = same.slice(turned)
      }
      [struck, put, same] = [struck, put, same].map(list => list.join(''))
      // Two replacements with only a space between them read as one.
      if (!last.same.trim() && last.gone.trim() && last.come.trim() && (struck || put)) {
        last.gone += last.same + struck
        last.come += last.same + put
        last.same = same
      } else pieces.push({ gone:struck, come:put, same })
    }
    return pieces.filter(piece => piece.gone || piece.come || piece.same)
  }
  // Where lines take the place of lines, each beside the one it replaces: one corrected line when they are the same
  // sentence, else the old ones struck and the new ones after them.
  function corrected(rows) {
    const out = []
    for (let i = 0; i < rows.length;) {
      const gone = [], come = []
      while (rows[i]?.kind === 'gone') gone.push(rows[i++])
      while (rows[i]?.kind === 'come') come.push(rows[i++])
      if (!gone.length && !come.length) out.push(rows[i++])
      let struck = [], put = []
      for (let n = 0; n < Math.max(gone.length, come.length); n++) {
        const [old, now] = [gone[n], come[n]], pieces = old && now && correction(old.text, now.text)
        if (pieces) {
          out.push(...struck, ...put, { kind:'corrected', pieces, before:old.before, after:now.after, unfinished:now.unfinished, finished:old.unfinished && !now.unfinished })
          struck = []
          put = []
        } else {
          if (old) struck.push(old)
          if (now) put.push(now)
        }
      }
      out.push(...struck, ...put)
    }
    return out
  }
  // The lines two versions of a file differ by, with the three around them (a moved file comes as two whole texts).
  function compared(old, now) {
    const [gone, come] = differing(old.map(row => row.text), now.map(row => row.text)), rows = []
    for (let i = 0, j = 0; i < old.length || j < now.length;) {
      if (gone[i]) rows.push(old[i++])
      else if (come[j]) rows.push(now[j++])
      else rows.push({ kind:'same', text:now[j].text, before:old[i++].before, after:now[j++].after })
    }
    const near = rows.map((_, i) => rows.slice(Math.max(0, i - 3), i + 4).some(row => row.kind !== 'same'))
    const shown = []
    rows.forEach((row, i) => {
      if (!near[i]) return
      if (shown.length && !near[i - 1]) shown.push({ kind:'gap' })
      shown.push(row)
    })
    return shown
  }

  // The files of a view, each once, with their parts: what can be taken or left on its own. An applied move and its undo
  // come as two halves, which are one file again.
  function changedFiles(view, undoing) {
    const files = [], seen = new Set()
    const part = (hunks, rows) => ({ rows, ids:hunks.map(hunk => hunk.id), selected:hunks.every(hunk => hunk.selected), needs:hunks.flatMap(hunk => hunk.depends_on || []),
      additions:rows.filter(row => row.kind === 'come').length, deletions:rows.filter(row => row.kind === 'gone').length })
    for (const file of view.files) {
      const move = view.moves?.find(paths => paths.includes(file.path)), hunks = file.hunks || []
      const halves = move && (undoing ? [...move].reverse() : move).map(path => view.files.find(half => half.path === path))
      if (seen.has(file.path)) continue
      if (halves?.every(Boolean)) {
        const [from, to] = halves, both = halves.flatMap(half => half.hunks || [])
        const rows = half => (half.hunks || []).flatMap(hunk => diffLines(hunk.diff))
        seen.add(from.path).add(to.path)
        files.push({ ...to, kind:'move', from:from.path, parts:both.length ? [part(both, compared(rows(from), rows(to)))] : [] })
      } else files.push({ ...file, path:file.to || file.path, from:file.to && file.path, parts:hunks.map(hunk => part([hunk], diffLines(hunk.diff))) })
    }
    return files
  }

  // Characters that draw nothing, or draw what is not written, are shown by their code.
  const visible = text => text.replace(/(?![\t\n])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu,
    c => '\\u' + c.codePointAt(0).toString(16).padStart(4, '0'))
  // A long stretch that did not change keeps what stands beside a correction. The rest is one click away.
  const NEAR = 70
  function stretch(text, changedBefore, changedAfter) {
    const from = changedBefore || !changedAfter ? text.lastIndexOf(' ', NEAR) + 1 || NEAR : 0
    const to = changedAfter ? text.indexOf(' ', text.length - NEAR) + 1 || text.length - NEAR : text.length
    if (to - from < NEAR) return [visible(text)]
    const rest = node('button', '…', 'far')
    rest.type = 'button'
    rest.title = 'Show the rest of the line'
    rest.setAttribute('aria-label', rest.title)
    listen(rest, 'click', () => {
      toggled(rest)
      rest.replaceWith(visible(text.slice(from, to)))
    })
    return [visible(text.slice(0, from)), rest, visible(text.slice(to))]
  }
  const signs = { gone:['−', 'Removed: '], come:['+', 'Added: '], corrected:['', 'Corrected: '], same:['', ''] }
  // Numbers are those of the file as it is now (`side`): a line that is not in it has none, unless none of them is.
  function textBlock(rows, side) {
    const block = node('div', null, 'text'), at = rows.some(row => row[side] != null) ? side : side === 'before' ? 'after' : 'before'
    const lines = corrected(rows), room = Math.round(2 * innerHeight / 19)
    const draw = row => {
      const line = node('div', null, row.kind), text = node('span')
      if (row.kind === 'gap') return line
      const [sign, spoken] = signs[row.kind]
      if (spoken) text.append(node('span', spoken, 'spoken'))
      if (row.kind === 'corrected') row.pieces.forEach(({ gone, come, same }, i, all) => {
        if (gone) text.append(node('del', visible(gone)))
        if (come) text.append(node('ins', visible(come)))
        text.append(...stretch(same, !!(gone || come), i + 1 < all.length))
      })
      else if (row.kind === 'same') text.append(...stretch(row.text, false, false))
      else {
        const shown = visible(row.text), words = shown.trimStart()
        text.append(shown.slice(0, shown.length - words.length), node(row.kind === 'gone' ? 'del' : 'ins', words))
      }
      line.append(node('i', row[at] ?? ''), node('i', sign), text)
      if (row.unfinished || row.finished) line.append(node('small', row.finished ? 'line break added at the end' : 'no line break at the end'))
      return line
    }
    block.append(...lines.slice(0, room).map(draw))
    if (lines.length > room) {
      const rest = node('button', 'Show the other ' + plural(lines.length - room, 'line'), 'more-lines')
      rest.type = 'button'
      listen(rest, 'click', () => {
        toggled(rest)
        rest.replaceWith(...lines.slice(room).map(draw))
      })
      block.append(rest)
    }
    return block
  }
  // Where a part stands in the file as it is now.
  function placeOf(rows, side) {
    const numbers = rows.filter(row => row.kind !== 'same' && row[side] != null).map(row => row[side])
    if (numbers.length) return numbers.length === 1 ? 'Line ' + numbers[0] : 'Lines ' + numbers[0] + '–' + numbers.at(-1)
    const first = rows.findIndex(row => row.kind !== 'same')
    return first > 0 ? 'After line ' + rows[first - 1][side] : 'At the start'
  }

  // Proposals, receipts and exact diffs come from the broker, never from transcript markup. A trace slot is only a place.
  const states = {proposed:['ready', 'Proposed'], declined:['spent', 'Discarded'], applied:['complete', ''], partial:['partial', 'Partly undone'],
    needs_recovery:['error', 'Needs recovery'], changed:['empty', 'Changed since'], undone:['spent', 'Undone'], unchanged:['spent', 'Not applied']}
  const groups = (list, by) => [...list.reduce((all, item) => all.set(by(item), [...all.get(by(item)) || [], item]), new Map())]
  // The edits to list: neither a request nor a proposal that came to nothing.
  const listed = s => s.changes.filter(item => !item.waiting && item.status !== 'declined')
  // A reply that made several edits has one more line, after the last: they are read there as one, each file once, and
  // undone together. It is named by its turn.
  function replies(s) {
    const made = s.changes.filter(item => ['applied', 'partial', 'changed', 'undone', 'needs_recovery'].includes(item.status))
    return groups(made, item => item.turn_id).filter(([, items]) => items.length > 1).map(([turn, items]) => {
      const undone = items.filter(item => item.status === 'undone').length
      items.sort((a, b) => b.created_at_ms - a.created_at_ms)
      return { id:turn, last:items[0], count:items.length, can_undo:items.some(item => item.can_undo), paths:[...new Set(items.flatMap(names))], items,
        status:items.some(item => item.status === 'needs_recovery') ? 'needs_recovery' : undone === items.length ? 'undone' : undone || items.some(item => item.status === 'partial') ? 'partial' : 'applied' }
    })
  }
  // The files of an edit, a moved one under its new name.
  const names = item => item.paths.filter(path => !item.moves?.some(([from]) => from === path))
  function size(additions, deletions) {
    const el = node('span', null, 'size')
    if (additions) el.append(node('span', '+' + additions, 'plus'))
    if (deletions) el.append(node('span', '−' + deletions, 'minus'))
    return el
  }
  // What an edit's own line says: its state in a word only when there is more to say than its size.
  function showEdit(row, item) {
    const [chosen, offered] = item.parts || [], some = item.status === 'applied' && chosen < offered
    const [look, word] = some ? ['partial', chosen + ' of ' + offered + ' parts'] : states[item.status]
    mark(row.mark, look)
    set(row.purpose, item.description ?? `All ${item.count} edits of this reply`)
    set(row.text, names(item).join(', '))
    row.text.title = item.paths.join(', ')
    row.measure.replaceChildren(...!item.items && ['applied', 'proposed', 'changed'].includes(item.status) ? size(item.additions, item.deletions).childNodes : [])
    return [look, word]
  }

  // The inside of an edit: what it changes, then what the user can do with it. A request shows it under the reply, an
  // opened line in place, and the undo of either is the same view turned back. Ticks only choose among the broker's
  // parts: each new choice is read back, and its digest is what the button confirms.
  // The edits of a reply (`whole`) are read and undone all together, so their parts have no ticks.
  function editView(s, id, { element, body, said, error, actions }, waiting, whole) {
    const { epoch } = s.data
    let latest = 0, picked = () => ({})
    const current = () => active(s) && body.isConnected && s.data.epoch === epoch
    const ask = request => invoke('command_changes', {epoch, request:{[whole ? 'turn' : 'id']:id, ...request}})
    // What is on the page stays when a reading is refused, unless the caller has something to show instead.
    async function read(request, use, refused) {
      const mine = ++latest
      error.textContent = ''
      try {
        const view = await ask(request)
        if (mine !== latest || !current()) return
        if (view.id !== id) throw Error('This edit is no longer available.')
        use(view)
      } catch (reason) {
        if (mine !== latest || !current()) return
        if (refused) return refused(told(reason))
        error.textContent = told(reason)
        if (!body.childElementCount) actions.replaceChildren(...(waiting ? [skip()] : []), button(s, 'Try again', '', () => open()))
      }
    }
    async function commit(request) {
      if (!current()) return
      latest++
      s.busy = true
      s.revision++
      setStale(s, true)
      error.textContent = ''
      try {
        const result = await ask(request)
        if (!current()) return
        if (request.verb === 'export') return offerPatch(result.patch)
        s.decided = id
        s.notice.textContent = result.message || ''
        if (result.reason) s.error.textContent = result.message
        s.changeStamp = null
      } catch (reason) {
        if (current()) error.textContent = told(reason)
      } finally {
        s.busy = false
        refresh(s)
      }
    }
    // The user's text first, then the edit, computed again on it. It is applied when it still says the same as what they
    // clicked on, with the same parts taken, else shown again. The save alone lets an edit that needed no approval go on,
    // when nothing was chosen in it: nothing is left to do then.
    async function saveThenApply(view, files, chosen) {
      const said = (files, taken) => JSON.stringify(files.map(file => [file.path, file.parts.map(part => [taken(part), part.rows.filter(row => row.kind !== 'same').map(row => [row.kind, row.text])])]))
      const wanted = said(files, part => chosen.has(part)), choice = picked(), mine = ++latest
      error.textContent = ''
      s.busy = true
      let next, why = ''
      try {
        why = await saveTyped(view.unsaved)
        if (!why) next = await ask({verb:'preview', ...choice})
      } catch (reason) { why = told(reason) } finally { s.busy = false }
      if (mine !== latest || !current()) return
      if (next?.status !== 'proposed') { error.textContent = why; s.changeStamp = null; return refresh(s) }
      const now = changedFiles(next, false), taken = now.flatMap(file => file.parts).filter(part => part.selected)
      if (next.unsaved.length || next.warning && next.warning !== view.warning || said(now, part => part.selected) !== wanted) { draw(next); return }
      commit({verb:'apply', digest:next.digest, selected:taken.flatMap(part => part.ids)})
    }
    const skip = () => button(s, waiting ? 'Skip' : 'Discard', '', () => commit({verb:'discard'}))
    // WebViews can silently decline a download: a copy to select stays in the view.
    function offerPatch(patch) {
      const copy = node('textarea', null, 'export'), link = node('a')
      copy.readOnly = true
      copy.value = patch
      copy.setAttribute('aria-label', 'Exported patch')
      body.querySelector('.exported')?.remove()
      const box = node('div', null, 'exported')
      box.append(node('p', 'If the download did not start, copy the patch below.'), copy)
      body.append(box)
      link.href = URL.createObjectURL(new Blob([patch], {type:'text/plain;charset=utf-8'}))
      link.download = 'square-changes.patch'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 0)
      copy.focus()
      copy.select()
    }

    const show = (view, request, use, refused) => {
      element.dataset.view = view
      read(request, use, refused)
    }
    const open = (why = '') => show('edit', {verb:'preview', ...picked()}, view => {
      draw(view)
      error.textContent = why
    })
    // Back to the edit, from its line: the buttons of a long text are far below it.
    const back = why => {
      open(why)
      element.firstElementChild.focus()
    }
    // `paths`: one file of the edit, a moved one under both its names. The others stay.
    const undo = paths => {
      toggled(element)
      show('undo', {verb:'preview_undo', ...paths && {paths}}, view => draw(view, true, !!paths), back)
    }
    function draw(view, undoing = false, only = false) {
      const proposed = view.status === 'proposed', side = proposed || undoing ? 'before' : 'after'
      const files = changedFiles(view, undoing), parts = !whole && (proposed || undoing) ? files.flatMap(file => file.parts) : []
      const chosen = new Set(parts.filter(part => part.selected)), owner = new Map(parts.flatMap(part => part.ids.map(id => [id, part])))
      const follow = []   // What a new choice changes on the page.
      let {digest} = view

      const selection = () => {
        if (whole) return {}
        const ids = new Set([...chosen].flatMap(part => part.ids))
        if (!undoing) return {selected:[...ids]}
        const hunks = Object.create(null)
        for (const file of view.files) hunks[file.path] = (file.hunks || []).map(hunk => hunk.id).filter(id => ids.has(id))
        return {paths:Object.keys(hunks), hunks}
      }
      picked = () => proposed && chosen.size < parts.length ? selection() : {}
      function choose(list, on) {
        for (const part of list) on ? chosen.add(part) : chosen.delete(part)
        // Taking a part takes what it needs. Leaving one leaves the parts that need it.
        for (let size = -1; size !== chosen.size;) {
          size = chosen.size
          for (const part of [...chosen]) for (const need of part.needs) {
            if (!owner.has(need) || chosen.has(owner.get(need))) continue
            if (on) chosen.add(owner.get(need))
            else chosen.delete(part)
          }
        }
        digest = null
        for (const update of follow) update()
        if (chosen.size) read({verb:undoing ? 'preview_undo' : 'preview', ...selection()}, next => {
          ({digest} = next)
          settle()
        })
      }
      function tick(list, label) {
        const box = node('input')
        box.type = 'checkbox'
        if (label) box.setAttribute('aria-label', label)
        const update = () => {
          const taken = list.filter(part => chosen.has(part)).length
          box.checked = taken === list.length
          box.indeterminate = taken > 0 && taken < list.length
        }
        follow.push(update)
        update()
        listen(box, 'change', event => {
          const on = box.checked
          update()
          if (event.isTrusted && current() && !s.stale && !s.busy) choose(list, on)
        })
        return box
      }
      // The size of the parts that are kept.
      function total(list) {
        const el = node('span', null, 'size'), kept = () => parts.length ? list.filter(part => chosen.has(part)) : list
        const update = () => el.replaceChildren(...size(kept().reduce((n, part) => n + part.additions, 0), kept().reduce((n, part) => n + part.deletions, 0)).childNodes)
        follow.push(update)
        update()
        return el
      }
      // Undone since, whole: named, and folded away from what the files hold now.
      const gone = file => !proposed && !undoing && file.status === 'Undone'
      function describe(file) {
        const outcomes = {Undone:'undone', Partial:'partly undone', Conflict:'changed since', Unknown:'could not be checked', Unchanged:'not applied'}
        const kinds = undoing ? {create:'comes back', delete:'goes away'} : {create:'new', delete:'deleted'}
        const note = [file.from ? 'moved from ' + file.from : kinds[file.kind], file.permissions && 'Permissions ' + file.permissions,
          !proposed && !undoing && files.length > 1 && outcomes[file.status]].filter(Boolean).join(' · ')
        return [node('code', file.path), node('span', note, file.kind === 'delete' && !undoing ? 'note minus' : 'note'), gone(file) ? node('span') : total(file.parts)]
      }
      function fileBlock(file, unfolded) {
        const alone = files.length === 1, block = node(alone ? 'div' : 'details', null, gone(file) ? 'file gone' : 'file')
        if (!alone) {
          const line = node('summary', null, 'file-line')
          if (parts.length > 1 && file.parts.length) line.append(tick(file.parts, file.path))
          line.append(...describe(file))
          if (!whole && !proposed && !undoing && file.can_undo) {
            const one = button(s, 'Undo…', 'quiet undo', () => undo(file.from ? [file.from, file.path] : [file.path]))
            one.setAttribute('aria-label', 'Undo ' + file.path)
            line.append(one)
          }
          block.append(line)
          block.open = unfolded
        }
        for (const part of file.parts) {
          const place = node('div', null, 'place')
          if (parts.length && file.parts.length > 1) {
            const label = node('label')
            label.append(tick([part]), placeOf(part.rows, side))
            place.append(label)
          }
          const update = () => place.classList.toggle('off', parts.length > 0 && !chosen.has(part))
          follow.push(update)
          update()
          place.append(part.rows.length ? textBlock(part.rows, side) : node('p', file.from ? 'The text is the same.' : 'The file is empty.', 'nothing'))
          block.append(place)
        }
        if (!file.parts.length) block.append(node('p', file.from || file.permissions ? 'The text is the same.' : 'The text of this edit is no longer kept.', 'nothing'))
        return block
      }

      const sheet = node('div', null, 'sheet'), notes = []
      // One column of line numbers for the whole edit, so that its parts stand on one margin.
      const last = files.flatMap(file => file.parts).flatMap(part => part.rows).reduce((most, row) => Math.max(most, row.before ?? 0, row.after ?? 0), 0)
      sheet.style.setProperty('--digits', String(last).length)
      let lines = 0
      // The files are open as long as they fit in the window together.
      for (const file of files) {
        sheet.append(fileBlock(file, !gone(file) && (!lines || lines < innerHeight / 19)))
        if (!gone(file)) lines += file.parts.reduce((n, part) => n + part.rows.length, 0)
      }
      if (undoing) notes.push(node('p', (whole ? 'Undo all the edits of this reply?' : only ? 'Undo the edit of this file? The others stay.' : 'Undo this edit?') + ' The struck text goes away and the text in green comes back.'))
      else if (view.status === 'undone') notes.push(node('p', whole ? 'The edits as they were before you undid them.' : 'The edit as it was before you undid it.'))
      else if (view.status === 'declined') notes.push(node('p', 'The edit as it was proposed. Nothing was changed.'))
      else if (view.files.some(file => file.undone && !gone(file))) notes.push(node('p', 'The whole edit' + (whole ? 's' : '') + ', with the parts you undid since.'))
      else if (whole && !files.length) notes.push(node('p', 'These edits cancel out: every file is as it was before the reply.'))
      if (view.warning) notes.push(node('p', view.warning, 'caution'))
      // Check the original rows before a move folds its source into the destination.
      if (proposed && view.files.some(file => file.existing === null)) {
        notes.push(node('p', 'Git status unavailable. Check for uncommitted changes before applying this edit.', 'caution'))
      }
      for (const file of view.files) if (file.existing) {
        const deletion = file.kind === 'delete' && !view.moves?.some(([from]) => from === file.path)
        notes.push(node('p', file.path + ' has uncommitted changes (' + file.existing + ').'
          + (deletion ? ' They will be deleted with the file.' : ''), 'caution'))
      }
      if (files.length === 1) {
        const which = node('p', null, 'which'), [path, note, size] = describe(files[0])
        which.append(path, note, ...waiting ? [size] : [])
        notes.unshift(which)
      }
      sheet.hidden = !files.length
      body.replaceChildren(...notes, sheet, ...(undoing || proposed ? [] : checkLines(view.checks)))

      // The buttons.
      let confirm
      function settle() {
        if (!confirm) return
        const some = chosen.size < parts.length ? ' ' + chosen.size + ' of ' + parts.length : ''
        set(confirm, (undoing ? whole ? 'Undo all' : 'Undo' : view.unsaved?.length ? 'Save and apply' : 'Apply') + some + (waiting ? ' and continue' : ''))
        hold(s, confirm, !digest || !whole && !chosen.size)
      }
      said.replaceChildren()
      actions.replaceChildren()
      if (proposed && !view.writable) said.append('Read only: this edit can be exported, not applied. ')
      if (proposed) said.append(button(s, 'Export patch', 'quiet', () => { if (digest && chosen.size) commit({verb:'export', digest, ...selection()}) }))
      if (undoing) actions.append(button(s, whole ? 'Keep them' : 'Keep it', '', back))
      else if (proposed) actions.append(skip())
      else if (view.can_review) said.append(button(s, view.retry_review ? 'Ask again for a second reading…' : 'Ask for a second reading…', 'quiet', review))
      if (undoing || proposed && view.writable) {
        confirm = button(s, '', 'approve', () => view.unsaved?.length ? saveThenApply(view, files, chosen) : commit({verb:undoing ? 'undo' : 'apply', digest, ...selection()}))
        follow.push(settle)
        actions.append(confirm)
        settle()
      }
      if (undoing) actions.firstChild.focus({preventScroll:true})
    }
    // The checks of the reply, as far as they bear on the files of this edit.
    function checkLines(checks) {
      return (checks || []).map(check => {
        const job = s.data.jobs.find(job => job.id === check.id), line = node('div', null, 'line check'), row = cells(line)
        const { look, word, ...more } = standing({ ...check, check:true }), note = node('span', null, 'why')
        mark(row.mark, look)
        row.purpose.textContent = job?.reason || 'Check'
        row.text.textContent = job?.command || ''
        remark(note, more)
        row.state.append(node('span', word, look === 'error' ? 'error' : ''), note)
        row.measure.textContent = check.started_at_ms == null ? '' : moment(check.started_at_ms)
        line.title = coverage(check)
        return line
      })
    }
    // A second reading leaves this conversation behind: what the next message would send is all said here.
    function review() {
      toggled(element)
      show('reading', {verb:'review'}, view => {
        const box = node('div'), note = node('p', view.warning, 'why')
        body.append(box)
        said.replaceChildren()
        actions.replaceChildren(button(s, 'Back', '', back))
        if (!view.token) return box.append(note)
        const sent = node('details', null, 'exact'), list = node('div')
        list.append(node('span', 'Your request', 'heading'), node('p', view.intent), node('span', 'The change', 'heading'), node('pre', view.patch),
          node('span', 'Checks and versions of the files', 'heading'), node('pre', JSON.stringify({checks:view.checks, versions:view.versions}, null, 2)))
        sent.append(node('summary', 'Exactly what is sent'), list)
        box.append(node('p', 'Your next message sends your original request, this change and its checks to the same model, and nothing else of the conversation. The model can run no command and edit no file.'), sent, note)
        actions.append(button(s, 'Use in next message', 'approve', () => {
          if (!current() || !s.code) return
          // In the panel, which closes, the line closes with it.
          if (s.config.contains(element)) element.open = false
          else open()
          focusNext(s, {intent:'review', review_token:view.token, approved:true, targets:view.paths.map(path => ({kind:'file', path}))})
        }))
      })
    }
    function close() {
      latest++
      picked = () => ({})
      delete element.dataset.view
      for (const part of [body, said, actions, error]) part.replaceChildren()
    }
    return { open, undo, close }
  }

  // An edit that waits: a request like a command's, with its text in it.
  function editRequest(s, item) {
    const asked = request('Edit', item.description, item.model), view = editView(s, item.id, asked, true)
    let seen
    // Read again when its files have unsaved text or have it no more, or when it could not be applied: what its button says
    // and what it would write are then others. What the user chose in it stays.
    return { ...asked, ...view, update(item) {
      const now = JSON.stringify([item.typed, item.warning])
      if (seen !== undefined && seen !== now && asked.element.dataset.view === 'edit') view.open(asked.error.textContent)
      seen = now
    } }
  }
  // An edit that was made, or drafted: one line where it happened, which opens on its text. `whole`: all those of a reply.
  function editRow(s, id, whole) {
    const element = node('details', null, 'row'), line = node('summary', null, 'line'), row = cells(line), word = node('span')
    const place = node('div', null, 'details'), body = node('div', null, 'stack'), error = node('p', null, 'error'), foot = node('div', null, 'actions')
    const said = node('div', null, 'said'), actions = node('div', null, 'controls')
    error.setAttribute('role', 'alert')
    foot.append(error, said, actions)
    place.append(body, foot)
    element.append(line, place)
    row.text.className = 'shown-below'
    watchHeight(element, body)
    const view = editView(s, id, { element, body, said, error, actions }, false, whole)
    const undo = button(s, whole ? 'Undo all…' : 'Undo…', 'quiet undo', () => {
      element.open = true
      view.undo()
    })
    let seen
    const open = editorButton(s, whole)
    row.state.append(word, undo, open.element)
    listen(element, 'toggle', () => {
      if (!element.open) view.close()
      else if (!element.dataset.view) view.open()
    })
    return { element, update(item) {
      const [look, outcome] = showEdit(row, item), stamp = JSON.stringify((item.items || [item]).map(({ id, status, can_undo, parts }) => [id, status, can_undo, parts]))
      set(word, outcome || 'Applied')
      word.className = !outcome ? 'spoken' : look === 'error' ? 'error' : ''
      undo.hidden = !item.can_undo
      // An edit undone or never made has no text in the files; a deleted file opens only while that is left to review.
      const there = ['applied', 'partial', 'changed'].includes(item.status) ? names(item) : []
      open.update(there, there.filter(path => item.kinds?.[path] !== 'delete'))
      // A second undo can leave the line as it was: the decision too brings the edit back.
      if (element.open && (seen !== undefined && seen !== stamp || s.decided === id)) view.open()
      seen = stamp
    } }
  }

  // The edits of the conversation in the notebook, the latest first, each with the way to it. The page is told how many
  // which are here and how many files they changed, never what was done: it lists the others from its saved receipts.
  function showChanges(s, host, root) {
    const made = listed(s).sort((a, b) => (b.created_at_ms ?? Infinity) - (a.created_at_ms ?? Infinity)), [, saved, list] = root.children
    const whole = new Map(replies(s).map(reply => [reply.last.id, reply])), rows = made.flatMap(item => whole.has(item.id) ? [whole.get(item.id), item] : [item])
    const key = JSON.stringify([s.epoch, rows.map(item => [item.id, item.status, item.parts, item.count])])
    if (list.dataset.key === key) return
    list.dataset.key = key
    saved.hidden = made.length > 0
    list.replaceChildren(...rows.map(item => {
      const line = button(s, null, null, () => goTo(s, item.id, host, line)), edit = node('span', null, 'edit')
      const row = { mark:node('span', null, 'mark'), purpose:node('span', null, 'purpose'), text:node('span', null, 'files'), measure:node('span', null, 'now') }
      const [, word] = showEdit(row, item)
      if (item.items) row.purpose.textContent = `All ${item.count} edits of one reply`
      edit.append(row.purpose, row.text)
      line.append(row.mark, edit, node('span', word, 'now'), row.measure)
      return line
    }))
    const files = new Set(made.filter(item => !['proposed', 'undone', 'unchanged'].includes(item.status)).flatMap(names)).size
    host.dispatchEvent(new CustomEvent('listed', {detail:{edits:made.map(item => item.id), files}}))
  }
  // To the edit where it was made, or above the message box when that part of the conversation is not on the page. The
  // page first uncovers the conversation, where the notebook hides it.
  function goTo(s, id, host, line) {
    host.dispatchEvent(new Event('reveal'))
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const element = (s.edits.get(id) || s.wholes.get(id))?.element
      if (!element || !active(s)) return
      if (s.opener) closePicker(s)
      if (!element.isConnected) {
        const { box, body, close } = panel(s, s.wholes.has(id) ? 'Edits' : 'Edit', folderName(s.data.workspace))
        body.append(element)
        openPicker(s, box, line, close)
        s.far = id
        element.open = true
        return
      }
      element.open = true
      element.scrollIntoView({block:'start'})
      toggled(element, true, true)
      element.querySelector('summary').focus({preventScroll:true})
    }))
  }

  function clearChanges(s) {
    s.review = null
    for (const list of [s.decisions, s.edits, s.wholes]) {
      for (const entry of list.values()) entry.element.remove()
      list.clear()
    }
    s.changes = []
    if (s.far) closePicker(s)
  }

  // Read the list again when the broker says it moved, or when the user comes back to the window: files can change
  // outside. Lines and requests stay as they are, with what the user chose in them, until the folder's grant ends.
  async function loadChanges(s, data, revision) {
    const {epoch, change_version} = data
    const stamp = data.linked && !data.disconnected && s.chat && change_version != null
      ? JSON.stringify([epoch, change_version]) : null
    if (s.changeEpoch !== epoch || !stamp) clearChanges(s)
    s.changeEpoch = epoch
    if (s.changeStamp === stamp) return
    s.changeStamp = null
    if (!stamp) return
    try {
      const result = await invoke('command_changes', {epoch, request:{verb:'list'}})
      if (!active(s) || revision !== s.revision) return
      const changes = result.changes.filter(item => item.id && Object.hasOwn(states, item.status))
      for (const id of s.checked) if (!changes.some(item => item.id === id && item.preflight)) s.checked.delete(id)
      // The signed bridge attaches the editor's current unsaved paths.
      // Only the runtime can decide whether the live edit may auto-apply.
      // Never replay an uncertain write. Re-read the journal or show the diff.
      const check = changes.find(item => item.status === 'proposed' && item.preflight && !s.checked.has(item.id))
      if (check) {
        s.checked.add(check.id)
        try {
          await invoke('command_changes', {epoch, request:{verb:'preflight', id:check.id}})
        } catch (error) {
          if (active(s) && revision === s.revision) s.error.textContent = told(error)
        }
        s.dirty = true
        return
      }
      // Without it the lines still open their files, but cannot say which are left to review.
      const review = await invoke('command_changes', {epoch, request:{verb:'review_list'}}).catch(() => null)
      if (!active(s) || revision !== s.revision) return
      s.review = review
      s.changes = changes
      s.changeStamp = stamp
    } catch (error) {
      if (!active(s) || revision !== s.revision) return
      clearChanges(s)
      s.error.textContent = 'Edits unavailable. ' + told(error)
    }
  }

  // Work that only looked or ran is folded under its count once there are three of it. What changed files, a check and
  // what still runs keep their own line. The lines of a saved reply come as one run, those of a live one are cut by
  // the lines that stay. Fold presentation only: never move a job or hide a control to stop it.
  const folds = new WeakMap()
  function foldRuns(root, entries, slot) {
    const lines = folds.get(root) || new Map(), used = new Set(), runs = [[]]
    folds.set(root, lines)
    for (const entry of entries) {
      if (!entry.apart) runs.at(-1).push(entry)
      else if (!slot) runs.push([])
    }
    for (const { element } of entries) for (const name of ['folded', 'within']) element.removeAttribute(name)
    let collapsed = false
    for (const run of runs) {
      const past = run.filter(entry => entry.past), first = run[0]?.element
      const folding = past.length > 2
      if (folding) {
        used.add(first)
        if (!lines.has(first)) lines.set(first, countLine(past.some(entry => entry.element.querySelector('details[open]') || slots.get(entry.element)?.querySelector('details[open]'))))
        const line = lines.get(first)
        if (line.element.nextSibling !== (slot || first)) root.insertBefore(line.element, slot || first)
        line.update(past)
      }
      const shut = folding && !lines.get(first).open()
      collapsed ||= shut
      for (const entry of run) {
        entry.element.toggleAttribute('folded', shut && entry.past)
        if (folding) entry.element.setAttribute('within', '')
      }
    }
    for (const [first, line] of lines) if (!used.has(first)) {
      line.element.remove()
      lines.delete(first)
    }
    if (slot) {
      root.host.toggleAttribute('collapsed', collapsed)
      root.host.toggleAttribute('opened', used.size > 0 && !collapsed)
    }
  }
  // "4 readings, 3 commands", a square for each and what did not go well.
  function countLine(open) {
    const element = node('button', null, 'line'), row = cells(element), strip = node('span', null, 'strip')
    element.type = 'button'
    element.setAttribute('aria-expanded', String(open))
    row.text.replaceWith(strip)
    listen(element, 'click', () => {
      const open = element.getAttribute('aria-expanded') !== 'true'
      element.setAttribute('aria-expanded', String(open))
      toggled(element, open)
      place()
    })
    return { element, open:() => element.getAttribute('aria-expanded') === 'true', update(past) {
      const readings = past.filter(entry => entry.reading).length, commands = past.length - readings
      const looks = past.map(entry => entry.look), bad = groups(past.filter(entry => entry.word), entry => entry.word.toLowerCase())
      mark(row.mark, bad.length ? 'partial' : commands ? 'complete' : 'read')
      set(row.purpose, [readings && plural(readings, 'reading'), commands && plural(commands, 'command')].filter(Boolean).join(', '))
      set(row.state, bad.map(([word, list]) => list.length + ' ' + word).join(', '))
      const drawn = looks.length > 12 ? [] : looks
      if (strip.dataset.looks === drawn.join()) return
      strip.dataset.looks = drawn.join()
      strip.replaceChildren(...drawn.map(look => square(look, 11)))
    } }
  }
  // A saved line outside the native list: its outcome as the page wrote it.
  function savedEntry(element) {
    const outcome = element.getAttribute('outcome') || '', reading = outcome === 'read' || outcome === 'unread', refused = outcome === 'unread' || outcome === 'refused'
    const never = outcome === 'not_run', status = never ? 'cancelled' : outcome
    const { look, word } = refused ? { look:'spent', word:'not done' } : reading ? { look:'read', word:'' } : standing({ status, started_at_ms:never ? null : 0 })
    return { element, reading, look, word, past:reading || refused || Object.hasOwn(labels, status) && status !== 'pending' && status !== 'running', apart:false }
  }

  function render(s) {
    if (!active(s) || !s.data) return
    const saved = new Map(), turns = new Map(), changes = new Map(), unfinished = new Map(), shown = new Map(), folders = []
    const callKey = (turn, call) => JSON.stringify([turn, call])
    let orphan
    for (const [host, root] of slots) {
      if (host.getAttribute('chat') !== s.chat) continue
      if (host.localName === 'square-command-group') {
        folders.push(host)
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
      if (host.localName === 'square-command-changes') continue
      const job = host.getAttribute('job'), turn = host.getAttribute('turn'), call = host.getAttribute('call')
      shown.set(root, [])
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

    // Where an item stands: on the line of its own call, else under the reply being written, else (`loose`) after
    // everything. One that asks the user stays under the reply although the page may have the line of its call
    // already: a move takes it out of the page for an instant, and WebKit moves the view with it when it is tall.
    const standsIn = (own, turn, asks, loose) => (asks ? turns.get(turn) || own : own || turns.get(turn)) || (loose ? orphan : null)

    // The edits.
    const placed = new Set()
    for (const [entries, waits] of [[s.decisions, true], [s.edits, false]]) for (const [id, entry] of entries) {
      if (s.changes.some(item => item.id === id && !!item.waiting === waits)) continue
      entry.element.remove()
      entries.delete(id)
    }
    for (const item of s.changes) {
      const target = standsIn(changes.get(item.id), item.turn_id, item.waiting, item.waiting)
      if (item.waiting && !s.decisions.has(item.id)) s.decisions.set(item.id, editRequest(s, item))
      else if (!item.waiting && !s.edits.has(item.id)) s.edits.set(item.id, editRow(s, item.id))
      const entry = (item.waiting ? s.decisions : s.edits).get(item.id)
      if (target) {
        placed.add(item.id)
        shown.get(target).push({ element:entry.element, at:item.created_at_ms ?? Infinity, apart:true })
      } else if (item.waiting && entry.element.parentNode !== s.pending) s.pending.prepend(entry.element)
      entry.update(item)
    }

    const whole = replies(s)
    for (const [id, entry] of s.wholes) if (!whole.some(reply => reply.id === id)) {
      entry.element.remove()
      s.wholes.delete(id)
    }
    for (const reply of whole) {
      // After the last of them that the page shows.
      const last = reply.items.find(item => changes.has(item.id)) || reply.last, target = standsIn(changes.get(last.id), reply.id, false, false)
      if (!s.wholes.has(reply.id)) s.wholes.set(reply.id, editRow(s, reply.id, true))
      const entry = s.wholes.get(reply.id)
      if (target) {
        placed.add(reply.id)
        shown.get(target).push({ element:entry.element, at:last.created_at_ms + 0.5, apart:true })
      }
      entry.update(reply)
    }

    // What waits for an answer about a command or the folder. Its buttons are made again whenever what is reviewed changes:
    // no approval survives a folder change, and no refresh can overwrite a newer choice.
    const asks = new Set(), ran = new Set()
    function asking(id, key, make, target) {
      const old = s.cards.get(id)
      asks.add(id)
      if (old?.key !== key) {
        const element = make()
        old?.element.replaceWith(element)
        s.cards.set(id, { key, element })
      }
      const { element } = s.cards.get(id)
      if (target) shown.get(target).push({ element, at:Infinity, apart:true })
      else if (element.parentNode !== s.pending) s.pending.append(element)
    }
    if (s.data.reading) {
      const { turn } = s.data.reading, id = 'read ' + turn
      asking(id, JSON.stringify([s.data.epoch, turn, s.data.reading.model]), () => readRequest(s, id, turn), standsIn(null, turn, true, true))
    }

    // The commands. One that waits is a request, and becomes a line once it is decided.
    for (const job of s.data.jobs.slice().reverse()) {
      const { id, status, workdir, command } = job
      if (job.chat !== s.chat || !s.chat || !id || !command || !workdir || !Object.hasOwn(labels, status) || asks.has(id) || ran.has(id)) continue
      const asked = status === 'pending' && !job.automatic
      const own = saved.get(id) || unfinished.get(callKey(job.turn_id, job.call_id))
      const target = standsIn(own, job.turn_id, asked, status === 'pending' || status === 'running')
      if (asked) {
        asking(id, JSON.stringify([workdir, command, job.reason, job.policy_reason, job.model, job.background, job.network]), () => approval(s, job), target)
        continue
      }
      if (!target) continue
      ran.add(id)
      if (!s.rows.has(id)) s.rows.set(id, commandRow(s, id))
      const entry = s.rows.get(id), { look, word } = standing(job)
      entry.update(job)
      shown.get(target).push({ element:entry.element, at:job.started_at_ms ?? Infinity, look, word, past:!['pending', 'running'].includes(status),
        apart:!!(job.check || job.cloned || job.tracked_changes?.length) })
    }
    const past = new Set()
    for (const command of s.review?.commands || []) {
      const { id } = command, target = saved.get(id)
      if (!target || ran.has(id) || asks.has(id) || !ranNote(command)) continue
      past.add(id)
      if (!s.past.has(id)) s.past.set(id, ranRow(s))
      s.past.get(id).update(command)
      shown.get(target).push({ element:s.past.get(id).element, at:Infinity, apart:true, beside:true })
    }
    for (const [entries, kept] of [[s.cards, asks], [s.rows, ran], [s.past, past]]) {
      for (const [id, entry] of entries) if (!kept.has(id)) {
        entry.element.remove()
        entries.delete(id)
      }
    }

    // The lines go to their places before any place is hidden. One that moves, from the reply to its own call, keeps the
    // keyboard and where the user reads in what it prints.
    for (const [root, entries] of shown) {
      entries.sort((a, b) => a.at - b.at)
      const order = entries.map(entry => entry.element), now = [...root.children].filter(child => order.includes(child))
      let still = 0
      while (still < now.length && now[still] === order[still]) still++
      const moved = order.slice(still)
      const read = moved.flatMap(element => [...element.querySelectorAll('.printed, .script')]).map(box => [box, box.scrollTop])
      const focused = moved.map(element => element.getRootNode().activeElement).find(active => moved.some(element => element.contains(active)))
      root.append(...moved)
      for (const [box, top] of read) box.scrollTop = top
      focused?.focus({preventScroll:true})
    }
    for (const [root, entries] of shown) {
      const { host } = root, live = !host.hasAttribute('call') && !host.hasAttribute('change')
      // The page's own line stands in for work the native list does not hold.
      const fallback = root.querySelector('slot')
      if (host.hidden !== (live && !entries.length)) host.hidden = live && !entries.length
      const taken = entries.some(entry => !entry.beside)
      if (fallback.hidden !== taken) fallback.hidden = taken
      // Also under a saved call, where a line that the live reply folded stands alone again.
      foldRuns(root, entries)
    }
    for (const group of folders) {
      foldRuns(slots.get(group), Array.from(group.children).filter(child => child.hasAttribute('outcome')).map(element => {
        const list = shown.get(slots.get(element)) || [], native = list.find(entry => !entry.beside)
        return native ? { ...native, element } : { ...savedEntry(element), apart:list.length > 0 }
      }), slots.get(group).querySelector('slot'))
    }
    for (const { element, open } of s.decisions.values()) if (!element.dataset.view) open()
    for (const [host, root] of slots) if (host.localName === 'square-command-changes' && host.getAttribute('chat') === s.chat) showChanges(s, host, root)
    if (s.far && (placed.has(s.far) || !s.edits.has(s.far) && !s.wholes.has(s.far))) closePicker(s)
    showCounts(s)

    // A decision is made: the next request takes the focus its button had, else its own line, which can be far above.
    if (s.decided && !s.cards.has(s.decided) && !s.decisions.has(s.decided)) {
      const [next] = waiting(s), line = (s.rows.get(s.decided) || s.edits.get(s.decided) || s.wholes.get(s.decided))?.element.querySelector('summary')
      const free = document.activeElement === document.body || slots.has(document.activeElement) || document.activeElement === s.host
      s.decided = null
      if (free) next ? next.focus({preventScroll:true}) : line?.focus()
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
      s.host.toggleAttribute('reviewing', s.pending.childElementCount > 0)
      setStale(s, false)
      s.warning.textContent = ''
    } catch (error) {
      if (!active(s) || revision !== s.revision) return
      setStale(s, true)
      s.warning.textContent = 'Could not refresh desktop commands. ' + told(error)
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
  listen(window, 'focus', () => {
    if (session) session.changeStamp = null
    changed()
  })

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
  for (const name of ['square-command-mode', 'square-command-trace', 'square-command-group', 'square-command-folder', 'square-command-changes']) {
    customElements.define(name, class extends HTMLElement {
      static observedAttributes = ['chat', 'turn', 'job', 'call', 'change', 'outcome']
      #root = attach(this, {mode:'closed'})
      connectedCallback() {
        if ((name === 'square-command-trace' || name === 'square-command-group') && !this.#root.firstChild) {
          const slot = node('slot')
          this.#root.append(node('style', traceStyle), slot)
          // A part drawn open says so as well: only what the user pressed counts.
          let pressed
          listen(this.#root, 'click', event => { pressed = event.target }, true)
          listen(this.#root, 'toggle', event => { if (event.target.contains(pressed)) toggled(slot, event.target.open) }, true)
          // The lines of a reply being written come one by one.
          if (name === 'square-command-group') listen(slot, 'slotchange', place)
          this.hidden = name === 'square-command-trace' && !this.hasAttribute('call') && !this.hasAttribute('change')
        }
        if (name === 'square-command-changes' && !this.#root.firstChild) this.#root.append(node('style', listStyle), node('slot'), node('div'))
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
        for (const entry of [...session.rows.values(), ...session.past.values(), ...session.cards.values()]) entry.element.remove()
        for (const chip of [session.toggle, session.wait, session.code, session.reset, session.reveal, session.folder]) chip?.remove()
        this.#root.replaceChildren()
        session = null
      }
      if (!this.isConnected || chat === null) return
      const warning = node('div', null, 'error'), error = node('div', null, 'error')
      warning.setAttribute('role', 'alert')
      error.setAttribute('role', 'alert')
      const pending = node('div', null, 'reviews'), config = node('div'), reminder = node('div'), notice = node('div', null, 'spoken')
      notice.setAttribute('role', 'status')
      this.#root.append(node('style', styles), warning, error, reminder, pending, config, notice)
      session = { host:this, panel:this.#root, chat, warning, error, reminder, pending, config, notice, rows:new Map(), past:new Map(),
        cards:new Map(), changes:[], edits:new Map(), wholes:new Map(), decisions:new Map(), checked:new Set(), revision:0 }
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
      ? session?.inspection && active(session) ? 'A focus is set for your next message. Remove it, then send your answers.' : ''
      : expired.has(visibleChat()) || session &&
        (expired.has(session.chat) || session.inspection || session.config.querySelector('.picker.code'))
        ? 'A focus on the linked folder goes with a message typed in the box, without a skill. Remove the focus or the skill, then send again.' : ''),
    sent: selection => {
      if (session && active(session)) session.notice.textContent = session.error.textContent = ''
      if (selection && session && active(session) && session.inspection === selection) chooseCode(session, null)
    },
  }
}
