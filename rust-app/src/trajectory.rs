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
