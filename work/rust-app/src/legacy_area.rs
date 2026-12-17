//! Revision-3 cursor-stop measurements kept isolated from the current Replay
//! Lab analysis. Tap Flow calls this only to supply its historical area trial.
use crate::parser::{Beatmap, Frame, Replay};
use serde_json::{json, Value};

#[derive(Clone, Copy)]
struct Target {
    x: f64,
    y: f64,
    radius: f64,
}
#[derive(Clone, Copy)]
struct Landing {
    x: f64,
    y: f64,
    path_index: f64,
    first_index: usize,
}
fn lower_bound(frames: &[Frame], t: i64) -> usize {
    frames.partition_point(|f| f.time_ms < t)
}
fn unit(x: f64, y: f64) -> Option<(f64, f64, f64)> {
    let n = x.hypot(y);
    (n > 0.0).then_some((x / n, y / n, n))
}
fn continuous(frames: &[Frame], a: usize, b: usize) -> bool {
    a < frames.len()
        && b < frames.len()
        && b >= a
        && (a + 1..=b).all(|i| {
            frames[i].time_ms >= frames[i - 1].time_ms
                && frames[i].time_ms - frames[i - 1].time_ms <= 40
        })
}
fn cursor_at(frames: &[Frame], time: i64) -> Option<(f64, f64)> {
    let after = frames.partition_point(|f| f.time_ms < time);
    if after < frames.len() && frames[after].time_ms == time {
        return Some((frames[after].x, frames[after].y));
    }
    let before = frames.get(after.checked_sub(1)?)?;
    let next = frames.get(after)?;
    let span = next.time_ms - before.time_ms;
    if span <= 0 {
        return Some((before.x, before.y));
    }
    let t = (time - before.time_ms) as f64 / span as f64;
    Some((
        before.x + (next.x - before.x) * t,
        before.y + (next.y - before.y) * t,
    ))
}

fn departure_toward_next(
    path: &[Frame],
    start: usize,
    target: Target,
    next: Target,
) -> Option<usize> {
    for end in start.saturating_add(2)..=path.len().saturating_sub(1).min(start.saturating_add(4)) {
        if !continuous(path, start, end) {
            break;
        }
        let a = path[start];
        let b = path[end];
        let Some((mx, my, movement)) = unit(b.x - a.x, b.y - a.y) else {
            continue;
        };
        if movement < 5.0_f64.max(target.radius * 0.15) {
            continue;
        }
        let nx = next.x - a.x;
        let ny = next.y - a.y;
        let Some((tx, ty, _)) = unit(nx, ny) else {
            continue;
        };
        let alignment = mx * tx + my * ty;
        let before_next = nx.hypot(ny);
        let after_next = (next.x - b.x).hypot(next.y - b.y);
        let before_target = (a.x - target.x).hypot(a.y - target.y);
        let after_target = (b.x - target.x).hypot(b.y - target.y);
        if alignment >= 0.65
            && after_next <= before_next - (2.0_f64).max(movement * 0.18)
            && after_target >= before_target + (2.0_f64).max(movement * 0.15)
        {
            return Some(end);
        }
    }
    None
}

