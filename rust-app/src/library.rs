//! Discovery helpers for local osu! installations and replay files.
//!
//! This intentionally keeps discovery read-only. Stable is found from common
//! Windows locations (or an explicit root); stable local-score filenames are
//! indexed from scores.db before scanning the replay folders.

use anyhow::Result;
use chrono::{DateTime, Utc};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, OnceLock};
use std::{
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallRoots {
    pub stable: Option<PathBuf>,
    pub lazer: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayFile {
    pub path: PathBuf,
    pub modified: DateTime<Utc>,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BeatmapFile {
    pub path: PathBuf,
    pub md5: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BeatmapMetadata {
    pub title: String,
    pub artist: String,
    pub difficulty: String,
}

#[derive(Default)]
struct LazerReplayCache {
    files: Vec<ReplayFile>,
    scanning: bool,
    scanned_from_ms: Option<i64>,
}
static REPLAY_SCAN_CACHE: OnceLock<
    Arc<Mutex<std::collections::HashMap<PathBuf, LazerReplayCache>>>,
> = OnceLock::new();

fn scan_lazer_replays(root: &Path, since_ms: i64) -> Vec<ReplayFile> {
    let mut out = Vec::new();
    for entry in WalkDir::new(root.join("files"))
        .follow_links(false)
        .max_depth(3)
        .into_iter()
        .filter_map(std::result::Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        if name.len() != 64 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let modified: DateTime<Utc> = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH).into();
        if modified.timestamp_millis() < since_ms {
            continue;
        }
        let Ok(file) = fs::File::open(entry.path()) else {
            continue;
        };
        let mut header = Vec::with_capacity(4096);
        use std::io::Read;
        if file.take(64 * 1024).read_to_end(&mut header).is_err() {
            continue;
        }
        if crate::parser::parse_replay_header(&header).is_ok_and(|h| {
            let valid_version = (20_070_101..=20_991_231).contains(&h.client_version)
                || (30_000_000..=30_000_999).contains(&h.client_version);
            h.mode <= 3
                && valid_version
                && h.beatmap_hash.len() == 32
                && h.beatmap_hash.bytes().all(|b| b.is_ascii_hexdigit())
        }) {
            out.push(ReplayFile {
                path: entry.path().to_path_buf(),
                modified,
                size: meta.len(),
            });
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

fn stable_score_replays(root: &Path, since_ms: i64) -> Vec<ReplayFile> {
    let names = fs::read(root.join("scores.db"))
        .ok()
        .and_then(|bytes| crate::scores_db::replay_filenames(&bytes).ok())
        .unwrap_or_default();
    let dir = root.join("Data").join("r");
    let mut rows = Vec::new();
    for name in names {
        let path = dir.join(name);
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified: DateTime<Utc> = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH).into();
        if modified.timestamp_millis() >= since_ms {
            rows.push(ReplayFile {
                path,
                modified,
                size: meta.len(),
            });
        }
    }
    rows.sort_by(|a, b| b.modified.cmp(&a.modified));
    rows
}

/// Replay discovery runs on a named background thread so a large osu! folder
/// cannot block the UI or the API runtime. The UI can poll `scanning` meanwhile.
pub fn list_replays_progressive(
    root: &Path,
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
) -> Result<(Vec<ReplayFile>, bool)> {
    let is_lazer = root.join("files").is_dir()
        && (root.join("client.realm").is_file() || !root.join("Songs").is_dir());
    let requested = from.map(|v| v.timestamp_millis()).unwrap_or(i64::MIN);
    let cache =
        REPLAY_SCAN_CACHE.get_or_init(|| Arc::new(Mutex::new(std::collections::HashMap::new())));
    let mut start_scan = None;
    let (files, scanning) = {
        let mut rows = cache
            .lock()
            .map_err(|_| anyhow::anyhow!("lazer replay cache is unavailable"))?;
        let entry = rows.entry(root.to_path_buf()).or_default();
        if !entry.scanning && entry.scanned_from_ms.map_or(true, |old| requested < old) {
            entry.scanning = true;
            start_scan = Some(requested);
        }
        let files = entry
            .files
            .iter()
            .filter(|f| {
                from.map_or(true, |v| f.modified >= v) && to.map_or(true, |v| f.modified <= v)
            })
            .cloned()
            .collect();
        (files, entry.scanning)
    };
    let started = start_scan.is_some();
    if let Some(since_ms) = start_scan {
        let root = root.to_path_buf();
        let cache = REPLAY_SCAN_CACHE.get().cloned();
        std::thread::Builder::new()
            .name(
                if is_lazer {
                    "lazer-replay-discovery"
                } else {
                    "stable-replay-discovery"
                }
                .into(),
            )
            .spawn(move || {
                if !is_lazer {
                    let early = stable_score_replays(&root, since_ms);
                    if !early.is_empty() {
                        if let Some(cache) = REPLAY_SCAN_CACHE.get().cloned() {
                            if let Ok(mut rows) = cache.lock() {
                                if let Some(entry) = rows.get_mut(&root) {
                                    entry.files = early;
                                }
                            }
                        }
                    }
                }
                let found = if is_lazer {
                    scan_lazer_replays(&root, since_ms)
                } else {
                    list_replays(&root, DateTime::from_timestamp_millis(since_ms), None)
                        .unwrap_or_default()
                };
                if let Some(cache) = cache {
                    if let Ok(mut rows) = cache.lock() {
                        if let Some(entry) = rows.get_mut(&root) {
                            entry.files = found;
                            entry.scanned_from_ms = Some(since_ms);
                            entry.scanning = false;
                        }
                    }
                }
            })?;
    }
    Ok((files, scanning || started))
}

pub fn clear_completed_replay_scans() {
    if let Some(cache) = REPLAY_SCAN_CACHE.get() {
        if let Ok(mut rows) = cache.lock() {
            rows.retain(|_, entry| entry.scanning);
        }
    }
}

static BEATMAP_METADATA_CACHE: OnceLock<Mutex<std::collections::HashMap<String, BeatmapMetadata>>> =
    OnceLock::new();
#[derive(Clone)]
struct CachedBeatmapPath { path: PathBuf, size: u64, modified_ns: u128 }
static BEATMAP_PATH_CACHE: OnceLock<
    Mutex<std::collections::HashMap<(PathBuf, String), CachedBeatmapPath>>,
> = OnceLock::new();
#[derive(Clone)]
struct StableMapEntry {
    metadata: BeatmapMetadata,
    relative_path: PathBuf,
}
static STABLE_DB_CACHE: OnceLock<
    Mutex<
        std::collections::HashMap<
            PathBuf,
            (u64, u128, std::collections::HashMap<String, StableMapEntry>),
        >,
    >,
> = OnceLock::new();

struct DbReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> DbReader<'a> {
    fn skip(&mut self, n: usize) -> bool {
        let Some(end) = self.pos.checked_add(n) else {
            return false;
        };
        if end > self.bytes.len() {
            return false;
        }
        self.pos = end;
        true
    }
    fn i32(&mut self) -> Option<i32> {
        let b = self.bytes.get(self.pos..self.pos.checked_add(4)?)?;
        self.pos += 4;
        Some(i32::from_le_bytes(b.try_into().ok()?))
    }
    fn string(&mut self) -> Option<String> {
        let marker = *self.bytes.get(self.pos)?;
        self.pos += 1;
        if marker == 0 {
            return Some(String::new());
        }
        if marker != 0x0b {
            return None;
        }
        let mut len = 0usize;
        for shift in (0..35).step_by(7) {
            let b = *self.bytes.get(self.pos)?;
            self.pos += 1;
            len |= ((b & 0x7f) as usize) << shift;
            if b & 0x80 == 0 {
                let end = self.pos.checked_add(len)?;
                let value = String::from_utf8_lossy(self.bytes.get(self.pos..end)?).into_owned();
                self.pos = end;
                return Some(value);
            }
        }
        None
    }
}

fn stable_db_entry(root: &Path, wanted: &str) -> Option<StableMapEntry> {
    let db = if root.join("osu!.db").is_file() {
        root.join("osu!.db")
    } else {
        root.parent()?.join("osu!.db")
    };
    let meta = fs::metadata(&db).ok()?;
    let stamp = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let cache = STABLE_DB_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(rows) = cache.lock() {
        if let Some((size, time, maps)) = rows.get(&db) {
            if *size == meta.len() && *time == stamp {
                return maps.get(wanted).cloned();
            }
        }
    }
    let bytes = fs::read(&db).ok()?;
    let mut r = DbReader {
        bytes: &bytes,
        pos: 0,
    };
    let version = r.i32()?;
    if version < 20_191_106 || !r.skip(13) {
        return None;
    }
    r.string()?;
    let count = r.i32()?;
    if !(0..=2_000_000).contains(&count) {
        return None;
    }
    let mut maps = std::collections::HashMap::new();
    for _ in 0..count {
        let artist = r.string()?;
        let artist_native = r.string()?;
        let title = r.string()?;
        let title_native = r.string()?;
        let _creator = r.string()?;
        let difficulty = r.string()?;
        let _audio = r.string()?;
        let hash = r.string()?.to_ascii_lowercase();
        let filename = r.string()?;
        if !r.skip(39) {
            return None;
        }
        for _ in 0..4 {
            let n = r.i32()?;
            if !(0..=100_000).contains(&n) {
                return None;
            }
            let stride = if version >= 20_250_107 { 10usize } else { 14 };
            if !r.skip((n as usize).checked_mul(stride)?) {
                return None;
            }
        }
        if !r.skip(12) {
            return None;
        }
        let timings = r.i32()?;
        if !(0..=1_000_000).contains(&timings)
            || !r.skip((timings as usize).checked_mul(17)?.checked_add(23)?)
        {
            return None;
        }
        r.string()?;
        r.string()?;
        if !r.skip(2) {
            return None;
        }
        r.string()?;
        if !r.skip(10) {
            return None;
        }
        let folder = r.string()?;
        if !r.skip(18) {
            return None;
        }
        let safe_component =
            |s: &str| !s.is_empty() && s != "." && s != ".." && !s.contains(['\\', '/', ':']);
        if hash.len() == 32
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
            && filename.to_ascii_lowercase().ends_with(".osu")
            && safe_component(&folder)
            && safe_component(&filename)
        {
            maps.insert(
                hash,
                StableMapEntry {
                    metadata: BeatmapMetadata {
                        title: if title.is_empty() {
                            title_native
                        } else {
                            title
                        },
                        artist: if artist.is_empty() {
                            artist_native
                        } else {
                            artist
                        },
                        difficulty,
                    },
                    relative_path: PathBuf::from(folder).join(filename),
                },
            );
        }
    }
    let result = maps.get(wanted).cloned();
    if let Ok(mut rows) = cache.lock() {
        if rows.len() >= 8 {
            rows.clear()
        }
        rows.insert(db, (meta.len(), stamp, maps));
    }
    result
}

/// Fast metadata-only path for replay listings. It uses Stable's local catalog
/// and never falls back to walking the complete Songs tree.
pub fn stable_beatmap_metadata_by_md5(root: &Path, md5: &str) -> Option<BeatmapMetadata> {
    stable_db_entry(root, &md5.trim().to_ascii_lowercase()).map(|entry| entry.metadata)
}

/// Resolve display metadata by replay beatmap MD5. Uses the existing cached
/// MD5 scan so repeated replay rows do not re-read and re-hash map files.
pub fn beatmap_metadata_by_md5(root: &Path, md5: &str) -> Result<Option<BeatmapMetadata>> {
    let key = md5.trim().to_ascii_lowercase();
    let cache = BEATMAP_METADATA_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(rows) = cache.lock() {
        if let Some(value) = rows.get(&key) {
            return Ok(Some(value.clone()));
        }
    }
    if let Some(value) = stable_db_entry(root, &key).map(|entry| entry.metadata) {
        if let Ok(mut rows) = cache.lock() {
            if rows.len() >= 10_000 {
                rows.clear()
            }
            rows.insert(key.clone(), value.clone());
        }
        return Ok(Some(value));
    }
    let Some(map) = find_beatmap_by_md5(root, &key)? else {
        return Ok(None);
    };
    // Hashes in .osz are resolved to the archive path; read matching members.
    let text = if map
        .path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("osz"))
    {
        let file = fs::File::open(&map.path)?;
        let mut archive = zip::ZipArchive::new(file)?;
        let mut found = None;
        for i in 0..archive.len() {
            let mut member = archive.by_index(i)?;
            if !member.name().to_ascii_lowercase().ends_with(".osu") {
                continue;
            }
            use std::io::Read;
            let mut bytes = Vec::new();
            member.read_to_end(&mut bytes)?;
            if hex::encode(Md5::digest(&bytes)) == key {
                found = Some(String::from_utf8_lossy(&bytes).into_owned());
                break;
            }
        }
        found
    } else {
        Some(fs::read_to_string(&map.path)?)
    };
    let Some(text) = text else {
        return Ok(None);
    };
    let mut title = String::new();
    let mut artist = String::new();
    let mut difficulty = String::new();
    let mut section = "";
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            section = line;
            continue;
        }
        if section == "[Metadata]" {
            if let Some((k, v)) = line.split_once(':') {
                match k.trim() {
                    "Title" | "TitleUnicode" if title.is_empty() => title = v.trim().to_string(),
                    "Artist" | "ArtistUnicode" if artist.is_empty() => {
                        artist = v.trim().to_string()
                    }
                    "Version" => difficulty = v.trim().to_string(),
                    _ => {}
                }
            }
        }
        if !title.is_empty() && !artist.is_empty() && !difficulty.is_empty() {
            break;
        }
    }
    let metadata = BeatmapMetadata {
        title,
        artist,
        difficulty,
    };
    if let Ok(mut rows) = cache.lock() {
        if rows.len() >= 10_000 {
            rows.clear();
        }
        rows.insert(key, metadata.clone());
    }
    Ok(Some(metadata))
}

// Reuse hashes for unchanged beatmaps across replay inspections. Keep the
// process cache bounded; this is read-only and naturally invalidates on size
// or modification-time changes.
static BEATMAP_HASH_CACHE: OnceLock<
    Mutex<std::collections::HashMap<PathBuf, (u64, u128, String)>>,
> = OnceLock::new();
fn cached_osu_md5(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let cache = BEATMAP_HASH_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(rows) = cache.lock() {
        if let Some((size, stamp, hash)) = rows.get(path) {
            if *size == meta.len() && *stamp == modified {
                return Some(hash.clone());
            }
        }
    }
    let hash = hex::encode(Md5::digest(fs::read(path).ok()?));
    if let Ok(mut rows) = cache.lock() {
        if rows.len() >= 50_000 {
            rows.clear();
        }
        rows.insert(path.to_path_buf(), (meta.len(), modified, hash.clone()));
    }
    Some(hash)
}

pub fn detect_roots() -> InstallRoots {
    let mut candidates = Vec::new();
    if let Some(data) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&data).join("osu!"));
        candidates.push(PathBuf::from(data).join("osu"));
    }
    for program_files in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(path) = std::env::var_os(program_files) {
            candidates.push(PathBuf::from(path).join("osu!"));
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE") {
        candidates.push(PathBuf::from(&home).join("AppData/Local/osu!"));
        candidates.push(PathBuf::from(&home).join("AppData/Local/osu"));
        candidates.push(PathBuf::from(home).join("osu!"));
    }
    if let Some(roaming) = std::env::var_os("APPDATA") {
        let path = PathBuf::from(roaming).join("osu");
        if path.join("files").is_dir() || path.join("client.realm").is_file() {
            return InstallRoots {
                stable: candidates.into_iter().find(|p| p.join("Songs").is_dir()),
                lazer: Some(path),
            };
        }
    }
    let stable = candidates.into_iter().find(|p| p.join("Songs").is_dir());
    let lazer = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("osu"))
        .filter(|p| p.join("client.realm").exists() || p.join("files").is_dir());
    InstallRoots { stable, lazer }
}

