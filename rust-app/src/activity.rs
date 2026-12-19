use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, State};

const LIMIT: u64 = 2 * 1024 * 1024;
const ACTIVE: &str = "events.jsonl";
const PREVIOUS: &str = "events.previous.jsonl";
const REVIEW_ACTIVE: &str = "review.jsonl";
const REVIEW_PREVIOUS: &str = "review.previous.jsonl";
const PAUSED: &str = "paused";

#[derive(Default)]
pub struct ActivityLock(Mutex<u64>);

use crate::review::{self, Label, Sample, Trace};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

const SALT: &str = "review-salt";

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    Navigation {
        id: String,
    },
    Action {
        id: String,
    },
    Setting {
        id: String,
        value: f64,
    },
    Analysis {
        source: String,
        outcome: String,
        elapsed_ms: u32,
        counts: Option<[u32; 5]>,
    },
    Playback {
        action: String,
        replay: Uuid,
        note: usize,
        position_ms: u16,
        speed: f64,
    },
    ReviewBatch {
        replay: Uuid,
        samples: Vec<Sample>,
    },
    Annotation {
        sample: Box<Sample>,
        label: Label,
        elapsed_ms: u32,
        #[serde(default)]
        id: Option<Uuid>,
    },
    UndoAnnotation {
        target: String,
        sample: Box<Sample>,
    },
}

impl Event {
    fn valid(&self) -> bool {
        match self {
            Self::Navigation { id } => matches!(
                id.as_str(),
                "replays" | "mouse" | "imports" | "trainer" | "straightness" | "diagnostics" | "stability" | "areas" | "settings"
            ),
            Self::Action { id } => matches!(
                id.as_str(),
                "selectReplay"
                    | "checkReplay"
                    | "refreshButton"
                    | "rescanButton"
                    | "chooseImportFiles"
                    | "importSelectAll"
                    | "importClearSelection"
                    | "clearImportQueue"
                    | "inspectImported"
                    | "loadImportRecommendations"
                    | "deleteImportProfile"
                    | "compareReplays"
                    | "viewAreaRecommendation"
                    | "selectReplaysInRange"
                    | "clearCheckedReplays"
                    | "selectAimMaps"
                    | "toggleAllAimPaths"
                    | "clearMapNoteSelection"
                    | "saveAreaButton"
                    | "deleteAreaPreset"
                    | "pathButton"
                    | "stablePathButton"
                    | "lazerPathButton"
                    | "tapReplaySelectAll"
                    | "tapReplayClear"
                    | "tapChooseArea"
                    | "inspectTapReplays"
                    | "tapSuggestArea"
                    | "suggestFromHistory"
                    | "resetComparisonSettings"
                    | "showMoreReplays"
                    | "chooseAreaPreset"
                    | "changeReplayFilter"
                    | "selectImportedResult"
                    | "selectTapResult"
                    | "selectMapNote"
                    | "changeMapAimFilter"
            ),
            Self::Setting { id, value } => {
                let range = match id.as_str() {
                    "uiScale" => 1.0..=1.7,
                    "checkStrictness" => 1.0..=5.0,
                    "mapStyleToggle" | "useMeasuredResize" => 0.0..=1.0,
                    "checkMinSamples" => 1.0..=100.0,
                    "checkMinCoverage" => 5.0..=95.0,
                    "checkMinPlays" => 1.0..=50.0,
                    "checkMinStopsPerPlay" => 1.0..=1000.0,
                    "checkMinTotalStops" => 1.0..=5000.0,
                    "checkMinDirectionShare" => 50.0..=95.0,
                    "checkMinAgreement" => 50.0..=100.0,
                    "aimMapThreshold" => 0.0..=100.0,
                    "mouseSensitivity" => 0.01..=100.0,
                    "trainerSpeed" => 0.25..=2.0,
                    _ => return false,
                };
                range.contains(value)
            }
            Self::Analysis {
                source,
                outcome,
                counts,
                ..
            } => {
                matches!(source.as_str(), "library" | "import" | "tap")
                    && match outcome.as_str() {
                        "success" => counts.is_some(),
                        "failed" | "timeout" | "map_pending" => counts.is_none(),
                        _ => false,
                    }
            }
            Self::Playback {
                action,
                position_ms,
                speed,
                ..
            } => {
                matches!(
                    action.as_str(),
                    "start" | "pause" | "complete" | "replay" | "scrub" | "leave" | "next"
                ) && i64::from(*position_ms) <= review::MAX_DURATION
                    && (0.25..=2.0).contains(speed)
            }
            Self::ReviewBatch { samples, .. } => samples.len() <= 4,
            Self::Annotation { .. } | Self::UndoAnnotation { .. } => true,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    timestamp_ms: i64,
    event: Event,
}

#[derive(Default, Serialize)]
pub struct Summary {
    paused: bool,
    events: usize,
    labels: [Category; Label::COUNT],
    pending: usize,
    undo_labels: Vec<UndoLabel>,
    #[serde(skip)]
    restored: Vec<(Uuid, usize)>,
    #[serde(skip)]
    annotations: Vec<(UndoLabel, Box<Sample>)>,
    no_eligible: usize,
    #[serde(skip)]
    empty: HashSet<Uuid>,
    #[serde(skip)]
    reviewed: HashSet<(Uuid, usize)>,
    #[serde(skip)]
    queue: BTreeMap<(Uuid, usize), Sample>,
}

#[derive(Clone, Serialize)]
struct UndoLabel {
    target: String,
    note: usize,
    label: Label,
    timestamp_ms: i64,
}

#[derive(Default, Serialize)]
struct Category {
    count: usize,
    inside: usize,
    along_radii: f64,
    lateral_radii: f64,
    radial_radii: f64,
    severity: f64,
}

fn storage_error(_: impl std::fmt::Display) -> String {
    "Activity history storage is unavailable".into()
}

fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(storage_error)?
        .join("activity-history"))
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn paused(dir: &Path) -> io::Result<bool> {
    dir.join(PAUSED).try_exists()
}

fn append(dir: &Path, event: Event, limit: u64) -> io::Result<()> {
    if !event.valid() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid activity event",
        ));
    }
    if paused(dir)? {
        return Ok(());
    }
    fs::create_dir_all(dir)?;
    let (active_name, previous_name) = match event {
        Event::ReviewBatch { .. } | Event::Annotation { .. } | Event::UndoAnnotation { .. } => {
            (REVIEW_ACTIVE, REVIEW_PREVIOUS)
        }
        _ => (ACTIVE, PREVIOUS),
    };
    let mut line = serde_json::to_vec(&Record {
        timestamp_ms: chrono::Utc::now().timestamp_millis(),
        event,
    })?;
    line.push(b'\n');
    let active = dir.join(active_name);
    match fs::metadata(&active) {
        Ok(meta) if meta.len().saturating_add(line.len() as u64 + 1) > limit => {
            let previous = dir.join(previous_name);
            remove(&previous)?;
            fs::rename(&active, previous)?;
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(active)?;
    // Delimit any partial line left by an interrupted write.
    if file.metadata()?.len() > 0 {
        use std::io::{Read, Seek, SeekFrom};
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0];
        file.read_exact(&mut last)?;
        if last != [b'\n'] {
            file.write_all(b"\n")?;
        }
    }
    file.write_all(&line)
}