fn find_landing(frames: &[Frame], time: i64, target: Target, next: Target) -> Option<Landing> {
    if (next.x - target.x).hypot(next.y - target.y) < target.radius * 1.25 {
        return None;
    }
    let first = lower_bound(frames, time.saturating_sub(180));
    if first >= frames.len() {
        return None;
    }
    let mut path_start = first;
    let mut path = vec![frames[first]];
    let mut gap_before_end = false;
    for i in first + 1..frames.len() {
        if frames[i].time_ms > time.saturating_add(500) {
            break;
        }
        let gap = frames[i].time_ms - frames[i - 1].time_ms;
        if gap < 0 || gap > 40 {
            gap_before_end = true;
            if frames[i].time_ms < time {
                path_start = i;
                path.clear();
                path.push(frames[i]);
                continue;
            }
            break;
        }
        path.push(frames[i]);
    }
    if path.len() < 4 || path.last()?.time_ms - path[0].time_ms < 30 {
        return None;
    }
    let jitter = 1.5_f64.max(target.radius * 0.055);
    for i in 0..path.len().saturating_sub(2) {
        if path[i].time_ms < time.saturating_sub(80) {
            continue;
        }
        for j in i + 2..path.len().min(i + 5) {
            if path[j].time_ms - path[i].time_ms < 24 {
                continue;
            }
            let mut settled = true;
            'cluster: for k in i..=j {
                for m in i..k {
                    if (path[k].x - path[m].x).hypot(path[k].y - path[m].y) > jitter {
                        settled = false;
                        break 'cluster;
                    }
                }
            }
            if !settled {
                continue;
            }
            let Some(departure) = departure_toward_next(&path, j, target, next) else {
                continue;
            };
            let count = (j - i + 1) as f64;
            let x = path[i..=j].iter().map(|f| f.x).sum::<f64>() / count;
            let y = path[i..=j].iter().map(|f| f.y).sum::<f64>() / count;
            return Some(Landing {
                x,
                y,
                path_index: (i + j) as f64 / 2.0,
                first_index: path_start,
            });
        }
    }
    for i in 2..path.len().saturating_sub(2) {
        if path[i].time_ms < time.saturating_sub(100) {
            continue;
        }
        let a = path[i - 2];
        let p = path[i];
        let b = path[i + 2];
        let Some((ix, iy, ilen)) = unit(p.x - a.x, p.y - a.y) else {
            continue;
        };
        let Some((ox, oy, olen)) = unit(b.x - p.x, b.y - p.y) else {
            continue;
        };
        if ilen < 3.0_f64.max(target.radius * 0.1)
            || olen < 4.0_f64.max(target.radius * 0.12)
            || ix * ox + iy * oy >= 0.85
        {
            continue;
        }
        let Some((nx, ny, _)) = unit(next.x - p.x, next.y - p.y) else {
            continue;
        };
        if ox * nx + oy * ny < 0.65 {
            continue;
        }
        let before = (a.x - target.x).hypot(a.y - target.y);
        let at = (p.x - target.x).hypot(p.y - target.y);
        let after = (b.x - target.x).hypot(b.y - target.y);
        if at > target.radius * 3.0
            || before <= at
            || after < at + (2.0_f64).max(target.radius * 0.08)
        {
            continue;
        }
        return Some(Landing {
            x: p.x,
            y: p.y,
            path_index: i as f64,
            first_index: path_start,
        });
    }
    let _ = gap_before_end;
    None
}

fn approach_axis(
    frames: &[Frame],
    start: usize,
    landing: usize,
    target: Target,
) -> Option<(f64, f64)> {
    let (mut run_start, mut run_end) = (None, None);
    let mut best: Option<(usize, f64)> = None;
    let finish =
        |rs: &mut Option<usize>, re: &mut Option<usize>, best: &mut Option<(usize, f64)>| {
            let (Some(a), Some(b)) = (*rs, *re) else {
                return;
            };
            if b <= a {
                return;
            }
            let first = frames[a];
            let last = frames[b];
            let sd = (first.x - target.x).hypot(first.y - target.y);
            let ed = (last.x - target.x).hypot(last.y - target.y);
            let drop = sd - ed;
            if drop >= 4.0_f64.max(target.radius * 0.15)
                && sd >= target.radius * 0.7
                && best.is_none_or(|old| drop > old.1)
            {
                *best = Some((a, drop));
            }
            *rs = None;
            *re = None;
        };
    for i in start..landing.min(frames.len().saturating_sub(1)) {
        if !continuous(frames, i, i + 1) {
            finish(&mut run_start, &mut run_end, &mut best);
            continue;
        }
        let da = (frames[i].x - target.x).hypot(frames[i].y - target.y);
        let db = (frames[i + 1].x - target.x).hypot(frames[i + 1].y - target.y);
        run_start.get_or_insert(i);
        if db < da - 0.35 {
            run_end = Some(i + 1);
        } else if db > da + 1.5_f64.max(target.radius * 0.04) {
            finish(&mut run_start, &mut run_end, &mut best);
        }
    }
    finish(&mut run_start, &mut run_end, &mut best);
    let (at, _) = best?;
    unit(target.x - frames[at].x, target.y - frames[at].y).map(|(x, y, _)| (x, y))
}

