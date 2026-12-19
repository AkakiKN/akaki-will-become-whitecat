use crate::review::{Sample, Trace};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
pub struct Leg {
    note: usize,
    incoming: bool,
    points: Vec<[f64; 2]>,
    peak: usize,
    bend_pct: f64,
    efficiency_pct: f64,
}

#[derive(Serialize)]
struct DiagnosticStop {
    replay_group: usize,
    bend_pct: f64,
    outside: bool,
    along_radii: f64,
    lateral_radii: f64,
    radial_radii: f64,
    late_drift: Option<bool>,
}

#[derive(Serialize)]
pub struct Straightness {
    traces: usize,
    replays: usize,
    excluded_legs: usize,
    bend_pct: Option<f64>,
    efficiency_pct: Option<f64>,
    legs: Vec<Leg>,
    diagnostic_stops: Vec<DiagnosticStop>,
}

pub fn summarize(samples: impl IntoIterator<Item = Sample>) -> Straightness {
    let mut keys = HashSet::new();
    let mut replays = std::collections::HashMap::new();
    let mut diagnostic_stops = Vec::new();
    let mut legs = Vec::new();
    for mut sample in samples {
        if !keys.insert((sample.trace.replay, sample.trace.note)) {
            continue;
        }
        let next_group = replays.len();
        let replay_group = *replays.entry(sample.trace.replay).or_insert(next_group);
        sample.refresh_landing();
        if let Some(leg) = measure(&sample.trace, true) {
            let measurement = &sample.measurement;
            diagnostic_stops.push(DiagnosticStop {
                replay_group,
                bend_pct: leg.bend_pct,
                outside: !measurement.inside,
                along_radii: measurement.along_radii,
                lateral_radii: measurement.lateral_radii,
                radial_radii: measurement.radial_radii,
                late_drift: late_drift(&sample),
            });
            legs.push(leg);
        }
        legs.extend(measure(&sample.trace, false));
    }
    Straightness {
        traces: keys.len(),
        replays: replays.len(),
        excluded_legs: keys.len() * 2 - legs.len(),
        bend_pct: median(legs.iter().map(|leg| leg.bend_pct)),
        efficiency_pct: median(legs.iter().map(|leg| leg.efficiency_pct)),
        legs,
        diagnostic_stops,
    }
}

// Compare with the recorded position nearest 30 ms before the detected stop.
fn late_drift(sample: &Sample) -> Option<bool> {
    let trace = &sample.trace;
    let (_, x, y) = trace.frames.iter().rev().copied()
        .take_while(|frame| frame.0 >= trace.stop_ms.saturating_sub(40))
        .filter(|frame| frame.0 < trace.stop_ms && trace.stop_ms - frame.0 >= 20)
        .min_by_key(|frame| (trace.stop_ms - frame.0).abs_diff(30))?;
    let [tx, ty] = trace.notes[1];
    let earlier = (x - tx).hypot(y - ty) / trace.radius;
    Some(sample.measurement.radial_radii - earlier >= 0.25)
}

fn median(values: impl Iterator<Item = f64>) -> Option<f64> {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable_by(f64::total_cmp);
    let last = values.len().checked_sub(1)?;
    Some((values[last / 2] + values[values.len() / 2]) / 2.0)
}

fn measure(trace: &Trace, incoming: bool) -> Option<Leg> {
    let [sx, sy] = trace.stop;
    let stop = (trace.stop_ms, sx, sy);
    let mut frames = Vec::with_capacity(trace.frames.len() + 1);
    if !incoming {
        frames.push(stop);
    }
    frames.extend(trace.frames.iter().copied().filter(|frame| {
        if incoming {
            frame.0 < stop.0
        } else {
            frame.0 > stop.0
        }
    }));
    if incoming {
        frames.push(stop);
    }
    let &(start, x, y) = frames.first()?;
    let &(end, ex, ey) = frames.last()?;
    let dx = ex - x;
    let dy = ey - y;
    let chord = dx.hypot(dy);
    if frames.len() < 4 || end.saturating_sub(start) < 30 || chord < trace.radius.max(24.0) {
        return None;
    }

    let mut length = 0.0;
    let mut moving_steps = 0;
    for pair in frames.windows(2) {
        let [(t0, x0, y0), (t1, x1, y1)] = [pair[0], pair[1]];
        if t1 <= t0 || t1 - t0 > 100 {
            return None;
        }
        let step = (x1 - x0).hypot(y1 - y0);
        length += step;
        moving_steps += usize::from(step >= 1.0);
    }
    if moving_steps < 3 || !length.is_finite() {
        return None;
    }

    // Rotate the observed chord onto the horizontal axis and scale both axes equally.
    let ux = dx / chord;
    let uy = dy / chord;
    let points: Vec<_> = frames
        .iter()
        .map(|&(_, px, py)| {
            let rx = (px - x) / chord;
            let ry = (py - y) / chord;
            [rx * ux + ry * uy, ry * ux - rx * uy]
        })
        .collect();
    let (peak, point) = points
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a[1].abs().total_cmp(&b[1].abs()))?;
    Some(Leg {
        note: trace.note,
        incoming,
        bend_pct: point[1].abs() * 100.0,
        efficiency_pct: (chord / length).min(1.0) * 100.0,
        points,
        peak,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn splits_at_stop_and_measures_each_chord() {
        let mut trace = Trace {
            replay: Uuid::nil(),
            note: 2,
            frames: vec![
                (0, 0., 0.),
                (10, 10., 0.),
                (20, 20., 0.),
                (30, 30., 0.),
                (40, 100., 100.), // The stored landing replaces the frame at the split.
                (50, 45., 10.),
                (60, 50., 20.),
                (70, 45., 30.),
                (80, 40., 40.),
            ],
            notes: [[0., 0.], [40., 0.], [40., 40.]],
            note_ms: [0, 40, 80],
            radius: 15.,
            stop: [40., 0.],
            stop_ms: 40,
        };
        let in_leg = measure(&trace, true).unwrap();
        let out_leg = measure(&trace, false).unwrap();
        assert_eq!((in_leg.bend_pct, in_leg.efficiency_pct), (0., 100.));
        assert_eq!(out_leg.bend_pct, 25.);
        assert!(out_leg.efficiency_pct < 100.);
        assert_eq!(
            median([in_leg.bend_pct, out_leg.bend_pct].into_iter()),
            Some(12.5)
        );

        for (_, x, _) in &mut trace.frames {
            *x = 80. - *x;
        }
        assert_eq!(measure(&trace, false).unwrap().bend_pct, 25.);
        trace.frames[8].0 = 200;
        assert!(measure(&trace, false).is_none());
        trace.radius = 50.;
        assert!(measure(&trace, true).is_none());
        assert_eq!(median(std::iter::empty()), None);
    }
}