fn summarize(dir: &Path) -> io::Result<Summary> {
    summarize_files(dir, &[PREVIOUS, ACTIVE, REVIEW_PREVIOUS, REVIEW_ACTIVE])
}

fn summarize_reviews(dir: &Path) -> io::Result<Summary> {
    summarize_files(dir, &[REVIEW_PREVIOUS, REVIEW_ACTIVE])
}

fn summarize_files(dir: &Path, names: &[&str]) -> io::Result<Summary> {
    use std::io::Read;
    let mut summary = Summary {
        paused: paused(dir)?,
        ..Summary::default()
    };
    for name in names {
        let file = match fs::File::open(dir.join(name)) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.take(LIMIT).read_to_end(&mut bytes)?;
        for line in bytes.split(|byte| *byte == b'\n') {
            let Ok(record) = serde_json::from_slice::<Record>(line) else {
                continue;
            };
            if !record.event.valid() {
                continue;
            }
            summary.events += 1;
            match record.event {
                Event::ReviewBatch { replay, samples } => {
                    if samples.is_empty() {
                        summary.empty.insert(replay);
                    } else {
                        summary.empty.remove(&replay);
                    }
                    for sample in samples {
                        let key = (sample.trace.replay, sample.trace.note);
                        if !summary.reviewed.contains(&key) {
                            summary.queue.entry(key).or_insert(sample);
                        }
                    }
                }
                Event::Annotation {
                    label, sample, id, ..
                } => {
                    let key = (sample.trace.replay, sample.trace.note);
                    summary.empty.remove(&key.0);
                    summary.queue.remove(&key);
                    summary.restored.retain(|restored| *restored != key);
                    if summary.reviewed.insert(key) {
                        let target = match id {
                            Some(id) => id.to_string(),
                            None => format!("{}:{}:{}", key.0, key.1, record.timestamp_ms),
                        };
                        let entry = UndoLabel {
                            target,
                            note: key.1,
                            label,
                            timestamp_ms: record.timestamp_ms,
                        };
                        summary.annotations.push((entry, sample));
                    }
                }
                Event::UndoAnnotation { target, sample } => {
                    summary.events -= 1;
                    let key = (sample.trace.replay, sample.trace.note);
                    if let Some(index) = summary
                        .annotations
                        .iter()
                        .position(|(entry, _)| entry.target == target)
                    {
                        summary.annotations.remove(index);
                        summary.reviewed.remove(&key);
                        summary.events -= 1;
                    }
                    // The marker carries the sample so rotation can drop its original annotation.
                    if !summary.reviewed.contains(&key) {
                        summary.empty.remove(&key.0);
                        summary.queue.insert(key, *sample);
                        summary.restored.retain(|restored| *restored != key);
                        summary.restored.push(key);
                    }
                }
                _ => {}
            }
        }
    }
    for (entry, sample) in &summary.annotations {
        let category = &mut summary.labels[entry.label.index()];
        let geometry = &sample.measurement;
        category.count += 1;
        category.inside += usize::from(geometry.inside);
        category.along_radii += geometry.along_radii;
        category.lateral_radii += geometry.lateral_radii;
        category.radial_radii += geometry.radial_radii;
        category.severity += geometry.severity;
    }
    if !summary.paused {
        summary.undo_labels = summary
            .annotations
            .iter()
            .rev()
            .map(|(entry, _)| entry.clone())
            .collect();
    }
    summary.pending = summary.queue.len();
    summary.no_eligible = summary.empty.len();
    Ok(summary)
}

