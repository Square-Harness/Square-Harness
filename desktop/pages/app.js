// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Only these bundled pages have launcher IPC. The workspace itself has none.
const { invoke } = window.__TAURI__.core;
const $ = id => document.getElementById(id);
const view = new URLSearchParams(location.search).get('view') || 'setup';
const providers = {
  openrouter: { name: 'OpenRouter', keys: 'https://openrouter.ai/settings/keys' },
  mistral: { name: 'Mistral', keys: 'https://console.mistral.ai/api-keys/' },
};

function message(id, text) {
  $(id).textContent = text || '';
  $(id).hidden = !text;
}

function describeTex(tex, found) {
  switch (tex?.state) {
    case 'system': return found ? `Square Harness found your LaTeX in ${found}`
      : 'No LaTeX found on this computer. Enable TinyTeX to compile write-ups.';
    case 'missing': return 'TinyTeX is not ready';
    case 'preparing': return tex.step + (typeof tex.percent === 'number' ? ` · ${tex.percent}%` : '…');
    case 'ready': return `TinyTeX ${tex.release} · ${tex.megabytes} MB · Ready`;
    case 'failed': return `Setup failed. ${tex.reason}`;
    default: return '';
  }
}

function describeLab(lab) {
  switch (lab?.state) {
    case 'checking': return 'Checking the local sandbox…';
    case 'ready': return 'Ready · Runs in a sandbox without network access';
    case 'unavailable': return `Disabled. ${lab.reason}`;
    default: return '';
  }
}

let poll, texOpen;
function renderProgress({ tex, tex_choice, lab, legacy_tex, system_tex }) {
  const missing = tex?.state === 'system' && !system_tex;
  for (const line of document.querySelectorAll('.tex-line')) {
    line.textContent = describeTex(tex, system_tex);
    line.hidden = !line.textContent;
    line.classList.toggle('warning', tex?.state === 'failed' || missing);
  }
  // Offer TinyTeX openly only when no LaTeX was found. Keep the user's own toggle between polls.
  const open = !(tex?.state === 'system' && system_tex);
  if (open !== texOpen) $('tex-box').open = texOpen = open;
  $('tex-enable').classList.toggle('primary', missing);
  const managed = tex_choice === 'managed';
  $('tex-legacy').hidden = !legacy_tex || managed;
  $('tex-enable').hidden = managed;
  $('tex-system').hidden = !managed;
  $('tex-again').hidden = !managed || tex?.state === 'preparing';
  const line = document.querySelector('.lab-line');
  line.textContent = describeLab(lab);
  line.classList.toggle('warning', lab?.state === 'unavailable');
  clearTimeout(poll);
  if (tex?.state === 'preparing' || lab?.state === 'checking') {
    poll = setTimeout(() => invoke('launcher_progress').then(renderProgress, error => message('error', error)), 1000);
  }
}

function describeAccount(info) {
  const parts = [];
  if (info.label) parts.push(info.label);
  if (Number.isFinite(info.limit)) {
    const remaining = Number.isFinite(info.limit_remaining) ? `$${info.limit_remaining.toFixed(2)} left of ` : 'Limit ';
    parts.push(remaining + '$' + info.limit.toFixed(2));
  }
  if (Number.isFinite(info.usage)) parts.push(`Used $${info.usage.toFixed(2)}`);
  if (Number.isFinite(info.credits_remaining)) parts.push(`Account balance $${info.credits_remaining.toFixed(2)}`);
  if (info.expires_at) parts.push(`Expires ${new Date(info.expires_at).toLocaleDateString()}`);
  if (info.storage === 'keychain') parts.push('Saved in the system keychain');
  if (info.storage === 'file') parts.push('Saved in an unencrypted private file');
  if (info.storage === 'session') parts.push('Available until you quit Square');
  return parts.join(' · ');
}

function describeStorage(custom = false) {
  const choice = $(custom ? 'endpoint-storage' : 'key-storage').value;
  const notes = {
    keychain: 'Square saves the key in your system keychain after validation.',
    session: 'Square forgets the key on quit. This does not revoke it at the provider.',
    file: 'Square saves the key in plain text in a file restricted to your user account.',
  };
  $(custom ? 'endpoint-storage-note' : 'storage-note').textContent = notes[choice] + ' While running, the backend uses a temporary private key file.';
}
$('key-storage').onchange = () => describeStorage();