pub fn list_replays(
    root: &Path,
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
) -> Result<Vec<ReplayFile>> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let indexed_scores = fs::read(root.join("scores.db"))
        .ok()
        .and_then(|bytes| crate::scores_db::replay_filenames(&bytes).ok());
    let score_names = indexed_scores.clone().unwrap_or_default();
    let score_dir = root.join("Data").join("r");
    for name in score_names {
        let path = score_dir.join(name);
        if let Ok(meta) = fs::metadata(&path) {
            if !meta.is_file() {
                continue;
            }
            let modified: DateTime<Utc> = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH).into();
            if from.is_some_and(|v| modified < v) || to.is_some_and(|v| modified > v) {
                continue;
            }
            seen.insert(path.clone());
            out.push(ReplayFile {
                path,
                modified,
                size: meta.len(),
            });
        }
    }
    let replay_dirs = if indexed_scores.is_some() {
        vec![root.join("Replays")]
    } else {
        vec![root.join("Replays"), score_dir]
    };
    for dir in replay_dirs {
        for entry in WalkDir::new(dir)
            .follow_links(false)
            .max_depth(6)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file()
                || !entry
                    .path()
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("osr"))
            {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let modified: DateTime<Utc> = modified.into();
            if from.is_some_and(|v| modified < v) || to.is_some_and(|v| modified > v) {
                continue;
            }
            let path = entry.path().to_path_buf();
            if seen.insert(path.clone()) {
                out.push(ReplayFile {
                    path,
                    modified,
                    size: meta.len(),
                });
            }
        }
    }
    let lazer_files = root.join("files");
    for entry in WalkDir::new(lazer_files)
        .follow_links(false)
        .max_depth(3)
        .into_iter()
        .filter_map(std::result::Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        if name.len() != 64 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let modified: DateTime<Utc> = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH).into();
        if from.is_some_and(|v| modified < v) || to.is_some_and(|v| modified > v) {
            continue;
        }
        let mut file = match fs::File::open(entry.path()) {
            Ok(f) => f,
            Err(_) => continue,
        };
        let mut header = Vec::new();
        use std::io::Read;
        if file
            .by_ref()
            .take(64 * 1024)
            .read_to_end(&mut header)
            .is_err()
        {
            continue;
        }
        if crate::parser::parse_replay_header(&header).is_ok_and(|h| {
            h.mode <= 3
                && ((20_070_101..=20_991_231).contains(&h.client_version)
                    || (30_000_000..=30_000_999).contains(&h.client_version))
                && h.beatmap_hash.len() == 32
                && h.beatmap_hash.bytes().all(|b| b.is_ascii_hexdigit())
        }) {
            let path = entry.path().to_path_buf();
            if seen.insert(path.clone()) {
                out.push(ReplayFile {
                    path,
                    modified,
                    size: meta.len(),
                });
            }
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    Ok(out)
}

