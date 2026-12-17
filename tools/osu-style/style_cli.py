"""Small JSON bridge to the supplied osu_collections.py map-style analyzer."""

import hashlib
import json
import sys
from pathlib import Path

from osu_collections import analisar_estilo_osu


def main() -> None:
    request = json.loads(sys.stdin.buffer.read())
    paths = request.get("paths", [])
    profiles = {}
    for raw_path in paths:
        path = Path(raw_path)
        try:
            raw = path.read_bytes()
            md5_hash = hashlib.md5(raw).hexdigest()
            result = analisar_estilo_osu(raw, md5_hash)
        except (OSError, ValueError, ArithmeticError, IndexError, KeyError):
            continue
        jump_pct = float(result.get("jump_pct") or 0.0)
        aim_control_pct = float(result.get("aim_ctrl_pct") or 0.0)
        profiles[md5_hash] = {
            "jumpPct": jump_pct,
            "altPct": float(result.get("alt_pct") or 0.0),
            "aimControlPct": aim_control_pct,
            "aimPct": round(jump_pct + aim_control_pct, 1),
            "streamPct": float(result.get("stream_pct") or 0.0),
            "techPct": float(result.get("tech_pct") or 0.0),
            "readingPct": float(result.get("reading_pct") or 0.0),
            "style": result.get("estilo", ""),
            "mode": result.get("mode", "osu"),
        }
    json.dump({"profiles": profiles}, sys.stdout, ensure_ascii=True)


if __name__ == "__main__":
    main()
