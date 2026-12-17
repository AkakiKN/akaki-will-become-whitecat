# osu!Collections map-style bridge

`osu_collections.py` is the supplied classifier, copied without edits. The app
calls its `analisar_estilo_osu` function through `style_cli.py`; it does not
implement another map-style heuristic.

The optional Replay Lab filter calls a map "pure aim" when the script's
`jump_pct + aim_ctrl_pct` is strictly greater than the chosen threshold (60% by
default). It selects every visible replay for qualifying map hashes and leaves
unindexed or unclassified maps out.

The bundled `rust-app/resources/osu-map-style.exe` lets installed app users run
this feature without installing Python. To rebuild that helper from these
sources on a Windows developer machine with PyInstaller installed, run
`.\build.ps1` in PowerShell. `work/pyinstaller` contains only generated build
files and is ignored by Git.