fn client_event(event: &Event) -> bool {
    !matches!(
        event,
        Event::ReviewBatch { .. } | Event::Annotation { .. } | Event::UndoAnnotation { .. }
    ) && event.valid()
}

#[tauri::command]
pub async fn activity_record(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
    event: Event,
) -> Result<(), String> {
    let _guard = lock.0.lock().map_err(storage_error)?;
    if !client_event(&event) {
        return Err("Invalid activity event".into());
    }
    append(&directory(&app)?, event, LIMIT).map_err(storage_error)
}

#[tauri::command]
pub async fn activity_summary(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
) -> Result<Summary, String> {
    let _guard = lock.0.lock().map_err(storage_error)?;
    summarize(&directory(&app)?).map_err(storage_error)
}

#[tauri::command]
pub async fn activity_set_paused(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
    pause: bool,
) -> Result<(), String> {
    let mut generation = lock.0.lock().map_err(storage_error)?;
    *generation = generation.wrapping_add(1);
    let dir = directory(&app)?;
    if pause {
        fs::create_dir_all(&dir).map_err(storage_error)?;
        fs::write(dir.join(PAUSED), []).map_err(storage_error)
    } else {
        remove(&dir.join(PAUSED)).map_err(storage_error)
    }
}

#[tauri::command]
pub async fn activity_clear(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
) -> Result<(), String> {
    let mut generation = lock.0.lock().map_err(storage_error)?;
    *generation = generation.wrapping_add(1);
    let dir = directory(&app)?;
    for name in [PREVIOUS, ACTIVE, REVIEW_PREVIOUS, REVIEW_ACTIVE, SALT] {
        remove(&dir.join(name)).map_err(storage_error)?;
    }
    Ok(())
}

// A ticket prevents analyses already in flight from repopulating history after a privacy change.
pub fn review_ticket(app: &tauri::AppHandle) -> Option<u64> {
    let lock = app.state::<ActivityLock>();
    let generation = lock.0.lock().ok()?;
    (!paused(&directory(app).ok()?).ok()?).then_some(*generation)
}