/// Find the exact beatmap whose raw `.osu` bytes have the requested MD5.
/// Zip archives are supported for imported beatmap bundles.
pub fn find_beatmap_by_md5(root: &Path, wanted: &str) -> Result<Option<BeatmapFile>> {
    let wanted = wanted.trim().to_ascii_lowercase();
    if wanted.len() != 32 || !wanted.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let cache = BEATMAP_PATH_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let key = (root.to_path_buf(), wanted.clone());
    if let Ok(mut rows) = cache.lock() {
        if let Some(entry) = rows.get(&key).cloned() {
            let unchanged = fs::metadata(&entry.path).ok().and_then(|meta| {
                let stamp = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
                (meta.len() == entry.size && stamp == entry.modified_ns).then_some(())
            }).is_some();
            if unchanged && cached_osu_md5(&entry.path).as_deref() == Some(wanted.as_str()) {
                return Ok(Some(BeatmapFile { path:entry.path, md5:wanted }));
            }
            rows.remove(&key);
        }
    }
    let remember = |path: &Path| {
        let Some(meta) = fs::metadata(path).ok() else { return };
        let Some(stamp) = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_nanos()) else { return };
        if let Ok(mut rows) = cache.lock() {
            if rows.len() >= 10_000 { rows.clear(); }
            rows.insert(key.clone(), CachedBeatmapPath { path:path.to_path_buf(), size:meta.len(), modified_ns:stamp });
        }
    };
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(std::result::Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        if ext.eq_ignore_ascii_case("osu") {
            if cached_osu_md5(entry.path()).as_deref() == Some(wanted.as_str()) {
                remember(entry.path());
                return Ok(Some(BeatmapFile {
                    path: entry.path().to_path_buf(),
                    md5: wanted,
                }));
            }
        } else if ext.eq_ignore_ascii_case("osz") {
            let file = match fs::File::open(entry.path()) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let mut archive = match zip::ZipArchive::new(file) {
                Ok(a) => a,
                Err(_) => continue,
            };
            for i in 0..archive.len() {
                let mut member = match archive.by_index(i) {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                if !member.name().to_ascii_lowercase().ends_with(".osu") {
                    continue;
                }
                use std::io::Read;
                let mut bytes = Vec::new();
                if member.read_to_end(&mut bytes).is_ok()
                    && hex::encode(Md5::digest(bytes)) == wanted
                {
                    return Ok(Some(BeatmapFile {
                        path: entry.path().to_path_buf(),
                        md5: wanted,
                    }));
                }
            }
        }
        // lazer stores content-addressed beatmap files without extensions.
        if entry.path().file_name().is_some_and(|n| {
            let s = n.to_string_lossy();
            s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
        }) {
            let mut f = match fs::File::open(entry.path()) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let mut prefix = [0u8; 32];
            use std::io::Read;
            let n = match f.read(&mut prefix) {
                Ok(n) => n,
                Err(_) => continue,
            };
            if prefix[..n].starts_with(b"osu file format v")
                && cached_osu_md5(entry.path()).as_deref() == Some(wanted.as_str())
            {
                remember(entry.path());
                return Ok(Some(BeatmapFile {
                    path: entry.path().to_path_buf(),
                    md5: wanted,
                }));
            }
        }
    }
    Ok(None)
}

