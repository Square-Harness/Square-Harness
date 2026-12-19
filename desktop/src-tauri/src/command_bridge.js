// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

;(() => {
  if (window !== window.top || location.protocol !== 'http:' ||
      location.hostname !== '127.0.0.1' || location.pathname !== '/') return

  // Capture these before the page loads. The raw key never appears in an IPC
  // request, a DOM attribute, page storage, the Python runtime or an HTTP URL.
  const call = window.__TAURI_INTERNALS__.invoke
  const stringify = JSON.stringify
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
    const payload = stringify({ __proto__:null, ...args, chat, action })
    const tag = array(new bytes(await sign('HMAC', await key, encode(payload))))
    return call('chat_command', { payload, tag })
  }
  const permission = mount(invoke)

  // Bind an auto-capable turn to an actual composer gesture. Neither a POST
  // nor reloading a saved chat registers a turn. An unavailable bridge falls
  // back to manual approval without re-sending a message.
  let gesture
  const capture = event => {
    if (!event.isTrusted) return
    // Use only the permission state currently displayed in this chat.
    const state = permission()
    if (state?.mode !== 'auto' && state?.mode !== 'full') return
    const target = event.target
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing ||
          !target.matches?.('form.composer textarea')) return
    } else if (!target.closest?.('form.composer button[type=submit]')) return
    const box = target.closest('form.composer')?.querySelector('textarea')
    if (!box?.value.trim()) return
    const active = { chat:currentChat(), epoch:state.epoch, text:box.value.trim() }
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
      if (used || submission?.content !== active.text || currentChat() !== active.chat) return
      used = true
      try {
        return await invoke('command_turn', {
          target, message:submission, epoch:active.epoch, gesture:array(nonce(new bytes(16))),
        })
      } catch {
        // No automatic execution if the active origin, folder or mode changed.
      }
    }
  }})
})()
