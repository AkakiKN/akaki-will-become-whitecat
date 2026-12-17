# Akaki will Become WhiteCat with this

A Windows desktop app for inspecting osu!stable and osu!lazer replays locally. Replay and beatmap files stay on your PC.

## Build on Windows

Install Rust for the MSVC toolchain, Microsoft C++ Build Tools, and the WebView2 Runtime. From this directory:

```powershell
cargo build --release --manifest-path rust-app/Cargo.toml
```

To create the Windows installer, install the Tauri CLI and run:

```powershell
cargo install tauri-cli --version '^2'
cargo tauri build --manifest-path rust-app/Cargo.toml
```

The installer is written under `rust-app/target/release/bundle/nsis/`. This repository branch is a source backup; it does not include a built installer.

## Use the app

- The app detects osu!stable and osu!lazer data folders automatically. Set a folder in the app if a client is installed elsewhere.
- Choose both clients or filter to one, set the replay date range, select plays, then inspect them.
- Use Import replays to inspect chosen `.osr` files. Imported player profiles are kept separate.
- Enter the tablet area used for the selected plays before inspecting. Replay files do not store historical tablet-driver settings.

## Analysis notes

Aim analysis uses cursor trajectory around each circle's beatmap time. It estimates the landing/stop along the approach direction and separates that from sideways miss distance. Tap Flow is a separate view that compares tap timing with cursor position. Suggestions are estimates from recorded replay data, not a guarantee of a better setting.

The local service binds only to `127.0.0.1:43171`. Replay data is read on this PC and is not uploaded.
