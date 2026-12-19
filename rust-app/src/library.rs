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
struct ReplayScan {
    files: Vec<ReplayFile>,
    scanning: bool,
    completed: bool,
    watcher: Option<notify::RecommendedWatcher>,
    pending: Arc<Mutex<std::collections::HashMap<PathBuf, bool>>>,
}
static REPLAY_SCAN_CACHE: OnceLock<Mutex<std::collections::HashMap<PathBuf, ReplayScan>>> =
    OnceLock::new();
static REPLAY_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn publish_replay_change() {
    REPLAY_REVISION.fetch_add(1, std::sync::atomic::Ordering::Release);
}

pub fn replay_revision() -> u64 {
    REPLAY_REVISION.load(std::sync::atomic::Ordering::Acquire)
}

fn replay_directory(root: &Path, path: &Path) -> bool {
    ["Replays", "Data/r", "exports", "files"].iter().any(|dir| {
        let dir = root.join(dir);
        path.starts_with(&dir) || dir.starts_with(path)
    })
}

fn watch_replays(root: &Path, pending: Arc<Mutex<std::collections::HashMap<PathBuf, bool>>>) -> Option<notify::RecommendedWatcher> {
    use notify::{Event, EventKind, RecursiveMode, Watcher};
    let watched_root = root.to_path_buf();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        let Ok(event) = result else { return };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        if let Ok(mut pending) = pending.lock() {
            let may_contain_new_files = matches!(event.kind,
                EventKind::Create(_) | EventKind::Modify(notify::event::ModifyKind::Name(_)));
            for path in event.paths.into_iter().filter(|path| replay_directory(&watched_root, path)) {
                *pending.entry(path).or_default() |= may_contain_new_files;
            }
        }
    }).ok()?;
    watcher.watch(root, RecursiveMode::Recursive).ok()?;
    Some(watcher)
}

fn discovered_replay(root: &Path, path: &Path) -> Option<ReplayFile> {
    let relative = path.strip_prefix(root).ok()?;
    let is_blob = relative.starts_with("files");
    if is_blob {
        let name = path.file_name()?.to_str()?;
        if name.len() != 64 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
    } else if !["Replays", "Data/r", "exports"].iter().any(|dir| relative.starts_with(dir))
        || !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("osr"))
    {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if is_blob {
        use std::io::Read;
        let mut bytes = Vec::with_capacity(512);
        let mut input = fs::File::open(path).ok()?;
        input.by_ref().take(512).read_to_end(&mut bytes).ok()?;
        let header = crate::parser::parse_replay_header(&bytes).or_else(|_| {
            input.take(65536 - 512).read_to_end(&mut bytes)?;
            crate::parser::parse_replay_header(&bytes)
        }).ok()?;
        let version = header.client_version;
        if header.mode > 3
            || !((20_070_101..=20_991_231).contains(&version) || (30_000_000..=30_000_999).contains(&version))
            || header.beatmap_hash.len() != 32
            || !header.beatmap_hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
    }
    Some(ReplayFile {
        path: path.to_path_buf(),
        modified: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH).into(),
        size: meta.len(),
    })
}

fn sort_replay_files(files: &mut [ReplayFile]) {
    files.sort_unstable_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
}

fn scan_replay_directory<'a>(root: &'a Path, dir: &Path, depth: usize) -> impl Iterator<Item = ReplayFile> + 'a {
    WalkDir::new(dir).follow_links(false).max_depth(depth).into_iter()
        .filter_map(std::result::Result::ok)
        .filter_map(move |entry| discovered_replay(root, entry.path()))
}

