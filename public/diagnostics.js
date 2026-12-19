'use strict';

const aimDiagnostics = (() => {
  const get = id => document.getElementById(id);
  const status = get('diagnosticsStatus');
  const results = get('diagnosticsResults');
  let visible = false;
  let request = 0;

  const replayCount = stops => new Set(stops.map(stop => stop.replay_group)).size;
  const enough = (stops, minimum) => stops.length >= minimum && replayCount(stops) >= 3;
  const outside = stop => stop.outside;
  const percent = (count, total) => Math.round(100 * count / total);
  function node(tag, value, className) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = value;
    return element;
  }

  function render(stops, traceCount) {
    const scope = `${stops.length} usable incoming legs from ${replayCount(stops)} replays · ${traceCount} retained traces.`;
    if (!enough(stops, 30)) {
      status.textContent = `Insufficient evidence. ${scope} Collect at least 30 usable incoming legs across 3 replays by inspecting replays with local activity recording enabled.`;
      return;
    }
    const cards = [];
    function comparison(title, detail, groups, practice) {
      cards.push({title, detail, groups, practice});
    }
    function compareRates(title, detail, a, b, labelA, labelB, practice) {
      if (!enough(a, 15) || !enough(b, 15)) return;
      const aOutside = a.filter(outside);
      const bOutside = b.filter(outside);
      const gap = aOutside.length / a.length - bOutside.length / b.length;
      comparison(title, detail, [[labelA, aOutside.length, a.length], [labelB, bOutside.length, b.length]],
        gap >= 0.15 && aOutside.length >= 5 && replayCount(aOutside) >= 3
          ? {text: practice, weight: gap * a.length} : null);
    }

    compareRates('Path bend and outside stops',
      'Bend is peak sideways deviation as a share of the incoming leg’s direct distance. High bend is 15% or more. Straighter paths are 5% or less. Middle bends are omitted.',
      stops.filter(stop => stop.bend_pct >= 15), stops.filter(stop => stop.bend_pct <= 5),
      'High bend · outside stops', 'Straighter · outside stops',
      'Repeat wide jumps at a comfortable tempo. Try a more direct route on the same pattern and compare where the cursor stops.');

    const misses = stops.filter(outside);
    const lateral = stop => Math.abs(stop.lateral_radii) > Math.abs(stop.along_radii);
    const forward = stop => !lateral(stop) && stop.along_radii >= 0;
    const backward = stop => !lateral(stop) && stop.along_radii < 0;
    if (enough(misses, 10)) {
      const directions = [
        ['Lateral', misses.filter(lateral), 'Practice alternating diagonals slowly and use the circle center as the endpoint.'],
        ['Overshoot', misses.filter(forward), 'Repeat long jumps at a lower tempo and try stopping closer to the center.'],
        ['Undershoot', misses.filter(backward), 'Repeat spaced jumps and aim to finish each movement at the center before leaving.'],
      ].sort((a, b) => b[1].length - a[1].length);
      const [, leading, cue] = directions[0];
      comparison('Outside stop direction', 'Direction uses the dominant error component relative to the measured approach.',
        directions.map(([label, group]) => [label, group.length, misses.length]),
        replayCount(leading) >= 3 && leading.length >= 0.5 * misses.length
          ? {text: cue, weight: leading.length - directions[1][1].length} : null);
    }

    compareRates('Late outward drift',
      'Drift means the stop ended at least ¼ circle radius farther from center than a recorded position 20–40 ms earlier.',
      stops.filter(stop => stop.late_drift === true), stops.filter(stop => stop.late_drift === false),
      'Outward drift · outside stops', 'Other measured legs · outside stops',
      'Repeat isolated jumps slowly and pay attention to the final approach. Practice settling near center before moving to the next circle.');

    const centered = stops.filter(stop => stop.radial_radii <= 0.5);
    const mixedReplays = new Set(misses.map(stop => stop.replay_group));
    const repeatedMix = replayCount(centered.filter(stop => mixedReplays.has(stop.replay_group)));
    if (enough(centered, 8) && enough(misses, 8) && repeatedMix >= 3) {
      comparison('Stop placement consistency',
        `Both near-center and outside stops appeared in ${repeatedMix} of ${replayCount(stops)} replays with usable legs.`,
        [['Within half a radius', centered.length, stops.length], ['Outside the circle', misses.length, stops.length]],
        {text: 'Repeat one short jump pattern at a fixed tempo. Compare the spread of stop positions across passes before increasing speed.', weight: Math.min(centered.length, misses.length)});
    }

    cards.sort((a, b) => (b.practice?.weight || 0) - (a.practice?.weight || 0));
    status.textContent = !cards.length
      ? `${scope} Insufficient evidence for a pattern comparison. Rate comparisons need at least 15 legs across 3 replays in each group.`
      : `${scope} ${cards.some(card => card.practice) ? 'Practice cues appear first.' : 'No pattern was strong enough to prioritize a practice cue.'}`;
    for (const {title, detail, groups, practice} of cards) {
      const card = node('article', '', 'panel diagnostics-card');
      card.append(node('h2', title), node('p', detail));
      for (const [label, count, total] of groups) {
        const rate = percent(count, total);
        const row = node('div', '', 'diagnostics-row');
        row.append(node('span', label), node('strong', `${count}/${total} · ${rate}%`));
        const track = node('div', '', 'diagnostics-track');
        track.setAttribute('aria-hidden', 'true');
        const fill = node('div', '', 'diagnostics-fill');
        fill.style.width = `${rate}%`;
        track.append(fill);
        card.append(row, track);
      }
      if (practice) card.append(node('p', practice.text, 'diagnostics-practice'));
      results.append(card);
    }
  }

  async function refresh() {
    const current = ++request;
    results.replaceChildren();
    status.textContent = 'Reading retained replay traces…';
    try {
      const data = await activity.straightness();
      if (request !== current) return;
      if (data) render(data.diagnostic_stops, data.traces);
      else status.textContent = 'Replay trace history is available in the desktop app.';
    } catch {
      if (request === current) status.textContent = 'Could not read retained replay traces.';
    }
  }

  document.addEventListener('straightness-history-changed', () => {
    if (visible) void refresh();
  });
  return {
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      get('diagnosticsView').classList.toggle('hidden', !visible);
      if (visible) {
        get('diagnosticsTitle').focus();
        void refresh();
      } else {
        request++;
        results.replaceChildren();
      }
    },
  };
})();
