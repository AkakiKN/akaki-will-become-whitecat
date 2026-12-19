'use strict';

const aimStraightness = (() => {
  const get = id => document.getElementById(id);
  const plot = get('straightnessPlot');
  const picker = get('straightnessExample');
  const status = get('straightnessStatus');
  const results = get('straightnessResults');
  const percent = value => `${value.toFixed(1)}%`;
  let summary;
  let visible = false;
  let request = 0;

  function svg(tag, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    plot.append(node);
    return node;
  }

  function draw() {
    const {legs, bend_pct: bend} = summary;
    const selected = picker.value === '' ? undefined : legs[Number(picker.value)];
    const count = Math.min(legs.length, 96);
    const overlay = Array.from({length: count}, (_, i) => legs[Math.floor(i * legs.length / count)]);
    const shown = selected && !overlay.includes(selected) ? [...overlay, selected] : overlay;
    get('straightnessOverlayCount').textContent = `${shown.length} of ${legs.length} paths shown`;

    let left = 0, right = 100, height = Math.max(19, bend);
    for (const leg of shown) {
      for (const [x, y] of leg.points) {
        left = Math.min(left, x * 100);
        right = Math.max(right, x * 100);
        height = Math.max(height, Math.abs(y * 100));
      }
    }
    plot.replaceChildren();
    plot.setAttribute('viewBox', `${left - 8} ${-height - 6} ${right - left + 16} ${2 * height + 12}`);
    svg('rect', {x: 0, y: -bend, width: 100, height: bend * 2, class: 'straightness-band'});
    for (const x of [0, 25, 50, 75, 100]) {
      svg('line', {x1: x, x2: x, y1: -height, y2: height, class: 'straightness-grid'});
    }
    for (const y of [-bend, bend]) {
      if (bend > 0) svg('line', {x1: 0, x2: 100, y1: y, y2: y, class: 'straightness-band-edge'});
    }
    svg('line', {x1: 0, x2: 100, y1: 0, y2: 0, class: 'straightness-reference'});

    function path(leg, className) {
      svg('polyline', {
        points: leg.points.map(([x, y]) => `${(x * 100).toFixed(3)},${(y * 100).toFixed(3)}`).join(' '),
        class: className,
      });
    }
    for (const leg of overlay) if (leg !== selected) path(leg, 'straightness-path');
    if (selected) {
      path(selected, 'straightness-selected');
      const [x, y] = selected.points[selected.peak].map(value => value * 100);
      svg('line', {x1: x, x2: x, y1: 0, y2: y, class: 'straightness-peak'});
      svg('circle', {cx: x, cy: y, r: 0.62, class: 'straightness-peak-dot'});
    }
    for (const x of [0, 100]) svg('circle', {cx: x, cy: 0, r: 0.56, class: 'straightness-end'});
    get('straightnessDetail').textContent = selected
      ? `Note ${selected.note} · ${selected.incoming ? 'Toward' : 'Away from'} the stop · ${percent(selected.bend_pct)} peak bend · ${percent(selected.efficiency_pct)} efficiency`
      : 'Choose a leg to highlight its path and measure its widest bend.';
  }

  async function refresh() {
    const current = ++request;
    summary = undefined;
    plot.replaceChildren();
    picker.replaceChildren();
    results.classList.add('hidden');
    status.textContent = 'Reading retained replay traces…';
    try {
      const data = await activity.straightness();
      if (current !== request) return;
      if (!data?.legs.length) {
        status.textContent = !data ? 'Replay trace history is available in the desktop app.'
          : data.traces ? `No usable legs in ${data.traces} retained traces (${data.excluded_legs} excluded).`
          : 'No replay traces retained yet. Inspect a replay with recording enabled to collect paths.';
        return;
      }
      summary = data;
      get('straightnessBend').textContent = percent(data.bend_pct);
      get('straightnessEfficiency').textContent = percent(data.efficiency_pct);
      get('straightnessLegs').textContent = data.legs.length.toLocaleString();
      get('straightnessCounts').textContent = `${data.traces} traces · ${data.replays} replays · ${data.excluded_legs} legs excluded`;
      picker.replaceChildren(new Option('All paths', ''));
      for (const [i, leg] of data.legs.entries()) {
        picker.add(new Option(`Leg ${i + 1} · Note ${leg.note} · ${leg.incoming ? 'Incoming' : 'Outgoing'} · ${percent(leg.bend_pct)} bend`, String(i)));
      }
      draw();
      status.textContent = '';
      results.classList.remove('hidden');
    } catch {
      if (current === request) status.textContent = 'Could not read retained replay traces.';
    }
  }

  picker.addEventListener('change', draw);
  document.addEventListener('straightness-history-changed', () => {
    if (visible) void refresh();
  });
  return {
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      get('straightnessView').classList.toggle('hidden', !visible);
      if (visible) {
        get('straightnessTitle').focus();
        void refresh();
      } else {
        request++;
        summary = undefined;
        plot.replaceChildren();
        picker.replaceChildren();
        results.classList.add('hidden');
      }
    },
  };
})();