// Serialize applying filesystem events with publishing scan snapshots. Events
// received during discovery stay queued until the initial snapshot is ready.
pub fn refresh_changed_replays() -> u64 {
    if let Some(cache) = REPLAY_SCAN_CACHE.get() {
        if let Ok(mut scans) = cache.lock() {
            for (root, scan) in scans.iter_mut().filter(|(_, scan)| !scan.scanning) {
                let paths = std::mem::take(&mut *scan.pending.lock().unwrap());
                let mut changed = false;
                for (path, may_contain_new_files) in paths {
                    if path.is_dir() {
                        if may_contain_new_files && path != *root {
                            let files: Vec<_> = scan_replay_directory(root, &path, 6).collect();
                            let before = scan.files.len();
                            scan.files.retain(|row| !row.path.starts_with(&path));
                            changed |= before != scan.files.len() || !files.is_empty();
                            scan.files.extend(files);
                        }
                        continue;
                    }
                    let file = discovered_replay(root, &path);
                    let old = scan.files.iter().find(|row| row.path == path);
                    if let (Some(old), Some(new)) = (old, &file) {
                        if old.modified == new.modified && old.size == new.size {
                            continue;
                        }
                    }
                    let before = scan.files.len();
                    scan.files.retain(|row| !row.path.starts_with(&path));
                    changed |= before != scan.files.len() || file.is_some();
                    scan.files.extend(file);
                }
                if changed {
                    sort_replay_files(&mut scan.files);
                    publish_replay_change();
                }
            }
        }
    }
    replay_revision()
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

/// Discover each root once, independently of the range requested by a view.
pub fn list_replays_progressive(
    root: &Path,
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
) -> Result<(Vec<ReplayFile>, bool)> {
    let cache = REPLAY_SCAN_CACHE.get_or_init(Default::default);
    let mut scans = cache.lock().map_err(|_| anyhow::anyhow!("replay cache is unavailable"))?;
    let scan = scans.entry(root.to_path_buf()).or_default();
    if !scan.completed && !scan.scanning {
        let root = root.to_path_buf();
        let pending = Arc::clone(&scan.pending);
        std::thread::Builder::new().name("replay-discovery".into()).spawn(move || {
            let watcher = watch_replays(&root, pending);
            let is_lazer = root.join("files").is_dir()
                && (root.join("client.realm").is_file() || !root.join("Songs").is_dir());
            let mut found = if is_lazer {
                Vec::new()
            } else {
                let early = stable_score_replays(&root, i64::MIN);
                if !early.is_empty() {
                    let mut scans = cache.lock().unwrap();
                    scans.get_mut(&root).unwrap().files = early;
                    publish_replay_change();
                }
                let mut files = list_replays(&root, None, None).unwrap_or_default();
                files.extend(scan_replay_directory(&root, &root.join("exports"), 6));
                files
            };
            if is_lazer {
                let mut last_update = std::time::Instant::now();
                for file in scan_replay_directory(&root, &root.join("files"), 3) {
                    found.push(file);
                    if found.len() == 1 || last_update.elapsed().as_secs() >= 1 {
                        last_update = std::time::Instant::now();
                        let mut snapshot = found.clone();
                        sort_replay_files(&mut snapshot);
                        let mut scans = cache.lock().unwrap();
                        scans.get_mut(&root).unwrap().files = snapshot;
                        publish_replay_change();
                    }
                }
                for dir in ["Replays", "Data/r", "exports"] {
                    found.extend(scan_replay_directory(&root, &root.join(dir), 6));
                }
            }
            sort_replay_files(&mut found);
            let mut scans = cache.lock().unwrap();
            let scan = scans.get_mut(&root).unwrap();
            scan.files = found;
            scan.watcher = watcher;
            scan.completed = true;
            scan.scanning = false;
            publish_replay_change();
        })?;
        scan.scanning = true;
    }
    let files = scan.files.iter()
        .filter(|file| from.map_or(true, |v| file.modified >= v) && to.map_or(true, |v| file.modified <= v))
        .cloned()
        .collect();
    Ok((files, scan.scanning))
}

pub fn clear_completed_replay_scans() {
    if let Some(cache) = REPLAY_SCAN_CACHE.get() {
        if let Ok(mut scans) = cache.lock() {
            scans.retain(|_, scan| scan.scanning);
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
    out.extend(scan_replay_directory(root, &root.join("files"), 3).filter(|file| {
        from.map_or(true, |v| file.modified >= v) && to.map_or(true, |v| file.modified <= v)
    }));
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

#[cfg(test)]
mod replay_discovery_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn completed_scan_picks_up_new_and_removed_replays_without_range_change() -> Result<()> {
        let root = std::env::temp_dir().join(format!("replay-discovery-{}", uuid::Uuid::new_v4()));
        let folder = root.join("Replays");
        fs::create_dir_all(&folder)?;
        let result = (|| -> Result<()> {
            let since = Utc::now() - chrono::Duration::days(1);
            let before = replay_revision();
            let (_, scanning) = list_replays_progressive(&root, Some(since), None)?;
            assert!(scanning);
            wait_for(|| !list_replays_progressive(&root, Some(since), None).unwrap().1);
            assert!(replay_revision() > before);
            assert!(!list_replays_progressive(&root, None, None)?.1);

            let file = folder.join("new.osr");
            let before = replay_revision();
            fs::write(&file, b"synthetic replay")?;
            wait_for(|| {
                refresh_changed_replays();
                list_replays_progressive(&root, Some(since), None).unwrap().0.iter()
                    .any(|row| row.path == file)
            });
            assert!(replay_revision() > before);

            fs::remove_file(&file)?;
            wait_for(|| {
                refresh_changed_replays();
                list_replays_progressive(&root, Some(since), None).unwrap().0.is_empty()
            });
            Ok(())
        })();
        if let Some(cache) = REPLAY_SCAN_CACHE.get() {
            cache.lock().unwrap().remove(&root);
        }
        fs::remove_dir_all(&root)?;
        result
    }

    fn wait_for(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "timed out waiting for replay discovery");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
