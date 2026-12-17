use crate::parser::Frame;

#[derive(Clone, Copy, Debug)]
pub struct Vector { pub x: f64, pub y: f64 }

#[derive(Clone, Copy, Debug)]
pub struct Approach { pub axis: Vector, pub start_index: usize }

fn continuous(frames: &[Frame], a: usize, b: usize) -> bool {
    a < frames.len() && b < frames.len() && b >= a &&
        (a + 1..=b).all(|i| frames[i].time_ms - frames[i - 1].time_ms <= 40 && frames[i].time_ms >= frames[i - 1].time_ms)
}

/// Match parser.js findApproachAxis: choose the longest continuous run that
/// moves toward the target, then normalize its observed direction.
pub fn find_approach_axis(frames: &[Frame], start: usize, landing: usize, tx: f64, ty: f64, radius: f64) -> Option<Approach> {
    let (mut run_start, mut run_end) = (None, None);
    let mut best: Option<(usize, usize, f64)> = None;
    let finish = |rs: &mut Option<usize>, re: &mut Option<usize>, best: &mut Option<(usize, usize, f64)>| {
        if let (Some(a), Some(b)) = (*rs, *re) {
            if b > a {
                let first=&frames[a]; let last=&frames[b];
                let drop=(first.x-tx).hypot(first.y-ty)-(last.x-tx).hypot(last.y-ty);
                if drop >= 4.0_f64.max(radius*0.15) && (first.x-tx).hypot(first.y-ty)>=radius*0.7 && best.is_none_or(|v| drop>v.2) { *best=Some((a,b,drop)); }
            }
        }
        *rs=None; *re=None;
    };
    for i in start..landing.min(frames.len().saturating_sub(1)) {
        if !continuous(frames,i,i+1) { finish(&mut run_start,&mut run_end,&mut best); continue; }
        let da=(frames[i].x-tx).hypot(frames[i].y-ty); let db=(frames[i+1].x-tx).hypot(frames[i+1].y-ty);
        run_start.get_or_insert(i);
        if db < da-0.35 { run_end=Some(i+1); }
        else if db > da-(-1.5_f64.max(radius*0.04)) { finish(&mut run_start,&mut run_end,&mut best); }
    }
    finish(&mut run_start,&mut run_end,&mut best);
    let (a,b,_) = best?; let (x,y)=(frames[b].x-frames[a].x,frames[b].y-frames[a].y); let n=x.hypot(y);
    (n>0.0).then_some(Approach{axis:Vector{x:x/n,y:y/n},start_index:a})
}

pub fn point_segment_distance(px:f64,py:f64,ax:f64,ay:f64,bx:f64,by:f64)->f64 {
    let (vx,vy)=(bx-ax,by-ay); let len=vx*vx+vy*vy;
    let t=if len>0.0 {(((px-ax)*vx+(py-ay)*vy)/len).clamp(0.0,1.0)} else {0.0};
    (px-(ax+t*vx)).hypot(py-(ay+t*vy))
}
