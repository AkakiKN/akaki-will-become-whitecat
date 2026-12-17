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

pub async fn serve(listener: TcpListener) -> anyhow::Result<()> {
    let state = crate::state::AppState::load().await?;
    let app = Router::new()
        .route("/api/status", get(replays::status))
        .route("/api/replays", get(replays::replays))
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
