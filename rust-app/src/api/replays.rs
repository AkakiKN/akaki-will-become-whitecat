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

pub async fn status(State(state): State<Arc<AppState>>) -> Json<Value> {
    let roots = state.detected_roots.read().await.clone();
    let client = |root: Option<std::path::PathBuf>, name: &str| {
        let root = root.unwrap_or_default();
        let candidates: Vec<_> = if name == "stable" {
            vec![root.join("Replays"), root.join("Data/r")]
        } else {
            vec![
                root.join("Data/r"),
                root.join("Replays"),
                root.join("exports"),
            ]
        };
        let replay_dirs: Vec<_> = candidates.into_iter().filter(|p| p.is_dir()).collect();
        let songs = root.join("Songs");
        let storage = if name == "lazer" {
            vec![root.join("files")]
        } else {
            vec![]
        };
        let storage: Vec<_> = storage.into_iter().filter(|p| p.is_dir()).collect();
        let can_find_beatmaps = songs.is_dir() || !storage.is_empty();
        json!({"present":root.is_dir(),"root":root,"replayDirs":replay_dirs,"beatmapDirs":if songs.is_dir(){vec![songs]}else{vec![]},"storageDirs":storage,"canFindReplays":!replay_dirs.is_empty() || !storage.is_empty(),"canFindBeatmaps":can_find_beatmaps})
    };
    Json(
        json!({"clients":{"stable":client(roots.stable,"stable"),"lazer":client(roots.lazer,"lazer")}}),
    )
}

pub async fn rescan(State(state): State<Arc<AppState>>) -> Json<Value> {
    library::clear_completed_replay_scans();
    status(State(state)).await
}

pub async fn replays(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ReplayQuery>,
) -> Json<Value> {
    let roots = state.detected_roots.read().await.clone();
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
            for file in files.into_iter().take(1500usize.saturating_sub(rows.len())) {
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
                let mut header_bytes = Vec::with_capacity(4096);
                if let Ok(replay_file) = File::open(&file.path) {
                    let _ = replay_file.take(64 * 1024).read_to_end(&mut header_bytes);
                }
                let header = parser::parse_replay_header(&header_bytes).ok();
                let hash = header
                    .as_ref()
                    .map(|h| h.beatmap_hash.as_str())
                    .unwrap_or("");
                let map_root = if root.join("Songs").is_dir() {
                    root.join("Songs")
                } else {
                    root.join("files")
                };
                let metadata = if client == "stable" && !hash.is_empty() && map_root.is_dir() {
                    library::stable_beatmap_metadata_by_md5(&map_root, hash)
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
    Json(json!({"replays":rows,"scanning":scanning}))
}
