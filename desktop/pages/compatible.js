// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The launcher retains credentials. After discovery this page refers only to
// a connection ID, public endpoint metadata and the user's model selection.
let trial;
function leaveCompatible() {
  $('endpoint-key').value = '';
  if (trial) invoke('cancel_compatible').catch(error => message('error', error));
  trial = null;
}

function showCompatible() {
  const { active, profiles } = state.compatible;
  $('profiles').replaceChildren(
    ...profiles.map(({profile: p}) => new Option([p.label, p.model, p.base_url].join(' · '), p.profile_id)),
    new Option('Connect a new endpoint…', ''),
  );
  $('profiles').value = active || '';
  $('endpoint-storage').replaceChildren(...Array.from($('key-storage').options, o => new Option(o.text, o.value)));
  showConnection();
}

function selectedConnection() {
  return state.compatible.profiles.find(e => e.profile.profile_id === $('profiles').value);
}

function showConnection() {
  message('error', '');
  const entry = selectedConnection();
  $('profile-picker').hidden = !state.compatible.profiles.length;
  $('endpoint').hidden = !!entry;
  $('endpoint').reset();
  updateDestination();
  describeStorage(true);
  $('probe').hidden = $('probe-result').hidden = $('use-profile').hidden = true;
  $('profile-info').hidden = !entry;
  if (entry) {
    displayProfile(entry.profile, entry.storage);
    showResults(entry.profile.capabilities);
  }
}

function displayProfile(p, storage) {
  $('profile-info').hidden = false;
  $('profile-name').textContent = p.label;
  $('profile-destination').textContent = p.base_url;
  $('profile-description').textContent = trial ? 'Choose a model to test.' :
    [p.model, p.no_key ? 'No key · Commands: ask first · Until quit' : describeAccount({storage})].join(' · ');
  $('change-model').hidden = $('forget-profile').hidden = !!trial;
  $('cancel-test').hidden = !trial;
  $('consent').textContent = 'Opening with this connection lets ' + p.base_url
    + ' receive existing conversation history, selected files and tool output when you use Square.';
  if (p.no_key || storage === 'session') {
    $('consent').textContent += ' This connection expires on quit. Finish running tasks first. Paused tasks on this connection cannot resume after you quit.';
  }
}

function showResults(report) {
  const labels = {
    chat: 'Chat', stream: 'Streaming with usage', routing: 'Routing',
    tools: 'Tool round trip', required: 'Required tool choice', named: 'Named tool choice',
  };
  $('probe-checks').replaceChildren(...Object.entries(labels).map(([field, label]) => {
    const chip = document.createElement('span');
    const result = report[field];
    chip.classList.toggle('passed', result === true);
    chip.textContent = label + ' · ' + (result === true ? 'Passed' : result === false ? 'Failed' : 'Unknown');
    return chip;
  }));
  const ready = ['chat', 'stream', 'routing', 'tools'].every(k => report[k] === true);
  $('probe-result').hidden = false;
  $('probe-note').textContent = !ready
    ? 'Square needs chat, streaming with usage, routing and tools. Retry the test or choose another model.'
    : report.required && report.named ? 'Ready for Square.' : 'Chat is available. Steps that need an unsupported tool choice are unavailable.';
  if (ready && report.steps === false) {
    $('probe-note').textContent += ' This context leaves room for one action per message. Work in a linked folder needs a larger one.';
  }
  $('use-profile').hidden = !ready;
}

function baseAddress() {
  const raw = $('base-url').value.trim();
  if (!/^https?:\/\/[^/?#\\@]+(?:\/[^?#\\]*)?$/i.test(raw)) return;
  let url;
  try { url = new URL(raw); } catch { return; }
  const local = ['localhost', '[::1]'].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (!local && url.protocol !== 'https:') return;
  return { base: url.href.replace(/\/+$/, ''), local };
}

function updateDestination() {
  message('error', '');
  const address = baseAddress();
  // Editing the destination always requires a fresh credential choice.
  $('endpoint-key').value = '';
  $('no-key').checked = false;
  $('local-option').hidden = !address?.local;
  updateAuth();
  $('destination').textContent = address
    ? 'Model list at ' + address.base + '/models · Messages at ' + address.base + '/chat/completions'
    : 'Include the API path. Use HTTPS or a local loopback URL. Omit credentials, query and fragment.';
}

function updateAuth() {
  $('endpoint-auth').hidden = $('no-key').checked;
  $('endpoint-key').required = !$('no-key').checked;
  $('endpoint-key').value = '';
  $('local-note').hidden = !$('no-key').checked;
}

function chooseLimits() {
  const id = $('endpoint-model').value.trim();
  const model = trial.models.find(item => item.id === id);
  const known = id && id === trial.profile.model ? trial.profile : model;
  $('context').value = known?.context || '';
  $('output').value = known?.output || '';
}

function discover(request) {
  return run(async () => {
    trial = await invoke('discover_compatible', request);
    const {profile, models, warning} = trial;
    $('endpoint').hidden = $('profile-picker').hidden = true;
    $('probe-result').hidden = $('use-profile').hidden = true;
    displayProfile(profile, selectedConnection()?.storage ?? $('endpoint-storage').value);
    $('model-list').replaceChildren(...models.map(({id}) => new Option(id, id)));
    $('endpoint-model').value = profile.model;
    $('model-hint').textContent = warning || models.length + ' listed. You can also enter an unlisted model ID.';
    chooseLimits();
    $('probe').hidden = false;
    $('probe').scrollIntoView({block: 'nearest'});
  }, 'Checking model discovery…');
}

$('profiles').onchange = showConnection;
$('base-url').oninput = updateDestination;
$('no-key').onchange = updateAuth;
$('endpoint-storage').onchange = () => describeStorage(true);
$('endpoint').onsubmit = event => {
  event.preventDefault();
  const address = baseAddress();
  if (!address) return message('error', 'Check the base URL before connecting.');
  const noKey = $('no-key').checked;
  const key = noKey ? null : $('endpoint-key').value.trim();
  $('endpoint-key').value = '';
  discover({endpoint: {
    label: $('endpoint-name').value.trim(), base_url: address.base, key, no_key: noKey,
    storage: $('endpoint-storage').value,
  }});
};
$('change-model').onclick = () => discover({profileId: $('profiles').value});
$('forget-profile').onclick = () => run(async () => {
  await invoke('forget_compatible', {profileId: $('profiles').value});
  await refreshAccess();
});
$('cancel-test').onclick = () => run(async () => {
  await invoke('cancel_compatible');
  trial = null;
  showConnection();
});
$('endpoint-model').oninput = chooseLimits;
$('probe').oninput = () => { $('probe-result').hidden = $('use-profile').hidden = true; };
$('probe').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    $('probe-result').hidden = $('use-profile').hidden = true;
    $('cancel-test').disabled = false;
    const report = await invoke('probe_compatible', {
      profileId: trial.profile.profile_id, model: $('endpoint-model').value.trim(),
      context: $('context').valueAsNumber, output: $('output').valueAsNumber,
    });
    showResults(report);
    $('probe-result').scrollIntoView({block: 'nearest'});
  }, 'Testing the model with synthetic requests…');
};
$('open-profile').onclick = () => run(async () => {
  const p = trial ? trial.profile : selectedConnection().profile;
  await invoke('save_compatible', {
    profileId: p.profile_id, baseUrl: p.base_url, tested: !!trial,
    model: trial ? $('endpoint-model').value.trim() : p.model,
  });
  trial = null;
  await refreshAccess();
  await invoke('start');
}, 'Opening workspace…');
