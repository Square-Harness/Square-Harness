// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// <square-dictation>: the microphone of the desktop chat, placed by the page in its composer.
// It records and transcribes through the launcher (dictation.rs) and gives the page text only:
// `dictationstart` when recording starts, `dictationpartial` events with {chat, text} while the
// model writes, then a `dictation` event with the final {chat, text, space} at the stop (`space`
// when Space stopped it: the page types the space after the text), or
// `dictationcancel` on Escape. `text` is everything said since the start: the model only appends.
// The page writes it where the caret was at the start, and the user can edit the rest meanwhile. If the element left the page meanwhile (another conversation
// was opened), the final event goes to the document. Only trusted clicks and keys act: the elements
// have no public method that does, and each request is signed with a key kept in this closure and counts once, so a
// script of the page cannot open the microphone.
// <square-dictation-settings>: the same settings as a section of Personalization (model in use,
// its folder, change, install, forget).
;(() => {
  if (window !== window.top || location.protocol !== 'http:' ||
      location.hostname !== '127.0.0.1' || location.pathname !== '/') return
  const invoke = window.__TAURI_INTERNALS__.invoke
  // Another script of the page may replace any built-in later. The key is therefore used by plain arithmetic only,
  // never through a promise or a method, which such a script could make its own; and no list holding what a button
  // does is spread, destructured or iterated, which would hand it to a replaced iterator.
  const Bytes = Uint8Array, Words = Uint32Array
  const codeAt = Function.call.bind(String.prototype.charCodeAt)
  const array = Array.from.bind(Array)
  // The constants of SHA-256: the first 32 bits of the fractional parts of the cube roots of the first 64 primes, and
  // of the square roots of the first 8.
  const ROUND = new Words(64), START = new Words(8)
  for (let n = 2, found = 0; found < 64; n++) {
    let prime = true
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false
    if (!prime) continue
    const bits = (root) => (root - Math.floor(root)) * 2 ** 32
    if (found < 8) START[found] = bits(Math.sqrt(n))
    ROUND[found++] = bits(Math.cbrt(n))
  }
  const turn = (word, by) => (word >>> by) | (word << (32 - by))
  function sha256(data, length) {
    const size = ((length + 72) >> 6) << 6, padded = new Bytes(size)
    for (let i = 0; i < length; i++) padded[i] = data[i]
    padded[length] = 0x80
    for (let i = 0; i < 4; i++) padded[size - 1 - i] = (length * 8) >>> (8 * i)
    const hash = new Words(8), w = new Words(64), v = new Words(8), out = new Bytes(32)
    for (let i = 0; i < 8; i++) hash[i] = START[i]
    for (let at = 0; at < size; at += 64) {
      for (let i = 0; i < 16; i++) {
        const j = at + 4 * i
        w[i] = (padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]
      }
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], b = w[i - 2]
        w[i] = w[i - 16] + (turn(a, 7) ^ turn(a, 18) ^ (a >>> 3)) + w[i - 7] + (turn(b, 17) ^ turn(b, 19) ^ (b >>> 10))
      }
      for (let i = 0; i < 8; i++) v[i] = hash[i]
      for (let i = 0; i < 64; i++) {
        const one = v[7] + (turn(v[4], 6) ^ turn(v[4], 11) ^ turn(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + ROUND[i] + w[i]
        const two = (turn(v[0], 2) ^ turn(v[0], 13) ^ turn(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]))
        for (let k = 7; k > 0; k--) v[k] = v[k - 1]
        v[4] += one
        v[0] = one + two
      }
      for (let i = 0; i < 8; i++) hash[i] += v[i]
    }
    for (let i = 0; i < 32; i++) out[i] = hash[i >> 2] >>> (24 - 8 * (i & 3))
    return out
  }
  const KEY = new Bytes([/*KEY*/]) // shorter than one block of SHA-256
  /** HMAC-SHA-256 of an ASCII text. */
  function sign(text) {
    const inner = new Bytes(64 + text.length), outer = new Bytes(96)
    for (let i = 0; i < 64; i++) {
      const byte = i < KEY.length ? KEY[i] : 0
      inner[i] = byte ^ 0x36
      outer[i] = byte ^ 0x5c
    }
    for (let i = 0; i < text.length; i++) inner[64 + i] = codeAt(text, i)
    const digest = sha256(inner, inner.length)
    for (let i = 0; i < 32; i++) outer[64 + i] = digest[i]
    return array(sha256(outer, 96))
  }
  const attach = Function.call.bind(Element.prototype.attachShadow)
  const listenTo = Function.call.bind(EventTarget.prototype.addEventListener)
  const create = document.createElement.bind(document)
  const drawn = crypto.getRandomValues(new Words(2))
  const page = drawn[0] * 2 ** 21 + (drawn[1] >>> 11) // this page load: 53 random bits
  let count = 0 // the launcher takes each request once, and none that a later cancel has overtaken
  let model = '' // the model's name, once the worker has given it
  const call = async (action) => {
    const payload = `{"action":"${action}","page":${page},"count":${++count}}`
    const reply = await invoke('dictate', { payload, tag: sign(payload) })
    if (reply?.name && reply.name !== model) {
      model = reply.name
      for (const each of elements) mic.render(each)
    }
    return reply
  }
  const mac = navigator.platform.startsWith('Mac')
  const shortcut = mac ? '⌘D' : 'Ctrl+D'
  const megabytes = (bytes) => Math.round(bytes / 1e6) + ' MB'
  const MIC = 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6'
  const ICONS = { idle: MIC, recording: MIC, busy: 'M12 3a9 9 0 1 1-9 9' }
  // The level meter beside the microphone while recording: bars, taller in the middle.
  const BARS = [0.45, 0.75, 1, 0.75, 0.45]
  const LABELS = {
    loading: 'Preparing the model…',
    recording: `Stop (Space, Enter or ${shortcut}) · Escape to cancel`,
    decoding: 'Transcribing… Escape to cancel',
  }
  // Two kinds of folder change: where Square installs the model, or which existing model to use.
  const CHANGE_FOLDER = ['Change folder', 'Change current model installation folder']
  const CHANGE_MODEL = ['Change model', 'Use a model from another folder…']
  const MIC_STYLE = `
    .mic { display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0;
      border-radius: var(--r-control); background: none; color: var(--text-3); cursor: pointer; }
    .mic:hover { background: var(--hover); }
    .mic:focus-visible { outline: 2px solid var(--focus); outline-offset: 0; }
    .mic:disabled { cursor: default; opacity: .4; }
    .mic.recording { width: auto; gap: 6px; padding: 0 10px 0 7px; display: flex; align-items: center;
      background: var(--ink-soft-strong); color: var(--ink); }
    .mic svg { flex: none; width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8;
      stroke-linecap: round; stroke-linejoin: round; }
    .level { display: none; align-items: center; gap: 2px; height: 18px; }
    .mic.recording .level { display: flex; }
    .level i { width: 3px; height: 16px; border-radius: 2px; background: currentColor;
      transform: scaleY(.15); transition: transform 70ms linear; }
    .mic.loading svg, .mic.decoding svg { animation: turn .9s linear infinite; }
    @keyframes turn { to { transform: rotate(360deg); } }`
  const DIALOG_STYLE = `
    dialog { width: min(440px, 100vw - 32px); box-sizing: border-box; padding: 20px; border: 1px solid var(--line);
      border-radius: var(--r-card); background: var(--sheet); color: var(--text); box-shadow: var(--shadow-lg);
      font: 14px/1.45 var(--font-ui); overflow-wrap: anywhere; }
    dialog::backdrop { background: #0003; }
    h2 { margin: 0 0 8px; font-size: 17px; }
    p { margin: 0 0 10px; color: var(--text-2); }
    code { display: block; margin: 4px 0; font: 12px/1.4 var(--font-mono); color: var(--text); }
    small { display: block; margin-top: 12px; color: var(--text-3); }
    .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 16px; }
    button { padding: 6px 12px; border: 1px solid var(--line-strong); border-radius: var(--r-control);
      background: none; color: var(--text); font: inherit; cursor: pointer; }
    button:disabled { cursor: default; opacity: .5; }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 0; }
    button.primary { background: var(--ink); border-color: var(--ink); color: var(--on-ink); }
    p button { margin-left: 6px; padding: 2px 8px; }`

  let phase = 'idle' // idle, loading, recording, decoding
  let owner = null // the element dictating or preparing the model
  let generation = 0 // a reply to an older generation is ignored
  let recorded = '' // the conversation the recording belongs to
  let said = '' // the model's text so far
  let listening = Promise.resolve() // the level request in flight, never rejected
  const elements = new Set() // microphones
  const panels = new Set() // settings sections

  function set(next, element = owner) {
    phase = next
    owner = next === 'idle' ? null : element
    for (const each of elements) mic.render(each)
    for (const each of panels) next === 'idle' ? void panel.refresh(each) : panel.render(each)
  }

  function abort() {
    if (phase === 'idle') return
    if ((phase === 'recording' || phase === 'decoding') && owner?.isConnected) owner.dispatchEvent(new Event('dictationcancel', { bubbles: true }))
    generation++
    set('idle')
    // A cancel that meets a request in flight stops the worker, which then reloads the model on the next
    // click. A level request is short: let it end first.
    void listening.then(() => call('cancel')).catch(() => {})
  }

  // While recording, ask the worker for the microphone's level and the text written so far as often as the page
  // repaints.
  async function listen(id, element) {
    let shown = 0
    while (id === generation && phase === 'recording') {
      let failure = null
      listening = call('level').catch((error) => { failure = error })
      const reply = await listening, level = reply?.level
      if (id !== generation || phase !== 'recording') return
      if (failure) {
        void call('cancel').catch(() => {}) // the microphone must not stay open
        return fail(id, element, failure)
      }
      if (typeof reply.text === 'string' && reply.text !== said) {
        said = reply.text
        element.dispatchEvent(new CustomEvent('dictationpartial', { bubbles: true, detail: { chat: recorded, text: said } }))
      }
      // Decibels, from a quiet room (about -55 dB) to loud speech (about -10 dB), onto 0..1; rises at once, falls slowly.
      const loud = Math.min(1, Math.max(0, (20 * Math.log10(Math.max(level, 1e-6)) + 55) / 45))
      shown = Math.max(loud, shown * 0.8)
      mic.meter(element, shown)
      await new Promise(requestAnimationFrame)
    }
  }

  // The words already written stay, as plain text.
  function fail(id, element, error) {
    if (id !== generation) return
    const begun = phase === 'recording' || phase === 'decoding'
    set('idle')
    if (begun) deliver(element, { chat: recorded, text: said, space: false })
    alert(element, 'Dictation unavailable', String(error))
  }

  // The final text, to the page's composer, or to the document once the element has left it.
  function deliver(element, detail) {
    const target = element.isConnected ? element : document
    target.dispatchEvent(new CustomEvent('dictation', { bubbles: true, detail }))
  }

  // The microphone clicked: record with the model in use, or first ask which model to use.
  async function start(element) {
    const id = ++generation
    set('loading', element)
    try {
      const info = await call('status')
      if (id !== generation) return
      if (info.unavailable || !info.configured) {
        set('idle')
        return element.isConnected ? setup(element, info) : undefined
      }
    } catch (error) {
      return fail(id, element, error)
    }
    return prepare(element, 'use', true, id)
  }

  // Install, choose or load a model, then record if the user is still on the same conversation.
  async function prepare(element, action, record = true, id = ++generation) {
    const chat = element.chat
    set('loading', element)
    try {
      const ready = await call(action)
      if (id !== generation) return
      set('idle')
      if (!ready?.ready) return element.isConnected && setup(element, ready || await call('status'))
      if (!record) return alert(element, `${ready.name} is ready`, ['Click the microphone to dictate.'], [settingsAction(element)])
      if (!document.hasFocus() || !element.isConnected || element.chat !== chat) return
      set('loading', element)
      await call('record')
      if (id !== generation) return
      if (!document.hasFocus() || !element.isConnected || element.chat !== chat) return abort()
      recorded = chat
      said = ''
      set('recording', element)
      element.dispatchEvent(new Event('dictationstart', { bubbles: true }))
      void listen(id, element)
    } catch (error) {
      fail(id, element, error)
    }
  }

  async function stop(space = false) {
    const id = generation, element = owner, chat = recorded
    set('decoding')
    try {
      const { text } = await call('stop')
      if (id !== generation) return
      set('idle')
      const spoken = !!(text || said)
      deliver(element, { chat, text, space: space && spoken }) // without words too: the page ends its display
      if (!spoken && element.isConnected) {
        alert(element, 'No speech detected', ['Your draft is unchanged.',
          'If you spoke, check that Square Harness may use the microphone in the system settings.'],
        [settingsAction(element)])
      }
    } catch (error) {
      fail(id, element, error)
    }
  }

  // Stop using the model, or delete it (only a copy Square installed).
  function forget(element, info) {
    show('Forget this model', [`${info.name} is in this folder:`, code(info.found), info.owned
      ? `Stop using it to choose another model; its files stay on disk. Delete removes them and frees ${megabytes(info.size)}.`
      : 'Stop using it to choose another model. Square Harness did not install this copy, so it leaves its files in place.'],
    [['Stop using this model', () => apply(element, 'forget'), false, 'Its files stay on disk'],
      ['Delete current model', () => apply(element, 'delete'), false, info.owned
        ? `Remove its files and free ${megabytes(info.size)}` : 'Only a model installed by Square Harness can be deleted here', !info.owned]])
  }

  async function apply(element, action) {
    try {
      setup(element, await call(action))
    } catch (error) {
      alert(element, 'Dictation unavailable', String(error))
    }
  }

  const settingsAction = (element) => ['Settings…', () => mic.is(element) && mic.settings(element)]
  // What these functions ask of an element, a microphone or a settings section: set by the classes below, whose own
  // methods are private.
  let mic, panel
  const setup = (element, info) => (mic.is(element) ? mic : panel).setup(element, info)
  const alert = (element, title, lines, actions) => (mic.is(element) ? mic : panel).alert(element, title, lines, actions)
  const node = (tag, text = '', className = '') => Object.assign(create(tag), { textContent: text, className })
  const code = (path) => node('code', path)

  // [label, act, primary, tip, disabled] -> a button that runs `act` on a trusted click only.
  function button(action, className, done) {
    const act = action[1], primary = action[2], tip = action[3], disabled = action[4]
    const element = node('button', action[0], className + (primary ? ' primary' : ''))
    element.type = 'button'
    if (tip) element.title = tip
    element.disabled = !!disabled
    listenTo(element, 'click', (event) => {
      if (!event.isTrusted) return
      done?.()
      act?.()
    })
    return element
  }

  // One dialog for the microphones and the settings, in a closed shadow root of its own.
  let box, boxHost
  function show(title, lines, actions = [], close = actions.length ? 'Cancel' : 'Close') {
    if (!box?.isConnected) {
      const host = boxHost = create('div')
      const root = attach(host, { mode: 'closed' })
      root.innerHTML = `<style>${DIALOG_STYLE}</style><dialog aria-labelledby="title"></dialog>`
      document.body.append(host)
      box = root.querySelector('dialog')
    }
    const heading = node('h2', title)
    heading.id = 'title'
    const row = node('div', '', 'actions')
    for (let i = 0; i < actions.length; i++) row.append(button(actions[i], '', () => box.close()))
    row.append(button([close], '', () => box.close()))
    box.replaceChildren(heading, ...lines.map((line) => typeof line === 'string' ? node('p', line) : line), row)
    if (!box.open) box.showModal()
    row.querySelector('button:not(:disabled)').focus()
  }

  function folder(label, path, change) {
    const line = node('p', label)
    line.append(code(path))
    if (change) line.append(button(change, '', () => box.close()))
    return line
  }

  const credit = (info) => node('small', `${info.credit} Your voice is transcribed on this computer and is not saved.`)

  class SquareDictation extends HTMLElement {
    #chat = ''
    #root = attach(this, { mode: 'closed' })
    #button
    #path
    #bars

    static {
      mic = {
        is: (element) => #bars in element,
        toggle: (element) => element.#toggle(),
        render: (element) => element.#render(),
        meter: (element, level) => element.#meter(level),
        alert: (element, title, lines, actions) => element.#alert(title, lines, actions),
        setup: (element, info) => element.#setup(info),
        settings: (element) => element.#settings(),
      }
    }

    constructor() {
      super()
      this.#root.innerHTML = `<style>${MIC_STYLE}</style><button type="button" class="mic">` +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg>' +
        `<span class="level" aria-hidden="true">${'<i></i>'.repeat(BARS.length)}</span></button>`
      this.#button = this.#root.querySelector('.mic')
      this.#path = this.#root.querySelector('path')
      this.#bars = [...this.#root.querySelectorAll('.level i')]
      listenTo(this.#button, 'click', (event) => { if (event.isTrusted) this.#toggle() })
      listenTo(this.#button, 'contextmenu', (event) => {
        event.preventDefault()
        if (event.isTrusted && phase === 'idle') void this.#settings()
      })
    }

    // React sets `chat` as a property. Another conversation in the same composer ends the dictation.
    get chat() { return this.#chat }
    set chat(value) {
      if (value === this.#chat) return
      this.#chat = value
      if (owner !== this) return
      // A model being installed or loaded goes on; `prepare` then does not record for another conversation.
      if (phase === 'recording') void stop()
    }

    connectedCallback() {
      elements.add(this)
      this.#render()
    }

    disconnectedCallback() {
      elements.delete(this)
      if (owner !== this) return
      // Another conversation opened: keep what was said, but never start the microphone.
      if (phase === 'recording') void stop()
    }

    #toggle() {
      if (phase === 'idle') void start(this)
      else if (phase === 'recording' && owner === this) void stop()
    }

    #render() {
      const state = owner === this ? phase : 'idle'
      const label = state !== 'idle' ? LABELS[state] : owner ? LABELS[phase]
        : `Dictate${model ? ' with ' + model : ''} (${shortcut}) · Settings: right-click, or Personalization`
      this.#button.disabled = owner !== null && owner !== this
      this.#button.className = 'mic ' + state
      this.#button.title = label
      this.#button.setAttribute('aria-label', label)
      this.#button.setAttribute('aria-pressed', String(state === 'recording'))
      this.#path.setAttribute('d', ICONS[state === 'loading' || state === 'decoding' ? 'busy' : state])
      // The page widens the field's margin for the wider button.
      this.toggleAttribute('recording', state === 'recording')
      if (state !== 'recording') this.#meter(0)
    }

    #meter(level) {
      this.#bars.forEach((bar, index) => { bar.style.transform = `scaleY(${0.15 + 0.85 * level * BARS[index]})` })
    }

    #alert(title, lines, actions = []) {
      if (this.isConnected) show(title, typeof lines === 'string' ? [lines] : lines, actions, 'Close')
    }

    // The first click, before any model is in use (plan: "Premier clic sur le micro").
    #setup(info) {
      if (info.unavailable) {
        return show('Dictation unavailable', [`This version cannot transcribe on this computer: ${info.unavailable}`])
      }
      const missing = info.missing ? ['The model in use has moved or changed. Choose it again or install it.'] : []
      if (info.found) {
        return show('Turn on dictation on this computer', [...missing,
          `Square Harness found ${info.name} on this computer. It is used where it is, without a download or a copy.`,
          folder('Folder', info.found), credit(info)],
        [['Use and dictate', () => prepare(this, 'use'), true],
          [CHANGE_MODEL[0], () => prepare(this, 'folder'), false, CHANGE_MODEL[1]],
          ['Download the recommended model', () => prepare(this, 'install')]])
      }
      const size = megabytes(info.size)
      return show('Turn on dictation on this computer', [...missing,
        `To transcribe your voice on this computer, Square Harness needs the model ${info.name}. ` +
          `The download is ${size} and the model will take ${size} on your disk.`,
        folder('Installation folder', info.target, [CHANGE_FOLDER[0], () => prepare(this, 'destination'), false, CHANGE_FOLDER[1]]),
        credit(info)],
      [['Install and dictate', () => prepare(this, 'install'), true],
        ['Use an existing model…', () => prepare(this, 'folder')]])
    }

    async #settings() {
      try {
        const info = await call('status')
        if (info.unavailable || !info.configured) return this.#setup(info)
        show('Dictation', [folder(`Dictation uses ${info.name} from`, info.found),
          'These settings are also under Personalization.', credit(info)],
        [[CHANGE_MODEL[0], () => prepare(this, 'folder', false), false, CHANGE_MODEL[1]],
          ['Forget this model', () => forget(this, info)]])
      } catch (error) {
        this.#alert('Dictation unavailable', String(error))
      }
    }
  }
  customElements.define('square-dictation', SquareDictation)

  // Placed by Personalization. Its buttons call the same steps as the microphone's dialogs, without recording.
  class DictationSettings extends HTMLElement {
    #info = null
    #note = ''

    static {
      panel = {
        refresh: (element) => element.#refresh(),
        render: (element) => element.#render(),
        alert: (element, title, lines, actions) => element.#alert(title, lines, actions),
        setup: (element, info) => element.#setup(info),
      }
    }

    get chat() { return '' }

    connectedCallback() {
      panels.add(this)
      void this.#refresh()
    }

    disconnectedCallback() { panels.delete(this) }

    async #refresh(note = '') {
      this.#note = note
      this.#render()
      try {
        this.#info = await call('status')
      } catch (error) {
        this.#note = String(error)
      }
      this.#render()
    }

    #setup(info) {
      this.#info = info
      this.#render()
    }

    #alert(title, lines) { void this.#refresh([title, ...[lines].flat()].join('. ')) }

    #render() {
      const info = this.#info
      const size = info && megabytes(info.size)
      const parts = []
      let actions = []
      if (phase === 'loading' && !mic.is(owner)) {
        parts.push(node('p', 'Preparing the model. A download can take a few minutes.', 'field-hint'))
        actions = [['Cancel', abort]]
      } else if (!info) {
        parts.push(node('p', 'Checking…', 'field-hint'))
      } else if (info.unavailable) {
        parts.push(node('p', `Dictation is not available in this version: ${info.unavailable}`, 'field-hint'))
      } else {
        if (info.missing) parts.push(node('p', 'The model in use has moved or changed. Choose it again or install it.', 'field-hint'))
        if (info.configured) {
          parts.push(node('p', `In use: ${info.name}, in this folder:`, 'field-hint'), code(info.found))
          actions = [[mac ? 'Show in Finder' : 'Show in folder', () => call('reveal')],
            [CHANGE_MODEL[0], () => prepare(this, 'folder', false), false, CHANGE_MODEL[1]],
            ['Forget this model', () => forget(this, info)]]
        } else if (info.found) {
          parts.push(node('p', `Found ${info.name} on this computer, not in use yet:`, 'field-hint'), code(info.found))
          actions = [['Use this model', () => prepare(this, 'use', false), true],
            [CHANGE_MODEL[0], () => prepare(this, 'folder', false), false, CHANGE_MODEL[1]],
            [`Download the recommended model (${size})`, () => prepare(this, 'install', false)]]
        } else {
          parts.push(node('p', `Not installed. ${info.name} is downloaded once (${size}) into this folder:`, 'field-hint'),
            code(info.target))
          actions = [[`Install (${size})`, () => prepare(this, 'install', false), true],
            [CHANGE_FOLDER[0], () => prepare(this, 'destination', false), false, CHANGE_FOLDER[1]],
            ['Use an existing model…', () => prepare(this, 'folder', false)]]
        }
      }
      if (this.#note) parts.push(node('p', this.#note, 'field-hint'))
      const row = node('div', '', 'dictation-actions')
      for (let i = 0; i < actions.length; i++) {
        const act = actions[i][1], primary = actions[i][2]
        const run = async () => {
          try {
            await act()
          } catch (error) {
            void this.#refresh(String(error))
          }
        }
        row.append(button([actions[i][0], run, false, actions[i][3], phase !== 'idle' && act !== abort],
          'btn btn-small ' + (primary ? 'btn-primary' : 'btn-quiet')))
      }
      const group = node('fieldset', '', 'appearance-group')
      group.append(node('legend', 'Dictation', 'field-label'), ...parts, row, node('p',
        `Click the microphone in the message field or press ${shortcut}, then speak: your words appear in light grey ` +
        'as you say them, and Space or Enter ends the dictation. You can click elsewhere in the message and correct it while you speak. Your voice is transcribed on this computer and is not saved.' +
        (info?.credit ? ` ${info.credit}` : ''), 'field-hint'))
      this.replaceChildren(group)
    }
  }
  customElements.define('square-dictation-settings', DictationSettings)

  // The page keeps in `data-dictating` where the next words go in its message field. A caret elsewhere in that field
  // means the user is editing the text while dictating: Space is then typed. Enter always stops.
  const editing = ({ target }) => target instanceof HTMLTextAreaElement && target.dataset.dictating !== undefined &&
    (target.selectionStart !== target.selectionEnd || target.selectionEnd !== Number(target.dataset.dictating))

  // The key that stopped the dictation, until it is released: neither its repeats, once the text is there, nor a Space's
  // keyup may reach the page, where they would send the message, type spaces or click a focused button.
  let held = ''
  window.addEventListener('keyup', (event) => {
    if (!held || event.code !== held) return
    held = ''
    event.preventDefault()
    event.stopPropagation()
  }, true)
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.isComposing) return
    if (!event.repeat && event.code === held) held = '' // released where this window could not see it, pressed again
    // Nor does holding a key click through the microphone and the dialogs it opens: one press, one button.
    const pressed = event.key === 'Enter' || event.code === 'Space'
    if (event.repeat && (event.code === held || pressed && (mic.is(event.target) || event.target === boxHost))) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const bare = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
    // While recording, Space or Enter stops instead of typing or sending (the page then types Space's space
    // after the text; it stays a space where the user is editing); while transcribing they wait.
    if ((event.key === 'Enter' || event.code === 'Space' && !editing(event)) && bare && (phase === 'recording' || phase === 'decoding')) {
      event.preventDefault()
      event.stopPropagation()
      held = event.code
      if (phase === 'recording' && !event.repeat) void stop(event.code === 'Space')
      return
    }
    if (event.repeat) return
    // Escape first closes the page's own menu over the message field (@ skills), as without dictation.
    if (event.key === 'Escape' && event.target instanceof HTMLTextAreaElement && event.target.getAttribute('aria-expanded') === 'true') return
    if (event.key === 'Escape' && phase !== 'idle' && mic.is(owner)) {
      event.preventDefault()
      event.stopPropagation()
      return abort()
    }
    // ⌘D on macOS, Ctrl+D elsewhere.
    const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!command || event.shiftKey || event.altKey || event.code !== 'KeyD') return
    const element = phase === 'idle' ? [...elements].find((each) => each.getClientRects().length) : owner
    if (!element || !mic.is(element)) return
    event.preventDefault()
    event.stopPropagation()
    mic.toggle(element)
  }, true)
  window.addEventListener('pagehide', abort)
})()
