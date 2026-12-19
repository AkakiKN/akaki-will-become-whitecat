'use strict';

const activity = (() => {
  const invoke = window.__TAURI__?.core.invoke;
  let queue = Promise.resolve();
  let epoch = 0;
  let paused = false;
  let busy = false;
  let writeFailed = false;
  const get = id => document.getElementById(id);
  const names = ['Overaim', 'Underaim', 'Side only', 'Side and under', 'Side and over', 'Centered / good', 'Uncertain', 'Skip', 'Slight underaim', 'Slight overaim'];

  function enqueue(command, args) {
    const result = queue.then(() => invoke(command, args));
    queue = result.catch(() => {});
    return result;
  }

  function record(event, startedEpoch = epoch) {
    if (!invoke || busy || paused || startedEpoch !== epoch) return;
    void enqueue('activity_record', {event}).catch(() => {
      writeFailed = true;
      get('activityStatus').textContent = 'Some activity could not be saved.';
    });
  }

  function matrix(title, rows, columns, values) {
    const table = document.createElement('table');
    const caption = table.createCaption();
    caption.textContent = title;
    const header = table.createTHead().insertRow();
    for (const column of columns) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = column;
      header.append(cell);
    }
    const body = table.createTBody();
    values.forEach((counts, index) => {
      const row = body.insertRow();
      const label = document.createElement('th');
      label.scope = 'row';
      label.textContent = rows[index];
      row.append(label);
      for (const count of counts) row.insertCell().textContent = count;
    });
    return table;
  }

  async function refresh() {
    if (!invoke) return;
    const summary = await enqueue('activity_summary');
    paused = summary.paused;
    get('activityToggle').textContent = paused ? 'Resume recording' : 'Pause recording';
    get('activityStatus').textContent = [
      paused ? 'Recording paused.' : 'Recording active.',
      `${summary.events} retained events.`,
      writeFailed ? 'Some activity could not be saved.' : '',
    ].filter(Boolean).join(' ');
    get('activitySummary').replaceChildren(
      matrix('Measurements by your label', names,
        ['Your label', 'Count', 'Inside circle', 'Mean along (radii)', 'Mean lateral (radii)',
          'Mean radial (radii)', 'Mean severity'],
        summary.labels.map(row => {
          const mean = sum => row.count ? (sum / row.count).toFixed(2) : '?';
          return [row.count, row.inside, mean(row.along_radii), mean(row.lateral_radii),
            mean(row.radial_radii), mean(row.severity)];
        }))
    );
    document.dispatchEvent(new Event('straightness-history-changed'));
  }

  function reportError() {
    get('activityStatus').textContent = 'Could not update activity history.';
  }

  async function change(command, args) {
    if (!invoke || busy) return;
    busy = true;
    epoch++;
    get('activityToggle').disabled = get('activityClear').disabled = true;
    try {
      await enqueue(command, args);
      if (command === 'activity_clear') writeFailed = false;
      document.dispatchEvent(new Event('straightness-history-changed'));
      await refresh();
    } catch {
      reportError();
    } finally {
      busy = false;
      get('activityToggle').disabled = false;
      get('activityClear').disabled = false;
    }
  }

  get('activityToggle').addEventListener('click', () =>
    void change('activity_set_paused', {pause: !paused}));
  get('activityClear').addEventListener('click', () => {
    if (window.confirm('Clear all retained local activity history?')) void change('activity_clear');
  });

  // Attach only to named controls. Dynamic controls use explicit hooks in app.js.
  const buttons = [
    'refreshButton', 'rescanButton', 'chooseImportFiles', 'importSelectAll', 'importClearSelection',
    'clearImportQueue', 'inspectImported', 'loadImportRecommendations', 'deleteImportProfile',
    'compareReplays', 'viewAreaRecommendation', 'selectReplaysInRange', 'clearCheckedReplays',
    'selectAimMaps', 'toggleAllAimPaths', 'clearMapNoteSelection', 'saveAreaButton', 'deleteAreaPreset',
    'pathButton', 'stablePathButton', 'lazerPathButton', 'tapReplaySelectAll', 'tapReplayClear',
    'tapChooseArea', 'inspectTapReplays', 'tapSuggestArea', 'suggestFromHistory',
    'resetComparisonSettings', 'showMoreReplays',
  ];
  for (const id of buttons) {
    get(id)?.addEventListener('click', () => record({kind: 'action', id}));
  }
  for (const id of ['checkStrictness', 'areaStrictness', 'checkMinSamples', 'checkMinCoverage', 'checkMinPlays',
    'checkMinStopsPerPlay', 'checkMinTotalStops', 'checkMinDirectionShare', 'checkMinAgreement',
    'useMeasuredResize', 'aimMapThreshold', 'mouseSensitivity']) {
    get(id).addEventListener('change', event => {
      const input = event.currentTarget;
      const value = input.type === 'checkbox' ? Number(input.checked) : Number(input.value);
      if (input.value !== '' && Number.isFinite(value)) record({kind: 'setting', id: id === 'areaStrictness' ? 'checkStrictness' : id, value});
    });
  }

  if (invoke) {
    get('activityToggle').disabled = get('activityClear').disabled = true;
    void refresh().then(() => {
      get('activityToggle').disabled = get('activityClear').disabled = false;
    }).catch(reportError);
  }
  return {
    record,
    refresh: () => void refresh().catch(reportError),
    epoch: () => busy || paused ? -1 : epoch,
    tracesSampled(count, unavailable) {
      if (unavailable) {
        writeFailed = true;
        get('activityStatus').textContent = 'Some replay traces could not be saved.';
      }
      if (!paused && !busy && count > 0) document.dispatchEvent(new Event('straightness-history-changed'));
    },
    straightness: () => invoke ? enqueue('activity_straightness') : Promise.resolve(null),
  };
})();
