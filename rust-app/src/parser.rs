use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{collections::{HashMap, HashSet}, io::Cursor};
use crate::{approach, trajectory};

pub const PLAYFIELD_WIDTH: f64 = 512.0;
pub const PLAYFIELD_HEIGHT: f64 = 384.0;
const MAX_DECOMPRESSED: usize = 16 * 1024 * 1024;
const MAX_FRAMES: usize = 500_000;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame { pub time_ms: i64, pub x: f64, pub y: f64, pub keys: u32 }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Replay { pub mode: u8, pub client_version: i32, pub beatmap_hash: String, pub player_name: String, pub replay_hash: String, pub mods: u32, pub frames: Vec<Frame>, pub clicks: Vec<i64> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayHeader { pub mode: u8, pub client_version: i32, pub beatmap_hash: String, pub player_name: String, pub mods: u32 }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HitObject { pub x: f64, pub y: f64, pub time_ms: i64, pub index: usize, pub kind: String }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Beatmap { pub md5: String, pub title: String, pub artist: String, pub difficulty_name: String, pub mode: u8, pub circle_size: f64, pub overall_difficulty: f64, pub hit_objects: Vec<HitObject> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point { pub x: f64, pub y: f64, #[serde(skip_serializing_if="Option::is_none")] pub time_ms: Option<i64>, #[serde(skip_serializing_if="Option::is_none")] pub radius: Option<f64> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trajectory { pub status: String, pub aim_class: String, pub signed_landing_error_radii: Option<f64>, pub signed_landing_error_px: Option<f64>, pub direction_severity: String, pub approach_axis: Option<Point>, pub cross_track_radii: Option<f64>, pub signed_cross_track_screen_y_down_radii: Option<f64>, pub entered_circle: bool, pub lateral_miss: bool, pub miss_category: String, pub closest_approach_radii: Option<f64>, pub landing_method: String, pub landing_time_ms: Option<i64>, pub reason: Option<String> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Aim { pub dx: Option<f64>, pub dy: Option<f64>, pub distance_px: Option<f64>, pub distance_radii: Option<f64>, pub stop: Option<Point>, pub exit: Option<Point>, pub target: Point, pub cursor_path: Vec<Point>, pub aim_class: String, pub signed_landing_error_radii: Option<f64>, pub trajectory: Trajectory }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event { pub object_index: usize, pub target_time_ms: i64, pub click_associated: bool, pub aim: Aim }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingEvent { pub object_index: usize, pub target_time_ms: i64, pub click_time_ms: Option<i64>, pub offset_ms: Option<i64>, pub category: String, pub aim_inside_circle: Option<bool>, pub aim_distance_radii: Option<f64>, pub cursor_position: Option<Point>, pub target_position: Point, pub aim_offset_radii: Option<Point>, pub aim_class: Option<String>, pub crossed_target_before_click: Option<bool> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TapTiming { pub early: usize, pub on_time: usize, pub late: usize, pub measured: usize, pub median_offset_ms: Option<f64>, pub hit_window_ms: f64 }
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TapAimCounts { pub measured: usize, pub sum_error_radii: f64, pub overshoots: usize, pub undershoots: usize, pub centered: usize, pub side: usize }
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TapAimByTiming { pub early: TapAimCounts, pub on_time: TapAimCounts, pub late: TapAimCounts }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TapAimSummary { pub mean_error_radii: Option<f64>, pub matched: usize, pub coverage: f64, pub overshoots: usize, pub undershoots: usize, pub centered: usize, pub side: usize, pub inside_circle: usize, pub mean_offset_x_radii: Option<f64>, pub mean_offset_y_radii: Option<f64>, pub by_timing: TapAimByTiming }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary { pub circles: usize, pub clicks: usize, pub matched_circles: usize, pub unmatched_circles: usize, pub matched_non_circle_objects: usize, pub non_circle_matched_types: serde_json::Value, pub unmatched_clicks: usize, pub mean_aim_error_px: Option<f64>, pub mean_aim_error_radii: Option<f64>, pub area_aim_error_radii: Option<f64>, pub mean_along_approach_aim_error_radii: Option<f64>, pub mean_signed_cross_track_screen_y_down_radii: Option<f64>, pub aim_spread_along: Option<f64>, pub aim_spread_side: Option<f64>, pub entered_targets: usize, pub trajectory_samples: usize, pub trajectory_candidates: usize, pub trajectory_coverage: f64, pub ambiguous_trajectories: usize, pub median_signed_landing_error_radii: Option<f64>, pub median_area_scale_factor: Option<f64>, pub overshoots: usize, pub undershoots: usize, pub centered: usize, pub lateral_misses: usize, pub near_misses: usize, pub wide_misses: usize, pub aim_direction_counts: serde_json::Value, pub excluded_non_circle_objects: usize, pub early: usize, pub near_zero: usize, pub late: usize }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis { pub summary: Summary, pub events: Vec<Event>, pub warnings: Vec<String>, pub timing_events: Vec<TimingEvent>, pub tap_timing: TapTiming, pub tap_aim: TapAimSummary }

fn cursor_at(frames: &[Frame], time_ms: i64) -> Option<(f64, f64)> {
    let after = frames.partition_point(|frame| frame.time_ms < time_ms);
    if after < frames.len() && frames[after].time_ms == time_ms {
        return Some((frames[after].x, frames[after].y));
    }
    let before = frames.get(after.checked_sub(1)?)?;
    let next = frames.get(after)?;
    let span = next.time_ms - before.time_ms;
    if span <= 0 { return Some((before.x, before.y)); }
    let t = ((time_ms-before.time_ms) as f64 / span as f64).clamp(0.0,1.0);
    Some((before.x+(next.x-before.x)*t,before.y+(next.y-before.y)*t))
}
fn click_aim_class(frames: &[Frame], time_ms: i64, x: f64, y: f64, tx: f64, ty: f64, radius: f64) -> (&'static str, bool) {
    let press_distance=(x-tx).hypot(y-ty);
    let end=frames.partition_point(|frame| frame.time_ms <= time_ms);
    let start=frames.partition_point(|frame| frame.time_ms < time_ms.saturating_sub(120));
    let recent=&frames[start.min(end)..end];
    let crossed=recent.windows(2).any(|pair| approach::point_segment_distance(tx,ty,pair[0].x,pair[0].y,pair[1].x,pair[1].y) <= (2.0_f64).max(radius*0.25));
    let previous=recent.get(recent.len().saturating_sub(2));
    let radial_velocity=previous.map(|f|press_distance-(f.x-tx).hypot(f.y-ty));
    if press_distance/radius > 0.25 {
        if crossed && press_distance > radius*0.25 && radial_velocity.is_some_and(|v|v>0.0) { return ("overshoot",crossed); }
        if !crossed && radial_velocity.is_some_and(|v|v<0.0) { return ("undershoot",crossed); }
        let dx=x-tx; let dy=y-ty;
        return (if dx.abs()>=dy.abs(){if dx<0.0{"left"}else{"right"}}else if dy<0.0{"up"}else{"down"},crossed);
    }
    ("centered",crossed)
}

struct Reader<'a> { b: &'a [u8], p: usize }
impl<'a> Reader<'a> {
 fn take(&mut self,n:usize)->Result<&'a [u8]>{let end=self.p.checked_add(n).context("length overflow")?; let s=self.b.get(self.p..end).context("truncated replay")?; self.p=end; Ok(s)}
 fn u8(&mut self)->Result<u8>{Ok(self.take(1)?[0])}
 fn i16(&mut self)->Result<i16>{Ok(i16::from_le_bytes(self.take(2)?.try_into()?))}
 fn i32(&mut self)->Result<i32>{Ok(i32::from_le_bytes(self.take(4)?.try_into()?))}
 fn i64(&mut self)->Result<i64>{Ok(i64::from_le_bytes(self.take(8)?.try_into()?))}
 fn leb(&mut self)->Result<usize>{let mut n=0usize; for s in 0..5 {let b=self.u8()?; n|=((b&127) as usize)<<(s*7); if b&128==0{return Ok(n)}} bail!("invalid string length")}
 fn osu_string(&mut self)->Result<String>{match self.u8()?{0=>Ok(String::new()),0x0b=>{let n=self.leb()?; Ok(String::from_utf8_lossy(self.take(n)?).into_owned())},_=>bail!("invalid osu string")}}
}
/// Parse identity and mod metadata from an OSR without decompressing replay frames.
/// This is used while listing many replays so discovery stays cheap and bounded.
pub fn parse_replay_header(bytes: &[u8]) -> Result<ReplayHeader> {
    let mut reader = Reader { b:bytes, p:0 };
    let mode = reader.u8()?;
    let client_version = reader.i32()?;
    let beatmap_hash = reader.osu_string()?;
    let player_name = reader.osu_string()?;
    let _replay_hash = reader.osu_string()?;
    for _ in 0..6 { let _ = reader.i16()?; }
    let _score = reader.i32()?;
    let _combo = reader.i16()?;
    let _perfect = reader.u8()?;
    let mods = reader.i32()? as u32;
    Ok(ReplayHeader { mode, client_version, beatmap_hash, player_name, mods })
}

pub fn parse_replay(bytes:&[u8])->Result<Replay>{let mut r=Reader{b:bytes,p:0}; let mode=r.u8()?; let version=r.i32()?; let beatmap_hash=r.osu_string()?; let player_name=r.osu_string()?; let replay_hash=r.osu_string()?; for _ in 0..6{let _=r.i16()?;} let _score=r.i32()?; let _combo=r.i16()?; let _perfect=r.u8()?; let mods=r.i32()? as u32; let _life=r.osu_string()?; let _ticks=r.i64()?; let n=r.i32()?; if n<13 || n as usize>bytes.len().saturating_sub(r.p){bail!("invalid replay frame data length")}; let compressed=r.take(n as usize)?; let mut out=Vec::new(); lzma_rs::lzma_decompress(&mut Cursor::new(compressed),&mut out).context("could not decompress replay")?; if out.len()>MAX_DECOMPRESSED{bail!("replay frame data exceeds 16 MiB")}; let text=String::from_utf8_lossy(&out); let mut frames=Vec::new(); let mut t=0i64; for raw in text.split(','){if frames.len()>=MAX_FRAMES{bail!("more than 500,000 replay frames")};let p:Vec<_>=raw.split('|').collect();if p.len()<4{continue};let (Ok(dt),Ok(x),Ok(y),Ok(keys))=(p[0].parse::<f64>(),p[1].parse::<f64>(),p[2].parse::<f64>(),p[3].parse::<i64>())else{continue};if dt as i64 == -12345{continue};t+=dt.round() as i64; frames.push(Frame{time_ms:t,x,y,keys:keys as u32});} let mut clicks=Vec::new();let mut prev=0u32;for f in &frames{let pressed=f.keys&0x0f&!prev;if pressed!=0{clicks.push(f.time_ms);}prev=f.keys&0x0f;} Ok(Replay{mode,client_version:version,beatmap_hash,player_name,replay_hash,mods,frames,clicks})}
pub fn parse_beatmap(text: &str) -> Result<Beatmap> {
    let (mut title, mut artist, mut difficulty) = (String::new(), String::new(), String::new());
    let (mut mode, mut circle_size, mut overall_difficulty) = (0_u8, 5.0_f64, 5.0_f64);
    let mut hit_objects = Vec::new();
    let mut in_objects = false;
    for line in text.lines() {
        let line = line.trim();
        if line == "[HitObjects]" { in_objects = true; continue; }
        if line.starts_with('[') { in_objects = false; }
        if in_objects {
            let parts: Vec<_> = line.split(',').collect();
            if parts.len() < 5 { continue; }
            let Ok(x) = parts[0].parse::<f64>() else { continue };
            let Ok(y) = parts[1].parse::<f64>() else { continue };
            let Ok(time_ms) = parts[2].parse::<i64>() else { continue };
            let object_type = parts[3].parse::<u32>().unwrap_or(1);
            let kind = if object_type & 1 != 0 { "circle" }
                else if object_type & 2 != 0 { "slider" }
                else if object_type & 8 != 0 { "spinner" }
                else if object_type & 128 != 0 { "hold" }
                else { "unknown" };
            hit_objects.push(HitObject { x, y, time_ms, index:hit_objects.len(), kind:kind.into() });
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let value = value.trim();
            match key.trim() {
                "Title" => title = value.into(), "Artist" => artist = value.into(),
                "Version" => difficulty = value.into(),
                "Mode" => mode = value.parse().unwrap_or(0),
                "CircleSize" => circle_size = value.parse().unwrap_or(5.0),
                "OverallDifficulty" => overall_difficulty = value.parse().unwrap_or(5.0),
                _ => {}
            }
        }
    }
    let md5 = format!("{:x}", md5::Md5::digest(text.as_bytes()));
    Ok(Beatmap { md5, title, artist, difficulty_name:difficulty, mode, circle_size, overall_difficulty, hit_objects })
}

/// Chart rhythm and spacing context, not a measure of a player's aim skill.
pub fn map_style_profile(beatmap: &Beatmap) -> serde_json::Value {
    let objects: Vec<&HitObject> = beatmap.hit_objects.iter()
        .filter(|object| object.kind == "circle" || object.kind == "slider")
        .collect();
    let object_count = objects.len();
    let sliders = objects.iter().filter(|object| object.kind == "slider").count();
    let radius = (54.4 - 4.48 * beatmap.circle_size).max(1.0);
    let mut jumps = 0usize;
    let mut fast_gaps = 0usize;
    let mut sharp_turns = 0usize;
    let mut spacing = 0.0;
    let mut transitions = 0usize;
    let mut previous_vector: Option<(f64, f64)> = None;
    for pair in objects.windows(2) {
        let dx = pair[1].x - pair[0].x;
        let dy = pair[1].y - pair[0].y;
        let distance_radii = dx.hypot(dy) / radius;
        let interval = pair[1].time_ms - pair[0].time_ms;
        transitions += 1;
        spacing += distance_radii;
        if distance_radii >= 3.5 { jumps += 1; }
        if (1..=180).contains(&interval) { fast_gaps += 1; }
        if let Some((previous_x, previous_y)) = previous_vector {
            let lengths = previous_x.hypot(previous_y) * dx.hypot(dy);
            if lengths > 0.0 {
                let cosine = ((previous_x * dx + previous_y * dy) / lengths).clamp(-1.0, 1.0);
                if cosine.acos().to_degrees() >= 100.0 { sharp_turns += 1; }
            }
        }
        previous_vector = Some((dx, dy));
    }
    let duration_ms = objects.first().zip(objects.last())
        .map(|(first, last)| last.time_ms - first.time_ms).unwrap_or(0);
    serde_json::json!({
        "objects":object_count,
        "transitions":transitions,
        "jumpShare":(transitions > 0).then_some(jumps as f64 / transitions as f64),
        "fastGapShare":(transitions > 0).then_some(fast_gaps as f64 / transitions as f64),
        "sharpTurnShare":(transitions > 1).then_some(sharp_turns as f64 / (transitions - 1) as f64),
        "sliderShare":(object_count > 0).then_some(sliders as f64 / object_count as f64),
        "meanSpacingRadii":(transitions > 0).then_some(spacing / transitions as f64),
        "objectsPerMinute":(duration_ms > 0).then_some(object_count as f64 * 60_000.0 / duration_ms as f64),
    })
}

use md5::Digest;
pub fn analyze(replay: &Replay, beatmap: &Beatmap) -> Result<Analysis> {
    if replay.mode != 0 || beatmap.mode != 0 { bail!("Replay analysis supports osu!standard. Choose a replay from that mode."); }
    if !replay.beatmap_hash.is_empty() && replay.beatmap_hash != beatmap.md5 { bail!("The beatmap does not match the replay."); }

    let hard_rock = replay.mods & (1 << 4) != 0;
    let easy = replay.mods & (1 << 1) != 0;
    let circle_size = (beatmap.circle_size * if hard_rock { 1.3 } else if easy { 0.5 } else { 1.0 }).clamp(0.0, 10.0);
    let overall_difficulty = (beatmap.overall_difficulty * if hard_rock { 1.4 } else if easy { 0.5 } else { 1.0 }).clamp(0.0, 10.0);
    let radius = (54.4 - 4.48 * circle_size).max(1.0);
    let hit_window = 199.5 - 10.0 * overall_difficulty;
    let y_for = |y: f64| if hard_rock { PLAYFIELD_HEIGHT - y } else { y };

    // Keep press timing in its own result fields. It is never used by the aim
    // trajectory or area recommendation calculation.
    let circles: Vec<&HitObject> = beatmap.hit_objects.iter().filter(|o| o.kind == "circle").collect();
    // Tap Flow uses the older keydown-to-earliest-nearest-object mapping. Keep
    // this matching separate from the trajectory analyzer below.
    let tap_hit_window=hit_window.max(100.0);
    let mut ordered_objects: Vec<&HitObject> = beatmap.hit_objects.iter().collect();
    ordered_objects.sort_by_key(|object|(object.time_ms,object.index));
    let mut used_tap_objects=vec![false;ordered_objects.len()];
    let mut click_by_object: HashMap<usize, i64> = HashMap::new();
    for click in &replay.clicks {
        let mut best: Option<(usize, i64)> = None;
        let lower=click.saturating_sub(tap_hit_window.round() as i64);
        let upper=click.saturating_add(tap_hit_window.round() as i64);
        let start=ordered_objects.partition_point(|object|object.time_ms<lower);
        for index in start..ordered_objects.len() {
            let object=ordered_objects[index];
            if object.time_ms>upper { break; }
            if used_tap_objects[index] { continue; }
            let delta = (*click - object.time_ms).abs();
            if best.is_none_or(|(_, old)| delta < old) { best = Some((index, delta)); }
        }
        if let Some((index, _)) = best {
            used_tap_objects[index] = true;
            let object=ordered_objects[index];
            if object.kind=="circle" { click_by_object.insert(object.index,*click); }
        }
    }
    let (mut early, mut on_time, mut late) = (0_usize, 0_usize, 0_usize);
    let mut timing_offsets = Vec::new();
    let mut tap_distances = Vec::new();
    let mut tap_offsets_x = Vec::new();
    let mut tap_offsets_y = Vec::new();
    let mut tap_inside = 0usize;
    let (mut tap_over,mut tap_under,mut tap_centered,mut tap_side)=(0usize,0usize,0usize,0usize);
    let mut tap_aim_by_timing = TapAimByTiming::default();
    let mut timing_events = Vec::with_capacity(circles.len());
    for target in &circles {
        if let Some(click) = click_by_object.get(&target.index) {
            let offset = *click - target.time_ms;
            let category = if offset < -10 { early += 1; "early" }
                else if offset > 10 { late += 1; "late" }
                else { on_time += 1; "on-time" };
            timing_offsets.push(offset as f64);
            let position = cursor_at(&replay.frames, *click);
            let target_y = if hard_rock { PLAYFIELD_HEIGHT - target.y } else { target.y };
            let target_position = Point{x:target.x,y:target_y,time_ms:None,radius:Some(radius)};
            let (aim_inside_circle, aim_distance_radii, cursor_position, aim_offset_radii, aim_class, crossed_target_before_click) = if let Some((x,y)) = position {
                let distance = (x-target.x).hypot(y-target_y);
                let offset_x=(x-target.x)/radius;
                let offset_y=(y-target_y)/radius;
                tap_distances.push(distance/radius);
                tap_offsets_x.push(offset_x);
                tap_offsets_y.push(offset_y);
                if distance <= radius { tap_inside += 1; }
                let (aim_class,crossed)=click_aim_class(&replay.frames,*click,x,y,target.x,target_y,radius);
                match aim_class {
                    "overshoot"=>tap_over+=1,"undershoot"=>tap_under+=1,"centered"=>tap_centered+=1,_=>tap_side+=1,
                }
                let timing_bucket = match category { "early" => &mut tap_aim_by_timing.early, "late" => &mut tap_aim_by_timing.late, _ => &mut tap_aim_by_timing.on_time };
                timing_bucket.measured += 1;
                timing_bucket.sum_error_radii += distance / radius;
                match aim_class { "overshoot" => timing_bucket.overshoots += 1, "undershoot" => timing_bucket.undershoots += 1, "centered" => timing_bucket.centered += 1, _ => timing_bucket.side += 1 }
                (Some(distance <= radius), Some(distance/radius), Some(Point{x,y,time_ms:Some(*click),radius:None}), Some(Point{x:offset_x,y:offset_y,time_ms:Some(*click),radius:None}), Some(aim_class.to_owned()), Some(crossed))
            } else { (None,None,None,None,None,None) };
            timing_events.push(TimingEvent { object_index:target.index, target_time_ms:target.time_ms,
                click_time_ms:Some(*click), offset_ms:Some(offset), category:category.into(), aim_inside_circle, aim_distance_radii, cursor_position, target_position, aim_offset_radii, aim_class, crossed_target_before_click });
        } else {
            timing_events.push(TimingEvent { object_index:target.index, target_time_ms:target.time_ms,
                click_time_ms:None, offset_ms:None, category:"unmatched".into(), aim_inside_circle:None, aim_distance_radii:None, cursor_position:None,
                target_position:Point{x:target.x,y:y_for(target.y),time_ms:None,radius:Some(radius)}, aim_offset_radii:None, aim_class:None, crossed_target_before_click:None });
        }
    }
    let mut sorted_offsets = timing_offsets.clone();
    sorted_offsets.sort_by(f64::total_cmp);
    let median_offset_ms = if sorted_offsets.is_empty() { None } else {
        let mid = sorted_offsets.len() / 2;
        Some(if sorted_offsets.len() % 2 == 0 { (sorted_offsets[mid - 1] + sorted_offsets[mid]) / 2.0 } else { sorted_offsets[mid] })
    };
    let tap_timing = TapTiming { early, on_time, late, measured:timing_offsets.len(), median_offset_ms, hit_window_ms:tap_hit_window };
    let mean = |values:&[f64]| if values.is_empty(){None}else{Some(values.iter().sum::<f64>()/values.len() as f64)};
    let tap_aim = TapAimSummary { mean_error_radii:mean(&tap_distances), matched:tap_distances.len(), coverage:if circles.is_empty(){0.0}else{tap_distances.len() as f64/circles.len() as f64}, overshoots:tap_over, undershoots:tap_under, centered:tap_centered, side:tap_side, inside_circle:tap_inside, mean_offset_x_radii:mean(&tap_offsets_x), mean_offset_y_radii:mean(&tap_offsets_y), by_timing:tap_aim_by_timing };
    // Preserve the trajectory analyzer's pre-existing click-association scan;
    // Tap Flow's revised matching above must not alter Replay Lab results.
    let mut used_objects = vec![false; beatmap.hit_objects.len()];
    for click in &replay.clicks {
        let mut best: Option<(usize, f64)> = None;
        for (index, object) in beatmap.hit_objects.iter().enumerate() {
            if used_objects[index] { continue; }
            let delta = (*click - object.time_ms).abs() as f64;
            if delta > hit_window { continue; }
            if best.is_none_or(|(_, old)| delta < old) { best = Some((index, delta)); }
        }
        if let Some((index,_))=best { used_objects[index]=true; }
    }
    let mut matched_circles = HashSet::new();
    let mut matched_non_circle_objects = 0;
    for (index, object) in beatmap.hit_objects.iter().enumerate() {
        if !used_objects[index] { continue; }
        if object.kind == "circle" { matched_circles.insert(object.index); }
        else { matched_non_circle_objects += 1; }
    }

    let first_time = replay.frames.first().map_or(i64::MAX, |f| f.time_ms);
    let last_time = replay.frames.last().map_or(i64::MIN, |f| f.time_ms);
    let in_span: Vec<&HitObject> = circles.iter().copied()
        .filter(|o| o.time_ms >= first_time.saturating_sub(180) && o.time_ms <= last_time).collect();
    let mut events = Vec::with_capacity(in_span.len());
    let mut errors_px = Vec::new();
    let mut errors_radii = Vec::new();
    let mut signed_landing = Vec::new();
    let mut area_scale_factors = Vec::new();
    let mut signed_cross_track = Vec::new();
    let mut entered_targets = 0;
    let mut overshoots = 0;
    let mut undershoots = 0;
    let mut centered = 0;
    let mut lateral_misses = 0;
    let mut near_misses = 0;
    let mut wide_misses = 0;
    let mut direction_counts = serde_json::Map::new();

    for (index, target) in in_span.iter().enumerate() {
        let next = in_span.get(index + 1).map(|o| trajectory::Point {x:o.x, y:y_for(o.y)});
        let target_pos = trajectory::Point {x:target.x, y:y_for(target.y)};
        let target_json = Point {x:target_pos.x, y:target_pos.y, time_ms:None, radius:Some(radius)};
        let Some(landing) = trajectory::find_landing(&replay.frames, target.time_ms, target_pos.clone(), next, radius) else {
            events.push(Event {object_index:target.index, target_time_ms:target.time_ms, click_associated:matched_circles.contains(&target.index),
                aim:uncertain_aim(target_json, None, None, "no-clear-stop-or-turn")});
            continue;
        };
        let landing_index = (landing.landing.path_index.round() as usize).min(replay.frames.len().saturating_sub(1));
        let approach_start = landing.path_start.max(replay.frames.partition_point(|f| f.time_ms < target.time_ms - 260));
        let Some(approach) = approach::find_approach_axis(&replay.frames, approach_start, landing_index, target_pos.x, target_pos.y, radius) else {
            events.push(Event {object_index:target.index, target_time_ms:target.time_ms, click_associated:matched_circles.contains(&target.index),
                aim:uncertain_aim(target_json, Some(Point{x:landing.landing.x,y:landing.landing.y,time_ms:Some(landing.landing.time_ms.round() as i64),radius:None}),
                    Some(Point{x:landing.exit.x,y:landing.exit.y,time_ms:None,radius:None}), "approach-direction-unavailable")});
            continue;
        };
        let axis = approach.axis;
        let (dx, dy) = (landing.landing.x - target_pos.x, landing.landing.y - target_pos.y);
        let distance_px = dx.hypot(dy);
        let signed_px = dx * axis.x + dy * axis.y;
        let cross_px = (dx * axis.y - dy * axis.x).abs();
        let signed_radii = signed_px / radius;
        let distance_radii = distance_px / radius;
        let mut closest_path_px = f64::INFINITY;
        let path_end = landing_index.min(landing.path_end);
        for i in landing.path_start..=path_end {
            let point = replay.frames[i];
            closest_path_px = closest_path_px.min((point.x-target_pos.x).hypot(point.y-target_pos.y));
            if i < path_end {
                let next_point = replay.frames[i+1];
                closest_path_px = closest_path_px.min(approach::point_segment_distance(target_pos.x,target_pos.y,point.x,point.y,next_point.x,next_point.y));
            }
        }
        let entered_circle = closest_path_px <= radius + 1e-6;
        let lateral_miss = !entered_circle && cross_px > radius * 0.25 && distance_px >= radius * 0.8;
        let aim_class = if signed_px > radius * 0.2 { "overshoot" } else if signed_px < -radius * 0.2 { "undershoot" } else { "centered" };
        if aim_class != "centered" && cross_px <= radius * 0.9 {
            let start_frame = replay.frames[approach.start_index];
            let travel_px = (target_pos.x - start_frame.x) * axis.x + (target_pos.y - start_frame.y) * axis.y;
            if travel_px >= radius * 1.5 {
                let factor = 1.0 + signed_px / travel_px;
                if factor.is_finite() && (0.5..=1.5).contains(&factor) {
                    area_scale_factors.push(factor);
                }
            }
        }
        let direction_severity = if signed_radii >= 1.0 { "far-overshoot" } else if signed_radii <= -1.0 { "far-undershoot" } else { "normal" };
        let miss_category = if entered_circle {"entered"} else if lateral_miss {"lateral"} else if closest_path_px <= radius*1.5 {"near"} else {"wide"};
        match aim_class {"overshoot"=>overshoots+=1,"undershoot"=>undershoots+=1,_=>centered+=1};
        if entered_circle {entered_targets+=1;} if lateral_miss {lateral_misses+=1;} if miss_category=="near" {near_misses+=1;} if miss_category=="wide" {wide_misses+=1;}
        let count = direction_counts.entry(aim_class.to_owned()).or_insert(serde_json::Value::from(0));
        *count = serde_json::Value::from(count.as_u64().unwrap_or(0) + 1);
        errors_px.push(distance_px); errors_radii.push(distance_radii); signed_landing.push(signed_radii);
        let cross_signed = (axis.x*dy-axis.y*dx)/radius;
        signed_cross_track.push(cross_signed);
        let trace_start = approach_start.max(landing.path_start).min(landing.departure_end);
        let trace_end = landing.departure_end.min(replay.frames.len().saturating_sub(1));
        let trace_length = trace_end.saturating_sub(trace_start) + 1;
        let cursor_path: Vec<Point> = if trace_length > 36 {
            (0..36).map(|n| { let at=trace_start + (n*(trace_length-1)+17)/35; let f=replay.frames[at]; Point{x:f.x,y:f.y,time_ms:Some(f.time_ms),radius:None} }).collect()
        } else { (trace_start..=trace_end).map(|at| {let f=replay.frames[at];Point{x:f.x,y:f.y,time_ms:Some(f.time_ms),radius:None}}).collect() };
        events.push(Event {object_index:target.index,target_time_ms:target.time_ms,click_associated:matched_circles.contains(&target.index),aim:Aim{
            dx:Some(dx),dy:Some(dy),distance_px:Some(distance_px),distance_radii:Some(distance_radii),
            stop:Some(Point{x:landing.landing.x,y:landing.landing.y,time_ms:Some(landing.landing.time_ms.round() as i64),radius:None}),
            exit:Some(Point{x:landing.exit.x,y:landing.exit.y,time_ms:None,radius:None}),target:target_json,cursor_path,
            aim_class:aim_class.into(),signed_landing_error_radii:Some(signed_radii),trajectory:Trajectory{
                status:"measured".into(),aim_class:aim_class.into(),signed_landing_error_radii:Some(signed_radii),signed_landing_error_px:Some(signed_px),direction_severity:direction_severity.into(),
                approach_axis:Some(Point{x:axis.x,y:axis.y,time_ms:None,radius:None}),cross_track_radii:Some(cross_px/radius),signed_cross_track_screen_y_down_radii:Some(cross_signed),
                entered_circle,lateral_miss,miss_category:miss_category.into(),closest_approach_radii:Some(closest_path_px/radius),landing_method:landing.landing.method.into(),landing_time_ms:Some(landing.landing.time_ms.round() as i64),reason:None
            }
        }});
    }

    let measured = events.iter().filter(|e| e.aim.trajectory.status == "measured").count();
    let abs_signed: Vec<f64> = signed_landing.iter().map(|v|v.abs()).collect();
    let mean = |values:&[f64]| if values.is_empty(){None}else{Some(values.iter().sum::<f64>()/values.len() as f64)};
    let median = |values:&[f64]| {let mut v=values.to_vec();v.sort_by(f64::total_cmp);if v.is_empty(){None}else{Some(if v.len()%2==0{(v[v.len()/2-1]+v[v.len()/2])/2.0}else{v[v.len()/2]})}};
    let spread = |values:&[f64]| {let center=median(values)?;let deviations:Vec<f64>=values.iter().map(|v|(v-center).abs()).collect();median(&deviations)};
    let trajectory_coverage = if events.is_empty(){0.0}else{measured as f64/events.len() as f64};
    let mut warnings = vec!["Circle matches are estimates. Stacked circles and notelock can differ from in-game judgments.".to_owned()];
    let excluded_non_circle_objects = beatmap.hit_objects.iter().filter(|o|o.kind!="circle").count();
    if excluded_non_circle_objects>0 { warnings.push("Slider, spinner, and hold objects do not receive circle trajectory analysis.".into()); }
    let non_circle_types = serde_json::json!({"slider":beatmap.hit_objects.iter().filter(|o|o.kind=="slider").count(),"spinner":beatmap.hit_objects.iter().filter(|o|o.kind=="spinner").count(),"hold":beatmap.hit_objects.iter().filter(|o|o.kind=="hold").count()});
    let summary = Summary {circles:circles.len(),clicks:replay.clicks.len(),matched_circles:matched_circles.len(),unmatched_circles:circles.len().saturating_sub(matched_circles.len()),matched_non_circle_objects,
        non_circle_matched_types:non_circle_types,unmatched_clicks:replay.clicks.len().saturating_sub(matched_circles.len()+matched_non_circle_objects),
        mean_aim_error_px:mean(&errors_px),mean_aim_error_radii:mean(&errors_radii),area_aim_error_radii:mean(&abs_signed),mean_along_approach_aim_error_radii:mean(&abs_signed),mean_signed_cross_track_screen_y_down_radii:mean(&signed_cross_track),
        aim_spread_along:spread(&signed_landing),aim_spread_side:spread(&signed_cross_track),entered_targets,trajectory_samples:measured,trajectory_candidates:events.len(),trajectory_coverage,ambiguous_trajectories:events.len().saturating_sub(measured),median_signed_landing_error_radii:median(&signed_landing),median_area_scale_factor:median(&area_scale_factors),
        overshoots,undershoots,centered,lateral_misses,near_misses,wide_misses,aim_direction_counts:serde_json::Value::Object(direction_counts),excluded_non_circle_objects,
        early,near_zero:on_time,late};
    Ok(Analysis { summary, events, warnings, timing_events, tap_timing, tap_aim })
}

fn uncertain_aim(target: Point, stop: Option<Point>, exit: Option<Point>, reason: &str) -> Aim {
    Aim {dx:None,dy:None,distance_px:None,distance_radii:None,stop,exit,target,cursor_path:Vec::new(),aim_class:"uncertain".into(),signed_landing_error_radii:None,
        trajectory:Trajectory {status:"ambiguous".into(),aim_class:"uncertain".into(),signed_landing_error_radii:None,signed_landing_error_px:None,direction_severity:"normal".into(),approach_axis:None,cross_track_radii:None,signed_cross_track_screen_y_down_radii:None,entered_circle:false,lateral_miss:false,miss_category:"ambiguous".into(),closest_approach_radii:None,landing_method:String::new(),landing_time_ms:None,reason:Some(reason.into())}}
}

#[cfg(test)]
mod tap_timing_tests {
    use super::*;

    #[test]
    fn tap_aim_is_split_by_early_on_time_and_late_inputs() {
        let replay = Replay {
            mode: 0, client_version: 0, beatmap_hash: String::new(), player_name: "P".into(),
            replay_hash: String::new(), mods: 0,
            frames: vec![
                Frame { time_ms: 0, x: 256.0, y: 192.0, keys: 0 },
                Frame { time_ms: 980, x: 256.0, y: 192.0, keys: 0 },
                Frame { time_ms: 1000, x: 256.0, y: 192.0, keys: 0 },
                Frame { time_ms: 2000, x: 256.0, y: 192.0, keys: 0 },
                Frame { time_ms: 3020, x: 256.0, y: 192.0, keys: 0 },
            ],
            clicks: vec![980, 2000, 3020],
        };
        let beatmap = Beatmap {
            md5: String::new(), title: String::new(), artist: String::new(), difficulty_name: String::new(),
            mode: 0, circle_size: 5.0, overall_difficulty: 5.0,
            hit_objects: [1000, 2000, 3000].into_iter().enumerate().map(|(index, time_ms)| HitObject {
                x: 256.0, y: 192.0, time_ms, index, kind: "circle".into(),
            }).collect(),
        };
        let result = analyze(&replay, &beatmap).unwrap();
        assert_eq!(result.tap_timing.early, 1);
        assert_eq!(result.tap_timing.on_time, 1);
        assert_eq!(result.tap_timing.late, 1);
        assert_eq!(result.tap_aim.by_timing.early.measured, 1);
        assert_eq!(result.tap_aim.by_timing.on_time.centered, 1);
        assert_eq!(result.tap_aim.by_timing.late.measured, 1);
    }
}
