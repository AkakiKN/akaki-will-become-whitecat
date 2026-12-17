(() => {
  'use strict';

  const state = {
    client: 'both', status: null, replays: [], selectedReplay: null,
    areas: [], analysis: null, history: [], recommendation: null
  };
  let listRequest = 0;
  let replayRangeLoading = false;
  let scanTimer;
  let analysisRequest = 0;
  let historyRequest = 0;
  const $ = (id) => document.getElementById(id);
  const checkedReplays = new Map();
  const replayProgress = new Map();
  const progressElements = new Map();
  const replayCheckboxes = new Map();
  const maxCheckedReplays = 1000;
  const replayPageSize = 300;
  let visibleReplayLimit = replayPageSize;
  let comparing = false;
  let importingManualReplays = false;
  const manualImports = [];
  let importRecommendations = [];
  let importRecommendationRequest = 0;
  let deletingAreaPreset = false;
  const selectedManualImports = new Set();
  let manualImportSequence = 0;
  let checkedRecommendation = null;
  const sessionInspectedIds = new Set();
  const stabilityPlays = new Map();
  let sessionRecommendation = null;
  let sessionRecommendationRequest = 0;
  let inspectedArea = null;
  let mapAimEvents = [];
  let mapAimSelection = null;
  let mapAimFilter = 'all';
  let showAllMapPaths = true;
  const el = {
    connection: $('connection'), libraryDescription: $('libraryDescription'), replayCount: $('replayCount'),
    listCount: $('listCount'), clientFolderLabel: $('clientFolderLabel'), folderState: $('folderState'),
    replayList: $('replayList'), searchInput: $('searchInput'), replayAgeRange: $('replayAgeRange'), replayAgeValue: $('replayAgeValue'), areaName: $('areaName'),
    areaWidth: $('areaWidth'), areaHeight: $('areaHeight'), areaRatio: $('areaRatio'), areaPreset: $('areaPreset'),
    saveAreaButton: $('saveAreaButton'), analyzePrompt: $('analyzePrompt'), analysisResults: $('analysisResults'),
    analysisTitle: $('analysisTitle'), confidenceTag: $('confidenceTag'), aimValue: $('aimValue'),
    aimCaption: $('aimCaption'), patternValue: $('patternValue'), patternCaption: $('patternCaption'), sampleCount: $('sampleCount'),
    aimDetailSub: $('aimDetailSub'), plotPoints: $('plotPoints'), plotNote: $('plotNote'),
    mapAimPoints: $('mapAimPoints'), mapAimCount: $('mapAimCount'), mapAimSubtitle: $('mapAimSubtitle'), mapAimNote: $('mapAimNote'),
    insightText: $('insightText'), suggestionTitle: $('suggestionTitle'),
    suggestionText: $('suggestionText'), historyList: $('historyList'), historyCount: $('historyCount'), toast: $('toast')
  };

  let toastTimer;
  const uiScaleStorageKey = 'orbit-ui-scale-v2';
  let uiScale = 1.0;
  function applyUiScale(value) {
    uiScale = Math.max(1.0, Math.min(1.7, Math.round(Number(value) * 10) / 10));
    document.documentElement.style.setProperty('--ui-scale', String(uiScale));
    document.documentElement.style.setProperty('--ui-inverse', String(1 / uiScale));
    const output = $('uiScaleValue');
    if (output) output.value = `${Math.round(uiScale * 100)}%`;
    const down = $('uiScaleDown'), up = $('uiScaleUp');
    if (down) down.disabled = uiScale <= 1.0;
    if (up) up.disabled = uiScale >= 1.7;
    try { localStorage.setItem(uiScaleStorageKey, String(uiScale)); } catch { /* storage may be disabled */ }
  }
  try {
    const savedScale = Number(localStorage.getItem(uiScaleStorageKey));
    if (Number.isFinite(savedScale) && savedScale >= 1.0 && savedScale <= 1.7) uiScale = savedScale;
  } catch { /* use the larger default */ }
  applyUiScale(uiScale);

  async function api(path, options = {}) {
    const response = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
    const type = response.headers.get('content-type') || '';
    const body = type.includes('application/json') ? await response.json() : await response.text();
    if (!response.ok) throw Object.assign(new Error((body && body.error) || `Request failed (${response.status})`), {code:body?.code});
    return body;
  }
  function showToast(message, error = false) {
    el.toast.textContent = message;
    el.toast.classList.toggle('error', error);
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 3200);
  }
  function setConnection(stateName, label) {
    el.connection.className = `connection ${stateName}`;
    const text = el.connection.querySelector('span');
    if (text) text.textContent = label;
  }
  function fmtNum(n, digits = 1) {
    const v = metricNumber(n);
    return Number.isFinite(v) ? v.toFixed(digits) : '—';
  }
  function metricNumber(value) {
    return value == null || value === '' ? NaN : Number(value);
  }
  function fmtDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
  }
  function getCurrentArea() {
    const width = Number(el.areaWidth.value), height = Number(el.areaHeight.value);
    return {
      id: el.areaPreset.value || undefined,
      name: el.areaName.value.trim() || 'Custom area', width, height, unit: 'mm'
    };
  }
  function updateAreaRatio() {
    const width = Number(el.areaWidth.value), height = Number(el.areaHeight.value);
    el.areaRatio.textContent = width > 0 && height > 0 ? `Ratio ${(width / height).toFixed(2)} : 1` : 'Enter your area';
    updateDeleteAreaPresetButton();
    renderAreaOverview();
    updateImportAreaStatus();
    updateBatchControls();
    try {
      localStorage.setItem('orbit-current-area', JSON.stringify({
        name:el.areaName.value, width:el.areaWidth.value, height:el.areaHeight.value,
      }));
    } catch { /* The browser may disable local storage. */ }
  }
  function areaText(area, fallback) {
    return area?.width > 0 && area?.height > 0 ? `${area.width} × ${area.height} mm` : fallback;
  }
  function renderAreaOverview() {
    const rec = sessionRecommendation?.recommendation;
    const currentArea = getCurrentArea();
    $('currentAreaReading').textContent = areaText(currentArea, 'Enter your area');
    $('replayAreaReading').textContent = areaText(inspectedArea, state.selectedReplay ? 'No area recorded' : 'Select a replay');
    $('suggestedAreaReading').textContent = areaText(rec?.suggestedArea, 'No suggestion yet');
    $('suggestedAreaDiagram').classList.toggle('hidden', !rec?.suggestedArea);
    const suggestionDetails = rec?.suggestedArea
      ? `${rec.status === 'trial' ? 'Trial size.' : 'Previously tested.'} ${rec.reason || ''}`
      : [rec?.message || 'Inspect replays to get a suggestion.', rec?.reason].filter(Boolean).join(' ');
    $('areaSuggestionDetails').textContent = [suggestionDetails, rec?.rotationHint?.message, rec?.rotationHint?.reason]
      .filter(Boolean).join(' ');
    const evidence = rec?.evidence;
    $('areaEvidenceCount').textContent = evidence
      ? [
          'Current inspection session',
          `${evidence.inspected.toLocaleString()} inspected`,
          `${evidence.eligible.toLocaleString()} meet the initial comparison checks`,
          evidence.needsReinspection ? `${evidence.needsReinspection.toLocaleString()} need reinspection` : '',
        ].filter(Boolean).join(' · ')
      : 'Current inspection session · 0 inspected';
    const diagrams = [
      ['currentAreaShape', currentArea],
      ['replayAreaShape', inspectedArea],
      ['suggestedAreaShape', rec?.suggestedArea],
    ];
    const valid = area => Number.isFinite(area?.width) && Number.isFinite(area?.height) &&
      area.width > 0 && area.height > 0;
    const areas = diagrams.map(([,area]) => area).filter(valid);
    // Fit every rectangle with the same pixels per millimetre.
    const scale = Math.min(144 / Math.max(1, ...areas.map(area => area.width)),
                           78 / Math.max(1, ...areas.map(area => area.height)));
    for (const [id, area] of diagrams) {
      const shape = $(id);
      shape.classList.toggle('hidden', !valid(area));
      if (!valid(area)) continue;
      shape.style.width = `${area.width * scale}px`;
      shape.style.height = `${area.height * scale}px`;
    }
    let change = '';
    if (valid(currentArea) && valid(rec?.suggestedArea)) {
      const width = Math.round((rec.suggestedArea.width - currentArea.width) * 100) / 100;
      const height = Math.round((rec.suggestedArea.height - currentArea.height) * 100) / 100;
      const adjustment = (delta, dimension) => delta
        ? `${delta > 0 ? 'Increase' : 'Decrease'} ${dimension} by ${Math.abs(delta)} mm`
        : `Keep ${dimension} the same`;
      change = width || height ? `${adjustment(width, 'width')}. ${adjustment(height, 'height')}.` : 'Matches your current area.';
    }
    $('tabletAreaChange').textContent = change;
  }
  function clientInfo() { return state.status?.clients?.[state.client] || {}; }
  function clientName(client = state.client) {
    return client === 'both' ? 'Both clients' : client === 'lazer' ? 'osu!lazer' : 'osu!stable';
  }
  function updateClientHeader() {
    el.clientFolderLabel.textContent = clientName();
    const combined = state.client === 'both';
    $('pathButton').classList.toggle('hidden', combined);
    $('stablePathButton').classList.toggle('hidden', !combined);
    $('lazerPathButton').classList.toggle('hidden', !combined);
    if (combined) {
      const clients = state.status?.clients;
      const installed = ['stable', 'lazer'].filter(client => clients?.[client]?.present);
      el.folderState.textContent = clients ? (installed.map(clientName).join(' · ') || 'No clients detected') : 'Looking for folders';
      el.folderState.title = installed.map(client => clients[client].root).join('\n');
      return;
    }
    const info = clientInfo();
    if (info.root) {
      const shortPath = info.root.length > 35 ? `…${info.root.slice(-32)}` : info.root;
      el.folderState.textContent = shortPath;
      el.folderState.title = info.root;
    } else if (info.present === false) {
      el.folderState.textContent = 'Client folder not found';
      el.folderState.title = '';
    } else {
      el.folderState.textContent = 'Looking for client folder';
      el.folderState.title = '';
    }
  }
  function escapeText(value) { return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch])); }

  let retryTimer;
  function scheduleReconnect() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(reconnect, 3000);
  }
  async function reconnect() {
    if (await loadStatus()) await Promise.all([loadReplays(), loadHistory(), loadAreas()]);
    else scheduleReconnect();
  }
  async function loadStatus() {
    try {
      state.status = await api('/api/status');
      setConnection('online', 'Local app connected');
      updateClientHeader();
      return true;
    } catch (error) {
      setConnection('offline', 'Start the local app to scan replays');
      el.libraryDescription.textContent = 'Waiting for the local app server';
      renderEmpty('Local server is not running', 'Start the Windows app, then rescan.');
      return false;
    }
  }
  const replaySnapshots = new Map();
  function applyResolvedReplayName(replay, response) {
    const map = response.beatmap;
    if (!map?.title) return;
    const metadata = {title:map.title, artist:map.artist || '', difficulty:map.difficulty || ''};
    const hash = response.replay?.beatmapHash;
    const matchesMap = row => row.path === replay.path || (hash && row.beatmapHash === hash);
    const changed = row => Object.keys(metadata).some(key => row[key] !== metadata[key]);
    if (!changed(replay)) return;
    const visibleMatchChanged = state.replays.some(row => matchesMap(row) && changed(row));
    for (const snapshot of replaySnapshots.values()) {
      for (const row of snapshot) {
        if (matchesMap(row)) Object.assign(row, metadata);
      }
    }
    Object.assign(replay, metadata);
    if (visibleMatchChanged) renderReplayList();
  }
  async function loadReplays({ keepSelection = true, background = false } = {}) {
    clearTimeout(retryTimer);
    clearTimeout(scanTimer);
    const request = ++listRequest;
    const client = state.client;
    const range = el.replayAgeRange.value;
    const since = Number(range) === 0 ? 0 : replayDateStart(Number(range), new Date());
    const snapshotKey = name => `${name}:${range}`;
    const clients = client === 'both' ? ['stable', 'lazer'] : [client];
    replayRangeLoading = !clients.every(name => replaySnapshots.has(snapshotKey(name)));
    if (!keepSelection) state.selectedReplay = null;
    if (!background && !clients.some(name => replaySnapshots.has(snapshotKey(name)))) {
      el.replayList.setAttribute('aria-busy', 'true');
      $('showMoreReplays').classList.add('hidden');
      updateBatchControls();
      el.replayList.innerHTML = '<div class="empty-state loading-state"><span class="spinner"></span><strong>Looking for replays</strong><small>Checking your osu! folders</small></div>';
    }
    const pending = new Set(clients);
    let failed = 0;
    let scanning = false;
    let renderOnFirstResult = !background;
    function showAvailable() {
      if (request !== listRequest) return false;
      const replays = clients.flatMap(name => replaySnapshots.get(snapshotKey(name)) || []);
      const changed = renderOnFirstResult || el.replayList.hasAttribute('aria-busy') || replays.length !== state.replays.length ||
        replays.some((row, i) => row.path !== state.replays[i].path || row.title !== state.replays[i].title ||
          row.artist !== state.replays[i].artist || row.difficulty !== state.replays[i].difficulty ||
          row.source !== state.replays[i].source || row.client !== state.replays[i].client ||
          row.playerName !== state.replays[i].playerName || row.modifiedAt !== state.replays[i].modifiedAt);
      renderOnFirstResult = false;
      state.replays = replays;
      refreshPlayerFilter();
      el.replayCount.textContent = String(state.replays.length);
      el.libraryDescription.textContent = state.replays.length
        ? (client === 'both' ? 'One library for osu!stable and osu!lazer' : `Showing ${clientName(client)} plays`)
        : 'No replay files found in the selected folders yet.';
      updateClientHeader();
      el.replayList.removeAttribute('aria-busy');
      updateBatchControls();
      if (changed) renderReplayList();
      if (pending.size || scanning || failed) {
        el.libraryDescription.textContent = pending.size ? `Loading ${[...pending].map(clientName).join(' and ')}…` :
          failed ? 'A replay folder took too long to respond. Retrying…' : 'Looking up replay and map names…';
        if (!state.replays.length) renderEmpty('Scanning local replays', 'The list will update as the app finds them.');
      }
    }
    if (clients.some(name => replaySnapshots.has(snapshotKey(name)))) showAvailable();
    await Promise.all(clients.map(async name => {
      try {
        const data = await api(`/api/replays?client=${name}&since=${since}`, {signal:AbortSignal.timeout(25000)});
        if (request !== listRequest) return;
        replaySnapshots.set(snapshotKey(name), Array.isArray(data) ? data : data.replays || []);
        scanning ||= Boolean(data.scanning);
        setConnection('online', 'Local app connected');
      } catch {
        failed++;
      } finally {
        pending.delete(name);
        showAvailable();
      }
    }));
    if (request !== listRequest) return false;
    replayRangeLoading = !clients.every(name => replaySnapshots.has(snapshotKey(name)));
    updateBatchControls();
    if (scanning || failed) scanTimer = setTimeout(() => void loadReplays({background:true}), 7000);
    return failed < clients.length;
  }
  function renderEmpty(title, message) {
    el.replayList.innerHTML = `<div class="empty-state"><strong>${escapeText(title)}</strong><small>${escapeText(message)}</small></div>`;
  }
  function replayTime(replay) {
    // Stable stores the time of the play in its replay filename as Windows FILETIME.
    const ticks = /^[a-f0-9]{32}-(\d{17,19})\.osr$/i.exec(replay.name || '')?.[1];
    if (ticks) return Number((BigInt(ticks) - 116444736000000000n) / 10000n);
    // Export names can preserve the play date even if the file was copied later.
    const exported = /\((\d{4}-\d{2}-\d{2})(?:_(\d{2})-(\d{2})(?:-(\d{2}))?)?\)/.exec(replay.name || '');
    const modified = Date.parse(replay.modifiedAt);
    if (exported?.[2]) return Date.parse(`${exported[1]}T${exported[2]}:${exported[3]}:${exported[4] || '00'}`);
    if (exported && new Date(modified).toLocaleDateString('sv-SE') !== exported[1]) return Date.parse(`${exported[1]}T00:00:00`);
    return modified;
  }
  function replayAgeHours(position) {
    // Keep the 30-day mark exact on the logarithmic slider.
    return position === 73 ? 30 * 24 : Math.pow(8760, (Math.min(100, position) - 1) / 99);
  }
  function replayDateStart(range, now) {
    if (typeof range === 'number') {
      if (range <= 0) return -Infinity;
      const hours = replayAgeHours(range);
      const unitHours = hours < 24 ? 1 : 24;
      return now.getTime() - Math.round(hours / unitHours) * unitHours * 60 * 60 * 1000;
    }
    if (range === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (range === 'hour') return now.getTime() - 60 * 60 * 1000;
    if (range === 'day') return now.getTime() - 24 * 60 * 60 * 1000;
    if (range === 'week') return now.getTime() - 7 * 24 * 60 * 60 * 1000;
    if (range === 'month') return now.getTime() - 30 * 24 * 60 * 60 * 1000;
    return -Infinity;
  }
  function replayAgeLabel(value) {
    const position = Number(value);
    if (position <= 0) return 'Any date';
    const hours = replayAgeHours(position);
    if (hours < 24) {
      const count = Math.max(1, Math.round(hours));
      return `Last ${count} hour${count === 1 ? '' : 's'}`;
    }
    const days = Math.min(365, Math.max(1, Math.round(hours / 24)));
    return `Last ${days} day${days === 1 ? '' : 's'}`;
  }
  function matchingReplays() {
    const query = el.searchInput.value.trim().toLowerCase();
    const source = document.querySelector('input[name="replaySource"]:checked').value;
    const playerFilter = $('replayPlayerFilter')?.value || 'all';
    const now = new Date();
    const range = Number(el.replayAgeRange.value);
    const start = replayDateStart(range, now);
    const matches = state.replays.map(replay => ({replay, time: replayTime(replay)}))
      .filter(({replay, time}) => (source === 'both' || replay.source === source) &&
        (playerFilter === 'all' || replayPlayerKey(replay) === playerFilter) &&
        (range === 0 || (time >= start && time <= now.getTime())) &&
        [replay.title, replay.artist, replay.difficulty, replay.name, replay.date, replay.playerName, clientName(replay.client)].join(' ').toLowerCase().includes(query))
      .sort((a, b) => (b.time || 0) - (a.time || 0));
    return matches;
  }
  function replayPlayerKey(replay) {
    const name = String(replay.playerName || '').trim().toLocaleLowerCase();
    return name && name !== 'unknown player' ? `player:${name}` : '__unknown__';
  }
  function refreshPlayerFilter() {
    const select = $('replayPlayerFilter');
    if (!select) return;
    const previous = select.selectedOptions[0];
    const players = new Map();
    for (const row of state.replays) {
      const key = replayPlayerKey(row);
      if (!players.has(key)) players.set(key, key === '__unknown__' ? 'Unknown player' : row.playerName.trim());
    }
    if (previous?.value && previous.value !== 'all' && !players.has(previous.value)) {
      players.set(previous.value, previous.text);
    }
    select.replaceChildren(new Option('All players', 'all'));
    const names = [...players.entries()].sort((a, b) => a[1].localeCompare(b[1], undefined, {sensitivity:'base'}));
    for (const [key, name] of names) select.add(new Option(name, key));
    if (previous?.value) select.value = previous.value;
  }
  function renderReplayList() {
    if (el.replayList.hasAttribute('aria-busy')) return;
    const items = matchingReplays();
    progressElements.clear();
    replayCheckboxes.clear();
    el.listCount.textContent = String(items.length);
    $('showMoreReplays').classList.toggle('hidden', items.length <= visibleReplayLimit);
    if (!items.length) {
      renderEmpty(state.replays.length ? 'No matching plays' : 'No replay files found',
        state.replays.length ? 'Try Both, a wider date range, or a different search.' : 'Play a map or export a replay, then rescan this folder.');
      return;
    }
    const fragment = document.createDocumentFragment();
    items.slice(0, visibleReplayLimit).forEach(({replay, time}, index) => {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'replay-row' + (state.selectedReplay?.path === replay.path ? ' selected' : '');
      row.setAttribute('aria-pressed', String(state.selectedReplay?.path === replay.path));
      row.setAttribute('aria-label', `Analyze ${replay.title || replay.name || 'replay'} ${replay.difficulty || ''}`);
      const tint = ['','tint-blue','tint-green','tint-gold'][index % 4];
      const title = replay.title || replay.name || 'Untitled map';
      const sourceLabel = {score:'Local score', saved:'Saved export'}[replay.source];
      const artist = [replay.playerName ? `Player: ${replay.playerName}` : 'Player unknown', replay.artist, Number.isFinite(time) ? fmtDate(new Date(time)) : replay.date, clientName(replay.client), sourceLabel].filter(Boolean).join(' · ');
      row.innerHTML = `<span class="map-thumb ${tint}"><b>${escapeText((title.trim()[0] || '♪').toUpperCase())}</b></span><span class="replay-meta"><span class="replay-title">${escapeText(title)}</span><span class="replay-artist">${escapeText(artist)}</span><span class="replay-difficulty">${escapeText(replay.difficulty || 'Difficulty unavailable')}</span></span><span class="replay-selected-mark" aria-hidden="true">✓</span>`;
      row.addEventListener('click', () => selectReplay(replay, row));
      const progress = document.createElement('span');
      progress.className = 'replay-inspect-state hidden';
      progress.innerHTML = '<progress max="1" aria-label="Replay inspection"></progress><span></span>';
      row.querySelector('.replay-meta').append(progress);
      progressElements.set(replay.path, progress);
      showReplayProgress(replay.path);
      const wrapper = document.createElement('div');
      wrapper.className = 'replay-choice';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'replay-batch-check';
      check.setAttribute('aria-label', `Include ${title} ${replay.difficulty || ''} in comparison`);
      check.checked = checkedReplays.has(replay.path);
      check.disabled = comparing;
      replayCheckboxes.set(replay.path, check);
      check.addEventListener('change', () => {
        if (check.checked && checkedReplays.size >= maxCheckedReplays) {
          check.checked = false;
          showToast(`Compare up to ${maxCheckedReplays.toLocaleString()} replays at a time.`, true);
          return;
        }
        if (check.checked) checkedReplays.set(replay.path, replay);
        else checkedReplays.delete(replay.path);
        checkedRecommendation = null;
        renderRecommendation();
        updateBatchControls();
      });
      wrapper.append(check, row);
      fragment.appendChild(wrapper);
    });
    el.replayList.replaceChildren(fragment);
  }
  function showReplayProgress(path) {
    const el = progressElements.get(path);
    if (!el) return;
    const state = replayProgress.get(path);
    el.classList.toggle('hidden', !state);
    if (!state) return;
    const bar = el.querySelector('progress');
    if (state.value === null) bar.removeAttribute('value');
    else bar.value = state.value;
    el.querySelector('span').textContent = state.text;
  }
  function setReplayProgress(path, text, value) {
    replayProgress.set(path, {text, value});
    showReplayProgress(path);
  }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  function inspectionArea() {
    const area = getCurrentArea();
    return [area.width, area.height].every(value => Number.isFinite(value) && value > 0 && value <= 1000) ? area : null;
  }
  async function inspectReplay(replay, area, options = {}) {
    const started = Date.now();
    while (true) {
      try {
        if (replay.file && typeof replay.file.arrayBuffer === 'function') {
          const params = new URLSearchParams({
            name:replay.file.name, areaName:area.name || 'Custom area', width:String(area.width), height:String(area.height),
            areaId:area.id || '', client:replay.client || $('importClient').value, deferMap:'true',
            summaryOnly:String(options.summaryOnly === true), viewOnly:String(options.viewOnly === true),
          });
          return await api(`/api/import/analyze?${params}`, {
            method:'POST', headers:{'Content-Type':'application/octet-stream'}, body:replay.file, signal:AbortSignal.timeout(70000),
          });
        }
        const response = await api('/api/analyze', {
          method:'POST', signal:AbortSignal.timeout(20000),
          body:JSON.stringify({replayPath:replay.path, area, deferMap:true, summaryOnly:options.summaryOnly === true}),
        });
        applyResolvedReplayName(replay, response);
        if (response.history?.id) {
          sessionRecommendationRequest++;
          sessionInspectedIds.add(response.history.id);
          stabilityPlays.set(response.history.id, {
            summary:response.summary,
            replay:response.replay,
            area:response.history.area,
            title:response.beatmap?.title || replay.title || replay.name,
          });
          if (!$('stabilityView').classList.contains('hidden')) renderStability();
          sessionRecommendation = null;
        }
        return response;
      } catch (error) {
        if (error.code !== 'MAP_SCAN_PENDING' || !options.keepWaiting?.()) throw error;
        const seconds = Math.round((Date.now() - started) / 1000);
        if (seconds >= 60) throw new Error('The map scan is still running. Inspect this play again after the map name appears.');
        options.onWait?.(seconds);
        await pause(2500);
      }
    }
  }
  function hasUnselectedReplayInRange() {
    if (checkedReplays.size >= maxCheckedReplays) return false;
    const query = el.searchInput.value.trim().toLowerCase();
    const source = document.querySelector('input[name="replaySource"]:checked').value;
    const playerFilter = $('replayPlayerFilter')?.value || 'all';
    const now = new Date().getTime();
    const range = Number(el.replayAgeRange.value);
    const start = replayDateStart(range, new Date(now));
    return state.replays.some(replay => {
      if (checkedReplays.has(replay.path) || (source !== 'both' && replay.source !== source)) return false;
      if (playerFilter !== 'all' && replayPlayerKey(replay) !== playerFilter) return false;
      const time = replayTime(replay);
      if (range !== 0 && !(time >= start && time <= now)) return false;
      if (!query) return true;
      return [replay.title, replay.artist, replay.difficulty, replay.name, replay.date, replay.playerName, clientName(replay.client)]
        .join(' ').toLowerCase().includes(query);
    });
  }
  function updateBatchControls(message) {
    const count = checkedReplays.size;
    const area = inspectionArea();
    const range = el.replayAgeRange.value;
    const clients = state.client === 'both' ? ['stable', 'lazer'] : [state.client];
    const rangeLoaded = clients.every(name => replaySnapshots.has(`${name}:${range}`));
    $('compareReplays').disabled = comparing || count === 0 || !area;
    $('clearCheckedReplays').disabled = comparing || count === 0;
    $('inspectionAreaStatus').textContent = area
      ? `Selected area: ${area.name} · ${area.width} × ${area.height} mm`
      : 'Choose a saved area or enter its width and height in Tablet area.';
    $('selectReplaysInRange').disabled = comparing || !rangeLoaded || replayRangeLoading || el.replayList.hasAttribute('aria-busy') ||
      !hasUnselectedReplayInRange();
    if (comparing && !message) return;
    $('replayBatchStatus').textContent = message || (count
      ? `${count.toLocaleString()} checked. Selection persists across filters; the per-batch limit is 1,000.`
      : 'Select plays to compare. Selection persists across filters; the per-batch limit is 1,000.');
  }
  function checkReplaysInRange() {
    if (comparing) return;
    const matches = matchingReplays().filter(({replay}) => !checkedReplays.has(replay.path));
    const selected = matches.slice(0, Math.max(0, maxCheckedReplays - checkedReplays.size));
    for (const {replay} of selected) {
      checkedReplays.set(replay.path, replay);
      const checkbox = replayCheckboxes.get(replay.path);
      if (checkbox) checkbox.checked = true;
    }
    if (selected.length) checkedRecommendation = null;
    renderRecommendation();
    const remaining = matches.length - selected.length;
    const limit = remaining ? ` ${remaining.toLocaleString()} more matched. The comparison limit is ${maxCheckedReplays.toLocaleString()}.` : '';
    updateBatchControls(`${selected.length.toLocaleString()} newly checked, ${checkedReplays.size.toLocaleString()} total.${limit}`);
  }
  async function compareCheckedReplays() {
    if (comparing || !checkedReplays.size) return;
    const area = inspectionArea();
    if (!area) {
      updateBatchControls('Choose the area you used for these plays first.');
      el.areaWidth.focus();
      return;
    }
    const plays = [...checkedReplays.values()];
    sessionInspectedIds.clear();
    sessionRecommendationRequest++;
    sessionRecommendation = null;
    renderRecommendation();
    const ids = [];
    const failures = [];
    comparing = true;
    checkedRecommendation = null;
    const progress = $('replayBatchProgress');
    progress.max = plays.length;
    progress.value = 0;
    progress.classList.remove('hidden');
    for (const replay of plays) setReplayProgress(replay.path, 'Queued', 0);
    document.querySelectorAll('.replay-batch-check').forEach(check => {check.disabled = true;});
    let message;
    try {
      let waiting = [];
      let completed = 0;
      async function inspectOne(replay) {
        updateBatchControls(`${completed} of ${plays.length} processed · ${replay.title || replay.name}`);
        setReplayProgress(replay.path, 'Inspecting…', null);
        try {
          const result = await inspectReplay(replay, area, {summaryOnly:true});
          if (!Object.hasOwn(result.summary ?? {}, 'aimSpreadAlong')) {
            throw Object.assign(new Error('This replay service is running an older analyzer. Your replays are still checked. Retry once the updated preview is running.'), {
              code:'STABILITY_ANALYZER_OUTDATED',
            });
          }
          if (result.history?.id) ids.push(result.history.id);
          setReplayProgress(replay.path, 'Inspected · click to view', 1);
        } catch (error) {
          if (error.code === 'STABILITY_ANALYZER_OUTDATED') {
            setReplayProgress(replay.path, 'Waiting for updated analyzer', 0);
            throw error;
          }
          if (error.code === 'MAP_SCAN_PENDING') {
            waiting.push(replay);
            setReplayProgress(replay.path, 'Waiting for map scan…', null);
            return;
          }
          failures.push(replay.title || replay.name);
          setReplayProgress(replay.path, error.message, 0);
          if (error instanceof TypeError) throw error;
        }
        progress.value = ++completed;
      }
      for (const replay of plays) await inspectOne(replay);
      const deadline = Date.now() + 20000;
      while (waiting.length && Date.now() < deadline) {
        updateBatchControls(`${completed} of ${plays.length} processed · ${waiting.length} waiting for beatmaps`);
        await pause(2500);
        const retry = waiting;
        waiting = [];
        for (const replay of retry) await inspectOne(replay);
      }
      for (const replay of waiting) setReplayProgress(replay.path, 'Map scan still running. Inspect again after the map appears.', 0);
      const result = await api('/api/compare', {method:'POST', body:JSON.stringify({ids})});
      checkedRecommendation = result;
      sessionRecommendation = result;
      message = `${result.plays.toLocaleString()} unique plays analyzed.`;
      if (failures.length) message += ` Couldn’t analyze ${failures.length}. First: ${failures[0]}.`;
      if (waiting.length) message += ` ${waiting.length} need another inspection after beatmap lookup finishes.`;
      renderRecommendation();
      await loadHistory();
      $('suggestionPanel').scrollIntoView({block:'nearest'});
    } catch (error) {
      message = error instanceof TypeError ? 'The local app disconnected. Your selection is still checked. Try comparing again when it reconnects.' : error.message;
      if (error instanceof TypeError) scheduleReconnect();
    } finally {
      comparing = false;
      for (const replay of plays) {
        const status = replayProgress.get(replay.path);
        if (status?.value === null || status?.text === 'Queued') setReplayProgress(replay.path, 'Inspection paused. Try again.', 0);
      }
      document.querySelectorAll('.replay-batch-check').forEach(check => {check.disabled = false;});
      progress.classList.add('hidden');
      updateBatchControls(message);
    }
  }
  function renderManualImports() {
    const list = $('importFileList');
    if (!list) return;
    $('importCount').textContent = String(manualImports.length);
    updateImportAreaStatus();
    list.replaceChildren();
    if (!manualImports.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<strong>No files selected</strong><small>Use “Choose .osr files” to add replays to this queue.</small>';
      list.appendChild(empty);
    } else {
      const fragment = document.createDocumentFragment();
      for (const item of manualImports) {
        const row = document.createElement('div');
        row.className = 'import-replay-item';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'import-replay-check';
        check.setAttribute('aria-label', `Select ${item.file.name} for inspection`);
        check.dataset.importId = item.id;
        check.checked = selectedManualImports.has(item.id);
        check.disabled = importingManualReplays;
        const copy = document.createElement('span');
        copy.className = 'import-replay-copy';
        const title = document.createElement('strong');
        title.className = 'import-replay-name';
        title.textContent = item.title || item.file.name;
        const detail = document.createElement('small');
        detail.className = 'import-replay-status';
        const size = item.file.size < 1024 * 1024
          ? `${Math.max(1, Math.round(item.file.size / 1024))} KB`
          : `${(item.file.size / (1024 * 1024)).toFixed(1)} MB`;
        detail.textContent = `${size}${item.playerName ? ` · ${item.playerName}` : ''} · ${item.status}`;
        copy.append(title, detail);
        const view = document.createElement('button');
        view.type = 'button';
        view.className = 'import-view-aim';
        view.dataset.importId = item.id;
        view.textContent = 'View aim';
        view.disabled = importingManualReplays || !item.inspected;
        view.setAttribute('aria-label', `View aim trajectory for ${item.file.name}`);
        row.append(check, copy, view);
        fragment.appendChild(row);
      }
      list.appendChild(fragment);
    }
    const selected = manualImports.filter(item => selectedManualImports.has(item.id)).length;
    $('inspectImported').disabled = importingManualReplays || selected === 0;
    $('chooseImportFiles').disabled = importingManualReplays;
    $('importClient').disabled = importingManualReplays;
    $('clearImportQueue').disabled = importingManualReplays || manualImports.length === 0;
    $('importSelectAll').disabled = importingManualReplays || manualImports.length === 0;
    $('importClearSelection').disabled = importingManualReplays || selected === 0;
    $('importProgress').classList.toggle('hidden', !importingManualReplays);
    if (importingManualReplays) $('importProgress').max = Math.max(1, Math.min(maxCheckedReplays, selected));
  }
  function renderImportRecommendation() {
    const select = $('importPlayerSelect');
    const result = $('importRecommendationResult');
    const player = importRecommendations.find(item => item.playerName === select.value);
    $('deleteImportProfile').disabled = !player || importingManualReplays;
    if (!player) {
      result.textContent = importRecommendations.length ? 'Choose a player to see their imported-play area analysis.' : 'No imported replay analysis is available yet.';
      return;
    }
    const recommendation = player.recommendation || {};
    const rotationHint = recommendation.rotationHint?.status === 'side-bias'
      ? `${recommendation.rotationHint.message} ${recommendation.rotationHint.reason}` : '';
    result.textContent = [
      `${player.playerName} · ${player.replayCount || 0} imported plays`,
      recommendation.message,
      recommendation.reason,
      rotationHint,
    ].filter(Boolean).join(' — ');
  }
  async function loadImportRecommendations() {
    const request = ++importRecommendationRequest;
    const select = $('importPlayerSelect');
    const status = $('importRecommendationStatus');
    const previous = select.value;
    status.textContent = 'Loading recommendations from imported replays…';
    $('loadImportRecommendations').disabled = true;
    try {
      const data = await api('/api/import/recommendations');
      if (request !== importRecommendationRequest) return false;
      importRecommendations = Array.isArray(data.players) ? data.players : [];
      select.replaceChildren(new Option(importRecommendations.length ? 'Choose a player…' : 'No imported players yet', ''));
      for (const player of importRecommendations) select.add(new Option(`${player.playerName} · ${player.replayCount} plays`, player.playerName));
      select.disabled = importRecommendations.length === 0;
      if (importRecommendations.some(player => player.playerName === previous)) select.value = previous;
      else if (importRecommendations.length === 1) select.value = importRecommendations[0].playerName;
      status.textContent = `${importRecommendations.length} player group${importRecommendations.length === 1 ? '' : 's'} from imported replays. These results are kept separate from your regular replay history.`;
      renderImportRecommendation();
      return true;
    } catch (error) {
      if (request === importRecommendationRequest) status.textContent = error.message || 'Could not load imported-play recommendations.';
      return false;
    } finally {
      if (request === importRecommendationRequest) $('loadImportRecommendations').disabled = false;
    }
  }
  async function deleteImportProfile() {
    if (importingManualReplays) return;
    const playerName = $('importPlayerSelect').value;
    const player = importRecommendations.find(item => item.playerName === playerName);
    if (!player) return;
    const count = Number(player.replayCount) || 0;
    if (!window.confirm(`Delete ${playerName}'s imported profile and its ${count} replay analyses and area recommendation? This cannot be undone. Local replay history will stay.`)) return;
    const button = $('deleteImportProfile');
    button.disabled = true;
    $('importRecommendationStatus').textContent = `Deleting ${playerName}'s imported profile…`;
    try {
      const response = await api('/api/import/profile/delete', {method:'POST', body:JSON.stringify({playerName})});
      await loadImportRecommendations();
      $('importRecommendationStatus').textContent = `Deleted ${response.deleted} imported replay analyses for ${playerName}.`;
    } catch (error) {
      $('importRecommendationStatus').textContent = error.message || 'Could not delete the imported player profile.';
    } finally { button.disabled = false; renderImportRecommendation(); }
  }
  function updateImportAreaStatus() {
    const status = $('importAreaStatus');
    if (!status) return;
    const area = inspectionArea();
    status.textContent = area
      ? `Selected tablet area: ${area.name} · ${area.width} × ${area.height} mm`
      : 'Choose your tablet area in the Tablet areas tab before inspecting.';
  }
  function addManualImports(files) {
    let added = 0;
    for (const file of files) {
      if (!/\.osr$/i.test(file.name)) continue;
      const id = `manual-${Date.now()}-${manualImportSequence++}`;
      manualImports.push({id, file, title:file.name, status:'Ready'});
      selectedManualImports.add(id);
      added++;
    }
    renderManualImports();
    $('importStatus').textContent = added
      ? `${added} replay${added === 1 ? '' : 's'} added. Choose a tablet area, then inspect selected files.`
      : 'No new .osr files were added. Choose osu! replay files ending in .osr.';
  }
  async function inspectManualImports() {
    if (importingManualReplays) return;
    const area = inspectionArea();
    if (!area) {
      $('importStatus').textContent = 'Choose or enter your tablet area before inspecting replays.';
      showWorkspaceView('areas');
      showToast('Choose your tablet area, then return to Import replays.', true);
      return;
    }
    const chosen = manualImports.filter(item => selectedManualImports.has(item.id));
    const selected = chosen.slice(0, maxCheckedReplays);
    if (!selected.length) return;
    const importClient = $('importClient').value;
    importingManualReplays = true;
    const progress = $('importProgress');
    progress.max = selected.length;
    progress.value = 0;
    progress.classList.remove('hidden');
    const fileFailures = [];
    const failedItemIds = new Set();
    renderManualImports();
    renderImportRecommendation();
    let completed = 0;
    for (const item of selected) {
      item.status = 'Inspecting…';
      renderManualImports();
      $('importStatus').textContent = `${completed} of ${selected.length} inspected · ${item.file.name}`;
      try {
        const replay = {file:item.file, name:item.file.name, path:item.id, title:item.title, client:importClient};
        const response = await inspectReplay(replay, area, {
          summaryOnly:true,
          keepWaiting:() => importingManualReplays,
          onWait:seconds => { item.status = `Finding map · ${seconds}s`; renderManualImports(); },
        });
        item.client = importClient;
        item.area = area;
        item.playerName = response.replay?.playerName || item.playerName || 'Unknown player';
        const map = response.beatmap || {};
        item.title = [map.artist, map.title, map.difficulty ? `[${map.difficulty}]` : ''].filter(Boolean).join(' - ') || item.file.name;
        item.status = response.history?.areaUpdated ? 'Area updated' : response.history?.duplicate ? 'Already in history' : 'Inspected';
        item.inspected = true;
      } catch (error) {
        item.status = error.message || 'Could not inspect this replay';
        fileFailures.push(item.file.name);
        failedItemIds.add(item.id);
      }
      completed++;
      progress.value = completed;
      renderManualImports();
    }
    const refreshed = await loadImportRecommendations();
    for (const item of selected) if (!failedItemIds.has(item.id)) selectedManualImports.delete(item.id);
    importingManualReplays = false;
    renderManualImports();
    renderImportRecommendation();
    const notRun = chosen.length - selected.length;
    const failures = fileFailures.length ? ` ${fileFailures.length} need attention. First: ${fileFailures[0]}.` : '';
    const update = refreshed ? '' : ' Use Suggest from imports to reload the recommendations.';
    const queued = notRun ? ` ${notRun} remain queued for the next batch.` : '';
    $('importStatus').textContent = `${completed - fileFailures.length} of ${selected.length} selected replays inspected.${failures}${update}${queued}`;
  }
  async function viewImportedAim(id) {
    const item = manualImports.find(replay => replay.id === id);
    if (!item?.area || importingManualReplays) return;
    const request = ++analysisRequest;
    const replay = {file:item.file, name:item.file.name, path:item.id, title:item.title, client:item.client || $('importClient').value};
    item.status = 'Loading aim trajectory…';
    renderManualImports();
    showWorkspaceView('replays');
    el.analysisTitle.textContent = item.title || item.file.name;
    el.analysisResults.classList.add('hidden');
    el.analyzePrompt.classList.remove('hidden');
    el.analyzePrompt.querySelector('strong').textContent = 'Analyzing aim trajectory…';
    el.analyzePrompt.querySelector(':scope > span').textContent = 'Following cursor movement through the landing point.';
    try {
      const response = await inspectReplay(replay, item.area, {
        viewOnly:true,
        keepWaiting:() => request === analysisRequest,
        onWait:seconds => { item.status = `Finding map · ${seconds}s`; renderManualImports(); },
      });
      if (request !== analysisRequest) return;
      state.selectedReplay = replay;
      state.analysis = response.analysis || response;
      inspectedArea = response.history?.area ?? null;
      item.status = 'Aim preview loaded';
      renderAnalysis(state.analysis, response);
      renderAreaOverview();
      $('analysisPanel').scrollIntoView({block:'start'});
    } catch (error) {
      if (request !== analysisRequest) return;
      item.status = error.message || 'Could not inspect this replay';
      el.analyzePrompt.querySelector('strong').textContent = 'Aim trajectory could not be loaded';
      el.analyzePrompt.querySelector(':scope > span').textContent = item.status;
      showToast(item.status, true);
    } finally {
      renderManualImports();
    }
  }
  async function selectReplay(replay, row) {
    state.selectedReplay = replay;
    el.replayList.querySelectorAll('.replay-row').forEach(button => {
      const selected = button === row;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    await analyzeSelected();
  }
  async function analyzeSelected() {
    const replay = state.selectedReplay;
    if (!replay) { showToast('Choose a replay first.', true); return; }
    const request = ++analysisRequest;
    inspectedArea = null;
    renderAreaOverview();
    state.analysis = null;
    el.analysisResults.classList.add('hidden');
    el.analyzePrompt.classList.remove('hidden');
    el.analysisTitle.textContent = replay.title || 'Replay breakdown';
    const prompt = el.analyzePrompt.querySelector(':scope > span');
    const heading = el.analyzePrompt.querySelector('strong');
    el.confidenceTag.textContent = '';
    heading.textContent = 'Analyzing replay…';
    prompt.textContent = 'Matching the replay to its beatmap.';
    const area = inspectionArea();
    if (!area) {
      heading.textContent = 'Choose a tablet area first';
      prompt.textContent = 'Select a saved area or enter both dimensions in millimetres, then click the replay again.';
      el.areaWidth.focus();
      return;
    }
    if ($('analysisPanel').getBoundingClientRect().top > innerHeight) $('analysisPanel').scrollIntoView({ block: 'start' });
    try {
      setReplayProgress(replay.path, 'Inspecting…', null);
      const response = await inspectReplay(replay, area, {
        keepWaiting:() => request === analysisRequest,
        onWait:seconds => {
          setReplayProgress(replay.path, `Waiting for map scan · ${seconds}s`, null);
          heading.textContent = 'Searching installed beatmaps…';
          prompt.textContent = `${seconds}s elapsed. Analysis starts when the app finds the exact map version.`;
        },
      });
      setReplayProgress(replay.path, 'Inspected', 1);
      if (request !== analysisRequest) { checkedRecommendation = null; void loadHistory(); return; }
      state.analysis = response.analysis || response;
      inspectedArea = response.history?.area ?? null;
      renderAreaOverview();
      renderAnalysis(state.analysis, response);
      checkedRecommendation = null;
      await loadHistory();
      if (request !== analysisRequest) return;
      const historyMeta = response.history || {};
      const duplicate = Boolean(historyMeta.duplicate ?? response.duplicate);
      const areaUpdated = Boolean(historyMeta.areaUpdated ?? response.areaUpdated);
      if (duplicate && areaUpdated) showToast('Replay already analyzed. Its saved area metadata was updated.');
      else if (duplicate) showToast('Replay already analyzed. History keeps one entry per replay.');
      else if (historyMeta.recorded === false || response.recorded === false) showToast('Analysis complete. This play was not added to area comparison history.');
      else showToast(area ? 'Analysis complete. This play was added to area history.' : 'Analysis complete without tablet area metadata.');
    } catch (error) {
      if (request !== analysisRequest) return;
      setReplayProgress(replay.path, error.message, 0);
      state.analysis = null;
      el.analysisResults.classList.add('hidden'); el.analyzePrompt.classList.remove('hidden');
      el.analysisTitle.textContent = 'We couldn’t analyze this replay';
      el.confidenceTag.textContent = 'Needs attention'; el.confidenceTag.className = 'confidence-tag warn';
      el.confidenceTag.insertAdjacentHTML('afterbegin', '<i></i>');
      el.analyzePrompt.querySelector('strong').textContent = 'Replay analysis did not finish';
      const message = error instanceof TypeError ? 'The local app lost its connection. Select the replay again when the server reconnects.' : error.message;
      prompt.textContent = message;
      if (error instanceof TypeError) scheduleReconnect();
    }
  }
  function renderAnalysis(analysis, envelope = {}) {
    const summary = analysis?.summary || analysis?.metrics || analysis || {};
    const events = Array.isArray(analysis?.events) ? analysis.events : (Array.isArray(analysis?.notes) ? analysis.notes : []);
    const warnings = Array.isArray(analysis?.warnings) ? analysis.warnings : [];
    // The full event list now includes every target circle in the replay span;
    // `summary.circles` may still mean every circle on the entire beatmap.
    const targetCircles = events.length;
    const measuredEvents = events.filter(event => event?.aim?.trajectory?.status === 'measured');
    const summaryDirections = summary.aimDirectionCounts || summary.trajectoryCounts || {};
    const pickCount = (keys, fallback = 0) => {
      for (const key of keys) {
        const value = Number(summaryDirections[key] ?? summary[key]);
        if (Number.isFinite(value) && value >= 0) return value;
      }
      return fallback;
    };
    const eventCounts = {over:0, under:0, centered:0, missAim:0, uncertain:0};
    measuredEvents.forEach(event => { eventCounts[classifyTrajectory(event)]++; });
    const trajectorySamples = Math.max(0, Number(summary.trajectorySamples ?? measuredEvents.length) || 0);
    const over = pickCount(['overshoot','over','overaim','overaiming'], eventCounts.over);
    const under = pickCount(['undershoot','under','underaim','underaiming'], eventCounts.under);
    const centered = pickCount(['centered','center','onTarget'], eventCounts.centered);
    const missAim = pickCount(['lateral-miss','lateralMisses','lateralMiss','missAim'], eventCounts.missAim);
    const enteredTargets = Number.isFinite(Number(summary.enteredTargets))
      ? Math.max(0, Number(summary.enteredTargets))
      : measuredEvents.filter(event => event?.aim?.trajectory?.enteredCircle === true).length;
    const notEnteredTargets = Math.max(0, trajectorySamples - enteredTargets);
    const uncertain = Math.max(0, pickCount(['uncertain'], targetCircles - trajectorySamples));
    const errorRadii = trajectorySamples > 0 ? metricNumber(summary.meanAimErrorRadii) : NaN;
    const outcomes = [
      ['Overaiming', over], ['Undershooting', under], ['Centered', centered], ['Uncertain', uncertain],
    ].sort((a,b) => b[1] - a[1]);
    const pattern = !targetCircles || outcomes[0][1] === 0 ? 'Uncertain' :
      outcomes[0][1] === outcomes[1][1] ? 'Mixed' : outcomes[0][0];
    el.analysisTitle.textContent = [envelope.beatmap?.title, envelope.beatmap?.difficulty].filter(Boolean).join(' · ') || state.selectedReplay?.difficulty || state.selectedReplay?.title || 'Replay breakdown';
    el.aimValue.textContent = Number.isFinite(errorRadii) ? `${fmtNum(errorRadii, 2)}× radius` : '—';
    el.aimCaption.textContent = 'Mean distance from target center at cursor stop';
    el.patternValue.textContent = pattern;
    el.patternCaption.textContent = `Over ${over} · Under ${under} · Centered ${centered} · Entered ${enteredTargets} · No entry ${notEnteredTargets} · Side-offset flags ${missAim} · Uncertain ${uncertain}`;
    el.sampleCount.textContent = `${trajectorySamples} measured stops · ${targetCircles} target circles`;
    el.aimDetailSub.textContent = 'Over/under describes the stop along its approach. Side-offset misses are separate; a short stop before the circle is still an undershoot.';
    const confidence = trajectorySamples;
    el.confidenceTag.className = `confidence-tag ${confidence >= 100 ? 'good' : confidence >= 20 ? '' : 'warn'}`;
    el.confidenceTag.innerHTML = `<i></i>${confidence >= 100 ? 'Pattern forming' : confidence >= 20 ? 'Early read' : confidence ? 'Small sample' : 'No measured trajectories'}`;
    drawPlots(events);
    drawMapAimTrace(events, envelope.beatmap);
    const warning = warnings.filter(text => !/timing/i.test(text)).join(' ');
    const aimWords = pattern === 'Overaiming' ? 'The cursor passed the target and stopped beyond its center.' :
      pattern === 'Undershooting' ? 'The cursor stopped short of the target center.' :
      pattern === 'Centered' ? 'The cursor typically stopped near the target center.' :
      pattern === 'Mixed' ? 'The measured paths show mixed landing directions.' :
      'There were not enough unambiguous cursor stops to classify this play.';
    const circleEntryWords = notEnteredTargets
      ? `${notEnteredTargets} measured paths did not enter the hit circle; those stops still count as over, under, or centered from their along-approach position.` : '';
    el.insightText.textContent = [aimWords, circleEntryWords, 'Keypress timing only helps associate replay events with notes; it does not decide the aim class.', warning].filter(Boolean).join(' ');
    el.analyzePrompt.classList.add('hidden'); el.analysisResults.classList.remove('hidden');
  }
  function classifyTrajectory(event) {
    const aim = event?.aim || {};
    const trajectory = aim.trajectory || {};
    if (trajectory.status !== 'measured') return 'uncertain';
    const label = String(trajectory.aimClass ?? aim.aimClass ?? event?.trajectoryClass ?? '').toLowerCase().replace(/[_\s-]/g, '');
    if (['overshoot','over','overaim','overaiming'].includes(label)) return 'over';
    if (['undershoot','under','underaim','underaiming'].includes(label)) return 'under';
    if (['centered','center','ontarget'].includes(label)) return 'centered';
    return 'uncertain';
  }
  function drawMapAimTrace(events, beatmap = {}) {
    el.mapAimPoints.replaceChildren();
    mapAimEvents = [];
    mapAimSelection = null;
    showAllMapPaths = true;
    $('toggleAllAimPaths').disabled = true;
    $('mapSelectedNote').classList.add('hidden');
    const measured = events.filter(event => {
      const aim = event?.aim || {};
      return aim.trajectory?.status === 'measured' && Number.isFinite(aim.target?.x) &&
        Number.isFinite(aim.target?.y) && Number.isFinite(aim.stop?.x) && Number.isFinite(aim.stop?.y) &&
        classifyTrajectory(event) !== 'uncertain';
    });
    const drawn = measured.length > 500
      ? Array.from({length:500}, (_, index) => measured[Math.floor(index * measured.length / 500)])
      : measured;
    mapAimEvents = drawn;
    const outcomes = measured.reduce((counts, event) => {
      const kind = classifyTrajectory(event);
      counts[kind] = (counts[kind] || 0) + 1;
      if (event.aim.trajectory.lateralMiss === true) counts.sideMiss++;
      return counts;
    }, {over:0, under:0, centered:0, sideMiss:0});
    el.mapAimCount.textContent = `${measured.length.toLocaleString()} stops`;
    const mapName = [beatmap?.title, beatmap?.difficulty].filter(Boolean).join(' · ');
    el.mapAimSubtitle.textContent = mapName ? `${mapName} · recorded cursor motion through each target` : 'Recorded cursor motion through each target.';
    if (!measured.length) {
      el.mapAimNote.textContent = 'No measured cursor stops on this replay. Older click-only plays need reinspection.';
      return;
    }
    el.mapAimNote.textContent = `${measured.length.toLocaleString()} measured stops · ${outcomes.over} over · ${outcomes.under} under · ${outcomes.centered} centered · ${outcomes.sideMiss} side-offset misses.${measured.length > drawn.length ? ` Showing ${drawn.length} evenly sampled stops.` : ''}`;
    const namespace = 'http://www.w3.org/2000/svg';
    const make = (tag, attrs, label) => {
      const node = document.createElementNS(namespace, tag);
      Object.entries(attrs).forEach(([name, value]) => node.setAttribute(name, String(value)));
      if (label) {
        const title = document.createElementNS(namespace, 'title');
        title.textContent = label;
        node.appendChild(title);
      }
      return node;
    };
    const groupFragment = document.createDocumentFragment();
    drawn.forEach((event, index) => {
      const {aim} = event;
      const kind = classifyTrajectory(event);
      const missed = aim.trajectory.lateralMiss === true;
      const entered = aim.trajectory.enteredCircle === true;
      const target = aim.target, stop = aim.stop;
      const outcomeLabel = kind === 'over' ? 'Overshoot' : kind === 'under' ? 'Undershoot' : 'Centered';
      const circleNo = Number(event.objectIndex) + 1;
      const description = `Note ${circleNo}: ${outcomeLabel}${missed ? ', side-offset miss' : entered ? ', path entered circle' : ', stopped before circle entry'}`;
      const group = make('g', {class:`map-aim-point is-${kind}${missed ? ' map-trace-missed' : ''}`, 'data-aim-index':index, role:'button', tabindex:'0', 'aria-label':`${description}. Select to isolate this cursor path.`});
      const approach = Array.isArray(aim.cursorPath) ? aim.cursorPath : [];
      const landingTime = Number(aim.trajectory.landingTimeMs);
      const before = approach.filter(point => Number.isFinite(point.x) && Number.isFinite(point.y) && (!Number.isFinite(point.timeMs) || point.timeMs <= landingTime));
      const after = approach.filter(point => Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.timeMs) && point.timeMs >= landingTime);
      const tracePath = (points, endPoint, arrow = false) => {
        const coords = points.map(point => [point.x, point.y]);
        if (endPoint && (!coords.length || Math.hypot(coords.at(-1)[0] - endPoint.x, coords.at(-1)[1] - endPoint.y) > 0.1)) coords.push([endPoint.x, endPoint.y]);
        if (coords.length < 2) return;
        const d = coords.map(([x,y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
        group.appendChild(make('path', {d, class:`map-cursor-path ${arrow ? 'map-departure-path' : 'map-approach-path'}`, 'marker-end':'url(#cursorArrow)'}, arrow ? `${description}; cursor departs toward the next note` : `${description}; cursor approach`));
      };
      if (before.length) tracePath(before, stop, false);
      else group.appendChild(make('path', {d:`M${target.x} ${target.y}L${stop.x} ${stop.y}`, class:'map-cursor-path map-approach-path'}, `${description}; cursor approach`));
      if (after.length) tracePath([{x:stop.x,y:stop.y}, ...after], aim.exit, true);
      else if (aim.exit && Number.isFinite(aim.exit.x) && Number.isFinite(aim.exit.y)) tracePath([{x:stop.x,y:stop.y}], aim.exit, true);
      const radius = Number.isFinite(aim.target.radius) ? aim.target.radius : 12;
      group.appendChild(make('circle', {cx:target.x, cy:target.y, r:radius + 7, class:'map-target-approach'}, `Note ${circleNo} approach circle`));
      group.appendChild(make('circle', {cx:target.x, cy:target.y, r:radius, class:'map-target'}, `Note ${circleNo} hit circle`));
      group.appendChild(make('circle', {cx:target.x, cy:target.y, r:radius * 0.78, class:'map-target-inner'}, `Note ${circleNo} inner circle`));
      group.appendChild(make('circle', {cx:target.x, cy:target.y, r:radius * 0.13, class:'map-target-core'}, `Note ${circleNo} center`));
      group.appendChild(make('circle', {cx:target.x, cy:target.y, r:2.7, class:'map-target-overview'}, `Note ${circleNo} target marker`));
      const label = make('text', {x:target.x, y:target.y + radius * 0.34, class:'map-target-number', 'text-anchor':'middle'}, `Note ${circleNo}`);
      label.textContent = String(circleNo);
      group.appendChild(label);
      group.appendChild(make('circle', {cx:stop.x, cy:stop.y, r:7, class:`map-cursor-halo ${missed ? 'is-missed' : ''}`}, `Cursor stop, ${outcomeLabel.toLowerCase()}`));
      group.appendChild(make('circle', {cx:stop.x, cy:stop.y, r:2.2, class:'map-cursor-dot'}, `Cursor stop ${Number(aim.distanceRadii).toFixed(2)} circle radii from center`));
      groupFragment.appendChild(group);
    });
    el.mapAimPoints.append(groupFragment);
    $('toggleAllAimPaths').disabled = false;
    applyMapAimSelection();
  }
  function applyMapAimSelection() {
    $('mapAimSvg').closest('.map-aim-field').classList.toggle('show-all-traces', showAllMapPaths);
    const showAllButton = $('toggleAllAimPaths');
    showAllButton.textContent = showAllMapPaths ? 'Hide all paths' : 'Show all paths';
    showAllButton.setAttribute('aria-pressed', String(showAllMapPaths));
    el.mapAimPoints.querySelectorAll('.map-aim-point').forEach((group, index) => {
      const event = mapAimEvents[index];
      const kind = classifyTrajectory(event);
      const missed = event?.aim?.trajectory?.lateralMiss === true;
      const filterMatch = mapAimFilter === 'all' || (mapAimFilter === 'missed' ? missed : kind === mapAimFilter);
      const selected = mapAimSelection === null || mapAimSelection === index;
      group.classList.toggle('is-muted', !selected || !filterMatch);
      group.classList.toggle('is-filtered', !filterMatch);
      group.classList.toggle('is-selected', mapAimSelection === index);
    });
    const selected = mapAimSelection === null ? null : mapAimEvents[mapAimSelection];
    const card = $('mapSelectedNote');
    card.classList.toggle('hidden', !selected);
    if (selected) {
      const event = selected, aim = event.aim;
      const kind = classifyTrajectory(event);
      const label = kind === 'over' ? 'Overshoot' : kind === 'under' ? 'Undershoot' : 'Centered';
      $('mapSelectedNoteTitle').textContent = `Note ${Number(event.objectIndex) + 1} · ${label}`;
      const direction = kind === 'over' ? 'stopped long along its approach' : kind === 'under' ? 'stopped short along its approach' : 'stopped near the approach point';
      const entry = aim.trajectory.lateralMiss === true ? 'side-offset miss' : aim.trajectory.enteredCircle === true ? 'path entered the circle' : 'stopped before entering the circle';
      $('mapSelectedNoteDetails').textContent = `${Number(aim.distanceRadii).toFixed(2)} circle radii from center · ${direction} · ${entry} · stop (${Math.round(aim.stop.x)}, ${Math.round(aim.stop.y)})`;
    }
  }
  function drawPlots(events) {
    el.plotPoints.replaceChildren();
    const points = events.filter(event => {
      const aim = event?.aim || {};
      const hasAbsoluteStop = Number.isFinite(aim.stop?.x) && Number.isFinite(aim.stop?.y) &&
        Number.isFinite(aim.target?.x) && Number.isFinite(aim.target?.y);
      const hasRelativeStop = aim.trajectory?.status === 'measured' && classifyTrajectory(event) !== 'uncertain' &&
        [aim.dx, aim.dy, aim.distanceRadii].every(Number.isFinite);
      return (hasAbsoluteStop || hasRelativeStop) && Number.isFinite(aim.distanceRadii) && classifyTrajectory(event) !== 'uncertain';
    });
    const filtered = points.length > 300 ? Array.from({length:300}, (_,i) => points[Math.floor(i * points.length / 300)]) : points;
    const hasDepartures = filtered.some(event => Number.isFinite(event.aim?.exit?.x) && Number.isFinite(event.aim?.exit?.y) &&
      Number.isFinite(event.aim?.stop?.x) && Number.isFinite(event.aim?.stop?.y));
    const departureNote = hasDepartures ? ' Short segments show the next movement direction.' : '';
    const circleMissNote = filtered.some(event => event.aim?.trajectory?.lateralMiss === true)
      ? ' Amber outline means a side-offset miss; fill still shows over/under/centered.' : '';
    el.plotNote.textContent = points.length > 300 ? `300 measured stops sampled.${departureNote}${circleMissNote} One ring equals one circle radius.` :
      points.length ? `Dots mark classified cursor stops.${departureNote}${circleMissNote} One ring equals one circle radius.` :
      'No classified stop points. Older click-only analyses need reinspection.';
    filtered.forEach((event, i) => {
      const aim = event.aim;
      const hasAbsoluteStop = Number.isFinite(aim.stop?.x) && Number.isFinite(aim.stop?.y) &&
        Number.isFinite(aim.target?.x) && Number.isFinite(aim.target?.y);
      const dxValue = hasAbsoluteStop ? aim.stop.x - aim.target.x : aim.dx;
      const dyValue = hasAbsoluteStop ? aim.stop.y - aim.target.y : aim.dy;
      const distance = Number(aim.distanceRadii);
      const magnitude = Math.hypot(dxValue, dyValue) || 1;
      const dx = dxValue / magnitude * distance * 40;
      const dy = dyValue / magnitude * distance * 40;
      const fit = Math.min(1, 106 / (Math.abs(dx) || 1), 66 / (Math.abs(dy) || 1));
      const x = 110 + dx * fit;
      const y = 70 + dy * fit;
      const departure = aim.exit && aim.stop &&
        Number.isFinite(aim.exit.x) && Number.isFinite(aim.exit.y) &&
        Number.isFinite(aim.stop.x) && Number.isFinite(aim.stop.y)
        ? {x:aim.exit.x - aim.stop.x, y:aim.exit.y - aim.stop.y} : null;
      if (departure) {
        const departureLength = Math.hypot(departure.x, departure.y);
        if (departureLength > 0) {
          const segment = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          segment.setAttribute('x1', x);
          segment.setAttribute('y1', y);
          segment.setAttribute('x2', x + departure.x / departureLength * 14);
          segment.setAttribute('y2', y + departure.y / departureLength * 14);
          segment.setAttribute('class', 'trajectory-departure');
          el.plotPoints.appendChild(segment);
        }
      }
      const outcome = classifyTrajectory(event);
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', x);
      circle.setAttribute('cy', y);
      circle.setAttribute('r', i % 4 === 0 ? '2.7' : '2.1');
      const missedCircle = aim.trajectory?.lateralMiss === true;
      circle.setAttribute('class', `plot-point plot-${outcome}${missedCircle ? ' plot-circle-miss' : ''}`);
      const circleEntry = aim.trajectory?.enteredCircle === true ? 'path entered the hit circle' : 'cursor stopped before entering the hit circle';
      circle.setAttribute('aria-label', `${outcome} landing, ${distance.toFixed(2)} circle radii from center${missedCircle ? '; side-offset miss' : `; ${circleEntry}`}`);
      el.plotPoints.appendChild(circle);
    });
  }
  async function loadAreas() {
    try {
      const data = await api('/api/areas');
      state.areas = Array.isArray(data) ? data : (data.areas || []);
      const selectedId = el.areaPreset.value;
      el.areaPreset.replaceChildren(new Option('Saved areas…', ''));
      state.areas.forEach(area => el.areaPreset.add(new Option(`${area.name} · ${area.width} × ${area.height} mm`, area.id)));
      if (state.areas.some(a => a.id === selectedId)) el.areaPreset.value = selectedId;
    } catch { state.areas = []; }
    updateDeleteAreaPresetButton();
  }
  function updateDeleteAreaPresetButton() {
    $('deleteAreaPreset').disabled = deletingAreaPreset || !state.areas.some(area => area.id === el.areaPreset.value);
  }
  async function deleteAreaPreset() {
    const area = state.areas.find(item => item.id === el.areaPreset.value);
    if (!area || deletingAreaPreset) return;
    if (!window.confirm(`Delete the saved area preset “${area.name}” (${area.width} × ${area.height} mm)?`)) return;
    deletingAreaPreset = true;
    updateDeleteAreaPresetButton();
    try {
      await api('/api/areas/delete', {method:'POST', body:JSON.stringify({id:area.id})});
      state.areas = state.areas.filter(item => item.id !== area.id);
      if (el.areaPreset.value === area.id) el.areaPreset.value = '';
      Array.from(el.areaPreset.options).find(option => option.value === area.id)?.remove();
      updateAreaRatio();
      showToast('Saved tablet area deleted.');
    } catch (error) {
      showToast(error.message || 'Could not delete the saved area.', true);
    } finally {
      deletingAreaPreset = false;
      updateDeleteAreaPresetButton();
    }
  }
  async function saveArea() {
    const area = getCurrentArea();
    if (!(area.width > 0) || !(area.height > 0) || area.width > 1000 || area.height > 1000) { showToast('Enter positive width and height values in millimetres.', true); return; }
    if (!area.name || area.name === 'Custom area') { showToast('Give this area a name before saving it.', true); el.areaName.focus(); return; }
    try {
      const saved = await api('/api/areas', { method: 'POST', body: JSON.stringify({ name: area.name, width: area.width, height: area.height, unit: 'mm' }) });
      await loadAreas();
      if (saved?.id) el.areaPreset.value = saved.id;
      updateAreaRatio();
      showToast('Tablet area saved on this PC.');
    } catch (error) { showToast(error.message || 'Could not save this area.', true); }
  }
  async function refreshSessionRecommendation() {
    const request = ++sessionRecommendationRequest;
    const ids = [...sessionInspectedIds];
    const result = await api('/api/compare', {method:'POST', body:JSON.stringify({ids})});
    if (request !== sessionRecommendationRequest) return false;
    sessionRecommendation = result;
    renderRecommendation();
    return true;
  }
  async function loadHistory() {
    const request = ++historyRequest;
    try {
      const data = await api('/api/history');
      if (request !== historyRequest) return;
      state.history = Array.isArray(data) ? data : (data.records || data.history || []);
      state.recommendation = data.recommendation || null;
      renderHistory();
      await refreshSessionRecommendation();
      return true;
    } catch { return false; }
  }
  function renderHistory() {
    el.historyCount.textContent = (state.recommendation?.evidence?.inspected ?? state.history.length).toLocaleString();
    if (!state.history.length) {
      el.historyList.innerHTML = '<div class="history-empty">Your analyzed plays and area notes will collect here.</div>';
      return;
    }
    el.historyList.replaceChildren();
    state.history.slice(0, 5).forEach(record => {
      const row = document.createElement('div'); row.className = 'history-row';
      const title = record.title || record.mapTitle || record.name || record.replayName || 'Analyzed play';
      const playerName = record.playerName || 'Unknown player';
      const area = record.area || {};
      const areaValue = area.width && area.height ? `${area.width} × ${area.height} mm` : '';
      const areaName = area.name || record.areaName;
      const areaLabel = areaValue ? (areaName ? `Area: ${areaName} (${areaValue})` : `Area: ${areaValue}`) : 'No area entered';
      const when = fmtDate(record.createdAt || record.date || record.timestamp);
      const trajectoryCandidates = metricNumber(record.trajectoryCandidates ?? record.summary?.trajectoryCandidates);
      const trajectorySamples = metricNumber(record.trajectorySamples ?? record.summary?.trajectorySamples);
      const isTrajectoryRecord = Number(record.analyzerRevision) >= 4 &&
        Number.isFinite(trajectoryCandidates) && trajectoryCandidates > 0 &&
        Number.isFinite(trajectorySamples) && trajectorySamples > 0;
      const aim = record.meanAimErrorRadii ?? record.summary?.meanAimErrorRadii;
      const value = isTrajectoryRecord && Number.isFinite(metricNumber(aim))
        ? `${fmtNum(aim, 2)}× radius landing error` : 'Reinspect for trajectory';
      row.innerHTML = `<i class="history-dot"></i><span class="history-row-copy"><strong>${escapeText(title)}</strong><span>${escapeText([playerName, areaLabel, when].filter(Boolean).join(' · '))}</span></span><span class="history-row-value">${escapeText(value)}</span>`;
      el.historyList.appendChild(row);
    });
  }
  function renderRecommendation() {
    const rec = sessionRecommendation?.recommendation;
    renderAreaOverview();
    if (!rec) {
      el.suggestionTitle.textContent = 'Inspect replays for this session';
      el.suggestionText.textContent = 'Select plays and inspect them to calculate an area suggestion for this session.';
      return;
    }
    el.suggestionTitle.textContent = rec.message || 'Not enough comparable plays yet';
    const stats = Array.isArray(rec.stats) ? rec.stats.slice(0, 3) : [];
    const comparisons = stats.map(area =>
      `${area.width} × ${area.height} mm, ${area.plays} plays, ${fmtNum(area.medianAimErrorRadii, 2)}× radius`);
    const scope = `Current session, ${sessionRecommendation.plays} inspected plays`;
    const rotationHint = rec.rotationHint?.status === 'side-bias'
      ? `${rec.rotationHint.message} ${rec.rotationHint.reason}` : '';
    el.suggestionText.textContent = [scope, rec.reason, ...comparisons, rotationHint].filter(Boolean).join(' · ');
  }
  async function setClient(client) {
    if (client === state.client) return;
    state.replays = [];
    visibleReplayLimit = replayPageSize;
    state.client = client;
    updateClientHeader();
    await loadReplays();
  }
  async function setFolder(client) {
    const info = state.status?.clients?.[client] || {};
    const current = info.root || '';
    try {
      const root = window.orbitDesktop
        ? await window.orbitDesktop.chooseFolder(client, current)
        : window.prompt(`Enter the ${clientName(client)} data folder path to scan:`, current);
      if (root === null) return;
      const body = { [client === 'lazer' ? 'lazerRoot' : 'stableRoot']: root.trim() };
      await api('/api/roots', { method: 'POST', body: JSON.stringify(body) });
      await loadStatus(); await loadReplays({ keepSelection: false });
      showToast(root.trim() ? 'Folder updated. Scanning for replays…' : 'Custom folder cleared.');
    } catch (error) { showToast(error.message, true); }
  }

  const stableCheck = $('showStable');
  const lazerCheck = $('showLazer');
  // Browsers can restore checkbox state from a previous visit independently of the library.
  stableCheck.checked = lazerCheck.checked = true;
  for (const checkbox of [stableCheck, lazerCheck]) {
    checkbox.addEventListener('change', () => {
      if (!stableCheck.checked && !lazerCheck.checked) {
        checkbox.checked = true;
        showToast('Keep at least one client checked.');
        return;
      }
      void setClient(stableCheck.checked && lazerCheck.checked ? 'both' : stableCheck.checked ? 'stable' : 'lazer');
    });
  }
  function applyReplayFilters() {
    visibleReplayLimit = replayPageSize;
    renderReplayList();
    updateBatchControls();
  }
  el.searchInput.addEventListener('input', applyReplayFilters);
  $('replayPlayerFilter').addEventListener('change', applyReplayFilters);
  $('showMoreReplays').addEventListener('click', () => {
    visibleReplayLimit += replayPageSize;
    renderReplayList();
  });
  $('chooseImportFiles').addEventListener('click', () => $('importFileInput').click());
  $('importFileInput').addEventListener('change', event => {
    addManualImports(event.currentTarget.files || []);
    event.currentTarget.value = '';
  });
  $('importFileList').addEventListener('click', event => {
    const button = event.target.closest('.import-view-aim');
    if (!button || button.disabled) return;
    void viewImportedAim(button.dataset.importId);
  });
  $('importFileList').addEventListener('change', event => {
    const check = event.target.closest('.import-replay-check');
    if (!check) return;
    if (check.checked) selectedManualImports.add(check.dataset.importId);
    else selectedManualImports.delete(check.dataset.importId);
    renderManualImports();
  });
  $('importSelectAll').addEventListener('click', () => {
    for (const item of manualImports) selectedManualImports.add(item.id);
    renderManualImports();
    $('importStatus').textContent = `${manualImports.length} replay${manualImports.length === 1 ? '' : 's'} selected.`;
  });
  $('importClearSelection').addEventListener('click', () => {
    selectedManualImports.clear();
    renderManualImports();
    $('importStatus').textContent = 'Selection cleared. Your import queue is still here.';
  });
  $('clearImportQueue').addEventListener('click', () => {
    manualImports.length = 0;
    selectedManualImports.clear();
    $('importFileInput').value = '';
    renderManualImports();
    $('importStatus').textContent = 'Import queue cleared.';
  });
  $('inspectImported').addEventListener('click', inspectManualImports);
  $('loadImportRecommendations').addEventListener('click', loadImportRecommendations);
  $('importPlayerSelect').addEventListener('change', renderImportRecommendation);
  $('deleteImportProfile').addEventListener('click', deleteImportProfile);
  $('compareReplays').addEventListener('click', compareCheckedReplays);
  $('selectReplaysInRange').addEventListener('click', checkReplaysInRange);
  $('clearCheckedReplays').addEventListener('click', () => {
    checkedReplays.clear();
    checkedRecommendation = null;
    for (const checkbox of replayCheckboxes.values()) checkbox.checked = false;
    renderRecommendation();
    updateBatchControls();
  });
  el.replayAgeRange.addEventListener('input', () => {
    el.replayAgeValue.value = replayAgeLabel(el.replayAgeRange.value);
    el.replayAgeValue.textContent = replayAgeLabel(el.replayAgeRange.value);
    updateBatchControls();
  });
  el.replayAgeRange.addEventListener('change', () => {
    visibleReplayLimit = replayPageSize;
    void loadReplays();
  });
  document.querySelectorAll('input[name="replaySource"]').forEach(input => input.addEventListener('change', applyReplayFilters));
  [el.areaName, el.areaWidth, el.areaHeight].forEach(input => input.addEventListener('input', () => {
    el.areaPreset.value = '';
    updateAreaRatio();
  }));
  async function rescanLibrary() {
    try { await api('/api/rescan', { method: 'POST', body: '{}' }); } catch { /* the server may be starting; the following reads show its state */ }
    if (!await loadStatus()) { scheduleReconnect(); return; }
    if (await loadReplays()) showToast('Replay folders rescanned.');
    await loadHistory();
  }
  $('refreshButton').addEventListener('click', rescanLibrary);
  $('rescanButton').addEventListener('click', rescanLibrary);
  $('uiScaleDown').addEventListener('click', () => applyUiScale(uiScale - 0.1));
  $('uiScaleUp').addEventListener('click', () => applyUiScale(uiScale + 0.1));
  $('mapAimFilters').addEventListener('click', event => {
    const button = event.target.closest('button[data-aim-filter]');
    if (!button) return;
    mapAimFilter = button.dataset.aimFilter;
    mapAimSelection = null;
    $('mapSelectedNote').classList.add('hidden');
    $('mapAimFilters').querySelectorAll('button[data-aim-filter]').forEach(item => {
      const active = item === button;
      item.classList.toggle('active', active);
      item.setAttribute('aria-pressed', String(active));
    });
    applyMapAimSelection();
  });
  $('toggleAllAimPaths').addEventListener('click', () => {
    showAllMapPaths = !showAllMapPaths;
    mapAimSelection = null;
    $('mapSelectedNote').classList.add('hidden');
    applyMapAimSelection();
  });
  $('mapAimPoints').addEventListener('click', event => {
    const point = event.target.closest('[data-aim-index]');
    if (!point) return;
    mapAimSelection = Number(point.dataset.aimIndex);
    applyMapAimSelection();
  });
  $('mapAimPoints').addEventListener('keydown', event => {
    if (!['Enter',' '].includes(event.key)) return;
    const point = event.target.closest('[data-aim-index]');
    if (!point) return;
    event.preventDefault();
    mapAimSelection = Number(point.dataset.aimIndex);
    applyMapAimSelection();
  });
  $('clearMapNoteSelection').addEventListener('click', () => { mapAimSelection = null; applyMapAimSelection(); });
  el.saveAreaButton.addEventListener('click', saveArea);
  $('deleteAreaPreset').addEventListener('click', deleteAreaPreset);
  $('pathButton').addEventListener('click', () => setFolder(state.client));
  $('stablePathButton').addEventListener('click', () => setFolder('stable'));
  $('lazerPathButton').addEventListener('click', () => setFolder('lazer'));
  el.areaPreset.addEventListener('change', () => {
    const selected = state.areas.find(area => area.id === el.areaPreset.value);
    if (selected) {
      el.areaName.value = selected.name;
      el.areaWidth.value = selected.width;
      el.areaHeight.value = selected.height;
    }
    updateAreaRatio();
  });
  const areaEditor = $('tabletAreaEditor');
  const areaEditorHome = document.createComment('Tablet area editor position');
  areaEditor.before(areaEditorHome);
  function renderStability() {
    const results = $('stabilityResults');
    results.replaceChildren();
    const groups = new Map();
    let tooFewStops = 0;
    let missingMetrics = 0;
    let included = 0;
    for (const [id, {summary, replay, area, title}] of stabilityPlays) {
      if (!Number.isFinite(summary?.trajectorySamples) || summary.trajectorySamples < 5) {
        tooFewStops++;
        continue;
      }
      if (!Number.isFinite(summary.aimSpreadAlong) || !Number.isFinite(summary.aimSpreadSide)) {
        missingMetrics++;
        continue;
      }
      const player = replay?.playerName?.trim() || 'Unknown player';
      const unknownPlayer = player.toLowerCase() === 'unknown player';
      const dimensions = areaText(area, 'Area not recorded');
      const key = JSON.stringify([unknownPlayer ? id : player.toLowerCase(), replay?.client, dimensions, replay?.modKey]);
      if (!groups.has(key)) {
        groups.set(key, {player, client:replay?.client, dimensions, mods:replay?.mods, title:unknownPlayer ? title : '', summaries:[]});
      }
      groups.get(key).summaries.push(summary);
      included++;
    }
    const median = values => {
      const sorted = [...values].sort((a, b) => a - b);
      return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
    };
    const append = (parent, tag, content) => {
      const element = document.createElement(tag);
      element.textContent = content;
      parent.append(element);
    };
    const status = [];
    if (stabilityPlays.size) status.push(`${included} of ${stabilityPlays.size} inspected plays shown.`);
    else status.push('Inspect a replay in Replay lab to start.');
    if (tooFewStops) status.push(`${tooFewStops} had fewer than five measurable cursor stops.`);
    if (missingMetrics) status.push(`${missingMetrics} did not return stability data. Reinspect them in the updated preview.`);
    $('stabilityStatus').textContent = status.join(' ');
    for (const {player, client, dimensions, mods, title, summaries} of groups.values()) {
      const card = document.createElement('article');
      card.className = 'panel area-reading';
      results.append(card);
      append(card, 'h2', [player, title, client ? clientName(client) : 'Unknown client', dimensions, mods?.join(' + ') || 'No Mod'].filter(Boolean).join(' · '));
      const along = median(summaries.map(summary => summary.aimSpreadAlong));
      const side = median(summaries.map(summary => summary.aimSpreadSide));
      const bias = median(summaries.map(summary => summary.medianSignedLandingErrorRadii));
      const stops = summaries.reduce((total, summary) => total + summary.trajectorySamples, 0);
      const targets = summaries.reduce((total, summary) => total + summary.trajectoryCandidates, 0);
      append(card, 'strong', `${along.toFixed(2)} along · ${side.toFixed(2)} sideways`);
      append(card, 'p', `Typical spread in circle radii from your usual stop, across ${summaries.length} ${summaries.length === 1 ? 'play' : 'plays'} and ${stops} measured stops. Lower means tighter aim.`);
      if (targets > 0) append(card, 'p', `Measured ${stops} of ${targets} target circles (${Math.round(100 * stops / targets)}%).`);
      if (Number.isFinite(bias) && Math.abs(bias) >= 0.005) {
        append(card, 'p', `Your typical stop was ${Math.abs(bias).toFixed(2)} circle radii ${bias < 0 ? 'short of' : 'past'} the center.`);
      }
      const limited = summaries.length < 3 || summaries.some(summary =>
        summary.trajectorySamples < 20 || summary.trajectoryCoverage < 0.4);
      if (limited) append(card, 'p', 'Early read. A small sample or low coverage can miss parts of your aim pattern.');
      append(card, 'p', side > along
        ? 'Sideways variation is larger. Try a slower map with wide jumps and focus on moving directly toward each circle before changing direction.'
        : 'Variation along the approach is at least as large as sideways variation. Try a slower jump map with alternating short and long jumps. Focus on stopping at each center before moving on.');
      append(card, 'p', 'Repeat the same maps with the same setup and compare your spread after practice.');
    }
  }
  function showWorkspaceView(view) {
    $('replayView').classList.toggle('hidden', view !== 'replays');
    $('importView').classList.toggle('hidden', view !== 'imports');
    $('stabilityView').classList.toggle('hidden', view !== 'stability');
    $('stabilityViewButton').setAttribute('aria-pressed', String(view === 'stability'));
    if (view === 'stability') renderStability();
    $('areaView').classList.toggle('hidden', view !== 'areas');
    $('replayViewButton').setAttribute('aria-pressed', String(view === 'replays'));
    $('importViewButton').setAttribute('aria-pressed', String(view === 'imports'));
    $('areaViewButton').setAttribute('aria-pressed', String(view === 'areas'));
    $('replayNav').classList.toggle('active', view === 'replays');
    $('importNav').classList.toggle('active', view === 'imports');
    $('areasNav').classList.toggle('active', view === 'areas');
    if (view === 'areas') $('areaEditorSlot').append(areaEditor);
    else areaEditorHome.after(areaEditor);
    if (view === 'imports') {
      renderManualImports();
      if (!importingManualReplays && !$('loadImportRecommendations').disabled) void loadImportRecommendations();
    }
    renderAreaOverview();
    window.scrollTo(0, 0);
  }
  $('replayViewButton').addEventListener('click', () => showWorkspaceView('replays'));
  $('importViewButton').addEventListener('click', () => showWorkspaceView('imports'));
  $('stabilityViewButton').addEventListener('click', () => showWorkspaceView('stability'));
  $('areaViewButton').addEventListener('click', () => showWorkspaceView('areas'));
  $('suggestFromHistory').addEventListener('click', async () => {
    const button = $('suggestFromHistory');
    const status = $('areaSuggestionStatus');
    button.disabled = true;
    status.textContent = 'Calculating from this session’s inspected plays…';
    try {
      await refreshSessionRecommendation();
      status.textContent = `Calculated from ${sessionRecommendation.plays} plays inspected in this session.`;
    } catch (error) {
      status.textContent = error.message || 'Could not calculate the suggestion. Try again when the app reconnects.';
    } finally { button.disabled = false; }
  });
  $('areasNav').addEventListener('click', () => showWorkspaceView('areas'));
  $('importNav').addEventListener('click', () => showWorkspaceView('imports'));
  $('replayNav').addEventListener('click', () => showWorkspaceView('replays'));
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); el.searchInput.focus(); }
    if (event.key === 'Escape' && document.activeElement === el.searchInput) { el.searchInput.value = ''; renderReplayList(); el.searchInput.blur(); }
  });

  (async () => {
    try {
      const current = JSON.parse(localStorage.getItem('orbit-current-area'));
      if (current) for (const [field, input] of [['name', el.areaName], ['width', el.areaWidth], ['height', el.areaHeight]]) {
        if (typeof current[field] === 'string') input.value = current[field];
      }
    } catch { /* Keep the default editor values. */ }
    updateAreaRatio();
    const connected = await loadStatus();
    if (!connected) scheduleReconnect();
    if (connected) await Promise.all([loadReplays(), loadAreas(), loadHistory()]);
  })();
})();