// Selecting a tab only previews it. Switch accounts on successful validation or explicit launch.
let state;
let provider;
function showProvider(name, replace = false, paste = false, storageChoice) {
  if (provider === 'compatible') leaveCompatible();
  provider = name;
  document.querySelector(`input[value="${name}"]`).checked = true;
  $('paste-key').value = '';
  $('compatible').hidden = name !== 'compatible';
  if (name === 'compatible') {
    $('connect').hidden = $('account').hidden = $('open-work').hidden = true;
    showCompatible();
    return;
  }
  const account = state[name];
  const saved = state.saved[name];
  const storage = $('key-storage');
  for (const option of storage.options) {
    option.disabled = (option.value === 'session' && !!saved)
      || (option.value === 'file' && !!saved && saved !== 'file');
  }
  storage.value = storageChoice || (account?.storage === 'session' ? 'session' : 'keychain');
  describeStorage();
  const direct = name === 'mistral';
  const label = providers[name].name;
  $('paste-key').placeholder = direct ? 'Paste your Mistral key' : 'sk-or-v1-…';
  $('key-label').textContent = label + ' API key';
  $('get-key').href = providers[name].keys;
  $('account').hidden = !account && !saved;
  $('open-work').hidden = !account || replace;
  $('connect').hidden = !!account && !replace;
  $('replace-key').textContent = replace ? 'Cancel replacement' : 'Replace key';
  $('replace-key').hidden = !account;
  $('check-credit').hidden = direct || replace || !account;
  $('refresh-models').hidden = !direct || replace || !account;
  $('catalog').hidden = !direct || replace || !account;
  if (!$('catalog').hidden) {
    const models = account.models || [];
    const prompt = new Option('Choose a model…', '');
    prompt.disabled = true;
    $('model').replaceChildren(prompt, ...models.map(({ id }) => new Option(id, id)));
    $('model').value = '';
    if (models.some(({ id }) => id === account.model)) $('model').value = account.model;
    $('open-work').hidden = !$('model').value;
    $('model-note').textContent = models.length
      ? `${models.length} ${models.length === 1 ? 'model' : 'models'} with chat and tool support. Switch models in the sidebar.`
      : 'Refresh the list to choose a model.';
  }
  $('forget-access').hidden = replace;
  $('router').hidden = direct;
  $('direct').hidden = !direct;
  $('paste-form').hidden = !direct && !paste;
  $('oauth-form').hidden = paste;
  $('toggle-key').setAttribute('aria-expanded', String(paste));
  $('toggle-key').textContent = paste ? 'Sign in with a browser instead' : 'Use an OpenRouter API key';
  message('error', '');
  if (account) {
    $('access-status').textContent = label + ' connected';
    $('access-details').textContent = describeAccount(account);
    message('access-warning', account.warnings?.join(' '));
    $('open-work').textContent = state.provider === name ? 'Open workspace' : 'Open with ' + label;
  } else if (saved) {
    $('access-status').textContent = label + ' key unavailable';
    $('access-details').textContent = 'Unlock or replace the saved key, or forget it to choose another storage option.';
    message('access-warning', '');
  }
}

async function refreshAccess() {
  state = await invoke('launcher_state');
  showProvider(provider);
}

// Do not allow a second account action, a folder change or a launch during validation.
async function run(action, progress = '') {
  const controls = document.querySelectorAll('button:not(#cancel-oauth), input, select');
  controls.forEach(control => { control.disabled = true; });
  message('error', '');
  message('progress', progress);
  try {
    await action();
  } catch (error) {
    message('error', String(error));
  } finally {
    controls.forEach(control => { control.disabled = false; });
    message('progress', '');
    $('cancel-oauth').hidden = true;
  }
}

