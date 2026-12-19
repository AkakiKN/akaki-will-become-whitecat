use crate::{library, store};
use std::sync::Arc;
use tokio::sync::RwLock;

pub struct AppState {
    pub app: tauri::AppHandle,
    save_lock: tokio::sync::Mutex<()>,
    pub settings: RwLock<store::Settings>,
    pub detected_roots: RwLock<library::InstallRoots>,
}

impl AppState {
    pub async fn load(app: tauri::AppHandle) -> anyhow::Result<Arc<Self>> {
        let settings = store::load().await?;
        let roots = Self::resolve_roots(&settings.roots);
        Ok(Arc::new(Self {
            app,
            save_lock: tokio::sync::Mutex::new(()),
            settings: RwLock::new(settings),
            detected_roots: RwLock::new(roots),
        }))
    }

    fn resolve_roots(custom: &store::Roots) -> library::InstallRoots {
        let mut roots = library::detect_roots();
        if !custom.stable_root.is_empty() {
            roots.stable = Some(custom.stable_root.clone().into());
        }
        if !custom.lazer_root.is_empty() {
            roots.lazer = Some(custom.lazer_root.clone().into());
        }
        roots
    }

    pub async fn refresh_roots(&self) {
        let settings = self.settings.read().await;
        *self.detected_roots.write().await = Self::resolve_roots(&settings.roots);
    }

    pub async fn persist(&self) -> anyhow::Result<()> {
        let _guard = self.save_lock.lock().await;
        let settings = self.settings.read().await.clone();
        store::save(&settings).await
    }
}
