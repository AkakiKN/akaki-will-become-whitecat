use crate::approach::find_approach_axis;
use crate::parser::{Analysis, Beatmap, Frame, Replay};
use crate::trajectory::{find_landing, Point};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const MAX_DURATION: i64 = 10_000;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Label {
    Over,
    Under,
    Side,
    SideUnder,
    SideOver,
    Centered,
    Uncertain,
    Skip,
    SlightUnder,
    SlightOver,
}

impl Label {
    pub const COUNT: usize = Self::SlightOver as usize + 1;

    pub fn applies_to(self, inside: bool) -> bool {
        match self {
            Self::SlightUnder | Self::SlightOver => inside,
            Self::Under | Self::Over => !inside,
            _ => true,
        }
    }
    pub fn index(self) -> usize {
        self as usize
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Trace {
    pub replay: Uuid,
    pub note: usize,
    pub frames: Vec<(u16, f64, f64)>,
    pub notes: [[f64; 2]; 3],
    pub note_ms: [u16; 3],
    pub radius: f64,
    pub stop: [f64; 2],
    pub stop_ms: u16,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Measurement {
    pub along_px: f64,
    pub lateral_px: f64,
    pub radial_px: f64,
    pub along_radii: f64,
    pub lateral_radii: f64,
    pub radial_radii: f64,
    pub inside: bool,
    pub severity: f64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub trace: Trace,
    pub measurement: Measurement,
}

impl Measurement {
    fn from_distances(along_px: f64, lateral_px: f64, radial_px: f64, radius: f64) -> Self {
        let radial_radii = radial_px / radius;
        let inside = radial_radii <= 1.0;
        Self {
            along_px,
            lateral_px,
            radial_px,
            along_radii: along_px / radius,
            lateral_radii: lateral_px / radius,
            radial_radii,
            inside,
            severity: if inside { radial_radii * 0.5 } else { radial_radii - 0.5 },
        }
    }
}

#[derive(Serialize)]
pub struct AnnotationFeedback {
    #[serde(flatten)]
    pub measurement: Measurement,
    pub incoming: Option<crate::trajectory::Incoming>,
}

impl Sample {
    pub fn incoming(&self) -> Option<crate::trajectory::Incoming> {
        let trace = &self.trace;
        let frames: Vec<_> = trace.frames.iter().map(|&(time, x, y)| Frame {
            time_ms: i64::from(time), x, y, keys: 0,
        }).collect();
        crate::trajectory::incoming(
            &frames, f64::from(trace.stop_ms), trace.stop, trace.notes[1], trace.radius,
        )
    }


    pub fn refresh_landing(&mut self) {
        let trace = &mut self.trace;
        let frames: Vec<_> = trace.frames.iter().map(|&(time, x, y)| Frame {
            time_ms: i64::from(time), x, y, keys: 0,
        }).collect();
        let [_, [tx, ty], [nx, ny]] = trace.notes;
        let radius = trace.radius;
        let Some(result) = find_landing(
            &frames, i64::from(trace.note_ms[1]), Point { x: tx, y: ty },
            Some(Point { x: nx, y: ny }), radius,
        ) else { return; };
        let landing = result.landing;
        let stop_ms = landing.time_ms.round() as u16;
        let stop = [landing.x, landing.y];
        if stop_ms <= frames[0].time_ms as u16
            || stop_ms >= frames[frames.len() - 1].time_ms as u16
            || (stop_ms == trace.stop_ms && stop == trace.stop)
        {
            return;
        }
        let Some(approach) = find_approach_axis(
            &frames, result.path_start, landing.path_index.round() as usize, tx, ty, radius,
        ) else { return; };
        let axis = approach.axis;
        let dx = landing.x - tx;
        let dy = landing.y - ty;
        self.measurement = Measurement::from_distances(
            dx * axis.x + dy * axis.y, axis.x * dy - axis.y * dx, dx.hypot(dy), radius,
        );
        trace.stop = stop;
        trace.stop_ms = stop_ms;
    }
}

pub fn replay_id(salt: Uuid, replay_hash: &str) -> Uuid {
    let digest = Sha256::new()
        .chain_update(salt.as_bytes())
        .chain_update(replay_hash)
        .finalize();
    uuid::Builder::from_custom_bytes(digest[..16].try_into().unwrap()).into_uuid()
}

pub fn sample_replay(
    replay: &Replay,
    map: &Beatmap,
    analysis: &Analysis,
    id: Uuid,
    excluded: impl Fn(usize) -> bool,
) -> Vec<Sample> {
    let Some(first_note) = map.hit_objects.iter().map(|object| object.time_ms).min() else {
        return Vec::new();
    };
    // Stable can reset its clock during the intro. Keep the original frame
    // order and accept a reset only while every preceding frame is pre-map.
    let mut start_frame = 0;
    let mut before_play = true;
    for (index, pair) in replay.frames.windows(2).enumerate() {
        before_play &= pair[0].time_ms < first_note;
        if pair[0].time_ms > pair[1].time_ms {
            if !before_play {
                return Vec::new();
            }
            start_frame = index + 1;
        }
    }
    let gameplay = &replay.frames[start_frame..];
    // Random priorities provide sampling without replacement in one pass.
    let mut selected = Vec::new();
    let count = 3 + usize::from(Uuid::new_v4().as_bytes()[0] & 1);
    for event in &analysis.events {
        let index = event.object_index;
        if excluded(index) {
            continue;
        }
        let Some(previous) = index.checked_sub(1).and_then(|i| map.hit_objects.get(i)) else {
            continue;
        };
        let Some(next) = map.hit_objects.get(index + 1) else {
            continue;
        };
        if previous.kind != "circle" || next.kind != "circle" {
            continue;
        }
        let aim = &event.aim;
        let (Some(stop), Some(radius), Some(along_px), Some(lateral_radii), Some(radial_px)) = (
            &aim.stop,
            aim.target.radius,
            aim.trajectory.signed_landing_error_px,
            aim.trajectory.signed_cross_track_screen_y_down_radii,
            aim.distance_px,
        ) else {
            continue;
        };
        if ![
            radius,
            along_px,
            lateral_radii,
            radial_px,
            stop.x,
            stop.y,
            aim.target.x,
            aim.target.y,
            previous.x,
            previous.y,
            next.x,
            next.y,
        ]
        .iter()
        .all(|value| value.is_finite())
            || radius <= 0.0
        {
            continue;
        }
        let Some(stop_ms) = stop.time_ms else {
            continue;
        };
        let start = previous.time_ms;
        let Some(duration) = next.time_ms.checked_sub(start) else {
            continue;
        };
        if !(1..=MAX_DURATION).contains(&duration)
            || !(start < stop_ms && stop_ms < next.time_ms)
            || !(start < event.target_time_ms && event.target_time_ms < next.time_ms)
        {
            continue;
        }
        let first = gameplay.partition_point(|f| f.time_ms < start);
        let last = gameplay.partition_point(|f| f.time_ms <= next.time_ms);
        let frames = &gameplay[first..last];
        if frames.len() < 4
            || frames[0].time_ms >= stop_ms
            || frames[frames.len() - 1].time_ms <= stop_ms
            || frames[0].time_ms - start > 100
            || next.time_ms - frames[frames.len() - 1].time_ms > 100
            || frames
                .windows(2)
                .any(|pair| pair[1].time_ms - pair[0].time_ms > 100)
        {
            continue;
        }

        let priority = Uuid::new_v4();
        if selected.len() == count && selected.last().is_some_and(|(key, _)| priority >= *key) {
            continue;
        }
        let stride = frames.len().div_ceil(480);
        let stop_index = frames.partition_point(|f| f.time_ms < stop_ms);
        let points: Vec<_> = frames
            .iter()
            .enumerate()
            .filter(|(i, _)| {
                i % stride == 0
                    || *i == frames.len() - 1
                    || *i == stop_index
                    || *i + 1 == stop_index
            })
            .map(|(_, f)| ((f.time_ms - start) as u16, f.x, f.y))
            .collect();
        let y = |value| {
            if replay.mods & (1 << 4) != 0 {
                384.0 - value
            } else {
                value
            }
        };
        let sample = Sample {
            trace: Trace {
                replay: id,
                note: index,
                frames: points,
                notes: [
                    [previous.x, y(previous.y)],
                    [aim.target.x, aim.target.y],
                    [next.x, y(next.y)],
                ],
                note_ms: [0, (event.target_time_ms - start) as u16, duration as u16],
                radius,
                stop: [stop.x, stop.y],
                stop_ms: (stop_ms - start) as u16,
            },
            measurement: Measurement::from_distances(
                along_px, lateral_radii * radius, radial_px, radius,
            ),
        };
        if !sample
            .trace
            .frames
            .iter()
            .all(|&(_, x, y)| (-2048.0..=2048.0).contains(&x) && (-2048.0..=2048.0).contains(&y))
        {
            continue;
        }
        selected.push((priority, sample));
        selected.sort_by_key(|(key, _)| *key);
        selected.truncate(count);
    }
    selected.into_iter().map(|(_, sample)| sample).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser;

    fn fixture(hard_rock: bool) -> (Replay, Beatmap) {
        let map = parser::parse_beatmap(concat!(
            "osu file format v14\n[General]\nMode:0\n[Difficulty]\nCircleSize:4\n",
            "[HitObjects]\n90,100,1000,1,0\n250,100,1100,1,0\n320,240,1200,1,0\n"
        ))
        .unwrap();
        let coords = |i: i64| {
            if i <= 10 {
                (90.0 + 19.0 * i as f64, 100.0)
            } else {
                let fraction = (i - 13).max(0) as f64 / 7.0;
                (280.0 + 40.0 * fraction, 100.0 + 140.0 * fraction)
            }
        };
        let frames = (0..=20)
            .map(|i| {
                let (x, y) = coords(i);
                Frame {
                    time_ms: 1000 + i * 10 + i % 2,
                    x,
                    y: if hard_rock { 384.0 - y } else { y },
                    keys: 0,
                }
            })
            .collect();
        let replay = Replay {
            mode: 0,
            client_version: 0,
            beatmap_hash: map.md5.clone(),
            player_name: "private player".into(),
            replay_hash: "private replay hash".into(),
            mods: if hard_rock { 1 << 4 } else { 0 },
            frames,
            clicks: vec![],
        };
        (replay, map)
    }

    #[test]
    fn captures_actual_timed_frames_with_hard_rock_and_blinds_measurements() {
        for hard_rock in [false, true] {
            let (mut replay, map) = fixture(hard_rock);
            replay.frames[1].keys = 15;
            let analysis = parser::analyze(&replay, &map).unwrap();
            let id = Uuid::new_v4();
            let sample = sample_replay(&replay, &map, &analysis, id, |_| false)
                .pop()
                .expect("eligible stop");
            assert_eq!(sample.trace.replay, id);
            assert_eq!(sample.trace.note, 1);
            assert_eq!(sample.trace.note_ms, [0, 100, 200]);
            assert_eq!(
                sample.trace.frames[1],
                (11, 109.0, if hard_rock { 284.0 } else { 100.0 })
            );
            assert_eq!(
                sample.trace.notes[2][1],
                if hard_rock { 144.0 } else { 240.0 }
            );
            assert_eq!(sample.measurement.along_px, 30.0);
            assert_eq!(sample.measurement.radial_px, 30.0);
            assert_eq!(
                sample.measurement.severity,
                if sample.measurement.inside {
                    sample.measurement.radial_radii * 0.5
                } else {
                    sample.measurement.radial_radii - 0.5
                }
            );
            let blind = serde_json::to_string(&sample.trace).unwrap();
            for forbidden in [
                "private",
                "keys",
                "measurement",
                "along_px",
                "severity",
                "1000",
            ] {
                assert!(!blind.contains(forbidden));
            }
        }
    }

    #[test]
    fn accepts_intro_reset_but_rejects_gameplay_reset_and_excluded_notes() {
        let (mut replay, map) = fixture(false);
        let mut intro = replay.frames[0];
        intro.time_ms = 0;
        replay.frames.insert(0, intro);
        intro.time_ms = -1000;
        replay.frames.insert(1, intro);
        let analysis = parser::analyze(&replay, &map).unwrap();
        let id = Uuid::new_v4();
        let samples = sample_replay(&replay, &map, &analysis, id, |_| false);
        assert_eq!(samples[0].trace.frames[0], (0, 90.0, 100.0));
        assert!(sample_replay(&replay, &map, &analysis, id, |note| note == 1).is_empty());
        replay.frames.swap(5, 6);
        assert!(sample_replay(&replay, &map, &analysis, id, |_| false).is_empty());
    }

    #[test]
    fn skips_transitions_that_cross_a_slider_or_spinner() {
        for kind in ["slider", "spinner"] {
            let (replay, mut map) = fixture(false);
            let analysis = parser::analyze(&replay, &map).unwrap();
            map.hit_objects[2].kind = kind.into();
            assert!(sample_replay(&replay, &map, &analysis, Uuid::new_v4(), |_| false).is_empty());
        }
    }

    #[test]
    fn opaque_ids_are_stable_only_within_the_same_storage() {
        let salt = Uuid::new_v4();
        let id = replay_id(salt, "replay digest");
        assert_eq!(id, replay_id(salt, "replay digest"));
        assert_ne!(id, replay_id(Uuid::new_v4(), "replay digest"));
        assert_ne!(id, replay_id(salt, "different replay"));
    }
}