pub fn queue_review(
    app: &tauri::AppHandle,
    ticket: u64,
    hash: &str,
    replay: &crate::parser::Replay,
    map: &crate::parser::Beatmap,
    analysis: &crate::parser::Analysis,
) -> Result<Option<(usize, usize)>, String> {
    let lock = app.state::<ActivityLock>();
    let generation = lock.0.lock().map_err(storage_error)?;
    let dir = directory(app)?;
    if *generation != ticket || paused(&dir).map_err(storage_error)? {
        return Ok(None);
    }
    fs::create_dir_all(&dir).map_err(storage_error)?;
    let salt = match fs::read(dir.join(SALT)) {
        Ok(bytes) => Uuid::from_slice(&bytes).map_err(storage_error)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let salt = Uuid::new_v4();
            fs::write(dir.join(SALT), salt.as_bytes()).map_err(storage_error)?;
            salt
        }
        Err(error) => return Err(storage_error(error)),
    };
    let id = review::replay_id(salt, hash);
    let summary = summarize_reviews(&dir).map_err(storage_error)?;
    let samples = review::sample_replay(replay, map, analysis, id, |note| {
        summary.queue.contains_key(&(id, note)) || summary.reviewed.contains(&(id, note))
    });
    let count = samples.len();
    let known = summary
        .queue
        .keys()
        .chain(&summary.reviewed)
        .any(|key| key.0 == id);
    if count > 0 || (!known && !summary.empty.contains(&id)) {
        append(
            &dir,
            Event::ReviewBatch {
                replay: id,
                samples,
            },
            LIMIT,
        )
        .map_err(storage_error)?;
    }
    let pending = if count > 0 {
        summarize_reviews(&dir).map_err(storage_error)?.pending
    } else {
        summary.pending
    };
    Ok(Some((count, pending)))
}

#[derive(Serialize)]
pub struct ReviewPrompt {
    #[serde(flatten)]
    trace: Trace,
    inside: bool,
}

#[tauri::command]
pub async fn activity_review_next(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
) -> Result<Option<ReviewPrompt>, String> {
    let _guard = lock.0.lock().map_err(storage_error)?;
    let summary = summarize_reviews(&directory(&app)?).map_err(storage_error)?;
    Ok(if summary.paused {
        None
    } else {
        let mut queue = summary.queue;
        summary
            .restored
            .last()
            .and_then(|key| queue.remove(key))
            .or_else(|| queue.into_values().next())
            .map(review_prompt)
    })
}

#[tauri::command]
pub async fn activity_straightness(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
) -> Result<crate::straightness::Straightness, String> {
    let summary = {
        let _guard = lock.0.lock().map_err(storage_error)?;
        summarize_reviews(&directory(&app)?).map_err(storage_error)?
    };
    Ok(straightness_from_history(summary))
}

fn straightness_from_history(summary: Summary) -> crate::straightness::Straightness {
    crate::straightness::summarize(
        summary
            .queue
            .into_values()
            .chain(summary.annotations.into_iter().map(|(_, sample)| *sample)),
    )
}

fn review_prompt(mut sample: Sample) -> ReviewPrompt {
    sample.refresh_landing();
    ReviewPrompt {
        trace: sample.trace,
        inside: sample.measurement.inside,
    }
}

#[tauri::command]
pub async fn activity_undo_annotation(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
    target: String,
) -> Result<Option<ReviewPrompt>, String> {
    let _guard = lock.0.lock().map_err(storage_error)?;
    undo_annotation(&directory(&app)?, target)
}

fn undo_annotation(dir: &Path, target: String) -> Result<Option<ReviewPrompt>, String> {
    let summary = summarize_reviews(dir).map_err(storage_error)?;
    if summary.paused {
        return Ok(None);
    }
    let Some((_, sample)) = summary
        .annotations
        .into_iter()
        .find(|(entry, _)| entry.target == target)
    else {
        return Ok(None);
    };
    append(
        dir,
        Event::UndoAnnotation {
            target,
            sample: sample.clone(),
        },
        LIMIT,
    )
    .map_err(storage_error)?;
    Ok(Some(review_prompt(*sample)))
}

#[tauri::command]
pub async fn activity_annotate(
    app: tauri::AppHandle,
    lock: State<'_, ActivityLock>,
    replay: Uuid,
    note: usize,
    label: Label,
    elapsed_ms: u32,
) -> Result<review::AnnotationFeedback, String> {
    let _guard = lock.0.lock().map_err(storage_error)?;
    annotate(&directory(&app)?, replay, note, label, elapsed_ms)
}

