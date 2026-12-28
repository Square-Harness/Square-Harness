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
  const prototype = Object.setPrototypeOf, whole = Number.isSafeInteger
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
    if (!chat && !['command_list', 'command_mode', 'command_turn', 'command_left', 'command_leave'].includes(action)) {
      throw Error('Return to the original conversation to review this command.')
    }
    // The folder of a text to save may be one this conversation has left. The native part then says whose it is.
    const left = action === 'command_left', changes = left || action === 'command_changes'
    if (changes) {
      args = { ...args, gesture:array(nonce(new bytes(16))),
        // Without a prototype: a page could give every plain object a toJSON that changes what is signed.
        request:{ __proto__:null, ...args.request, drafts:window.squareUnsavedPaths?.() ?? null } }
    }
    const payload = stringify({ __proto__:null, ...args, chat, action })
    const tag = array(new bytes(await sign('HMAC', await key, encode(payload))))
    const result = await call('chat_command', { payload, tag })
    if (!changes) return result
    if (!args.leaving && currentChat() !== chat) throw Error('Return to the original conversation.')
    const reply = await post('/api/chats/' + encodeURIComponent(left ? result.chat : chat) + '/repository-changes', {
      method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
      headers:{'Content-Type':'application/json'}, body:stringify({ticket:left ? result.ticket : result})
    })
    const data = await reply.json()
    if (!reply.ok) throw Error(data.error || 'Unable to open the edits.')
    return data
  }
  const {permission, pending, sent, linkNested} = mount(invoke, names => saveTyped(names))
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
  /** `folder`: the one a gesture named, when nothing after this checks it. */
  const linkedEpoch = async folder => {
    const state = await invoke('command_list')
    if (state?.linked && !state.disconnected) {
      if (folder !== undefined && state.revision !== folder) throw Error('This conversation is now linked to another folder.')
      return state.epoch
    }
    const error = Error('Link a folder to this conversation first.')
    error.unlinked = !!state && !state.linked
    throw error
  }
  Object.defineProperty(window, 'squareFolder', {value:async question => {
    const { verb, folder, directory, path, text, match_case, cursor, id, side } = question
    if (verb !== 'browse' && verb !== 'read' && verb !== 'raw' && verb !== 'find' && verb !== 'search' && verb !== 'compare' &&
        verb !== 'differ' && verb !== 'drafts' && verb !== 'stamp' && verb !== 'review_list' && verb !== 'review_read' &&
        verb !== 'tex_names' && verb !== 'quote' && verb !== 'tex_mains' && verb !== 'tex_forward' && verb !== 'tex_inverse' &&
        verb !== 'git_status' && verb !== 'git_diff' && verb !== 'graph' && verb !== 'commit' && verb !== 'branches' &&
        verb !== 'last_commit' && verb !== 'server' && verb !== 'discards' && verb !== 'discarded') {
      throw Error('The page can only read the linked folder.')
    }
    const plain = value => value === undefined || typeof value === 'string'
    if (!plain(folder) || !plain(directory) || !plain(path) || !plain(text) || !plain(cursor) || !plain(id) || !plain(side) ||
        match_case !== undefined && typeof match_case !== 'boolean') throw Error('Invalid folder request.')
    const request = { __proto__:null, verb, folder, directory, path, text, match_case, cursor, side,
      id:verb === 'review_read' || verb === 'discarded' ? id : undefined,
      panel:true, page, order:++asked }
    const chat = currentChat()
    const epoch = await linkedEpoch()
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    const answer = await invoke('command_changes', { epoch, request })
    // The answer took time. The conversation shown may have changed since.
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    return answer
  }})

  // Save writes the user's own text in the linked folder. It takes a real click on a Save button, or a real shortcut
  // typed in the text of the file. What to write is taken here, before the page hears of the event, and never from the
  // call that follows: a script cannot save by itself, nor give another file or another text to a gesture. The page
  // draws the button and holds the text, so what it shows before the gesture is what is signed.
  // One click can save several files (data-square-saves, "Save and send"): all of them are taken at the click.
  // Creating, renaming, moving, the file manager and the trash follow the same rule (data-square-act), and never take more
  // than one item. A move is a click on a button that names both places, or a real drag of one row to a folder: the item
  // is taken as it is pressed (data-square-drag), the folder as it is let go (data-square-drop).
  // Keep, Undo and Redo (data-square-review) name what the button was drawn for: the files, with the digest of what was shown
  // of each, and the changes chosen in it. The runtime refuses a file that is no longer as it was shown.
  // A file whose folder the conversation has left is saved where it is, by the same gesture: the native part knows that
  // folder, links nothing, and gives no way to read it. An empty data-square-sha puts back a file that is gone, in the
  // linked folder only.
  // Read events and elements with the browser's own functions, which the page cannot replace afterwards.
  const own = (type, name) => Function.call.bind(Object.getOwnPropertyDescriptor(type.prototype, name).get)
  const targetOf = own(Event, 'target'), keyOf = own(KeyboardEvent, 'key'), composing = own(KeyboardEvent, 'isComposing')
  const meta = own(KeyboardEvent, 'metaKey'), ctrl = own(KeyboardEvent, 'ctrlKey'), valueOf = own(HTMLInputElement, 'value')
  const modifier = Function.call.bind(KeyboardEvent.prototype.getModifierState)
  const mouse = name => own(MouseEvent, name), xOf = mouse('clientX'), yOf = mouse('clientY'), buttonOf = mouse('button')
  const pointerOf = own(PointerEvent, 'pointerId')
  const closest = Function.call.bind(Element.prototype.closest), attribute = Function.call.bind(Element.prototype.getAttribute)
  const later = window.setTimeout.bind(window), Pending = Promise
  const under = (event, selector) => {
    const target = targetOf(event)
    return target instanceof Element ? closest(target, selector) : null
  }
  const gestureButton = 'button[data-square-save],button[data-square-saves],button[data-square-act],button[data-square-review],button[data-square-git],button[data-square-compile]', nameField = 'input[data-square-name]'
  let taken, naming, pressed, dragged, writing, keyHeld, keyFreed
  /** What the gesture under way allows, once, until the event ends. */
  const take = what => {
    taken = what
    if (what) later(() => { if (taken === what) taken = undefined }, 0)
  }
  const placeOf = name => {
    const parts = typeof name === 'string' ? execute(/^folder:([^:]+):([^]*)$/, name) : null, chat = currentChat()
    return parts && chat ? { __proto__:null, chat, folder:parts[1], path:parts[2] } : null
  }
  const textOf = (name, sha256) => {
    const place = placeOf(name), text = place?.path && typeof sha256 === 'string' ? window.squareFolderText?.(name) : null
    return typeof text === 'string' ? { ...place, __proto__:null, sha256, text } : null
  }
  const captureSave = element => {
    const file = element && textOf(attribute(element, 'data-square-save'), attribute(element, 'data-square-sha'))
    if (file && !file.sha256) file.line_breaks = attribute(element, 'data-square-breaks') || ''
    if (file) take({ __proto__:null, save:file })
  }
  const captureSaves = button => {
    const files = { __proto__:null, length:0 }
    try {
      const list = parse(attribute(button, 'data-square-saves'))
      for (let i = 0; i < list.length; i++) {
        const file = textOf(list[i][0], list[i][1])
        if (!file?.sha256) return  // all of them, or none
        files[files.length++] = file
      }
    } catch { return }
    if (files.length) take({ __proto__:null, saves:files })
  }
  /** Compile (data-square-compile): the source, the document the reader chose for it, and the PDF they agreed to replace.
   * Its unsaved text and those of the other LaTeX files of the folder are taken now. Which of them are part of the
   * document is known later, from the runtime: the others are not written. */
  const captureCompile = element => {
    const asked = attribute(element, 'data-square-compile')
    if (!asked) return
    try {
      const { file, main, chosen, replace } = parse(asked), place = placeOf(file), names = window.squareUnsavedPaths?.() ?? []
      const word = value => value === undefined || typeof value === 'string'
      if (!place?.path || !word(main) || !word(replace)) return
      const files = { __proto__:null, length:0 }
      for (let i = 0; i < names.length; i++) {
        const other = placeOf(names[i])
        if (other?.folder !== place.folder || !execute(/\.(?:tex|ltx|latex|bib|bbl|sty|cls|def)$/i, other.path)) continue
        const text = textOf(names[i], window.squareFolderBase?.(names[i]))
        if (text) files[files.length++] = text
      }
      const compile = { ...place, __proto__:null, main, chosen:chosen === true, replace, files }
      if (taken) taken.compile = compile
      else take({ __proto__:null, compile })
    } catch { /* not a request: the click allows nothing */ }
  }
  /** The item, under the same name, in the folder `into` ('' is the linked folder). */
  const moveOf = ({ chat, folder, path }, into) => ({ __proto__:null, chat, folder, path, verb:'rename',
    to:(into ? into + '/' : '') + execute(/[^/]*$/, path)[0] })
  // The trash takes what its button names: the native part then asks the user, with the real path. A new name is typed:
  // the button says what it is for, and only Enter in the field that follows gives it. Anything done elsewhere ends it.
  const captureAct = button => {
    const act = attribute(button, 'data-square-act')
    if (act === 'latex') { take({ __proto__:null, act:{ __proto__:null, chat:currentChat(), verb:'latex' } }); return }
    const place = placeOf(attribute(button, 'data-square-at'))
    if (!place) return
    if (act === 'trash') { if (place.path) take({ __proto__:null, act:{ ...place, __proto__:null, verb:'trash' } }) }
    else if (act === 'reveal') { if (place.path) take({ __proto__:null, act:{ ...place, __proto__:null, verb:'reveal' } }) }
    else if (act === 'link') { if (place.path) take({ __proto__:null, act:{ ...place, __proto__:null, verb:'link' } }) }
    else if (act === 'move') {
      const into = attribute(button, 'data-square-into')
      if (place.path && typeof into === 'string') take({ __proto__:null, act:moveOf(place, into) })
    } else if (act === 'create_file' || act === 'create_folder' || act === 'rename' && place.path) naming = { ...place, __proto__:null, act }
  }
  /** A list for a request to sign: no prototype, so that nothing the page put there can take part in it. */
  const listOf = (from, check) => {
    const list = prototype([], null), { length } = from
    if (!whole(length) || length < 1) throw 0
    for (let i = 0; i < length; i++) list[i] = check(from[i])
    return list
  }
  const matching = pattern => value => {
    if (typeof value !== 'string' || !execute(pattern, value)) throw 0
    return value
  }
  const digest = matching(/^sha256:[0-9a-f]{64}$/), operation = matching(/^[0-9a-f]{32}$/)
  const change = value => {
    if (!whole(value) || value < 0) throw 0
    return value
  }
  const captureReview = asked => {
    const chat = currentChat()
    try {
      const { verb, folder, items, operations } = parse(asked)
      if (!chat || typeof folder !== 'string' || verb !== 'review_keep' && verb !== 'review_undo' && verb !== 'review_redo') return
      take({ __proto__:null, review:{ __proto__:null, chat, request:verb === 'review_redo'
        ? { __proto__:null, verb, folder, operations:listOf(operations, operation) }
        : { __proto__:null, verb, folder, items:listOf(items, item => ({ __proto__:null, id:digest(item.id), digest:digest(item.digest),
          changes:item.changes === null ? null : listOf(item.changes, change) })) } } })
    } catch { /* not a request: the click allows nothing */ }
  }
  // Git: the button carries the whole request. The message of a commit and the name of a new branch are read in the field
  // of the same panel or dialog. All is rebuilt here from the values of the verb. The native part turns it into one command, for the folder of this link.
  const define = Object.defineProperty, messageOf = own(HTMLTextAreaElement, 'value'), disabledOf = own(HTMLButtonElement, 'disabled')
  const parentOf = own(Node, 'parentElement'), findIn = Function.call.bind(Element.prototype.querySelectorAll)
  const messageField = 'textarea[data-square-git-message]', branchField = 'input[data-square-git-branch]'
  /** What the nearest element around this one holds, itself left out. */
  const beside = (element, selector) => {
    for (let around = parentOf(element); around; around = parentOf(around)) {
      const found = findIn(around, selector)
      if (found.length) return found
    }
  }
  const linesOf = pair => {
    if (!whole(pair[0]) || pair[0] < 0 || !whole(pair[1]) || pair[1] < pair[0]) throw 0
    const lines = define([], 'toJSON', { __proto__:null, value:undefined })
    define(lines, 0, { __proto__:null, value:pair[0], enumerable:true })
    define(lines, 1, { __proto__:null, value:pair[1], enumerable:true })
    return lines
  }
  const gitItems = list => {
    // An array of its own: neither a setter nor a toJSON of the page's prototypes can change what is signed.
    const items = define([], 'toJSON', { __proto__:null, value:undefined })
    for (let i = 0; i < list.length; i++) {
      const { path, digest, change } = list[i]
      if (typeof path !== 'string' || typeof digest !== 'string') return null
      const item = { __proto__:null, path, digest }
      if (change !== undefined) {  // one change of one file
        if (list.length !== 1) return null
        item.change = { __proto__:null, before:linesOf(change.before), after:linesOf(change.after) }
      }
      define(items, i, { __proto__:null, value:item, enumerable:true })
    }
    return items
  }
  const gitNames = list => {
    if (typeof list !== 'object') return null
    const names = define([], 'toJSON', { __proto__:null, value:undefined })
    for (let i = 0; i < list.length; i++) {
      if (typeof list[i] !== 'string') return null
      define(names, i, { __proto__:null, value:list[i], enumerable:true })
    }
    return names
  }
  const gitOf = (button, asked) => {
    try {
      const { verb, folder, items, operations, index, all, programs, branch, head, pushed, side, remote, to, addresses, seal } = parse(asked)
      if (typeof folder !== 'string') return null
      const request = { __proto__:null, verb, folder }
      if (verb === 'git_stop' || verb === 'git_fetch') return request
      if (verb === 'git_abort' || verb === 'git_pull') {
        const shown = verb === 'git_abort' ? index : head
        if (typeof shown !== 'string') return null
        request[verb === 'git_abort' ? 'index' : 'head'] = shown
        return request
      }
      if (verb === 'git_push') {  // what the question shows, all of it
        if (typeof remote !== 'string' || typeof to !== 'string' || typeof head !== 'string' || typeof seal !== 'string') return null
        request.remote = remote
        request.to = to
        request.head = head
        request.addresses = gitNames(addresses)
        request.seal = seal
        return request.addresses?.length ? request : null
      }
      if (verb === 'git_take') {
        if (side !== 'ours' && side !== 'theirs') return null
        request.side = side
        request.items = gitItems(items)
        return request.items?.length === 1 && !request.items[0].change ? request : null
      }
      if (verb === 'git_trust' || verb === 'git_switch') {
        const named = verb === 'git_trust' ? programs : branch
        if (typeof named !== 'string') return null
        request[verb === 'git_trust' ? 'programs' : 'branch'] = named
        return request
      }
      if (verb === 'git_branch') {
        const names = beside(button, branchField)
        if (names?.length !== 1 || head !== null && typeof head !== 'string') return null
        request.branch = valueOf(names[0])
        request.head = head
        return request
      }
      if (verb === 'git_amend' || verb === 'git_uncommit') {
        if (typeof index !== 'string' || typeof pushed !== 'boolean') return null
        request.index = index
        request.pushed = pushed
        if (verb === 'git_uncommit') return request
        const texts = beside(button, messageField)
        if (texts?.length !== 1) return null
        request.message = messageOf(texts[0])
        return request
      }
      if (verb === 'git_stage' || verb === 'git_unstage' || verb === 'git_discard') {
        request.items = gitItems(items)
        return request.items?.length ? request : null
      }
      if (verb === 'git_undo') {
        request.operations = gitNames(operations)
        return request.operations?.length ? request : null
      }
      if (verb !== 'git_commit' || typeof index !== 'string') return null
      const fields = beside(button, messageField)
      if (fields?.length !== 1) return null  // one message, and no doubt about which
      request.index = index
      request.message = messageOf(fields[0])
      request.all = all === null ? null : gitItems(all)
      return request.all === null && all !== null ? null : request
    } catch { return null }
  }
  const captureGit = (button, asked) => {
    const git = gitOf(button, asked), chat = currentChat()
    if (git && chat) take({ __proto__:null, git, chat })
  }
  /** Enter in a field: the button beside it that asks for this. */
  const answerFrom = (field, verb, other) => {
    const buttons = beside(field, 'button[data-square-git]')
    for (let i = 0; i < (buttons?.length ?? 0); i++) {
      const asked = attribute(buttons[i], 'data-square-git'), found = !disabledOf(buttons[i]) && gitOf(buttons[i], asked)?.verb
      if (found && (found === verb || found === other)) return captureGit(buttons[i], asked)
    }
  }
  const captureName = field => {
    const { chat, folder, path, act } = naming, name = valueOf(field)
    const active = { __proto__:null, chat, folder, path, verb:act === 'rename' ? 'rename' : 'create' }
    if (execute(/\//, name)) active.refused = 'A name cannot contain “/”.'
    else if (act === 'rename') active.to = execute(/^(?:[^]*\/)?/, path)[0] + name
    else {
      active.path = path ? path + '/' + name : name
      active.kind = act === 'create_folder' ? 'tree' : 'file'
    }
    take({ __proto__:null, act:active })
  }
  // A label, or Enter in a form, passes a trusted click on to a button. The button must be what was pressed itself.
  // Nothing was pressed when an accessibility tool clicks.
  const press = event => {
    if (!event.isTrusted) return
    taken = undefined  // the browser may answer another key before the timer that ends a gesture
    if (!under(event, nameField)) naming = undefined
    // What the button asks is what it showed as it was pressed: the page may draw it again before it is let go.
    const button = under(event, gestureButton)
    pressed = { button, git:button && attribute(button, 'data-square-git'), review:button && attribute(button, 'data-square-review') }
  }
  const release = event => {
    const last = pressed
    if (event.isTrusted) later(() => { if (pressed === last) pressed = undefined }, 0)
  }
  const freed = event => {
    if (!event.isTrusted) return
    keyHeld = false
    keyFreed?.()
  }
  window.addEventListener('pointerdown', press, true)
  window.addEventListener('pointerdown', event => {
    if (!event.isTrusted) return
    const row = buttonOf(event) === 0 ? under(event, '[data-square-drag]') : null
    const place = row && placeOf(attribute(row, 'data-square-drag'))
    dragged = place?.path ? { __proto__:null, place, x:xOf(event), y:yOf(event), pointer:pointerOf(event) } : undefined
  }, true)
  window.addEventListener('pointerup', event => {
    if (!event.isTrusted) return
    const from = dragged
    dragged = undefined
    if (!from || pointerOf(event) !== from.pointer) return
    const x = xOf(event) - from.x, y = yOf(event) - from.y
    if (x * x + y * y < 25) return  // a click (DRAG, 5 px, in FolderPanel.tsx)
    const target = under(event, '[data-square-drop]'), into = target && placeOf(attribute(target, 'data-square-drop'))
    if (into && into.chat === from.place.chat && into.folder === from.place.folder) take({ __proto__:null, act:moveOf(from.place, into.path) })
  }, true)
  window.addEventListener('pointercancel', () => { dragged = undefined }, true)
  window.addEventListener('keyup', release, true)
  window.addEventListener('keyup', freed, true)
  window.addEventListener('blur', freed)
  window.addEventListener('click', event => {
    if (!event.isTrusted) return
    const button = under(event, gestureButton)
    release(event)
    if (!button || pressed && pressed.button !== button) return
    taken = undefined
    const git = attribute(button, 'data-square-git'), review = attribute(button, 'data-square-review')
    if (git || pressed?.git) captureGit(button, pressed ? pressed.git : git)
    else if (attribute(button, 'data-square-act')) captureAct(button)
    else if (review || pressed?.review) captureReview(pressed ? pressed.review : review)
    else if (attribute(button, 'data-square-saves')) captureSaves(button)
    else if (attribute(button, 'data-square-compile')) captureCompile(button)
    else captureSave(button)
  }, true)
  window.addEventListener('keydown', event => {
    if (!event.isTrusted) return
    press(event)
    keyHeld = true
    const name = keyOf(event), field = under(event, nameField)
    if (composing(event)) return
    if (field) {
      if (name === 'Escape') naming = undefined
      else if (name === 'Enter' && naming) captureName(field)
      return
    }
    const message = under(event, messageField)
    if (message) {
      if (name === 'Enter' && (meta(event) || ctrl(event))) answerFrom(message, 'git_commit', 'git_amend')
      return
    }
    const named = under(event, branchField)
    if (named) {
      if (name === 'Enter') answerFrom(named, 'git_branch')
      return
    }
    if (name === 'Meta' || name === 'Control' || name === 'Shift' || name === 'Alt' || modifier(event, 'AltGraph') ||
        !meta(event) && !ctrl(event) && !execute(/^F\d+$/, name)) return
    captureSave(under(event, '.file-view[data-square-save]'))
    const source = under(event, '.file-view[data-square-compile]')
    if (source) captureCompile(source)
  }, true)
  /** Sign one request for the folder of a gesture, in the conversation where it was made. */
  const send = async (chat, request) => {
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    const epoch = await linkedEpoch()
    if (currentChat() !== chat) throw Error('Return to the original conversation.')
    return { epoch, answer:await invoke('command_changes', { epoch, request:{ ...request, __proto__:null, panel:true, page, order:++asked } }) }
  }
  /** Save in the folder linked now, or in the one the file was opened from. */
  const saveIn = async (active, request) => {
    if (active.leaving === undefined) {  // not its value: any word at all, even an empty one, is for the native part to judge
      if (currentChat() !== active.chat) throw Error('Return to the original conversation.')
      const now = await invoke('command_list')
      if (now?.linked && (!now.revision || now.revision === active.folder)) return send(active.chat, request)
      if (currentChat() !== active.chat) throw Error('Return to the original conversation.')
    }
    return { answer:await invoke('command_left', { leaving:active.leaving, request:{ ...request, __proto__:null, page, order:++asked } }) }
  }
  // One write at a time. The text of a gesture made during a write replaces what that write leaves, and nothing else.
  const write = active => {
    const before = writing, turn = { __proto__:null, folder:active.folder, path:active.path, from:active.sha256, base:active.sha256 }
    const run = async () => {
      if (before) {
        try { await before.done } catch { /* told to whoever asked for it */ }
        if (before.sha256 && before.folder === active.folder && before.path === active.path &&
            (before.from === turn.from || before.base === turn.from)) turn.base = before.sha256
      }
      const { answer } = await saveIn(active, { __proto__:null, verb:'save',
        folder:active.folder, path:active.path, sha256:turn.base, text:active.text, line_breaks:active.line_breaks })
      if (typeof answer.sha256 === 'string') turn.sha256 = answer.sha256
      return { ...answer, text:active.text }
    }
    writing = turn
    turn.done = (async () => {
      try { return await run() } finally { if (writing === turn) writing = undefined }
    })()
    return turn.done
  }
  Object.defineProperty(window, 'squareFolderSave', {value:async () => {
    const active = taken?.save
    taken = undefined
    if (!active) throw Error('Click in the text of the file, then save it again.')
    return write(active)
  }})
  /** One promise per file, in the order of the button. */
  Object.defineProperty(window, 'squareFolderSaveAll', {value:() => {
    const files = taken?.saves
    taken = undefined
    if (!files) throw Error('Click Save and send again.')
    const done = { __proto__:null, length:files.length }
    for (let i = 0; i < files.length; i++) done[i] = write(files[i])
    return done
  }})
  /** Save the unsaved texts of a document, then compile it. `files`: for each text taken, its key, and a promise of what
   * its save gave, null when it is not part of the document. `compiled`: the answer of the runtime, or `stopped` when a
   * text was not saved: the PDF would not be that of what the reader sees. */
  Object.defineProperty(window, 'squareFolderCompile', {value:() => {
    const active = taken?.compile
    taken = undefined
    if (!active) throw Error('Click Compile again.')
    const { chat, folder, path, main, chosen, replace, files } = active, saves = { __proto__:null, length:files.length }
    let own = null, others = 0, document
    const drafts = { __proto__:null }
    for (let i = 0; i < files.length; i++) {
      if (files[i].path === path) own = write(files[i])
      else { others++; drafts[files[i].path] = files[i].text }
    }
    const listed = (async () => {
      if (!others) return main
      if (own && 'refused' in await own) return
      const { answer } = await send(chat, { __proto__:null, verb:'tex_mains', folder, path, main, text:stringify(drafts) })
      document = { __proto__:null }
      for (let i = 0; i < answer.document.length; i++) document[answer.document[i]] = true
      return main ?? answer.main ?? undefined
    })()
    for (let i = 0; i < files.length; i++) {
      saves[i] = { __proto__:null, key:'folder:' + folder + ':' + files[i].path, own:files[i].path === path,
        done:files[i].path === path ? own : (async () => { await listed; return document?.[files[i].path] ? write(files[i]) : null })() }
    }
    const compiled = (async () => {
      let stopped = false
      for (let i = 0; i < saves.length; i++) {
        try { if ('refused' in (await saves[i].done ?? {})) stopped = true } catch { stopped = true }
      }
      const chosenMain = await listed
      if (stopped) return { __proto__:null, stopped }
      const { answer } = await send(chat, { __proto__:null, verb:'compile', folder, path, main:chosenMain, chosen, replace })
      return { ...answer, document }
    })()
    return { __proto__:null, files:saves, compiled }
  }})
  /** Save the unsaved texts of the files an edit waits for, on a real click in the card (command_card.js), as a click on
   * their own Save would. Gives why one was not saved. */
  const saveTyped = async named => {
    const files = { __proto__:null, length:0 }, names = [], unsaved = window.squareUnsavedPaths?.() ?? []
    for (let i = 0; i < named.length; i++) {
      let still = false
      for (let j = 0; j < unsaved.length; j++) if (unsaved[j] === named[i]) still = true
      if (!still) continue  // saved, or taken back, since the card was drawn
      const file = textOf(named[i], window.squareFolderBase?.(named[i]))
      if (!file?.sha256) return 'Save your text in the editor first.'
      names[names.length] = named[i]
      files[files.length++] = file
    }
    if (!names.length) return ''
    taken = { __proto__:null, saves:files }
    const saving = window.squareSaveUnsaved(names, true)  // it takes them at once, or never
    taken = undefined
    const failed = await saving
    return failed.length ? failed[0].name + ': ' + failed[0].why : ''
  }
  // The user chose to save before leaving, in a dialog of the app (main.rs). `word` proves it to the native part, which
  // refuses any other. Then the page saves its files as for a click, and the app closes only once all of them are saved.
  let leaving
  Object.defineProperty(window, 'squareLeave', {value:async word => {
    if (typeof word !== 'string' || !word || leaving === word) return
    leaving = word
    const failed = []
    try {
      const files = { __proto__:null, length:0 }, names = []
      for (const name of window.squareUnsavedPaths?.() ?? []) {
        const parts = execute(/^folder:([^:]+):([^]+)$/, name)
        if (!parts) continue
        const sha256 = window.squareFolderBase?.(name), text = window.squareFolderText?.(name)
        names[names.length] = name
        files[files.length++] = { __proto__:null, chat:currentChat(), folder:parts[1], path:parts[2], leaving:word,
          sha256:typeof sha256 === 'string' ? sha256 : '', text:typeof text === 'string' ? text : '' }
      }
      taken = { __proto__:null, saves:files }
      const saving = window.squareSaveUnsaved(names)  // it takes them at once, or never
      taken = undefined
      for (const file of await saving) failed[failed.length] = [file.name + '', file.why + '']
    } catch (error) { failed[failed.length] = ['Square', error?.message || 'The files could not be saved.'] }
    await invoke('command_leave', { leaving:word, failed })
  }})
  /** The answer to a click on Git. A commit lasts as long as its hooks, and is done even if this page looks elsewhere. */
  Object.defineProperty(window, 'squareGitAct', {value:async () => {
    const active = taken?.git && taken
    taken = undefined
    if (!active) throw Error('Click again in the list of changes.')
    return (await send(active.chat, active.git)).answer
  }})
  Object.defineProperty(window, 'squareFolderAct', {value:async () => {
    const active = taken?.act
    taken = undefined
    if (!active) throw Error('Choose this again in the list of files.')
    const { chat, refused, ...request } = active, from = naming
    if (refused) throw Error(refused)
    if (request.verb === 'reveal') {
      if (currentChat() !== chat) throw Error('Return to the original conversation.')
      return invoke('command_reveal', { epoch:await linkedEpoch(request.folder), path:request.path })
    }
    if (request.verb === 'latex') return invoke('command_latex', {})
    // Another repository, inside the linked folder: the card links it, as it links a folder of its own menu.
    if (request.verb === 'link') {
      if (currentChat() !== chat) throw Error('Return to the original conversation.')
      await linkNested({ __proto__:null, folder:request.folder, path:request.path })
      return { __proto__:null, path:request.path }
    }
    if (request.verb !== 'trash') {
      const { answer } = await send(chat, request)
      if (naming === from) naming = undefined  // done: Enter does nothing more
      return answer
    }
    // A key still held down must not answer the question about to open.
    if (keyHeld) await new Pending(resolve => { keyFreed = resolve })
    const { epoch, answer } = await send(chat, request)
    const outcome = await invoke('command_trash', { epoch, id:answer.asked })
    return { ...answer, moved:outcome?.moved === true }
  }})

  Object.defineProperty(window, 'squareReviewAct', {value:async () => {
    const active = taken?.review
    taken = undefined
    if (!active) throw Error('Click Keep, Undo or Redo again.')
    return (await send(active.chat, active.request)).answer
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
    // A reply typed under a passage is sent from its own field, with ⌘↵ (Ctrl+↵) or its button.
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || !target.matches?.('form.composer textarea') &&
          !(target.matches?.('.reply-quote-bubble textarea') && (event.metaKey || event.ctrlKey))) return
    } else if (!target.closest?.('form.composer button[type=submit], .reply-quote-bubble button[data-quote-send]')) return
    const box = target.closest('form.composer, .reply-quote-bubble')?.querySelector('textarea')
    // With nothing typed in it, the message is what the user wrote under a passage, shown above the box.
    const text = box && (box.value.trim() || box.closest('form.composer')?.dataset.quoteMessage)
    if (!text?.trim()) return
    const active = { chat:currentChat(), epoch:state.epoch, text, inspection:state.inspection }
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
