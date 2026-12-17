use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{env, path::PathBuf};
use tokio::fs;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Roots {
    #[serde(default)]
    pub stable_root: String,
    #[serde(default)]
    pub lazer_root: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub roots: Roots,
    #[serde(default)]
    pub areas: Vec<Value>,
    #[serde(default)]
    pub history: Vec<Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { roots: Roots::default(), areas: Vec::new(), history: Vec::new() }
    }
}

pub fn settings_path() -> PathBuf {
    let base = env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData/Roaming")))
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    base.join("OsuAimCoach").join("settings.json")
}

pub async fn load() -> Result<Settings> {
    let path = settings_path();
    match fs::read(&path).await {
        Ok(data) => {
            let mut value: Settings = serde_json::from_slice(&data)
                .with_context(|| format!("parse settings at {}", path.display()))?;
            if value.history.len() > 5000 {
                value.history = value.history.split_off(value.history.len() - 5000);
            }
            Ok(value)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(error) => Err(error).with_context(|| format!("read settings at {}", path.display())),
    }
}

pub async fn save(settings: &Settings) -> Result<()> {
    let path = settings_path();
    let parent = path.parent().context("settings path has no parent")?;
    fs::create_dir_all(parent).await.with_context(|| format!("create {}", parent.display()))?;
    let temp = path.with_extension("json.tmp");
    let data = serde_json::to_vec(settings).context("serialize settings")?;
    fs::write(&temp, data).await.with_context(|| format!("write {}", temp.display()))?;
    fs::rename(&temp, &path).await.with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}
