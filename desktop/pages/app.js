// Launcher pages. These are bundled with the app and are the only pages with access to the
// launcher's commands; the harness interface on 127.0.0.1 has none.
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);
const view = new URLSearchParams(location.search).get('view') || 'setup';

function showView(name) {
  for (const section of document.querySelectorAll('[data-view]')) section.hidden = section.dataset.view !== name;
}

function formatDate(seconds) {
  return new Date(seconds * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

function accessText(state) {
  const token = state.token;
  switch (state.access) {
    case 'ok': return token ? `API access is set up until ${formatDate(token.expires_at)}.` : 'API access is set up.';
    case 'expiring': return `API access expires on ${formatDate(token.expires_at)}. Renew it soon from Workspace → Renew API Access….`;
    case 'expired': return `API access expired on ${formatDate(token.expires_at)}.`;
    case 'model_changed': return 'This version of Square Harness uses a newer model, so the saved access needs to be renewed.';
    default: return 'API access is not set up on this computer yet.';
  }
}

async function render() {
  const state = await invoke('launcher_state');
  showView(view);
  if (view === 'crashed') {
    $('failure').textContent = state.failure || 'The harness is not running.';
    $('log-tail').textContent = (state.log_tail || []).join('\n') || '(no output)';
  }
  if (view === 'setup') {
    $('workspace').textContent = state.workspace;
    setWarning(state.folder_warning);
    setCa(state.ca_file);
  }
  if (view === 'access') {
    $('access-status').textContent = accessText(state);
    const usable = state.access === 'ok' || state.access === 'expiring';
    const box = $('access-setup-box');
    box.open = !usable;
    $('access-summary').textContent = state.access === 'none'
      ? 'Set up access with your DeepInfra account' : 'Renew access with your DeepInfra account';
    $('open-work').textContent = usable ? 'Open my work' : 'Open my work without the model';
    $('open-work').classList.toggle('primary', usable);
    $('open-work-note').textContent = usable ? '' :
      'Your saved conversations, proofs and reports stay readable. New questions to the model will fail until access is set up.';
    if (!usable) $('key').focus();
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

$('mint-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('mint');
  const error = $('mint-error');
  error.hidden = true;
  button.disabled = true;
  button.textContent = 'Contacting DeepInfra…';
  try {
    await invoke('mint_access', {
      key: $('key').value, keyName: $('key-name').value,
      limit: Number($('limit').value), days: Number($('days').value),
    });
    $('key').value = '';
    await invoke('start');
  } catch (failure) {
    error.textContent = String(failure);
    error.hidden = false;
    button.disabled = false;
    button.textContent = 'Set up access and open my work';
  }
});

render().catch((error) => { document.body.textContent = String(error); });
