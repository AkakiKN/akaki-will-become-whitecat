//! Reader for osu!stable's local `scores.db` score index.
//! Returned names correspond to replay files saved under `Data/r`.
use anyhow::{bail, Context, Result};

struct Reader<'a> { bytes: &'a [u8], pos: usize }
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.pos.checked_add(n).context("scores.db offset overflow")?;
        let value = self.bytes.get(self.pos..end).context("truncated scores.db")?;
        self.pos = end;
        Ok(value)
    }
    fn i32(&mut self) -> Result<i32> { Ok(i32::from_le_bytes(self.take(4)?.try_into()?)) }
    fn i64(&mut self) -> Result<i64> { Ok(i64::from_le_bytes(self.take(8)?.try_into()?)) }
    fn u32(&mut self) -> Result<u32> { Ok(u32::from_le_bytes(self.take(4)?.try_into()?)) }
    fn string(&mut self) -> Result<String> {
        match self.take(1)?[0] {
            0 => Ok(String::new()),
            0x0b => {
                let mut len = 0usize;
                for shift in (0..35).step_by(7) {
                    let byte = self.take(1)?[0];
                    len |= ((byte & 0x7f) as usize) << shift;
                    if byte & 0x80 == 0 {
                        if len > self.bytes.len().saturating_sub(self.pos) { bail!("invalid scores.db string length"); }
                        return Ok(String::from_utf8_lossy(self.take(len)?).into_owned());
                    }
                }
                bail!("invalid scores.db string length")
            }
            _ => bail!("invalid scores.db string marker"),
        }
    }
}

/// Parse local standard-mode score entries and return their expected `.osr` filenames.
/// Any malformed database returns an error so callers can fall back to scanning saved exports.
pub fn replay_filenames(bytes: &[u8]) -> Result<Vec<String>> {
    let mut r = Reader { bytes, pos: 0 };
    let _database_version = r.i32()?;
    let map_count = r.i32()?;
    if map_count < 0 || map_count as usize > bytes.len() / 5 { bail!("invalid scores.db beatmap count"); }
    let mut files = Vec::new();
    for _ in 0..map_count {
        let _group = r.string()?;
        let score_count = r.i32()?;
        if score_count < 0 || score_count as usize > bytes.len() / 43 { bail!("invalid scores.db score count"); }
        for _ in 0..score_count {
            let mode = r.take(1)?[0];
            let version = r.i32()?;
            let hash = r.string()?.to_ascii_lowercase();
            let _player = r.string()?;
            let _replay_hash = r.string()?;
            r.take(19)?;
            let mods = r.u32()?;
            let _life_bar = r.string()?;
            let timestamp = r.i64()?;
            if r.i32()? != -1 { bail!("scores.db entry does not contain a local replay marker"); }
            if version >= 20140721 { r.i64()?; }
            else if version >= 20121008 { r.i32()?; }
            if mods & (1 << 23) != 0 { r.take(8)?; }
            if mode == 0 && hash.len() == 32 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                // Convert .NET ticks to Windows FILETIME used in stable replay filenames.
                let filetime = timestamp.checked_sub(504_911_232_000_000_000)
                    .context("scores.db timestamp is out of range")?;
                files.push(format!("{hash}-{filetime}.osr"));
            }
        }
    }
    files.sort();
    files.dedup();
    Ok(files)
}
