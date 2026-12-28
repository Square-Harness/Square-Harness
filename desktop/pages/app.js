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

const PROVIDER_NAMES = { deepinfra: 'DeepInfra', openrouter: 'OpenRouter' };
const PRIVACY = {
  deepinfra: 'Square Harness uses the DeepSeek model through DeepInfra. Your questions and the sources you attach are sent to DeepInfra.',
  openrouter: 'Square Harness uses the DeepSeek model through OpenRouter, which forwards your questions and the sources you attach only to providers that keep no data (zero data retention).',
};
const RESEARCH = ' Research also looks up arXiv, zbMATH and similar sources, unless you ask it not to.';

function accessText(state) {
  const token = state.token;
  const name = PROVIDER_NAMES[state.provider] || 'the provider';
  switch (state.access) {
    case 'ok': return token && token.expires_at ? `API access through ${name} is set up until ${formatDate(token.expires_at)}.`
      : `API access through ${name} is set up.`;
    case 'expiring': return `API access through ${name} expires on ${formatDate(token.expires_at)}. Renew it soon from Workspace → Renew API Access….`;
    case 'expired': return `API access through ${name} expired on ${formatDate(token.expires_at)}.`;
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
    $('access-summary').textContent = state.access === 'none' ? 'Set up model access' : 'Renew or change model access';
    chooseProvider(state.provider || 'deepinfra');
    $('open-work').textContent = usable ? 'Open my work' : 'Open my work without the model';
    $('open-work').classList.toggle('primary', usable);
    $('open-work-note').textContent = usable ? '' :
      'Your saved conversations, proofs and reports stay readable. New questions to the model will fail until access is set up.';
    if (!usable) (state.provider === 'openrouter' ? $('or-key') : $('key')).focus();
  }
}

function chooseProvider(provider) {
  for (const input of document.querySelectorAll('input[name="provider"]')) input.checked = input.value === provider;
  for (const part of document.querySelectorAll('[data-provider]')) part.hidden = part.dataset.provider !== provider;
  $('access-privacy').textContent = PRIVACY[provider] + RESEARCH;
}

for (const input of document.querySelectorAll('input[name="provider"]')) {
  input.addEventListener('change', () => chooseProvider(input.value));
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
$('open-work').addEventListener('click', (e) => guarded(e.target, () => invoke('start')));
$('restart').addEventListener('click', (e) => guarded(e.target, () => invoke('start')));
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

// An OpenRouter key without a credit limit or an expiry is saved only after the user has seen why
// that is riskier and submitted again ("Save anyway").
let openRouterConfirmed = false;
function resetOpenRouterWarnings() {
  openRouterConfirmed = false;
  $('or-warnings').hidden = true;
  $('or-save').textContent = 'Save the key and open my work';
}
$('or-key').addEventListener('input', resetOpenRouterWarnings);

$('openrouter-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('or-save');
  const error = $('or-error');
  error.hidden = true;
  button.disabled = true;
  button.textContent = 'Checking the key with OpenRouter…';
  try {
    const result = await invoke('save_openrouter_key', { key: $('or-key').value, confirm: openRouterConfirmed });
    if (!result.saved) {
      const list = $('or-warnings');
      list.replaceChildren(...result.warnings.concat('Set them in OpenRouter → Settings → API Keys, or save the key anyway.')
        .map((text) => Object.assign(document.createElement('li'), { textContent: text })));
      list.hidden = false;
      openRouterConfirmed = true;
      button.disabled = false;
      button.textContent = 'Save anyway and open my work';
      return;
    }
    $('or-key').value = '';
    await invoke('start');
  } catch (failure) {
    error.textContent = String(failure);
    error.hidden = false;
    button.disabled = false;
    resetOpenRouterWarnings();
  }
});

render().catch((error) => { document.body.textContent = String(error); });
