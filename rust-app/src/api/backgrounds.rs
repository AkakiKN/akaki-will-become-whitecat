use crate::{library, state::AppState};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
};
use std::sync::Arc;

pub async fn background(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
) -> Result<impl IntoResponse, StatusCode> {
    if hash.len() != 32 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let root = state
        .detected_roots
        .read()
        .await
        .stable
        .clone()
        .ok_or(StatusCode::NOT_FOUND)?;
    let (mime, bytes) = tokio::task::spawn_blocking(move || {
        let map = library::find_indexed_stable_beatmap(&root, &hash.to_ascii_lowercase())?;
        let songs = root.join("Songs").canonicalize().ok()?;
        let map = map.path.canonicalize().ok()?;
        if !map.starts_with(&songs) {
            return None;
        }
        let text = std::fs::read_to_string(&map).ok()?;
        let events = text
            .lines()
            .map(str::trim)
            .skip_while(|line| *line != "[Events]")
            .skip(1)
            .take_while(|line| !line.starts_with('['));
        let filename = events
            .filter_map(|line| {
                let (kind, fields) = line.split_once(',')?;
                if kind.trim() != "0" {
                    return None;
                }
                let (_, filename) = fields.split_once(',')?;
                filename
                    .trim_start()
                    .strip_prefix('"')?
                    .split_once('"')
                    .map(|(name, _)| name)
            })
            .next()?;
        let directory = map.parent()?;
        let image = directory.join(filename).canonicalize().ok()?;
        if !image.starts_with(directory) || std::fs::metadata(&image).ok()?.len() > 12 * 1024 * 1024
        {
            return None;
        }
        let bytes = std::fs::read(image).ok()?;
        let mime = if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            "image/jpeg"
        } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            "image/webp"
        } else {
            return None;
        };
        Some((mime, bytes))
    })
    .await
    .ok()
    .flatten()
    .ok_or(StatusCode::NOT_FOUND)?;

    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes,
    ))
}
