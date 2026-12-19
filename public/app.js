(() => {
  'use strict';

  const state = {
    client: 'both', status: null, replays: [], selectedReplay: null,
    areas: [], analysis: null, mapStyle: null, mapStyleHash: null, mapStyles: new Map(), mapStyleLoading: false, mapStyleError: '', history: [], recommendation: null
  };
  let listRequest = 0;
  let replayRangeLoading = false;
  let classifying = false;
  const replayFeeds = {
    library: {revision: -1, active: false, pending: null},
    tap: {revision: -1, active: false, pending: null}
  };
  function trackReplayLoad(feed, load) {
    feed.active = true;
    const pending = load().finally(() => {
      if (feed.pending === pending) feed.pending = null;
    });
    feed.pending = pending;
    return pending;
  }
  async function checkReplayRevision() {
    try {
      const {revision} = await requestApi('/api/replays/revision', {cache:'no-store', signal:AbortSignal.timeout(5000)});
      if (replayFeeds.library.active && !replayFeeds.library.pending && revision !== replayFeeds.library.revision) {
        void loadReplays({background:true});
      }
      if (replayFeeds.tap.active && !replayFeeds.tap.pending && revision !== replayFeeds.tap.revision) {
        void loadTapReplays();
      }
    } catch {
      // A disconnected service will be checked again on the next tick.
    } finally {
      setTimeout(checkReplayRevision, 1500);
    }
  }
  function sameReplayRows(a, b) {
    return a.length === b.length && a.every((row, i) =>
      Object.keys(row).every(key => row[key] === b[i][key]));
  }
  let analysisRequest = 0;
  let historyRequest = 0;
  const $ = (id) => document.getElementById(id);
  const mapStyleSettingKey = 'whitecat-map-style-context-v1';
  let mapStyleEnabled = false;
  try { mapStyleEnabled = localStorage.getItem(mapStyleSettingKey) === 'true'; } catch { /* Optional display preference. */ }
  const checkedReplays = new Map();
  const replayProgress = new Map();
  const progressElements = new Map();
  const replayCheckboxes = new Map();
  const maxCheckedReplays = 5000;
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
  const noSuggestionGuidance = 'Keep the current setup for now. You can lower the evidence thresholds in Settings if you are comfortable with lower-confidence suggestions. For practice, try a slower pass and pick out the next circle before moving.';
  let checkedRecommendation = null;
  const sessionInspectionStorageKey = 'whitecat-replay-lab-current-session-v2';
  const comparisonSettingsStorageKey = 'whitecat-area-check-settings-v1';
  let mouseLab = false;
  const tabletSessionIds = new Set();
  const mouseSessionIds = new Set();
  const sessionIds = () => mouseLab ? mouseSessionIds : tabletSessionIds;
  let recoverRecentSession = false;
  try {
    const savedValue = localStorage.getItem(sessionInspectionStorageKey);
    recoverRecentSession = savedValue === null;
    const savedSession = JSON.parse(savedValue || '[]');
    if (Array.isArray(savedSession)) for (const id of savedSession) if (typeof id === 'string') tabletSessionIds.add(id);
    const savedMouseSession = JSON.parse(localStorage.getItem(sessionInspectionStorageKey + '-mouse') || '[]');
    if (Array.isArray(savedMouseSession)) for (const id of savedMouseSession) if (typeof id === 'string') mouseSessionIds.add(id);
  } catch { recoverRecentSession = true; }
  function persistSessionInspectedIds() {
    try { localStorage.setItem(sessionInspectionStorageKey, JSON.stringify([...tabletSessionIds]));
      localStorage.setItem(sessionInspectionStorageKey + '-mouse', JSON.stringify([...mouseSessionIds])); }
    catch { /* A session still works in memory if storage is unavailable. */ }
    recoverRecentSession = false;
  }
  const stabilityPlays = new Map();
  let sessionRecommendation = null;
  let sessionRecommendationRequest = 0;
  const comparisonSettingIds = ['checkMinSamples','checkMinCoverage','checkMinPlays','checkMinStopsPerPlay','checkMinTotalStops','checkMinDirectionShare','checkMinAgreement'];
  const comparisonPresets = [
    {label:'Very loose',values:{checkMinSamples:3,checkMinCoverage:20,checkMinPlays:2,checkMinStopsPerPlay:3,checkMinTotalStops:10,checkMinDirectionShare:55,checkMinAgreement:60}},
    {label:'Relaxed',values:{checkMinSamples:4,checkMinCoverage:30,checkMinPlays:3,checkMinStopsPerPlay:4,checkMinTotalStops:20,checkMinDirectionShare:57,checkMinAgreement:70}},
    {label:'Balanced',values:{checkMinSamples:5,checkMinCoverage:40,checkMinPlays:3,checkMinStopsPerPlay:5,checkMinTotalStops:30,checkMinDirectionShare:60,checkMinAgreement:75}},
    {label:'Strict',values:{checkMinSamples:7,checkMinCoverage:55,checkMinPlays:4,checkMinStopsPerPlay:6,checkMinTotalStops:45,checkMinDirectionShare:70,checkMinAgreement:80}},
    {label:'Very strict',values:{checkMinSamples:10,checkMinCoverage:70,checkMinPlays:5,checkMinStopsPerPlay:8,checkMinTotalStops:60,checkMinDirectionShare:75,checkMinAgreement:85}},
  ];
  function getComparisonSettings() {
    const number = (id, fallback, min, max) => {
      const raw = Number($(id).value);
      return Math.max(min, Math.min(max, Number.isFinite(raw) && $(id).value.trim() !== '' ? raw : fallback));
    };
    return {
      minSamplesPerPlay:number('checkMinSamples',5,1,100),
      minCoverage:number('checkMinCoverage',40,5,95)/100,
      minPlays:number('checkMinPlays',3,1,50),
      minStopsPerPlay:number('checkMinStopsPerPlay',5,1,1000),
      minTotalStops:number('checkMinTotalStops',30,1,5000),
      minDirectionShare:number('checkMinDirectionShare',60,50,95)/100,
      minPlayAgreement:number('checkMinAgreement',75,50,100)/100,
      useMeasuredResize:$('useMeasuredResize').checked,
    };
  }
  function restoreComparisonSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(comparisonSettingsStorageKey) || '{}');
      const previousBalanced = {checkMinSamples:5,checkMinCoverage:40,checkMinPlays:3,checkMinStopsPerPlay:5,checkMinTotalStops:30,checkMinDirectionShare:65,checkMinAgreement:75};
      const wasOldDefault = comparisonSettingIds.every(id => Number(saved[id]) === previousBalanced[id]);
      if (wasOldDefault && !('useMeasuredResize' in saved)) {
        $('checkStrictness').value = '3';
        applyStrictnessPreset();
        localStorage.setItem(comparisonSettingsStorageKey, JSON.stringify({...comparisonPresets[2].values,strictness:'3'}));
      } else {
        for (const id of comparisonSettingIds) if (Number.isFinite(Number(saved[id]))) $(id).value = String(saved[id]);
        if (Number.isInteger(Number(saved.strictness)) && Number(saved.strictness) >= 1 && Number(saved.strictness) <= 5) $('checkStrictness').value = String(saved.strictness);
        if (typeof saved.useMeasuredResize === 'boolean') $('useMeasuredResize').checked = saved.useMeasuredResize;
      }
    } catch { /* Use the visible defaults. */ }
    updateStrictnessLabel();
    updateComparisonSettingsStatus('Using these checks');
  }
  function updateStrictnessLabel() {
    for (const id of comparisonSettingIds) {
      const field = $(id);
      const value = Number.isFinite(field.valueAsNumber) ? field.valueAsNumber : comparisonPresets[2].values[id];
      field.value = String(Math.max(Number(field.min), Math.min(Number(field.max), Math.round(value))));
    }
    const values = Object.fromEntries(comparisonSettingIds.map(id => [id, Number($(id).value)]));
    const presetIndex = comparisonPresets.findIndex(preset => comparisonSettingIds.every(id => values[id] === preset.values[id]));
    if (presetIndex >= 0) $('checkStrictness').value = String(presetIndex + 1);
    const label = presetIndex >= 0 ? comparisonPresets[presetIndex].label : 'Custom';
    $('checkStrictnessLabel').textContent = label;
    $('areaStrictnessLabel').textContent = label;
    $('areaStrictness').value = $('checkStrictness').value;
  }
  function applyStrictnessPreset() {
    const preset = comparisonPresets[Number($('checkStrictness').value) - 1] || comparisonPresets[2];
    for (const [id, value] of Object.entries(preset.values)) $(id).value = String(value);
    updateStrictnessLabel();
  }
  function updateComparisonSettingsStatus(prefix) {
    const settings = getComparisonSettings();
    $('comparisonSettingsStatus').textContent = `${prefix} · ${settings.useMeasuredResize ? 'Measured resize' : 'Fixed 5% resize'} · ${$('checkStrictnessLabel').textContent}: ${settings.minSamplesPerPlay} positions, ${Math.round(settings.minCoverage*100)}% coverage, ${settings.minPlays} replays, ${settings.minStopsPerPlay} stops per replay, ${settings.minTotalStops} stops total, ${Math.round(settings.minDirectionShare*100)}% same-direction, ${Math.round(settings.minPlayAgreement*100)}% agreement.`;
  }
  function saveComparisonSettings() {
    updateStrictnessLabel();
    const values = Object.fromEntries(comparisonSettingIds.map(id => [id, $(id).value]));
    values.strictness = $('checkStrictness').value;
    values.useMeasuredResize = $('useMeasuredResize').checked;
    try { localStorage.setItem(comparisonSettingsStorageKey, JSON.stringify(values)); } catch { /* Keep settings in memory. */ }
    updateComparisonSettingsStatus('Using these checks');
    if (!comparing && sessionIds().size) {
      sessionRecommendation = null;
      renderRecommendation();
      $('areaSuggestionStatus').textContent = 'Recalculating this session with the updated checks…';
      void refreshSessionRecommendation().then(ok => {
        if (ok) $('areaSuggestionStatus').textContent = `Recalculated from ${sessionRecommendation.plays} inspected plays.`;
      }).catch(error => { $('areaSuggestionStatus').textContent = error.message || 'Could not recalculate with these settings.'; });
    }
    if (importRecommendations.length || $('loadImportRecommendations').disabled) void loadImportRecommendations();
  }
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
    const started = performance.now();
    const epoch = activity.epoch();
    const {activitySource, ...request} = options;
    const source = activitySource ?? (path === '/api/analyze' ? 'library'
      : path.startsWith('/api/import/analyze?') ? 'import' : null);
    try {
      const body = await requestApi(path, request);
      if (source && epoch === activity.epoch()) activity.tracesSampled(body?.reviewQueued, body?.reviewUnavailable);
      if (source && body?.summary) {
        const counts = ['overshoots', 'undershoots', 'lateral_misses', 'centered', 'unmatched_circles']
          .map(key => body.summary[key]);
        activity.record({kind: 'analysis', source, counts, outcome: 'success',
          elapsed_ms: Math.round(performance.now() - started)}, epoch);
      }
      return body;
    } catch (error) {
      if (source) {
        const outcome = error.code === 'REQUEST_TIMEOUT' ? 'timeout'
          : error.code === 'MAP_SCAN_PENDING' ? 'map_pending' : 'failed';
        activity.record({kind: 'analysis', source, counts: null, outcome,
          elapsed_ms: Math.round(performance.now() - started)}, epoch);
      }
      throw error;
    }
  }

  async function requestApi(path, options) {
    const apiOrigin = window.__TAURI__ ? 'http://127.0.0.1:43171' : '';
    let response;
    try {
      response = await fetch(`${apiOrigin}${path}`, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
    } catch (error) {
      if (options.signal?.aborted) throw Object.assign(new Error('This replay took too long to inspect.'), {code:'REQUEST_TIMEOUT'});
      if (error instanceof TypeError) throw Object.assign(new Error('The local app did not respond.'), {code:'LOCAL_REQUEST_FAILED'});
      throw error;
    }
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
    if (!$('tapFlowView').classList.contains('hidden')) updateTapControls();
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
    const rec = mouseLab ? null : sessionRecommendation?.recommendation;
    const insufficient = rec?.status === 'insufficient-evidence';
    const currentArea = getCurrentArea();
    const baseline = rec?.baseline || currentArea;
    $('currentAreaReading').textContent = areaText(currentArea, 'Enter your area');
    $('suggestedAreaReading').textContent = areaText(rec?.suggestedArea, insufficient ? 'No suggestion' : 'No suggestion yet');
    $('suggestedAreaDiagram').classList.toggle('hidden', !rec?.suggestedArea);
    const suggestionDetails = rec?.suggestedArea
      ? `${rec.status === 'trial' ? 'Trial size.' : rec.status === 'balanced' ? 'No resize needed.' : 'Previously tested.'} ${rec.reason || ''}`
      : [rec?.message || 'Inspect replays to get a suggestion.', rec?.reason, insufficient && noSuggestionGuidance].filter(Boolean).join(' ');
    $('areaSuggestionDetails').textContent = [suggestionDetails, rec?.rotationHint?.message, rec?.rotationHint?.reason]
      .filter(Boolean).join(' ');
    const evidence = rec?.evidence;
    $('areaEvidenceCount').textContent = evidence
      ? [
          'Current inspection session',
          `${evidence.inspected.toLocaleString()} inspected`,
          `${evidence.eligible.toLocaleString()} meet the initial comparison checks`,
          Number.isFinite(evidence.directionalStops) ? `${evidence.directionalStops.toLocaleString()} directional cursor stops across ${evidence.comparableGroups.toLocaleString()} setups` : '',
          evidence.needsReinspection ? `${evidence.needsReinspection.toLocaleString()} need reinspection` : '',
        ].filter(Boolean).join(' · ')
      : 'Current inspection session · 0 inspected';
    const diagrams = [
      ['currentAreaShape', currentArea],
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
    if (valid(baseline) && valid(rec?.suggestedArea) && (baseline.width !== currentArea.width || baseline.height !== currentArea.height)) {
      change = `Based on the inspected area of ${areaText(baseline)}, which differs from your selection. Reinspect to use a different area.`;
    } else if (valid(currentArea) && valid(rec?.suggestedArea)) {
      const width = Math.round((rec.suggestedArea.width - currentArea.width) * 100) / 100;
      const height = Math.round((rec.suggestedArea.height - currentArea.height) * 100) / 100;
      const adjustment = (delta, dimension) => delta
        ? `${delta > 0 ? 'Increase' : 'Decrease'} ${dimension} by ${Math.abs(delta)} mm`
        : `Keep ${dimension} the same`;
      change = width || height ? `${adjustment(width, 'width')}. ${adjustment(height, 'height')}.` : 'Matches your current area.';
    }
    $('tabletAreaChange').textContent = change;
  }
  function clientName(client = state.client) {
    return client === 'both' ? 'Both clients' : (client === 'lazer' || client === 'osu!lazer') ? 'osu!lazer' : 'osu!stable';
  }
  const folderControls = ['stablePathButton', 'lazerPathButton', 'setupStableFolder',
    'setupLazerFolder', 'setupDetectFolders', 'detectFoldersButton'];
  let changingFolders = false;

  function hasUsableFolder() {
    return ['stable', 'lazer'].some(client => state.status?.clients?.[client]?.usable);
  }

  function updateClientHeader() {
    const clients = state.status?.clients;
    $('folderSetup').classList.toggle('hidden', !clients || hasUsableFolder());
    el.clientFolderLabel.textContent = 'Game data';
    const folders = ['stable', 'lazer'].map(client => {
      const info = clients?.[client];
      return `${clientName(client)}: ${info?.usable ? info.root : info?.root ? `Unavailable (${info.root})` : 'Not found'}`;
    });
    el.folderState.textContent = clients ? folders.join(' | ') : 'Looking for folders';
  }

  function folderFeedback(message) {
    $('setupFolderFeedback').textContent = message;
    $('settingsFolderFeedback').textContent = message;
  }

  async function changeFolders(action) {
    if (changingFolders) return;
    changingFolders = true;
    updateBatchControls();
    folderFeedback('');
    try {
      await action();
    } catch (error) {
      folderFeedback(error.message);
      showToast(error.message, true);
    } finally {
      changingFolders = false;
      updateBatchControls();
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
      state.status = await api('/api/status', {signal:AbortSignal.timeout(5000)});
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
  function loadReplays(options) {
    return trackReplayLoad(replayFeeds.library, () => readLibraryReplays(options));
  }
  async function readLibraryReplays({ keepSelection = true, background = false } = {}) {
    clearTimeout(retryTimer);
    const request = ++listRequest;
    const client = state.client;
    const range = el.replayAgeRange.value;
    const since = Number(range) === 0 ? 0 : replayDateStart(Number(range), new Date());
    const snapshotKey = name => `${name}:${range}`;
    const clients = client === 'both' ? ['stable', 'lazer'] : [client];
    const wasLoading = replayRangeLoading;
    replayRangeLoading = (background && wasLoading) || !clients.every(name => replaySnapshots.has(snapshotKey(name)));
    if (!keepSelection) state.selectedReplay = null;
    if (!background && !clients.some(name => replaySnapshots.has(snapshotKey(name)))) {
      el.replayList.setAttribute('aria-busy', 'true');
      $('showMoreReplays').classList.add('hidden');
      updateBatchControls();
      el.replayList.innerHTML = '<div class="empty-state loading-state"><span class="spinner"></span><strong>Looking for replays</strong><small>Checking your osu! folders</small></div>';
    }
    const pending = new Set(clients);
    let failed = 0;
    let revision = Infinity;
    let scanning = false;
    let renderOnFirstResult = !background;
    function showAvailable() {
      if (request !== listRequest) return false;
      const replays = clients.flatMap(name => replaySnapshots.get(snapshotKey(name)) || []);
      const changed = renderOnFirstResult || el.replayList.hasAttribute('aria-busy') || !sameReplayRows(replays, state.replays);
      renderOnFirstResult = false;
      state.replays = replays;
      if (changed) refreshPlayerFilter();
      el.replayCount.textContent = String(state.replays.length);
      el.libraryDescription.textContent = state.replays.length
        ? (client === 'both' ? 'One library for osu!stable and osu!lazer' : `Showing ${clientName(client)} plays`)
        : 'No replay files found in the selected folders yet.';
      updateClientHeader();
      el.replayList.removeAttribute('aria-busy');
      updateBatchControls();
      if (changed) {
        const scroll = el.replayList.scrollTop;
        renderReplayList();
        el.replayList.scrollTop = scroll;
      }
      if ((!background && pending.size) || scanning || failed) {
        replayRangeLoading = true;
        updateBatchControls();
        el.libraryDescription.textContent = pending.size ? `Loading ${[...pending].map(clientName).join(' and ')}…` :
          failed ? 'A replay folder took too long to respond. Retrying…' : 'Looking up replay and map names…';
        if (!state.replays.length) renderEmpty('Scanning local replays', 'The list will update as the app finds them.');
      }
    }
    if (!background && clients.some(name => replaySnapshots.has(snapshotKey(name)))) showAvailable();
    await Promise.all(clients.map(async name => {
      try {
        const data = await api(`/api/replays?client=${name}&since=${since}`, {signal:AbortSignal.timeout(25000)});
        if (request !== listRequest) return;
        replaySnapshots.set(snapshotKey(name), Array.isArray(data) ? data : data.replays || []);
        scanning ||= Boolean(data.scanning);
        revision = Math.min(revision, data.revision ?? -1);
        setConnection('online', 'Local app connected');
      } catch {
        failed++;
      } finally {
        pending.delete(name);
        showAvailable();
      }
    }));
    if (request !== listRequest) return false;
    replayRangeLoading = scanning || Boolean(failed) || !clients.every(name => replaySnapshots.has(snapshotKey(name)));
    updateBatchControls();
    if (wasLoading && !replayRangeLoading && !state.replays.length) renderReplayList();
    replayFeeds.library.revision = failed ? -1 : revision;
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
      const style = state.mapStyles.get(String(replay.beatmapHash || '').toLowerCase());
      const styleLabel = style?.mode === 'osu' ? `<span class="replay-difficulty">Pure aim · ${Number(style.aimPct).toFixed(1)}%</span>` : '';
      row.innerHTML = `<span class="map-thumb ${tint}"><b>${escapeText((title.trim()[0] || '♪').toUpperCase())}</b></span><span class="replay-meta"><span class="replay-title">${escapeText(title)}</span><span class="replay-artist">${escapeText(artist)}</span><span class="replay-difficulty">${escapeText(replay.difficulty || 'Difficulty unavailable')}</span>${styleLabel}</span><span class="replay-selected-mark" aria-hidden="true">✓</span>`;
      if (/^[a-f0-9]{32}$/i.test(replay.beatmapHash || '') && state.status?.clients?.stable?.present) {
        const image = document.createElement('img');
        image.className = 'map-thumb-image';
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.hidden = true;
        image.addEventListener('load', () => { image.hidden = false; }, {once:true});
        image.addEventListener('error', () => image.remove(), {once:true});
        const origin = window.__TAURI__ ? 'http://127.0.0.1:43171' : '';
        image.src = `${origin}/api/map-background/${replay.beatmapHash.toLowerCase()}`;
        row.querySelector('.map-thumb').append(image);
      }
      row.addEventListener('click', () => {
        activity.record({kind: 'action', id: 'selectReplay'});
        void selectReplay(replay, row);
      });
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
      check.disabled = comparing || classifying;
      replayCheckboxes.set(replay.path, check);
      check.addEventListener('change', () => {
        activity.record({kind: 'action', id: 'checkReplay'});
        if (check.checked && checkedReplays.size >= maxCheckedReplays) {
          check.checked = false;
          showToast(`Compare up to ${maxCheckedReplays.toLocaleString()} replays at a time.`, true);
          return;
        }
        if (check.checked) checkedReplays.set(replay.path, replay);
        else checkedReplays.delete(replay.path);
        $('viewAreaRecommendation').classList.add('hidden');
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
  const mouseSensitivity = $('mouseSensitivity');
  const mouseSensitivityKey = 'whitecat-mouse-replay-sensitivity';
  try { mouseSensitivity.value = localStorage.getItem(mouseSensitivityKey) ?? '1'; } catch {}
  mouseSensitivity.addEventListener('input', () => {
    try { localStorage.setItem(mouseSensitivityKey, mouseSensitivity.value); } catch {}
    updateBatchControls();
  });
  const replaySetupName = () => mouseLab ? 'sensitivity' : 'area';
  function replaySetup() {
    if (!mouseLab) return inspectionArea();
    const sensitivity = mouseSensitivity.valueAsNumber;
    return Number.isFinite(sensitivity) && sensitivity > 0 ? {device:'mouse', sensitivity} : null;
  }
  function inspectionArea() {
    const area = getCurrentArea();
    return [area.width, area.height].every(value => Number.isFinite(value) && value > 0 && value <= 1000) ? area : null;
  }
  function rememberStabilityReplay(response, replay) {
    if (!response.history?.id || !response.summary) return;
    stabilityPlays.set(response.history.id, {
      summary:response.summary,
      replay:response.replay,
      area:response.history.area,
      title:response.beatmap?.title || replay.title || replay.name,
    });
    // A large inspection batch must not rebuild the whole stability dashboard
    // once per replay. Render once after the batch (or immediately for a
    // single replay inspected outside a batch).
    if (!comparing && !importingManualReplays && !$('stabilityView').classList.contains('hidden')) renderStability();
    sessionRecommendation = null;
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
          const response = await api(`/api/import/analyze?${params}`, {
            method:'POST', headers:{'Content-Type':'application/octet-stream'}, body:replay.file, signal:AbortSignal.timeout(70000),
          });
          return response;
        }
        const response = await api('/api/analyze', {
          method:'POST', signal:AbortSignal.timeout(20000),
          body:JSON.stringify({replayPath:replay.path, area, deferMap:true, summaryOnly:options.summaryOnly === true}),
        });
        applyResolvedReplayName(replay, response);
        if (response.history?.id) {
          sessionRecommendationRequest++;
          const ids = area.device === 'mouse' ? mouseSessionIds : tabletSessionIds;
          ids.add(response.history.id);
          if (ids.size > maxCheckedReplays) ids.delete(ids.values().next().value);
          if (options.recordSession !== false) persistSessionInspectedIds();
          rememberStabilityReplay(response, replay);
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
    const area = replaySetup();
    const range = el.replayAgeRange.value;
    const clients = state.client === 'both' ? ['stable', 'lazer'] : [state.client];
    const rangeLoaded = clients.every(name => replaySnapshots.has(`${name}:${range}`));
    for (const id of folderControls) $(id).disabled = changingFolders || comparing || classifying || importingManualReplays;
    $('selectAimMaps').disabled = comparing || classifying || !rangeLoaded || replayRangeLoading || !state.replays.length;
    $('compareReplays').disabled = classifying || comparing || count === 0 || !area;
    $('clearCheckedReplays').disabled = classifying || comparing || count === 0;
    $('inspectionAreaStatus').textContent = area
      ? mouseLab ? `Selected sensitivity: ${area.sensitivity}?` : `Selected area: ${area.name} · ${area.width} × ${area.height} mm`
      : mouseLab ? 'Enter the osu! sensitivity used for these plays.' : 'Choose a saved area or enter its width and height in Tablet area.';
    $('selectReplaysInRange').disabled = comparing || classifying || !rangeLoaded || replayRangeLoading || el.replayList.hasAttribute('aria-busy') ||
      !hasUnselectedReplayInRange();
    if (comparing && !message) return;
    $('replayBatchStatus').textContent = message || (count
      ? `${count.toLocaleString()} checked. Selection persists across filters; up to 5,000 plays per batch.`
      : 'Select plays to compare. Selection persists across filters; up to 5,000 plays per batch.');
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
    if (selected.length) {
      checkedRecommendation = null;
      $('viewAreaRecommendation').classList.add('hidden');
    }
    renderRecommendation();
    const remaining = matches.length - selected.length;
    const limit = remaining ? ` ${remaining.toLocaleString()} more matched. The comparison limit is ${maxCheckedReplays.toLocaleString()}.` : '';
    updateBatchControls(`${selected.length.toLocaleString()} newly checked, ${checkedReplays.size.toLocaleString()} total.${limit}`);
  }
  async function compareCheckedReplays() {
    if (comparing || !checkedReplays.size) return;
    const area = replaySetup();
    if (!area) {
      updateBatchControls(`Choose the ${replaySetupName()} you used for these plays first.`);
      (mouseLab ? mouseSensitivity : el.areaWidth).focus();
      return;
    }
    const plays = [...checkedReplays.values()];
    stabilityPlays.clear();
    sessionIds().clear();
    $('areaSuggestionStatus').textContent = '';
    persistSessionInspectedIds();
    sessionRecommendationRequest++;
    sessionRecommendation = null;
    $('viewAreaRecommendation').classList.add('hidden');
    renderRecommendation();
    const ids = [];
    const failures = [];
    let skippedUnindexed = 0;
    comparing = true;
    $('suggestFromHistory').disabled = true;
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
      async function inspectOne(replay, retry = true) {
        const replayLabel = `${clientName(replay.client)} · ${replay.title || replay.name}`;
        if (replay.client === 'osu!stable' && replay.opaqueName) {
          skippedUnindexed++;
          setReplayProgress(replay.path, 'Skipped · map is not indexed', 0);
          progress.value = ++completed;
          updateBatchControls(`${completed} of ${plays.length} processed · skipped ${skippedUnindexed} unindexed stable maps`);
          return;
        }
        updateBatchControls(`${completed} of ${plays.length} processed · ${replayLabel}`);
        setReplayProgress(replay.path, 'Inspecting…', null);
        try {
          const result = await inspectReplay(replay, area, {summaryOnly:true,recordSession:false});
          if (!Object.hasOwn(result.summary ?? {}, 'aimSpreadAlong')) {
            throw Object.assign(new Error('This replay service is running an older analyzer. Your replays are still checked. Retry once the updated preview is running.'), {
              code:'STABILITY_ANALYZER_OUTDATED',
            });
          }
          if (result.history?.id) {
            ids.push(result.history.id);
            sessionIds().add(result.history.id);
          }
          setReplayProgress(replay.path, 'Inspected · click to view', 1);
        } catch (error) {
          if (error.code === 'LOCAL_REQUEST_FAILED') {
            if (!await loadStatus()) throw error;
            if (retry) return inspectOne(replay, false);
          }
          if (error.code === 'STABILITY_ANALYZER_OUTDATED') {
            setReplayProgress(replay.path, 'Waiting for updated analyzer', 0);
            throw error;
          }
          if (error.code === 'MAP_SCAN_PENDING') {
            waiting.push(replay);
            setReplayProgress(replay.path, 'Waiting for map scan…', null);
            return;
          }
          failures.push(`${replayLabel}: ${error.message}`);
          setReplayProgress(replay.path, error.message, 0);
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
      persistSessionInspectedIds();
      const result = await api('/api/compare', {method:'POST', body:JSON.stringify({ids, device:mouseLab ? 'mouse' : 'tablet', settings:getComparisonSettings()})});
      checkedRecommendation = result;
      sessionRecommendation = result;
      $('viewAreaRecommendation').classList.toggle('hidden', ids.length === 0);
      message = `${result.plays.toLocaleString()} unique plays analyzed.`;
      if (skippedUnindexed) message += ` Skipped ${skippedUnindexed.toLocaleString()} osu!stable replays whose maps are not indexed; install/update those maps and rescan to include them.`;
      if (failures.length) message += ` Couldn’t analyze ${failures.length}. ${failures[0]}`;
      if (waiting.length) message += ` ${waiting.length} need another inspection after beatmap lookup finishes.`;
      renderRecommendation();
      await loadHistory();
      $('suggestionPanel').scrollIntoView({block:'nearest'});
    } catch (error) {
      if (error.code === 'LOCAL_REQUEST_FAILED') {
        const connected = await loadStatus();
        message = connected ? 'The last request failed. Your selection is still checked.' : 'The local app is unavailable. Your selection is still checked.';
        if (!connected) scheduleReconnect();
      } else {
        message = error.message;
      }
    } finally {
      persistSessionInspectedIds();
      comparing = false;
      $('suggestFromHistory').disabled = false;
      if (!$('stabilityView').classList.contains('hidden')) renderStability();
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
    $('importEvidenceSettings').classList.add('hidden');
    const player = importRecommendations.find(item => item.playerName === select.value);
    $('deleteImportProfile').disabled = !player || importingManualReplays;
    if (!player) {
      result.textContent = importRecommendations.length ? 'Choose a player to see their imported-play area analysis.' : 'No imported replay analysis is available yet.';
      return;
    }
    const recommendation = player.recommendation || {};
    const insufficient = recommendation.status === 'insufficient-evidence';
    $('importEvidenceSettings').classList.toggle('hidden', !insufficient);
    const rotationHint = recommendation.rotationHint?.status === 'side-bias'
      ? `${recommendation.rotationHint.message} ${recommendation.rotationHint.reason}` : '';
    result.textContent = [
      `${player.playerName} · ${player.replayCount || 0} imported plays`,
      insufficient ? `No suggestion. ${recommendation.message} ${noSuggestionGuidance}` : recommendation.message,
      recommendation.reason,
      rotationHint,
    ].filter(Boolean).join(' — ');
  }
  async function loadImportRecommendations() {
    const request = ++importRecommendationRequest;
    const select = $('importPlayerSelect');
    const status = $('importRecommendationStatus');
    const previous = select.value;
    $('importRecommendationResult').textContent = '';
    $('importEvidenceSettings').classList.add('hidden');
    status.textContent = 'Loading recommendations from imported replays…';
    $('loadImportRecommendations').disabled = true;
    try {
      const data = await api(`/api/import/recommendations?settings=${encodeURIComponent(JSON.stringify(getComparisonSettings()))}`);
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
    $('importEvidenceSettings').classList.add('hidden');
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
    updateBatchControls();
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
    updateBatchControls();
    if (!$('stabilityView').classList.contains('hidden')) renderStability();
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
      state.mapStyleHash = String(response.replay?.beatmapHash || '').toLowerCase();
      state.mapStyle = state.mapStyles.get(state.mapStyleHash) || null;
      inspectedArea = response.history?.area ?? null;
      item.status = 'Aim preview loaded';
      renderAnalysis(state.analysis, response);
      if (mapStyleEnabled) void refreshCurrentMapStyle();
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
    if (comparing) { showToast('Wait for the current batch to finish.'); return; }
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
    state.mapStyle = null;
    state.mapStyleHash = null;
    state.mapStyleError = '';
    el.analysisResults.classList.add('hidden');
    el.analyzePrompt.classList.remove('hidden');
    el.analysisTitle.textContent = replay.title || 'Replay breakdown';
    const prompt = el.analyzePrompt.querySelector(':scope > span');
    const heading = el.analyzePrompt.querySelector('strong');
    el.confidenceTag.textContent = '';
    heading.textContent = 'Analyzing replay…';
    prompt.textContent = 'Matching the replay to its beatmap.';
    const area = replaySetup();
    if (!area) {
      heading.textContent = `Choose your ${replaySetupName()} first`;
      prompt.textContent = mouseLab ? 'Enter your osu! sensitivity, then click the replay again.' : 'Select a saved area or enter both dimensions in millimetres, then click the replay again.';
      (mouseLab ? mouseSensitivity : el.areaWidth).focus();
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
      state.mapStyleHash = String(response.replay?.beatmapHash || '').toLowerCase();
      state.mapStyle = state.mapStyles.get(state.mapStyleHash) || null;
      inspectedArea = response.history?.area ?? null;
      renderAreaOverview();
      renderAnalysis(state.analysis, response);
      if (mapStyleEnabled) void refreshCurrentMapStyle();
      checkedRecommendation = null;
      await loadHistory();
      if (request !== analysisRequest) return;
      const historyMeta = response.history || {};
      const duplicate = Boolean(historyMeta.duplicate ?? response.duplicate);
      const reinspected = Boolean(historyMeta.reinspected);
      const areaUpdated = Boolean(historyMeta.areaUpdated ?? response.areaUpdated);
      if (area.device === 'mouse') showToast(reinspected ? 'Replay reinspected. Sensitivity history was updated.' : 'Analysis complete. This play was added to sensitivity history.');
      else if (duplicate && reinspected) showToast(areaUpdated ? 'Replay reinspected. Its cursor-stop data and saved area were updated.' : 'Replay reinspected. Its cursor-stop data was updated for area suggestions.');
      else if (duplicate && areaUpdated) showToast('Replay already analyzed. Its saved area metadata was updated.');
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
      prompt.textContent = error.message;
      if (error.code === 'LOCAL_REQUEST_FAILED') scheduleReconnect();
    }
  }
  function renderMapStyle(profile) {
    const card = $('mapStyleCard');
    const metrics = $('mapStyleMetrics');
    metrics.replaceChildren();
    card.classList.toggle('hidden', !mapStyleEnabled || !state.analysis);
    if (!mapStyleEnabled || !state.analysis) return;
    if (!profile) {
      const message = document.createElement('p');
      message.className = 'map-style-unavailable';
      message.textContent = state.mapStyleLoading ? 'Running the supplied map-style script…' : state.mapStyleError || 'The script could not classify this beatmap.';
      metrics.appendChild(message);
      return;
    }
    const percent = value => Number.isFinite(value) ? `${Number(value).toFixed(1)}%` : '—';
    const rows = [
      ['Pure aim share', percent(profile.aimPct), 'Jump % + Aim Control %'],
      ['Jump', percent(profile.jumpPct), 'From the supplied script'],
      ['Aim Control', percent(profile.aimControlPct), 'From the supplied script'],
      ['Alt', percent(profile.altPct), 'From the supplied script'],
      ['Stream / Burst', percent(profile.streamPct), 'From the supplied script'],
      ['Tech', percent(profile.techPct), 'From the supplied script'],
      ['Reading', percent(profile.readingPct), 'From the supplied script'],
      ['Overall style', String(profile.style || 'Unclassified'), String(profile.mode || 'osu')],
    ];
    for (const [label, value, hint] of rows) {
      const item = document.createElement('div');
      item.className = 'map-style-metric';
      const title = document.createElement('span'); title.textContent = label;
      const strong = document.createElement('strong'); strong.textContent = value;
      const detail = document.createElement('small'); detail.textContent = hint;
      item.append(title, strong, detail);
      metrics.appendChild(item);
    }
  }
  async function loadMapStyles(hashes) {
    const unique = [...new Set(hashes.filter(hash => /^[a-f0-9]{32}$/i.test(hash || '')).map(hash => hash.toLowerCase()))];
    const missing = unique.filter(hash => !state.mapStyles.has(hash));
    if (!missing.length) return;
    for (let i = 0; i < missing.length; i += 5000) {
      const result = await api('/api/map-styles', {
        method:'POST', signal:AbortSignal.timeout(600000), body:JSON.stringify({hashes:missing.slice(i, i + 5000)}),
      });
      for (const [hash, profile] of Object.entries(result.profiles || {})) state.mapStyles.set(hash, profile);
    }
  }
  async function selectAimMaps() {
    if ($('selectAimMaps').disabled) return;
    const status = $('aimMapStatus');
    const threshold = Number($('aimMapThreshold').value);
    const rows = matchingReplays().map(({replay}) => replay);
    const hashToRows = new Map();
    for (const replay of rows) {
      const hash = String(replay.beatmapHash || '').toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(hash)) continue;
      if (!hashToRows.has(hash)) hashToRows.set(hash, []);
      hashToRows.get(hash).push(replay);
    }
    if (!hashToRows.size) {
      status.textContent = 'No indexed beatmap hashes in the current filters. Widen the filters or rescan your replay folders.';
      return;
    }
    classifying = true;
    const filters = () => [state.client, el.replayAgeRange.value, el.searchInput.value, $('replayPlayerFilter').value, document.querySelector('input[name="replaySource"]:checked').value].join('\n');
    const original = filters();
    $('aimMapThreshold').disabled = true;
    updateBatchControls();
    for (const check of replayCheckboxes.values()) check.disabled = true;
    status.textContent = `Classifying ${hashToRows.size.toLocaleString()} unique maps with osu!Collections…`;
    try {
      await loadMapStyles([...hashToRows.keys()]);
      if (filters() !== original || replayRangeLoading) {
        status.textContent = 'Filters changed. Run selection again for the new list.';
        return;
      }
      if (![...hashToRows.keys()].some(hash => state.mapStyles.has(hash))) {
        status.textContent = 'No maps could be classified. Your checks were kept.';
        return;
      }
      const qualifying = new Set([...hashToRows.keys()].filter(hash => {
        const profile = state.mapStyles.get(hash);
        return profile?.mode === 'osu' && Number.isFinite(Number(profile.aimPct)) && Number(profile.aimPct) > threshold;
      }));
      const selected = rows.filter(replay => qualifying.has(String(replay.beatmapHash || '').toLowerCase()));
      checkedReplays.clear();
      $('viewAreaRecommendation').classList.add('hidden');
      for (const replay of selected.slice(0, maxCheckedReplays)) checkedReplays.set(replay.path, replay);
      renderReplayList();
      renderRecommendation();
      updateBatchControls();
      const unclassified = [...hashToRows.keys()].filter(hash => !state.mapStyles.has(hash)).length;
      const limited = selected.length > maxCheckedReplays ? ` Capped at ${maxCheckedReplays.toLocaleString()}.` : '';
      status.textContent = `${checkedReplays.size.toLocaleString()} replays selected from ${qualifying.size.toLocaleString()} maps above ${threshold}% pure aim.${unclassified ? ` ${unclassified.toLocaleString()} maps were unavailable or unclassified.` : ''}${limited}`;
    } catch (error) {
      status.textContent = error.message || 'Could not classify maps with the supplied osu!Collections script.';
    } finally {
      classifying = false;
      $('aimMapThreshold').disabled = false;
      for (const check of replayCheckboxes.values()) check.disabled = comparing;
      updateBatchControls();
    }
  }
  async function refreshCurrentMapStyle() {
    const request = analysisRequest;
    const hash = state.mapStyleHash;
    state.mapStyle = hash ? state.mapStyles.get(hash) || null : null;
    state.mapStyleError = '';
    state.mapStyleLoading = Boolean(mapStyleEnabled && hash && !state.mapStyle);
    renderMapStyle(state.mapStyle);
    if (!state.mapStyleLoading) return;
    try { await loadMapStyles([hash]); }
    catch (error) { if (request !== analysisRequest) return; state.mapStyleError = error.message || 'Could not run the supplied map-style script.'; }
    if (request !== analysisRequest || hash !== state.mapStyleHash) return;
    state.mapStyle = state.mapStyles.get(hash) || null;
    state.mapStyleLoading = false;
    renderMapStyle(state.mapStyle);
  }
  function renderAnalysis(analysis, envelope = {}) {
    renderMapStyle(state.mapStyle);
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
    const incoming = summary.incomingCounts;
    $('incomingSummary').textContent = incoming && trajectorySamples ? [
      `${incoming.persistent || 0} consistently off-line (excluded from recommendations)`,
      `${incoming.late_drift || 0} late drift`,
      `${incoming.corrected || 0} corrected`,
      `${incoming.aligned || 0} aligned`,
      `${incoming.uncertain || 0} uncertain`,
    ].join(' · ') : '';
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
      const severity = aim.trajectory.directionSeverity;
      const label = severity === 'far-overshoot' ? 'Far overshoot'
        : severity === 'far-undershoot' ? 'Far undershoot'
          : kind === 'over' ? 'Overshoot' : kind === 'under' ? 'Undershoot' : 'Centered';
      $('mapSelectedNoteTitle').textContent = `Note ${Number(event.objectIndex) + 1} · ${label}`;
      const direction = severity === 'far-overshoot' ? 'stopped more than one full circle radius beyond the target along its approach'
        : severity === 'far-undershoot' ? 'stopped more than one full circle radius short of the target along its approach'
          : kind === 'over' ? 'stopped long along its approach' : kind === 'under' ? 'stopped short along its approach' : 'stopped near the approach point';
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
      const active = getCurrentArea();
      const match = state.areas.find(a => a.id === selectedId) || state.areas.find(a => a.name === active.name && a.width === active.width && a.height === active.height);
      if (match) el.areaPreset.value = match.id;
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
    const existing = state.areas.find(item => item.name === area.name && item.width === area.width && item.height === area.height);
    if (existing) {
      el.areaPreset.value = existing.id;
      updateAreaRatio();
      showToast('This area is already saved.');
      return;
    }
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
    const ids = [...sessionIds()];
    const result = await api('/api/compare', {method:'POST', body:JSON.stringify({ids, device:mouseLab ? 'mouse' : 'tablet', settings:getComparisonSettings()})});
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
      if (recoverRecentSession) {
        recoverRecentSession = false;
        try {
          const recent = await api('/api/history/recent-session');
          if (request !== historyRequest) return;
          if (Array.isArray(recent.ids)) for (const id of recent.ids) if (typeof id === 'string') tabletSessionIds.add(id);
          persistSessionInspectedIds();
        } catch { persistSessionInspectedIds(); }
      }
      renderHistory();
      await refreshSessionRecommendation();
      return true;
    } catch { return false; }
  }
  function renderHistory() {
    const history = state.history.filter(record => (record.area?.device === 'mouse') === mouseLab);
    el.historyCount.textContent = (mouseLab ? history.length : state.recommendation?.evidence?.inspected ?? history.length).toLocaleString();
    if (!history.length) {
      el.historyList.innerHTML = '<div class="history-empty">Your analyzed plays will collect here.</div>';
      return;
    }
    el.historyList.replaceChildren();
    history.slice(0, 5).forEach(record => {
      const row = document.createElement('div'); row.className = 'history-row';
      const title = record.title || record.mapTitle || record.name || record.replayName || 'Analyzed play';
      const playerName = record.playerName || 'Unknown player';
      const area = record.area || {};
      const areaValue = area.width && area.height ? `${area.width} × ${area.height} mm` : '';
      const areaName = area.name || record.areaName;
      const areaLabel = area.device === 'mouse' ? `Sensitivity: ${area.sensitivity}?` : areaValue ? (areaName ? `Area: ${areaName} (${areaValue})` : `Area: ${areaValue}`) : 'No area entered';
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
    const insufficient = rec?.status === 'insufficient-evidence';
    $('sessionEvidenceSettings').classList.toggle('hidden', !insufficient);
    renderAreaOverview();
    if (!rec) {
      el.suggestionTitle.textContent = 'Inspect replays for this session';
      el.suggestionText.textContent = `Select plays and inspect them to calculate a ${replaySetupName()} suggestion for this session.`;
      return;
    }
    el.suggestionTitle.textContent = insufficient ? 'No suggestion' : rec.message || 'Not enough comparable plays yet';
    const stats = Array.isArray(rec.stats) ? rec.stats.slice(0, 3) : [];
    const comparisons = stats.map(area =>
      `${area.width} × ${area.height} mm, ${area.plays} plays, ${fmtNum(area.medianAimErrorRadii, 2)}× radius`);
    const scope = `Current session, ${sessionRecommendation.plays} inspected plays`;
    const rotationHint = rec.rotationHint?.status === 'side-bias'
      ? `${rec.rotationHint.message} ${rec.rotationHint.reason}` : '';
    el.suggestionText.textContent = [scope, insufficient && rec.message, rec.reason, insufficient && noSuggestionGuidance, ...comparisons, rotationHint].filter(Boolean).join(' · ');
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
    await changeFolders(async () => {
      const root = window.orbitDesktop
        ? await window.orbitDesktop.chooseFolder(client, current)
        : window.__TAURI__?.core?.invoke
          ? await window.__TAURI__.core.invoke('choose_folder', {client, current})
          : window.prompt(`Enter the ${clientName(client)} data folder path to scan:`, current);
      if (root === null) return;
      const body = { [client === 'lazer' ? 'lazerRoot' : 'stableRoot']: root.trim() };
      state.status = await api('/api/roots', { method: 'POST', body: JSON.stringify(body) });
      replaySnapshots.clear();
      for (const [path, replay] of checkedReplays) if (replay.client === clientName(client)) checkedReplays.delete(path);
      updateClientHeader();
      folderFeedback(root.trim() ? 'Folder saved.' : 'Custom folder cleared.');
      await loadReplays({ keepSelection: false });
      showToast(root.trim() ? 'Folder updated. Scanning for replays…' : 'Custom folder cleared.');
    });
  }

  async function detectFolders() {
    await changeFolders(async () => {
      folderFeedback('Checking for osu! folders...');
      state.status = await api('/api/rescan', {method:'POST', body:'{}'});
      updateClientHeader();
      folderFeedback(hasUsableFolder()
        ? 'Found a usable osu! folder.'
        : 'No usable osu! folder found. Choose your game data folder above.');
      await loadReplays();
    });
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
      activity.record({kind: 'action', id: 'changeReplayFilter'});
      void setClient(stableCheck.checked && lazerCheck.checked ? 'both' : stableCheck.checked ? 'stable' : 'lazer');
    });
  }
  function applyReplayFilters() {
    visibleReplayLimit = replayPageSize;
    renderReplayList();
    updateBatchControls();
  }
  el.searchInput.addEventListener('input', applyReplayFilters);
  function changeReplayFilter() {
    activity.record({kind: 'action', id: 'changeReplayFilter'});
    applyReplayFilters();
  }
  $('replayPlayerFilter').addEventListener('change', changeReplayFilter);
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
    activity.record({kind: 'action', id: 'selectImportedResult'});
    void viewImportedAim(button.dataset.importId);
  });
  $('importFileList').addEventListener('change', event => {
    const check = event.target.closest('.import-replay-check');
    if (!check) return;
    activity.record({kind: 'action', id: 'checkReplay'});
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
  $('importPlayerSelect').addEventListener('change', () => {
    activity.record({kind: 'action', id: 'selectImportedResult'});
    renderImportRecommendation();
  });
  $('deleteImportProfile').addEventListener('click', deleteImportProfile);
  $('compareReplays').addEventListener('click', compareCheckedReplays);
  $('viewAreaRecommendation').addEventListener('click', () => mouseLab ? $('suggestionPanel').scrollIntoView({block:'nearest'}) : showWorkspaceView('areas'));
  $('selectReplaysInRange').addEventListener('click', checkReplaysInRange);
  $('clearCheckedReplays').addEventListener('click', () => {
    checkedReplays.clear();
    $('viewAreaRecommendation').classList.add('hidden');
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
    activity.record({kind: 'action', id: 'changeReplayFilter'});
    visibleReplayLimit = replayPageSize;
    void loadReplays();
  });
  document.querySelectorAll('input[name="replaySource"]').forEach(input => input.addEventListener('change', changeReplayFilter));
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
  function changeUiScale(delta) {
    applyUiScale(uiScale + delta);
    activity.record({kind: 'setting', id: 'uiScale', value: uiScale});
  }
  $('uiScaleDown').addEventListener('click', () => changeUiScale(-0.1));
  $('uiScaleUp').addEventListener('click', () => changeUiScale(0.1));
  $('mapAimFilters').addEventListener('click', event => {
    const button = event.target.closest('button[data-aim-filter]');
    if (!button) return;
    activity.record({kind: 'action', id: 'changeMapAimFilter'});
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
    activity.record({kind: 'action', id: 'selectMapNote'});
    mapAimSelection = Number(point.dataset.aimIndex);
    applyMapAimSelection();
  });
  $('mapAimPoints').addEventListener('keydown', event => {
    if (!['Enter',' '].includes(event.key)) return;
    const point = event.target.closest('[data-aim-index]');
    if (!point) return;
    event.preventDefault();
    activity.record({kind: 'action', id: 'selectMapNote'});
    mapAimSelection = Number(point.dataset.aimIndex);
    applyMapAimSelection();
  });
  $('clearMapNoteSelection').addEventListener('click', () => { mapAimSelection = null; applyMapAimSelection(); });
  el.saveAreaButton.addEventListener('click', saveArea);
  $('deleteAreaPreset').addEventListener('click', deleteAreaPreset);
  $('setupStableFolder').addEventListener('click', () => setFolder('stable'));
  $('setupLazerFolder').addEventListener('click', () => setFolder('lazer'));
  $('setupDetectFolders').addEventListener('click', detectFolders);
  $('detectFoldersButton').addEventListener('click', detectFolders);
  $('stablePathButton').addEventListener('click', () => setFolder('stable'));
  $('lazerPathButton').addEventListener('click', () => setFolder('lazer'));
  el.areaPreset.addEventListener('change', () => {
    activity.record({kind: 'action', id: 'chooseAreaPreset'});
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
    const players = new Map();
    const minMapPlays = Number($('stabilityRepeatCount')?.value) || 1;
    let usablePlays = 0;
    let mapCount = 0;
    const median = values => {
      const sorted = [...values].sort((a, b) => a - b);
      return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
    };
    const append = (parent, tag, content) => {
      const element = document.createElement(tag);
      element.textContent = content;
      parent.append(element);
      return element;
    };
    for (const [id, {summary, replay, area, title}] of stabilityPlays) {
      const player = replay?.playerName?.trim() || 'Unknown player';
      const playerKey = player.toLowerCase() === 'unknown player' ? `unknown:${id}` : player.toLowerCase();
      const mapName = title || [replay?.artist, replay?.title].filter(Boolean).join(' - ') || 'Unknown map';
      const dimensions = areaText(area, 'Area not recorded');
      const client = replay?.client || 'Unknown client';
      const playerGroup = players.get(playerKey) || {player, maps:new Map()};
      const mapKey = JSON.stringify([replay?.beatmapHash || mapName.toLowerCase(), client, dimensions]);
      const map = playerGroup.maps.get(mapKey) || {title:mapName, plays:0, summaries:[]};
      if (Number(summary?.trajectorySamples) > 0 && Number.isFinite(summary?.aimSpreadAlong) && Number.isFinite(summary?.aimSpreadSide)) {
        map.plays++;
        map.summaries.push(summary);
        usablePlays++;
      }
      playerGroup.maps.set(mapKey, map);
      players.set(playerKey, playerGroup);
    }
    for (const {maps} of players.values()) {
      for (const [key, map] of maps) {
        if (map.summaries.length < minMapPlays) {
          usablePlays -= map.summaries.length;
          maps.delete(key);
        }
      }
    }
    mapCount = [...players.values()].reduce((total, player) => total + player.maps.size, 0);
    $('stabilityStatus').textContent = usablePlays
      ? `${usablePlays.toLocaleString()} plays analyzed across ${mapCount.toLocaleString()} maps`
      : 'Inspect plays in Replay lab to see how steady your aim is.';
    if (!players.size || !usablePlays) {
      if (stabilityPlays.size) $('stabilityStatus').textContent = minMapPlays > 1
        ? `No maps have ${minMapPlays} measurable plays with the same setup. Choose 1 replay to see all measured maps.`
        : 'No measurable cursor stops in these plays yet.';
      return;
    }
    for (const {player, maps} of players.values()) {
      const summaries = [...maps.values()].flatMap(map => map.summaries);
      if (!summaries.length) continue;
      const card = document.createElement('article');
      card.className = 'panel area-reading stability-card';
      results.append(card);
      append(card, 'p', player);
      const along = median(summaries.map(summary => summary.aimSpreadAlong));
      const side = median(summaries.map(summary => summary.aimSpreadSide));
      const spread = Math.max(along, side);
      const stops = summaries.reduce((total, summary) => total + (Number(summary.trajectorySamples) || 0), 0);
      const targets = summaries.reduce((total, summary) => total + (Number(summary.trajectoryCandidates) || 0), 0);

      const verdict = spread <= 0.25 ? 'Steady aim' : spread <= 0.5 ? 'Room to improve' : 'Inconsistent aim';
      const heading = append(card, 'h2', verdict);
      heading.dataset.rating = spread <= 0.25 ? 'steady' : spread <= 0.5 ? 'mixed' : 'inconsistent';
      append(card, 'p', side > along
        ? 'Biggest issue: sideways aim drift. Try slower, wider jumps and aim straight at each circle.'
        : 'Biggest issue: aim varies along the jump. Try slower maps and stop on each circle before moving on.');
      append(card, 'p', `${summaries.length.toLocaleString()} replays · ${maps.size.toLocaleString()} maps · ${stops.toLocaleString()} measured stops · ${targets ? Math.round(100 * stops / targets) : 0}% coverage`);

      const details = append(card, 'details', '');
      append(details, 'summary', 'Map-by-map details');
      for (const map of [...maps.values()].sort((a, b) => b.plays - a.plays)) {
        const row = append(details, 'div', '');
        row.className = 'stability-map-row';
        append(row, 'strong', `${map.title} · ${map.plays} ${map.plays === 1 ? 'replay' : 'replays'}`);
        if (map.summaries.length) {
          const mapAlong = median(map.summaries.map(summary => summary.aimSpreadAlong));
          const mapSide = median(map.summaries.map(summary => summary.aimSpreadSide));
          append(row, 'span', ` · ${mapAlong.toFixed(2)} forward/back, ${mapSide.toFixed(2)} sideways`);
        } else append(row, 'span', ' · no measurable stops');
      }
    }
  }
  const tapLab = {rows: [], checked: new Map(), results: [], evidence: new Map(), progress: new Map(), progressElements: new Map(), request: 0, loaded: false, busy: false, scanning: false};
  const tapBatchStorageKey = 'whitecat-tap-flow-last-inspection-v2';
  function tapVisibleReplays() {
    const query = $('tapReplaySearch').value.trim().toLowerCase();
    const source = $('tapReplaySource').value;
    const player = $('tapReplayPlayer').value;
    return tapLab.rows.filter(row => (source === 'both' || row.source === source) &&
      (player === 'all' || (row.playerName || '').toLowerCase() === player) &&
      (!query || [row.title, row.artist, row.difficulty, row.playerName, row.name].some(value => value?.toLowerCase().includes(query))));
  }
  function refreshTapPlayers() {
    const picker = $('tapReplayPlayer');
    const selected = picker.selectedOptions[0];
    const names = new Map(tapLab.rows.filter(row => row.playerName).map(row => [row.playerName.toLowerCase(), row.playerName]));
    if (selected?.value && selected.value !== 'all' && !names.has(selected.value)) names.set(selected.value, selected.text);
    picker.replaceChildren(new Option('All players', 'all'));
    for (const [key, name] of [...names].sort((a, b) => a[1].localeCompare(b[1]))) picker.add(new Option(name, key));
    if (selected?.value) picker.value = selected.value;
  }
  function renderTapSelection() {
    const list = $('tapReplayList');
    const visible = tapVisibleReplays();
    const rows = document.createDocumentFragment();
    tapLab.progressElements.clear();
    for (const [index, replay] of visible.entries()) {
      const label = document.createElement('label');
      label.className = 'tap-flow-replay-row';
      const check = document.createElement('input');
      check.type = 'checkbox';
      const title = replay.title || replay.name || 'Untitled map';
      check.setAttribute('aria-label', `Include ${title} ${replay.difficulty || ''}`);
      check.checked = tapLab.checked.has(replay.path);
      check.disabled = tapLab.busy;
      check.addEventListener('change', () => {
        activity.record({kind: 'action', id: 'checkReplay'});
        if (check.checked && tapLab.checked.size >= maxCheckedReplays) {
          check.checked = false;
          $('tapInspectStatus').textContent = `Select up to ${maxCheckedReplays.toLocaleString()} plays at a time.`;
          return;
        }
        if (check.checked) tapLab.checked.set(replay.path, replay);
        else tapLab.checked.delete(replay.path);
        updateTapControls();
      });
      const tint = ['', 'tint-blue', 'tint-green', 'tint-gold'][index % 4];
      const thumb = document.createElement('span');
      thumb.className = `map-thumb ${tint}`;
      thumb.setAttribute('aria-hidden', 'true');
      thumb.innerHTML = `<b>${escapeText((title.trim()[0] || '♪').toUpperCase())}</b>`;
      const meta = document.createElement('span');
      meta.className = 'replay-meta';
      const source = {score:'Local score', saved:'Saved export'}[replay.source];
      const time = replayTime(replay);
      const subtitle = [replay.playerName || 'Unknown player', replay.artist, Number.isFinite(time) ? fmtDate(new Date(time)) : replay.date, replay.client, source].filter(Boolean).join(' · ');
      for (const [className, value] of [['replay-title', title], ['replay-artist', subtitle], ['replay-difficulty', replay.difficulty || 'Difficulty unavailable']]) {
        const text = document.createElement('span');
        text.className = className;
        text.textContent = value;
        meta.append(text);
      }
      const progress = document.createElement('span');
      progress.className = 'replay-inspect-state hidden';
      progress.innerHTML = '<progress max="1" aria-label="Tap inspection"></progress><span></span>';
      tapLab.progressElements.set(replay.path, progress);
      showTapProgress(replay.path);
      meta.append(progress);
      label.append(check, thumb, meta);
      rows.append(label);
    }
    if (visible.length) list.replaceChildren(rows);
    else list.textContent = tapLab.scanning ? 'Looking for replays…' : 'No matching replays.';
    updateTapControls();
  }
  function showTapProgress(path) {
    const el = tapLab.progressElements.get(path);
    const status = tapLab.progress.get(path);
    if (!el || !status) return;
    el.classList.remove('hidden');
    if (status.value === null) el.firstElementChild.removeAttribute('value');
    else el.firstElementChild.value = status.value;
    el.lastElementChild.textContent = status.text;
  }
  function setTapProgress(path, text, value) {
    tapLab.progress.set(path, {text, value});
    showTapProgress(path);
  }
  function updateTapControls() {
    const count = tapLab.checked.size;
    $('tapReplaySelectedCount').textContent = `${count.toLocaleString()} selected`;
    $('inspectTapReplays').disabled = tapLab.busy || count === 0;
    $('tapSuggestArea').disabled = tapLab.busy || tapLab.results.length === 0;
    $('tapSuggestArea').textContent = tapLab.busy ? 'Waiting for inspection…' : 'Suggest area from inspected replays';
    $('tapReplaySelectAll').disabled = tapLab.busy || tapLab.range !== Number($('tapReplayRange').value) || count >= maxCheckedReplays || !tapVisibleReplays().some(row => !tapLab.checked.has(row.path));
    $('tapReplayClear').disabled = tapLab.busy || count === 0;
    for (const id of ['tapReplayClient', 'tapReplayRange', 'tapReplaySource', 'tapReplayPlayer', 'tapReplaySearch']) $(id).disabled = tapLab.busy;
    $('inspectTapReplays').textContent = count ? `Inspect ${count} selected ${count === 1 ? 'play' : 'plays'}` : 'Inspect selected plays';
    renderTapAreaDiagrams();
  }
  function renderTapAreaDiagrams() {
    const area = inspectionArea();
    const suggested = tapLab.suggested;
    $('tapCurrentArea').textContent = area ? `${area.name} · ${fmtNum(area.width, 2)} × ${fmtNum(area.height, 2)} mm` : 'Choose the area used for these plays.';
    $('tapSuggestedAreaReading').textContent = areaText(suggested, 'No suggestion yet');
    const scale = Math.min(144 / Math.max(1, area?.width || 0, suggested?.width || 0), 78 / Math.max(1, area?.height || 0, suggested?.height || 0));
    for (const [prefix, size] of [['tapCurrentArea', area], ['tapSuggestedArea', suggested]]) {
      $(`${prefix}Diagram`).classList.toggle('hidden', !size);
      const shape = $(`${prefix}Shape`);
      shape.classList.toggle('hidden', !size);
      if (size) {
        shape.style.width = `${size.width * scale}px`;
        shape.style.height = `${size.height * scale}px`;
      }
    }
  }
  function loadTapReplays() {
    return trackReplayLoad(replayFeeds.tap, readTapReplays);
  }
  async function readTapReplays() {
    const request = ++tapLab.request;
    const client = $('tapReplayClient').value;
    const range = Number($('tapReplayRange').value);
    const since = range === 0 ? 0 : replayDateStart(range, new Date());
    const clients = client === 'both' ? ['stable', 'lazer'] : [client];
    const results = await Promise.allSettled(clients.map(name => api(`/api/replays?client=${name}&since=${since}`, {signal:AbortSignal.timeout(25000)})));
    if (request !== tapLab.request) return;
    const wasLoaded = tapLab.loaded;
    const wasScanning = tapLab.scanning;
    const failed = results.some(result => result.status === 'rejected');
    replayFeeds.tap.revision = failed ? -1 : Math.min(...results.map(result => result.value.revision ?? -1));
    tapLab.scanning = failed || results.some(result => result.value?.scanning);
    if (failed) {
      if (!wasLoaded && !tapLab.busy) $('tapInspectStatus').textContent = 'Could not load replays. Retrying?';
      return;
    }
    const rows = results.flatMap(({value}) => value.replays || (Array.isArray(value) ? value : []))
      .sort((a, b) => replayTime(b) - replayTime(a));
    const changed = !sameReplayRows(rows, tapLab.rows);
    tapLab.loaded = true;
    tapLab.range = range;
    tapLab.rows = rows;
    if (!wasLoaded && !tapLab.busy) $('tapInspectStatus').textContent = '';
    if (changed) refreshTapPlayers();
    if (changed || !wasLoaded || (!rows.length && wasScanning !== tapLab.scanning)) {
      const list = $('tapReplayList');
      const scroll = list.scrollTop;
      renderTapSelection();
      list.scrollTop = scroll;
    } else {
      updateTapControls();
    }
  }
  function renderTapFlow(analysis) {
    const root = $('tapFlowResults');
    if (!root) return;
    const timing = analysis?.tapTiming || analysis?.timing || {};
    const events = analysis?.timingEvents || analysis?.tapEvents || [];
    const early = Number(timing.early ?? analysis?.summary?.early) || 0;
    const onTime = Number(timing.onTime ?? timing.nearZero ?? analysis?.summary?.nearZero) || 0;
    const late = Number(timing.late ?? analysis?.summary?.late) || 0;
    if (!events.length && !early && !onTime && !late) {
      root.textContent = analysis ? 'No taps could be matched on this replay.' : 'Inspect a replay to see its tap timing here.';
      return;
    }
    root.replaceChildren();
    if (Number.isFinite(timing.medianOffsetMs)) {
      const readout = document.createElement('p');
      const offset = timing.medianOffsetMs;
      readout.textContent = Math.abs(offset) <= 10 ? 'Typical tap: on time' : `Typical tap: ${fmtNum(Math.abs(offset))} ms ${offset < 0 ? 'early' : 'late'}`;
      root.append(readout);
    }
    const stats = document.createElement('div'); stats.className = 'tap-flow-stats'; root.append(stats);
    for (const [label, count] of [['Early', early], ['On time', onTime], ['Late', late]]) {
      const card = document.createElement('div'); card.className = 'tap-flow-stat';
      const strong = document.createElement('strong'); strong.textContent = String(count); card.append(strong);
      card.append(document.createTextNode(label)); stats.append(card);
    }
    if (early + onTime + late) {
      const spread = document.createElement('div');
      spread.className = 'tap-flow-spread';
      spread.setAttribute('role', 'img');
      spread.setAttribute('aria-label', `${early} early, ${onTime} on time, ${late} late`);
      for (const [count, color] of [[early, 'var(--blue)'], [onTime, 'var(--mint)'], [late, 'var(--pink)']]) {
        if (!count) continue;
        const segment = document.createElement('span');
        segment.style.flexGrow = String(count);
        segment.style.background = color;
        spread.append(segment);
      }
      root.append(spread);
    }
    const aligned = events.filter(event => event.aimInsideCircle === true).length;
    const measuredAim = events.filter(event => Number.isFinite(event.aimDistanceRadii)).length;
    const alignment = document.createElement('section'); alignment.className = 'tap-flow-alignment';
    const heading = document.createElement('h2'); heading.textContent = 'Aim when you tapped'; alignment.append(heading);
    const summary = document.createElement('p');
    summary.textContent = measuredAim
      ? `${aligned} of ${measuredAim} measured taps were inside the hit circle.`
      : 'Aim-at-tap data is not available for this replay yet.';
    alignment.append(summary);
    if (analysis.clickAim?.matched) {
      const direction = document.createElement('p');
      const {overshoots, undershoots, side} = analysis.clickAim;
      direction.textContent = `${overshoots} overaim · ${undershoots} underaim${Number.isFinite(side) ? ` · ${side} sideways` : ''}`;
      alignment.append(direction);
    }
    const plotted = events.filter(event => Number.isFinite(event.aimOffsetRadii?.x) && Number.isFinite(event.aimOffsetRadii?.y));
    if (plotted.length) {
      const plot = document.createElement('canvas');
      plot.width = 480;
      plot.height = 240;
      plot.style.cssText = 'display:block;width:100%;max-width:480px;background:#15161a;border-radius:8px';
      plot.setAttribute('role', 'img');
      plot.setAttribute('aria-label', 'Cursor positions relative to the hit circle at each tap. Blue is early, pink is late, and green is on time.');
      const ctx = plot.getContext('2d');
      const radius = 52;
      ctx.translate(plot.width / 2, plot.height / 2);
      ctx.strokeStyle = '#85808c';
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 0.62;
      const colors = {early:'#8ba2ff', late:'#ff7194', 'on-time':'#9edfc8'};
      for (const event of plotted) {
        const x = event.aimOffsetRadii.x * radius;
        const y = event.aimOffsetRadii.y * radius;
        if (Math.abs(x) > plot.width / 2 - 3 || Math.abs(y) > plot.height / 2 - 3) continue;
        ctx.fillStyle = colors[event.category] || '#9edfc8';
        ctx.beginPath();
        ctx.arc(x, y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      const legend = document.createElement('p');
      legend.textContent = 'Cursor at tap · Blue: early · Green: on time · Pink: late';
      alignment.append(plot, legend);
    }
    if (events.length) {
      const list = document.createElement('div'); list.className = 'tap-flow-events'; alignment.append(list);
      for (const event of events) {
        const row = document.createElement('div'); row.className = 'tap-flow-event';
        const note = document.createElement('strong'); note.textContent = `Note ${Number(event.objectIndex) + 1}`; row.append(note);
        const offset = Number(event.offsetMs);
        const timingLabel = event.category === 'unmatched' ? 'No tap matched' : `${offset > 0 ? '+' : ''}${offset} ms · ${event.category}`;
        const tap = document.createElement('span'); tap.textContent = timingLabel; row.append(tap);
        const distance = event.aimDistanceRadii;
        const aim = document.createElement('span');
        aim.textContent = Number.isFinite(distance) ? `${distance.toFixed(2)} circle radii from center${event.aimInsideCircle ? ' · inside' : ' · outside'}` : 'Aim at tap unavailable';
        row.append(aim); list.append(row);
      }
    }
    root.append(alignment);
    const classic = analysis.legacyArea;
    if (classic?.trajectorySamples) {
      const readout = document.createElement('section');
      readout.className = 'tap-flow-alignment';
      const heading = document.createElement('h2');
      heading.textContent = 'Cursor stops used for area';
      const story = document.createElement('p');
      story.textContent = `${classic.overshoots} overaim · ${classic.undershoots} underaim · ${Math.round(classic.trajectoryCoverage * 100)}% of circles measured`;
      readout.append(heading, story);
      root.append(readout);
    }
  }
  async function showTapResult() {
    const picker = $('tapReplayResultSelect');
    const row = tapLab.results[Number(picker.value)];
    if (!row) return;
    renderTapFlow(row.detail || row.analysis);
    if (row.detail || row.loading || tapLab.busy) return;
    row.loading = true;
    const status = document.createElement('p');
    status.textContent = 'Loading cursor positions at each tap…';
    $('tapFlowResults').append(status);
    try {
      row.detail = await api('/api/analyze', {method:'POST', activitySource:'tap', signal:AbortSignal.timeout(60000),
        body:JSON.stringify({replayPath:row.replay.path, area:row.area, tapOnly:true, viewOnly:true})});
      if (tapLab.results[Number(picker.value)] === row) renderTapFlow(row.detail);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      row.loading = false;
    }
  }
  function recordTapAreaEvidence() {
    const current = new Map();
    tapLab.timingDataMissing = 0;
    tapLab.timingDataSparse = 0;
    for (const {analysis, replay, area} of tapLab.results) {
      const player = analysis.replay?.playerName?.trim();
      const client = analysis.replay?.client;
      const aim = analysis.clickAim;
      if (!player || player.toLowerCase() === 'unknown player' || !client || !aim) continue;
      const onTimeAim = aim.byTiming?.onTime;
      if (!onTimeAim) { tapLab.timingDataMissing++; continue; }
      if (onTimeAim.measured < 5) { tapLab.timingDataSparse++; continue; }
      const group = JSON.stringify([player.toLowerCase(), client]);
      const totalCircles = Math.max(1, Number(analysis.summary?.circles) || onTimeAim.measured);
      const row = {trajectorySamples:onTimeAim.measured, trajectoryCoverage:onTimeAim.measured / totalCircles,
        meanAimErrorRadii:onTimeAim.sumErrorRadii / onTimeAim.measured,
        overshoots:onTimeAim.overshoots, undershoots:onTimeAim.undershoots,
        timing:analysis.tapTiming, area, player, group,
        map:analysis.replay.beatmapHash, mods:analysis.replay.mods};
      const identity = analysis.replayFileHash || replay.path;
      tapLab.evidence.set(identity, row);
      if (!current.has(group)) current.set(group, new Map());
      current.get(group).set(identity, row);
    }
    return current;
  }
  function renderTapAreaSuggestion() {
    const root = $('tapAreaSuggestion');
    root.replaceChildren();
    const add = (tag, text) => {
      const el = document.createElement(tag);
      el.textContent = text;
      root.append(el);
    };
    const median = values => {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    };
    const current = recordTapAreaEvidence();
    tapLab.suggested = null;
    if (!current.size) {
      add('strong', 'No area suggestion yet');
      if (tapLab.timingDataMissing) add('p', `${tapLab.timingDataMissing} saved plays lack the new aim-by-timing breakdown. Reinspect them to separate early and late taps from on-time aim.`);
      else if (tapLab.timingDataSparse) add('p', `${tapLab.timingDataSparse} plays had fewer than 5 on-time cursor positions. Inspect more plays with on-time taps.`);
      else add('p', 'Inspect some plays to measure cursor position and aim direction on on-time taps.');
      return;
    }
    const roundSize = value => Math.round(value * 100) / 100;
    const areaKey = ({width,height}) => `${roundSize(width)}x${roundSize(height)}`;
    const displayArea = ({width,height}) => `${width} × ${height}`;
    const selectedPlayer = $('tapReplayPlayer')?.value || 'all';
    const suggestedGroup = current.size === 1 ? current.keys().next().value :
      selectedPlayer !== 'all' ? [...current.keys()].find(key => JSON.parse(key)[0] === selectedPlayer) : null;
    for (const [group, rows] of current) {
      const plays = [...rows.values()];
      add('h3', `${plays[0].player} · ${plays.length} ${plays.length === 1 ? 'play' : 'plays'}`);
      const timingCounts = plays.reduce((sum, row) => {
        sum.early += Number(row.timing?.early) || 0;
        sum.onTime += Number(row.timing?.onTime) || 0;
        sum.late += Number(row.timing?.late) || 0;
        return sum;
      }, {early:0,onTime:0,late:0});
      add('p', `Tap timing: ${timingCounts.early} early · ${timingCounts.onTime} on time · ${timingCounts.late} late. Area direction uses on-time taps only.`);
      const qualifies = row => row.trajectorySamples >= 5 && row.trajectoryCoverage >= 0.5 &&
        Number.isFinite(row.meanAimErrorRadii) && Number.isFinite(row.overshoots) && Number.isFinite(row.undershoots);
      const eligible = [...tapLab.evidence.values()].filter(row => row.group === group && qualifies(row));
      const currentEligible = plays.filter(qualifies);
      const matches = new Map();
      for (const row of eligible) {
        const key = JSON.stringify([row.map, row.mods]);
        if (!matches.has(key)) matches.set(key, new Map());
        const areas = matches.get(key);
        const size = areaKey(row.area);
        if (!areas.has(size)) areas.set(size, []);
        areas.get(size).push(row);
      }
      const baselines = new Map();
      for (const row of currentEligible) {
        if (row.overshoots + row.undershoots < 5) continue;
        const key = areaKey(row.area);
        if (!baselines.has(key)) baselines.set(key, []);
        baselines.get(key).push(row);
      }
      let trial;
      for (const items of baselines.values()) {
        if (items.length < 3) continue;
        const count = items.reduce((sum, row) => sum + row.overshoots + row.undershoots, 0);
        const share = median(items.map(row => row.overshoots / (row.overshoots + row.undershoots)));
        const over = share > 0.5;
        const agreement = items.filter(row => over ? row.overshoots > row.undershoots : row.undershoots > row.overshoots).length / items.length;
        if (count < 30 || Math.max(share, 1 - share) < 0.65 || agreement < 0.75) continue;
        if (!trial || count > trial.count) trial = {items, over, count};
      }
      if (trial) {
        const baseline = trial.items[0].area;
        const factor = trial.over ? 1.05 : 0.95;
        const suggested = {width:roundSize(baseline.width * factor), height:roundSize(baseline.height * factor)};
        if (suggested.width > 0 && suggested.width <= 1000 && suggested.height > 0 && suggested.height <= 1000) {
          if (group === suggestedGroup) tapLab.suggested = suggested;
          add('strong', `Try ${displayArea(suggested)} mm as an experiment`);
          const usedPositions = trial.items.reduce((sum, row) => sum + row.trajectorySamples, 0);
          add('p', `${trial.over ? 'On on-time taps, your cursor aim consistently crossed past the circle' : 'On on-time taps, your cursor aim consistently fell short of the circle'} across ${trial.items.length} plays and ${usedPositions} tap positions on ${displayArea(baseline)} mm. Early and late taps stay visible above but do not decide area direction. A ${trial.over ? '5% larger area lowers sensitivity' : '5% smaller area raises sensitivity'}.`);
          continue;
        }
      }
      let comparison;
      for (const areas of matches.values()) {
        const candidates = [...areas.values()].filter(items => items.length >= 3 && items.reduce((sum, row) => sum + row.trajectorySamples, 0) >= 30)
          .map(items => ({area:items.at(-1).area, error:median(items.map(row => row.meanAimErrorRadii)), coverage:median(items.map(row => row.trajectoryCoverage)), plays:items.length}))
          .sort((a, b) => a.error - b.error);
        const [best, next] = candidates;
        if (!next) continue;
        const improvement = next.error - best.error;
        if (!comparison || improvement > comparison.improvement) comparison = {best, next, improvement};
      }
      if (!comparison) {
        add('strong', 'No area change suggested yet');
        add('p', `${currentEligible.length} of ${plays.length} unique plays qualify. Tap Flow needs at least 3 comparable plays and 30 on-time measured tap positions that agree on overaim or underaim. Plays with mods count.`);
        continue;
      }
      const {best, next, improvement} = comparison;
      if (next.error <= 0 || improvement / next.error < 0.05 || improvement < 0.03 || best.coverage < next.coverage - 0.05) {
        add('strong', 'The areas are too close to call');
        add('p', 'Try a few more plays on the same setup before changing areas.');
        continue;
      }
      if (group === suggestedGroup) tapLab.suggested = best.area;
      add('strong', `Try ${displayArea(best.area)} mm again`);
      add('p', `Median aim error was ${fmtNum(best.error, 2)} circle radii over ${best.plays} plays, versus ${fmtNum(next.error, 2)} on ${displayArea(next.area)} mm.`);
    }
  }
  function appendTapResult(analysis, replay, area) {
    const picker = $('tapReplayResultSelect');
    const title = analysis.beatmap?.title || replay.title || replay.name;
    const player = analysis.replay?.playerName || replay.playerName || 'Unknown player';
    picker.add(new Option(`${title} · ${player}`, String(tapLab.results.length)));
    tapLab.results.push({analysis, replay, area});
    picker.disabled = false;
  }
  function saveTapBatch() {
    try { localStorage.setItem(tapBatchStorageKey, JSON.stringify({
      results:tapLab.results.map(({analysis, replay, area}) => ({analysis, replay, area})),
      counts:{total:tapLab.batch.total, processed:tapLab.batch.processed, failed:tapLab.batch.failed},
    })); }
    catch { /* The tab still keeps the batch in memory. */ }
  }
  function restoreTapBatch() {
    try {
      const saved = JSON.parse(localStorage.getItem(tapBatchStorageKey));
      const results = Array.isArray(saved) ? saved : saved?.results;
      if (!Array.isArray(results) || !results.length) return;
      const valid = results.slice(0, maxCheckedReplays).filter(row => row?.replay?.path && row.analysis?.tapOnly && row.area?.width > 0 && row.area?.height > 0);
      if (!valid.length) return;
      $('tapReplayResultSelect').replaceChildren();
      for (const {analysis, replay, area} of valid) appendTapResult(analysis, replay, area);
      $('tapInspectStatus').textContent = `${valid.length} plays from your last Tap Flow inspection.`;
      const timingAware = valid.every(row => row.analysis.clickAim?.byTiming?.onTime);
      $('tapAreaSuggestion').textContent = timingAware
        ? 'Your last inspection is ready. Click Suggest area to use on-time taps.'
        : 'Saved results need a timing-aware reinspection before they can guide an area change.';
      renderTapFlow(valid[0].analysis);
      const counts = saved?.counts;
      const total = Number.isInteger(counts?.total) && counts.total >= valid.length && counts.total <= maxCheckedReplays ? counts.total : valid.length;
      const processed = Number.isInteger(counts?.processed) ? Math.min(total, Math.max(valid.length, counts.processed)) : valid.length;
      const failed = Number.isInteger(counts?.failed) ? Math.min(processed - valid.length, Math.max(0, counts.failed)) : 0;
      tapLab.batch = {total, processed, failed};
      renderTapBatchProgress();
    } catch { /* A missing or unreadable batch starts a fresh tab. */ }
  }
  function renderTapBatchProgress() {
    const batch = tapLab.batch;
    if (!batch) return;
    $('tapBatchProgressRegion').classList.remove('hidden');
    const bar = $('tapBatchProgressBar');
    bar.max = batch.total;
    bar.value = batch.processed;
    const inspected = tapLab.results.length;
    const pending = batch.total - batch.processed;
    const activeMap = tapLab.busy && batch.current && pending ? ` · ${batch.current}${batch.elapsed ? ` · ${batch.elapsed}s` : ''}` : '';
    $('tapBatchProgressSummary').textContent = `${batch.processed} of ${batch.total} processed${activeMap}`;
    const outcome = tapLab.busy ? '' : pending ? ' · Inspection paused' : ' · Finished';
    $('tapBatchProgressDetail').textContent = `${inspected} inspected · ${batch.failed} failed · ${pending} left${outcome}`;
  }
  async function inspectTapReplays() {
    if (tapLab.busy) return;
    const plays = [...tapLab.checked.values()];
    const status = $('tapInspectStatus');
    const area = inspectionArea();
    if (!area || !plays.length || plays.length > maxCheckedReplays) {
      status.textContent = !area ? 'Choose the area you used for these plays first.' : `Select up to ${maxCheckedReplays.toLocaleString()} replays.`;
      return;
    }
    tapLab.busy = true;
    tapLab.results = [];
    const batch = {total:plays.length, processed:0, failed:0, current:''};
    tapLab.batch = batch;
    tapLab.suggested = null;
    tapLab.progress.clear();
    for (const replay of plays) setTapProgress(replay.path, 'Queued', 0);
    const picker = $('tapReplayResultSelect');
    picker.replaceChildren();
    picker.disabled = true;
    status.textContent = '';
    $('tapAreaSuggestion').textContent = 'Inspecting selected plays…';
    renderTapFlow();
    renderTapSelection();
    renderTapBatchProgress();
    const failures = [];
    try {
      for (const replay of plays) {
        batch.current = replay.title || replay.name;
        const replayStarted = Date.now();
        const elapsedTimer = setInterval(() => {
          batch.elapsed = Math.floor((Date.now() - replayStarted) / 1000);
          renderTapBatchProgress();
        }, 1000);
        renderTapBatchProgress();
        setTapProgress(replay.path, 'Inspecting…', null);
        try {
          const analysis = await api('/api/analyze', {method:'POST', activitySource:'tap', signal:AbortSignal.timeout(60000),
            body:JSON.stringify({replayPath:replay.path, area, tapOnly:true, viewOnly:true, summaryOnly:true})});
          appendTapResult(analysis, replay, area);
          setTapProgress(replay.path, 'Inspected', 1);
          if (tapLab.results.length === 1) showTapResult();
        } catch (error) {
          failures.push(error.message);
          batch.failed++;
          setTapProgress(replay.path, error.message, 0);
          if (error.code === 'LOCAL_REQUEST_FAILED' && !await loadStatus()) break;
        } finally {
          clearInterval(elapsedTimer);
          batch.elapsed = 0;
          batch.processed++;
          renderTapBatchProgress();
        }
      }
      status.textContent = failures.length ? `First error: ${failures[0]}` : '';
      $('tapAreaSuggestion').textContent = tapLab.results.length ? 'Inspection complete. Click Suggest area to use these plays.' : 'No replays finished inspection. Try inspecting again.';
    } finally {
      tapLab.busy = false;
      if (tapLab.results.length) {
        recordTapAreaEvidence();
        saveTapBatch();
      }
      for (const [path, status] of tapLab.progress) if (status.text === 'Queued') setTapProgress(path, 'Inspection paused', 0);
      renderTapSelection();
      renderTapBatchProgress();
      void showTapResult();
    }
  }
  $('tapReplayRange').addEventListener('input', () => {
    $('tapReplayAgeValue').value = replayAgeLabel($('tapReplayRange').value);
    $('tapReplayRange').setAttribute('aria-valuetext', $('tapReplayAgeValue').value);
    updateTapControls();
  });
  for (const id of ['tapReplayClient', 'tapReplayRange']) $(id).addEventListener('change', () => {
    tapLab.rows = [];
    tapLab.scanning = true;
    $('tapInspectStatus').textContent = '';
    renderTapSelection();
    void loadTapReplays();
  });
  for (const id of ['tapReplaySource', 'tapReplayPlayer', 'tapReplaySearch']) {
    $(id).addEventListener(id === 'tapReplaySearch' ? 'input' : 'change', renderTapSelection);
  }
  $('tapReplaySelectAll').addEventListener('click', () => {
    for (const replay of tapVisibleReplays()) {
      if (tapLab.checked.size >= maxCheckedReplays) break;
      tapLab.checked.set(replay.path, replay);
    }
    renderTapSelection();
  });
  $('tapReplayClear').addEventListener('click', () => {
    tapLab.checked.clear();
    renderTapSelection();
  });
  $('tapChooseArea').addEventListener('click', () => {
    areaEditor.scrollIntoView({block:'nearest'});
    el.areaWidth.focus({preventScroll:true});
  });
  $('tapReplayResultSelect').addEventListener('change', () => {
    activity.record({kind: 'action', id: 'selectTapResult'});
    void showTapResult();
  });
  $('inspectTapReplays').addEventListener('click', inspectTapReplays);
  $('tapSuggestArea').addEventListener('click', () => {
    if (tapLab.busy || !tapLab.results.length) return;
    renderTapAreaSuggestion();
    renderTapAreaDiagrams();
  });
  $('stabilityRepeatCount').addEventListener('change', renderStability);

  function showWorkspaceView(view) {
    const nextMouseLab = view === 'mouse' || (view === 'settings' && mouseLab);
    if (nextMouseLab !== mouseLab && (comparing || importingManualReplays)) return;
    if (nextMouseLab !== mouseLab) {
      mouseLab = nextMouseLab;
      analysisRequest++;
      state.analysis = null;
      el.analysisResults.classList.add('hidden');
      el.analyzePrompt.classList.remove('hidden');
      el.analyzePrompt.querySelector('strong').textContent = 'Pick a replay to inspect';
      el.analyzePrompt.querySelector(':scope > span').textContent = 'The replay lab follows cursor trajectory and landing around each target.';
      el.analysisTitle.textContent = 'Replay breakdown';
      el.confidenceTag.textContent = '';
      checkedRecommendation = sessionRecommendation = null;
      $('viewAreaRecommendation').classList.add('hidden');
      renderHistory();
      renderRecommendation();
      void refreshSessionRecommendation().catch(() => {});
    }
    $('replayView').classList.toggle('hidden', view !== 'replays' && view !== 'mouse');
    $('mouseSensitivityEditor').classList.toggle('hidden', !mouseLab);
    areaEditor.classList.toggle('hidden', mouseLab);
    $('replayDevice').textContent = mouseLab ? 'Mouse' : 'Tablet';
    $('setupExperimentLabel').textContent = mouseLab ? 'SENSITIVITY EXPERIMENT' : 'AREA EXPERIMENT';
    $('setupAnalysisNote').textContent = mouseLab
      ? 'Sensitivity suggestions need repeated, comparable plays. One replay can?t tell us which sensitivity will feel best.'
      : 'Area suggestions need repeated, comparable plays. One replay can?t tell us which area will feel best.';
    $('setupNotebookTitle').textContent = mouseLab ? 'Sensitivity notebook' : 'Area notebook';
    $('viewAreaRecommendation').textContent = `View ${replaySetupName()} recommendation`;
    updateBatchControls();
    $('importView').classList.toggle('hidden', view !== 'imports');
    activity.record({kind: 'navigation', id: view});
    if (view === 'settings') activity.refresh();
    aimStraightness.setVisible(view === 'straightness');
    aimDiagnostics.setVisible(view === 'diagnostics');
    $('stabilityView').classList.toggle('hidden', view !== 'stability');
    $('tapFlowView').classList.toggle('hidden', view !== 'tap-flow');
    if (view === 'tap-flow') {
      updateTapControls();
      if (!replayFeeds.tap.pending && !tapLab.loaded) void loadTapReplays();
    }
    if (view === 'stability') renderStability();
    $('areaView').classList.toggle('hidden', view !== 'areas');
    $('settingsView').classList.toggle('hidden', view !== 'settings');
    const navigation = {replays:'replayNav',mouse:'mouseNav',imports:'importNav',straightness:'straightnessNav',diagnostics:'diagnosticsNav',stability:'stabilityNav',areas:'areasNav',settings:'settingsNav'};
    for (const [name,id] of Object.entries(navigation)) {
      const button = $(id);
      button.classList.toggle('active', view === name);
      if (view === name) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    $('activePageName').textContent = ({replays:'Replay Lab Tablet',mouse:'Replay Lab Mouse',imports:'Import replays',straightness:'Aim Straightness',diagnostics:'Aim Diagnostics',stability:'Aim stability',areas:'Tablet areas',settings:'Settings'})[view] || 'Replay lab';
    if (view === 'areas') $('areaEditorSlot').append(areaEditor);
    else if (view === 'tap-flow') $('tapAreaEditorSlot').append(areaEditor);
    else areaEditorHome.after(areaEditor);
    if (view === 'imports') {
      renderManualImports();
      if (!importingManualReplays && !$('loadImportRecommendations').disabled) void loadImportRecommendations();
    }
    renderAreaOverview();
    window.scrollTo(0, 0);
  }
  $('replayNav').addEventListener('click', () => showWorkspaceView('replays'));
  $('mouseNav').addEventListener('click', () => showWorkspaceView('mouse'));
  $('importNav').addEventListener('click', () => showWorkspaceView('imports'));
  for (const id of ['sessionEvidenceSettings', 'importEvidenceSettings']) {
    $(id).addEventListener('click', () => {
      showWorkspaceView('settings');
      $('comparisonSettingsTitle').focus();
      $('comparisonSettingsTitle').scrollIntoView({block: 'start'});
    });
  }
  $('diagnosticsNav').addEventListener('click', () => showWorkspaceView('diagnostics'));
  $('straightnessNav').addEventListener('click', () => showWorkspaceView('straightness'));
  $('stabilityNav').addEventListener('click', () => showWorkspaceView('stability'));
  $('areasNav').addEventListener('click', () => showWorkspaceView('areas'));
  $('settingsNav').addEventListener('click', () => showWorkspaceView('settings'));
  for (const link of document.querySelectorAll('[data-credit-link]')) {
    link.addEventListener('click', async event => {
      if (!window.__TAURI__?.core?.invoke) return;
      event.preventDefault();
      try {
        await window.__TAURI__.core.invoke('open_credit_link', {link: link.dataset.creditLink});
      } catch {
        showToast('Could not open your browser.', true);
      }
    });
  }
  function updateMapStyleSetting() {
    $('mapStyleToggle').setAttribute('aria-pressed', String(mapStyleEnabled));
    $('mapStyleToggle').textContent = mapStyleEnabled ? 'Disable' : 'Enable';
    $('mapStyleSettingStatus').textContent = mapStyleEnabled ? 'On' : 'Off';
    renderMapStyle(state.mapStyle);
  }
  updateMapStyleSetting();
  $('mapStyleToggle').addEventListener('click', () => {
    mapStyleEnabled = !mapStyleEnabled;
    activity.record({kind: 'setting', id: 'mapStyleToggle', value: Number(mapStyleEnabled)});
    try { localStorage.setItem(mapStyleSettingKey, String(mapStyleEnabled)); } catch { /* Setting still applies for this session. */ }
    updateMapStyleSetting();
    if (mapStyleEnabled && state.analysis) void refreshCurrentMapStyle();
  });
  $('aimMapThreshold').addEventListener('input', () => {
    const value = Number($('aimMapThreshold').value);
    $('aimMapThresholdValue').textContent = `Above ${value}%`;
    $('selectAimMaps').textContent = `Select aim maps above ${value}%`;
  });
  $('selectAimMaps').addEventListener('click', selectAimMaps);
  for (const id of comparisonSettingIds) $(id).addEventListener('change', saveComparisonSettings);
  for (const id of ['checkStrictness', 'areaStrictness']) {
    $(id).addEventListener('input', event => {
      $('checkStrictness').value = event.currentTarget.value;
      applyStrictnessPreset();
    });
    $(id).addEventListener('change', saveComparisonSettings);
  }
  $('useMeasuredResize').addEventListener('change', saveComparisonSettings);
  $('resetComparisonSettings').addEventListener('click', () => {
    $('checkStrictness').value = '3';
    applyStrictnessPreset();
    saveComparisonSettings();
  });
  $('suggestFromHistory').addEventListener('click', async () => {
    if (comparing) return;
    const button = $('suggestFromHistory');
    const status = $('areaSuggestionStatus');
    button.disabled = true;
    status.textContent = 'Calculating from this session’s inspected plays…';
    try {
      if (!await refreshSessionRecommendation()) return;
      status.textContent = `Calculated from ${sessionRecommendation.plays} plays inspected in this session.`;
    } catch (error) {
      status.textContent = error.message || 'Could not calculate the suggestion. Try again when the app reconnects.';
    } finally { button.disabled = comparing; }
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); el.searchInput.focus(); }
    if (event.key === 'Escape' && document.activeElement === el.searchInput) { el.searchInput.value = ''; renderReplayList(); el.searchInput.blur(); }
  });

  (async () => {
    restoreComparisonSettings();
    try {
      const current = JSON.parse(localStorage.getItem('orbit-current-area'));
      if (current) for (const [field, input] of [['name', el.areaName], ['width', el.areaWidth], ['height', el.areaHeight]]) {
        if (typeof current[field] === 'string') input.value = current[field];
      }
    } catch { /* Keep the default editor values. */ }
    el.replayAgeValue.value = replayAgeLabel(el.replayAgeRange.value);
    updateAreaRatio();
    const connected = await loadStatus();
    if (!connected) scheduleReconnect();
    void checkReplayRevision();
    if (connected) await Promise.all([loadReplays(), loadAreas(), loadHistory()]);
  })();
})();
