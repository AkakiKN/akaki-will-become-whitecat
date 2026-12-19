use anyhow::Context;
use axum::{
    http::{header, HeaderValue, Method},
    routing::{get, post},
    Router,
};
use tokio::net::TcpListener;
use tower_http::cors::CorsLayer;

pub mod analyze;
pub mod backgrounds;
pub mod history;
pub mod map_styles;
pub mod replays;
pub mod settings;

const ADDRESS: &str = "127.0.0.1:43171";

pub async fn bind_listener() -> anyhow::Result<TcpListener> {
    TcpListener::bind(ADDRESS)
        .await
        .with_context(|| format!("bind local replay service to {ADDRESS}"))
}

pub async fn serve(listener: TcpListener, app: tauri::AppHandle) -> anyhow::Result<()> {
    let state = crate::state::AppState::load(app).await?;
    let app = Router::new()
        .route("/api/miss-trainer/classify", post(classify_trainer_turn))
        .route("/api/status", get(replays::status))
        .route("/api/replays", get(replays::replays))
        .route("/api/replays/revision", get(replays::revision))
        .route("/api/map-background/{hash}", get(backgrounds::background))
        .route("/api/areas", get(settings::areas).post(settings::save_area))
        .route("/api/areas/delete", post(settings::delete_area))
        .route(
            "/api/roots",
            get(settings::roots_snapshot).post(settings::set_roots),
        )
        .route("/api/import/profile/delete", post(settings::delete_profile))
        .route("/api/history", get(history::history))
        .route("/api/history/recent-session", get(history::recent_session))
        .route("/api/compare", post(history::compare))
        .route("/api/map-styles", post(map_styles::analyze_styles))
        .route("/api/rescan", post(replays::rescan))
        .route(
            "/api/import/recommendations",
            get(history::import_recommendations),
        )
        .route("/api/analyze", post(analyze::analyze))
        .route("/api/import/analyze", post(analyze::analyze_import))
        .with_state(state)
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(
            CorsLayer::new()
                .allow_origin([
                    HeaderValue::from_static("http://tauri.localhost"),
                    HeaderValue::from_static("tauri://localhost"),
                ])
                .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
                .allow_headers([header::CONTENT_TYPE]),
        );
    axum::serve(listener, app)
        .await
        .context("serve local replay API")
}

#[derive(serde::Deserialize)]
struct TrainerPath {
    samples: Vec<[f64; 2]>,
    notes: [[f64; 2]; 3],
    radius: f64,
}

#[derive(Debug, serde::Serialize)]
struct TrainerTurn {
    class: &'static str,
    position: [f64; 2],
    sample: f64,
    axis: [f64; 2],
    along: f64,
    cross: f64,
}

async fn classify_trainer_turn(
    axum::Json(path): axum::Json<TrainerPath>,
) -> axum::Json<Option<TrainerTurn>> {
    axum::Json(detect_trainer_turn(&path))
}

fn detect_trainer_turn(path: &TrainerPath) -> Option<TrainerTurn> {
    use crate::{approach::find_approach_axis, parser::Frame, trajectory::{Point, find_landing}};

    // Trainer samples use a fixed 10 ms interval. Playback stretches that timeline.
    if !(4..=68).contains(&path.samples.len()) || !(0.0..=640.0).contains(&path.radius)
        || path.radius == 0.0 {
        return None;
    }
    let frames: Vec<_> = path.samples.iter().enumerate().map(|(index, &[x, y])| Frame {
        time_ms: index as i64 * 10,
        x,
        y,
        keys: 0,
    }).collect();
    let [_, [tx, ty], [nx, ny]] = path.notes;
    let result = find_landing(&frames, 100, Point { x: tx, y: ty },
        Some(Point { x: nx, y: ny }), path.radius)?;
    let landing = result.landing;
    let approach = find_approach_axis(&frames, result.path_start,
        landing.path_index.round() as usize, tx, ty, path.radius)?;
    let axis = approach.axis;
    let dx = landing.x - tx;
    let dy = landing.y - ty;
    let along = (dx * axis.x + dy * axis.y) / path.radius;
    let cross = (dy * axis.x - dx * axis.y).abs() / path.radius;
    let class = if cross > 1.0 && along.abs() < 0.75 {
        "side"
    } else if cross < 0.75 && along > 1.0 {
        "over"
    } else if cross < 0.75 && along < -1.0 {
        "under"
    } else {
        return None;
    };
    Some(TrainerTurn {
        class,
        position: [landing.x, landing.y],
        sample: landing.path_index,
        axis: [axis.x, axis.y],
        along,
        cross,
    })
}

#[cfg(test)]
mod trainer_tests {
    use super::*;

    #[test]
    fn classifies_sampled_turns_without_key_events() {
        for (class, x, y) in [("under", -45.0, 0.0), ("over", 45.0, 0.0), ("side", 0.0, 45.0)] {
            for step in 0..32 {
                let angle = f64::from(step) * std::f64::consts::TAU / 32.0;
                let rotate = |x: f64, y: f64| {
                    [x * angle.cos() - y * angle.sin(), x * angle.sin() + y * angle.cos()]
                };
                let end = rotate(x * 1.4, y + 135.0);
                let samples = (0..=20).map(|i| {
                    if i <= 10 {
                        rotate(-160.0 + (x + 160.0) * f64::from(i) / 10.0, y)
                    } else {
                        let progress = f64::from((i - 13).max(0)) / 7.0;
                        rotate(x + x * 0.4 * progress, y + 135.0 * progress)
                    }
                }).collect();
                let path = TrainerPath {
                    samples, notes: [rotate(-160.0, y), [0.0, 0.0], end], radius: 22.0,
                };
                let turn = detect_trainer_turn(&path).unwrap();
                assert_eq!(turn.class, class);
                assert!((10.0..=13.0).contains(&turn.sample));
                let stop = rotate(x, y);
                assert!((turn.position[0] - stop[0]).hypot(turn.position[1] - stop[1]) < 1e-8);
            }
        }
    }

    #[test]
    fn straight_motion_has_no_turn() {
        let path = TrainerPath {
            samples: (0..=20).map(|i| [f64::from(i) * 15.0 - 150.0, 0.0]).collect(),
            notes: [[-150.0, 0.0], [0.0, 0.0], [150.0, 0.0]],
            radius: 22.0,
        };
        assert!(detect_trainer_turn(&path).is_none());
    }
}