$('choose-folder').onclick = () => run(async () => {
  const chosen = await invoke('choose_folder');
  if (chosen) {
    $('workspace').textContent = chosen.workspace;
    message('folder-warning', chosen.folder_warning);
  }
});
const chooseTex = choice => run(async () => {
  try { await invoke('set_tex_choice', { choice }); }
  finally { renderProgress(await invoke('launcher_progress')); }
});
$('tex-enable').onclick = () => chooseTex('managed');
$('tex-system').onclick = () => chooseTex('system');
$('tex-again').onclick = () => run(async () => {
  await invoke('install_tex_again');
  renderProgress(await invoke('launcher_progress'));
});
$('setup-continue').onclick = () => { location.search = '?view=access'; };
$('access-setup').onclick = $('crash-setup').onclick = () => { location.search = '?view=setup'; };
$('restart').onclick = () => run(() => invoke('restart'));
$('crash-log').onclick = () => run(() => invoke('show_log'));

for (const link of document.querySelectorAll('a[data-link]')) {
  link.onclick = event => {
    event.preventDefault();
    invoke('open_link', { url: link.href }).catch(error => message('error', error));
  };
}
$('model').onchange = () => { $('open-work').hidden = !$('model').value; };
$('providers').onchange = e => showProvider(e.target.value);
$('replace-key').onclick = () => showProvider(provider, $('connect').hidden);
$('toggle-key').onclick = () => {
  showProvider(provider, !!state[provider], $('paste-form').hidden, $('key-storage').value);
  if (!$('paste-form').hidden) $('paste-key').focus();
};
$('open-work').onclick = () => run(async () => {
  if (provider === 'mistral') await invoke('select_provider', { provider, model: $('model').value });
  else if (provider !== state.provider) await invoke('select_provider', { provider });
  await invoke('start');
});
$('offline').onclick = () => run(() => invoke('start', { offline: true }));
$('refresh-models').onclick = () => run(async () => {
  const selected = $('model').value;
  await invoke('refresh_mistral_info');
  await refreshAccess();
  if (state.mistral?.models?.some(item => item.id === selected)) {
    $('model').value = selected;
    $('open-work').hidden = false;
  }
}, 'Refreshing models…');
$('check-credit').onclick = () => run(async () => {
  await invoke('refresh_openrouter_info');
  await refreshAccess();
}, 'Checking credit…');
$('forget-access').onclick = () => run(async () => {
  await invoke('forget_' + provider);
  await refreshAccess();
});
$('paste-form').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    await invoke('save_' + provider + '_key', {
      key: $('paste-key').value.trim(), storage: $('key-storage').value,
    });
    $('paste-key').value = '';
    await refreshAccess();
  }, 'Checking access with ' + providers[provider].name + '…');
};
$('oauth-form').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    $('cancel-oauth').hidden = false;
    $('cancel-oauth').disabled = false;
    const limit = $('oauth-limit').valueAsNumber;
    await invoke('connect_openrouter', {
      storage: $('key-storage').value,
      limit: Number.isFinite(limit) ? limit : null, expiration: $('oauth-expiration').value,
    });
    await refreshAccess();
  }, 'Waiting for OpenRouter in your browser…');
};
$('cancel-oauth').onclick = async () => {
  $('cancel-oauth').disabled = true;
  try { await invoke('cancel_openrouter_connect'); }
  catch (error) { message('error', error); }
};

async function render() {
  const section = Array.from(document.querySelectorAll('[data-view]')).find(el => el.dataset.view === view);
  if (!section) throw new Error('Unknown launcher page.');
  if (view === 'starting' || view === 'pausing') {
    section.hidden = false;
    if (view === 'starting') renderProgress(await invoke('launcher_progress'));
    return;
  }
  state = await invoke('launcher_state');
  message('build-info', state.build);
  if (view === 'crashed') {
    $('failure').textContent = state.failure || 'The harness is not running.';
    $('log-tail').textContent = (state.log_tail || []).join('\n') || '(no output)';
  } else {
    $('steps').hidden = false;
    $('step-' + view).setAttribute('aria-current', 'step');
    if (view === 'setup') {
      $('workspace').textContent = state.workspace;
      message('folder-warning', state.folder_warning);
      renderProgress(await invoke('launcher_progress'));
    } else {
      showProvider(state.provider);
    }
  }
  section.hidden = false;
}
window.addEventListener('DOMContentLoaded', () => render().catch(error => message('error', error)));
