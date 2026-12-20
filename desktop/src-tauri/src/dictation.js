// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// <square-dictation>: the microphone of the desktop chat, placed by the page in its composer.
// It records and transcribes through the launcher (dictation.rs) and gives the page text only:
// a `dictationstart` event when recording starts, then a `dictation` event with {chat, text}.
// The page inserts the text. If the element left the page meanwhile (another conversation was
// opened), the event goes to the document. Only trusted clicks and keys act, and the token stays
// in this closure, so a script of the page cannot open the microphone.
// <square-dictation-settings>: the same settings as a section of Personalization (model in use,
// its folder, change, install, forget).
;(() => {
  if (window !== window.top || location.protocol !== 'http:' ||
      location.hostname !== '127.0.0.1' || location.pathname !== '/') return
  const invoke = window.__TAURI_INTERNALS__.invoke
  const token = [/*TOKEN*/]
  let model = '' // the model's name, once the worker has given it
  const call = async (action) => {
    const reply = await invoke('dictate', { token, action })
    if (reply?.name && reply.name !== model) {
      model = reply.name
      for (const each of elements) each.render()
    }
    return reply
  }
  const mac = navigator.platform.startsWith('Mac')
  const shortcut = mac ? '⌘D' : 'Ctrl+D'
  const megabytes = (bytes) => Math.round(bytes / 1e6) + ' MB'
  const ICONS = {
    idle: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6',
    recording: 'M6 6h12v12H6Z',
    busy: 'M12 3a9 9 0 1 1-9 9',
  }
  const LABELS = {
    loading: 'Preparing the model…',
    recording: `Stop and insert the text (Enter or ${shortcut}) · Escape to cancel`,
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
    .mic.recording { color: var(--red); }
    .mic.recording path { fill: currentColor; }
    .mic svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8;
      stroke-linecap: round; stroke-linejoin: round; }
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
  const elements = new Set() // microphones
  const panels = new Set() // settings sections

  function set(next, element = owner) {
    phase = next
    owner = next === 'idle' ? null : element
    for (const each of elements) each.render()
    for (const each of panels) next === 'idle' ? void each.refresh() : each.render()
  }

  function abort() {
    if (phase === 'idle') return
    generation++
    set('idle')
    void call('cancel').catch(() => {})
  }

  function fail(id, element, error) {
    if (id !== generation) return
    set('idle')
    element.alert('Dictation unavailable', String(error))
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
        return element.setup(info)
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
      if (!ready?.ready) return element.setup(ready || await call('status'))
      if (!record) return element.alert(`${ready.name} is ready`, ['Click the microphone to dictate.'], [settingsAction(element)])
      if (!document.hasFocus() || !element.isConnected || element.chat !== chat) return
      set('loading', element)
      await call('record')
      if (id !== generation) return
      if (!document.hasFocus() || !element.isConnected || element.chat !== chat) return abort()
      recorded = chat
      set('recording', element)
      element.dispatchEvent(new Event('dictationstart', { bubbles: true }))
    } catch (error) {
      fail(id, element, error)
    }
  }

  async function stop() {
    const id = generation, element = owner, chat = recorded
    set('decoding')
    try {
      const { text } = await call('stop')
      if (id !== generation) return
      set('idle')
      if (text) {
        const target = element.isConnected ? element : document
        target.dispatchEvent(new CustomEvent('dictation', { bubbles: true, detail: { chat, text } }))
      } else if (element.isConnected) {
        element.alert('No speech detected', ['Your draft is unchanged.',
          'If you spoke, check that Square Harness may use the microphone in the system settings.'],
        [settingsAction(element)])
      }
    } catch (error) {
      if (element.isConnected) fail(id, element, error)
      else if (id === generation) set('idle')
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
      element.setup(await call(action))
    } catch (error) {
      element.alert('Dictation unavailable', String(error))
    }
  }

  const settingsAction = (element) => ['Settings…', () => element.settings?.()]
  const node = (tag, text = '', className = '') => Object.assign(document.createElement(tag), { textContent: text, className })
  const code = (path) => node('code', path)

  // [label, act, primary, tip, disabled] -> a button that runs `act` on a trusted click only.
  function button([label, act, primary, tip, disabled], className, done) {
    const element = node('button', label, className + (primary ? ' primary' : ''))
    element.type = 'button'
    if (tip) element.title = tip
    element.disabled = !!disabled
    element.addEventListener('click', (event) => {
      if (!event.isTrusted) return
      done?.()
      act?.()
    })
    return element
  }

  // One dialog for the microphones and the settings, in a closed shadow root of its own.
  let box
  function show(title, lines, actions = [], close = actions.length ? 'Cancel' : 'Close') {
    if (!box?.isConnected) {
      const host = document.createElement('div')
      const root = host.attachShadow({ mode: 'closed' })
      root.innerHTML = `<style>${DIALOG_STYLE}</style><dialog aria-labelledby="title"></dialog>`
      document.body.append(host)
      box = root.querySelector('dialog')
    }
    const heading = node('h2', title)
    heading.id = 'title'
    const row = node('div', '', 'actions')
    for (const action of [...actions, [close]]) row.append(button(action, '', () => box.close()))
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

  const credit = (info) => node('small', `${info.name} by NVIDIA, converted to ONNX by istupakov, licensed CC BY 4.0. ` +
    'Your voice is transcribed on this computer and is not saved.')

  class SquareDictation extends HTMLElement {
    #chat = ''
    #root = this.attachShadow({ mode: 'closed' })
    #button
    #path

    constructor() {
      super()
      this.#root.innerHTML = `<style>${MIC_STYLE}</style><button type="button" class="mic">` +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg></button>'
      this.#button = this.#root.querySelector('.mic')
      this.#path = this.#root.querySelector('path')
      this.#button.addEventListener('click', (event) => { if (event.isTrusted) this.toggle() })
      this.#button.addEventListener('contextmenu', (event) => {
        event.preventDefault()
        if (event.isTrusted && phase === 'idle') void this.settings()
      })
    }

    // React sets `chat` as a property. Another conversation in the same composer ends the dictation.
    get chat() { return this.#chat }
    set chat(value) {
      if (value === this.#chat) return
      this.#chat = value
      if (owner !== this) return
      if (phase === 'recording') void stop()
      else if (phase === 'loading') abort()
    }

    connectedCallback() {
      elements.add(this)
      this.render()
    }

    disconnectedCallback() {
      elements.delete(this)
      if (owner !== this) return
      // Another conversation opened: keep what was said, but never start the microphone.
      if (phase === 'recording') void stop()
      else if (phase === 'loading') abort()
    }

    toggle() {
      if (phase === 'idle') void start(this)
      else if (phase === 'recording' && owner === this) void stop()
    }

    render() {
      const state = owner === this ? phase : 'idle'
      const label = state !== 'idle' ? LABELS[state] : owner ? LABELS[phase]
        : `Dictate${model ? ' with ' + model : ''} (${shortcut}) · Settings: right-click, or Personalization`
      this.#button.disabled = owner !== null && owner !== this
      this.#button.className = 'mic ' + state
      this.#button.title = label
      this.#button.setAttribute('aria-label', label)
      this.#button.setAttribute('aria-pressed', String(state === 'recording'))
      this.#path.setAttribute('d', ICONS[state === 'loading' || state === 'decoding' ? 'busy' : state])
    }

    alert(title, lines, actions = []) {
      if (this.isConnected) show(title, typeof lines === 'string' ? [lines] : lines, actions, 'Close')
    }

    // The first click, before any model is in use (plan: "Premier clic sur le micro").
    setup(info) {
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

    async settings() {
      try {
        const info = await call('status')
        if (info.unavailable || !info.configured) return this.setup(info)
        show('Dictation', [folder(`Dictation uses ${info.name} from`, info.found),
          'These settings are also under Personalization.', credit(info)],
        [[CHANGE_MODEL[0], () => prepare(this, 'folder', false), false, CHANGE_MODEL[1]],
          ['Forget this model', () => forget(this, info)]])
      } catch (error) {
        this.alert('Dictation unavailable', String(error))
      }
    }
  }
  customElements.define('square-dictation', SquareDictation)

  // Placed by Personalization. Its buttons call the same steps as the microphone's dialogs, without recording.
  class DictationSettings extends HTMLElement {
    #info = null
    #note = ''

    get chat() { return '' }

    connectedCallback() {
      panels.add(this)
      void this.refresh()
    }

    disconnectedCallback() { panels.delete(this) }

    async refresh(note = '') {
      this.#note = note
      this.render()
      try {
        this.#info = await call('status')
      } catch (error) {
        this.#note = String(error)
      }
      this.render()
    }

    setup(info) {
      this.#info = info
      this.render()
    }

    alert(title, lines) { void this.refresh([title, ...[lines].flat()].join('. ')) }

    render() {
      const info = this.#info
      const size = info && megabytes(info.size)
      const parts = []
      let actions = []
      if (phase === 'loading' && !(owner instanceof SquareDictation)) {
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
      for (const [label, act, primary, tip] of actions) {
        const run = () => Promise.resolve().then(act).catch((error) => this.refresh(String(error)))
        row.append(button([label, run, false, tip, phase !== 'idle' && act !== abort],
          'btn btn-small ' + (primary ? 'btn-primary' : 'btn-quiet')))
      }
      const group = node('fieldset', '', 'appearance-group')
      group.append(node('legend', 'Dictation', 'field-label'), ...parts, row, node('p',
        `Click the microphone in the message field or press ${shortcut}; Enter stops and inserts the text. ` +
        'Your voice is transcribed on this computer and is not saved.' +
        (info?.name ? ` ${info.name} by NVIDIA, converted to ONNX by istupakov, licensed CC BY 4.0.` : ''), 'field-hint'))
      this.replaceChildren(group)
    }
  }
  customElements.define('square-dictation-settings', DictationSettings)

  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.repeat || event.isComposing) return
    if (event.key === 'Escape' && phase !== 'idle' && owner instanceof SquareDictation) {
      event.preventDefault()
      event.stopPropagation()
      return abort()
    }
    const bare = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
    // While recording, Enter stops and inserts the text instead of sending; while transcribing it waits.
    if (event.key === 'Enter' && bare && (phase === 'recording' || phase === 'decoding')) {
      event.preventDefault()
      event.stopPropagation()
      if (phase === 'recording') void stop()
      return
    }
    // ⌘D on macOS, Ctrl+D elsewhere.
    const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!command || event.shiftKey || event.altKey || event.code !== 'KeyD') return
    const element = phase === 'idle' ? [...elements].find((each) => each.getClientRects().length) : owner
    if (!(element instanceof SquareDictation)) return
    event.preventDefault()
    event.stopPropagation()
    element.toggle()
  }, true)
  window.addEventListener('pagehide', abort)
})()