fn annotate(
    dir: &Path,
    replay: Uuid,
    note: usize,
    label: Label,
    elapsed_ms: u32,
) -> Result<review::AnnotationFeedback, String> {
    let mut summary = summarize_reviews(dir).map_err(storage_error)?;
    if summary.paused {
        return Err("Activity recording is paused.".into());
    }
    let mut sample = summary
        .queue
        .remove(&(replay, note))
        .ok_or("This transition is no longer queued.")?;
    sample.refresh_landing();
    if !label.applies_to(sample.measurement.inside) {
        return Err(
            "Choose a directional label for this stop?s position inside or outside the circle."
                .into(),
        );
    }
    let feedback = review::AnnotationFeedback {
        incoming: sample.incoming(),
        measurement: sample.measurement.clone(),
    };
    append(
        dir,
        Event::Annotation {
            sample: Box::new(sample),
            label,
            elapsed_ms,
            id: Some(Uuid::new_v4()),
        },
        LIMIT,
    )
    .map_err(storage_error)?;
    Ok(feedback)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("whitecat-activity-{}", uuid::Uuid::new_v4())))
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn navigation() -> Event {
        Event::Navigation {
            id: "trainer".into(),
        }
    }

    #[test]
    fn rejects_private_payloads_before_writing() {
        let dir = TestDir::new();
        for input in [
            json!({"kind":"navigation","id":"C:\\Users\\player"}),
            json!({"kind":"setting","id":"playerName","value":123}),
            json!({"kind":"action","id":"key:K"}),
            json!({"kind":"analysis","source":"library","outcome":"player name","elapsed_ms":1,"counts":null}),
            json!({"kind":"analysis","source":"library","outcome":"success","elapsed_ms":1,"counts":[1,2,3,4,5],"replayPath":"private.osr"}),
            json!({"kind":"navigation","id":"trainer","text":"private search"}),
            json!({"kind":"scenario","expected":"player name","classifier":null}),
            json!({"kind":"guess","samples":[[0,0]],"notes":[[0,0],[0,0],[0,0]],"radius":22,"stop":[0,0],"stop_sample":1,"expected":"over","user":"under","classifier":"over","elapsed_ms":1,"position_ms":1,"outcome":"disagreement"}),
        ] {
            if let Ok(event) = serde_json::from_value::<Event>(input) {
                assert!(!client_event(&event));
            }
        }
        let event = Event::ReviewBatch {
            replay: Uuid::new_v4(),
            samples: vec![],
        };
        assert!(!client_event(&event));
        assert!(!dir.0.exists());
    }

    #[test]
    fn rotates_recovers_partial_records_and_preserves_pause_when_cleared() {
        let dir = TestDir::new();
        let path = &dir.0;
        append(path, navigation(), LIMIT).unwrap();
        let len = fs::metadata(path.join(ACTIVE)).unwrap().len();
        let limit = len + 1;
        for _ in 0..3 {
            append(path, navigation(), limit).unwrap();
        }
        assert_eq!(summarize(path).unwrap().events, 2);
        for name in [ACTIVE, PREVIOUS] {
            assert!(fs::metadata(path.join(name)).unwrap().len() <= limit);
        }

        OpenOptions::new()
            .append(true)
            .open(path.join(ACTIVE))
            .unwrap()
            .write_all(b"{broken")
            .unwrap();
        append(path, navigation(), LIMIT).unwrap();
        assert_eq!(summarize(path).unwrap().events, 3);

        fs::write(path.join(PAUSED), []).unwrap();
        append(path, navigation(), LIMIT).unwrap();
        let state = summarize(path).unwrap();
        assert!(state.paused);
        assert_eq!(state.events, 3);
        remove(&path.join(PREVIOUS)).unwrap();
        remove(&path.join(ACTIVE)).unwrap();
        assert!(summarize(path).unwrap().paused);
        assert_eq!(summarize(path).unwrap().events, 0);
        remove(&path.join(PAUSED)).unwrap();
        append(path, navigation(), LIMIT).unwrap();
        assert_eq!(summarize(path).unwrap().events, 1);
    }

    #[test]
    fn tracks_replays_without_eligible_samples() {
        let dir = TestDir::new();
        let id = Uuid::new_v4();
        append(
            &dir.0,
            Event::ReviewBatch {
                replay: id,
                samples: vec![],
            },
            LIMIT,
        )
        .unwrap();
        let summary = summarize(&dir.0).unwrap();
        assert_eq!(summary.no_eligible, 1);
        assert!(summary.empty.contains(&id));
        assert_eq!(summary.pending, 0);
    }

    #[test]
    fn queued_rounded_reversal_refreshes_at_apex() {
        use crate::parser::{analyze, Beatmap, Frame, HitObject, Replay};

        let sample: Sample =
            serde_json::from_str(include_str!("testdata/review-rounded-reversal.json")).unwrap();
        let dir = TestDir::new();
        let trace = &sample.trace;
        let key = (trace.replay, trace.note);
        assert_eq!(trace.stop_ms, 155);
        let replay = Replay {
            mode: 0, client_version: 0, mods: 0, beatmap_hash: String::new(),
            player_name: String::new(), replay_hash: String::new(), clicks: vec![],
            frames: trace.frames.iter().map(|&(time, x, y)| Frame {
                time_ms: i64::from(time), x, y, keys: 0,
            }).collect(),
        };
        let map = Beatmap {
            mode: 0, circle_size: (54.4 - trace.radius) / 4.48, overall_difficulty: 5.0,
            md5: String::new(), title: String::new(), artist: String::new(),
            difficulty_name: String::new(),
            hit_objects: trace.notes.iter().zip(trace.note_ms).enumerate()
                .map(|(index, (&[x, y], time))| HitObject {
                    x, y, time_ms: i64::from(time), index, kind: "circle".into(),
                }).collect(),
        };
        let analysis = analyze(&replay, &map).unwrap();
        assert_eq!(analysis.tap_timing.measured, 0);
        assert_eq!(analysis.tap_aim.matched, 0);
        assert!(analysis.events.iter().all(|event| !event.click_associated));

        append(&dir.0, Event::ReviewBatch { replay: key.0, samples: vec![sample] }, LIMIT)
            .unwrap();
        let summary = summarize_reviews(&dir.0).unwrap();
        let prompt = review_prompt(summary.queue.get(&key).unwrap().clone());
        let apex = [368.4445, -0.8888889];
        assert_eq!(prompt.trace.stop_ms, 148);
        assert_eq!(prompt.trace.stop, apex);
        assert!(!prompt.inside);
        assert_eq!(summary.queue.get(&key).unwrap().trace.stop_ms, 155);

        let split = serde_json::to_value(straightness_from_history(summary)).unwrap();
        let legs = split["legs"].as_array().unwrap();
        assert_eq!(legs.len(), 2);
        assert_eq!(legs[0]["points"].as_array().unwrap().len(), 11);
        assert_eq!(legs[1]["points"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn queued_reversal_refreshes_prompt_and_annotation() {
        let sample: Sample =
            serde_json::from_str(include_str!("testdata/review-reversal.json")).unwrap();
        let dir = TestDir::new();
        let replay = sample.trace.replay;
        let note = sample.trace.note;
        assert_eq!(sample.trace.stop_ms, 153);
        assert!(sample.measurement.inside);

        for gap in [false, true] {
            let mut interrupted = sample.clone();
            if gap {
                for (time, _, _) in &mut interrupted.trace.frames {
                    if *time >= 170 {
                        *time += 30;
                    }
                }
            } else {
                // A short backward flick followed by a return to the tip.
                interrupted.trace.frames[11] = (170, 391.5555, 232.8889);
            }
            interrupted.refresh_landing();
            assert_ne!(interrupted.trace.stop_ms, 138);
        }

        append(
            &dir.0,
            Event::ReviewBatch {
                replay,
                samples: vec![sample],
            },
            LIMIT,
        )
        .unwrap();
        let mut queued = summarize_reviews(&dir.0)
            .unwrap()
            .queue
            .remove(&(replay, note))
            .unwrap();
        queued.refresh_landing();
        assert_eq!(queued.trace.stop_ms, 138);
        assert_eq!(queued.trace.stop, [391.5555, 232.8889]);
        assert!(!queued.measurement.inside);
        assert!((queued.measurement.radial_radii - 1.25).abs() < 0.01);
        assert!(annotate(&dir.0, replay, note, Label::SlightOver, 1000).is_err());
        let saved = annotate(&dir.0, replay, note, Label::Over, 1000).unwrap();
        assert_eq!(saved.measurement.radial_px, queued.measurement.radial_px);
        let summary = summarize_reviews(&dir.0).unwrap();
        assert_eq!(summary.pending, 0);
        assert_eq!(summary.labels[Label::Over.index()].inside, 0);
    }

    #[test]
    fn annotation_survives_reload_and_consumes_one_pending_transition() {
        let dir = TestDir::new();
        let replay = Uuid::new_v4();
        let trace = Trace {
            replay,
            note: 2,
            frames: vec![(0, 0.0, 0.0), (20, 10.0, 0.0), (40, 20.0, 0.0)],
            notes: [[0.0, 0.0], [15.0, 0.0], [20.0, 0.0]],
            note_ms: [0, 20, 40],
            radius: 25.0,
            stop: [10.0, 0.0],
            stop_ms: 20,
        };
        let measurement = review::Measurement {
            along_px: -5.0,
            lateral_px: 0.0,
            radial_px: 5.0,
            along_radii: -0.2,
            lateral_radii: 0.0,
            radial_radii: 0.2,
            inside: true,
            severity: 0.1,
        };
        append(
            &dir.0,
            Event::ReviewBatch {
                replay,
                samples: vec![Sample {
                    trace: trace.clone(),
                    measurement: measurement.clone(),
                }],
            },
            LIMIT,
        )
        .unwrap();
        assert_eq!(summarize_reviews(&dir.0).unwrap().pending, 1);
        // Recording paused prevents annotation and does not consume the queue.
        fs::write(dir.0.join(PAUSED), []).unwrap();
        assert!(annotate(&dir.0, replay, 2, Label::Under, 1000).is_err());
        assert_eq!(summarize_reviews(&dir.0).unwrap().pending, 1);
        remove(&dir.0.join(PAUSED)).unwrap();

        for label in [Label::Under, Label::Over] {
            assert!(annotate(&dir.0, replay, 2, label, 1000).is_err());
        }
        assert_eq!(summarize_reviews(&dir.0).unwrap().pending, 1);
        let saved = annotate(&dir.0, replay, 2, Label::SlightUnder, 1000).unwrap();
        // Existing annotations can contain the original labels for inside stops.
        let mut legacy_trace = trace.clone();
        legacy_trace.note += 1;
        append(
            &dir.0,
            Event::Annotation {
                sample: Box::new(Sample {
                    trace: legacy_trace,
                    measurement: measurement.clone(),
                }),
                label: Label::Under,
                elapsed_ms: 1000,
                id: None,
            },
            LIMIT,
        )
        .unwrap();
        assert_eq!(saved.measurement.along_px, -5.0);
        assert!(annotate(&dir.0, replay, 2, Label::Over, 1200).is_err());
        append(
            &dir.0,
            Event::ReviewBatch {
                replay,
                samples: vec![Sample { trace, measurement }],
            },
            LIMIT,
        )
        .unwrap();
        let state = summarize_reviews(&dir.0).unwrap();
        assert_eq!(state.pending, 0);
        assert!(state.reviewed.contains(&(replay, 2)));
        let slight_under = &state.labels[Label::SlightUnder.index()];
        assert_eq!((slight_under.count, slight_under.inside), (1, 1));
        assert_eq!(state.labels[Label::SlightOver.index()].count, 0);
        let under = &state.labels[Label::Under.index()];
        assert_eq!((under.count, under.inside, under.radial_radii), (1, 1, 0.2));
    }
    #[test]
    fn straightness_reads_retained_queue_annotations_and_undo_once() {
        let dir = TestDir::new();
        let path = &dir.0;
        let sample: Sample =
            serde_json::from_str(include_str!("testdata/review-reversal.json")).unwrap();
        let replay = sample.trace.replay;
        let note = sample.trace.note;
        let batch = || Event::ReviewBatch {
            replay,
            samples: vec![sample.clone()],
        };
        let report = || {
            serde_json::to_value(straightness_from_history(summarize_reviews(path).unwrap()))
                .unwrap()
        };
        append(path, batch(), LIMIT).unwrap();
        append(path, batch(), LIMIT).unwrap();
        let queued = report();
        assert_eq!(queued["traces"], 1);
        assert_eq!(queued["replays"], 1);
        assert!(!queued["legs"].as_array().unwrap().is_empty());
        let stops = queued["diagnostic_stops"].as_array().unwrap();
        assert_eq!(stops.len(), 1);
        assert!(stops[0]["outside"].is_boolean());
        annotate(path, replay, note, Label::Over, 1000).unwrap();
        assert_eq!(report(), queued);
        let target = summarize_reviews(path).unwrap().undo_labels[0].target.clone();
        undo_annotation(path, target).unwrap().unwrap();
        append(path, batch(), LIMIT).unwrap();
        assert_eq!(report(), queued);

        remove(&path.join(REVIEW_ACTIVE)).unwrap();
        remove(&path.join(REVIEW_PREVIOUS)).unwrap();
        assert_eq!(report()["traces"], 0);
        assert!(report()["bend_pct"].is_null());
    }

    #[test]
    fn targeted_undo_survives_reload_and_preserves_newer_labels() {
        let dir = TestDir::new();
        let path = &dir.0;
        let mut sample: Sample =
            serde_json::from_str(include_str!("testdata/review-reversal.json")).unwrap();
        let replay = sample.trace.replay;
        for (note, label) in [(1, Label::Side), (2, Label::Skip), (3, Label::Over)] {
            sample.trace.note = note;
            append(
                path,
                Event::Annotation {
                    sample: Box::new(sample.clone()),
                    label,
                    elapsed_ms: 10,
                    id: None,
                },
                LIMIT,
            )
            .unwrap();
        }
        let before = summarize(path).unwrap();
        assert_eq!(before.pending, 0);
        let target = before.undo_labels[1].target.clone();
        assert_eq!(before.undo_labels[0].note, 3);

        fs::write(path.join(PAUSED), []).unwrap();
        assert!(undo_annotation(path, target.clone()).unwrap().is_none());
        remove(&path.join(PAUSED)).unwrap();

        let prompt = undo_annotation(path, target.clone()).unwrap().unwrap();
        assert_eq!(prompt.trace.note, 2);
        assert!(undo_annotation(path, target.clone()).unwrap().is_none());
        let restored = summarize(path).unwrap();
        assert_eq!(restored.pending, 1);
        assert_eq!(restored.events, 2);
        assert_eq!(restored.restored.last(), Some(&(replay, 2)));
        assert_eq!(restored.labels[Label::Skip.index()].count, 0);
        assert_eq!(restored.labels[Label::Over.index()].count, 1);
        assert_eq!(restored.labels[Label::Side.index()].count, 1);

        annotate(path, replay, 2, Label::Uncertain, 100).unwrap();
        assert!(undo_annotation(path, target).unwrap().is_none());
        let relabeled = summarize(path).unwrap();
        assert_eq!(relabeled.pending, 0);
        assert_eq!(relabeled.undo_labels[0].note, 2);
        assert_eq!(relabeled.labels[Label::Uncertain.index()].count, 1);
    }
}

#[cfg(test)]
#[test]
#[ignore = "optional read-only audit of a retained review directory"]
fn audit_retained_approaches() {
    use crate::trajectory::IncomingKind;
    let path = std::env::var_os("AIM_REVIEW_AUDIT_DIR").expect("set AIM_REVIEW_AUDIT_DIR");
    let summary = summarize_reviews(Path::new(&path)).unwrap();
    let mut replays = std::collections::HashSet::new();
    let mut counts = std::collections::BTreeMap::new();
    for (entry, sample) in summary.annotations {
        let side = match entry.label {
            Label::Skip | Label::Uncertain => continue,
            Label::Side | Label::SideUnder | Label::SideOver => true,
            _ => false,
        };
        replays.insert(sample.trace.replay);
        let incoming = sample.incoming();
        let kind = incoming.as_ref().map(|fit| fit.kind);
        *counts.entry((side, kind)).or_insert(0usize) += 1;
    }
    assert!(!counts.is_empty(), "no usable annotations");
    println!("Retained replays: {}", replays.len());
    println!("Counts by (side label, diagnostic): {counts:?}");
    let count = |side, kind| counts.get(&(side, kind)).copied().unwrap_or(0);
    for side in [true, false] {
        let total: usize = counts.iter().filter(|((label, _), _)| *label == side).map(|(_, n)| n).sum();
        let fit = total - count(side, None);
        let classified = fit - count(side, Some(IncomingKind::Uncertain));
        println!("side={side}: total={total}, final fit={fit}, classified={classified}, persistent={}",
            count(side, Some(IncomingKind::Persistent)));
    }
}
