use crate::parser::Frame;

#[derive(Clone, Debug)]
pub struct Point { pub x: f64, pub y: f64 }

#[derive(Clone, Debug)]
pub struct Landing {
    pub x: f64,
    pub y: f64,
    pub time_ms: f64,
    pub path_index: f64,
    pub method: &'static str,
}

#[derive(Clone, Debug)]
pub struct LandingResult {
    pub landing: Landing,
    pub exit: Point,
    pub path_start: usize,
    pub path_end: usize,
    pub departure_end: usize,
    pub gap_before_end: bool,
}

fn lower_bound(frames: &[Frame], time_ms: i64) -> usize {
    frames.partition_point(|frame| frame.time_ms < time_ms)
}

fn continuous(frames: &[Frame], first: usize, last: usize) -> bool {
    if first >= frames.len() || last >= frames.len() || last < first { return false; }
    (first + 1..=last).all(|i| {
        let gap = frames[i].time_ms - frames[i - 1].time_ms;
        (0..=40).contains(&gap)
    })
}

fn unit(x: f64, y: f64) -> Option<(f64, f64, f64)> {
    let length = x.hypot(y);
    (length > 0.0).then_some((x / length, y / length, length))
}

fn departure_toward_next(frames: &[Frame], start: usize, target: &Point, next: &Point, radius: f64) -> Option<usize> {
    for end in start.saturating_add(2)..=frames.len().saturating_sub(1).min(start.saturating_add(4)) {
        if !continuous(frames, start, end) { break; }
        let a = &frames[start];
        let b = &frames[end];
        let Some((mx, my, movement)) = unit(b.x - a.x, b.y - a.y) else { continue };
        if movement < 5.0_f64.max(radius * 0.15) { continue; }
        let nx = next.x - a.x;
        let ny = next.y - a.y;
        let Some((tx, ty, _)) = unit(nx, ny) else { continue };
        let alignment = mx * tx + my * ty;
        let before_next = nx.hypot(ny);
        let after_next = (next.x - b.x).hypot(next.y - b.y);
        let before_target = (a.x - target.x).hypot(a.y - target.y);
        let after_target = (b.x - target.x).hypot(b.y - target.y);
        if alignment >= 0.65
            && after_next <= before_next - 2.0_f64.max(movement * 0.18)
            && after_target >= before_target + 2.0_f64.max(movement * 0.15) {
            return Some(end);
        }
    }
    None
}

