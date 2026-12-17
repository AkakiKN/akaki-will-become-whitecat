use crate::{library, store};
use std::sync::Arc;
use tokio::sync::RwLock;

pub struct AppState {
    save_lock: tokio::sync::Mutex<()>,
    pub settings: RwLock<store::Settings>,
    pub detected_roots: RwLock<library::InstallRoots>,
}

impl AppState {
    pub async fn load() -> anyhow::Result<Arc<Self>> {
        let settings = store::load().await?;
        let mut roots = library::detect_roots();
        if !settings.roots.stable_root.is_empty() {
            roots.stable = Some(settings.roots.stable_root.clone().into());
        }
        if !settings.roots.lazer_root.is_empty() {
            roots.lazer = Some(settings.roots.lazer_root.clone().into());
        }
        Ok(Arc::new(Self {
            save_lock: tokio::sync::Mutex::new(()),
            settings: RwLock::new(settings),
            detected_roots: RwLock::new(roots),
        }))
    }

    pub async fn persist(&self) -> anyhow::Result<()> {
        let _guard = self.save_lock.lock().await;
        let settings = self.settings.read().await.clone();
        store::save(&settings).await
    }
}