/// Resolve many content MD5s in one walk. Used by the optional map-style
/// filter so lazer's content store is scanned once rather than once per map.
pub fn find_beatmaps_by_md5(
    root: &Path,
    wanted: &std::collections::HashSet<String>,
) -> Result<std::collections::HashMap<String, BeatmapFile>> {
    let mut remaining: std::collections::HashSet<String> = wanted.iter()
        .map(|hash| hash.trim().to_ascii_lowercase())
        .filter(|hash| hash.len() == 32 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .collect();
    let mut found = std::collections::HashMap::new();
    if remaining.is_empty() || !root.is_dir() { return Ok(found); }
    for entry in WalkDir::new(root).follow_links(false).into_iter().filter_map(std::result::Result::ok) {
        if !entry.file_type().is_file() { continue; }
        let path = entry.path();
        let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("");
        let matched = if extension.eq_ignore_ascii_case("osu") {
            cached_osu_md5(path).filter(|hash| remaining.contains(hash))
        } else if extension.is_empty() && path.file_name().is_some_and(|name| {
            let name = name.to_string_lossy();
            name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
        }) {
            let mut file = match fs::File::open(path) { Ok(file) => file, Err(_) => continue };
            let mut prefix = [0u8; 32];
            use std::io::Read;
            let read = match file.read(&mut prefix) { Ok(read) => read, Err(_) => continue };
            if prefix[..read].starts_with(b"osu file format v") {
                cached_osu_md5(path).filter(|hash| remaining.contains(hash))
            } else { None }
        } else { None };
        if let Some(hash) = matched {
            let Ok(metadata) = fs::metadata(path) else { continue };
            let modified_ns = metadata.modified().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_nanos()).unwrap_or(0);
            if let Ok(mut cache) = BEATMAP_PATH_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new())).lock() {
                if cache.len() >= 10_000 { cache.clear(); }
                cache.insert((root.to_path_buf(), hash.clone()), CachedBeatmapPath { path:path.to_path_buf(), size:metadata.len(), modified_ns });
            }
            remaining.remove(&hash);
            found.insert(hash.clone(), BeatmapFile { path:path.to_path_buf(), md5:hash });
            if remaining.is_empty() { break; }
        }
    }
    Ok(found)
}

pub fn find_indexed_stable_beatmap(root: &Path, wanted: &str) -> Option<BeatmapFile> {
    let entry = stable_db_entry(root, wanted)?;
    let path = root.join("Songs").join(entry.relative_path);
    (cached_osu_md5(&path).as_deref() == Some(wanted)).then(|| BeatmapFile {
        path,
        md5: wanted.to_owned(),
    })
}

pub fn stable_songs(root: &Path) -> PathBuf {
    root.join("Songs")
}
