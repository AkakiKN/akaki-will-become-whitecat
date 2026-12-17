# Akaki will Become WhiteCat with this

Akaki will Become WhiteCat with this is a Windows replay analysis app for **osu!stable** and **osu!lazer**. Replay and beatmap files are read locally on your PC.

## Start the app

1. Download the latest `Akaki-Will-Become-WhiteCat` installer from [GitHub Releases](https://github.com/AkakiKN/akaki-will-become-whitecat/releases).
2. Run the installer and open **Akaki will Become WhiteCat with this** from the Start menu or desktop.

The installer targets 64-bit Windows 10 and 11. The app includes its runtime and opens in its own window. The installer is unsigned, so Windows may show an unrecognized publisher prompt.

## Build from source

On Windows, install Node.js 22.12 or newer, then run:

```powershell
npm ci
npm run desktop
npm run dist:win
```

The installer is written to `../outputs/whitecat-desktop`. Run `npm test` for the aim tests and `node integration-smoke.js` for the API integration checks.

## Choose replays

- The app looks for stable and lazer data folders automatically. Use **Set stable folder** or **Set lazer folder** if a client is installed somewhere else.
- Select **Both**, **Local scores**, or **Saved exports** and drag the replay-age slider to limit how far back the app searches (up to one year, or any date).
- Check the replays you want, then press **Inspect selected plays**. Checking a replay only selects it; it does not remove it from the list.
- Use the **Import replays** tab to choose specific `.osr` files from anywhere on this PC. Choose the source client when known; unknown imports stay in their own comparison group.
- Imported-player profiles keep each player's recommendation separate. The profile control can delete one player's imported analyses and recommendation data without deleting local replay history.
- The exact beatmap version must be installed in either client for a replay to be analyzed.

## Set your tablet area

Enter the width and height in millimetres for the area you used on the selected plays, or choose a saved area. The app requires an area before inspection so it can group comparable results. `.osr` replay files do not contain tablet-driver area settings, so it cannot discover the historical area automatically.

Select a saved area to delete its preset. Past inspections keep the dimensions recorded for each play.

## How aim analysis works

The app uses cursor frames around each circle's beatmap time. It looks for a low-motion stop followed by movement toward the next circle, or a clear turn point when there is no stationary stop. It compares that landing point with the target along the cursor's approach direction:

- **Overshoot:** the cursor stops beyond the target along its approach.
- **Undershoot:** the cursor stops short of the target.
- **Centered:** the stop is close to the target center.
- **Side miss:** the path did not enter the hit circle and the stop has a meaningful cross-track offset. A side miss can also be an overaim or underaim based on how far the stop went along the approach direction; area-size suggestions use that along-approach component and do not treat sideways error as a size signal.
- **Uncertain:** the replay does not show a clear, continuous landing and departure.

The app checks the cursor path between recorded frames, so a fast path that crosses through the circle is recognized even if the cursor later stops beyond its center. Tap timing and click position do not determine the aim classification. A click can optionally associate a replay press with a circle, but early or late presses do not change the trajectory result. Missed circles can still contribute when their cursor path is present. Repeated lateral bias can show a screen-space pattern, but replay files do not contain the physical tablet rotation angle, so the app cannot calculate a correct angle for you.

The app marks ambiguous paths as uncertain rather than guessing. It does not classify slider, spinner, or hold objects, and stacked circles, large frame gaps, the last circle, and paths without a clear departure can have no measured stop.

## Area suggestions

Local area suggestions use the replays inspected in the current session. A new inspection batch or reload starts a fresh comparison. Suggestions need repeated, comparable plays and a recorded area. Supported mods count, and comparisons between areas use plays with the same mod settings, player, client, and map. A directional trial can use different maps if the player, client, mod settings, and tablet area match. the app offers a fixed 5% trial when the measured stops consistently favor a change.

Reinspect the plays you want to use if they were saved before the current trajectory update. Older analyses remain in the notebook.

## Data and privacy

The local server binds to `127.0.0.1`. Replay and beatmap files are read on this PC and are not uploaded or copied. Area presets, folder overrides, and analysis summaries are stored in `%APPDATA%\OsuAimCoach\settings.json`.
