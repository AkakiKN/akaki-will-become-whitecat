use crate::{library, parser, state::AppState};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::PathBuf, sync::Arc};

const MAX_REPLAY_BYTES: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportQuery {
    name: String,
    #[serde(default)]
    area_name: String,
    width: f64,
    height: f64,
    #[serde(default)]
    client: String,
    #[serde(default)]
    summary_only: bool,
    #[serde(default)]
    view_only: bool,
    #[serde(default)]
    tap_only: bool,
}

fn error(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"error":message.into()})))
}
fn in_roots(path: &std::path::Path, roots: &library::InstallRoots) -> bool {
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    [roots.stable.as_ref(), roots.lazer.as_ref()]
        .into_iter()
        .flatten()
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| path.starts_with(root))
}
fn area_ok(v: &Value) -> bool {
    let w = v["width"].as_f64().unwrap_or(0.0);
    let h = v["height"].as_f64().unwrap_or(0.0);
    w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 && w <= 1000.0 && h <= 1000.0
}
async fn run_analysis(
    state: Arc<AppState>,
    bytes: Vec<u8>,
    name: String,
    client: String,
    area: Value,
    summary_only: bool,
    view_only: bool,
    tap_only: bool,
    import: bool,
) -> Result<Value, (StatusCode, Json<Value>)> {
    if bytes.is_empty() || bytes.len() > MAX_REPLAY_BYTES {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Replay exceeds the 64 MiB limit.",
        ));
    }
    let mouse = area["device"] == "mouse";
    let area_key = if mouse {
        let Some(sensitivity) = area["sensitivity"].as_f64().filter(|value| value.is_finite() && *value > 0.0) else {
            return Err(error(StatusCode::BAD_REQUEST, "Enter a positive osu! sensitivity."));
        };
        format!("mouse:{sensitivity}")
    } else {
        format!("{}x{}", area["width"], area["height"])
    };
    if !mouse && !area_ok(&area) {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Choose a valid tablet area first.",
        ));
    }
    let review_ticket = crate::activity::review_ticket(&state.app);
    let roots = state.detected_roots.read().await.clone();
    let prefer_lazer = client == "osu!lazer";
    let app = state.app.clone();
    let (replay, beatmap, analysis, legacy_area, mapfile, beatmap_client, file_hash, review) =
        tokio::task::spawn_blocking(move || {
            let replay = parser::parse_replay(&bytes)
                .map_err(|e| error(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
            let mut found = roots
                .stable
                .as_ref()
                .and_then(|root| library::find_indexed_stable_beatmap(root, &replay.beatmap_hash))
                .map(|map| (map, "osu!stable"));
            let mut candidates = [
                (roots.stable.as_ref(), "osu!stable"),
                (roots.lazer.as_ref(), "osu!lazer"),
            ];
            if prefer_lazer {
                candidates.reverse();
            }
            for (root, source) in candidates {
                if found.is_some() {
                    break;
                }
                let Some(root) = root else {
                    continue;
                };
                let search = if root.join("Songs").is_dir() {
                    root.join("Songs")
                } else if root.join("files").is_dir() {
                    root.join("files")
                } else {
                    root.clone()
                };
                if let Some(map) = library::find_beatmap_by_md5(&search, &replay.beatmap_hash)
                    .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                {
                    found = Some((map, source));
                    break;
                }
            }
            let (mapfile, beatmap_client) = found.ok_or_else(|| {
                error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Could not find the exact beatmap. Install it or set the osu! folder.",
                )
            })?;
            let text = std::fs::read_to_string(&mapfile.path).map_err(|e| {
                error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    format!("Could not read beatmap: {e}"),
                )
            })?;
            let beatmap = parser::parse_beatmap(&text)
                .map_err(|e| error(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
            let analysis = parser::analyze(&replay, &beatmap)
                .map_err(|e| error(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
            let legacy_area = tap_only.then(|| crate::legacy_area::calculate(&replay, &beatmap));
            let file_hash = hex::encode(Sha256::digest(&bytes));
            let review = review_ticket.map(|ticket| {
                crate::activity::queue_review(&app, ticket, &file_hash, &replay, &beatmap, &analysis)
            });
            Ok::<_, (StatusCode, Json<Value>)>((
                replay,
                beatmap,
                analysis,
                legacy_area,
                mapfile,
                beatmap_client,
                file_hash,
                review,
            ))
        })
        .await
        .map_err(|_| {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The analyzer stopped while processing this replay.",
            )
        })??;
    let duplicate_id = if tap_only { None } else {
        let cfg = state.settings.read().await;
        cfg.history
            .iter()
            .find(|row| {
                row["replayFileHash"].as_str() == Some(file_hash.as_str())
                    && row["origin"].as_str() == Some(if import { "import" } else { "local" })
                    && row["client"].as_str() == Some(client.as_str())
                    && (row["area"]["device"] == "mouse") == mouse
            })
            .and_then(|row| row["id"].as_str())
            .map(str::to_owned)
    };
    let duplicate = duplicate_id.is_some();
    let id = duplicate_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let record = json!({"id":id,"origin":if import{"import"}else{"local"},"createdAt":chrono::Utc::now().to_rfc3339(),"client":client,"playerName":if replay.player_name.is_empty(){"Unknown player"}else{&replay.player_name},"replayName":name,"mapHash":replay.beatmap_hash,"title":beatmap.title,"artist":beatmap.artist,"difficulty":beatmap.difficulty_name,"mode":replay.mode,"modMask":replay.mods,"modKey":format!("legacy:{}",replay.mods),"area":area,"areaKey":area_key,"trajectorySamples":analysis.summary.trajectory_samples,"trajectoryCandidates":analysis.summary.trajectory_candidates,"trajectoryCoverage":analysis.summary.trajectory_coverage,"overshoots":analysis.summary.overshoots,"undershoots":analysis.summary.undershoots,"lateralMisses":analysis.summary.lateral_misses,"areaAimErrorRadii":analysis.summary.area_aim_error_radii,"medianSignedLandingErrorRadii":analysis.summary.median_signed_landing_error_radii,"medianAreaScaleFactor":analysis.summary.median_area_scale_factor,"meanSignedCrossTrackScreenYDownRadii":analysis.summary.mean_signed_cross_track_screen_y_down_radii,"recommendationMetrics":analysis.summary.recommendation_metrics,"analyzerRevision":crate::recommendation::ANALYZER_REVISION,"replayFileHash":file_hash});
    let mut area_updated = false;
    if !view_only && !tap_only {
        let mut cfg = state.settings.write().await;
        if let Some(index) = cfg.history.iter().position(|row| row["id"].as_str() == Some(id.as_str())) {
            area_updated = cfg.history.remove(index)["area"] != record["area"];
        }
        cfg.history.push(record);
        if cfg.history.len() > 5000 {
            let excess = cfg.history.len() - 5000;
            cfg.history.drain(0..excess);
        }
        drop(cfg);
        state
            .persist()
            .await
            .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }
    let mut result = json!({"summary":analysis.summary,"replay":{"name":name,"playerName":replay.player_name,"client":client,"beatmapHash":replay.beatmap_hash,"mods":replay.mods},"beatmap":{"path":mapfile.path,"client":beatmap_client,"title":beatmap.title,"artist":beatmap.artist,"difficulty":beatmap.difficulty_name,"mode":beatmap.mode},"history":{"id":id,"area":area,"recorded":!view_only && !tap_only,"duplicate":duplicate,"reinspected":duplicate && !view_only && !tap_only,"areaUpdated":area_updated}});
    match review {
        Some(Ok(Some((count, pending)))) => {
            result["reviewQueued"] = json!(count);
            result["reviewPending"] = json!(pending);
        }
        Some(Err(_)) => result["reviewUnavailable"] = json!(true),
        _ => {}
    }
    if tap_only {
        result["tapOnly"] = json!(true);
        result["clickAim"] = json!(analysis.tap_aim);
        result["legacyArea"] = legacy_area.unwrap_or(Value::Null);
        result["tapTiming"] = json!(analysis.tap_timing);
        result["source"] = json!(client);
        result["replayFileHash"] = json!(file_hash);
        if !summary_only { result["timingEvents"] = json!(analysis.timing_events); }
    } else if !summary_only {
        result["events"] = json!(analysis.events);
        result["warnings"] = json!(analysis.warnings);
        result["tapTiming"] = json!(analysis.tap_timing);
        result["timingEvents"] = json!(analysis.timing_events);
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRequest {
    replay_path: String,
    area: Value,
    #[serde(default)]
    summary_only: bool,
    #[serde(default)]
    view_only: bool,
    #[serde(default)]
    tap_only: bool,
}
pub async fn analyze(
    State(state): State<Arc<AppState>>,
    Json(body): Json<LocalRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let path = PathBuf::from(&body.replay_path);
    let roots = state.detected_roots.read().await.clone();
    if !in_roots(&path, &roots) {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Replay is outside detected osu! folders.",
        ));
    }
    let canonical = path
        .canonicalize()
        .map_err(|e| error(StatusCode::NOT_FOUND, e.to_string()))?;
    let standard_osr = canonical
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("osr"));
    let lazer_store_replay = roots
        .lazer
        .as_ref()
        .and_then(|root| root.join("files").canonicalize().ok())
        .is_some_and(|root| canonical.starts_with(root));
    if !standard_osr && !lazer_store_replay {
        return Err(error(StatusCode::BAD_REQUEST, "Choose an .osr replay."));
    }
    let metadata = tokio::fs::metadata(&canonical)
        .await
        .map_err(|e| error(StatusCode::NOT_FOUND, e.to_string()))?;
    if metadata.len() as usize > MAX_REPLAY_BYTES {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Replay exceeds the 64 MiB limit.",
        ));
    }
    if lazer_store_replay && !standard_osr {
        let mut prefix = Vec::with_capacity(4096);
        let mut file =
            File::open(&canonical).map_err(|e| error(StatusCode::NOT_FOUND, e.to_string()))?;
        let _ = file.by_ref().take(64 * 1024).read_to_end(&mut prefix);
        let header = parser::parse_replay_header(&prefix).map_err(|_| {
            error(
                StatusCode::BAD_REQUEST,
                "This osu!lazer content file is not a replay.",
            )
        })?;
        let valid_version = (20_070_101..=20_991_231).contains(&header.client_version)
            || (30_000_000..=30_000_999).contains(&header.client_version);
        if header.mode > 3 || !valid_version || header.beatmap_hash.len() != 32 {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "This osu!lazer content file is not a replay.",
            ));
        }
    }
    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|e| error(StatusCode::NOT_FOUND, e.to_string()))?;
    run_analysis(
        state,
        bytes,
        canonical
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        if roots
            .stable
            .as_ref()
            .and_then(|root| root.canonicalize().ok())
            .is_some_and(|root| canonical.starts_with(root))
        {
            "osu!stable".into()
        } else if roots
            .lazer
            .as_ref()
            .and_then(|root| root.canonicalize().ok())
            .is_some_and(|root| canonical.starts_with(root))
        {
            "osu!lazer".into()
        } else {
            "unknown".into()
        },
        body.area,
        body.summary_only,
        body.view_only || body.tap_only,
        body.tap_only,
        false,
    )
    .await
    .map(Json)
}
pub async fn analyze_import(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ImportQuery>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            !value
                .to_ascii_lowercase()
                .starts_with("application/octet-stream")
                && !value.to_ascii_lowercase().starts_with("application/x-osr")
        })
    {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Replay upload must use application/octet-stream.",
        ));
    }
    if body.is_empty() {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "The selected replay file is empty.",
        ));
    }
    if body.len() > MAX_REPLAY_BYTES {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Replay exceeds the 64 MiB limit.",
        ));
    }
    let name = std::path::Path::new(&q.name)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    if !name.to_ascii_lowercase().ends_with(".osr") {
        return Err(error(StatusCode::BAD_REQUEST, "Choose an .osr replay."));
    }
    let area = json!({"name":q.area_name,"width":q.width,"height":q.height});
    run_analysis(
        state,
        body.to_vec(),
        name,
        if q.client == "osu!stable" || q.client == "stable" {
            "osu!stable".into()
        } else if q.client == "osu!lazer" || q.client == "lazer" {
            "osu!lazer".into()
        } else {
            "imported".into()
        },
        area,
        q.summary_only,
        q.view_only || q.tap_only,
        q.tap_only,
        true,
    )
    .await
    .map(Json)
}
