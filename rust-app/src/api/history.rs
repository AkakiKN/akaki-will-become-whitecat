use crate::{recommendation::{make_recommendation, make_recommendation_with_settings, RecommendationSettings}, state::AppState};
use axum::{extract::{Query, State}, http::StatusCode, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use chrono::{DateTime, Utc};
use std::{collections::HashSet, sync::Arc};

fn is_import(row: &Value) -> bool {
    row["origin"].as_str() == Some("import")
}

pub async fn history(State(state): State<Arc<AppState>>) -> Json<Value> {
    let rows = state.settings.read().await.history.clone();
    let local: Vec<Value> = rows.into_iter().filter(|row| !is_import(row)).collect();
    let records: Vec<Value> = local.iter().rev().take(100).cloned().collect();
    let tablet: Vec<Value> = local.into_iter().filter(|row| row["area"]["device"] != "mouse").collect();
    let recommendation = make_recommendation(&tablet);
    Json(json!({"records":records,"recommendation":recommendation}))
}

/// Recover a recent batch from older app versions that kept session IDs only
/// in memory. A long pause of three minutes starts a separate inspection burst.
pub async fn recent_session(State(state): State<Arc<AppState>>) -> Json<Value> {
    let rows = state.settings.read().await.history.clone();
    let cutoff = Utc::now() - chrono::Duration::minutes(30);
    let mut inspected: Vec<(DateTime<Utc>, String)> = rows
        .into_iter()
        .filter(|row| !is_import(row) && row["area"]["device"] != "mouse")
        .filter_map(|row| {
            let id = row["id"].as_str()?.to_owned();
            let time = DateTime::parse_from_rfc3339(row["createdAt"].as_str()?)
                .ok()?
                .with_timezone(&Utc);
            (time >= cutoff).then_some((time, id))
        })
        .collect();
    inspected.sort_by_key(|(time, _)| *time);
    let mut latest_batch = Vec::new();
    let mut previous = None;
    for (time, id) in inspected {
        if previous.is_some_and(|last: DateTime<Utc>| time - last > chrono::Duration::minutes(3)) {
            latest_batch.clear();
        }
        latest_batch.push((time, id));
        if latest_batch.len() > 5000 {
            latest_batch.remove(0);
        }
        previous = Some(time);
    }
    let ids: Vec<String> = latest_batch.into_iter().map(|(_, id)| id).collect();
    let recovered = !ids.is_empty();
    Json(json!({"ids":ids,"recovered":recovered}))
}

pub async fn compare(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let ids = body["ids"].as_array().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"Choose analyzed replay IDs."})),
        )
    })?;
    if ids.len() > 5000 || ids.iter().any(|id| !id.is_string()) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"Choose up to 5,000 analyzed replays."})),
        ));
    }
    let wanted: HashSet<&str> = ids.iter().filter_map(Value::as_str).collect();
    let rows = state.settings.read().await.history.clone();
    let selected: Vec<Value> = rows
        .into_iter()
        .filter(|row| !is_import(row) && (row["area"]["device"] == "mouse") == (body["device"] == "mouse") && row["id"].as_str().is_some_and(|id| wanted.contains(id)))
        .collect();
    let plays = selected.len();
    let with_area = selected.iter().filter(|row| !row["area"].is_null()).count();
    let settings = RecommendationSettings::from_value(&body["settings"]);
    let recommendation = make_recommendation_with_settings(&selected, settings);
    Ok(Json(
        json!({"recommendation":recommendation,"plays":plays,"withArea":with_area}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRecommendationQuery { use_measured_resize: Option<bool>, settings: Option<String> }

pub async fn import_recommendations(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ImportRecommendationQuery>,
) -> Json<Value> {
    let rows = state.settings.read().await.history.clone();
    let mut groups: std::collections::BTreeMap<String, (String, Vec<Value>)> = Default::default();
    for row in rows.into_iter().filter(is_import) {
        let player = row["playerName"].as_str().unwrap_or("").trim();
        if player.is_empty() || player.eq_ignore_ascii_case("unknown player") {
            continue;
        }
        let key = player.to_lowercase();
        let group = groups
            .entry(key)
            .or_insert_with(|| (player.to_owned(), Vec::new()));
        group.1.push(row);
    }
    let options = query.settings.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or_else(|| json!({"useMeasuredResize":query.use_measured_resize.unwrap_or(true)}));
    let settings = RecommendationSettings::from_value(&options);
    let players: Vec<Value> = groups.into_values().map(|(player_name, rows)| {
        let ids: Vec<Value> = rows.iter().filter_map(|row| row["id"].as_str().map(|id| json!(id))).collect();
        json!({"playerName":player_name,"replayCount":rows.len(),"recommendation":make_recommendation_with_settings(&rows, settings),"historyIds":ids})
    }).collect();
    Json(json!({"players":players}))
}
