#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod api;
mod approach;
mod library;
mod legacy_area;
mod parser;
mod recommendation;
mod review;
mod straightness;
mod scores_db;
mod store;
mod state;
mod trajectory;

use std::{
    net::{SocketAddr, TcpStream},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const PORT: u16 = 43171;
const HOST: &str = "127.0.0.1";

#[tauri::command]
async fn choose_folder(client: String, current: String) -> Option<String> {
    if client != "stable" && client != "lazer" {
        return None;
    }
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title(format!("Choose the osu!{client} data folder"));
    if !current.trim().is_empty() {
        dialog = dialog.set_directory(current);
    }
    dialog
        .pick_folder()
        .await
        .map(|folder| folder.path().to_string_lossy().into_owned())
}

#[tauri::command]
fn open_credit_link(link: &str) -> Result<(), String> {
    let url = match link {
        "osu" => "https://osu.ppy.sh/users/12875343",
        "twitch" => "https://www.twitch.tv/akakikn",
        _ => return Err("Unknown credits link".to_owned()),
    };
    std::process::Command::new("explorer.exe")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn main() {
    tauri::Builder::default()
        .manage(activity::ActivityLock::default())
        .invoke_handler(tauri::generate_handler![
            choose_folder, open_credit_link, activity::activity_record, activity::activity_summary,
            activity::activity_set_paused, activity::activity_clear,
            activity::activity_straightness, activity::activity_review_next, activity::activity_annotate, activity::activity_undo_annotation
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();
            if let Ok(helper) = app.path().resolve("resources/osu-map-style.exe", tauri::path::BaseDirectory::Resource) {
                std::env::set_var("OSU_MAP_STYLE_HELPER", helper);
            }
            let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
            thread::Builder::new()
                .name("whitecat-local-service".into())
                .spawn(move || {
                    let runtime = match tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(runtime) => runtime,
                        Err(error) => {
                            let _ = ready_tx.send(Err(format!("Could not start Rust runtime: {error}")));
                            return;
                        }
                    };
                    runtime.block_on(async move {
                        let listener = match api::bind_listener().await {
                            Ok(listener) => listener,
                            Err(error) => {
                                let _ = ready_tx.send(Err(format!(
                                    "Could not open the local replay service on {HOST}:{PORT}: {error}"
                                )));
                                return;
                            }
                        };
                        let _ = ready_tx.send(Ok(()));
                        if let Err(error) = api::serve(listener, app_handle).await {
                            eprintln!("Local replay service stopped: {error:#}");
                        }
                    });
                })?;

            match ready_rx.recv_timeout(Duration::from_secs(15)) {
                Ok(Ok(())) => {}
                Ok(Err(message)) => {
                    rfd::MessageDialog::new()
                        .set_title("WhiteCat Aim Lab")
                        .set_description(&message)
                        .set_level(rfd::MessageLevel::Error)
                        .show();
                    app.handle().exit(1);
                    return Ok(());
                }
                Err(error) => {
                    rfd::MessageDialog::new()
                        .set_title("WhiteCat Aim Lab")
                        .set_description(format!("Rust replay service did not start: {error}"))
                        .set_level(rfd::MessageLevel::Error)
                        .show();
                    app.handle().exit(1);
                    return Ok(());
                }
            }

            let deadline = Instant::now() + Duration::from_secs(5);
            let address = SocketAddr::from(([127, 0, 0, 1], PORT));
            let mut service_ready = false;
            while Instant::now() < deadline {
                if TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_ok() {
                    service_ready = true;
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            if !service_ready {
                rfd::MessageDialog::new()
                    .set_title("WhiteCat Aim Lab")
                    .set_description("The local service bound to 127.0.0.1:43171 but did not accept a connection. The app will close.")
                    .set_level(rfd::MessageLevel::Error)
                    .show();
                app.handle().exit(1);
                return Ok(());
            }
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("WhiteCat Aim Lab")
            .inner_size(1400.0, 900.0)
            .min_inner_size(720.0, 540.0)
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running WhiteCat Aim Lab");
}

