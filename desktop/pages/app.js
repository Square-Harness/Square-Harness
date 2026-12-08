// Launcher pages. These are bundled with the app and are the only pages with access to the
// launcher's commands; the harness interface on 127.0.0.1 has none.
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);
const view = new URLSearchParams(location.search).get('view') || 'setup';

function showView(name) {
  for (const section of document.querySelectorAll('[data-view]')) section.hidden = section.dataset.view !== name;
}

function money(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return `$${value.toFixed(2)}`;
}

function formatExpiry(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

function describeAccount(state) {
  const info = state.openrouter;
  if (state.access !== 'connected') {
    return {
      status: 'OpenRouter is not connected on this computer yet.',
      details: '',
      warnings: [],
    };
  }
  const parts = [];
  if (info?.label) parts.push(`Key: ${info.label}`);
  if (money(info?.limit_remaining) !== null && money(info?.limit) !== null) {
    parts.push(`Key limit remaining: ${money(info.limit_remaining)} of ${money(info.limit)}`);
  } else if (money(info?.limit) !== null) {
    parts.push(`Key limit: ${money(info.limit)}`);
  }
  if (money(info?.usage) !== null) parts.push(`Key usage: ${money(info.usage)}`);
  if (money(info?.credits_remaining) !== null) parts.push(`Account credit remaining: ${money(info.credits_remaining)}`);
  if (formatExpiry(info?.expires_at)) parts.push(`Expires: ${formatExpiry(info.expires_at)}`);
  if (info?.storage === 'keychain') parts.push('Saved in system keychain.');
  else if (info?.storage === 'file') parts.push('Saved in a private local file (mode 0600).');
  return {
    status: 'Connected to OpenRouter.',
    details: parts.join(' · '),
    warnings: Array.isArray(info?.warnings) ? info.warnings : [],
  };
}

function renderAccess(state) {
  const connected = state.access === 'connected';
  const summary = describeAccount(state);
  $('access-status').textContent = summary.status;
  $('access-details').textContent = summary.details;
  $('access-details').hidden = !summary.details;
  $('access-warning').textContent = summary.warnings.join(' ');
  $('access-warning').hidden = summary.warnings.length === 0;
  $('connect-openrouter').textContent = connected ? 'Reconnect OpenRouter' : 'Connect OpenRouter';
  $('connect-openrouter').classList.toggle('primary', !connected);
  $('check-credit').hidden = !connected;
  $('forget-access').hidden = !connected;
  $('open-work').textContent = connected ? 'Open my work' : 'Open my work without the model';
  $('open-work').classList.toggle('primary', connected);
  $('open-work-note').textContent = connected ? '' :
    'Your saved conversations, proofs and reports stay readable. New questions to the model will fail until OpenRouter is connected.';
}

function describeTex(tex) {
  switch (tex?.state) {
    case 'system': return 'Using the LaTeX already installed on this computer.';
    case 'missing': return 'LaTeX is not prepared yet; it is prepared in the background when the app starts.';
    case 'preparing': return `${tex.step}${typeof tex.percent === 'number' ? `: ${tex.percent}%.` : '…'} You can keep working meanwhile.`;
    case 'ready': return `LaTeX is ready (TinyTeX ${tex.release}, ${tex.megabytes} MB).`;
    case 'failed': return `LaTeX could not be prepared: ${tex.reason}`;
    default: return '';
  }
}

let texTimer = null;
function renderTex(state) {
  for (const line of document.querySelectorAll('.tex-line')) {
    line.textContent = describeTex(state.tex);
    line.hidden = !line.textContent;
    line.classList.toggle('warning', state.tex?.state === 'failed');
  }
  for (const input of document.querySelectorAll('input[name="tex"]')) input.checked = input.value === state.tex_choice;
  $('tex-again').hidden = state.tex_choice !== 'managed';
  clearTimeout(texTimer);
  if (state.tex?.state === 'preparing') {
    texTimer = setTimeout(async () => renderTex(await invoke('launcher_state')), 1000);
  }
}

function describeLab(lab) {
  switch (lab?.state) {
    case 'checking': return 'Checking that this computer can confine Python experiments…';
    case 'ready': return `Python Lab is ready: experiments run in the app's sandbox, with no network and no access to your other files${lab.detail ? ` (${lab.detail})` : ''}.`;
    case 'unavailable': return `Python Lab is turned off on this computer: ${lab.reason}. Everything else works.`;
    default: return '';
  }
}

let labTimer = null;
function renderLab(state) {
  for (const line of document.querySelectorAll('.lab-line')) {
    line.textContent = describeLab(state.lab);
    line.hidden = !line.textContent;
    line.classList.toggle('warning', state.lab?.state === 'unavailable');
  }
  clearTimeout(labTimer);
  if (state.lab?.state === 'checking') {
    labTimer = setTimeout(async () => renderLab(await invoke('launcher_state')), 1000);
  }
}

async function render() {
  const state = await invoke('launcher_state');
  showView(view);
  if (view === 'crashed') {
    $('failure').textContent = state.failure || 'The harness is not running.';
    $('log-tail').textContent = (state.log_tail || []).join('\n') || '(no output)';
  }
  renderTex(state);
  renderLab(state);
  if (view === 'setup') {
    $('workspace').textContent = state.workspace;
    setWarning(state.folder_warning);
    setCa(state.ca_file);
  }
  if (view === 'access') {
    renderAccess(state);
  }
}

function setWarning(text) {
  $('folder-warning').hidden = !text;
  $('folder-warning').textContent = text || '';
}

function setCa(path) {
  $('ca-file').textContent = path || 'Default (bundled certificates)';
  $('clear-ca').hidden = !path;
}

async function guarded(button, action) {
  button.disabled = true;
  try { await action(); } catch (error) { alert(String(error)); } finally { button.disabled = false; }
}

$('choose-folder').addEventListener('click', (e) => guarded(e.target, async () => {
  const chosen = await invoke('choose_folder');
  if (chosen) { $('workspace').textContent = chosen.workspace; setWarning(chosen.folder_warning); }
}));
$('choose-ca').addEventListener('click', (e) => guarded(e.target, async () => setCa(await invoke('choose_ca_file', { clear: false }))));
$('clear-ca').addEventListener('click', (e) => guarded(e.target, async () => setCa(await invoke('choose_ca_file', { clear: true }))));
for (const input of document.querySelectorAll('input[name="tex"]')) {
  input.addEventListener('change', async () => {
    try { await invoke('set_tex_choice', { choice: input.value }); } catch (error) { alert(String(error)); }
    renderTex(await invoke('launcher_state'));
  });
}
$('tex-again').addEventListener('click', (e) => guarded(e.target, async () => {
  await invoke('install_tex_again');
  renderTex(await invoke('launcher_state'));
}));
$('setup-continue').addEventListener('click', () => { location.search = '?view=access'; });
$('access-setup').addEventListener('click', () => { location.search = '?view=setup'; });

async function requestStart(button) {
  button.disabled = true;
  try {
    await invoke('start');
  } catch (error) {
    button.disabled = false;
    alert(String(error));
  }
}

$('open-work').addEventListener('click', (e) => requestStart(e.currentTarget));
$('restart').addEventListener('click', (e) => requestStart(e.currentTarget));
$('crash-log').addEventListener('click', (e) => guarded(e.target, () => invoke('show_log')));
$('crash-setup').addEventListener('click', () => { location.search = '?view=setup'; });

for (const link of document.querySelectorAll('a[data-link]')) {
  link.addEventListener('click', (event) => { event.preventDefault(); invoke('open_link', { url: link.href }); });
}

$('oauth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('connect-openrouter');
  const cancelBtn = $('cancel-oauth');
  const status = $('oauth-status');
  const error = $('oauth-error');
  error.hidden = true;
  status.textContent = 'Waiting for OpenRouter in your browser…';
  status.hidden = false;
  button.disabled = true;
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  const rawLimit = $('oauth-limit').value.trim();
  const limit = rawLimit ? Number(rawLimit) : null;
  const expiration = $('oauth-expiration').value || null;
  try {
    await invoke('connect_openrouter', { limit, expiration });
    status.hidden = true;
    cancelBtn.hidden = true;
    renderAccess(await invoke('launcher_state'));
  } catch (failure) {
    status.hidden = true;
    cancelBtn.hidden = true;
    error.textContent = String(failure);
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});

$('cancel-oauth').addEventListener('click', async () => {
  $('cancel-oauth').disabled = true;
  await invoke('cancel_openrouter_connect');
});

$('check-credit').addEventListener('click', (e) => guarded(e.currentTarget, async () => {
  $('oauth-error').hidden = true;
  await invoke('refresh_openrouter_info');
  renderAccess(await invoke('launcher_state'));
}));

$('forget-access').addEventListener('click', (e) => guarded(e.currentTarget, async () => {
  await invoke('forget_openrouter');
  renderAccess(await invoke('launcher_state'));
}));

$('paste-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('paste-save');
  const error = $('paste-error');
  error.hidden = true;
  button.disabled = true;
  button.textContent = 'Validating with OpenRouter…';
  try {
    await invoke('save_openrouter_key', { key: $('paste-key').value });
    $('paste-key').value = '';
    $('paste-box').open = false;
    renderAccess(await invoke('launcher_state'));
  } catch (failure) {
    error.textContent = String(failure);
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Validate and save key';
  }
});

render().catch((error) => { document.body.textContent = String(error); });
