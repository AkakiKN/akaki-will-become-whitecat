use crate::{library, state::AppState, store::Roots};
use axum::{extract::State, http::StatusCode, Json};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

fn err(status: StatusCode, message: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"error":message})))
}
pub async fn areas(State(s): State<Arc<AppState>>) -> Json<Value> {
    Json(Value::Array(s.settings.read().await.areas.clone()))
}
pub async fn save_area(
    State(s): State<Arc<AppState>>,
    Json(mut v): Json<Value>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let name = v["name"].as_str().unwrap_or("").trim().to_owned();
    let w = v["width"].as_f64().unwrap_or(0.0);
    let h = v["height"].as_f64().unwrap_or(0.0);
    if name.is_empty()
        || name.len() > 80
        || !w.is_finite()
        || !h.is_finite()
        || w <= 0.0
        || h <= 0.0
        || w > 1000.0
        || h > 1000.0
    {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "Enter a name and width and height between 0 and 1000 mm.",
        ));
    }
    v["id"] = json!(Uuid::new_v4().to_string());
    v["name"] = json!(name);
    v["unit"] = json!("mm");
    v["createdAt"] = json!(chrono::Utc::now().to_rfc3339());
    let mut cfg = s.settings.write().await;
    if let Some(existing) = cfg.areas.iter().find(|a| a["name"] == name &&
        a["width"].as_f64() == Some(w) && a["height"].as_f64() == Some(h)) {
        return Ok((StatusCode::OK, Json(existing.clone())));
    }
    cfg.areas.insert(0, v.clone());
    drop(cfg);
    s.persist().await.map_err(|_| {
        err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save area preset.",
        )
    })?;
    Ok((StatusCode::CREATED, Json(v)))
}
pub async fn delete_area(
    State(s): State<Arc<AppState>>,
    Json(v): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let id = v["id"].as_str().unwrap_or("").trim();
    if id.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "Choose a saved area preset."));
    }
    let mut cfg = s.settings.write().await;
    let n = cfg.areas.len();
    cfg.areas.retain(|a| a["id"].as_str() != Some(id));
    if n == cfg.areas.len() {
        return Err(err(
            StatusCode::NOT_FOUND,
            "That saved area preset no longer exists.",
        ));
    }
    drop(cfg);
    s.persist().await.map_err(|_| {
        err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not delete area preset.",
        )
    })?;
    Ok(Json(json!({"id":id})))
}
pub async fn set_roots(
    State(s): State<Arc<AppState>>,
    Json(v): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut cfg = s.settings.write().await;
    for (field, key) in [("stableRoot", "stable_root"), ("lazerRoot", "lazer_root")] {
        if let Some(raw) = v[field].as_str() {
            let p = raw.trim();
            if !p.is_empty() && !std::path::Path::new(p).is_dir() {
                return Err(err(
                    StatusCode::BAD_REQUEST,
                    &format!("{field} is not an existing folder."),
                ));
            }
            if key == "stable_root" {
                cfg.roots.stable_root = p.into()
            } else {
                cfg.roots.lazer_root = p.into()
            }
        }
    }
    let roots = cfg.roots.clone();
    drop(cfg);
    s.persist().await.map_err(|_| {
        err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save osu! folders.",
        )
    })?;
    let mut detected = library::detect_roots();
    if !roots.stable_root.is_empty() {
        detected.stable = Some(roots.stable_root.into());
    }
    if !roots.lazer_root.is_empty() {
        detected.lazer = Some(roots.lazer_root.into());
    }
    *s.detected_roots.write().await = detected;
    Ok(crate::api::replays::status(State(s)).await)
}
pub async fn delete_profile(
    State(s): State<Arc<AppState>>,
    Json(v): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let player = v["playerName"].as_str().unwrap_or("").trim().to_owned();
    if player.is_empty() || player.len() > 64 || player.eq_ignore_ascii_case("unknown player") {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "Choose a named imported player profile to delete.",
        ));
    }
    let mut cfg = s.settings.write().await;
    let n = cfg.history.len();
    cfg.history.retain(|r| {
        r["origin"] != "import"
            || !r["playerName"]
                .as_str()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case(&player)
    });
    let deleted = n - cfg.history.len();
    drop(cfg);
    s.persist().await.map_err(|_| {
        err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not delete imported profile.",
        )
    })?;
    Ok(Json(json!({"playerName":player,"deleted":deleted})))
}
pub async fn roots_snapshot(State(s): State<Arc<AppState>>) -> Json<Roots> {
    Json(s.settings.read().await.roots.clone())
}
