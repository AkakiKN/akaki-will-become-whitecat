use crate::{library, parser, state::AppState};
use axum::{
    extract::{Query, State},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{fs::File, io::Read, path::Path, sync::Arc};

#[derive(Deserialize)]
pub struct ReplayQuery {
    #[serde(default = "both")]
    client: String,
    #[serde(default)]
    since: i64,
}
fn both() -> String {
    "both".to_owned()
}

pub(super) fn folder_status(root: &Path, name: &str) -> Value {
    let present = root.is_dir();
    let subdirs = |names: &[&str]| {
        names.iter().filter_map(|name| {
            let path = root.join(name);
            (present && path.is_dir()).then_some(path)
        }).collect::<Vec<_>>()
    };
    let replay_dirs = if name == "stable" {
        subdirs(&["Replays", "Data/r"])
    } else {
        subdirs(&["Data/r", "Replays", "exports"])
    };
    let beatmap_dirs = subdirs(&["Songs"]);
    let storage_dirs = if name == "lazer" { subdirs(&["files"]) } else { vec![] };
    let can_find_beatmaps = !beatmap_dirs.is_empty() || !storage_dirs.is_empty();
    let can_find_replays = !replay_dirs.is_empty() || !storage_dirs.is_empty();
    json!({
        "present": present,
        "root": root,
        "replayDirs": replay_dirs,
        "beatmapDirs": beatmap_dirs,
        "storageDirs": storage_dirs,
        "canFindReplays": can_find_replays,
        "canFindBeatmaps": can_find_beatmaps,
        "usable": can_find_replays || can_find_beatmaps
    })
}

pub async fn status(State(state): State<Arc<AppState>>) -> Json<Value> {
    let roots = state.detected_roots.read().await.clone();
    Json(
        json!({"clients":{
            "stable":folder_status(roots.stable.as_deref().unwrap_or(Path::new("")),"stable"),
            "lazer":folder_status(roots.lazer.as_deref().unwrap_or(Path::new("")),"lazer")
        }}),
    )
}

pub async fn rescan(State(state): State<Arc<AppState>>) -> Json<Value> {
    state.refresh_roots().await;
    library::clear_completed_replay_scans();
    status(State(state)).await
}

pub async fn revision() -> Json<Value> {
    let revision = tokio::task::spawn_blocking(library::refresh_changed_replays)
        .await
        .unwrap_or_else(|_| library::replay_revision());
    Json(json!({"revision":revision}))
}

pub async fn replays(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ReplayQuery>,
) -> Json<Value> {
    let roots = state.detected_roots.read().await.clone();
    tokio::task::spawn_blocking(move || list_rows(roots, query)).await
        .unwrap_or_else(|_| Json(json!({"replays":[],"scanning":true})))
}

fn read_identity(file: &library::ReplayFile) -> Option<parser::ReplayHeader> {
    use std::{collections::HashMap, path::PathBuf, sync::{LazyLock, Mutex}};
    type Headers = HashMap<PathBuf, (DateTime<Utc>, u64, parser::ReplayHeader)>;
    static CACHE: LazyLock<Mutex<Headers>> = LazyLock::new(Default::default);
    if let Ok(cache) = CACHE.lock() {
        if let Some((modified, size, header)) = cache.get(&file.path) {
            if *modified == file.modified && *size == file.size {
                return Some(header.clone());
            }
        }
    }
    let mut input = File::open(&file.path).ok()?;
    let mut bytes = Vec::with_capacity(512);
    input.by_ref().take(512).read_to_end(&mut bytes).ok()?;
    let header = parser::parse_replay_header(&bytes).or_else(|_| {
        input.take(65536 - 512).read_to_end(&mut bytes)?;
        parser::parse_replay_header(&bytes)
    }).ok()?;
    if let Ok(mut cache) = CACHE.lock() {
        if cache.len() >= 20000 { cache.clear(); }
        cache.insert(file.path.clone(), (file.modified, file.size, header.clone()));
    }
    Some(header)
}

fn list_rows(roots: library::InstallRoots, query: ReplayQuery) -> Json<Value> {
    let revision = library::replay_revision();
    let since = (query.since > 0)
        .then(|| DateTime::<Utc>::from_timestamp_millis(query.since))
        .flatten();
    let clients: Vec<(&str, Option<std::path::PathBuf>)> = match query.client.as_str() {
        "stable" => vec![("stable", roots.stable)],
        "lazer" => vec![("lazer", roots.lazer)],
        _ => vec![("stable", roots.stable), ("lazer", roots.lazer)],
    };
    let mut rows = Vec::new();
    let mut scanning = false;
    for (client, root) in clients {
        let Some(root) = root.filter(|path| path.is_dir()) else {
            continue;
        };
        if let Ok((files, client_scanning)) = library::list_replays_progressive(&root, since, None)
        {
            scanning |= client_scanning;
            for file in files.into_iter().take(5000usize.saturating_sub(rows.len())) {
                let path = file.path.to_string_lossy().into_owned();
                let name = Path::new(&path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("replay.osr");
                let source = if file.path.starts_with(root.join("Data").join("r"))
                    || (client == "lazer" && file.path.starts_with(root.join("files")))
                {
                    "score"
                } else {
                    "saved"
                };
                // Replay rows need identity for display, but decompressing every
                // replay just to list it is expensive. Read only the small OSR
                // header; the parser stops before the compressed frame block.
                let header = read_identity(&file);
                let hash = header
                    .as_ref()
                    .map(|h| h.beatmap_hash.as_str())
                    .unwrap_or("");
                let metadata = if client == "stable" && !hash.is_empty() {
                    library::stable_beatmap_metadata_by_md5(&root, hash)
                } else {
                    None
                };
                let indexed = metadata.is_some();
                let (title, artist, difficulty) = metadata
                    .map(|m| (m.title, m.artist, m.difficulty))
                    .unwrap_or_else(|| {
                        ("Unindexed replay".to_owned(), String::new(), String::new())
                    });
                let player_name = header
                    .as_ref()
                    .map(|h| h.player_name.as_str())
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or("Unknown player");
                let modified = file.modified.to_rfc3339();
                rows.push(json!({"path":path,"name":name,"title":title,"artist":artist,"difficulty":difficulty,"date":file.modified.format("%Y-%m-%d").to_string(),"modifiedAt":modified,"size":file.size,"playerName":player_name,"beatmapHash":hash,"opaqueName":!indexed,"mods":header.as_ref().map(|h|h.mods),"client":format!("osu!{client}"),"source":source}));
            }
        }
    }
    rows.sort_by(|a, b| b["modifiedAt"].as_str().cmp(&a["modifiedAt"].as_str()));
    Json(json!({"replays":rows,"scanning":scanning,"revision":revision}))
}