/// Calculate the exact revision-3 summary used by the old area trial. This is
/// deliberately isolated so Replay Lab's current trajectory output is intact.
pub fn calculate(replay: &Replay, beatmap: &Beatmap) -> Value {
    let hard_rock = replay.mods & (1 << 4) != 0;
    let easy = replay.mods & (1 << 1) != 0;
    let cs = (beatmap.circle_size
        * if hard_rock {
            1.3
        } else if easy {
            0.5
        } else {
            1.0
        })
    .clamp(0.0, 10.0);
    let radius = (54.4 - 4.48 * cs).max(1.0);
    let y_for = |y: f64| {
        if hard_rock {
            crate::parser::PLAYFIELD_HEIGHT - y
        } else {
            y
        }
    };
    let mut objects: Vec<&crate::parser::HitObject> = beatmap.hit_objects.iter().collect();
    objects.sort_by_key(|o| (o.time_ms, o.index));
    let circles: Vec<&crate::parser::HitObject> = objects
        .iter()
        .copied()
        .filter(|o| o.kind == "circle")
        .collect();
    let od = (beatmap.overall_difficulty
        * if hard_rock {
            1.4
        } else if easy {
            0.5
        } else {
            1.0
        })
    .clamp(0.0, 10.0);
    let hit_window = 199.5 - 10.0 * od;
    let mut used = vec![false; objects.len()];
    let mut clicked_circles = std::collections::HashSet::new();
    for click in &replay.clicks {
        let mut best: Option<(usize, f64)> = None;
        let window_ms = hit_window.floor() as i64;
        let start = objects.partition_point(|o| o.time_ms < click.saturating_sub(window_ms));
        for i in start..objects.len() {
            let object = objects[i];
            let delta = (*click - object.time_ms).abs() as f64;
            if object.time_ms > click.saturating_add(window_ms) {
                break;
            }
            if used[i] {
                continue;
            }
            let (cx, cy) = cursor_at(&replay.frames, *click).unwrap_or((object.x, y_for(object.y)));
            let distance = (cx - object.x).hypot(cy - y_for(object.y)) / radius;
            let score = delta / hit_window
                + distance.min(5.0) * 0.12
                + if distance > 1.0 { 0.2 } else { 0.0 };
            if best.is_none_or(|(_, old)| score < old) {
                best = Some((i, score));
            }
        }
        if let Some((i, _)) = best {
            used[i] = true;
            if objects[i].kind == "circle" {
                clicked_circles.insert(objects[i].index);
            }
        }
    }
    let first = replay.frames.first().map_or(i64::MAX, |f| f.time_ms);
    let last = replay.frames.last().map_or(i64::MIN, |f| f.time_ms);
    let candidate_indices: Vec<usize> = circles
        .iter()
        .enumerate()
        .filter_map(|(i, o)| {
            (clicked_circles.contains(&o.index)
                || (o.time_ms >= first.saturating_sub(180) && o.time_ms <= last))
                .then_some(i)
        })
        .collect();
    let mut measured = 0usize;
    let mut over = 0usize;
    let mut under = 0usize;
    let mut radial = Vec::new();
    let mut signed = Vec::new();
    for &i in &candidate_indices {
        let obj = circles[i];
        let target = Target {
            x: obj.x,
            y: y_for(obj.y),
            radius,
        };
        let Some(next) = circles.get(i + 1).map(|o| Target {
            x: o.x,
            y: y_for(o.y),
            radius,
        }) else {
            continue;
        };
        let Some(landing) = find_landing(&replay.frames, obj.time_ms, target, next) else {
            continue;
        };
        let landing_index = landing.first_index + landing.path_index.round() as usize;
        let approach_start = landing
            .first_index
            .max(lower_bound(&replay.frames, obj.time_ms.saturating_sub(260)));
        let Some((ax, ay)) = approach_axis(&replay.frames, approach_start, landing_index, target)
        else {
            continue;
        };
        let dx = landing.x - target.x;
        let dy = landing.y - target.y;
        let cross = (dx * ay - dy * ax).abs();
        if cross > radius * 0.9 {
            continue;
        }
        let signed_error = (dx * ax + dy * ay) / radius;
        let distance = dx.hypot(dy) / radius;
        measured += 1;
        radial.push(distance);
        signed.push(signed_error);
        if signed_error > 0.2 {
            over += 1;
        } else if signed_error < -0.2 {
            under += 1;
        }
    }
    signed.sort_by(f64::total_cmp);
    radial.sort_by(f64::total_cmp);
    let median = |v: &[f64]| {
        if v.is_empty() {
            None
        } else {
            let m = v.len() / 2;
            Some(if v.len() % 2 == 0 {
                (v[m - 1] + v[m]) / 2.0
            } else {
                v[m]
            })
        }
    };
    let mean = |v: &[f64]| {
        if v.is_empty() {
            None
        } else {
            Some(v.iter().sum::<f64>() / v.len() as f64)
        }
    };
    let total = candidate_indices.len();
    json!({"trajectorySamples":measured,"trajectoryCandidates":total,"trajectoryCoverage":if total==0{0.0}else{measured as f64/total as f64},"medianSignedLandingErrorRadii":median(&signed),"meanAimErrorRadii":mean(&radial),"overshoots":over,"undershoots":under})
}