/// Find the first stable cursor stop followed by a clear move to the next circle.
/// Indices in the result refer to the original replay frame array.
pub fn find_landing(
    frames: &[Frame], target_time_ms: i64, target: Point, next: Option<Point>, radius: f64,
) -> Option<LandingResult> {
    let next = next?;
    if (next.x - target.x).hypot(next.y - target.y) < radius * 1.25 { return None; }

    let first = lower_bound(frames, target_time_ms - 180);
    if first >= frames.len() { return None; }
    let mut path_start = first;
    let mut path_end = first;
    let mut gap_before_end = false;
    for i in first + 1..frames.len() {
        if frames[i].time_ms > target_time_ms + 500 { break; }
        let gap = frames[i].time_ms - frames[i - 1].time_ms;
        if !(0..=40).contains(&gap) {
            gap_before_end = true;
            if frames[i].time_ms < target_time_ms { path_start = i; path_end = i; continue; }
            break;
        }
        path_end = i;
    }
    if path_end < path_start + 3 || frames[path_end].time_ms - frames[path_start].time_ms < 30 { return None; }

    let jitter = 1.5_f64.max(radius * 0.055);
    for i in path_start..path_end.saturating_sub(1) {
        if frames[i].time_ms < target_time_ms - 80 { continue; }
        // `path_end` is already the last valid inclusive frame index.
        // Adding one can index `frames.len()` at the end of the replay.
        for j in i + 2..=path_end.min(i + 4) {
            if frames[j].time_ms - frames[i].time_ms < 24 { continue; }
            let mut settled = true;
            'cluster: for k in i..=j {
                for m in i..k {
                    if (frames[k].x - frames[m].x).hypot(frames[k].y - frames[m].y) > jitter { settled = false; break 'cluster; }
                }
            }
            if !settled { continue; }
            let Some(departure) = departure_toward_next(frames, j, &target, &next, radius) else { continue; };
            let count = (j - i + 1) as f64;
            let x = frames[i..=j].iter().map(|f| f.x).sum::<f64>() / count;
            let y = frames[i..=j].iter().map(|f| f.y).sum::<f64>() / count;
            if (x - target.x).hypot(y - target.y) > radius * 3.0 { continue; }
            return Some(LandingResult {
                landing:Landing {x,y,time_ms:(frames[i].time_ms + frames[j].time_ms) as f64 / 2.0,path_index:(i+j) as f64 / 2.0,method:"settle"},
                exit:Point {x:frames[departure].x,y:frames[departure].y},path_start,path_end,departure_end:departure,gap_before_end,
            });
        }
    }

    // A reversal can start outside the circle and initially move closer
    // to its center. Confirm the exit from the cursor motion instead.
    let movement = 5.0_f64.max(radius * 0.15);
    for i in path_start + 1..path_end.saturating_sub(1) {
        let p = &frames[i];
        if p.time_ms < target_time_ms - 100
            || (p.x - target.x).hypot(p.y - target.y) > radius * 3.0
        {
            continue;
        }
        let step = &frames[i + 1];
        let exit = &frames[i + 2];
        let Some((ox, oy, length)) = unit(step.x - p.x, step.y - p.y) else { continue; };
        if length < movement || (exit.x - step.x) * ox + (exit.y - step.y) * oy < jitter {
            continue;
        }
        let Some((nx, ny, _)) = unit(next.x - p.x, next.y - p.y) else { continue; };
        if ox * nx + oy * ny < 0.65
            || (exit.x - step.x) * nx + (exit.y - step.y) * ny < jitter
        {
            continue;
        }
        // A rounded turn may already be moving along the confirmed exit
        // before its individual steps point far enough toward the next note.
        // Walk back through those steps, stopping at the bend or a plateau.
        let mut apex = i;
        for earlier in (path_start.max(i.saturating_sub(4))..i).rev() {
            let a = &frames[earlier];
            let b = &frames[earlier + 1];
            if p.time_ms - a.time_ms > 65
                || a.time_ms < target_time_ms - 100
                || (a.x - target.x).hypot(a.y - target.y) > radius * 3.0
                || (b.x - a.x) * ox + (b.y - a.y) * oy < jitter
            {
                break;
            }
            apex = earlier;
        }
        let p = &frames[apex];
        // Look past a short plateau when measuring the approach to the apex.
        let incoming = frames[path_start.max(apex.saturating_sub(4))..apex]
            .iter()
            .rev()
            .take_while(|frame| p.time_ms - frame.time_ms <= 65)
            .find_map(|frame| unit(p.x - frame.x, p.y - frame.y).filter(|v| v.2 >= movement));
        let Some((ix, iy, _)) = incoming else { continue; };
        if ix * ox + iy * oy > -0.5 {
            continue;
        }
        return Some(LandingResult {
            landing: Landing { x: p.x, y: p.y, time_ms: p.time_ms as f64, path_index: apex as f64, method: "turn" },
            exit: Point { x: exit.x, y: exit.y },
            path_start,
            path_end,
            departure_end: i + 2,
            gap_before_end,
        });
    }

    for i in path_start + 2..path_end.saturating_sub(1) {
        if frames[i].time_ms < target_time_ms - 100 { continue; }
        let a=&frames[i-2]; let p=&frames[i]; let b=&frames[i+2];
        let Some((ix,iy,ilen))=unit(p.x-a.x,p.y-a.y) else {continue};
        let Some((ox,oy,olen))=unit(b.x-p.x,b.y-p.y) else {continue};
        if ilen < 3.0_f64.max(radius*0.1) || olen < 4.0_f64.max(radius*0.12) {continue;}
        if ix*ox+iy*oy >= 0.85 {continue;}
        let Some((nx,ny,_))=unit(next.x-p.x,next.y-p.y) else {continue};
        if ox*nx+oy*ny < 0.65 {continue;}
        let before=(a.x-target.x).hypot(a.y-target.y);
        let at=(p.x-target.x).hypot(p.y-target.y);
        let after=(b.x-target.x).hypot(b.y-target.y);
        if at>radius*3.0 || before<=at || after<at+2.0_f64.max(radius*0.08) {continue;}
        return Some(LandingResult {
            landing:Landing {x:p.x,y:p.y,time_ms:p.time_ms as f64,path_index:i as f64,method:"turn"},
            exit:Point {x:b.x,y:b.y},path_start,path_end,departure_end:i+2,gap_before_end,
        });
    }
    let _ = gap_before_end;
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IncomingKind { Persistent, LateDrift, Corrected, Aligned, Uncertain }

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Incoming {
    pub kind: IncomingKind,
    pub projected_radii: f64,
    pub early_projected_radii: Option<f64>,
    pub stop_lateral_radii: f64,
    pub line: [[f64; 2]; 2],
}

struct Line {
    origin: [f64; 2],
    axis: [f64; 2],
}

impl Line {
    fn coordinates(&self, point: [f64; 2]) -> (f64, f64) {
        let [x, y] = [point[0] - self.origin[0], point[1] - self.origin[1]];
        let [u, v] = self.axis;
        (x * u + y * v, u * y - v * x)
    }
}

fn fit(points: &[Frame], radius: f64) -> Option<Line> {
    let count = points.len() as f64;
    let x = points.iter().map(|p| p.x).sum::<f64>() / count;
    let y = points.iter().map(|p| p.y).sum::<f64>() / count;
    let (xx, yy, xy) = points.iter().fold((0., 0., 0.), |(xx, yy, xy), p| {
        let (dx, dy) = (p.x - x, p.y - y);
        (xx + dx * dx, yy + dy * dy, xy + dx * dy)
    });
    let angle = 0.5 * (2. * xy).atan2(xx - yy);
    let mut line = Line { origin: [x, y], axis: [angle.cos(), angle.sin()] };
    let first = points.first()?;
    let last = points.last()?;
    let span = line.coordinates([last.x, last.y]).0 - line.coordinates([first.x, first.y]).0;
    if span.abs() < radius * 0.65 || last.time_ms - first.time_ms < 4 {
        return None;
    }
    if span < 0. {
        line.axis = line.axis.map(|v| -v);
    }
    let tolerance = (radius * 0.16).min(span.abs() * 0.13);
    if points.iter().any(|p| line.coordinates([p.x, p.y]).1.abs() > tolerance)
        || points.windows(2).any(|p| line.coordinates([p[1].x, p[1].y]).0
            <= line.coordinates([p[0].x, p[0].y]).0)
    {
        return None;
    }
    Some(line)
}

/// Uses only cursor positions before the inferred stop. An absent fit leaves the
/// existing longitudinal measurement eligible for recommendation.
pub fn incoming(frames: &[Frame], stop_ms: f64, stop: [f64; 2], target: [f64; 2], radius: f64) -> Option<Incoming> {
    if !radius.is_finite() || radius <= 0. {
        return None;
    }
    let mut points = Vec::<Frame>::with_capacity(7);
    let mut time = stop_ms;
    for &p in frames.iter().rev().filter(|p| (p.time_ms as f64) < stop_ms) {
        let gap = time - p.time_ms as f64;
        if !(0. ..=40.).contains(&gap) || stop_ms - p.time_ms as f64 > 110.
            || !p.x.is_finite() || !p.y.is_finite()
        {
            break;
        }
        time = p.time_ms as f64;
        if points.last().is_some_and(|last| p.time_ms >= last.time_ms
            || (p.x - last.x).hypot(p.y - last.y) < radius * 0.12)
        {
            continue;
        }
        points.push(p);
        if points.len() == 7 { break; }
    }
    points.reverse();
    let final_count = points.len().min(4);
    if final_count < 3 { return None; }
    let recent = &points[points.len() - final_count..];
    let last = recent.last()?;
    let line = fit(recent, radius)?;
    let (target_along, target_side) = line.coordinates(target);
    let (last_along, _) = line.coordinates([last.x, last.y]);
    let (first_along, _) = line.coordinates([recent[0].x, recent[0].y]);
    if stop_ms - last.time_ms as f64 > 40. || target_along < first_along
        || target_along - last_along > 2. * radius
    {
        return None;
    }
    let (_, stop_side) = line.coordinates(stop);
    let projected = -target_side / radius;
    let actual = (stop_side - target_side) / radius;
    let early = if points.len() >= 5 {
        fit(&points[..3], radius).and_then(|early| {
            let (along, side) = early.coordinates(target);
            let start = early.coordinates([points[0].x, points[0].y]).0;
            let end = early.coordinates([points[2].x, points[2].y]).0;
            let heading_agreement = early.axis[0] * line.axis[0] + early.axis[1] * line.axis[1];
            (along >= start && along - end <= 4. * radius)
                .then_some((-side / radius, heading_agreement))
        })
    } else { None };
    let same_side = |a: f64, b: f64| a.signum() == b.signum();
    let kind = match early {
        Some((e, agreement)) if agreement >= 0.9 && e.abs() > 1.15 && projected.abs() > 1.15 && actual.abs() > 1.
            && same_side(e, projected) && same_side(actual, projected) => IncomingKind::Persistent,
        Some((e, _)) if e.abs() > 1. && projected.abs() < 0.8 && actual.abs() < 0.8 => IncomingKind::Corrected,
        Some((e, _)) if e.abs() < 0.8 && projected.abs() > 1. && actual.abs() > 1.
            && same_side(actual, projected) => IncomingKind::LateDrift,
        Some((e, _)) if e.abs() < 0.8 && projected.abs() < 0.8 && actual.abs() > 1. => IncomingKind::LateDrift,
        Some((e, _)) if e.abs() < 0.8 && projected.abs() < 0.8 && actual.abs() < 0.8 => IncomingKind::Aligned,
        _ => IncomingKind::Uncertain,
    };
    let end = target_along.max(last_along) + radius * 0.45;
    Some(Incoming {
        kind, projected_radii: projected, early_projected_radii: early.map(|(side, _)| side), stop_lateral_radii: actual,
        line: [first_along, end].map(|d| [
            line.origin[0] + line.axis[0] * d, line.origin[1] + line.axis[1] * d,
        ]),
    })
}

#[cfg(test)]
mod incoming_tests {
    use super::*;

    fn frame(time_ms: i64, x: f64, y: f64) -> Frame {
        Frame { time_ms, x, y, keys: 0 }
    }

    #[test]
    fn fits_distinct_pre_stop_positions_at_different_cadences() {
        for interval in [2, 8, 15] {
            let mut frames: Vec<_> = (0..7)
                .map(|i| frame(i * interval, i as f64 * 8., 14. + (i % 2) as f64 * 0.2))
                .collect();
            let stop_time = 7 * interval;
            frames.push(frame(stop_time - 1, 48., 14.));
            frames.push(frame(stop_time, 56., 0.));
            let result = incoming(&frames, stop_time as f64, [54., 14.], [54., 0.], 10.).unwrap();
            assert_eq!(result.kind, IncomingKind::Persistent);
            assert!((result.projected_radii - 1.4).abs() < 0.05);
            assert!(result.stop_lateral_radii > 1.);
        }
    }

    #[test]
    fn distinguishes_correction_from_late_drift() {
        for (early, late, expected) in [(14., 0., IncomingKind::Corrected), (0., 14., IncomingKind::LateDrift)] {
            let frames: Vec<_> = (0..7)
                .map(|i| frame(i * 8, i as f64 * 8., if i < 3 { early } else { late }))
                .collect();
            let result = incoming(&frames, 56., [54., late], [54., 0.], 10.).unwrap();
            assert_eq!(result.kind, expected);
        }
    }

    #[test]
    fn rejects_gaps_and_curvature_and_keeps_short_evidence_uncertain() {
        let mut points = vec![frame(0, 0., 0.), frame(8, 10., 0.), frame(16, 20., 0.)];
        assert!(incoming(&points, 60., [20., 0.], [25., 0.], 10.).is_none());
        assert_eq!(incoming(&points, 24., [22., 0.], [25., 0.], 10.).unwrap().kind, IncomingKind::Uncertain);
        points.push(frame(24, 21., 12.));
        assert!(incoming(&points, 30., [21., 12.], [25., 0.], 10.).is_none());
    }
}
