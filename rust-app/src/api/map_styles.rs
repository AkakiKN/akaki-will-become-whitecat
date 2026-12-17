use crate::{library, state::AppState};
use axum::{extract::State, http::StatusCode, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, io::Write, path::PathBuf, process::{Command, Stdio}, sync::{Arc, Mutex, OnceLock}};

static STYLE_CACHE: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapStyleRequest { hashes: Vec<String> }

fn error(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"error":message.into()})))
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 32 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub async fn analyze_styles(
    State(state): State<Arc<AppState>>,
    Json(body): Json<MapStyleRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if body.hashes.len() > 5000 || body.hashes.iter().any(|hash| !valid_hash(hash)) {
        return Err(error(StatusCode::BAD_REQUEST, "Send up to 5,000 valid beatmap hashes."));
    }
    let hashes: Vec<String> = body.hashes.into_iter()
        .map(|hash| hash.to_ascii_lowercase())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut profiles = HashMap::new();
    let cache = STYLE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(rows) = cache.lock() {
        for hash in &hashes {
            if let Some(profile) = rows.get(hash) { profiles.insert(hash.clone(), profile.clone()); }
        }
    }
    let missing: Vec<String> = hashes.into_iter().filter(|hash| !profiles.contains_key(hash)).collect();
    if missing.is_empty() { return Ok(Json(json!({"profiles":profiles}))); }

    let roots = state.detected_roots.read().await.clone();
    let helper = std::env::var_os("OSU_MAP_STYLE_HELPER").map(PathBuf::from);
    let calculated = tokio::task::spawn_blocking(move || -> anyhow::Result<HashMap<String, Value>> {
        let wanted: HashSet<String> = missing.iter().cloned().collect();
        let mut paths = HashMap::<String, PathBuf>::new();
        if let Some(root) = roots.stable.as_ref() {
            for hash in &missing {
                if let Some(map) = library::find_indexed_stable_beatmap(root, hash) {
                    paths.insert(hash.clone(), map.path);
                }
            }
        }
        let remaining: HashSet<String> = wanted.into_iter()
            .filter(|hash| !paths.contains_key(hash))
            .collect();
        if !remaining.is_empty() {
            if let Some(root) = roots.lazer.as_ref() {
                let maps = library::find_beatmaps_by_md5(&root.join("files"), &remaining)?;
                for (hash, map) in maps { paths.insert(hash, map.path); }
            }
        }
        let Some(helper) = helper else {
            anyhow::bail!("The bundled osu! map-style analyzer is missing. Reinstall the app to restore it.");
        };
        if paths.is_empty() { return Ok(HashMap::new()); }
        let request = json!({"paths":paths.values().map(|path| path.to_string_lossy()).collect::<Vec<_>>()});
        let mut command = Command::new(helper);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        child.stdin.take().ok_or_else(|| anyhow::anyhow!("Could not open analyzer input"))?
            .write_all(&serde_json::to_vec(&request)?)?;
        let output = child.wait_with_output()?;
        if !output.status.success() {
            let details = String::from_utf8_lossy(&output.stderr);
            anyhow::bail!("Map-style analysis failed: {}", details.trim());
        }
        let parsed: Value = serde_json::from_slice(&output.stdout)?;
        let Some(rows) = parsed["profiles"].as_object() else {
            anyhow::bail!("Map-style analyzer returned an invalid response.");
        };
        Ok(rows.iter().map(|(hash, profile)| (hash.to_ascii_lowercase(), profile.clone())).collect())
    }).await.map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "Map-style analysis stopped unexpectedly."))?
        .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    if let Ok(mut rows) = cache.lock() {
        for (hash, profile) in calculated {
            if rows.len() >= 20_000 { rows.clear(); }
            rows.insert(hash.clone(), profile.clone());
            profiles.insert(hash, profile);
        }
    }
    Ok(Json(json!({"profiles":profiles})))
}
