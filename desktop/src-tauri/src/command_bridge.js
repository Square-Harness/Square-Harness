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
  const key = cryptoApi.importKey('raw', new bytes(/*KEY*/),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign'])
  const mount = (
    /*CARD*/
  )
  const currentChat = () => /^#\/?free\/([^/?]+)/.exec(location.hash)?.[1] || ''
  const invoke = async (action, args) => {
    const chat = currentChat()
    if (!chat && !['command_list', 'command_mode', 'command_turn'].includes(action)) {
      throw Error('Return to the original conversation to review this command.')
    }
    const changes = action === 'command_changes'
    if (changes) {
      args = { ...args, gesture:array(nonce(new bytes(16))),
        request:{ ...args.request, drafts:window.squareUnsavedPaths?.() ?? null } }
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
  const {permission, pending, sent, reveal} = mount(invoke)
  let awaiting
  Object.defineProperty(window, 'squareCodePending', {value:pending})
  Object.defineProperty(window, 'squareCodeSent', {value:receipt => {
    if (receipt && awaiting?.receipt === receipt) {
      sent(awaiting.selection)
      awaiting = undefined
    }
  }})

  // A file link in a reply can name a file of the linked folder, which the page's own viewer
  // cannot open. If only the workspace has it, a click of our own takes it to that viewer.
  window.addEventListener('click', event => {
    if (!event.isTrusted || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = event.target.closest?.('a[data-file]')
    if (!link?.closest('.reply-quotable, .interim')) return
    if (!reveal(link.dataset.file, () => link.click())) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)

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
        } else sent()
        return receipt
      } catch {
        // No automatic execution if the active origin, folder or mode changed.
      }
    }
  }})
})()
