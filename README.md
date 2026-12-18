# WhiteCat Aim Lab

A Windows desktop app for inspecting osu!stable and osu!lazer replays locally. Replay and beatmap files stay on your PC.

## Build on Windows

Install Rust for the MSVC toolchain, Microsoft C++ Build Tools, and the WebView2 Runtime. From this directory:

```powershell
cargo build --release --manifest-path rust-app/Cargo.toml
```

To create the Windows installer, install the Tauri CLI and run:

```powershell
cargo install tauri-cli --version '^2'
Set-Location rust-app
cargo tauri build
```

The installer is written under `rust-app/target/release/bundle/nsis/`. This source tree does not include a built installer.

## Use the app

- The app detects osu!stable and osu!lazer data folders automatically. Set a folder in the app if a client is installed elsewhere.
- Choose both clients or filter to one, set the replay date range, select plays, then inspect them.
- Use Import replays to inspect chosen `.osr` files. Imported player profiles are kept separate.
- Enter the tablet area used for the selected plays before inspecting. Replay files do not store historical tablet-driver settings.
- In Settings, turn off **Use measured resize percentage** to restore the original fixed 5% area adjustment. Settings also contains folder paths, display size, and comparison strictness.
- Select up to 5,000 replays per inspection batch. Large batches take longer; the replay list shows progress as they are analyzed.

## Analysis notes

Aim analysis uses cursor trajectory around each circle's beatmap time. It estimates the landing/stop along the approach direction and separates that from sideways miss distance. Area suggestions estimate the resize percentage from the cursor's travel and stop distance, and should be treated as experiments rather than guarantees.

The local service binds only to `127.0.0.1:43171`. Replay data is read on this PC and is not uploaded.

## Credits

- ChatGPT tha goat
- Created by [AkakiKN](https://osu.ppy.sh/users/12875343)
- Discord: AkakiKN7
- Vibecoded live on Twitch at [AkakiKN](https://www.twitch.tv/akakikn)
