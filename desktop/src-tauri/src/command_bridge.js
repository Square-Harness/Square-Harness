// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

;(() => {
  if (window !== window.top || location.protocol !== 'http:' ||
      location.hostname !== '127.0.0.1' || location.pathname !== '/') return

  // Capture these before the page loads. The raw key never appears in an IPC
  // request, a DOM attribute, page storage, the Python runtime or an HTTP URL.
  const call = window.__TAURI_INTERNALS__.invoke
  const post = window.fetch.bind(window)
  const stringify = JSON.stringify
  const parse = JSON.parse
  const bytes = Uint8Array
  const encode = Function.call.bind(TextEncoder.prototype.encode, new TextEncoder())
  const array = Array.from.bind(Array)
  const nonce = window.crypto.getRandomValues.bind(window.crypto)
  const cryptoApi = window.crypto.subtle
  const sign = cryptoApi.sign.bind(cryptoApi)
  // `await` looks for `constructor` on the promise, and settling the promise looks for `then` on the key. A page that
  // defined either on a prototype was handed the key, and could sign anything. Answer both here.
  Object.defineProperty(CryptoKey.prototype, 'then', {value:undefined})
  const key = Object.defineProperty(cryptoApi.importKey('raw', new bytes(/*KEY*/),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign']), 'constructor', {value:Promise})
  const mount = (
    /*CARD*/
  )
  const execute = Function.call.bind(RegExp.prototype.exec)
  const currentChat = () => execute(/^#\/?free\/([^/?]+)/, location.hash)?.[1] || ''
  const invoke = async (action, args) => {
    const chat = currentChat()
    if (!chat && !['command_list', 'command_mode', 'command_turn'].includes(action)) {
      throw Error('Return to the original conversation to review this command.')
    }
    const changes = action === 'command_changes'
    if (changes) {
      args = { ...args, gesture:array(nonce(new bytes(16))),
        // Without a prototype: a page could give every plain object a toJSON that changes what is signed.
        request:{ __proto__:null, ...args.request, drafts:window.squareUnsavedPaths?.() ?? null } }
    }
    const payload = stringify({ __proto__:null, ...args, chat, action })
    const tag = array(new bytes(await sign('HMAC', await key, encode(payload))))
    const result = await call('chat_command', { payload, tag })
    if (!changes) return result
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    const reply = await post('/api/chats/' + encodeURIComponent(chat) + '/repository-changes', {
      method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
      headers:{'Content-Type':'application/json'}, body:stringify({ticket:result})
    })
    const data = await reply.json()
    if (!reply.ok) throw Error(data.error || 'Unable to open the changes.')
    return data
  }
  const {permission, pending, sent} = mount(invoke)
  let awaiting
  Object.defineProperty(window, 'squareCodePending', {value:pending})
  Object.defineProperty(window, 'squareCodeSent', {value:receipt => {
    if (receipt && awaiting?.receipt === receipt) {
      sent(awaiting.selection)
      awaiting = undefined
    }
  }})

  // The page draws the folder panel itself, outside the protected card. Let it read the linked folder, and nothing
  // else without a gesture (squareFolderSave, below). Take each value once, check it, then sign a new request made of
  // these values only: a getter, a prototype or a toJSON of the page cannot turn a read into a decision. Use no array or
  // iterator, which the page can replace.
  const page = '' + nonce(new bytes(16))
  let asked = 0
  Object.defineProperty(window, 'squareFolder', {value:async question => {
    const { verb, folder, directory, path, text, match_case, cursor } = question
    if (verb !== 'browse' && verb !== 'read' && verb !== 'raw' && verb !== 'find' && verb !== 'search' && verb !== 'compare' &&
        verb !== 'differ' && verb !== 'drafts') {
      throw Error('The page can only read the linked folder.')
    }
    const plain = value => value === undefined || typeof value === 'string'
    if (!plain(folder) || !plain(directory) || !plain(path) || !plain(text) || !plain(cursor) ||
        match_case !== undefined && typeof match_case !== 'boolean') throw Error('Invalid folder request.')
    const request = { __proto__:null, verb, folder, directory, path, text, match_case, cursor,
      panel:true, page, order:++asked }
    const chat = currentChat()
    const state = await invoke('command_list')
    if (!state?.linked || state.disconnected) throw Error('Link a folder to this conversation first.')
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    const answer = await invoke('command_changes', { epoch:state.epoch, request })
    // The answer took time. The conversation shown may have changed since.
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    return answer
  }})

  // Save writes the user's own text in the linked folder. It takes a real click on a Save button, or a real shortcut
  // typed in the text of the file. What to write is taken here, before the page hears of the event, and never from the
  // call that follows: a script cannot save by itself, nor give another file or another text to a gesture. The page
  // draws the button and holds the text, so what it shows before the gesture is what is signed.
  // Read events and elements with the browser's own functions, which the page cannot replace afterwards.
  const own = (type, name) => Function.call.bind(Object.getOwnPropertyDescriptor(type.prototype, name).get)
  const targetOf = own(Event, 'target'), keyOf = own(KeyboardEvent, 'key'), composing = own(KeyboardEvent, 'isComposing')
  const meta = own(KeyboardEvent, 'metaKey'), ctrl = own(KeyboardEvent, 'ctrlKey')
  const modifier = Function.call.bind(KeyboardEvent.prototype.getModifierState)
  const closest = Function.call.bind(Element.prototype.closest), attribute = Function.call.bind(Element.prototype.getAttribute)
  const later = window.setTimeout.bind(window)
  const under = (event, selector) => {
    const target = targetOf(event)
    return target instanceof Element ? closest(target, selector) : null
  }
  const saveButton = 'button[data-square-save]'
  let saveGesture, pressed, writing
  const captureSave = element => {
    saveGesture = undefined
    const name = element && attribute(element, 'data-square-save'), sha256 = element && attribute(element, 'data-square-sha')
    const parts = name && execute(/^folder:([^:]+):([^]+)$/, name), chat = currentChat()
    if (!parts || !sha256 || !chat) return
    const text = window.squareFolderText?.(name)
    if (typeof text !== 'string') return
    const active = { __proto__:null, chat, folder:parts[1], path:parts[2], sha256, text }
    saveGesture = active
    later(() => { if (saveGesture === active) saveGesture = undefined }, 0)
  }
  // A label, or Enter in a form, passes a trusted click on to a button. The button must be what was pressed itself.
  // Nothing was pressed when an accessibility tool clicks.
  const press = event => {
    if (!event.isTrusted) return
    saveGesture = undefined  // the browser may answer another key before the timer that ends a gesture
    pressed = { button:under(event, saveButton) }
  }
  const release = event => {
    const last = pressed
    if (event.isTrusted) later(() => { if (pressed === last) pressed = undefined }, 0)
  }
  window.addEventListener('pointerdown', press, true)
  window.addEventListener('keyup', release, true)
  window.addEventListener('click', event => {
    if (!event.isTrusted) return
    const button = under(event, saveButton)
    release(event)
    if (button && !(pressed && pressed.button !== button)) captureSave(button)
  }, true)
  window.addEventListener('keydown', event => {
    if (!event.isTrusted) return
    press(event)
    const name = keyOf(event)
    if (composing(event) || name === 'Meta' || name === 'Control' || name === 'Shift' || name === 'Alt' || modifier(event, 'AltGraph') ||
        !meta(event) && !ctrl(event) && !execute(/^F\d+$/, name)) return
    captureSave(under(event, '.file-view[data-square-save]'))
  }, true)
  Object.defineProperty(window, 'squareFolderSave', {value:async () => {
    const active = saveGesture
    saveGesture = undefined
    if (!active) throw Error('Click in the text of the file, then save it again.')
    // One write at a time. The text of a gesture made during a write replaces what that write leaves, and nothing else.
    const before = writing, turn = { __proto__:null, folder:active.folder, path:active.path, from:active.sha256, base:active.sha256 }
    const write = async () => {
      if (before) {
        try { await before.done } catch { /* told to whoever asked for it */ }
        if (before.sha256 && before.folder === active.folder && before.path === active.path &&
            (before.from === turn.from || before.base === turn.from)) turn.base = before.sha256
      }
      if (currentChat() !== active.chat) throw Error('Return to the original conversation.')
      const state = await invoke('command_list')
      if (!state?.linked || state.disconnected) throw Error('Link a folder to this conversation first.')
      if (currentChat() !== active.chat) throw Error('Return to the original conversation.')
      const answer = await invoke('command_changes', { epoch:state.epoch, request:{ __proto__:null, verb:'save',
        folder:active.folder, path:active.path, sha256:turn.base, text:active.text, panel:true, page, order:++asked } })
      if (typeof answer.sha256 === 'string') turn.sha256 = answer.sha256
      return { ...answer, text:active.text }
    }
    writing = turn
    turn.done = write()
    try {
      return await turn.done
    } finally {
      if (writing === turn) writing = undefined
    }
  }})

  // Only the final Send on a question card can submit its complete answer.
  // Do not consume a pending composer selection or sign its scope here.
  let answerClick
  window.addEventListener('click', event => {
    if (!event.isTrusted) return
    const button = event.target.closest?.('.question-card .question-send button[data-square-answers]')
    if (!button || button.disabled) return
    const state = permission()
    if (!state?.epoch || state.disconnected || pending()) return
    const active = { chat:currentChat(), epoch:state.epoch, answers:button.dataset.squareAnswers }
    answerClick = active
    setTimeout(() => { if (answerClick === active) answerClick = undefined }, 0)
  }, true)
  Object.defineProperty(window, 'squareDesktopAnswer', {value:async (target, submission) => {
    const active = answerClick
    answerClick = undefined
    if (!active?.chat || target !== active.chat || currentChat() !== target ||
        stringify(submission.answers) !== active.answers || pending()) return
    const message = { __proto__:null, answers:parse(active.answers),
      model:submission.model, reasoning_effort:submission.reasoning_effort }
    return invoke('command_turn', {
      target, message, epoch:active.epoch, gesture:array(nonce(new bytes(16))),
    })
  }})

  // Bind an auto-capable turn to an actual composer gesture. Neither a POST
  // nor reloading a saved chat registers a turn. An unavailable bridge falls
  // back to manual approval without re-sending a message.
  let gesture
  const capture = event => {
    if (!event.isTrusted) return
    // Use only the permission state currently displayed in this chat.
    const state = permission()
    // Even in Ask the receipt pins the chat's current folder for a queued turn.
    // It never overrides the mode checked by the native broker.
    if (!state || state.disconnected) return
    const target = event.target
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing ||
          !target.matches?.('form.composer textarea')) return
    } else if (!target.closest?.('form.composer button[type=submit]')) return
    const box = target.closest('form.composer')?.querySelector('textarea')
    if (!box?.value.trim()) return
    const active = { chat:currentChat(), epoch:state.epoch, text:box.value.trim(), inspection:state.inspection }
    gesture = active
    setTimeout(() => { if (gesture === active) gesture = undefined }, 0)
  }
  window.addEventListener('keydown',capture,true)
  window.addEventListener('click',capture,true)
  Object.defineProperty(window, 'squareDesktopTurn', {value:(message) => {
    const active = gesture
    gesture = undefined
    if (!active || active.text !== message || currentChat() !== active.chat) return
    let used = false
    return async (target,submission) => {
      if (used || submission?.content !== active.text || currentChat() !== active.chat ||
          'desktop_inspection' in submission) return
      used = true
      try {
        // Only the selection from the trusted card can be included in this
        // receipt. Never sign a scope supplied by the page.
        const selection = active.inspection
        const message = { __proto__:null, ...submission, toJSON:undefined, desktop_inspection:selection || undefined }
        const receipt = await invoke('command_turn', {
          target, message, epoch:active.epoch, gesture:array(nonce(new bytes(16))),
        })
        if (receipt && selection) {
          submission.desktop_inspection = parse(stringify(selection))
          awaiting = { receipt, selection }
        }
        return receipt
      } catch {
        // No automatic execution if the active origin, folder or mode changed.
      }
    }
  }})
})()
