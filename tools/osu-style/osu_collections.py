import concurrent.futures
import hashlib
import http.client
import http.cookiejar
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk
try:
    import rosu_pp_py  # type: ignore
except Exception:
    rosu_pp_py = None

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json",
}

CONFIG_PATH = Path.home() / ".osu_collections_config.json"
SONGS_CACHE_PATH = Path.home() / ".osu_songs_md5_cache.json"

MODOS_MAP = {
    "0": "osu",
    "1": "taiko",
    "2": "fruits",
    "3": "mania",
    "osu": "osu",
    "std": "osu",
    "standard": "osu",
    "taiko": "taiko",
    "fruits": "fruits",
    "catch": "fruits",
    "ctb": "fruits",
    "mania": "mania",
}

STYLE_METRIC_LABELS = {
    "jump_pct": "Jump %",
    "alt_pct": "Alt %",
    "aim_ctrl_pct": "Aim Control %",
    "stream_pct": "Stream %",
    "tech_pct": "Tech %",
    "reading_pct": "Reading %",
}
LABEL_TO_METRIC = {v: k for k, v in STYLE_METRIC_LABELS.items()}


class BuscaCanceladaError(Exception):
    pass


class AdaptiveScrollFrame(ttk.Frame):
    """
    Container com scroll vertical automático:
    - Quando a janela é maior que o conteúdo mínimo, estica `inner` para preencher 100% da altura.
    - Quando a janela fica menor que o conteúdo mínimo, ativa o scroll sem esconder nada.
    """

    def __init__(self, parent):
        super().__init__(parent)
        self.grid_rowconfigure(0, weight=1)
        self.grid_columnconfigure(0, weight=1)

        self.canvas = tk.Canvas(self, highlightthickness=0, borderwidth=0)
        self.vbar = ttk.Scrollbar(self, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=self.vbar.set)

        self.canvas.grid(row=0, column=0, sticky="nsew")
        self.vbar.grid(row=0, column=1, sticky="ns")

        self.inner = ttk.Frame(self.canvas)
        self._win_id = self.canvas.create_window((0, 0), window=self.inner, anchor="nw")
        self._last_size = (0, 0)

        self.canvas.bind("<Configure>", self._ajustar_viewport)
        self.inner.bind("<Configure>", self._ajustar_scrollregion)
        self.canvas.bind("<Enter>", lambda _e: self._ativar_scroll_mouse(True))
        self.canvas.bind("<Leave>", lambda _e: self._ativar_scroll_mouse(False))

    def _ajustar_viewport(self, event=None):
        cw = self.canvas.winfo_width()
        ch = self.canvas.winfo_height()
        if cw <= 1 or ch <= 1:
            return
        req_h = self.inner.winfo_reqheight()
        target_h = ch if ch > req_h else req_h
        novo = (cw, target_h)
        if novo != self._last_size:
            self._last_size = novo
            self.canvas.itemconfigure(self._win_id, width=cw, height=target_h)
        self.canvas.configure(scrollregion=(0, 0, cw, target_h))

    def _ajustar_scrollregion(self, _event=None):
        cw = self.canvas.winfo_width()
        ch = self.canvas.winfo_height()
        if cw <= 1 or ch <= 1:
            return
        req_h = self.inner.winfo_reqheight()
        target_h = ch if ch > req_h else req_h
        if (cw, target_h) != self._last_size:
            self._last_size = (cw, target_h)
            self.canvas.itemconfigure(self._win_id, width=cw, height=target_h)
        self.canvas.configure(scrollregion=(0, 0, cw, target_h))

    def _ativar_scroll_mouse(self, ativo: bool):
        if ativo:
            self.canvas.bind_all("<MouseWheel>", self._ao_rolar_mouse)
            self.canvas.bind_all("<Button-4>", self._ao_rolar_mouse)
            self.canvas.bind_all("<Button-5>", self._ao_rolar_mouse)
        else:
            self.canvas.unbind_all("<MouseWheel>")
            self.canvas.unbind_all("<Button-4>")
            self.canvas.unbind_all("<Button-5>")

    def _widget_tem_scroll_proprio(self, widget) -> bool:
        w = widget
        while w is not None:
            if isinstance(w, (ttk.Treeview, tk.Listbox, tk.Text)):
                return True
            w = getattr(w, "master", None)
        return False

    def _ao_rolar_mouse(self, event):
        if self._widget_tem_scroll_proprio(event.widget):
            return
        req_h = self.inner.winfo_reqheight()
        ch = self.canvas.winfo_height()
        if req_h <= ch:
            return
        if getattr(event, "num", None) == 4:
            self.canvas.yview_scroll(-3, "units")
        elif getattr(event, "num", None) == 5:
            self.canvas.yview_scroll(3, "units")
        elif getattr(event, "delta", 0):
            passo = -1 if event.delta > 0 else 1
            self.canvas.yview_scroll(passo * 3, "units")


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Remove Cookie/Referer ao redirecionar do osu.ppy.sh para o host do CDN (bm*.ppy.sh)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is not None:
            orig_host = urllib.parse.urlparse(req.full_url).netloc.lower()
            new_host = urllib.parse.urlparse(newurl).netloc.lower()
            if orig_host != new_host:
                new_req.remove_header("Cookie")
                new_req.remove_header("Referer")
        return new_req


_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


class _KeepAliveJsonClient:
    """Reutiliza a mesma conexão HTTPS (Keep-Alive) para acelerar paginação."""

    def __init__(self, host: str, timeout: int = 15):
        self.host = host
        self.timeout = timeout
        self.conn: http.client.HTTPSConnection | None = None

    def close(self):
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None

    def get_json(self, path_and_query: str) -> dict | list:
        for tentativa in range(2):
            if self.conn is None:
                self.conn = http.client.HTTPSConnection(self.host, timeout=self.timeout)
            try:
                self.conn.request(
                    "GET",
                    path_and_query,
                    headers={
                        "User-Agent": HEADERS["User-Agent"],
                        "Accept": "application/json",
                        "Connection": "keep-alive",
                    },
                )
                resp = self.conn.getresponse()
                raw = resp.read()

                if resp.status in (301, 302, 303, 307, 308):
                    loc = resp.getheader("Location")
                    if loc:
                        full_loc = urllib.parse.urljoin(f"https://{self.host}{path_and_query}", loc)
                        return _http_get_json(full_loc, timeout=self.timeout)

                if resp.status >= 400:
                    raise urllib.error.HTTPError(
                        f"https://{self.host}{path_and_query}",
                        resp.status,
                        resp.reason,
                        resp.headers,
                        None,
                    )
                return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError:
                raise
            except Exception:
                self.close()
                if tentativa == 1:
                    raise
        raise RuntimeError("Falha inesperada na conexão Keep-Alive")


def carregar_config() -> dict:
    try:
        if CONFIG_PATH.exists():
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def salvar_config(cfg: dict) -> None:
    try:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        if os.name == "posix":
            os.chmod(CONFIG_PATH, 0o600)
    except Exception:
        pass


def normalizar_cookie_osu(raw: str) -> str:
    texto = raw.strip()
    if not texto:
        return ""
    if texto.lower().startswith("cookie:"):
        texto = texto[7:].strip()
    if "osu_session=" in texto:
        return texto
    return f"osu_session={texto}"


def _parse_float_filtro(texto: str) -> float | None:
    s = texto.strip().replace(",", ".")
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _parse_duracao_filtro(texto: str) -> float | None:
    s = texto.strip().replace(",", ".")
    if not s:
        return None
    if ":" in s:
        partes = s.split(":")
        try:
            if len(partes) == 2:
                return int(partes[0]) * 60 + float(partes[1])
            if len(partes) == 3:
                return int(partes[0]) * 3600 + int(partes[1]) * 60 + float(partes[2])
        except ValueError:
            return None
    try:
        return float(s)
    except ValueError:
        return None


def _formatar_duracao(seg: int | float | None) -> str:
    if seg is None:
        return "-"
    total = max(0, int(round(seg)))
    mins, secs = divmod(total, 60)
    return f"{mins}:{secs:02d}"


def _formatar_num(val: float | None, casas: int = 1) -> str:
    if val is None:
        return "-"
    if casas == 0:
        return str(int(round(val)))
    return f"{val:.{casas}f}"


def _item_passa_filtro(item: dict, filtros: dict) -> bool:
    texto = filtros.get("texto", "")
    if texto:
        diff_exibicao = item.get("diff") or "Diff (sem metadados)"
        set_exibicao = str(item["set_id"]) if item.get("set_id") else "-"
        busca = f"{set_exibicao} {item['titulo']} {diff_exibicao} {item.get('mode') or ''}".lower()
        if texto not in busca:
            return False

    modo = filtros.get("modo", "Todos")
    if modo and modo != "Todos":
        if (item.get("mode") or "").lower() != modo.lower():
            return False

    for campo, chave_min, chave_max in (
        ("sr", "sr_min", "sr_max"),
        ("ar", "ar_min", "ar_max"),
        ("bpm", "bpm_min", "bpm_max"),
        ("cs", "cs_min", "cs_max"),
        ("od", "od_min", "od_max"),
        ("length", "len_min", "len_max"),
    ):
        vmin = filtros.get(chave_min)
        vmax = filtros.get(chave_max)
        if vmin is not None or vmax is not None:
            val = item.get(campo)
            if val is None:
                return False
            if vmin is not None and val < vmin:
                return False
            if vmax is not None and val > vmax:
                return False

    return True


# =====================================================================
# Analisador de Estilo de Beatmap (.osu -> Jump / Alt / Aim Control / Stream / Tech / Reading)
# =====================================================================

def _carregar_songs_cache(songs_dir: Path) -> dict:
    key_dir = str(songs_dir.resolve())
    try:
        if SONGS_CACHE_PATH.exists():
            data = json.loads(SONGS_CACHE_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("songs_dir") == key_dir and isinstance(data.get("files"), dict):
                return data
    except Exception:
        pass
    return {"songs_dir": key_dir, "files": {}}


def _salvar_songs_cache(cache: dict) -> None:
    try:
        SONGS_CACHE_PATH.write_text(json.dumps(cache), encoding="utf-8")
    except Exception:
        pass


def mapear_hashes_para_arquivos(
    songs_dir: Path,
    target_hashes: set[str],
    status_cb=None,
    cancel_event: threading.Event | None = None,
) -> dict[str, tuple[Path, str | None]]:
    resultado: dict[str, tuple[Path, str | None]] = {}
    if not songs_dir.exists() or not target_hashes:
        return resultado

    target_lower = {h.lower() for h in target_hashes}
    cache = _carregar_songs_cache(songs_dir)
    cache_files: dict = cache["files"]
    novo_cache_files: dict = {}

    if status_cb:
        status_cb("Verificando cache local de Songs/...")

    itens_para_hash: list[tuple[str, Path, bool, int, int]] = []
    with os.scandir(songs_dir) as it:
        for entry in it:
            if cancel_event and cancel_event.is_set():
                raise BuscaCanceladaError()
            try:
                if entry.is_dir():
                    with os.scandir(entry.path) as sub_it:
                        for sub in sub_it:
                            if sub.is_file() and sub.name.lower().endswith(".osu"):
                                st = sub.stat()
                                rel = f"{entry.name}/{sub.name}"
                                cached = cache_files.get(rel)
                                if cached and cached.get("mtime_ns") == st.st_mtime_ns and cached.get("size") == st.st_size:
                                    novo_cache_files[rel] = cached
                                    for h in cached.get("hashes", {}):
                                        if h in target_lower:
                                            resultado[h] = (Path(sub.path), None)
                                else:
                                    itens_para_hash.append((rel, Path(sub.path), False, st.st_mtime_ns, st.st_size))
                elif entry.is_file() and entry.name.lower().endswith(".osz"):
                    st = entry.stat()
                    rel = entry.name
                    cached = cache_files.get(rel)
                    if cached and cached.get("mtime_ns") == st.st_mtime_ns and cached.get("size") == st.st_size:
                        novo_cache_files[rel] = cached
                        for h, inner in cached.get("hashes", {}).items():
                            if h in target_lower:
                                resultado[h] = (Path(entry.path), inner)
                    else:
                        itens_para_hash.append((rel, Path(entry.path), True, st.st_mtime_ns, st.st_size))
            except Exception:
                continue

    if len(resultado) == len(target_lower) and not itens_para_hash:
        return resultado

    if itens_para_hash:
        total = len(itens_para_hash)
        feitos = 0

        def calcular_entry(item):
            rel, path_obj, is_osz, mtime_ns, size = item
            hashes_dict: dict[str, str | None] = {}
            if is_osz:
                try:
                    with zipfile.ZipFile(path_obj, "r") as zf:
                        for nome_interno in zf.namelist():
                            if nome_interno.lower().endswith(".osu"):
                                h = hashlib.md5(zf.read(nome_interno)).hexdigest().lower()
                                hashes_dict[h] = nome_interno
                except Exception:
                    pass
            else:
                try:
                    h = hashlib.md5(path_obj.read_bytes()).hexdigest().lower()
                    hashes_dict[h] = None
                except Exception:
                    pass
            return rel, path_obj, mtime_ns, size, hashes_dict

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(calcular_entry, it) for it in itens_para_hash]
            for fut in concurrent.futures.as_completed(futs):
                if cancel_event and cancel_event.is_set():
                    for p in futs:
                        p.cancel()
                    raise BuscaCanceladaError()
                feitos += 1
                if status_cb and (feitos == 1 or feitos % 50 == 0 or feitos == total):
                    status_cb(f"Indexando mapas novos/alterados em Songs/ ({feitos}/{total})...")
                rel, path_obj, mtime_ns, size, hashes_dict = fut.result()
                novo_cache_files[rel] = {
                    "mtime_ns": mtime_ns,
                    "size": size,
                    "hashes": hashes_dict,
                }
                for h, inner in hashes_dict.items():
                    if h in target_lower:
                        resultado[h] = (path_obj, inner)

    cache["files"] = novo_cache_files
    _salvar_songs_cache(cache)
    return resultado


def ler_bytes_beatmap(path_obj: Path, inner_name: str | None) -> bytes:
    if inner_name is None:
        return path_obj.read_bytes()
    with zipfile.ZipFile(path_obj, "r") as zf:
        return zf.read(inner_name)


def _ponto_em_polyline(poly: list[tuple[float, float]], target_len: float) -> tuple[float, float]:
    if not poly:
        return (0.0, 0.0)
    if len(poly) == 1 or target_len <= 0.0:
        return poly[0]

    acum = 0.0
    for k in range(1, len(poly)):
        x0, y0 = poly[k - 1]
        x1, y1 = poly[k]
        seg_len = math.hypot(x1 - x0, y1 - y0)
        if seg_len <= 1e-6:
            continue
        if acum + seg_len >= target_len:
            t = (target_len - acum) / seg_len
            return (x0 + t * (x1 - x0), y0 + t * (y1 - y0))
        acum += seg_len

    # Extrapola suavemente no último segmento se pixel_len passar um pouco
    for k in range(len(poly) - 1, 0, -1):
        x0, y0 = poly[k - 1]
        x1, y1 = poly[k]
        seg_len = math.hypot(x1 - x0, y1 - y0)
        if seg_len > 1e-6:
            extra = target_len - acum
            return (x1 + (x1 - x0) / seg_len * extra, y1 + (y1 - y0) / seg_len * extra)
    return poly[-1]


def _eval_bezier_seg(pts: list[tuple[float, float]], steps: int) -> list[tuple[float, float]]:
    n = len(pts)
    if n <= 2 or n > 30:
        return pts
    out: list[tuple[float, float]] = []
    for s in range(steps + 1):
        t = s / steps
        work = list(pts)
        for r in range(1, n):
            for i in range(n - r):
                work[i] = (
                    work[i][0] + (work[i + 1][0] - work[i][0]) * t,
                    work[i][1] + (work[i + 1][1] - work[i][1]) * t,
                )
        out.append(work[0])
    return out


def _avaliar_slider_osu(
    x0: float,
    y0: float,
    curve_str: str,
    slides: int,
    pixel_len: float,
) -> tuple[float, float, int, float]:
    """
    Calcula (exit_x, exit_y, red_anchors, tortuosity) do slider usando o tipo de curva (L, B, P, C)
    e pixelLength real.
    """
    tokens = curve_str.split("|")
    ctype = tokens[0].strip().upper() if tokens else "L"
    pts: list[tuple[float, float]] = [(x0, y0)]
    for tok in tokens[1:]:
        if ":" in tok:
            try:
                ax, ay = tok.split(":", 1)
                pts.append((float(ax), float(ay)))
            except ValueError:
                pass

    if len(pts) < 2 or pixel_len <= 0.0:
        return x0, y0, 0, 1.0

    red_anchors = 0
    end1_x, end1_y = pts[-1]

    if ctype == "P" and len(pts) == 3:
        ax, ay = pts[0]
        bx, by = pts[1]
        cx, cy = pts[2]
        d = 2.0 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
        if abs(d) >= 1e-3:
            a2 = ax * ax + ay * ay
            b2 = bx * bx + by * by
            c2 = cx * cx + cy * cy
            ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d
            uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d
            radius = math.hypot(ax - ux, ay - uy)
            if 1.0 <= radius <= 10000.0:
                ta = math.atan2(ay - uy, ax - ux)
                cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
                sign = 1.0 if cross > 0.0 else -1.0
                ang = ta + sign * (pixel_len / radius)
                end1_x = ux + radius * math.cos(ang)
                end1_y = uy + radius * math.sin(ang)
                direct = max(10.0, math.hypot(end1_x - x0, end1_y - y0))
                tortuosity = min(5.0, pixel_len / direct)
                exit_x, exit_y = (end1_x, end1_y) if (slides % 2 == 1) else (x0, y0)
                return exit_x, exit_y, 0, tortuosity

    if ctype == "B":
        # Divide em sub-segmentos de Bezier nos pontos repetidos (red anchors)
        sub_segs: list[list[tuple[float, float]]] = []
        atual: list[tuple[float, float]] = [pts[0]]
        for k in range(1, len(pts)):
            if math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]) < 1e-3:
                red_anchors += 1
                if len(atual) >= 2:
                    sub_segs.append(atual)
                atual = [pts[k]]
            else:
                atual.append(pts[k])
        if len(atual) >= 2:
            sub_segs.append(atual)

        poly: list[tuple[float, float]] = []
        for seg in sub_segs:
            approx = sum(math.hypot(seg[j][0] - seg[j - 1][0], seg[j][1] - seg[j - 1][1]) for j in range(1, len(seg)))
            steps = min(20, max(6, int(approx / 14.0)))
            amostrados = _eval_bezier_seg(seg, steps)
            if poly:
                poly.extend(amostrados[1:])
            else:
                poly.extend(amostrados)

        if len(poly) >= 2:
            end1_x, end1_y = _ponto_em_polyline(poly, pixel_len)
    else:
        # Linear (L) ou fallback
        end1_x, end1_y = _ponto_em_polyline(pts, pixel_len)

    direct = max(10.0, math.hypot(end1_x - x0, end1_y - y0))
    tortuosity = min(5.0, pixel_len / direct)
    exit_x, exit_y = (end1_x, end1_y) if (slides % 2 == 1) else (x0, y0)
    return exit_x, exit_y, red_anchors, tortuosity


def _bucket_snap(ratio: float) -> str:
    if ratio < 0.31:
        return "1/4"
    if ratio < 0.40:
        return "1/3"
    if ratio <= 0.66:
        return "1/2"
    if ratio < 0.88:
        return "3/4"
    if ratio <= 1.25:
        return "1/1"
    return "outro"


def _calcular_rosu_attrs(raw_bytes: bytes) -> dict | None:
    if rosu_pp_py is None:
        return None
    try:
        if hasattr(rosu_pp_py, "Beatmap") and hasattr(rosu_pp_py, "Difficulty"):
            bmap = rosu_pp_py.Beatmap(bytes=raw_bytes)
            if hasattr(bmap, "is_suspicious") and bmap.is_suspicious():
                return None
            attrs = rosu_pp_py.Difficulty().calculate(bmap)
        elif hasattr(rosu_pp_py, "Calculator"):
            calc = rosu_pp_py.Calculator(bytes=raw_bytes)
            attrs = calc.difficulty()
        else:
            return None

        stars = getattr(attrs, "stars", None)
        if stars is None:
            return None
        aim = getattr(attrs, "aim", None)
        speed = getattr(attrs, "speed", None)
        sf = getattr(attrs, "slider_factor", None)
        return {
            "stars": float(stars),
            "aim": float(aim) if aim is not None else None,
            "speed": float(speed) if speed is not None else None,
            "slider_factor": float(sf) if sf is not None else None,
        }
    except Exception:
        return None


# def analisar_estilo_osu(raw_bytes: bytes, md5_hash: str) -> dict:
#     """
#     Analisa [General], [Difficulty], [TimingPoints] e [HitObjects] com:
#     1) Geometria exata e duração real dos sliders (L/B/P, pixelLength, red anchors, SV)
#     2) Entropia de snap em janela deslizante (Tech / Finger Control)
#     3) StackLeniency para não confundir stacks com Reading overlaps
#     4) Janela de consistência de fluxo vs Aim Control + ponderação por strain
#     5) Fusão opcional com atributos oficiais do rosu-pp-py (Rust) quando instalado
#     """
#     texto = raw_bytes.decode("utf-8", errors="ignore")
#     secao = ""
#
#     mode_num = 0
#     stack_leniency = 0.7
#     artist = ""
#     title = ""
#     version = ""
#     cs = 4.0
#     ar: float | None = None
#     od_fallback = 5.0
#     slider_multiplier = 1.4
#
#     raw_tps: list[tuple[float, int, float]] = []
#     # (x, y, t, obj_type, exit_x, exit_y, slides, pixel_len, red_anchors, tortuosity)
#     raw_objects: list[tuple[float, float, float, int, str, int, float]] = []
#
#     for linha in texto.splitlines():
#         s = linha.strip()
#         if not s or s.startswith("//"):
#             continue
#         if s.startswith("[") and s.endswith("]"):
#             secao = s.lower()
#             continue
#
#         if secao == "[general]" and ":" in s:
#             k, v = s.split(":", 1)
#             kl = k.strip().lower()
#             if kl == "mode":
#                 try:
#                     mode_num = int(v.strip())
#                 except ValueError:
#                     pass
#             elif kl == "stackleniency":
#                 try:
#                     stack_leniency = max(0.0, min(1.0, float(v.strip())))
#                 except ValueError:
#                     pass
#         elif secao == "[metadata]" and ":" in s:
#             k, v = s.split(":", 1)
#             kl = k.strip().lower()
#             vv = v.strip()
#             if kl == "artist":
#                 artist = vv
#             elif kl == "title":
#                 title = vv
#             elif kl == "version":
#                 version = vv
#         elif secao == "[difficulty]" and ":" in s:
#             k, v = s.split(":", 1)
#             kl = k.strip().lower()
#             try:
#                 val = float(v.strip())
#                 if kl == "circlesize":
#                     cs = val
#                 elif kl == "approachrate":
#                     ar = val
#                 elif kl == "overalldifficulty":
#                     od_fallback = val
#                 elif kl == "slidermultiplier":
#                     slider_multiplier = max(0.1, min(10.0, val))
#             except ValueError:
#                 pass
#         elif secao == "[timingpoints]" and "," in s:
#             parts = s.split(",")
#             if len(parts) >= 2:
#                 try:
#                     tp_time = float(parts[0])
#                     beat_len = float(parts[1])
#                     uninherited = int(float(parts[6])) if len(parts) > 6 else (1 if beat_len > 0 else 0)
#                     if uninherited == 1 and beat_len > 0:
#                         raw_tps.append((tp_time, 0, max(40.0, min(2500.0, beat_len))))
#                     elif uninherited == 0 and beat_len < 0:
#                         sv_mult = max(0.1, min(10.0, -100.0 / beat_len))
#                         raw_tps.append((tp_time, 1, sv_mult))
#                 except ValueError:
#                     pass
#         elif secao == "[hitobjects]" and "," in s:
#             parts = s.split(",")
#             if len(parts) >= 4:
#                 try:
#                     x = float(parts[0])
#                     y = float(parts[1])
#                     t = float(parts[2])
#                     obj_type = int(parts[3])
#                     if obj_type & 8:
#                         continue
#                     curve_str = parts[5] if ((obj_type & 2) and len(parts) >= 6) else ""
#                     slides = 1
#                     pixel_len = 0.0
#                     if obj_type & 2:
#                         if len(parts) >= 7:
#                             try:
#                                 slides = max(1, int(parts[6]))
#                             except ValueError:
#                                 slides = 1
#                         if len(parts) >= 8:
#                             try:
#                                 pixel_len = max(0.0, float(parts[7]))
#                             except ValueError:
#                                 pixel_len = 0.0
#                     raw_objects.append((x, y, t, obj_type, curve_str, slides, pixel_len))
#                 except ValueError:
#                     pass
#
#     rosu_attrs = _calcular_rosu_attrs(raw_bytes)
#     sr_rosu = round(rosu_attrs["stars"], 2) if rosu_attrs else None
#
#     ar_val = ar if ar is not None else od_fallback
#     titulo = f"{artist} - {title}" if (artist and title) else (title or md5_hash[:10])
#     diff_nome = version or "Diff"
#
#     if mode_num != 0:
#         modo_str = MODOS_MAP.get(str(mode_num), f"Mode {mode_num}")
#         return {
#             "md5": md5_hash,
#             "titulo": titulo,
#             "diff": diff_nome,
#             "mode": modo_str,
#             "sr": sr_rosu,
#             "ar": round(ar_val, 1),
#             "estilo": f"Não-std ({modo_str})",
#             "jump_pct": 0.0,
#             "alt_pct": 0.0,
#             "aim_ctrl_pct": 0.0,
#             "stream_pct": 0.0,
#             "tech_pct": 0.0,
#             "reading_pct": 0.0,
#             "max_stream": 0,
#             "bpm": None,
#         }
#
#     raw_tps.sort(key=lambda x: (x[0], x[1]))
#     red_tps = [(t, v) for t, kind, v in raw_tps if kind == 0]
#     if not red_tps:
#         red_tps = [(0.0, 333.33)]
#
#     bpm_main = round(60000.0 / red_tps[0][1], 1)
#
#     sv_timeline: list[tuple[float, float]] = []
#     for tp_t, kind, val in raw_tps:
#         if kind == 0:
#             sv_timeline.append((tp_t, 1.0))
#         else:
#             sv_timeline.append((tp_t, val))
#     if not sv_timeline:
#         sv_timeline = [(0.0, 1.0)]
#
#     if len(raw_objects) < 8:
#         return {
#             "md5": md5_hash,
#             "titulo": titulo,
#             "diff": diff_nome,
#             "mode": "osu",
#             "sr": sr_rosu,
#             "ar": round(ar_val, 1),
#             "estilo": "Curto/Sem notas",
#             "jump_pct": 0.0,
#             "alt_pct": 0.0,
#             "aim_ctrl_pct": 0.0,
#             "stream_pct": 0.0,
#             "tech_pct": 0.0,
#             "reading_pct": 0.0,
#             "max_stream": 0,
#             "bpm": bpm_main,
#         }
#
#     raw_objects.sort(key=lambda ho: ho[2])
#
#     # Calcula geometria real dos sliders
#     hit_objects: list[tuple[float, float, float, int, float, float, int, float, int, float]] = []
#     for x, y, t, obj_type, curve_str, slides, pixel_len in raw_objects:
#         if (obj_type & 2) and curve_str:
#             ex, ey, red_anc, tort = _avaliar_slider_osu(x, y, curve_str, slides, pixel_len)
#         else:
#             ex, ey, red_anc, tort = x, y, 0, 1.0
#         hit_objects.append((x, y, t, obj_type, ex, ey, slides, pixel_len, red_anc, tort))
#
#     r_cs = max(12.0, 54.4 - 4.48 * cs)
#
#     if ar_val < 5.0:
#         preempt_ms = 1200.0 + 600.0 * (5.0 - ar_val) / 5.0
#     else:
#         preempt_ms = 1200.0 - 750.0 * (ar_val - 5.0) / 5.0
#     preempt_ms = max(300.0, min(1800.0, preempt_ms))
#     ar_low_factor = min(1.0, max(0.0, (8.7 - ar_val) / 2.2))
#     stack_time_thresh = preempt_ms * stack_leniency
#
#     red_idx = 0
#     red_len = len(red_tps)
#     sv_idx = 0
#     sv_len = len(sv_timeline)
#
#     def beat_len_em(t_ms: float) -> float:
#         nonlocal red_idx
#         while red_idx + 1 < red_len and red_tps[red_idx + 1][0] <= t_ms + 1.0:
#             red_idx += 1
#         while red_idx > 0 and red_tps[red_idx][0] > t_ms + 1.0:
#             red_idx -= 1
#         return red_tps[red_idx][1]
#
#     def sv_em(t_ms: float) -> float:
#         nonlocal sv_idx
#         while sv_idx + 1 < sv_len and sv_timeline[sv_idx + 1][0] <= t_ms + 1.0:
#             sv_idx += 1
#         while sv_idx > 0 and sv_timeline[sv_idx][0] > t_ms + 1.0:
#             sv_idx -= 1
#         return sv_timeline[sv_idx][1]
#
#     transicoes: list[dict] = []
#     prev_norm_dist: float | None = None
#     prev_ratio_aim: float | None = None
#     prev_sv: float | None = None
#     prev_dx = 0.0
#     prev_dy = 0.0
#     tem_vec_prev = False
#     vis_start = 0
#     had_break = False
#
#     for i in range(1, len(hit_objects)):
#         x0, y0, t0, type0, ex0, ey0, slides0, plen0, red0, tort0 = hit_objects[i - 1]
#         x1, y1, t1, type1, _ex1, _ey1, _slides1, _plen1, _red1, _tort1 = hit_objects[i]
#
#         limite_vis = t1 - preempt_ms
#         while vis_start < i and hit_objects[vis_start][2] < limite_vis:
#             vis_start += 1
#         visible_count = i - vis_start
#
#         dt_tap = t1 - t0
#         if dt_tap <= 10.0:
#             prev_norm_dist = None
#             prev_ratio_aim = None
#             tem_vec_prev = False
#             had_break = True
#             continue
#
#         bl0 = beat_len_em(t0)
#         sv0 = sv_em(t0)
#
#         if (type0 & 2) and plen0 > 0.0:
#             slider_dur0 = (plen0 / (slider_multiplier * 100.0 * sv0)) * bl0 * slides0
#             slider_dur0 = max(0.0, min(30000.0, slider_dur0))
#         else:
#             slider_dur0 = 0.0
#
#         t_exit0 = t0 + slider_dur0
#         dt_aim_raw = t1 - t_exit0 if (type0 & 2) else dt_tap
#         is_2b_overlap = bool((type0 & 2) and dt_aim_raw <= 5.0)
#         dt_aim = max(12.0, dt_aim_raw)
#
#         ratio_tap = dt_tap / bl0
#         ratio_aim = dt_aim / bl0
#         is_held_slider = bool((type0 & 2) and slider_dur0 >= 0.35 * bl0)
#
#         if ratio_aim > 2.2 and ratio_tap > 2.2:
#             prev_norm_dist = None
#             prev_ratio_aim = None
#             tem_vec_prev = False
#             had_break = True
#             continue
#
#         dx = x1 - ex0
#         dy = y1 - ey0
#         dist = math.hypot(dx, dy)
#         norm_dist = dist / r_cs
#
#         angle_deg = 90.0
#         if tem_vec_prev and dist > 1e-3 and math.hypot(prev_dx, prev_dy) > 1e-3:
#             dot = prev_dx * dx + prev_dy * dy
#             denom = math.hypot(prev_dx, prev_dy) * dist
#             cos_a = max(-1.0, min(1.0, dot / denom))
#             angle_deg = math.degrees(math.acos(cos_a))
#
#         is_slider_pair = bool((type0 & 2) or (type1 & 2))
#         spacing_change = abs(norm_dist - prev_norm_dist) if prev_norm_dist is not None else 0.0
#         snap_bucket = _bucket_snap(ratio_aim)
#         snap_switch = (prev_ratio_aim is not None) and (abs(ratio_aim - prev_ratio_aim) >= 0.14)
#
#         # Complexidade de slider (cantos vivos / curva tortuosa / velocidade da bolinha)
#         slider_tech_score = 0.0
#         if (type0 & 2) and slider_dur0 > 25.0:
#             slider_px_sec = (plen0 * slides0) / (slider_dur0 / 1000.0)
#             if red0 >= 1 or tort0 >= 1.55:
#                 slider_tech_score += 0.55 if slider_px_sec >= 420.0 else 0.30
#             elif slider_px_sec >= 650.0 and tort0 >= 1.25:
#                 slider_tech_score += 0.35
#
#         # Peso por strain/intensidade
#         speed_factor = min(1.6, 165.0 / max(dt_aim, 55.0))
#         aim_factor = min(1.5, 0.55 + 0.22 * min(norm_dist, 4.5))
#         strain_w = max(0.35, min(2.4, speed_factor * aim_factor))
#
#         # Reading (ignorando stacks normais por StackLeniency)
#         density_reading = 0.0
#         if ar_low_factor > 0.0 and visible_count >= 5:
#             dens_factor = min(1.0, (visible_count - 4) / 7.0)
#             density_reading = 0.95 * ar_low_factor * dens_factor
#
#         overlap_reading = 0.0
#         if i - vis_start >= 2:
#             overlaps_perto = 0
#             pulou_de_volta = False
#             inicio_check = max(vis_start, i - 18)
#             for j in range(inicio_check, i - 1):
#                 xj, yj, tj, _tpj, _exj, _eyj, _sj, _pj, _rj, _tj2 = hit_objects[j]
#                 d_older = math.hypot(x1 - xj, y1 - yj) / r_cs
#                 # Ignora stacks intencionais na mesma posição
#                 if d_older < 0.20 and (t1 - tj) <= stack_time_thresh and norm_dist < 0.35:
#                     continue
#                 if 0.15 <= d_older < 2.2:
#                     overlaps_perto += 1
#                     if d_older < 1.8 and (norm_dist > 1.6 or d_older < norm_dist * 0.9):
#                         pulou_de_volta = True
#             if pulou_de_volta:
#                 overlap_reading = 0.90 if visible_count >= 6 else 0.68
#             elif overlaps_perto >= 2:
#                 overlap_reading = 0.38
#
#         sv_reading = 0.0
#         cur_sv = sv_em(t1) if (type1 & 2) else (sv0 if (type0 & 2) else None)
#         if cur_sv is not None:
#             if cur_sv < 0.65:
#                 sv_reading += 0.35
#             if prev_sv is not None and prev_sv > 0:
#                 sv_ratio = max(cur_sv / prev_sv, prev_sv / cur_sv)
#                 if sv_ratio >= 1.6:
#                     sv_reading += 0.40
#             prev_sv = cur_sv
#
#         if is_2b_overlap:
#             overlap_reading = max(overlap_reading, 0.75)
#
#         reading_signal = min(1.35, density_reading + overlap_reading + sv_reading)
#
#         is_stream_snap = (0.12 <= ratio_aim < 0.31) and (dt_aim < 130.0) and (not is_held_slider)
#         is_alt_chain_cand = (
#             (not is_stream_snap)
#             and (0.36 <= ratio_aim <= 0.68)
#             and (
#                 (dt_tap < 134.0)
#                 or (dt_aim < 158.0 and is_slider_pair)
#                 or (dt_tap < 156.0 and norm_dist >= 1.8)
#             )
#         )
#         is_rel_whiplash = (
#             (prev_norm_dist is not None)
#             and (max(norm_dist, prev_norm_dist) >= 2.2)
#             and (min(norm_dist, prev_norm_dist) < 1.65)
#             and (max(norm_dist, prev_norm_dist) / max(0.35, min(norm_dist, prev_norm_dist)) >= 2.1)
#         )
#
#         transicoes.append(
#             {
#                 "dt_tap": dt_tap,
#                 "dt_aim": dt_aim,
#                 "ratio_tap": ratio_tap,
#                 "ratio_aim": ratio_aim,
#                 "snap_bucket": snap_bucket,
#                 "norm_dist": norm_dist,
#                 "prev_norm_dist": prev_norm_dist,
#                 "angle_deg": angle_deg,
#                 "is_slider_pair": is_slider_pair,
#                 "is_held_slider": is_held_slider,
#                 "slider_tech": slider_tech_score,
#                 "spacing_change": spacing_change,
#                 "is_rel_whiplash": is_rel_whiplash,
#                 "snap_switch": snap_switch,
#                 "strain_w": strain_w,
#                 "reading_signal": reading_signal,
#                 "is_stream_snap": is_stream_snap,
#                 "is_alt_chain_cand": is_alt_chain_cand,
#                 "break_before": had_break,
#             }
#         )
#
#         had_break = False
#         prev_norm_dist = norm_dist
#         prev_ratio_aim = ratio_aim
#         prev_dx = dx
#         prev_dy = dy
#         tem_vec_prev = True
#
#     n_tr = len(transicoes)
#
#     # Cadeias contínuas de Alt e métricas de janela deslizante (entropia de snap + whiplash de frase)
#     alt_run_len = [0] * n_tr
#     p = 0
#     while p < n_tr:
#         if transicoes[p]["is_alt_chain_cand"]:
#             q = p
#             while (
#                 q + 1 < n_tr
#                 and transicoes[q + 1]["is_alt_chain_cand"]
#                 and not transicoes[q + 1]["break_before"]
#             ):
#                 q += 1
#             comp = (q - p + 1) + 1
#             for k in range(p, q + 1):
#                 alt_run_len[k] = comp
#             p = q + 1
#         else:
#             p += 1
#
#     snap_entropy_arr = [0.0] * n_tr
#     win_whiplash_arr = [0] * n_tr
#     for k in range(n_tr):
#         ini = max(0, k - 7)
#         switches = 0
#         whip = 0
#         for m in range(ini, k + 1):
#             if m > ini and not transicoes[m]["break_before"]:
#                 if transicoes[m]["snap_bucket"] != transicoes[m - 1]["snap_bucket"]:
#                     switches += 1
#             if transicoes[m]["is_rel_whiplash"]:
#                 whip += 1
#         span = max(1, k - ini)
#         snap_entropy_arr[k] = switches / span if k > ini else 0.0
#         win_whiplash_arr[k] = whip
#
#     # Passada 2: pontuação final
#     w_jump = 0.0
#     w_alt = 0.0
#     w_aim_ctrl = 0.0
#     w_stream = 0.0
#     w_tech = 0.0
#     w_reading = 0.0
#     max_stream = 0
#
#     idx = 0
#     while idx < n_tr:
#         tr = transicoes[idx]
#         if tr["is_stream_snap"]:
#             end = idx
#             while (
#                 end + 1 < n_tr
#                 and transicoes[end + 1]["is_stream_snap"]
#                 and not transicoes[end + 1]["break_before"]
#             ):
#                 end += 1
#
#             bloco = transicoes[idx : end + 1]
#             num_tr = len(bloco)
#             run_nodes = num_tr + 1
#
#             avg_dist = sum(b["norm_dist"] for b in bloco) / num_tr
#             max_dist = max(b["norm_dist"] for b in bloco)
#             avg_spacing_chg = sum(b["spacing_change"] for b in bloco) / num_tr
#             sharp_cuts = sum(1 for b in bloco if b["angle_deg"] >= 80.0 and b["norm_dist"] >= 1.9)
#             cut_ratio = sharp_cuts / num_tr
#
#             if run_nodes >= 3 and avg_dist < 2.6 and cut_ratio < 0.45:
#                 if run_nodes > max_stream:
#                     max_stream = run_nodes
#
#             for offset_b, b in enumerate(bloco):
#                 sw = b["strain_w"]
#                 w_reading += sw * b["reading_signal"]
#                 nd = b["norm_dist"]
#                 ang = b["angle_deg"]
#                 schg = b["spacing_change"]
#                 ent = snap_entropy_arr[idx + offset_b]
#
#                 if run_nodes == 2:
#                     if nd >= 2.0 or max_dist >= 2.0:
#                         w_aim_ctrl += sw * 0.72
#                         w_alt += sw * 0.28
#                     elif ent >= 0.45:
#                         w_tech += sw * 0.70
#                         w_alt += sw * 0.30
#                     else:
#                         w_tech += sw * 0.55
#                         w_alt += sw * 0.25
#                         w_stream += sw * 0.20
#
#                 elif run_nodes <= 7:
#                     if nd >= 2.15 or avg_dist >= 2.0 or (ang >= 80.0 and nd >= 1.85) or (schg >= 1.2 and max_dist >= 1.9):
#                         w_aim_ctrl += sw * 0.80
#                         w_alt += sw * 0.10
#                         w_stream += sw * 0.10
#                     elif b["is_slider_pair"] and (nd >= 1.7 or b["slider_tech"] >= 0.3):
#                         w_aim_ctrl += sw * 0.45
#                         w_tech += sw * 0.35
#                         w_stream += sw * 0.20
#                     elif ent >= 0.48:
#                         w_tech += sw * 0.45
#                         w_stream += sw * 0.40
#                         w_alt += sw * 0.15
#                     else:
#                         w_stream += sw * 0.70
#                         w_tech += sw * 0.15
#                         w_alt += sw * 0.15
#
#                 else:
#                     if cut_ratio >= 0.25 or (avg_dist >= 2.55 and avg_spacing_chg >= 1.05):
#                         w_aim_ctrl += sw * 0.72
#                         w_stream += sw * 0.28
#                     elif nd >= 2.6 and ang >= 75.0:
#                         w_aim_ctrl += sw * 0.65
#                         w_stream += sw * 0.35
#                     elif nd >= 2.5:
#                         w_stream += sw * 0.75
#                         w_aim_ctrl += sw * 0.25
#                     elif b["snap_switch"] and b["is_slider_pair"]:
#                         w_stream += sw * 0.55
#                         w_tech += sw * 0.45
#                     else:
#                         w_stream += sw * 1.0
#
#             idx = end + 1
#             continue
#
#         sw = tr["strain_w"]
#         w_reading += sw * tr["reading_signal"]
#
#         dt_tap = tr["dt_tap"]
#         dt_aim = tr["dt_aim"]
#         ratio_aim = tr["ratio_aim"]
#         norm_dist = tr["norm_dist"]
#         prev_nd = tr["prev_norm_dist"]
#         angle_deg = tr["angle_deg"]
#         is_slider_pair = tr["is_slider_pair"]
#         is_held_slider = tr["is_held_slider"]
#         s_tech = tr["slider_tech"]
#         alt_nodes = alt_run_len[idx]
#         ent = snap_entropy_arr[idx]
#         win_whip = win_whiplash_arr[idx]
#
#         # Seção com alta entropia de snap ou slider muito tortuoso ganha tendência para Tech
#         tech_bias = min(0.45, (0.30 if ent >= 0.48 else 0.0) + s_tech * 0.5)
#
#         if is_held_slider and ratio_aim < 0.31 and dt_aim < 130.0:
#             if norm_dist >= 1.9:
#                 w_aim_ctrl += sw * 0.65
#                 w_tech += sw * 0.35
#             else:
#                 w_tech += sw * 0.72
#                 w_alt += sw * 0.28
#
#         elif 0.31 <= ratio_aim < 0.40 and dt_aim < 135.0:
#             if norm_dist >= 2.1:
#                 w_aim_ctrl += sw * 0.55
#                 w_alt += sw * 0.30
#                 w_tech += sw * 0.15
#             else:
#                 w_stream += sw * 0.30
#                 w_tech += sw * 0.55
#                 w_alt += sw * 0.15
#
#         elif ratio_aim < 0.40 or (0.40 <= ratio_aim <= 0.68):
#             is_fast_alt_speed = dt_aim < 132.0 or dt_tap < 132.0
#             is_sustained_alt = alt_nodes >= 6
#
#             is_whiplash = tr["is_rel_whiplash"] or (win_whip >= 3 and norm_dist >= 1.8 and tr["spacing_change"] >= 1.3)
#             is_awkward_slider = is_slider_pair and norm_dist >= 2.0 and (65.0 <= angle_deg <= 130.0) and dt_aim < 165.0
#
#             if is_whiplash or is_awkward_slider:
#                 if s_tech >= 0.35 or ent >= 0.50:
#                     w_aim_ctrl += sw * 0.50
#                     w_tech += sw * 0.35
#                     w_alt += sw * 0.15
#                 elif is_fast_alt_speed or is_sustained_alt:
#                     w_aim_ctrl += sw * 0.60
#                     w_alt += sw * 0.40
#                 else:
#                     w_aim_ctrl += sw * 0.78
#                     w_jump += sw * 0.22
#             elif norm_dist >= 2.05:
#                 if dt_tap < 132.0 or (is_fast_alt_speed and is_sustained_alt):
#                     w_alt += sw * (0.80 - tech_bias * 0.4)
#                     w_aim_ctrl += sw * 0.20
#                     w_tech += sw * (tech_bias * 0.4)
#                 elif is_sustained_alt and (is_slider_pair or dt_aim < 156.0):
#                     w_alt += sw * (0.76 - tech_bias * 0.4)
#                     w_jump += sw * 0.14
#                     w_aim_ctrl += sw * 0.10
#                     w_tech += sw * (tech_bias * 0.4)
#                 elif dt_aim < 155.0 and is_slider_pair:
#                     w_jump += sw * (0.65 - tech_bias * 0.5)
#                     w_alt += sw * 0.28
#                     w_aim_ctrl += sw * 0.07
#                     w_tech += sw * (tech_bias * 0.5)
#                 else:
#                     if is_slider_pair:
#                         w_jump += sw * (0.88 - tech_bias * 0.6)
#                         w_alt += sw * 0.12
#                         w_tech += sw * (tech_bias * 0.6)
#                     else:
#                         w_jump += sw * (1.0 - tech_bias * 0.5)
#                         w_tech += sw * (tech_bias * 0.5)
#             else:
#                 if s_tech >= 0.30 or ent >= 0.48:
#                     w_tech += sw * 0.65
#                     w_alt += sw * 0.25
#                     w_aim_ctrl += sw * 0.10
#                 elif is_sustained_alt or is_fast_alt_speed:
#                     w_alt += sw * 0.65
#                     w_tech += sw * 0.35
#                 elif is_slider_pair:
#                     w_tech += sw * 0.50
#                     w_alt += sw * 0.35
#                     w_jump += sw * 0.15
#                 else:
#                     w_tech += sw * 0.55
#                     w_alt += sw * 0.25
#                     w_jump += sw * 0.20
#
#         elif 0.68 < ratio_aim < 0.88:
#             if norm_dist >= 2.4:
#                 w_tech += sw * 0.55
#                 w_aim_ctrl += sw * 0.45
#             else:
#                 w_tech += sw * 0.80
#                 w_alt += sw * 0.20
#
#         elif 0.88 <= ratio_aim <= 1.25:
#             if norm_dist >= 2.2:
#                 w_jump += sw * (0.85 - tech_bias * 0.4)
#                 w_aim_ctrl += sw * 0.15
#                 w_tech += sw * (tech_bias * 0.4)
#             else:
#                 w_tech += sw * 0.55
#                 w_jump += sw * 0.25
#                 w_alt += sw * 0.20
#         else:
#             w_tech += sw * 0.60
#             w_jump += sw * 0.40
#
#         idx += 1
#
#     # Melhoria 5: Ajuste fino com atributos oficiais do rosu-pp-py (Rust) quando instalado
#     if rosu_attrs:
#         aim_sr = rosu_attrs.get("aim")
#         speed_sr = rosu_attrs.get("speed")
#         sf = rosu_attrs.get("slider_factor")
#
#         if aim_sr is not None and speed_sr is not None and (aim_sr > 0.5 or speed_sr > 0.5):
#             aim_speed_ratio = aim_sr / max(speed_sr, 0.25)
#             if aim_speed_ratio >= 1.28:
#                 w_jump *= 1.15
#                 w_aim_ctrl *= 1.12
#                 w_stream *= 0.80
#             elif aim_speed_ratio <= 0.88:
#                 w_stream *= 1.18
#                 w_alt *= 1.12
#                 w_jump *= 0.85
#
#         if sf is not None and sf <= 0.94:
#             fator_sf = min(1.35, 1.0 + (0.95 - sf) * 2.5)
#             w_tech *= fator_sf
#             w_aim_ctrl *= (1.0 + (fator_sf - 1.0) * 0.6)
#
#     soma = w_jump + w_alt + w_aim_ctrl + w_stream + w_tech + w_reading
#     if soma <= 0:
#         soma = 1.0
#
#     jump_pct = round((w_jump / soma) * 100.0, 1)
#     alt_pct = round((w_alt / soma) * 100.0, 1)
#     aim_ctrl_pct = round((w_aim_ctrl / soma) * 100.0, 1)
#     stream_pct = round((w_stream / soma) * 100.0, 1)
#     tech_pct = round((w_tech / soma) * 100.0, 1)
#     reading_pct = round(max(0.0, 100.0 - (jump_pct + alt_pct + aim_ctrl_pct + stream_pct + tech_pct)), 1)
#
#     pares = [
#         ("Jump", jump_pct),
#         ("Alt", alt_pct),
#         ("Aim Control", aim_ctrl_pct),
#         ("Stream" if max_stream >= 10 else "Burst", stream_pct),
#         ("Tech", tech_pct),
#         ("Reading", reading_pct),
#     ]
#     pares.sort(key=lambda x: x[1], reverse=True)
#     top1_nome, top1_val = pares[0]
#     top2_nome, top2_val = pares[1]
#     if top1_val - top2_val <= 8.0 and top2_val >= 18.0:
#         estilo = f"{top1_nome} / {top2_nome}"
#     else:
#         estilo = top1_nome
#
#     return {
#         "md5": md5_hash,
#         "titulo": titulo,
#         "diff": diff_nome,
#         "mode": "osu",
#         "sr": sr_rosu,
#         "ar": round(ar_val, 1),
#         "estilo": estilo,
#         "jump_pct": jump_pct,
#         "alt_pct": alt_pct,
#         "aim_ctrl_pct": aim_ctrl_pct,
#         "stream_pct": stream_pct,
#         "tech_pct": tech_pct,
#         "reading_pct": reading_pct,
#         "max_stream": max_stream if max_stream >= 3 else 0,
#         "bpm": bpm_main,
#     }

def analisar_estilo_osu(raw_bytes: bytes, md5_hash: str) -> dict:
    """
    Analisa [General], [Difficulty], [TimingPoints] e [HitObjects] com:
    1) Geometria exata e duração real dos sliders (L/B/P, pixelLength, red anchors, SV)
    2) Entropia de snap em janela deslizante (Tech / Finger Control)
    3) StackLeniency para não confundir stacks com Reading overlaps
    4) Separação entre Stream/Burst, Spaced AimCtrl e Alt/Jump (inclusive em mapas 1/3 ou 1/2 BPM como 90->270)
    5) Fusão calibrada com atributos oficiais do rosu-pp-py (Rust) quando instalado
    """
    texto = raw_bytes.decode("utf-8", errors="ignore")
    secao = ""

    mode_num = 0
    stack_leniency = 0.7
    artist = ""
    title = ""
    version = ""
    cs = 4.0
    ar: float | None = None
    od_fallback = 5.0
    slider_multiplier = 1.4

    raw_tps: list[tuple[float, int, float]] = []
    raw_objects: list[tuple[float, float, float, int, str, int, float]] = []

    for linha in texto.splitlines():
        s = linha.strip()
        if not s or s.startswith("//"):
            continue
        if s.startswith("[") and s.endswith("]"):
            secao = s.lower()
            continue

        if secao == "[general]" and ":" in s:
            k, v = s.split(":", 1)
            kl = k.strip().lower()
            if kl == "mode":
                try:
                    mode_num = int(v.strip())
                except ValueError:
                    pass
            elif kl == "stackleniency":
                try:
                    stack_leniency = max(0.0, min(1.0, float(v.strip())))
                except ValueError:
                    pass
        elif secao == "[metadata]" and ":" in s:
            k, v = s.split(":", 1)
            kl = k.strip().lower()
            vv = v.strip()
            if kl == "artist":
                artist = vv
            elif kl == "title":
                title = vv
            elif kl == "version":
                version = vv
        elif secao == "[difficulty]" and ":" in s:
            k, v = s.split(":", 1)
            kl = k.strip().lower()
            try:
                val = float(v.strip())
                if kl == "circlesize":
                    cs = val
                elif kl == "approachrate":
                    ar = val
                elif kl == "overalldifficulty":
                    od_fallback = val
                elif kl == "slidermultiplier":
                    slider_multiplier = max(0.1, min(10.0, val))
            except ValueError:
                pass
        elif secao == "[timingpoints]" and "," in s:
            parts = s.split(",")
            if len(parts) >= 2:
                try:
                    tp_time = float(parts[0])
                    beat_len = float(parts[1])
                    uninherited = int(float(parts[6])) if len(parts) > 6 else (1 if beat_len > 0 else 0)
                    if uninherited == 1 and beat_len > 0:
                        raw_tps.append((tp_time, 0, max(40.0, min(2500.0, beat_len))))
                    elif uninherited == 0 and beat_len < 0:
                        sv_mult = max(0.1, min(10.0, -100.0 / beat_len))
                        raw_tps.append((tp_time, 1, sv_mult))
                except ValueError:
                    pass
        elif secao == "[hitobjects]" and "," in s:
            parts = s.split(",")
            if len(parts) >= 4:
                try:
                    x = float(parts[0])
                    y = float(parts[1])
                    t = float(parts[2])
                    obj_type = int(parts[3])
                    if obj_type & 8:
                        continue
                    curve_str = parts[5] if ((obj_type & 2) and len(parts) >= 6) else ""
                    slides = 1
                    pixel_len = 0.0
                    if obj_type & 2:
                        if len(parts) >= 7:
                            try:
                                slides = max(1, int(parts[6]))
                            except ValueError:
                                slides = 1
                        if len(parts) >= 8:
                            try:
                                pixel_len = max(0.0, float(parts[7]))
                            except ValueError:
                                pixel_len = 0.0
                    raw_objects.append((x, y, t, obj_type, curve_str, slides, pixel_len))
                except ValueError:
                    pass

    rosu_attrs = _calcular_rosu_attrs(raw_bytes)
    sr_rosu = round(rosu_attrs["stars"], 2) if rosu_attrs else None

    ar_val = ar if ar is not None else od_fallback
    titulo = f"{artist} - {title}" if (artist and title) else (title or md5_hash[:10])
    diff_nome = version or "Diff"

    if mode_num != 0:
        modo_str = MODOS_MAP.get(str(mode_num), f"Mode {mode_num}")
        return {
            "md5": md5_hash,
            "titulo": titulo,
            "diff": diff_nome,
            "mode": modo_str,
            "sr": sr_rosu,
            "ar": round(ar_val, 1),
            "estilo": f"Não-std ({modo_str})",
            "jump_pct": 0.0,
            "alt_pct": 0.0,
            "aim_ctrl_pct": 0.0,
            "stream_pct": 0.0,
            "tech_pct": 0.0,
            "reading_pct": 0.0,
            "max_stream": 0,
            "bpm": None,
        }

    raw_tps.sort(key=lambda x: (x[0], x[1]))
    red_tps = [(t, v) for t, kind, v in raw_tps if kind == 0]
    if not red_tps:
        red_tps = [(0.0, 333.33)]

    bpm_main = round(60000.0 / red_tps[0][1], 1)

    sv_timeline: list[tuple[float, float]] = []
    for tp_t, kind, val in raw_tps:
        if kind == 0:
            sv_timeline.append((tp_t, 1.0))
        else:
            sv_timeline.append((tp_t, val))
    if not sv_timeline:
        sv_timeline = [(0.0, 1.0)]

    if len(raw_objects) < 8:
        return {
            "md5": md5_hash,
            "titulo": titulo,
            "diff": diff_nome,
            "mode": "osu",
            "sr": sr_rosu,
            "ar": round(ar_val, 1),
            "estilo": "Curto/Sem notas",
            "jump_pct": 0.0,
            "alt_pct": 0.0,
            "aim_ctrl_pct": 0.0,
            "stream_pct": 0.0,
            "tech_pct": 0.0,
            "reading_pct": 0.0,
            "max_stream": 0,
            "bpm": bpm_main,
        }

    raw_objects.sort(key=lambda ho: ho[2])

    hit_objects: list[tuple[float, float, float, int, float, float, int, float, int, float]] = []
    for x, y, t, obj_type, curve_str, slides, pixel_len in raw_objects:
        if (obj_type & 2) and curve_str:
            ex, ey, red_anc, tort = _avaliar_slider_osu(x, y, curve_str, slides, pixel_len)
        else:
            ex, ey, red_anc, tort = x, y, 0, 1.0
        hit_objects.append((x, y, t, obj_type, ex, ey, slides, pixel_len, red_anc, tort))

    r_cs = max(12.0, 54.4 - 4.48 * cs)

    if ar_val < 5.0:
        preempt_ms = 1200.0 + 600.0 * (5.0 - ar_val) / 5.0
    else:
        preempt_ms = 1200.0 - 750.0 * (ar_val - 5.0) / 5.0
    preempt_ms = max(300.0, min(1800.0, preempt_ms))
    ar_low_factor = min(1.0, max(0.0, (8.7 - ar_val) / 2.2))
    stack_time_thresh = preempt_ms * stack_leniency

    red_idx = 0
    red_len = len(red_tps)
    sv_idx = 0
    sv_len = len(sv_timeline)

    def beat_len_em(t_ms: float) -> float:
        nonlocal red_idx
        while red_idx + 1 < red_len and red_tps[red_idx + 1][0] <= t_ms + 1.0:
            red_idx += 1
        while red_idx > 0 and red_tps[red_idx][0] > t_ms + 1.0:
            red_idx -= 1
        return red_tps[red_idx][1]

    def sv_em(t_ms: float) -> float:
        nonlocal sv_idx
        while sv_idx + 1 < sv_len and sv_timeline[sv_idx + 1][0] <= t_ms + 1.0:
            sv_idx += 1
        while sv_idx > 0 and sv_timeline[sv_idx][0] > t_ms + 1.0:
            sv_idx -= 1
        return sv_timeline[sv_idx][1]

    transicoes: list[dict] = []
    prev_norm_dist: float | None = None
    prev_ratio_aim: float | None = None
    prev_was_half: bool = False
    prev_sv: float | None = None
    prev_dx = 0.0
    prev_dy = 0.0
    tem_vec_prev = False
    vis_start = 0
    had_break = False

    for i in range(1, len(hit_objects)):
        x0, y0, t0, type0, ex0, ey0, slides0, plen0, red0, tort0 = hit_objects[i - 1]
        x1, y1, t1, type1, _ex1, _ey1, _slides1, _plen1, _red1, _tort1 = hit_objects[i]

        limite_vis = t1 - preempt_ms
        while vis_start < i and hit_objects[vis_start][2] < limite_vis:
            vis_start += 1
        visible_count = i - vis_start

        dt_tap = t1 - t0
        if dt_tap <= 10.0:
            prev_norm_dist = None
            prev_ratio_aim = None
            prev_was_half = False
            tem_vec_prev = False
            had_break = True
            continue

        bl0 = beat_len_em(t0)
        sv0 = sv_em(t0)

        if (type0 & 2) and plen0 > 0.0:
            slider_dur0 = (plen0 / (slider_multiplier * 100.0 * sv0)) * bl0 * slides0
            slider_dur0 = max(0.0, min(30000.0, slider_dur0))
        else:
            slider_dur0 = 0.0

        t_exit0 = t0 + slider_dur0
        dt_aim_raw = t1 - t_exit0 if (type0 & 2) else dt_tap
        is_2b_overlap = bool((type0 & 2) and dt_aim_raw <= 5.0)
        dt_aim = max(12.0, dt_aim_raw)

        ratio_tap = dt_tap / bl0
        ratio_aim = dt_aim / bl0
        is_held_slider = bool((type0 & 2) and slider_dur0 >= 0.35 * bl0)

        if ratio_aim > 2.2 and ratio_tap > 2.2:
            prev_norm_dist = None
            prev_ratio_aim = None
            prev_was_half = False
            tem_vec_prev = False
            had_break = True
            continue

        dx = x1 - ex0
        dy = y1 - ey0
        dist = math.hypot(dx, dy)
        norm_dist = dist / r_cs

        angle_deg = 90.0
        if tem_vec_prev and dist > 1e-3 and math.hypot(prev_dx, prev_dy) > 1e-3:
            dot = prev_dx * dx + prev_dy * dy
            denom = math.hypot(prev_dx, prev_dy) * dist
            cos_a = max(-1.0, min(1.0, dot / denom))
            angle_deg = math.degrees(math.acos(cos_a))

        is_slider_pair = bool((type0 & 2) or (type1 & 2))
        spacing_change = abs(norm_dist - prev_norm_dist) if prev_norm_dist is not None else 0.0
        snap_bucket = _bucket_snap(ratio_aim)
        snap_switch = (prev_ratio_aim is not None) and (abs(ratio_aim - prev_ratio_aim) >= 0.14)

        slider_tech_score = 0.0
        if (type0 & 2) and slider_dur0 > 25.0:
            slider_px_sec = (plen0 * slides0) / (slider_dur0 / 1000.0)
            if red0 >= 1 or tort0 >= 1.55:
                slider_tech_score += 0.55 if slider_px_sec >= 420.0 else 0.30
            elif slider_px_sec >= 650.0 and tort0 >= 1.25:
                slider_tech_score += 0.35

        speed_factor = min(1.6, 165.0 / max(dt_aim, 55.0))
        aim_factor = min(1.5, 0.55 + 0.22 * min(norm_dist, 4.5))
        strain_w = max(0.35, min(2.4, speed_factor * aim_factor))

        density_reading = 0.0
        if ar_low_factor > 0.0 and visible_count >= 5:
            dens_factor = min(1.0, (visible_count - 4) / 7.0)
            density_reading = 0.95 * ar_low_factor * dens_factor

        overlap_reading = 0.0
        if i - vis_start >= 2:
            overlaps_perto = 0
            pulou_de_volta = False
            inicio_check = max(vis_start, i - 18)
            for j in range(inicio_check, i - 1):
                xj, yj, tj, _tpj, _exj, _eyj, _sj, _pj, _rj, _tj2 = hit_objects[j]
                d_older = math.hypot(x1 - xj, y1 - yj) / r_cs
                if d_older < 0.20 and (t1 - tj) <= stack_time_thresh and norm_dist < 0.35:
                    continue
                if 0.15 <= d_older < 2.2:
                    overlaps_perto += 1
                    if d_older < 1.8 and (norm_dist > 1.6 or d_older < norm_dist * 0.9):
                        pulou_de_volta = True
            if pulou_de_volta:
                overlap_reading = 0.90 if visible_count >= 6 else 0.68
            elif overlaps_perto >= 2:
                overlap_reading = 0.38

        sv_reading = 0.0
        cur_sv = sv_em(t1) if (type1 & 2) else (sv0 if (type0 & 2) else None)
        if cur_sv is not None:
            if cur_sv < 0.65:
                sv_reading += 0.35
            if prev_sv is not None and prev_sv > 0:
                sv_ratio = max(cur_sv / prev_sv, prev_sv / cur_sv)
                if sv_ratio >= 1.6:
                    sv_reading += 0.40
            prev_sv = cur_sv

        if is_2b_overlap:
            overlap_reading = max(overlap_reading, 0.75)

        reading_signal = min(1.35, density_reading + overlap_reading + sv_reading)

        is_stream_snap = (0.12 <= ratio_aim < 0.31) and (dt_aim < 130.0) and (not is_held_slider)
        is_half_beat = (not is_stream_snap) and (
            (0.36 <= ratio_aim <= 0.68)
            or (ratio_aim < 0.36 and dt_aim >= 130.0 and norm_dist >= 1.5)
        )

        is_rel_whiplash = (
            is_half_beat
            and prev_was_half
            and (prev_norm_dist is not None)
            and (max(norm_dist, prev_norm_dist) >= 2.6)
            and (min(norm_dist, prev_norm_dist) < 1.40)
            and (max(norm_dist, prev_norm_dist) / max(0.35, min(norm_dist, prev_norm_dist)) >= 2.2)
        )

        transicoes.append(
            {
                "dt_tap": dt_tap,
                "dt_aim": dt_aim,
                "ratio_tap": ratio_tap,
                "ratio_aim": ratio_aim,
                "snap_bucket": snap_bucket,
                "norm_dist": norm_dist,
                "prev_norm_dist": prev_norm_dist,
                "angle_deg": angle_deg,
                "is_slider_pair": is_slider_pair,
                "is_held_slider": is_held_slider,
                "slider_tech": slider_tech_score,
                "spacing_change": spacing_change,
                "is_rel_whiplash": is_rel_whiplash,
                "snap_switch": snap_switch,
                "strain_w": strain_w,
                "reading_signal": reading_signal,
                "is_stream_snap": is_stream_snap,
                "is_half_beat": is_half_beat,
                "break_before": had_break,
            }
        )

        had_break = False
        prev_norm_dist = norm_dist
        prev_ratio_aim = ratio_aim
        prev_was_half = is_half_beat
        prev_dx = dx
        prev_dy = dy
        tem_vec_prev = True

    n_tr = len(transicoes)

    alt_strength = [0.0] * n_tr
    p = 0
    while p < n_tr:
        if transicoes[p]["is_half_beat"]:
            q = p
            while (
                q + 1 < n_tr
                and transicoes[q + 1]["is_half_beat"]
                and not transicoes[q + 1]["break_before"]
            ):
                q += 1
            bloco_h = transicoes[p : q + 1]
            m_tr = len(bloco_h)
            half_nodes = m_tr + 1

            slider_ratio = sum(1 for b in bloco_h if b["is_slider_pair"]) / m_tr
            avg_dist_h = sum(b["norm_dist"] for b in bloco_h) / m_tr
            back_forth_ratio = sum(1 for b in bloco_h if b["angle_deg"] >= 135.0 and b["norm_dist"] >= 2.2) / m_tr
            flow_ratio = sum(1 for b in bloco_h if b["angle_deg"] <= 115.0) / m_tr
            fast_ratio = sum(1 for b in bloco_h if b["dt_tap"] < 134.0) / m_tr
            med_fast_ratio = sum(1 for b in bloco_h if b["dt_tap"] < 158.0) / m_tr

            strength = 0.0
            if fast_ratio >= 0.55 and half_nodes >= 5:
                strength = 0.88
            elif half_nodes >= 7 and slider_ratio >= 0.42 and back_forth_ratio < 0.45:
                strength = 0.85
            elif half_nodes >= 10 and avg_dist_h < 2.65 and back_forth_ratio < 0.30 and flow_ratio >= 0.55:
                strength = 0.80
            elif half_nodes >= 7 and med_fast_ratio >= 0.60 and slider_ratio >= 0.40 and back_forth_ratio < 0.38:
                strength = 0.72

            for k in range(p, q + 1):
                alt_strength[k] = strength
            p = q + 1
        else:
            p += 1

    snap_entropy_arr = [0.0] * n_tr
    win_whiplash_arr = [0] * n_tr
    for k in range(n_tr):
        ini = max(0, k - 7)
        switches = 0
        whip = 0
        for m in range(ini, k + 1):
            if m > ini and not transicoes[m]["break_before"]:
                if transicoes[m]["snap_bucket"] != transicoes[m - 1]["snap_bucket"]:
                    switches += 1
            if transicoes[m]["is_rel_whiplash"]:
                whip += 1
        span = max(1, k - ini)
        snap_entropy_arr[k] = switches / span if k > ini else 0.0
        win_whiplash_arr[k] = whip

    w_jump = 0.0
    w_alt = 0.0
    w_aim_ctrl = 0.0
    w_stream = 0.0
    w_tech = 0.0
    w_reading = 0.0
    max_stream = 0

    idx = 0
    while idx < n_tr:
        tr = transicoes[idx]
        if tr["is_stream_snap"]:
            end = idx
            while (
                end + 1 < n_tr
                and transicoes[end + 1]["is_stream_snap"]
                and not transicoes[end + 1]["break_before"]
            ):
                end += 1

            bloco = transicoes[idx : end + 1]
            num_tr = len(bloco)
            run_nodes = num_tr + 1

            avg_dist = sum(b["norm_dist"] for b in bloco) / num_tr
            max_dist = max(b["norm_dist"] for b in bloco)
            avg_dt = sum(b["dt_aim"] for b in bloco) / num_tr
            avg_spacing_chg = sum(b["spacing_change"] for b in bloco) / num_tr
            slider_ratio_b = sum(1 for b in bloco if b["is_slider_pair"]) / num_tr
            back_forth_b = sum(1 for b in bloco if b["angle_deg"] >= 130.0 and b["norm_dist"] >= 2.1) / num_tr
            sharp_cuts = sum(1 for b in bloco if b["angle_deg"] >= 90.0 and b["norm_dist"] >= 2.45)
            cut_ratio = sharp_cuts / num_tr

            # Bloco em BPM dividido (ex.: 90 BPM 1/6 = 111ms) que fisicamente é Alt/Jump rápido de 240-315 BPM
            eh_alt_ou_jump_disfarcado = (
                avg_dt >= 92.0
                and avg_dist >= 2.15
                and (slider_ratio_b >= 0.22 or back_forth_b >= 0.30)
            )

            if not eh_alt_ou_jump_disfarcado and run_nodes >= 3 and avg_dist < 2.85 and cut_ratio < 0.45:
                if run_nodes > max_stream:
                    max_stream = run_nodes

            for offset_b, b in enumerate(bloco):
                sw = b["strain_w"]
                w_reading += sw * b["reading_signal"]
                nd = b["norm_dist"]
                ang = b["angle_deg"]
                schg = b["spacing_change"]
                ent = snap_entropy_arr[idx + offset_b]

                if eh_alt_ou_jump_disfarcado:
                    if avg_spacing_chg >= 1.30:
                        w_aim_ctrl += sw * 0.62
                        w_alt += sw * 0.28
                        w_jump += sw * 0.10
                    elif slider_ratio_b >= 0.24 or avg_dt < 120.0:
                        w_alt += sw * 0.72
                        w_jump += sw * 0.18
                        w_aim_ctrl += sw * 0.10
                    else:
                        w_jump += sw * 0.72
                        w_alt += sw * 0.18
                        w_aim_ctrl += sw * 0.10
                    continue

                if run_nodes == 2:
                    if nd >= 2.55 or max_dist >= 2.55:
                        w_aim_ctrl += sw * 0.65
                        w_alt += sw * 0.35
                    elif ent >= 0.45:
                        w_tech += sw * 0.65
                        w_alt += sw * 0.25
                        w_stream += sw * 0.10
                    else:
                        w_tech += sw * 0.45
                        w_alt += sw * 0.25
                        w_stream += sw * 0.30

                elif run_nodes <= 7:
                    if nd >= 2.70 or avg_dist >= 2.45 or (ang >= 90.0 and nd >= 2.45) or (schg >= 1.5 and max_dist >= 2.5):
                        w_aim_ctrl += sw * 0.75
                        w_alt += sw * 0.15
                        w_stream += sw * 0.10
                    elif b["is_slider_pair"] and (nd >= 2.25 or b["slider_tech"] >= 0.35):
                        w_aim_ctrl += sw * 0.35
                        w_alt += sw * 0.35
                        w_stream += sw * 0.30
                    elif ent >= 0.52 and avg_dist < 2.1:
                        w_tech += sw * 0.40
                        w_stream += sw * 0.50
                        w_alt += sw * 0.10
                    else:
                        w_stream += sw * 0.85
                        w_tech += sw * 0.10
                        w_alt += sw * 0.05

                else:
                    if cut_ratio >= 0.25 or (avg_dist >= 2.75 and avg_spacing_chg >= 1.15):
                        w_aim_ctrl += sw * 0.68
                        w_stream += sw * 0.32
                    elif nd >= 2.85 and ang >= 85.0:
                        w_aim_ctrl += sw * 0.60
                        w_stream += sw * 0.40
                    elif nd >= 2.75:
                        w_stream += sw * 0.80
                        w_aim_ctrl += sw * 0.20
                    elif b["snap_switch"] and b["is_slider_pair"]:
                        w_stream += sw * 0.70
                        w_tech += sw * 0.30
                    else:
                        w_stream += sw * 1.0

            idx = end + 1
            continue

        sw = tr["strain_w"]
        w_reading += sw * tr["reading_signal"]

        dt_tap = tr["dt_tap"]
        dt_aim = tr["dt_aim"]
        ratio_aim = tr["ratio_aim"]
        norm_dist = tr["norm_dist"]
        angle_deg = tr["angle_deg"]
        is_slider_pair = tr["is_slider_pair"]
        is_held_slider = tr["is_held_slider"]
        s_tech = tr["slider_tech"]
        a_str = alt_strength[idx]
        ent = snap_entropy_arr[idx]
        win_whip = win_whiplash_arr[idx]

        tech_bias = min(0.42, (0.28 if ent >= 0.50 else 0.0) + s_tech * 0.5)

        if is_held_slider and ratio_aim < 0.31 and dt_aim < 130.0:
            if norm_dist >= 2.2:
                w_aim_ctrl += sw * 0.65
                w_tech += sw * 0.35
            else:
                w_tech += sw * 0.72
                w_alt += sw * 0.28

        elif 0.31 <= ratio_aim < 0.40 and dt_aim < 135.0:
            if norm_dist >= 2.3:
                w_aim_ctrl += sw * 0.55
                w_alt += sw * 0.30
                w_tech += sw * 0.15
            else:
                w_stream += sw * 0.40
                w_tech += sw * 0.45
                w_alt += sw * 0.15

        elif ratio_aim < 0.40 or (0.40 <= ratio_aim <= 0.68):
            is_fast_alt_speed = dt_aim < 132.0 or dt_tap < 132.0
            is_pattern_or_speed_alt = a_str >= 0.65

            is_whiplash = tr["is_rel_whiplash"] or (win_whip >= 4 and norm_dist >= 2.0 and tr["spacing_change"] >= 1.5)
            is_awkward_slider = is_slider_pair and norm_dist >= 2.15 and (65.0 <= angle_deg <= 125.0) and dt_aim < 160.0

            if is_whiplash or is_awkward_slider:
                if s_tech >= 0.35 or ent >= 0.52:
                    w_aim_ctrl += sw * 0.50
                    w_tech += sw * 0.35
                    w_alt += sw * 0.15
                elif is_fast_alt_speed or is_pattern_or_speed_alt:
                    w_aim_ctrl += sw * 0.55
                    w_alt += sw * 0.45
                else:
                    w_aim_ctrl += sw * 0.75
                    w_jump += sw * 0.25
            elif is_pattern_or_speed_alt:
                w_alt += sw * (a_str - tech_bias * 0.35)
                if norm_dist >= 2.4:
                    w_jump += sw * (1.0 - a_str)
                else:
                    w_aim_ctrl += sw * max(0.0, (1.0 - a_str) * 0.5)
                    w_tech += sw * max(0.0, (1.0 - a_str) * 0.5)
                w_tech += sw * (tech_bias * 0.35)
            elif norm_dist >= 2.05:
                if dt_tap < 132.0:
                    w_alt += sw * (0.78 - tech_bias * 0.4)
                    w_aim_ctrl += sw * 0.22
                    w_tech += sw * (tech_bias * 0.4)
                elif dt_aim < 155.0 and is_slider_pair:
                    w_jump += sw * (0.68 - tech_bias * 0.45)
                    w_alt += sw * 0.25
                    w_aim_ctrl += sw * 0.07
                    w_tech += sw * (tech_bias * 0.45)
                else:
                    if is_slider_pair:
                        w_jump += sw * (0.86 - tech_bias * 0.5)
                        w_alt += sw * 0.14
                        w_tech += sw * (tech_bias * 0.5)
                    else:
                        w_jump += sw * (1.0 - tech_bias * 0.45)
                        w_tech += sw * (tech_bias * 0.45)
            else:
                if s_tech >= 0.30 or ent >= 0.50:
                    w_tech += sw * 0.65
                    w_alt += sw * 0.25
                    w_aim_ctrl += sw * 0.10
                elif is_fast_alt_speed:
                    w_alt += sw * 0.65
                    w_tech += sw * 0.35
                elif is_slider_pair:
                    w_alt += sw * 0.48
                    w_tech += sw * 0.37
                    w_jump += sw * 0.15
                else:
                    w_tech += sw * 0.55
                    w_alt += sw * 0.25
                    w_jump += sw * 0.20

        elif 0.68 < ratio_aim < 0.88:
            if norm_dist >= 2.4:
                w_tech += sw * 0.55
                w_aim_ctrl += sw * 0.45
            else:
                w_tech += sw * 0.80
                w_alt += sw * 0.20

        elif 0.88 <= ratio_aim <= 1.25:
            if norm_dist >= 2.2:
                w_jump += sw * (0.85 - tech_bias * 0.4)
                w_aim_ctrl += sw * 0.15
                w_tech += sw * (tech_bias * 0.4)
            else:
                w_tech += sw * 0.55
                w_jump += sw * 0.25
                w_alt += sw * 0.20
        else:
            w_tech += sw * 0.60
            w_jump += sw * 0.40

        idx += 1

    if rosu_attrs:
        aim_sr = rosu_attrs.get("aim")
        speed_sr = rosu_attrs.get("speed")
        sf = rosu_attrs.get("slider_factor")

        if aim_sr is not None and speed_sr is not None and (aim_sr > 0.5 or speed_sr > 0.5):
            aim_speed_ratio = aim_sr / max(speed_sr, 0.25)
            if aim_speed_ratio >= 1.65:
                w_jump *= 1.15
                w_aim_ctrl *= 1.10
                w_stream *= 0.82
            elif aim_speed_ratio <= 0.92:
                w_stream *= 1.20
                w_alt *= 1.10
                w_jump *= 0.85

        if sf is not None and sf <= 0.94:
            fator_sf = min(1.35, 1.0 + (0.95 - sf) * 2.5)
            w_tech *= fator_sf
            w_aim_ctrl *= (1.0 + (fator_sf - 1.0) * 0.6)

    soma = w_jump + w_alt + w_aim_ctrl + w_stream + w_tech + w_reading
    if soma <= 0:
        soma = 1.0

    jump_pct = round((w_jump / soma) * 100.0, 1)
    alt_pct = round((w_alt / soma) * 100.0, 1)
    aim_ctrl_pct = round((w_aim_ctrl / soma) * 100.0, 1)
    stream_pct = round((w_stream / soma) * 100.0, 1)
    tech_pct = round((w_tech / soma) * 100.0, 1)
    reading_pct = round(max(0.0, 100.0 - (jump_pct + alt_pct + aim_ctrl_pct + stream_pct + tech_pct)), 1)

    pares = [
        ("Jump", jump_pct),
        ("Alt", alt_pct),
        ("Aim Control", aim_ctrl_pct),
        ("Stream" if max_stream >= 10 else "Burst", stream_pct),
        ("Tech", tech_pct),
        ("Reading", reading_pct),
    ]
    pares.sort(key=lambda x: x[1], reverse=True)
    top1_nome, top1_val = pares[0]
    top2_nome, top2_val = pares[1]
    if top1_val - top2_val <= 8.0 and top2_val >= 18.0:
        estilo = f"{top1_nome} / {top2_nome}"
    else:
        estilo = top1_nome

    return {
        "md5": md5_hash,
        "titulo": titulo,
        "diff": diff_nome,
        "mode": "osu",
        "sr": sr_rosu,
        "ar": round(ar_val, 1),
        "estilo": estilo,
        "jump_pct": jump_pct,
        "alt_pct": alt_pct,
        "aim_ctrl_pct": aim_ctrl_pct,
        "stream_pct": stream_pct,
        "tech_pct": tech_pct,
        "reading_pct": reading_pct,
        "max_stream": max_stream if max_stream >= 3 else 0,
        "bpm": bpm_main,
    }


def classificar_colecao_local(
    songs_dir: Path,
    hashes_colecao: list[str],
    status_cb=None,
    cancel_event: threading.Event | None = None,
) -> tuple[list[dict], int]:
    unicos = list(dict.fromkeys(h.lower() for h in hashes_colecao if h))
    if not unicos:
        return [], 0

    mapa_arquivos = mapear_hashes_para_arquivos(songs_dir, set(unicos), status_cb=status_cb, cancel_event=cancel_event)

    encontrados = [(h, mapa_arquivos[h]) for h in unicos if h in mapa_arquivos]
    nao_encontrados = len(unicos) - len(encontrados)

    resultados: list[dict] = []
    if not encontrados:
        return resultados, nao_encontrados

    total = len(encontrados)
    feitos = 0

    def analisar_um(h: str, arq_info: tuple[Path, str | None]) -> dict:
        path_obj, inner = arq_info
        raw = ler_bytes_beatmap(path_obj, inner)
        return analisar_estilo_osu(raw, h)

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futs = {pool.submit(analisar_um, h, info): h for h, info in encontrados}
        for fut in concurrent.futures.as_completed(futs):
            if cancel_event and cancel_event.is_set():
                for p in futs:
                    p.cancel()
                raise BuscaCanceladaError()
            feitos += 1
            if status_cb and (feitos == 1 or feitos % 15 == 0 or feitos == total):
                status_cb(f"Analisando estilo dos mapas ({feitos}/{total})...")
            try:
                resultados.append(fut.result())
            except Exception:
                pass

    resultados.sort(key=lambda r: (r["estilo"], r["titulo"].lower(), r["diff"].lower()))
    return resultados, nao_encontrados


def resolver_destinos_regras(item: dict, regras: list[dict], modo_atribuicao: str) -> list[str]:
    if item.get("mode") != "osu":
        return []

    casadas: list[tuple[float, str]] = []
    for r in regras:
        metric = r["metric"]
        min_pct = float(r["min_pct"])
        target = r["target"].strip()
        if not target:
            continue
        val = float(item.get(metric) or 0.0)
        if val >= min_pct:
            casadas.append((val, target))

    if not casadas:
        return []

    if modo_atribuicao == "Todas que baterem":
        return list(dict.fromkeys(t for _, t in casadas))
    if modo_atribuicao == "Ordem das regras (1ª)":
        return [casadas[0][1]]
    casadas.sort(key=lambda x: x[0], reverse=True)
    return [casadas[0][1]]


class OsuWebAuthSession:
    """Autentica no osu.ppy.sh via usuário, senha e código/link de verificação 2FA."""

    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def _extrair_tokens(self, html_texto: str) -> tuple[str, str]:
        meta_csrf = ""
        m = re.search(r'<meta[^>]+name=["\']csrf-token["\'][^>]+content=["\']([^"\']+)["\']', html_texto, re.I)
        if not m:
            m = re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+name=["\']csrf-token["\']', html_texto, re.I)
        if m:
            meta_csrf = m.group(1).strip()

        xsrf = ""
        for c in self.jar:
            if c.name == "XSRF-TOKEN":
                xsrf = urllib.parse.unquote(c.value)
                break

        return (meta_csrf or xsrf), xsrf

    def _obter_osu_session_valor(self) -> str:
        for c in self.jar:
            if c.name == "osu_session" and c.value:
                return c.value
        return ""

    def _get_pagina(self, url: str) -> tuple[str, str]:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": HEADERS["User-Agent"],
                "Accept": "text/html,application/xhtml+xml,application/json",
            },
        )
        with self.opener.open(req, timeout=15) as resp:
            final_url = resp.geturl() or url
            body = resp.read().decode("utf-8", errors="ignore")
            return final_url, body

    def _post_form(self, url: str, data: dict, csrf: str, xsrf: str, referer: str = "https://osu.ppy.sh/home") -> tuple[int, str, str]:
        payload = urllib.parse.urlencode(data).encode("utf-8")
        headers = {
            "User-Agent": HEADERS["User-Agent"],
            "Origin": "https://osu.ppy.sh",
            "Referer": referer,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Accept": "application/json, text/html, */*",
            "X-Requested-With": "XMLHttpRequest",
        }
        if csrf:
            headers["X-CSRF-TOKEN"] = csrf
        if xsrf:
            headers["X-XSRF-TOKEN"] = xsrf

        req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
        with self.opener.open(req, timeout=15) as resp:
            return resp.status, (resp.geturl() or url), resp.read().decode("utf-8", errors="ignore")

    def _session_pode_baixar(self) -> bool:
        osu_sess = self._obter_osu_session_valor()
        if not osu_sess:
            return False
        res = testar_um_mirror(
            "osu! Oficial",
            "https://osu.ppy.sh/beatmapsets/{set_id}/download",
            osu_cookie=f"osu_session={osu_sess}",
        )
        return bool(res.get("ok"))

    def _interpretar_erro_http(self, exc: urllib.error.HTTPError) -> str:
        try:
            body = exc.read().decode("utf-8", errors="ignore")
        except Exception:
            body = ""

        low = body.lower()
        if "captcha" in low or "turnstile" in low or "attention required" in low or "cloudflare" in low:
            return (
                "O osu.ppy.sh solicitou verificação CAPTCHA/anti-bot.\n"
                "Nesse caso, faça login pelo navegador e cole o cookie osu_session."
            )

        try:
            j = json.loads(body)
            if isinstance(j, dict):
                if j.get("error"):
                    return str(j["error"])
                if j.get("message"):
                    return str(j["message"])
                if isinstance(j.get("errors"), dict):
                    msgs = []
                    for v in j["errors"].values():
                        if isinstance(v, list):
                            msgs.extend(str(x) for x in v)
                        else:
                            msgs.append(str(v))
                    if msgs:
                        return " ".join(msgs)
        except Exception:
            pass

        return f"Erro HTTP {exc.code} ao comunicar com osu.ppy.sh."

    def login(self, username: str, password: str) -> tuple[str, str]:
        _, html_home = self._get_pagina("https://osu.ppy.sh/home")
        csrf, xsrf = self._extrair_tokens(html_home)
        if not csrf and not xsrf:
            raise RuntimeError("Não foi possível obter o token CSRF do osu.ppy.sh.")

        try:
            self._post_form(
                "https://osu.ppy.sh/session",
                {"_token": csrf, "username": username, "password": password},
                csrf=csrf,
                xsrf=xsrf,
                referer="https://osu.ppy.sh/home",
            )
        except urllib.error.HTTPError as exc:
            raise RuntimeError(self._interpretar_erro_http(exc)) from exc

        if self._session_pode_baixar():
            return "OK", self._obter_osu_session_valor()

        final_url, html_check = self._get_pagina("https://osu.ppy.sh/home/account/edit")
        low = html_check.lower()
        if "/verify" in final_url.lower() or "verification" in low or "reissue-code" in low or self._obter_osu_session_valor():
            m_user = re.search(r'<script[^>]+id=["\']json-user["\'][^>]*>(.*?)</script>', html_check, re.S)
            if m_user:
                conteudo_user = m_user.group(1).strip()
                if conteudo_user == "null" and "/verify" not in final_url.lower():
                    raise RuntimeError("Login não confirmado pelo osu! (possível usuário/senha inválidos ou CAPTCHA).")
            return "NEEDS_2FA", ""

        raise RuntimeError("Não foi possível iniciar sessão no osu.ppy.sh.")

    def verificar_codigo(self, codigo_ou_link: str) -> str:
        texto = codigo_ou_link.strip()
        if not texto:
            raise RuntimeError("Informe o código de verificação ou o link do e-mail.")

        if texto.startswith("http://") or texto.startswith("https://"):
            try:
                self._get_pagina(texto)
            except urllib.error.HTTPError as exc:
                raise RuntimeError(self._interpretar_erro_http(exc)) from exc
        else:
            codigo = texto.replace(" ", "")
            _, html_home = self._get_pagina("https://osu.ppy.sh/home")
            csrf, xsrf = self._extrair_tokens(html_home)

            ultimo_erro = None
            verificado = False
            for campo in ("verification_key", "key", "code"):
                try:
                    self._post_form(
                        "https://osu.ppy.sh/home/account/verify",
                        {"_token": csrf, campo: codigo},
                        csrf=csrf,
                        xsrf=xsrf,
                        referer="https://osu.ppy.sh/home/account/verify",
                    )
                    verificado = True
                    break
                except urllib.error.HTTPError as exc:
                    msg = self._interpretar_erro_http(exc)
                    ultimo_erro = msg
                    if exc.code == 422 and ("required" in msg.lower() or "obrigatório" in msg.lower()):
                        continue
                    raise RuntimeError(msg) from exc

            if not verificado and ultimo_erro:
                raise RuntimeError(ultimo_erro)

        if self._session_pode_baixar():
            return self._obter_osu_session_valor()

        raise RuntimeError(
            "O código foi enviado, mas a sessão ainda não liberou o download no osu.ppy.sh.\n"
            "Se recebeu um link no e-mail, tente colar o link completo aqui."
        )

    def reenviar_codigo(self) -> None:
        _, html_home = self._get_pagina("https://osu.ppy.sh/home")
        csrf, xsrf = self._extrair_tokens(html_home)
        try:
            self._post_form(
                "https://osu.ppy.sh/home/account/reissue-code",
                {"_token": csrf},
                csrf=csrf,
                xsrf=xsrf,
                referer="https://osu.ppy.sh/home/account/verify",
            )
        except urllib.error.HTTPError as exc:
            raise RuntimeError(self._interpretar_erro_http(exc)) from exc


class OsuLoginDialog(tk.Toplevel):
    """Modal para login no osu.ppy.sh com usuário, senha e código 2FA/e-mail."""

    def __init__(self, parent, on_success):
        super().__init__(parent)
        self.title("Entrar no osu! Oficial (osu.ppy.sh)")
        self.geometry("460x340")
        self.minsize(360, 300)
        self.transient(parent)
        self.grab_set()

        self.on_success = on_success
        self.auth_session = OsuWebAuthSession()
        self.ocupado = False

        self.user_var = tk.StringVar()
        self.pass_var = tk.StringVar()
        self.code_var = tk.StringVar()
        self.msg_var = tk.StringVar(value="Entre com seu usuário e senha do osu! (a senha não é salva).")

        self._montar()

    def _montar(self):
        frm = ttk.Frame(self, padding=14)
        frm.pack(fill="both", expand=True)

        ttk.Label(frm, text="Usuário ou e-mail:").pack(anchor="w")
        self.entry_user = ttk.Entry(frm, textvariable=self.user_var)
        self.entry_user.pack(fill="x", pady=(2, 8))

        ttk.Label(frm, text="Senha:").pack(anchor="w")
        self.entry_pass = ttk.Entry(frm, textvariable=self.pass_var, show="•")
        self.entry_pass.pack(fill="x", pady=(2, 8))

        btn_login_row = ttk.Frame(frm)
        btn_login_row.pack(fill="x", pady=(0, 10))
        self.btn_entrar = ttk.Button(btn_login_row, text="Entrar", command=self._fazer_login_thread)
        self.btn_entrar.pack(side="right")

        self.sep = ttk.Separator(frm, orient="horizontal")
        self.sep.pack(fill="x", pady=(0, 8))

        ttk.Label(frm, text="Código de verificação (e-mail / 2FA) ou link do e-mail:").pack(anchor="w")
        self.entry_code = ttk.Entry(frm, textvariable=self.code_var, state="disabled")
        self.entry_code.pack(fill="x", pady=(2, 8))

        btn_2fa_row = ttk.Frame(frm)
        btn_2fa_row.pack(fill="x", pady=(0, 8))
        self.btn_reenviar = ttk.Button(
            btn_2fa_row,
            text="Reenviar código",
            command=self._reenviar_thread,
            state="disabled",
        )
        self.btn_reenviar.pack(side="left")

        self.btn_verificar = ttk.Button(
            btn_2fa_row,
            text="Confirmar código",
            command=self._verificar_codigo_thread,
            state="disabled",
        )
        self.btn_verificar.pack(side="right")

        ttk.Label(frm, textvariable=self.msg_var, wraplength=420, foreground="#333333").pack(anchor="w", pady=(4, 0))
        self.entry_user.focus_set()

    def _set_estado_botoes(self, ocupado: bool, em_2fa: bool = False):
        self.ocupado = ocupado
        self.btn_entrar.config(state="disabled" if ocupado else "normal")
        self.entry_user.config(state="disabled" if (ocupado or em_2fa) else "normal")
        self.entry_pass.config(state="disabled" if (ocupado or em_2fa) else "normal")
        estado_2fa = "normal" if (em_2fa and not ocupado) else "disabled"
        self.entry_code.config(state=estado_2fa)
        self.btn_verificar.config(state=estado_2fa)
        self.btn_reenviar.config(state=estado_2fa)

    def _fazer_login_thread(self):
        if self.ocupado:
            return
        usuario = self.user_var.get().strip()
        senha = self.pass_var.get()
        if not usuario or not senha:
            messagebox.showwarning("Campos obrigatórios", "Preencha usuário e senha.", parent=self)
            return

        self._set_estado_botoes(True, em_2fa=False)
        self.msg_var.set("Conectando ao osu.ppy.sh...")

        def tarefa():
            try:
                status, osu_sess = self.auth_session.login(usuario, senha)
                if status == "OK":
                    self.after(0, lambda: self._concluir(osu_sess))
                else:
                    def pedir_2fa():
                        self._set_estado_botoes(False, em_2fa=True)
                        self.msg_var.set("Código pedido! Confira seu e-mail (ou app 2FA) e cole o código ou link abaixo.")
                        self.entry_code.focus_set()

                    self.after(0, pedir_2fa)
            except Exception as exc:
                def erro():
                    self._set_estado_botoes(False, em_2fa=False)
                    self.msg_var.set("Falha no login.")
                    messagebox.showerror("Erro no login", str(exc), parent=self)

                self.after(0, erro)

        threading.Thread(target=tarefa, daemon=True).start()

    def _verificar_codigo_thread(self):
        if self.ocupado:
            return
        codigo = self.code_var.get().strip()
        if not codigo:
            messagebox.showwarning("Código vazio", "Digite o código ou cole o link do e-mail.", parent=self)
            return

        self._set_estado_botoes(True, em_2fa=True)
        self.msg_var.set("Validando código de verificação...")

        def tarefa():
            try:
                osu_sess = self.auth_session.verificar_codigo(codigo)
                self.after(0, lambda: self._concluir(osu_sess))
            except Exception as exc:
                def erro():
                    self._set_estado_botoes(False, em_2fa=True)
                    self.msg_var.set("Código recusado. Confira e tente novamente.")
                    messagebox.showerror("Erro na verificação", str(exc), parent=self)

                self.after(0, erro)

        threading.Thread(target=tarefa, daemon=True).start()

    def _reenviar_thread(self):
        if self.ocupado:
            return
        self._set_estado_botoes(True, em_2fa=True)
        self.msg_var.set("Solicitando novo código...")

        def tarefa():
            try:
                self.auth_session.reenviar_codigo()
                def ok():
                    self._set_estado_botoes(False, em_2fa=True)
                    self.msg_var.set("Novo código enviado para o seu e-mail!")

                self.after(0, ok)
            except Exception as exc:
                def erro():
                    self._set_estado_botoes(False, em_2fa=True)
                    messagebox.showerror("Erro ao reenviar", str(exc), parent=self)

                self.after(0, erro)

        threading.Thread(target=tarefa, daemon=True).start()

    def _concluir(self, osu_sess: str):
        self.on_success(osu_sess)
        self.destroy()


def obter_todos_mirrors(no_video: bool = False, incluir_oficial: bool = False) -> list[tuple[str, str]]:
    mirrors: list[tuple[str, str]] = []
    if incluir_oficial:
        url_osu = (
            "https://osu.ppy.sh/beatmapsets/{set_id}/download?noVideo=1"
            if no_video
            else "https://osu.ppy.sh/beatmapsets/{set_id}/download"
        )
        mirrors.append(("osu! Oficial", url_osu))

    if no_video:
        mirrors.extend(
            [
                ("Nerinyan", "https://api.nerinyan.moe/d/{set_id}?noVideo=true"),
                ("Hinamizawa", "https://mirror.hinamizawa.ai/api/v1/hinai/d/{set_id}?novideo=1"),
                ("Sayobot", "https://dl.sayobot.cn/beatmaps/download/novideo/{set_id}"),
                ("Sayobot (txy1)", "https://txy1.sayobot.cn/beatmaps/download/novideo/{set_id}"),
                ("Catboy", "https://catboy.best/d/{set_id}"),
                ("osu.direct", "https://osu.direct/api/d/{set_id}"),
                ("osudl", "https://osudl.org/s/{set_id}"),
                ("Beatconnect", "https://beatconnect.io/b/{set_id}"),
            ]
        )
    else:
        mirrors.extend(
            [
                ("Nerinyan", "https://api.nerinyan.moe/d/{set_id}"),
                ("Hinamizawa", "https://mirror.hinamizawa.ai/api/v1/hinai/d/{set_id}"),
                ("Catboy", "https://catboy.best/d/{set_id}"),
                ("osu.direct", "https://osu.direct/api/d/{set_id}"),
                ("osudl", "https://osudl.org/s/{set_id}"),
                ("Beatconnect", "https://beatconnect.io/b/{set_id}"),
                ("Sayobot", "https://dl.sayobot.cn/beatmaps/download/full/{set_id}"),
                ("Sayobot (txy1)", "https://txy1.sayobot.cn/beatmaps/download/full/{set_id}"),
            ]
        )
    return mirrors


def _montar_request_download(nome_mirror: str, url: str, set_id: int, osu_cookie: str = "") -> urllib.request.Request:
    headers = {
        "User-Agent": HEADERS["User-Agent"],
        "Accept": "*/*",
    }
    if nome_mirror == "osu! Oficial":
        headers["Referer"] = f"https://osu.ppy.sh/beatmapsets/{set_id}"
        if osu_cookie:
            headers["Cookie"] = osu_cookie
    return urllib.request.Request(url, headers=headers)


def testar_um_mirror(nome: str, template: str, osu_cookie: str = "") -> dict:
    """Mede latência (TTFB) e taxa de transferência baixando até 512 KB do beatmapset #1."""
    set_teste = 1
    url = template.format(set_id=set_teste)
    req = _montar_request_download(nome, url, set_teste, osu_cookie=osu_cookie)
    t0 = time.perf_counter()

    try:
        with _OPENER.open(req, timeout=8) as resp:
            final_url = (resp.geturl() or "").lower()
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if nome == "osu! Oficial" and (
                "/login" in final_url or "/session" in final_url or "/verify" in final_url or "text/html" in ctype
            ):
                return {"nome": nome, "template": template, "ok": False, "motivo": "Auth expirada/pendente", "kbps": 0.0, "ms": 9999}

            primeiro = resp.read(65536)
            ttfb_ms = int((time.perf_counter() - t0) * 1000)

            if not primeiro or primeiro[:2] != b"PK" or "text/html" in ctype:
                motivo = "Auth inválida" if nome == "osu! Oficial" else "Resposta não-ZIP"
                return {"nome": nome, "template": template, "ok": False, "motivo": motivo, "kbps": 0.0, "ms": ttfb_ms}

            total_bytes = len(primeiro)
            limite_bytes = 524288
            while total_bytes < limite_bytes and (time.perf_counter() - t0) < 3.5:
                bloco = resp.read(65536)
                if not bloco:
                    break
                total_bytes += len(bloco)

            duracao = max(time.perf_counter() - t0, 0.01)
            kbps = (total_bytes / 1024.0) / duracao
            return {"nome": nome, "template": template, "ok": True, "motivo": "OK", "kbps": kbps, "ms": ttfb_ms}
    except urllib.error.HTTPError as exc:
        motivo = "Auth inválida" if (nome == "osu! Oficial" and exc.code in (401, 403)) else f"HTTP {exc.code}"
        return {"nome": nome, "template": template, "ok": False, "motivo": motivo, "kbps": 0.0, "ms": 9999}
    except Exception:
        return {"nome": nome, "template": template, "ok": False, "motivo": "Timeout/Offline", "kbps": 0.0, "ms": 9999}


def benchmark_mirrors(no_video: bool = False, osu_cookie: str = "") -> list[dict]:
    cookie_norm = normalizar_cookie_osu(osu_cookie)
    lista = obter_todos_mirrors(no_video=no_video, incluir_oficial=bool(cookie_norm))
    resultados: list[dict] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(lista)) as pool:
        futs = [pool.submit(testar_um_mirror, nome, tmpl, cookie_norm) for nome, tmpl in lista]
        for fut in concurrent.futures.as_completed(futs):
            resultados.append(fut.result())

    resultados.sort(key=lambda r: (r["ok"], r["kbps"], -r["ms"]), reverse=True)
    return resultados


def formatar_resumo_mirrors(resultados: list[dict]) -> str:
    partes = []
    for r in resultados:
        if r["ok"]:
            vel = f"{r['kbps'] / 1024:.1f} MB/s" if r["kbps"] >= 1024 else f"{r['kbps']:.0f} KB/s"
            partes.append(f"{r['nome']}: {vel} ({r['ms']}ms)")
        else:
            partes.append(f"{r['nome']}: {r['motivo']}")
    return " | ".join(partes)


class MirrorRouter:
    """Mantém os mirrors ordenados por velocidade e evita mirrors em cooldown/erro."""

    def __init__(self, mirrors_ordenados: list[tuple[str, str]]):
        self._lock = threading.Lock()
        self._mirrors = mirrors_ordenados
        self._cooldown_until: dict[str, float] = {}
        self._disabled: set[str] = set()
        self._osu_sem = threading.Semaphore(2)

    def candidatos(self) -> list[tuple[str, str]]:
        agora = time.monotonic()
        disponiveis: list[tuple[str, str]] = []
        em_cooldown: list[tuple[float, str, str]] = []
        with self._lock:
            for nome, tmpl in self._mirrors:
                if nome in self._disabled:
                    continue
                until = self._cooldown_until.get(nome, 0.0)
                if agora >= until:
                    disponiveis.append((nome, tmpl))
                else:
                    em_cooldown.append((until, nome, tmpl))
        em_cooldown.sort(key=lambda x: x[0])
        return disponiveis + [(nome, tmpl) for _, nome, tmpl in em_cooldown]

    def marcar_cooldown(self, nome: str, segundos: float) -> None:
        with self._lock:
            self._cooldown_until[nome] = max(self._cooldown_until.get(nome, 0.0), time.monotonic() + segundos)

    def desabilitar(self, nome: str) -> None:
        with self._lock:
            self._disabled.add(nome)

    def semaforo(self, nome: str) -> threading.Semaphore | None:
        return self._osu_sem if nome == "osu! Oficial" else None


def descobrir_pasta_stable() -> Path | None:
    home = Path.home()
    candidatos = [
        home / ".local/share/osu-wine/osu!",
        home / ".local/share/osu!/drive_c/osu!",
        home / "Games/osu!/drive_c/osu!",
        Path("C:/Users") / os.getenv("USERNAME", "") / "AppData/Local/osu!",
    ]
    for p in candidatos:
        if (p / "osu!.exe").exists() or (p / "collection.db").exists() or (p / "osu!.db").exists():
            return p
    return None


def write_uleb128(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value != 0:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            break
    return bytes(out)


def read_uleb128(f) -> int:
    result = 0
    shift = 0
    while True:
        b = f.read(1)
        if not b:
            raise EOFError("Fim inesperado ao ler ULEB128")
        byte = b[0]
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            break
        shift += 7
    return result


def write_osu_string(text: str) -> bytes:
    if not text:
        return b"\x00"
    raw = text.encode("utf-8")
    return b"\x0b" + write_uleb128(len(raw)) + raw


def read_osu_string(f) -> str:
    flag = f.read(1)
    if not flag or flag == b"\x00":
        return ""
    if flag != b"\x0b":
        raise ValueError(f"Flag de string inesperada: {flag!r}")
    length = read_uleb128(f)
    return f.read(length).decode("utf-8")


def ler_collection_db(db_path: Path) -> tuple[int, dict[str, list[str]]]:
    with open(db_path, "rb") as f:
        version = struct.unpack("<i", f.read(4))[0]
        count = struct.unpack("<i", f.read(4))[0]
        collections: dict[str, list[str]] = {}
        for _ in range(count):
            name = read_osu_string(f)
            map_count = struct.unpack("<i", f.read(4))[0]
            hashes = [read_osu_string(f) for _ in range(map_count)]
            collections[name] = hashes
    return version, collections


def salvar_collection_db(db_path: Path, version: int, collections: dict[str, list[str]], backup: bool = True):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if backup and db_path.exists():
        shutil.copy2(db_path, db_path.with_suffix(".db.bak"))

    with open(db_path, "wb") as f:
        f.write(struct.pack("<i", version))
        f.write(struct.pack("<i", len(collections)))
        for name, hashes in collections.items():
            unique_hashes = list(dict.fromkeys(hashes))
            f.write(write_osu_string(name))
            f.write(struct.pack("<i", len(unique_hashes)))
            for h in unique_hashes:
                f.write(write_osu_string(h))


def extrair_hashes_osz(arquivos_osz: list[Path], songs_dir: Path | None = None) -> tuple[list[str], int]:
    hashes: list[str] = []
    copiados = 0

    for arq in arquivos_osz:
        with zipfile.ZipFile(arq, "r") as zf:
            for nome_interno in zf.namelist():
                if nome_interno.lower().endswith(".osu"):
                    md5 = hashlib.md5(zf.read(nome_interno)).hexdigest()
                    hashes.append(md5)

        if songs_dir is not None:
            songs_dir.mkdir(parents=True, exist_ok=True)
            destino = songs_dir / arq.name
            if not destino.exists():
                shutil.copy2(arq, destino)
                copiados += 1

    return hashes, copiados


def parse_osu_metadata(raw_bytes: bytes, filename: str) -> dict:
    """Extrai md5, BeatmapID e Version de um arquivo .osu."""
    md5 = hashlib.md5(raw_bytes).hexdigest().lower()
    beatmap_id: int | None = None
    version = ""

    texto = raw_bytes.decode("utf-8", errors="ignore")
    na_secao = False
    for linha in texto.splitlines():
        s = linha.strip()
        if not s:
            continue
        if s.startswith("[") and s.endswith("]"):
            if na_secao:
                break
            na_secao = s.lower() == "[metadata]"
            continue
        if na_secao and ":" in s:
            chave, valor = s.split(":", 1)
            c = chave.strip().lower()
            v = valor.strip()
            if c == "beatmapid":
                try:
                    bid = int(v)
                    if bid > 0:
                        beatmap_id = bid
                except ValueError:
                    pass
            elif c == "version":
                version = v

    return {
        "md5": md5,
        "beatmap_id": beatmap_id,
        "version": version,
        "filename": Path(filename).name.lower(),
    }


def ler_metadados_osu_de_osz(osz_path: Path) -> list[dict]:
    entries: list[dict] = []
    with zipfile.ZipFile(osz_path, "r") as zf:
        for nome_interno in zf.namelist():
            if nome_interno.lower().endswith(".osu"):
                entries.append(parse_osu_metadata(zf.read(nome_interno), nome_interno))
    return entries


def ler_metadados_osu_de_pasta(pasta: Path) -> list[dict]:
    entries: list[dict] = []
    with os.scandir(pasta) as it:
        for entry in it:
            if entry.is_file() and entry.name.lower().endswith(".osu"):
                with open(entry.path, "rb") as f:
                    entries.append(parse_osu_metadata(f.read(), entry.name))
    return entries


def indexar_sets_locais(songs_dir: Path) -> dict[int, list[Path]]:
    """Varre Songs/ UMA única vez com os.scandir e indexa pastas/.osz por set_id."""
    indice: dict[int, list[Path]] = {}
    if not songs_dir.exists():
        return indice

    padrao = re.compile(r"^(\d+)(?:$|[ \-_])")
    with os.scandir(songs_dir) as it:
        for entry in it:
            m = padrao.match(entry.name)
            if not m:
                continue
            if entry.is_dir() or (entry.is_file() and entry.name.lower().endswith(".osz")):
                set_id = int(m.group(1))
                indice.setdefault(set_id, []).append(Path(entry.path))
    return indice


def ler_entradas_caminhos_set(caminhos: list[Path]) -> list[dict]:
    entradas: list[dict] = []
    for p in caminhos:
        try:
            if p.is_dir():
                entradas.extend(ler_metadados_osu_de_pasta(p))
            elif p.is_file() and p.suffix.lower() == ".osz":
                entradas.extend(ler_metadados_osu_de_osz(p))
        except Exception:
            continue
    return entradas


def sanitizar_nome_arquivo(texto: str) -> str:
    return re.sub(r'[\\/:*?"<>|]+', "", texto).strip()


def casar_dificuldade_especifica(diff_item: dict, entradas_osu: list[dict]) -> str | None:
    if not entradas_osu:
        return None

    alvo_md5 = (diff_item.get("md5") or "").strip().lower()
    alvo_bm_id = diff_item.get("bm_id")
    alvo_diff = (diff_item.get("diff") or "").strip()

    if alvo_md5:
        for e in entradas_osu:
            if e["md5"] == alvo_md5:
                return e["md5"]

    if alvo_bm_id is not None:
        for e in entradas_osu:
            if e["beatmap_id"] == alvo_bm_id:
                return e["md5"]

    if alvo_diff:
        diff_lower = alvo_diff.lower()
        for e in entradas_osu:
            if e["version"].strip().lower() == diff_lower:
                return e["md5"]

        diff_sanitizado = sanitizar_nome_arquivo(alvo_diff).lower()
        if diff_sanitizado:
            for e in entradas_osu:
                if f"[{diff_lower}]" in e["filename"] or f"[{diff_sanitizado}]" in e["filename"]:
                    return e["md5"]

    return None


def deletar_mapas_por_hashes(
    songs_dir: Path,
    target_hashes: set[str],
    protected_hashes: set[str] | None = None,
) -> tuple[int, set[str], int]:
    """
    Apaga de Songs/ apenas pastas ou .osz que contenham hashes de `target_hashes`
    e NÃO possuam NENHUM hash presente em `protected_hashes` (outras coleções).
    Retorna: (sets_removidos, hashes_removidos, sets_protegidos_pulados).
    """
    if not songs_dir.exists() or not target_hashes:
        return 0, set(), 0

    target_lower = {h.lower() for h in target_hashes if h}
    protected_lower = {h.lower() for h in (protected_hashes or set()) if h}

    removidos = 0
    protegidos = 0
    hashes_removidos: set[str] = set()

    for item in list(songs_dir.iterdir()):
        if item.is_dir():
            hashes_na_pasta: set[str] = set()
            for root_dir, _dirs, files in os.walk(item):
                for fname in files:
                    if fname.lower().endswith(".osu"):
                        try:
                            fpath = Path(root_dir) / fname
                            md5 = hashlib.md5(fpath.read_bytes()).hexdigest().lower()
                            hashes_na_pasta.add(md5)
                        except Exception:
                            continue

            bateu_alvo = hashes_na_pasta & target_lower
            if bateu_alvo:
                if hashes_na_pasta & protected_lower:
                    protegidos += 1
                else:
                    shutil.rmtree(item)
                    removidos += 1
                    hashes_removidos.update(bateu_alvo)

        elif item.is_file() and item.suffix.lower() == ".osz":
            hashes_no_osz: set[str] = set()
            try:
                with zipfile.ZipFile(item, "r") as zf:
                    for nome_interno in zf.namelist():
                        if nome_interno.lower().endswith(".osu"):
                            md5 = hashlib.md5(zf.read(nome_interno)).hexdigest().lower()
                            hashes_no_osz.add(md5)
            except zipfile.BadZipFile:
                continue

            bateu_alvo = hashes_no_osz & target_lower
            if bateu_alvo:
                if hashes_no_osz & protected_lower:
                    protegidos += 1
                else:
                    item.unlink()
                    removidos += 1
                    hashes_removidos.update(bateu_alvo)

    return removidos, hashes_removidos, protegidos


def extrair_id_colecao(link_ou_id: str) -> str:
    texto = link_ou_id.strip().rstrip("/")
    if not texto:
        return ""
    if texto.isdigit():
        return texto
    m = re.search(r"/collections/(\d+)", texto)
    if m:
        return m.group(1)
    for parte in reversed(texto.split("/")):
        parte_limpa = parte.split("?")[0]
        if parte_limpa.isdigit():
            return parte_limpa
    return ""


def _http_get_json(url: str, timeout: int = 15) -> dict | list:
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _http_get_text(url: str, timeout: int = 15) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": HEADERS["User-Agent"],
            "Accept": "text/html,application/xhtml+xml,application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="ignore")


def _normalizar_modo(val) -> str:
    if val is None:
        return ""
    chave = str(val).strip().lower()
    return MODOS_MAP.get(chave, chave if not chave.isdigit() else "")


def _extrair_campos_bm(
    bm: dict,
    artist_padrao: str = "",
    title_padrao: str = "",
    set_id_padrao: int | None = None,
    bpm_padrao=None,
) -> dict | None:
    bset_obj = bm.get("beatmapset") if isinstance(bm.get("beatmapset"), dict) else {}

    set_id = (
        bm.get("beatmapset_id")
        or bm.get("beatmapsetId")
        or bm.get("set_id")
        or bset_obj.get("id")
        or set_id_padrao
    )
    set_id_int: int | None = None
    if set_id is not None:
        try:
            val_int = int(set_id)
            if val_int > 0:
                set_id_int = val_int
        except (TypeError, ValueError):
            pass

    bm_id_raw = bm.get("id") if bm.get("id") is not None else bm.get("beatmap_id")
    try:
        bm_id = int(bm_id_raw) if bm_id_raw is not None else None
    except (TypeError, ValueError):
        bm_id = None

    md5 = (bm.get("checksum") or bm.get("md5") or "").strip().lower() or None

    if set_id_int is None and bm_id is None and md5 is None:
        return None

    artist = str(bset_obj.get("artist") or bm.get("artist") or artist_padrao or "").strip()
    title = str(bset_obj.get("title") or bm.get("title") or bm.get("artist_title") or title_padrao or "").strip()
    if artist and title:
        titulo = f"{artist} - {title}"
    elif title:
        titulo = title
    elif set_id_int is not None:
        titulo = f"Set {set_id_int}"
    else:
        titulo = f"Mapa ({md5[:8]})" if md5 else f"Beatmap #{bm_id}"

    diff = ""
    for k in ("version", "diff_name", "difficulty_name", "diff", "name"):
        v = bm.get(k)
        if isinstance(v, str) and v.strip():
            diff = v.strip()
            break
    if not diff and isinstance(bm.get("difficulty"), str) and bm["difficulty"].strip():
        diff = bm["difficulty"].strip()

    def pegar_float(chaves: tuple[str, ...], fallback=None, casas: int = 2) -> float | None:
        for k in chaves:
            if bm.get(k) is not None:
                try:
                    return round(float(bm[k]), casas)
                except (TypeError, ValueError):
                    pass
        if fallback is not None:
            try:
                return round(float(fallback), casas)
            except (TypeError, ValueError):
                pass
        return None

    sr = pegar_float(("difficulty_rating", "star_rating", "difficultyrating", "sr", "stars"))
    ar = pegar_float(("ar", "diff_approach"))
    cs = pegar_float(("cs", "diff_size"))
    od = pegar_float(("accuracy", "od", "diff_overall"))
    hp = pegar_float(("drain", "hp", "diff_drain"))
    bpm_fb = bset_obj.get("bpm") if bset_obj.get("bpm") is not None else bpm_padrao
    bpm = pegar_float(("bpm",), fallback=bpm_fb, casas=1)

    length_val = pegar_float(("total_length", "hit_length", "length"), casas=0)
    length = int(length_val) if length_val is not None else None

    mode_raw = bm.get("mode") if bm.get("mode") is not None else bm.get("mode_int")
    if mode_raw is None:
        mode_raw = bm.get("ruleset_id")
    mode = _normalizar_modo(mode_raw)

    return {
        "set_id": set_id_int,
        "bm_id": bm_id,
        "titulo": titulo,
        "diff": diff,
        "md5": md5,
        "sr": sr,
        "ar": ar,
        "cs": cs,
        "od": od,
        "hp": hp,
        "bpm": bpm,
        "length": length,
        "mode": mode,
    }


def _extrair_de_next_data(colecao_id: str) -> tuple[str | None, list[dict], list[dict]]:
    try:
        html = _http_get_text(f"https://osucollector.com/collections/{colecao_id}", timeout=15)
    except Exception:
        return None, [], []

    m = re.search(r'<script[^>]+id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        return None, [], []

    try:
        nd = json.loads(m.group(1))
    except Exception:
        return None, [], []

    page_props = nd.get("props", {}).get("pageProps", {})
    col = page_props.get("collection") if isinstance(page_props.get("collection"), dict) else {}
    nome = col.get("name") or page_props.get("name")
    bsets = col.get("beatmapsets") or page_props.get("beatmapsets") or []
    bms = col.get("beatmaps") or page_props.get("beatmaps") or []
    return (
        str(nome) if nome else None,
        [x for x in bsets if isinstance(x, dict)],
        [x for x in bms if isinstance(x, (dict, int))],
    )


def _buscar_metadata_set_por_url(url: str) -> dict | None:
    try:
        data = _http_get_json(url, timeout=8)
        if isinstance(data, dict) and (data.get("beatmaps") or data.get("title")):
            return data
    except Exception:
        pass
    return None


def _buscar_metadata_set_mirror(set_id: int) -> dict | None:
    for url in (
        f"https://catboy.best/api/v2/s/{set_id}",
        f"https://osu.direct/api/v2/s/{set_id}",
    ):
        res = _buscar_metadata_set_por_url(url)
        if res:
            return res
    return None


def _buscar_metadata_bm_mirror(bm_id: int) -> dict | None:
    for url in (
        f"https://catboy.best/api/v2/b/{bm_id}",
        f"https://osu.direct/api/v2/b/{bm_id}",
    ):
        try:
            data = _http_get_json(url, timeout=8)
            if isinstance(data, dict) and (data.get("version") or data.get("beatmapset_id") or data.get("id")):
                return data
        except Exception:
            continue
    return None


def _buscar_metadata_md5_mirror(md5: str) -> dict | None:
    for url in (
        f"https://catboy.best/api/v2/md5/{md5}",
        f"https://osu.direct/api/v2/md5/{md5}",
    ):
        try:
            data = _http_get_json(url, timeout=8)
            if isinstance(data, dict) and (data.get("version") or data.get("beatmapset_id") or data.get("id")):
                return data
        except Exception:
            continue
    return None


def _casar_bm_em_set_json(it: dict, bset: dict) -> dict | None:
    sub_bms = bset.get("beatmaps") or []
    for bm in sub_bms:
        if not isinstance(bm, dict):
            continue
        chk = (bm.get("checksum") or bm.get("md5") or "").strip().lower()
        bid = bm.get("id")
        try:
            bid_int = int(bid) if bid is not None else None
        except (TypeError, ValueError):
            bid_int = None

        if (it.get("md5") and chk == it["md5"]) or (it.get("bm_id") and bid_int == it["bm_id"]):
            return bm
    return None


def _aplicar_parsed_em_item(it: dict, parsed: dict) -> None:
    if parsed.get("set_id") and not it.get("set_id"):
        it["set_id"] = parsed["set_id"]
    if parsed.get("titulo") and (not it.get("titulo") or it["titulo"].startswith(("Set ", "Mapa (", "Beatmap #"))):
        it["titulo"] = parsed["titulo"]
    if parsed.get("diff"):
        it["diff"] = parsed["diff"]
    if parsed.get("mode"):
        it["mode"] = parsed["mode"]
    for campo in ("sr", "ar", "cs", "od", "hp", "bpm", "length"):
        if parsed.get(campo) is not None:
            it[campo] = parsed[campo]
    if not it.get("md5") and parsed.get("md5"):
        it["md5"] = parsed["md5"]
    if not it.get("bm_id") and parsed.get("bm_id"):
        it["bm_id"] = parsed["bm_id"]


def _hidratar_itens_faltantes(
    itens: list[dict],
    status_cb=None,
    cancel_event: threading.Event | None = None,
    incluir_stats_completos: bool = False,
) -> None:
    def checar_cancel():
        if cancel_event and cancel_event.is_set():
            raise BuscaCanceladaError()

    sets_incompletos: list[int] = []
    vistos: set[int] = set()
    itens_incompletos: list[dict] = []

    for it in itens:
        precisa = (
            not it.get("diff")
            or it.get("sr") is None
            or not it.get("mode")
            or not it.get("set_id")
            or it["titulo"].startswith(("Set ", "Mapa (", "Beatmap #"))
        )
        if incluir_stats_completos and not precisa:
            precisa = (
                it.get("ar") is None
                or it.get("bpm") is None
                or it.get("cs") is None
                or it.get("od") is None
                or it.get("length") is None
            )
        if precisa:
            itens_incompletos.append(it)
            sid = it.get("set_id")
            if sid is not None and sid not in vistos:
                vistos.add(sid)
                sets_incompletos.append(sid)

    if not itens_incompletos:
        return

    checar_cancel()
    cache_sets: dict[int, dict] = {}
    if sets_incompletos:
        total = len(sets_incompletos)
        concluidos = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            futuros = {pool.submit(_buscar_metadata_set_mirror, sid): sid for sid in sets_incompletos}
            for fut in concurrent.futures.as_completed(futuros):
                if cancel_event and cancel_event.is_set():
                    for p in futuros:
                        p.cancel()
                    raise BuscaCanceladaError()
                sid = futuros[fut]
                concluidos += 1
                if status_cb and (concluidos == 1 or concluidos % 5 == 0 or concluidos == total):
                    status_cb(f"Carregando detalhes das dificuldades ({concluidos}/{total})...")
                try:
                    res = fut.result()
                    if res:
                        cache_sets[sid] = res
                except Exception:
                    pass

    ainda_pendentes: list[dict] = []
    sids_tentar_od: set[int] = set()

    for it in itens_incompletos:
        sid = it.get("set_id")
        bset = cache_sets.get(sid) if sid is not None else None
        if bset:
            artist = str(bset.get("artist") or "").strip()
            title = str(bset.get("title") or "").strip()
            if artist and title:
                it["titulo"] = f"{artist} - {title}"
            elif title:
                it["titulo"] = title

            alvo_bm = _casar_bm_em_set_json(it, bset)
            if alvo_bm:
                parsed = _extrair_campos_bm(
                    alvo_bm,
                    artist_padrao=artist,
                    title_padrao=title,
                    set_id_padrao=sid,
                    bpm_padrao=bset.get("bpm"),
                )
                if parsed:
                    _aplicar_parsed_em_item(it, parsed)
                    continue
            if sid is not None:
                sids_tentar_od.add(sid)
        ainda_pendentes.append(it)

    if not ainda_pendentes:
        return

    checar_cancel()

    cache_od: dict[int, dict] = {}
    if sids_tentar_od:
        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            futs_od = {
                pool.submit(_buscar_metadata_set_por_url, f"https://osu.direct/api/v2/s/{sid}"): sid
                for sid in sids_tentar_od
            }
            for fut in concurrent.futures.as_completed(futs_od):
                if cancel_event and cancel_event.is_set():
                    for p in futs_od:
                        p.cancel()
                    raise BuscaCanceladaError()
                sid = futs_od[fut]
                try:
                    res = fut.result()
                    if res:
                        cache_od[sid] = res
                except Exception:
                    pass

    pendentes_md5_bm: list[dict] = []
    for it in ainda_pendentes:
        sid = it.get("set_id")
        bset_od = cache_od.get(sid) if sid is not None else None
        if bset_od:
            artist = str(bset_od.get("artist") or "").strip()
            title = str(bset_od.get("title") or "").strip()
            alvo_bm = _casar_bm_em_set_json(it, bset_od)
            if alvo_bm:
                parsed = _extrair_campos_bm(
                    alvo_bm,
                    artist_padrao=artist,
                    title_padrao=title,
                    set_id_padrao=sid,
                    bpm_padrao=bset_od.get("bpm"),
                )
                if parsed:
                    _aplicar_parsed_em_item(it, parsed)
                    continue
        pendentes_md5_bm.append(it)

    if not pendentes_md5_bm:
        return

    checar_cancel()

    def resolver_individual(it: dict) -> tuple[dict, dict | None]:
        if cancel_event and cancel_event.is_set():
            return it, None
        extra = None
        if it.get("md5"):
            extra = _buscar_metadata_md5_mirror(it["md5"])
        if not extra and it.get("bm_id") and not (cancel_event and cancel_event.is_set()):
            extra = _buscar_metadata_bm_mirror(it["bm_id"])
        return it, extra

    total_p = len(pendentes_md5_bm)
    done_p = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        futs_ind = [pool.submit(resolver_individual, it) for it in pendentes_md5_bm]
        for fut in concurrent.futures.as_completed(futs_ind):
            if cancel_event and cancel_event.is_set():
                for p in futs_ind:
                    p.cancel()
                raise BuscaCanceladaError()
            done_p += 1
            if status_cb and (done_p == 1 or done_p % 5 == 0 or done_p == total_p):
                status_cb(f"Resolvendo metadados extras ({done_p}/{total_p})...")
            it, extra = fut.result()
            sid = it.get("set_id")
            if extra:
                parsed = _extrair_campos_bm(extra, set_id_padrao=sid)
                if parsed:
                    _aplicar_parsed_em_item(it, parsed)
                    continue

            bset = cache_sets.get(sid) if sid is not None else None
            if bset and not it.get("diff"):
                sub_bms = [x for x in (bset.get("beatmaps") or []) if isinstance(x, dict)]
                if len(sub_bms) == 1:
                    artist = str(bset.get("artist") or "").strip()
                    title = str(bset.get("title") or "").strip()
                    parsed = _extrair_campos_bm(
                        sub_bms[0],
                        artist_padrao=artist,
                        title_padrao=title,
                        set_id_padrao=sid,
                        bpm_padrao=bset.get("bpm"),
                    )
                    if parsed:
                        _aplicar_parsed_em_item(it, parsed)


def buscar_dados_collector(colecao_id: str, status_cb=None, cancel_event: threading.Event | None = None) -> tuple[str, list[dict]]:
    def checar_cancel():
        if cancel_event and cancel_event.is_set():
            raise BuscaCanceladaError()

    checar_cancel()
    client_main = _KeepAliveJsonClient("osucollector.com", timeout=15)
    meta = None
    ultimo_erro = None

    try:
        try:
            data = client_main.get_json(f"/api/collections/{colecao_id}")
            if isinstance(data, dict):
                meta = data
        except Exception as exc:
            ultimo_erro = exc

        checar_cancel()
        if meta is None:
            try:
                data = _http_get_json(f"https://api.osucollector.com/collections/{colecao_id}", timeout=15)
                if isinstance(data, dict):
                    meta = data
            except Exception as exc:
                ultimo_erro = exc

        if meta is None:
            raise RuntimeError(f"Não foi possível buscar a coleção no osu!Collector: {ultimo_erro}")

        nome_col = str(meta.get("name") or f"osu!Collector #{colecao_id}")

        allowed_bm_ids: set[int] = set()
        allowed_checksums: set[str] = set()
        raw_meta_bms = meta.get("beatmaps") or meta.get("collectionBeatmaps") or []
        for entry in raw_meta_bms:
            if isinstance(entry, int):
                allowed_bm_ids.add(entry)
            elif isinstance(entry, dict):
                bid = entry.get("id") if entry.get("id") is not None else entry.get("beatmap_id")
                if bid is not None:
                    try:
                        allowed_bm_ids.add(int(bid))
                    except (TypeError, ValueError):
                        pass
                chk = (entry.get("checksum") or entry.get("md5") or "").strip().lower()
                if chk:
                    allowed_checksums.add(chk)

        beatmapsets: list[dict] = []
        paginated_candidates = [
            ("osucollector.com", f"/api/collections/{colecao_id}/beatmapsetsV2", {"perPage": "100"}),
            ("osucollector.com", f"/api/collections/{colecao_id}/beatmapsetsV2", {"perPage": "50"}),
            ("osucollector.com", f"/api/collections/{colecao_id}/beatmapsetsV2", {}),
            ("osucollector.com", f"/api/collections/{colecao_id}/beatmapsets", {}),
            ("api.osucollector.com", f"/collections/{colecao_id}/beatmapsetsV2", {}),
        ]

        for host, base_path, base_params in paginated_candidates:
            checar_cancel()
            temp_sets: list[dict] = []
            cursor: str | None = None
            seen_cursors: set[str] = set()
            pagina = 0
            sucesso_endpoint = False
            client_pag = client_main if host == "osucollector.com" else _KeepAliveJsonClient(host, timeout=15)

            try:
                while True:
                    checar_cancel()
                    pagina += 1
                    if status_cb:
                        status_cb(
                            f"Buscando coleção #{colecao_id} (página {pagina}, {len(temp_sets)} sets carregados)..."
                        )

                    params = dict(base_params)
                    if cursor:
                        params["cursor"] = str(cursor)
                    path_query = f"{base_path}?{urllib.parse.urlencode(params)}" if params else base_path

                    try:
                        resp = client_pag.get_json(path_query)
                    except Exception:
                        break

                    sucesso_endpoint = True
                    if isinstance(resp, list):
                        temp_sets.extend(x for x in resp if isinstance(x, dict))
                        break
                    elif isinstance(resp, dict):
                        lote = resp.get("beatmapsets") or resp.get("data") or resp.get("results") or resp.get("items") or []
                        if isinstance(lote, list):
                            temp_sets.extend(x for x in lote if isinstance(x, dict))
                        next_cursor = resp.get("nextPageCursor") or resp.get("cursor")
                        if not next_cursor or resp.get("hasMore") is False:
                            break
                        next_cursor_str = str(next_cursor)
                        if next_cursor_str in seen_cursors:
                            break
                        seen_cursors.add(next_cursor_str)
                        cursor = next_cursor_str
                    else:
                        break
            finally:
                if client_pag is not client_main:
                    client_pag.close()

            if sucesso_endpoint and temp_sets:
                beatmapsets = temp_sets
                break

        checar_cancel()
        if not beatmapsets and isinstance(meta.get("beatmapsets"), list) and meta["beatmapsets"]:
            beatmapsets = [x for x in meta["beatmapsets"] if isinstance(x, dict)]

        if not beatmapsets:
            nd_nome, nd_sets, nd_bms = _extrair_de_next_data(colecao_id)
            if nd_nome and nome_col.startswith("osu!Collector #"):
                nome_col = nd_nome
            if nd_sets:
                beatmapsets = nd_sets
            if not raw_meta_bms and nd_bms:
                raw_meta_bms = nd_bms

        itens_filtrados: list[dict] = []
        itens_todos: list[dict] = []

        for bset_raw in beatmapsets:
            bset = bset_raw.get("beatmapset") if isinstance(bset_raw.get("beatmapset"), dict) else bset_raw
            set_id = bset.get("id") or bset.get("beatmapset_id") or bset.get("beatmapsetId")
            if not set_id:
                continue
            try:
                set_id_int = int(set_id)
            except (TypeError, ValueError):
                continue

            artist = str(bset.get("artist") or "").strip()
            title = str(bset.get("title") or bset.get("name") or "").strip()
            bset_bpm = bset.get("bpm")

            sub_bms = bset.get("beatmaps") or bset_raw.get("beatmaps") or bset.get("difficulties") or []
            for bm in sub_bms:
                if not isinstance(bm, dict):
                    continue
                item = _extrair_campos_bm(
                    bm,
                    artist_padrao=artist,
                    title_padrao=title,
                    set_id_padrao=set_id_int,
                    bpm_padrao=bset_bpm,
                )
                if not item:
                    continue
                itens_todos.append(item)

                if allowed_bm_ids or allowed_checksums:
                    em_ids = item["bm_id"] is not None and item["bm_id"] in allowed_bm_ids
                    em_chks = item["md5"] is not None and item["md5"] in allowed_checksums
                    if em_ids or em_chks:
                        itens_filtrados.append(item)

        itens = itens_filtrados if (allowed_bm_ids or allowed_checksums) and itens_filtrados else itens_todos

        if itens and isinstance(raw_meta_bms, list):
            ids_presentes = {it["bm_id"] for it in itens if it.get("bm_id") is not None}
            chks_presentes = {it["md5"] for it in itens if it.get("md5")}
            for entry in raw_meta_bms:
                if not isinstance(entry, dict):
                    continue
                item_extra = _extrair_campos_bm(entry)
                if not item_extra:
                    continue
                ja_tem = (item_extra["bm_id"] is not None and item_extra["bm_id"] in ids_presentes) or (
                    item_extra["md5"] and item_extra["md5"] in chks_presentes
                )
                if not ja_tem:
                    itens.append(item_extra)

        if not itens:
            checar_cancel()
            flat_bms: list[dict] = []
            for path_flat in (
                f"/api/collections/{colecao_id}/beatmapsV2",
                f"/api/collections/{colecao_id}/beatmaps",
            ):
                try:
                    resp = client_main.get_json(path_flat)
                    if isinstance(resp, dict):
                        lote = resp.get("beatmaps") or resp.get("data") or []
                        if isinstance(lote, list) and lote:
                            flat_bms = [x for x in lote if isinstance(x, dict)]
                            break
                    elif isinstance(resp, list) and resp:
                        flat_bms = [x for x in resp if isinstance(x, dict)]
                        break
                except Exception:
                    continue

            if not flat_bms and isinstance(raw_meta_bms, list):
                flat_bms = [x for x in raw_meta_bms if isinstance(x, dict)]

            for bm in flat_bms:
                item = _extrair_campos_bm(bm)
                if item:
                    itens.append(item)

        unicos: list[dict] = []
        vistos: set[tuple] = set()
        for it in itens:
            chave = (it.get("set_id"), it.get("bm_id"), it.get("md5"), it.get("diff"))
            if chave not in vistos:
                vistos.add(chave)
                unicos.append(it)

        if not unicos:
            raise RuntimeError("A resposta do osu!Collector não trouxe dificuldades listadas.")

        _hidratar_itens_faltantes(unicos, status_cb=status_cb, cancel_event=cancel_event, incluir_stats_completos=False)

        return nome_col, unicos
    finally:
        client_main.close()


def validar_osz(caminho: Path) -> bool:
    if not caminho.exists() or caminho.stat().st_size < 1024:
        return False
    if not zipfile.is_zipfile(caminho):
        return False
    try:
        with zipfile.ZipFile(caminho, "r") as zf:
            return any(n.lower().endswith(".osu") for n in zf.namelist())
    except zipfile.BadZipFile:
        return False


def baixar_osz_via_router(
    set_id: int,
    destino_osz: Path,
    router: MirrorRouter,
    osu_cookie: str = "",
    cancel_event: threading.Event | None = None,
) -> str | None:
    destino_osz.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = destino_osz.with_suffix(".osz.part")

    for mirror_nome, template in router.candidatos():
        if cancel_event and cancel_event.is_set():
            tmp_path.unlink(missing_ok=True)
            return None

        url = template.format(set_id=set_id)
        req = _montar_request_download(mirror_nome, url, set_id, osu_cookie=osu_cookie)
        sem = router.semaforo(mirror_nome)

        try:
            if sem:
                sem.acquire()
            try:
                with _OPENER.open(req, timeout=15) as resp:
                    final_url = (resp.geturl() or "").lower()
                    ctype = (resp.headers.get("Content-Type") or "").lower()
                    if mirror_nome == "osu! Oficial" and ("/login" in final_url or "/session" in final_url or "/verify" in final_url):
                        router.desabilitar(mirror_nome)
                        continue
                    if "text/html" in ctype:
                        if mirror_nome == "osu! Oficial":
                            router.desabilitar(mirror_nome)
                        else:
                            router.marcar_cooldown(mirror_nome, 15.0)
                        continue

                    with open(tmp_path, "wb") as f_out:
                        while True:
                            if cancel_event and cancel_event.is_set():
                                break
                            bloco = resp.read(131072)
                            if not bloco:
                                break
                            f_out.write(bloco)
            finally:
                if sem:
                    sem.release()

            if cancel_event and cancel_event.is_set():
                tmp_path.unlink(missing_ok=True)
                return None

            if validar_osz(tmp_path):
                tmp_path.replace(destino_osz)
                return mirror_nome

            tmp_path.unlink(missing_ok=True)
            router.marcar_cooldown(mirror_nome, 10.0)
        except urllib.error.HTTPError as exc:
            tmp_path.unlink(missing_ok=True)
            if mirror_nome == "osu! Oficial" and exc.code in (401, 403):
                router.desabilitar(mirror_nome)
            elif exc.code == 429:
                retry_after = exc.headers.get("Retry-After")
                espera = 20.0 if mirror_nome != "osu! Oficial" else 45.0
                if retry_after and retry_after.isdigit():
                    espera = min(max(float(retry_after), 5.0), 60.0)
                router.marcar_cooldown(mirror_nome, espera)
            elif exc.code == 404:
                continue
            else:
                router.marcar_cooldown(mirror_nome, 12.0)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            router.marcar_cooldown(mirror_nome, 12.0)

    return None


class OsuCollectionsApp(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("osu! stable - Gerenciador de Coleções & Collector")

        sw = self.winfo_screenwidth()
        sh = self.winfo_screenheight()
        w = min(1140, max(620, int(sw * 0.90)))
        h = min(790, max(480, int(sh * 0.86)))
        x = max(0, (sw - w) // 2)
        y = max(0, (sh - h) // 2)
        self.geometry(f"{w}x{h}+{x}+{y}")
        self.minsize(560, 440)

        self.config_local = carregar_config()
        self.version = 20250101
        self.collections: dict[str, list[str]] = {}
        self.selected_osz: list[Path] = []

        # Estado Aba 2 (Collector)
        self.collector_itens: list[dict] = []
        self.collector_checked: dict[int, bool] = {}
        self.collector_tree_to_idx: dict[str, int] = {}
        self.collector_sort_col: str | None = None
        self.collector_sort_desc: bool = False
        self.download_cancel_event: threading.Event | None = None
        self.search_cancel_event: threading.Event | None = None
        self.baixando_collector = False
        self.buscando_collector = False
        self.testando_mirrors = False
        self._filtro_after_id: str | None = None

        # Estado Aba 3 (Classificador de Estilo)
        self.cls_resultados: list[dict] = []
        self.cls_regras: list[dict] = []
        self.cls_sort_col: str | None = None
        self.cls_sort_desc: bool = False
        self.cls_analisando = False
        self.cls_cancel_event: threading.Event | None = None
        self.cls_col_origem_analisada: str = ""

        # Controle responsivo
        self._last_local_cols = -1
        self._last_minmax_cols = -1
        self._last_auth_wide: bool | None = None
        self._last_nome_wide: bool | None = None
        self._last_actions_wide: bool | None = None
        self._last_rodape_wide: bool | None = None
        self._last_wrap_w = -1
        self._last_cls_rule_wide: bool | None = None
        self._last_cls_rodape_wide: bool | None = None

        self.benchmark_cache: list[dict] = []
        self.benchmark_cache_key: tuple | None = None
        self.benchmark_cache_ts: float = 0.0

        detectada = descobrir_pasta_stable()
        self.pasta_osu_var = tk.StringVar(value=str(detectada) if detectada else "")
        self.comando_abrir_var = tk.StringVar(value="")
        self.nova_colecao_var = tk.StringVar(value="")
        self.copiar_songs_var = tk.BooleanVar(value=True)
        self.collector_link_var = tk.StringVar(value="")
        self.collector_nome_var = tk.StringVar(value="")

        self.collector_filtro_var = tk.StringVar(value="")
        self.filtro_modo_var = tk.StringVar(value="Todos")
        self.filtro_sr_min_var = tk.StringVar(value="")
        self.filtro_sr_max_var = tk.StringVar(value="")
        self.filtro_ar_min_var = tk.StringVar(value="")
        self.filtro_ar_max_var = tk.StringVar(value="")
        self.filtro_bpm_min_var = tk.StringVar(value="")
        self.filtro_bpm_max_var = tk.StringVar(value="")
        self.filtro_cs_min_var = tk.StringVar(value="")
        self.filtro_cs_max_var = tk.StringVar(value="")
        self.filtro_od_min_var = tk.StringVar(value="")
        self.filtro_od_max_var = tk.StringVar(value="")
        self.filtro_len_min_var = tk.StringVar(value="")
        self.filtro_len_max_var = tk.StringVar(value="")
        self.collector_filtrar_download_var = tk.BooleanVar(value=True)

        self.collector_no_video_var = tk.BooleanVar(value=False)
        self.collector_workers_var = tk.IntVar(value=4)
        self.osu_session_var = tk.StringVar(value=self.config_local.get("osu_session", ""))
        self.mostrar_session_var = tk.BooleanVar(value=False)
        self.mirrors_status_var = tk.StringVar(value="Mirrors: clique em 'Testar mirrors' (ou será medido ao baixar).")

        # Variáveis Aba 3
        self.cls_colecao_var = tk.StringVar(value="")
        motor_txt = "rosu-pp (Rust) ativo" if rosu_pp_py is not None else "Python puro (opcional: pip install rosu-pp-py)"
        self.cls_resumo_var = tk.StringVar(value=f"Escolha uma coleção e clique em 'Analisar mapas'. Motor: {motor_txt}")
        self.cls_regra_metrica_var = tk.StringVar(value="Jump %")
        self.cls_regra_min_var = tk.StringVar(value="50")
        self.cls_regra_destino_var = tk.StringVar(value="")
        self.cls_modo_atrib_var = tk.StringVar(value="Melhor regra (%)")
        self.cls_remover_origem_var = tk.BooleanVar(value=True)
        self.cls_filtro_estilo_var = tk.StringVar(value="Todos")
        self.cls_info_rodape_var = tk.StringVar(value="Nenhuma análise feita ainda.")

        self.status_var = tk.StringVar(value="Pronto.")

        self._montar_ui()
        if self.pasta_osu_var.get():
            self._preencher_comando_padrao()
            self.carregar_colecoes()

    def copiar_resultado_cls(self):
        linhas = ["Musica\tDificuldade\tSR\tAR\tEstilo\tJump%\tAlt%\tAimCtrl%\tStream%\tTech%\tRead%\tMaxStr\tDestino"]
        for iid in self.tree_cls.get_children():
            vals = self.tree_cls.item(iid, "values")
            linhas.append("\t".join(str(v) for v in vals))
        self.clipboard_clear()
        self.clipboard_append("\n".join(linhas))
        self.status_var.set(f"{len(linhas) - 1} linhas copiadas para a área de transferência!")

    def _preencher_comando_padrao(self):
        pasta = Path(self.pasta_osu_var.get())
        exe = pasta / "osu!.exe"
        if sys.platform.startswith("linux"):
            if exe.exists():
                self.comando_abrir_var.set(f'wine "{exe}"')
        else:
            if exe.exists():
                self.comando_abrir_var.set(f'"{exe}"')

    def _montar_ui(self):
        pad = {"padx": 8, "pady": 4}

        frame_pasta = ttk.LabelFrame(self, text="1. Pasta do osu! stable")
        frame_pasta.pack(side="top", fill="x", **pad)
        frame_pasta.grid_columnconfigure(0, weight=1)

        ttk.Entry(frame_pasta, textvariable=self.pasta_osu_var).grid(row=0, column=0, sticky="ew", padx=(8, 6), pady=6)
        ttk.Button(frame_pasta, text="Procurar...", command=self.escolher_pasta_osu).grid(row=0, column=1, padx=(0, 6), pady=6)
        ttk.Button(frame_pasta, text="Recarregar", command=self.carregar_colecoes).grid(row=0, column=2, padx=(0, 8), pady=6)

        ttk.Label(self, textvariable=self.status_var, relief="sunken", anchor="w").pack(side="bottom", fill="x", ipady=3)

        frame_run = ttk.LabelFrame(self, text="Iniciar osu!")
        frame_run.pack(side="bottom", fill="x", **pad)
        frame_run.grid_columnconfigure(1, weight=1)

        ttk.Label(frame_run, text="Comando:").grid(row=0, column=0, padx=(8, 4), pady=6)
        ttk.Entry(frame_run, textvariable=self.comando_abrir_var).grid(row=0, column=1, sticky="ew", padx=(0, 6), pady=6)
        ttk.Button(frame_run, text="Abrir osu!", command=self.abrir_osu).grid(row=0, column=2, padx=(0, 8), pady=6)

        notebook = ttk.Notebook(self)
        notebook.pack(side="top", fill="both", expand=True, padx=8, pady=2)

        aba_local = ttk.Frame(notebook)
        aba_collector = ttk.Frame(notebook)
        aba_classificador = ttk.Frame(notebook)
        notebook.add(aba_local, text="Coleções, Exclusão e .osz Locais")
        notebook.add(aba_collector, text="Baixar do osu!Collector (Oficial + Mirrors)")
        notebook.add(aba_classificador, text="Classificar / Dividir Coleções")

        self._montar_aba_local(aba_local)
        self._montar_aba_collector(aba_collector)
        self._montar_aba_classificador(aba_classificador)

    # -----------------------------------------------------------------
    # ABA 1: Coleções Locais
    # -----------------------------------------------------------------
    def _montar_aba_local(self, parent):
        scroll = AdaptiveScrollFrame(parent)
        scroll.pack(fill="both", expand=True)
        inner = scroll.inner

        self.meio_local = ttk.Frame(inner)
        self.meio_local.pack(fill="both", expand=True, padx=6, pady=6)

        self.frame_col_local = ttk.LabelFrame(self.meio_local, text="2. Coleções")
        self.lista_col = tk.Listbox(self.frame_col_local, exportselection=False, font=("TkDefaultFont", 10), height=8)
        self.lista_col.pack(fill="both", expand=True, padx=8, pady=(8, 4))
        self.lista_col.bind("<F2>", lambda _e: self.renomear_colecao())

        criar_box = ttk.Frame(self.frame_col_local)
        criar_box.pack(fill="x", padx=8, pady=(0, 4))
        ttk.Entry(criar_box, textvariable=self.nova_colecao_var).pack(side="left", fill="x", expand=True, padx=(0, 6))
        ttk.Button(criar_box, text="Criar coleção", command=self.criar_colecao).pack(side="left")

        acao_col_box = ttk.Frame(self.frame_col_local)
        acao_col_box.pack(fill="x", padx=8, pady=(0, 6))
        ttk.Button(acao_col_box, text="Renomear coleção selecionada (F2)", command=self.renomear_colecao).pack(fill="x")

        frame_del = ttk.LabelFrame(self.frame_col_local, text="Ações de exclusão na coleção selecionada")
        frame_del.pack(fill="x", padx=8, pady=(0, 8))

        ttk.Button(frame_del, text="1: Deletar Coleção", command=self.acao_1_deletar_colecao).pack(fill="x", padx=6, pady=(6, 3))
        ttk.Button(frame_del, text="2: Deletar Mapas da Coleção", command=self.acao_2_deletar_mapas_colecao).pack(fill="x", padx=6, pady=3)
        ttk.Button(frame_del, text="3: Deletar Coleção e Mapas da Coleção", command=self.acao_3_deletar_colecao_e_mapas).pack(fill="x", padx=6, pady=(3, 6))

        self.frame_mapas_local = ttk.LabelFrame(self.meio_local, text="3. Adicionar Mapas (.osz)")
        btn_add_box = ttk.Frame(self.frame_mapas_local)
        btn_add_box.pack(fill="x", padx=8, pady=(8, 4))
        ttk.Button(btn_add_box, text="Escolher .osz...", command=self.escolher_arquivos_osz).pack(side="left", padx=(0, 6))
        ttk.Button(btn_add_box, text="Escolher pasta...", command=self.escolher_pasta_osz).pack(side="left", padx=(0, 6))
        ttk.Button(btn_add_box, text="Limpar", command=self.limpar_osz).pack(side="left")

        self.lbl_osz = ttk.Label(self.frame_mapas_local, text="Nenhum .osz selecionado.")
        self.lbl_osz.pack(anchor="w", padx=8, pady=(2, 4))

        self.lista_osz = tk.Listbox(self.frame_mapas_local, height=6, font=("TkDefaultFont", 9))
        self.lista_osz.pack(fill="both", expand=True, padx=8, pady=4)

        ttk.Checkbutton(
            self.frame_mapas_local,
            text="Copiar .osz para a pasta Songs automaticamente",
            variable=self.copiar_songs_var,
        ).pack(anchor="w", padx=8, pady=4)

        ttk.Button(
            self.frame_mapas_local,
            text="Adicionar na coleção selecionada agora",
            command=self.adicionar_na_colecao,
        ).pack(fill="x", padx=8, pady=(4, 8))

        scroll.canvas.bind("<Configure>", lambda e: self._reflow_local(e.width, scroll), add="+")

    def _reflow_local(self, width: int, scroll: AdaptiveScrollFrame):
        scroll._ajustar_viewport()
        cols = 2 if width >= 740 else 1
        if cols == self._last_local_cols:
            return
        self._last_local_cols = cols

        if cols == 2:
            self.meio_local.grid_columnconfigure(0, weight=1)
            self.meio_local.grid_columnconfigure(1, weight=1)
            self.meio_local.grid_rowconfigure(0, weight=1)
            self.meio_local.grid_rowconfigure(1, weight=0)
            self.frame_col_local.grid(row=0, column=0, sticky="nsew", padx=(0, 4), pady=0)
            self.frame_mapas_local.grid(row=0, column=1, sticky="nsew", padx=(4, 0), pady=0)
        else:
            self.meio_local.grid_columnconfigure(0, weight=1)
            self.meio_local.grid_columnconfigure(1, weight=0)
            self.meio_local.grid_rowconfigure(0, weight=1)
            self.meio_local.grid_rowconfigure(1, weight=1)
            self.frame_col_local.grid(row=0, column=0, sticky="nsew", padx=0, pady=(0, 6))
            self.frame_mapas_local.grid(row=1, column=0, sticky="nsew", padx=0, pady=0)

    # -----------------------------------------------------------------
    # ABA 2: osu!Collector
    # -----------------------------------------------------------------
    def _montar_aba_collector(self, parent):
        scroll = AdaptiveScrollFrame(parent)
        scroll.pack(fill="both", expand=True)
        inner = scroll.inner
        inner.grid_columnconfigure(0, weight=1)
        inner.grid_rowconfigure(5, weight=1)

        topo = ttk.LabelFrame(inner, text="Link ou ID da coleção no osu!Collector")
        topo.grid(row=0, column=0, sticky="ew", padx=8, pady=(6, 4))
        topo.grid_columnconfigure(1, weight=1)

        ttk.Label(topo, text="Link/ID:").grid(row=0, column=0, padx=(8, 4), pady=6)
        ttk.Entry(topo, textvariable=self.collector_link_var).grid(row=0, column=1, sticky="ew", padx=(0, 6), pady=6)
        self.btn_buscar_col = ttk.Button(topo, text="Buscar", command=self.buscar_collector_thread)
        self.btn_buscar_col.grid(row=0, column=2, padx=(0, 4), pady=6)
        self.btn_cancelar_busca = ttk.Button(
            topo,
            text="Cancelar",
            command=self.cancelar_busca_collector,
            state="disabled",
        )
        self.btn_cancelar_busca.grid(row=0, column=3, padx=(0, 8), pady=6)

        self.auth_frame = ttk.LabelFrame(inner, text="Conta osu! Oficial (opcional — habilita download direto do osu.ppy.sh)")
        self.auth_frame.grid(row=1, column=0, sticky="ew", padx=8, pady=(0, 4))

        self.btn_login_osu = ttk.Button(self.auth_frame, text="Entrar (Usuário/Senha)...", command=self.abrir_login_osu)
        self.lbl_cookie_txt = ttk.Label(self.auth_frame, text="ou cookie:")
        self.entry_osu_session = ttk.Entry(self.auth_frame, textvariable=self.osu_session_var, show="•")
        self.chk_mostrar_sess = ttk.Checkbutton(
            self.auth_frame,
            text="Mostrar",
            variable=self.mostrar_session_var,
            command=self._alternar_visibilidade_session,
        )
        self.btn_ajuda_sess = ttk.Button(self.auth_frame, text="?", width=3, command=self._mostrar_ajuda_session)
        self.btn_testar_mirrors = ttk.Button(self.auth_frame, text="Testar mirrors", command=self.testar_mirrors_thread)

        self.lbl_mirrors = ttk.Label(
            inner,
            textvariable=self.mirrors_status_var,
            font=("TkDefaultFont", 8),
            justify="left",
        )
        self.lbl_mirrors.grid(row=2, column=0, sticky="ew", padx=10, pady=(0, 4))

        self.nome_box = ttk.Frame(inner)
        self.nome_box.grid(row=3, column=0, sticky="ew", padx=8, pady=(0, 4))

        self.lbl_dest_col = ttk.Label(self.nome_box, text="Coleção destino:")
        self.combo_collector_nome = ttk.Combobox(self.nome_box, textvariable=self.collector_nome_var)
        self.sub_opts_box = ttk.Frame(self.nome_box)
        ttk.Label(self.sub_opts_box, text="Simultâneos:").pack(side="left", padx=(0, 4))
        ttk.Spinbox(self.sub_opts_box, from_=1, to=6, width=3, textvariable=self.collector_workers_var).pack(side="left", padx=(0, 8))
        ttk.Checkbutton(self.sub_opts_box, text="Sem vídeo", variable=self.collector_no_video_var).pack(side="left")

        filtro_frame = ttk.LabelFrame(inner, text="Filtros (vazio = sem limite; duração em seg ou mm:ss)")
        filtro_frame.grid(row=4, column=0, sticky="ew", padx=8, pady=(0, 4))
        filtro_frame.grid_columnconfigure(0, weight=1)

        f_row1 = ttk.Frame(filtro_frame)
        f_row1.grid(row=0, column=0, sticky="ew", padx=6, pady=(4, 2))
        f_row1.grid_columnconfigure(1, weight=1)

        ttk.Label(f_row1, text="Texto:").grid(row=0, column=0, padx=(0, 4))
        ttk.Entry(f_row1, textvariable=self.collector_filtro_var).grid(row=0, column=1, sticky="ew", padx=(0, 8))
        ttk.Label(f_row1, text="Modo:").grid(row=0, column=2, padx=(0, 4))
        ttk.Combobox(
            f_row1,
            textvariable=self.filtro_modo_var,
            values=("Todos", "osu", "taiko", "fruits", "mania"),
            state="readonly",
            width=7,
        ).grid(row=0, column=3, padx=(0, 6))
        ttk.Button(f_row1, text="Limpar", command=self.limpar_filtros_collector).grid(row=0, column=4, padx=(0, 4))
        self.btn_completar_stats = ttk.Button(
            f_row1,
            text="Completar stats",
            command=self.completar_stats_collector_thread,
            state="disabled",
        )
        self.btn_completar_stats.grid(row=0, column=5)

        self.f_minmax = ttk.Frame(filtro_frame)
        self.f_minmax.grid(row=1, column=0, sticky="ew", padx=6, pady=2)

        def criar_par(label: str, v_min: tk.StringVar, v_max: tk.StringVar, w: int = 5) -> ttk.Frame:
            box = ttk.Frame(self.f_minmax)
            ttk.Label(box, text=label).pack(side="left", padx=(0, 2))
            ttk.Entry(box, textvariable=v_min, width=w).pack(side="left")
            ttk.Label(box, text="–").pack(side="left", padx=1)
            ttk.Entry(box, textvariable=v_max, width=w).pack(side="left")
            return box

        self.minmax_boxes = [
            criar_par("SR:", self.filtro_sr_min_var, self.filtro_sr_max_var, w=5),
            criar_par("AR:", self.filtro_ar_min_var, self.filtro_ar_max_var, w=4),
            criar_par("BPM:", self.filtro_bpm_min_var, self.filtro_bpm_max_var, w=5),
            criar_par("CS:", self.filtro_cs_min_var, self.filtro_cs_max_var, w=4),
            criar_par("OD:", self.filtro_od_min_var, self.filtro_od_max_var, w=4),
            criar_par("Dur:", self.filtro_len_min_var, self.filtro_len_max_var, w=5),
        ]

        self.f_actions = ttk.Frame(filtro_frame)
        self.f_actions.grid(row=2, column=0, sticky="ew", padx=6, pady=(2, 4))

        self.chk_filtrar_dl = ttk.Checkbutton(
            self.f_actions,
            text="Baixar apenas os visíveis no filtro",
            variable=self.collector_filtrar_download_var,
            command=self._atualizar_info_collector,
        )
        self.sel_btns_box = ttk.Frame(self.f_actions)
        ttk.Button(self.sel_btns_box, text="Só visíveis", command=self._selecionar_so_visiveis).pack(side="left", padx=(0, 4))
        ttk.Button(self.sel_btns_box, text="Marcar visíveis", command=self._marcar_todas_diffs).pack(side="left", padx=(0, 4))
        ttk.Button(self.sel_btns_box, text="Desmarcar visíveis", command=self._desmarcar_todas_diffs).pack(side="left")

        for var in (
            self.collector_filtro_var,
            self.filtro_modo_var,
            self.filtro_sr_min_var,
            self.filtro_sr_max_var,
            self.filtro_ar_min_var,
            self.filtro_ar_max_var,
            self.filtro_bpm_min_var,
            self.filtro_bpm_max_var,
            self.filtro_cs_min_var,
            self.filtro_cs_max_var,
            self.filtro_od_min_var,
            self.filtro_od_max_var,
            self.filtro_len_min_var,
            self.filtro_len_max_var,
        ):
            var.trace_add("write", self._agendar_filtro_collector)

        lista_frame = ttk.LabelFrame(
            inner,
            text="Dificuldades da coleção (clique/Espaço marca; clique no título ordena)",
        )
        lista_frame.grid(row=5, column=0, sticky="nsew", padx=8, pady=4)
        lista_frame.grid_rowconfigure(0, weight=1)
        lista_frame.grid_columnconfigure(0, weight=1)

        colunas = ("sel", "set_id", "titulo", "diff", "sr", "ar", "cs", "od", "bpm", "dur", "modo")
        self.tree_collector = ttk.Treeview(
            lista_frame,
            columns=colunas,
            show="headings",
            selectmode="browse",
            height=7,
        )

        cabecalhos = {
            "sel": "✓",
            "set_id": "Set ID",
            "titulo": "Música / Artista",
            "diff": "Dificuldade",
            "sr": "SR",
            "ar": "AR",
            "cs": "CS",
            "od": "OD",
            "bpm": "BPM",
            "dur": "Dur.",
            "modo": "Modo",
        }
        for col, txt in cabecalhos.items():
            if col == "sel":
                self.tree_collector.heading(col, text=txt)
            else:
                self.tree_collector.heading(col, text=txt, command=lambda c=col: self._ordenar_por_coluna(c))

        self.tree_collector.column("sel", width=32, minwidth=32, stretch=False, anchor="center")
        self.tree_collector.column("set_id", width=68, minwidth=60, stretch=False, anchor="center")
        self.tree_collector.column("titulo", width=260, minwidth=170, stretch=True, anchor="w")
        self.tree_collector.column("diff", width=180, minwidth=130, stretch=True, anchor="w")
        self.tree_collector.column("sr", width=56, minwidth=50, stretch=False, anchor="center")
        self.tree_collector.column("ar", width=44, minwidth=40, stretch=False, anchor="center")
        self.tree_collector.column("cs", width=44, minwidth=40, stretch=False, anchor="center")
        self.tree_collector.column("od", width=44, minwidth=40, stretch=False, anchor="center")
        self.tree_collector.column("bpm", width=52, minwidth=46, stretch=False, anchor="center")
        self.tree_collector.column("dur", width=52, minwidth=46, stretch=False, anchor="center")
        self.tree_collector.column("modo", width=58, minwidth=50, stretch=False, anchor="center")

        sb_y = ttk.Scrollbar(lista_frame, orient="vertical", command=self.tree_collector.yview)
        sb_x = ttk.Scrollbar(lista_frame, orient="horizontal", command=self.tree_collector.xview)
        self.tree_collector.configure(yscrollcommand=sb_y.set, xscrollcommand=sb_x.set)

        self.tree_collector.grid(row=0, column=0, sticky="nsew", padx=(6, 0), pady=(4, 0))
        sb_y.grid(row=0, column=1, sticky="ns", pady=(4, 0), padx=(0, 6))
        sb_x.grid(row=1, column=0, sticky="ew", padx=(6, 0), pady=(0, 4))

        self.tree_collector.bind("<Button-1>", self._ao_clicar_tree_collector)
        self.tree_collector.bind("<space>", self._ao_pressionar_espaco_tree)

        self.progresso_collector = ttk.Progressbar(inner, mode="determinate")
        self.progresso_collector.grid(row=6, column=0, sticky="ew", padx=8, pady=(2, 4))

        self.rodape_col = ttk.Frame(inner)
        self.rodape_col.grid(row=7, column=0, sticky="ew", padx=8, pady=(2, 8))

        self.lbl_collector_info = ttk.Label(self.rodape_col, text="Nenhuma coleção carregada.")
        self.rodape_btns_box = ttk.Frame(self.rodape_col)

        self.btn_baixar_col = ttk.Button(
            self.rodape_btns_box,
            text="Baixar e adicionar à coleção",
            command=self.baixar_e_adicionar_collector_thread,
        )
        self.btn_baixar_col.pack(side="left", padx=(0, 6))

        self.btn_cancelar_col = ttk.Button(
            self.rodape_btns_box,
            text="Cancelar",
            command=self.cancelar_download_collector,
            state="disabled",
        )
        self.btn_cancelar_col.pack(side="left")

        scroll.canvas.bind("<Configure>", lambda e: self._reflow_collector(e.width, scroll), add="+")

    def _reflow_collector(self, width: int, scroll: AdaptiveScrollFrame):
        scroll._ajustar_viewport()
        if width <= 1:
            return

        wrap_w = max(260, width - 36)
        if abs(wrap_w - self._last_wrap_w) >= 12:
            self._last_wrap_w = wrap_w
            self.lbl_mirrors.config(wraplength=wrap_w)

        auth_wide = width >= 820
        if auth_wide != self._last_auth_wide:
            self._last_auth_wide = auth_wide
            for w in (self.btn_login_osu, self.lbl_cookie_txt, self.entry_osu_session, self.chk_mostrar_sess, self.btn_ajuda_sess, self.btn_testar_mirrors):
                w.grid_forget()
            for col in range(6):
                self.auth_frame.grid_columnconfigure(col, weight=0)

            if auth_wide:
                self.auth_frame.grid_columnconfigure(2, weight=1)
                self.btn_login_osu.grid(row=0, column=0, padx=(8, 6), pady=6, sticky="w")
                self.lbl_cookie_txt.grid(row=0, column=1, padx=(0, 4), pady=6)
                self.entry_osu_session.grid(row=0, column=2, sticky="ew", padx=(0, 6), pady=6)
                self.chk_mostrar_sess.grid(row=0, column=3, padx=(0, 6), pady=6)
                self.btn_ajuda_sess.grid(row=0, column=4, padx=(0, 6), pady=6)
                self.btn_testar_mirrors.grid(row=0, column=5, padx=(0, 8), pady=6)
            else:
                self.auth_frame.grid_columnconfigure(1, weight=1)
                self.btn_login_osu.grid(row=0, column=0, columnspan=2, padx=(8, 6), pady=(6, 2), sticky="w")
                self.btn_testar_mirrors.grid(row=0, column=2, padx=(0, 4), pady=(6, 2), sticky="e")
                self.btn_ajuda_sess.grid(row=0, column=3, padx=(0, 8), pady=(6, 2), sticky="e")

                self.lbl_cookie_txt.grid(row=1, column=0, padx=(8, 4), pady=(2, 6), sticky="w")
                self.entry_osu_session.grid(row=1, column=1, columnspan=2, sticky="ew", padx=(0, 6), pady=(2, 6))
                self.chk_mostrar_sess.grid(row=1, column=3, padx=(0, 8), pady=(2, 6), sticky="e")

        nome_wide = width >= 660
        if nome_wide != self._last_nome_wide:
            self._last_nome_wide = nome_wide
            for w in (self.lbl_dest_col, self.combo_collector_nome, self.sub_opts_box):
                w.grid_forget()
            for col in range(3):
                self.nome_box.grid_columnconfigure(col, weight=0)

            if nome_wide:
                self.nome_box.grid_columnconfigure(1, weight=1)
                self.lbl_dest_col.grid(row=0, column=0, padx=(0, 6))
                self.combo_collector_nome.grid(row=0, column=1, sticky="ew", padx=(0, 8))
                self.sub_opts_box.grid(row=0, column=2, sticky="e")
            else:
                self.nome_box.grid_columnconfigure(1, weight=1)
                self.lbl_dest_col.grid(row=0, column=0, padx=(0, 6), pady=(0, 4), sticky="w")
                self.combo_collector_nome.grid(row=0, column=1, sticky="ew", pady=(0, 4))
                self.sub_opts_box.grid(row=1, column=0, columnspan=2, sticky="w")

        if width >= 920:
            mm_cols = 6
        elif width >= 540:
            mm_cols = 3
        else:
            mm_cols = 2
        if mm_cols != self._last_minmax_cols:
            self._last_minmax_cols = mm_cols
            for box in self.minmax_boxes:
                box.grid_forget()
            for col in range(6):
                self.f_minmax.grid_columnconfigure(col, weight=0)
            for i, box in enumerate(self.minmax_boxes):
                r, c = divmod(i, mm_cols)
                self.f_minmax.grid_columnconfigure(c, weight=1)
                box.grid(row=r, column=c, sticky="w", padx=(0, 8), pady=2)

        actions_wide = width >= 680
        if actions_wide != self._last_actions_wide:
            self._last_actions_wide = actions_wide
            self.chk_filtrar_dl.grid_forget()
            self.sel_btns_box.grid_forget()
            self.f_actions.grid_columnconfigure(0, weight=1)
            if actions_wide:
                self.chk_filtrar_dl.grid(row=0, column=0, sticky="w")
                self.sel_btns_box.grid(row=0, column=1, sticky="e")
            else:
                self.chk_filtrar_dl.grid(row=0, column=0, sticky="w", pady=(0, 4))
                self.sel_btns_box.grid(row=1, column=0, sticky="w")

        rodape_wide = width >= 650
        if rodape_wide != self._last_rodape_wide:
            self._last_rodape_wide = rodape_wide
            self.lbl_collector_info.grid_forget()
            self.rodape_btns_box.grid_forget()
            self.rodape_col.grid_columnconfigure(0, weight=1)
            if rodape_wide:
                self.lbl_collector_info.grid(row=0, column=0, sticky="w")
                self.rodape_btns_box.grid(row=0, column=1, sticky="e")
            else:
                self.lbl_collector_info.grid(row=0, column=0, sticky="w", pady=(0, 4))
                self.rodape_btns_box.grid(row=1, column=0, sticky="e")

    # -----------------------------------------------------------------
    # ABA 3: Classificar & Dividir Coleções por Estilo (+ Reading)
    # -----------------------------------------------------------------
    def _montar_aba_classificador(self, parent):
        scroll = AdaptiveScrollFrame(parent)
        scroll.pack(fill="both", expand=True)
        inner = scroll.inner
        inner.grid_columnconfigure(0, weight=1)
        inner.grid_rowconfigure(3, weight=1)

        topo = ttk.LabelFrame(inner, text="1. Selecione uma coleção já existente do osu! para analisar os .osu em Songs/")
        topo.grid(row=0, column=0, sticky="ew", padx=8, pady=(6, 4))
        topo.grid_columnconfigure(1, weight=1)

        ttk.Label(topo, text="Coleção:").grid(row=0, column=0, padx=(8, 4), pady=6)
        self.combo_cls_colecao = ttk.Combobox(topo, textvariable=self.cls_colecao_var, state="readonly")
        self.combo_cls_colecao.grid(row=0, column=1, sticky="ew", padx=(0, 6), pady=6)
        self.combo_cls_colecao.bind("<<ComboboxSelected>>", self._ao_selecionar_colecao_cls)

        self.btn_cls_analisar = ttk.Button(topo, text="Analisar mapas", command=self.analisar_colecao_cls_thread)
        self.btn_cls_analisar.grid(row=0, column=2, padx=(0, 4), pady=6)
        self.btn_cls_cancelar = ttk.Button(
            topo,
            text="Cancelar",
            command=self.cancelar_analise_cls,
            state="disabled",
        )
        self.btn_cls_cancelar.grid(row=0, column=3, padx=(0, 8), pady=6)

        resumo_box = ttk.Frame(inner)
        resumo_box.grid(row=1, column=0, sticky="ew", padx=8, pady=(0, 4))
        resumo_box.grid_columnconfigure(0, weight=1)

        self.lbl_cls_resumo = ttk.Label(resumo_box, textvariable=self.cls_resumo_var, font=("TkDefaultFont", 8))
        self.lbl_cls_resumo.grid(row=0, column=0, sticky="w")

        filtro_est_box = ttk.Frame(resumo_box)
        filtro_est_box.grid(row=0, column=1, sticky="e")
        ttk.Label(filtro_est_box, text="Ver estilo:").pack(side="left", padx=(8, 4))
        combo_est = ttk.Combobox(
            filtro_est_box,
            textvariable=self.cls_filtro_estilo_var,
            values=("Todos", "Jump", "Alt", "Aim Control", "Stream", "Burst", "Tech", "Reading"),
            state="readonly",
            width=12,
        )
        combo_est.pack(side="left")
        combo_est.bind("<<ComboboxSelected>>", lambda _e: self._renderizar_tree_cls())
        ttk.Button(filtro_est_box, text="Copiar tabela", command=self.copiar_resultado_cls).pack(side="left", padx=(6, 0))

        regras_frame = ttk.LabelFrame(inner, text="2. Regras de divisão por porcentagem (edite ou adicione quantas quiser)")
        regras_frame.grid(row=2, column=0, sticky="ew", padx=8, pady=(0, 4))
        regras_frame.grid_columnconfigure(0, weight=1)

        self.cls_rule_editor = ttk.Frame(regras_frame)
        self.cls_rule_editor.grid(row=0, column=0, sticky="ew", padx=6, pady=(4, 4))

        self.lbl_r_met = ttk.Label(self.cls_rule_editor, text="Se")
        self.combo_r_met = ttk.Combobox(
            self.cls_rule_editor,
            textvariable=self.cls_regra_metrica_var,
            values=tuple(STYLE_METRIC_LABELS.values()),
            state="readonly",
            width=14,
        )
        self.lbl_r_op = ttk.Label(self.cls_rule_editor, text=">=")
        self.spin_r_min = ttk.Spinbox(self.cls_rule_editor, from_=0, to=100, width=4, textvariable=self.cls_regra_min_var)
        self.lbl_r_pct = ttk.Label(self.cls_rule_editor, text="%  ->  Coleção:")
        self.entry_r_dest = ttk.Entry(self.cls_rule_editor, textvariable=self.cls_regra_destino_var)
        self.cls_rule_btns = ttk.Frame(self.cls_rule_editor)
        ttk.Button(self.cls_rule_btns, text="Adicionar / Atualizar", command=self.cls_adicionar_ou_atualizar_regra).pack(side="left", padx=(0, 4))
        ttk.Button(self.cls_rule_btns, text="Remover", command=self.cls_remover_regra).pack(side="left", padx=(0, 4))
        ttk.Button(self.cls_rule_btns, text="Padrões", command=self.cls_resetar_regras_padrao).pack(side="left")

        regras_list_box = ttk.Frame(regras_frame)
        regras_list_box.grid(row=1, column=0, sticky="ew", padx=6, pady=(0, 4))
        regras_list_box.grid_columnconfigure(0, weight=1)

        self.tree_cls_regras = ttk.Treeview(
            regras_list_box,
            columns=("metrica", "min_pct", "destino", "qtd"),
            show="headings",
            height=4,
            selectmode="browse",
        )
        self.tree_cls_regras.heading("metrica", text="Métrica")
        self.tree_cls_regras.heading("min_pct", text="Mínimo")
        self.tree_cls_regras.heading("destino", text="Coleção Destino")
        self.tree_cls_regras.heading("qtd", text="Mapas (preview)")

        self.tree_cls_regras.column("metrica", width=115, minwidth=95, stretch=False, anchor="w")
        self.tree_cls_regras.column("min_pct", width=70, minwidth=60, stretch=False, anchor="center")
        self.tree_cls_regras.column("destino", width=260, minwidth=150, stretch=True, anchor="w")
        self.tree_cls_regras.column("qtd", width=125, minwidth=90, stretch=False, anchor="center")

        sb_reg = ttk.Scrollbar(regras_list_box, orient="vertical", command=self.tree_cls_regras.yview)
        self.tree_cls_regras.configure(yscrollcommand=sb_reg.set)
        self.tree_cls_regras.grid(row=0, column=0, sticky="ew")
        sb_reg.grid(row=0, column=1, sticky="ns")
        self.tree_cls_regras.bind("<<TreeviewSelect>>", self._ao_selecionar_regra_cls)

        opcoes_div = ttk.Frame(regras_frame)
        opcoes_div.grid(row=2, column=0, sticky="ew", padx=6, pady=(2, 4))
        ttk.Label(opcoes_div, text="Quando bater mais de uma regra:").pack(side="left", padx=(0, 4))
        combo_atrib = ttk.Combobox(
            opcoes_div,
            textvariable=self.cls_modo_atrib_var,
            values=("Melhor regra (%)", "Ordem das regras (1ª)", "Todas que baterem"),
            state="readonly",
            width=21,
        )
        combo_atrib.pack(side="left", padx=(0, 12))
        combo_atrib.bind("<<ComboboxSelected>>", lambda _e: self._atualizar_preview_cls())

        ttk.Checkbutton(
            opcoes_div,
            text="Remover da coleção atual os mapas movidos para as novas",
            variable=self.cls_remover_origem_var,
            command=self._atualizar_preview_cls,
        ).pack(side="left")

        lista_cls_frame = ttk.LabelFrame(
            inner,
            text="3. Resultado por mapa (clique no cabeçalho para ordenar)",
        )
        lista_cls_frame.grid(row=3, column=0, sticky="nsew", padx=8, pady=4)
        lista_cls_frame.grid_rowconfigure(0, weight=1)
        lista_cls_frame.grid_columnconfigure(0, weight=1)

        cols_cls = ("titulo", "diff", "sr", "ar", "estilo", "jump", "alt", "aim_ctrl", "stream", "tech", "reading", "max_str", "destino")
        self.tree_cls = ttk.Treeview(
            lista_cls_frame,
            columns=cols_cls,
            show="headings",
            selectmode="browse",
            height=7,
        )
        headers_cls = {
            "titulo": "Música / Artista",
            "diff": "Dificuldade",
            "ar": "AR",
            "estilo": "Estilo",
            "jump": "Jump%",
            "alt": "Alt%",
            "aim_ctrl": "AimCtrl%",
            "stream": "Stream%",
            "tech": "Tech%",
            "reading": "Read%",
            "max_str": "MaxStr",
            "destino": "Destino (preview)",
            "sr": "SR"
        }
        for c, txt in headers_cls.items():
            self.tree_cls.heading(c, text=txt, command=lambda col=c: self._ordenar_cls_por_coluna(col))

        self.tree_cls.column("titulo", width=215, minwidth=140, stretch=True, anchor="w")
        self.tree_cls.column("diff", width=145, minwidth=100, stretch=True, anchor="w")
        self.tree_cls.column("ar", width=44, minwidth=38, stretch=False, anchor="center")
        self.tree_cls.column("estilo", width=120, minwidth=90, stretch=False, anchor="center")
        self.tree_cls.column("jump", width=52, minwidth=46, stretch=False, anchor="center")
        self.tree_cls.column("alt", width=48, minwidth=42, stretch=False, anchor="center")
        self.tree_cls.column("aim_ctrl", width=62, minwidth=52, stretch=False, anchor="center")
        self.tree_cls.column("stream", width=64, minwidth=50, stretch=False, anchor="center")
        self.tree_cls.column("tech", width=50, minwidth=44, stretch=False, anchor="center")
        self.tree_cls.column("reading", width=54, minwidth=48, stretch=False, anchor="center")
        self.tree_cls.column("max_str", width=54, minwidth=46, stretch=False, anchor="center")
        self.tree_cls.column("destino", width=165, minwidth=120, stretch=True, anchor="w")
        self.tree_cls.column("sr", width=52, minwidth=46, stretch=False, anchor="center")

        sb_cy = ttk.Scrollbar(lista_cls_frame, orient="vertical", command=self.tree_cls.yview)
        sb_cx = ttk.Scrollbar(lista_cls_frame, orient="horizontal", command=self.tree_cls.xview)
        self.tree_cls.configure(yscrollcommand=sb_cy.set, xscrollcommand=sb_cx.set)

        self.tree_cls.grid(row=0, column=0, sticky="nsew", padx=(6, 0), pady=(4, 0))
        sb_cy.grid(row=0, column=1, sticky="ns", pady=(4, 0), padx=(0, 6))
        sb_cx.grid(row=1, column=0, sticky="ew", padx=(6, 0), pady=(0, 4))

        self.cls_rodape = ttk.Frame(inner)
        self.cls_rodape.grid(row=4, column=0, sticky="ew", padx=8, pady=(2, 8))

        self.lbl_cls_rodape = ttk.Label(self.cls_rodape, textvariable=self.cls_info_rodape_var)
        self.btn_cls_aplicar = ttk.Button(
            self.cls_rodape,
            text="Aplicar divisão nas coleções (collection.db)",
            command=self.aplicar_divisao_cls,
            state="disabled",
        )

        self._carregar_regras_padrao_para("")
        scroll.canvas.bind("<Configure>", lambda e: self._reflow_cls(e.width, scroll), add="+")

    def _reflow_cls(self, width: int, scroll: AdaptiveScrollFrame):
        scroll._ajustar_viewport()
        if width <= 1:
            return

        rule_wide = width >= 860
        if rule_wide != self._last_cls_rule_wide:
            self._last_cls_rule_wide = rule_wide
            for w in (self.lbl_r_met, self.combo_r_met, self.lbl_r_op, self.spin_r_min, self.lbl_r_pct, self.entry_r_dest, self.cls_rule_btns):
                w.grid_forget()
            for col in range(7):
                self.cls_rule_editor.grid_columnconfigure(col, weight=0)

            if rule_wide:
                self.cls_rule_editor.grid_columnconfigure(5, weight=1)
                self.lbl_r_met.grid(row=0, column=0, padx=(0, 4))
                self.combo_r_met.grid(row=0, column=1, padx=(0, 4))
                self.lbl_r_op.grid(row=0, column=2, padx=(0, 4))
                self.spin_r_min.grid(row=0, column=3, padx=(0, 2))
                self.lbl_r_pct.grid(row=0, column=4, padx=(0, 4))
                self.entry_r_dest.grid(row=0, column=5, sticky="ew", padx=(0, 6))
                self.cls_rule_btns.grid(row=0, column=6, sticky="e")
            else:
                self.cls_rule_editor.grid_columnconfigure(5, weight=1)
                self.lbl_r_met.grid(row=0, column=0, padx=(0, 4), pady=(0, 4))
                self.combo_r_met.grid(row=0, column=1, padx=(0, 4), pady=(0, 4))
                self.lbl_r_op.grid(row=0, column=2, padx=(0, 4), pady=(0, 4))
                self.spin_r_min.grid(row=0, column=3, padx=(0, 2), pady=(0, 4))
                self.lbl_r_pct.grid(row=0, column=4, padx=(0, 4), pady=(0, 4))
                self.entry_r_dest.grid(row=0, column=5, sticky="ew", pady=(0, 4))
                self.cls_rule_btns.grid(row=1, column=0, columnspan=6, sticky="w")

        rod_wide = width >= 700
        if rod_wide != self._last_cls_rodape_wide:
            self._last_cls_rodape_wide = rod_wide
            self.lbl_cls_rodape.grid_forget()
            self.btn_cls_aplicar.grid_forget()
            self.cls_rodape.grid_columnconfigure(0, weight=1)
            if rod_wide:
                self.lbl_cls_rodape.grid(row=0, column=0, sticky="w")
                self.btn_cls_aplicar.grid(row=0, column=1, sticky="e")
            else:
                self.lbl_cls_rodape.grid(row=0, column=0, sticky="w", pady=(0, 4))
                self.btn_cls_aplicar.grid(row=1, column=0, sticky="e")

    def _carregar_regras_padrao_para(self, nome_col: str):
        prefixo = f"{nome_col} - " if nome_col else "Coleção - "
        self.cls_regras = [
            {"metric": "jump_pct", "min_pct": 50.0, "target": f"{prefixo}Jumps"},
            {"metric": "alt_pct", "min_pct": 35.0, "target": f"{prefixo}Alt"},
            {"metric": "aim_ctrl_pct", "min_pct": 30.0, "target": f"{prefixo}Aim Control"},
            {"metric": "stream_pct", "min_pct": 35.0, "target": f"{prefixo}Streams"},
            {"metric": "tech_pct", "min_pct": 30.0, "target": f"{prefixo}Tech"},
            {"metric": "reading_pct", "min_pct": 30.0, "target": f"{prefixo}Reading"},
        ]
        self._atualizar_preview_cls()

    def _ao_selecionar_colecao_cls(self, _event=None):
        nome = self.cls_colecao_var.get().strip()
        if nome:
            self._carregar_regras_padrao_para(nome)

    def cls_resetar_regras_padrao(self):
        nome = self.cls_colecao_var.get().strip() or self.cls_col_origem_analisada
        self._carregar_regras_padrao_para(nome)

    def _ao_selecionar_regra_cls(self, _event=None):
        sel = self.tree_cls_regras.selection()
        if not sel:
            return
        idx = int(sel[0])
        if 0 <= idx < len(self.cls_regras):
            r = self.cls_regras[idx]
            self.cls_regra_metrica_var.set(STYLE_METRIC_LABELS.get(r["metric"], "Jump %"))
            self.cls_regra_min_var.set(f"{r['min_pct']:.0f}")
            self.cls_regra_destino_var.set(r["target"])

    def cls_adicionar_ou_atualizar_regra(self):
        metric_lbl = self.cls_regra_metrica_var.get().strip()
        metric = LABEL_TO_METRIC.get(metric_lbl)
        if not metric:
            return
        min_val = _parse_float_filtro(self.cls_regra_min_var.get())
        if min_val is None or min_val < 0 or min_val > 100:
            messagebox.showwarning("Porcentagem inválida", "Digite um valor entre 0 e 100 para a porcentagem mínima.")
            return
        target = self.cls_regra_destino_var.get().strip()
        if not target:
            messagebox.showwarning("Destino vazio", "Informe o nome da coleção de destino.")
            return

        sel = self.tree_cls_regras.selection()
        nova = {"metric": metric, "min_pct": float(min_val), "target": target}
        if sel:
            idx = int(sel[0])
            if 0 <= idx < len(self.cls_regras):
                self.cls_regras[idx] = nova
            else:
                self.cls_regras.append(nova)
        else:
            self.cls_regras.append(nova)

        self._atualizar_preview_cls()

    def cls_remover_regra(self):
        sel = self.tree_cls_regras.selection()
        if not sel:
            return
        idx = int(sel[0])
        if 0 <= idx < len(self.cls_regras):
            del self.cls_regras[idx]
            self._atualizar_preview_cls()

    def _atualizar_preview_cls(self):
        modo_atrib = self.cls_modo_atrib_var.get()
        contagem_por_destino: dict[str, int] = {}
        movidos = 0
        ficam = 0

        for it in self.cls_resultados:
            dests = resolver_destinos_regras(it, self.cls_regras, modo_atrib)
            it["_preview_destinos"] = dests
            if dests:
                movidos += 1
                for d in dests:
                    contagem_por_destino[d] = contagem_por_destino.get(d, 0) + 1
            else:
                ficam += 1

        for iid in self.tree_cls_regras.get_children():
            self.tree_cls_regras.delete(iid)
        for i, r in enumerate(self.cls_regras):
            lbl_m = STYLE_METRIC_LABELS.get(r["metric"], r["metric"])
            qtd = contagem_por_destino.get(r["target"], 0)
            self.tree_cls_regras.insert(
                "",
                "end",
                iid=str(i),
                values=(lbl_m, f">= {r['min_pct']:.0f}%", r["target"], f"{qtd} mapas"),
            )

        if self.cls_resultados:
            if self.cls_remover_origem_var.get():
                self.cls_info_rodape_var.set(
                    f"Movidos para novas coleções: {movidos} | Ficam na atual: {ficam}"
                )
            else:
                self.cls_info_rodape_var.set(
                    f"Copiados para novas coleções: {movidos} | Todos permanecem na atual."
                )
            self.btn_cls_aplicar.config(state="normal" if movidos > 0 else "disabled")
        else:
            self.cls_info_rodape_var.set("Nenhuma análise feita ainda.")
            self.btn_cls_aplicar.config(state="disabled")

        self._renderizar_tree_cls()

    def _ordenar_cls_por_coluna(self, col: str):
        if self.cls_sort_col == col:
            self.cls_sort_desc = not self.cls_sort_desc
        else:
            self.cls_sort_col = col
            self.cls_sort_desc = col in ("ar", "jump", "alt", "aim_ctrl", "stream", "tech", "reading", "max_str", "sr")
        self._renderizar_tree_cls()

    def _chave_ordenacao_cls(self, it: dict, col: str):
        mapa_campo = {
            "ar": "ar",
            "jump": "jump_pct",
            "alt": "alt_pct",
            "aim_ctrl": "aim_ctrl_pct",
            "stream": "stream_pct",
            "tech": "tech_pct",
            "reading": "reading_pct",
            "max_str": "max_stream",
            "sr": "sr"
        }
        if col in mapa_campo:
            return it.get(mapa_campo[col]) or 0.0
        if col == "destino":
            return ", ".join(it.get("_preview_destinos") or [])
        return (it.get(col) or "").lower()

    def _renderizar_tree_cls(self):
        for iid in self.tree_cls.get_children():
            self.tree_cls.delete(iid)

        filtro_est = self.cls_filtro_estilo_var.get().strip()
        itens = self.cls_resultados
        if filtro_est and filtro_est != "Todos":
            itens = [it for it in itens if filtro_est.lower() in (it.get("estilo") or "").lower()]

        if self.cls_sort_col:
            col = self.cls_sort_col
            itens = sorted(itens, key=lambda it: self._chave_ordenacao_cls(it, col), reverse=self.cls_sort_desc)

        for it in itens:
            dests = it.get("_preview_destinos") or []
            dest_txt = ", ".join(dests) if dests else "(fica na atual)"
            sr_txt = f"{it['sr']:.2f}★" if it.get("sr") is not None else "-"
            ar_txt = f"{it['ar']:.1f}" if it.get("ar") is not None else "-"
            self.tree_cls.insert(
                "",
                "end",
                values=(
                    it["titulo"],
                    it["diff"],
                    sr_txt,
                    ar_txt,
                    it["estilo"],
                    f"{it['jump_pct']:.0f}%",
                    f"{it['alt_pct']:.0f}%",
                    f"{it['aim_ctrl_pct']:.0f}%",
                    f"{it['stream_pct']:.0f}%",
                    f"{it['tech_pct']:.0f}%",
                    f"{it.get('reading_pct', 0.0):.0f}%",
                    str(it["max_stream"]) if it.get("max_stream") else "-",
                    dest_txt,
                ),
            )

    def cancelar_analise_cls(self):
        if self.cls_cancel_event:
            self.cls_cancel_event.set()
            self.btn_cls_cancelar.config(state="disabled")
            self.status_var.set("Cancelando análise...")

    def analisar_colecao_cls_thread(self):
        if self.cls_analisando or self.baixando_collector or self.buscando_collector:
            return

        songs_dir = self._songs_path()
        if not songs_dir or not songs_dir.exists():
            messagebox.showwarning("Pasta Songs ausente", "Selecione uma pasta válida do osu! stable com pasta Songs.")
            return

        nome_col = self.cls_colecao_var.get().strip()
        if not nome_col or nome_col not in self.collections:
            messagebox.showwarning("Nenhuma coleção", "Selecione uma coleção existente para analisar.")
            return

        hashes = self.collections.get(nome_col, [])
        if not hashes:
            messagebox.showinfo("Coleção vazia", f"A coleção '{nome_col}' não possui mapas.")
            return

        self.cls_analisando = True
        self.cls_cancel_event = threading.Event()
        self.btn_cls_analisar.config(state="disabled")
        self.btn_cls_aplicar.config(state="disabled")
        self.btn_cls_cancelar.config(state="normal")
        self.cls_resumo_var.set(f"Analisando '{nome_col}' ({len(hashes)} mapas)...")
        self.status_var.set(f"Analisando mapas de '{nome_col}'...")

        def status_cb(msg: str):
            if not (self.cls_cancel_event and self.cls_cancel_event.is_set()):
                self.after(0, lambda m=msg: self.status_var.set(m))

        def tarefa():
            try:
                resultados, nao_encontrados = classificar_colecao_local(
                    songs_dir,
                    hashes,
                    status_cb=status_cb,
                    cancel_event=self.cls_cancel_event,
                )

                def concluir():
                    self.cls_col_origem_analisada = nome_col
                    self.cls_resultados = resultados
                    self.cls_sort_col = None
                    self._atualizar_preview_cls()

                    contagem_est: dict[str, int] = {}
                    for r in resultados:
                        est_base = r["estilo"].split(" / ")[0]
                        contagem_est[est_base] = contagem_est.get(est_base, 0) + 1
                    resumo_est = ", ".join(
                        f"{k}: {v}" for k, v in sorted(contagem_est.items(), key=lambda x: -x[1])
                    )
                    falta_txt = f" ({nao_encontrados} não achados em Songs)" if nao_encontrados else ""
                    self.cls_resumo_var.set(f"{len(resultados)} analisados{falta_txt} — {resumo_est}")
                    self.status_var.set(f"Análise concluída: {len(resultados)} mapa(s) classificados.")

                self.after(0, concluir)
            except BuscaCanceladaError:
                self.after(0, lambda: self.status_var.set("Análise cancelada."))
                self.after(0, lambda: self.cls_resumo_var.set("Análise cancelada."))
            except Exception as exc:
                self.after(0, lambda: messagebox.showerror("Erro ao analisar mapas", str(exc)))
                self.after(0, lambda: self.status_var.set("Falha ao analisar coleção."))
            finally:
                def restaurar():
                    self.cls_analisando = False
                    self.btn_cls_analisar.config(state="normal")
                    self.btn_cls_cancelar.config(state="disabled")

                self.after(0, restaurar)

        threading.Thread(target=tarefa, daemon=True).start()

    def aplicar_divisao_cls(self):
        if not self.cls_resultados or self.cls_analisando:
            return
        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return

        origem = self.cls_col_origem_analisada
        if not origem:
            return

        remover_origem = self.cls_remover_origem_var.get()
        modo_atrib = self.cls_modo_atrib_var.get()

        por_destino: dict[str, list[str]] = {}
        hashes_movidos: set[str] = set()

        for it in self.cls_resultados:
            dests = resolver_destinos_regras(it, self.cls_regras, modo_atrib)
            if dests:
                hashes_movidos.add(it["md5"])
                for d in dests:
                    por_destino.setdefault(d, []).append(it["md5"])

        if not por_destino:
            messagebox.showinfo("Nada para mover", "Nenhum mapa atingiu as porcentagens mínimas das regras.")
            return

        resumo_linhas = [f"Coleção origem: '{origem}'", ""]
        for dest, hs in sorted(por_destino.items(), key=lambda x: -len(x[1])):
            resumo_linhas.append(f"• {dest}: +{len(set(hs))} mapa(s)")

        resumo_linhas.append("")
        if remover_origem:
            resumo_linhas.append(f"Serão REMOVIDOS de '{origem}': {len(hashes_movidos)} mapa(s).")
        else:
            resumo_linhas.append(f"Os mapas permanecerão também em '{origem}'.")

        resumo_linhas.append("\nDeseja gravar no collection.db? (backup .db.bak será criado)")

        if not messagebox.askyesno("Confirmar divisão de coleção", "\n".join(resumo_linhas)):
            return

        try:
            if db.exists():
                self.version, self.collections = ler_collection_db(db)

            for dest, hs in por_destino.items():
                atual = self.collections.get(dest, [])
                self.collections[dest] = list(dict.fromkeys(atual + hs))

            if remover_origem and origem in self.collections:
                self.collections[origem] = [
                    h for h in self.collections[origem]
                    if h.lower() not in hashes_movidos
                ]

            salvar_collection_db(db, self.version, self.collections, backup=True)
            self.carregar_colecoes()
        except Exception as exc:
            messagebox.showerror("Erro ao salvar collection.db", str(exc))
            return

        self.status_var.set(f"Divisão aplicada! {len(por_destino)} coleção(ões) atualizadas.")
        messagebox.showinfo("Concluído", "Coleções atualizadas com sucesso no collection.db!")

    # -----------------------------------------------------------------
    # Métodos compartilhados (Collector / Local / Geral)
    # -----------------------------------------------------------------
    def _coletar_filtros(self) -> dict:
        return {
            "texto": self.collector_filtro_var.get().strip().lower(),
            "modo": self.filtro_modo_var.get().strip(),
            "sr_min": _parse_float_filtro(self.filtro_sr_min_var.get()),
            "sr_max": _parse_float_filtro(self.filtro_sr_max_var.get()),
            "ar_min": _parse_float_filtro(self.filtro_ar_min_var.get()),
            "ar_max": _parse_float_filtro(self.filtro_ar_max_var.get()),
            "bpm_min": _parse_float_filtro(self.filtro_bpm_min_var.get()),
            "bpm_max": _parse_float_filtro(self.filtro_bpm_max_var.get()),
            "cs_min": _parse_float_filtro(self.filtro_cs_min_var.get()),
            "cs_max": _parse_float_filtro(self.filtro_cs_max_var.get()),
            "od_min": _parse_float_filtro(self.filtro_od_min_var.get()),
            "od_max": _parse_float_filtro(self.filtro_od_max_var.get()),
            "len_min": _parse_duracao_filtro(self.filtro_len_min_var.get()),
            "len_max": _parse_duracao_filtro(self.filtro_len_max_var.get()),
        }

    def limpar_filtros_collector(self):
        for var in (
            self.collector_filtro_var,
            self.filtro_sr_min_var,
            self.filtro_sr_max_var,
            self.filtro_ar_min_var,
            self.filtro_ar_max_var,
            self.filtro_bpm_min_var,
            self.filtro_bpm_max_var,
            self.filtro_cs_min_var,
            self.filtro_cs_max_var,
            self.filtro_od_min_var,
            self.filtro_od_max_var,
            self.filtro_len_min_var,
            self.filtro_len_max_var,
        ):
            var.set("")
        self.filtro_modo_var.set("Todos")

    def _ordenar_por_coluna(self, col: str):
        if self.collector_sort_col == col:
            self.collector_sort_desc = not self.collector_sort_desc
        else:
            self.collector_sort_col = col
            self.collector_sort_desc = col in ("sr", "ar", "cs", "od", "bpm", "dur")
        self._renderizar_tree_collector()

    def _chave_ordenacao_item(self, idx: int, col: str):
        it = self.collector_itens[idx]
        if col == "set_id":
            return it.get("set_id") or 0
        if col == "titulo":
            return (it.get("titulo") or "").lower()
        if col == "diff":
            return (it.get("diff") or "").lower()
        if col == "modo":
            return (it.get("mode") or "").lower()
        if col == "dur":
            return it.get("length") if it.get("length") is not None else -1
        val = it.get(col)
        return val if val is not None else -1.0

    def completar_stats_collector_thread(self):
        if not self.collector_itens or self.buscando_collector or self.baixando_collector:
            return

        self.buscando_collector = True
        self.search_cancel_event = threading.Event()
        self.btn_completar_stats.config(state="disabled")
        self.btn_buscar_col.config(state="disabled")
        self.btn_baixar_col.config(state="disabled")
        self.btn_cancelar_busca.config(state="normal")
        self.status_var.set("Completando AR/CS/OD/BPM/Duração via mirrors...")

        def status_cb(msg: str):
            if not (self.search_cancel_event and self.search_cancel_event.is_set()):
                self.after(0, lambda m=msg: self.status_var.set(m))

        def tarefa():
            try:
                _hidratar_itens_faltantes(
                    self.collector_itens,
                    status_cb=status_cb,
                    cancel_event=self.search_cancel_event,
                    incluir_stats_completos=True,
                )
                self.after(0, self._renderizar_tree_collector)
                self.after(0, lambda: self.status_var.set("Estatísticas dos mapas atualizadas!"))
            except BuscaCanceladaError:
                self.after(0, self._renderizar_tree_collector)
                self.after(0, lambda: self.status_var.set("Atualização de stats cancelada."))
            except Exception as exc:
                self.after(0, lambda: messagebox.showerror("Erro ao completar stats", str(exc)))
            finally:
                def restaurar():
                    self.buscando_collector = False
                    self.btn_buscar_col.config(state="normal")
                    self.btn_baixar_col.config(state="normal")
                    self.btn_cancelar_busca.config(state="disabled")
                    self._atualizar_estado_btn_stats()

                self.after(0, restaurar)

        threading.Thread(target=tarefa, daemon=True).start()

    def _atualizar_estado_btn_stats(self):
        faltando = any(
            it.get("ar") is None or it.get("bpm") is None or it.get("cs") is None or it.get("od") is None
            for it in self.collector_itens
        )
        self.btn_completar_stats.config(state="normal" if (faltando and not self.buscando_collector) else "disabled")

    def abrir_login_osu(self):
        if self.baixando_collector or self.testando_mirrors or self.buscando_collector:
            messagebox.showinfo("Ocupado", "Aguarde a operação atual terminar.")
            return

        def ao_logar(osu_sess: str):
            self.osu_session_var.set(osu_sess)
            self._salvar_session_config()
            self.benchmark_cache = []
            self.status_var.set("Sessão do osu! oficial salva! Testando velocidade dos mirrors...")
            self.testar_mirrors_thread()

        OsuLoginDialog(self, on_success=ao_logar)

    def _alternar_visibilidade_session(self):
        self.entry_osu_session.config(show="" if self.mostrar_session_var.get() else "•")

    def _mostrar_ajuda_session(self):
        messagebox.showinfo(
            "Auth no osu! Oficial",
            "Use 'Entrar (Usuário/Senha)...' para logar direto com seu usuário,\n"
            "senha e o código que o osu! envia para seu e-mail (ou app 2FA).\n\n"
            "Plano B (caso o site exija CAPTCHA na sua rede):\n"
            "1. Faça login em https://osu.ppy.sh no navegador.\n"
            "2. Pressione F12 -> Application/Armazenamento -> Cookies -> osu.ppy.sh.\n"
            "3. Copie o valor de 'osu_session' e cole no campo ao lado.",
        )

    def _salvar_session_config(self):
        valor = self.osu_session_var.get().strip()
        if valor != self.config_local.get("osu_session", ""):
            self.config_local["osu_session"] = valor
            salvar_config(self.config_local)

    def _obter_ou_rodar_benchmark(self, no_video: bool, osu_cookie: str, forcar: bool = False) -> list[dict]:
        cookie_norm = normalizar_cookie_osu(osu_cookie)
        chave = (no_video, cookie_norm)
        agora = time.monotonic()

        if (
            not forcar
            and self.benchmark_cache
            and self.benchmark_cache_key == chave
            and (agora - self.benchmark_cache_ts) < 300
        ):
            return self.benchmark_cache

        resultados = benchmark_mirrors(no_video=no_video, osu_cookie=cookie_norm)
        self.benchmark_cache = resultados
        self.benchmark_cache_key = chave
        self.benchmark_cache_ts = time.monotonic()
        return resultados

    def testar_mirrors_thread(self):
        if self.testando_mirrors or self.baixando_collector:
            return
        self._salvar_session_config()
        no_video = self.collector_no_video_var.get()
        osu_cookie = self.osu_session_var.get().strip()

        self.testando_mirrors = True
        self.btn_testar_mirrors.config(state="disabled")
        self.mirrors_status_var.set("Medindo velocidade e latência dos mirrors...")
        self.status_var.set("Testando velocidade dos mirrors...")

        def tarefa():
            try:
                resultados = self._obter_ou_rodar_benchmark(no_video=no_video, osu_cookie=osu_cookie, forcar=True)
                resumo = formatar_resumo_mirrors(resultados)
                melhores = [r["nome"] for r in resultados if r["ok"]]

                def atualizar():
                    self.mirrors_status_var.set(f"Ranking: {resumo}")
                    if melhores:
                        self.status_var.set(f"Melhor mirror agora: {melhores[0]}")
                    else:
                        self.status_var.set("Nenhum mirror respondeu ao teste.")

                self.after(0, atualizar)
            finally:
                def reabilitar():
                    self.testando_mirrors = False
                    self.btn_testar_mirrors.config(state="normal")

                self.after(0, reabilitar)

        threading.Thread(target=tarefa, daemon=True).start()

    def _ao_clicar_tree_collector(self, event):
        region = self.tree_collector.identify_region(event.x, event.y)
        if region == "heading":
            return
        iid = self.tree_collector.identify_row(event.y)
        if iid and iid in self.collector_tree_to_idx:
            self._alternar_item_collector(iid)

    def _ao_pressionar_espaco_tree(self, _event):
        sel = self.tree_collector.selection()
        if sel and sel[0] in self.collector_tree_to_idx:
            self._alternar_item_collector(sel[0])
            return "break"

    def _alternar_item_collector(self, iid: str):
        idx = self.collector_tree_to_idx[iid]
        novo = not self.collector_checked.get(idx, True)
        self.collector_checked[idx] = novo
        valores = list(self.tree_collector.item(iid, "values"))
        valores[0] = "☑" if novo else "☐"
        self.tree_collector.item(iid, values=valores)
        self._atualizar_info_collector()

    def _marcar_todas_diffs(self):
        for iid, idx in self.collector_tree_to_idx.items():
            self.collector_checked[idx] = True
            valores = list(self.tree_collector.item(iid, "values"))
            valores[0] = "☑"
            self.tree_collector.item(iid, values=valores)
        self._atualizar_info_collector()

    def _desmarcar_todas_diffs(self):
        for iid, idx in self.collector_tree_to_idx.items():
            self.collector_checked[idx] = False
            valores = list(self.tree_collector.item(iid, "values"))
            valores[0] = "☐"
            self.tree_collector.item(iid, values=valores)
        self._atualizar_info_collector()

    def _selecionar_so_visiveis(self):
        visiveis_idx = set(self.collector_tree_to_idx.values())
        for i in range(len(self.collector_itens)):
            self.collector_checked[i] = i in visiveis_idx
        for iid, idx in self.collector_tree_to_idx.items():
            valores = list(self.tree_collector.item(iid, "values"))
            valores[0] = "☑"
            self.tree_collector.item(iid, values=valores)
        self._atualizar_info_collector()

    def _atualizar_info_collector(self):
        if not self.collector_itens:
            self.lbl_collector_info.config(text="Nenhuma coleção carregada.")
            return
        total = len(self.collector_itens)
        visiveis = len(self.collector_tree_to_idx)
        filtros = self._coletar_filtros()
        restringir = self.collector_filtrar_download_var.get()

        para_baixar = [
            it
            for idx, it in enumerate(self.collector_itens)
            if self.collector_checked.get(idx, True) and (not restringir or _item_passa_filtro(it, filtros))
        ]
        sets_baixar = len({it["set_id"] for it in para_baixar if it.get("set_id")})
        self.lbl_collector_info.config(
            text=f"Visíveis: {visiveis}/{total} | Para baixar: {len(para_baixar)} diff(s) em {sets_baixar} mapa(s)."
        )

    def _agendar_filtro_collector(self, *_):
        if self._filtro_after_id is not None:
            self.after_cancel(self._filtro_after_id)
        self._filtro_after_id = self.after(150, self._renderizar_tree_collector)

    def _renderizar_tree_collector(self):
        self._filtro_after_id = None
        for item_id in self.tree_collector.get_children():
            self.tree_collector.delete(item_id)
        self.collector_tree_to_idx.clear()

        filtros = self._coletar_filtros()
        indices = [idx for idx, item in enumerate(self.collector_itens) if _item_passa_filtro(item, filtros)]

        if self.collector_sort_col:
            col = self.collector_sort_col
            indices.sort(key=lambda idx: self._chave_ordenacao_item(idx, col), reverse=self.collector_sort_desc)

        for idx in indices:
            item = self.collector_itens[idx]
            diff_exibicao = item.get("diff") or "Diff (sem metadados)"
            set_exibicao = str(item["set_id"]) if item.get("set_id") else "-"
            marcado = self.collector_checked.get(idx, True)
            sr_txt = f"{item['sr']:.2f}★" if item.get("sr") is not None else "-"
            ar_txt = _formatar_num(item.get("ar"), 1)
            cs_txt = _formatar_num(item.get("cs"), 1)
            od_txt = _formatar_num(item.get("od"), 1)
            bpm_txt = _formatar_num(item.get("bpm"), 0)
            dur_txt = _formatar_duracao(item.get("length"))
            modo_txt = item.get("mode") or "-"

            iid = self.tree_collector.insert(
                "",
                "end",
                values=(
                    "☑" if marcado else "☐",
                    set_exibicao,
                    item["titulo"],
                    diff_exibicao,
                    sr_txt,
                    ar_txt,
                    cs_txt,
                    od_txt,
                    bpm_txt,
                    dur_txt,
                    modo_txt,
                ),
            )
            self.collector_tree_to_idx[iid] = idx

        self._atualizar_info_collector()
        self._atualizar_estado_btn_stats()

    def cancelar_busca_collector(self):
        if self.search_cancel_event:
            self.search_cancel_event.set()
            self.btn_cancelar_busca.config(state="disabled")
            self.status_var.set("Cancelando busca...")

    def buscar_collector_thread(self):
        if self.baixando_collector or self.buscando_collector:
            messagebox.showinfo("Ocupado", "Aguarde a operação atual terminar ou cancele-a primeiro.")
            return

        col_id = extrair_id_colecao(self.collector_link_var.get())
        if not col_id:
            messagebox.showwarning("Link inválido", "Cole um link válido do osu!Collector ou o ID numérico da coleção.")
            return

        self.buscando_collector = True
        self.search_cancel_event = threading.Event()
        self.btn_buscar_col.config(state="disabled")
        self.btn_baixar_col.config(state="disabled")
        self.btn_completar_stats.config(state="disabled")
        self.btn_cancelar_busca.config(state="normal")
        self.status_var.set(f"Buscando coleção #{col_id} no osu!Collector...")

        def status_cb(msg: str):
            if not (self.search_cancel_event and self.search_cancel_event.is_set()):
                self.after(0, lambda m=msg: self.status_var.set(m))

        def tarefa():
            try:
                nome_col, itens = buscar_dados_collector(
                    col_id,
                    status_cb=status_cb,
                    cancel_event=self.search_cancel_event,
                )
                self.after(0, lambda: self._popular_diffs_collector(nome_col, itens))
            except BuscaCanceladaError:
                self.after(0, lambda: self.status_var.set("Busca cancelada."))
            except Exception as exc:
                self.after(0, lambda: messagebox.showerror("Erro ao buscar coleção", str(exc)))
                self.after(0, lambda: self.status_var.set("Falha ao buscar no osu!Collector."))
            finally:
                def restaurar():
                    self.buscando_collector = False
                    self.btn_buscar_col.config(state="normal")
                    self.btn_baixar_col.config(state="normal")
                    self.btn_cancelar_busca.config(state="disabled")
                    self._atualizar_estado_btn_stats()

                self.after(0, restaurar)

        threading.Thread(target=tarefa, daemon=True).start()

    def _popular_diffs_collector(self, nome_col: str, itens: list[dict]):
        self.collector_itens = itens
        self.collector_checked = {i: True for i in range(len(itens))}
        self.collector_sort_col = None
        self.collector_sort_desc = False
        self.collector_nome_var.set(nome_col)
        self.progresso_collector["value"] = 0
        self._renderizar_tree_collector()
        self.status_var.set(f"Coleção '{nome_col}' carregada ({len(itens)} dificuldades específicas).")

    def cancelar_download_collector(self):
        if self.download_cancel_event:
            self.download_cancel_event.set()
            self.status_var.set("Cancelando downloads em andamento...")

    def baixar_e_adicionar_collector_thread(self):
        if self.baixando_collector or self.testando_mirrors or self.buscando_collector:
            return

        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return

        nome_col = self.collector_nome_var.get().strip()
        if not nome_col:
            messagebox.showwarning("Nome vazio", "Informe o nome da coleção.")
            return

        filtros_ativos = self._coletar_filtros()
        restringir = self.collector_filtrar_download_var.get()
        escolhidos = [
            item
            for idx, item in enumerate(self.collector_itens)
            if self.collector_checked.get(idx, True) and (not restringir or _item_passa_filtro(item, filtros_ativos))
        ]
        if not escolhidos:
            messagebox.showwarning(
                "Nenhuma dificuldade",
                "Nenhuma dificuldade marcada passou pelos filtros atuais.",
            )
            return

        try:
            workers = max(1, min(6, int(self.collector_workers_var.get())))
        except Exception:
            workers = 4
            self.collector_workers_var.set(4)

        self._salvar_session_config()
        osu_cookie = normalizar_cookie_osu(self.osu_session_var.get())
        songs_dir = Path(self.pasta_osu_var.get()).expanduser() / "Songs"
        songs_dir.mkdir(parents=True, exist_ok=True)
        no_video = self.collector_no_video_var.get()

        por_set: dict[int, list[dict]] = {}
        sem_set_id: list[dict] = []
        for item in escolhidos:
            if item.get("set_id"):
                por_set.setdefault(int(item["set_id"]), []).append(item)
            else:
                sem_set_id.append(item)

        self.baixando_collector = True
        self.download_cancel_event = threading.Event()
        self.btn_baixar_col.config(state="disabled")
        self.btn_buscar_col.config(state="disabled")
        self.btn_testar_mirrors.config(state="disabled")
        self.btn_login_osu.config(state="disabled")
        self.btn_completar_stats.config(state="disabled")
        self.btn_cancelar_col.config(state="normal")
        self.progresso_collector["maximum"] = max(len(por_set), 1)
        self.progresso_collector["value"] = 0
        self.status_var.set("Indexando pasta Songs...")

        def verificar_local_set(set_id: int, diffs_do_set: list[dict], caminhos: list[Path]) -> tuple[int, list[str] | None]:
            if not caminhos:
                return set_id, None
            entradas_osu = ler_entradas_caminhos_set(caminhos)
            if not entradas_osu:
                return set_id, None
            casados: list[str] = []
            for d in diffs_do_set:
                md5_casado = casar_dificuldade_especifica(d, entradas_osu)
                if not md5_casado:
                    return set_id, None
                casados.append(md5_casado)
            return set_id, casados

        def baixar_set_worker(set_id: int, diffs_do_set: list[dict], router: MirrorRouter) -> dict:
            if self.download_cancel_event.is_set():
                return {"cancelado": True, "set_id": set_id}

            titulo_exibicao = diffs_do_set[0]["titulo"]
            nome_seguro = sanitizar_nome_arquivo(titulo_exibicao)[:80]
            nome_osz = f"{set_id} {nome_seguro}.osz" if nome_seguro else f"{set_id}.osz"
            destino_songs = songs_dir / nome_osz
            mirror_usado = "Local"

            if not validar_osz(destino_songs):
                mirror_usado = baixar_osz_via_router(
                    set_id,
                    destino_songs,
                    router=router,
                    osu_cookie=osu_cookie,
                    cancel_event=self.download_cancel_event,
                )
                if not mirror_usado:
                    return {
                        "cancelado": self.download_cancel_event.is_set(),
                        "falhou": not self.download_cancel_event.is_set(),
                        "set_id": set_id,
                        "titulo": titulo_exibicao,
                    }

            try:
                entradas_osu = ler_metadados_osu_de_osz(destino_songs)
            except Exception:
                return {"cancelado": False, "falhou": True, "set_id": set_id, "titulo": titulo_exibicao}

            hashes_ok: list[str] = []
            nao_encontradas: list[str] = []
            for d in diffs_do_set:
                md5_casado = casar_dificuldade_especifica(d, entradas_osu)
                if md5_casado:
                    hashes_ok.append(md5_casado)
                else:
                    nome_diff_err = d.get("diff") or "sem metadados"
                    nao_encontradas.append(f"[{set_id}] {d['titulo']} [{nome_diff_err}]")

            return {
                "cancelado": False,
                "falhou": False,
                "set_id": set_id,
                "titulo": titulo_exibicao,
                "mirror": mirror_usado,
                "hashes": hashes_ok,
                "nao_encontradas": nao_encontradas,
            }

        def tarefa():
            hashes_para_adicionar: list[str] = []
            sets_locais_reaproveitados = 0
            sets_baixados_ok = 0
            uso_por_mirror: dict[str, int] = {}
            falhas_set: list[int] = []
            diffs_nao_encontradas: list[str] = [
                f"{it['titulo']} [{it.get('diff') or 'sem metadados'}] (sem Set ID)" for it in sem_set_id
            ]
            cancelado = False

            indice_local = indexar_sets_locais(songs_dir)
            para_baixar: list[tuple[int, list[dict]]] = []
            candidatos_locais: list[tuple[int, list[dict], list[Path]]] = []

            for set_id, diffs_do_set in por_set.items():
                caminhos = indice_local.get(set_id)
                if caminhos:
                    candidatos_locais.append((set_id, diffs_do_set, caminhos))
                else:
                    para_baixar.append((set_id, diffs_do_set))

            if candidatos_locais:
                self.after(
                    0,
                    lambda n=len(candidatos_locais): self.status_var.set(
                        f"Verificando {n} mapa(s) já encontrados em Songs/..."
                    ),
                )
                with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool_local:
                    futs = [
                        pool_local.submit(verificar_local_set, sid, diffs, cams)
                        for sid, diffs, cams in candidatos_locais
                    ]
                    mapa_por_set = {sid: diffs for sid, diffs, _ in candidatos_locais}
                    for fut in concurrent.futures.as_completed(futs):
                        sid, casados = fut.result()
                        if casados:
                            hashes_para_adicionar.extend(casados)
                            sets_locais_reaproveitados += 1
                        else:
                            para_baixar.append((sid, mapa_por_set[sid]))

            progresso_atual = sets_locais_reaproveitados
            self.after(0, lambda v=progresso_atual: self.progresso_collector.configure(value=v))

            if para_baixar and not self.download_cancel_event.is_set():
                self.after(0, lambda: self.status_var.set("Medindo velocidade dos mirrors para escolher os melhores..."))
                resultados_bench = self._obter_ou_rodar_benchmark(no_video=no_video, osu_cookie=osu_cookie, forcar=False)
                resumo = formatar_resumo_mirrors(resultados_bench)
                self.after(0, lambda r=resumo: self.mirrors_status_var.set(f"Ranking: {r}"))

                ordenados = [
                    (r["nome"], r["template"])
                    for r in resultados_bench
                    if not (r["nome"] == "osu! Oficial" and not r["ok"])
                ]
                if not ordenados:
                    ordenados = obter_todos_mirrors(no_video=no_video, incluir_oficial=False)

                router = MirrorRouter(ordenados)
                total_dl = len(para_baixar)
                dl_concluidos = 0
                melhor_nome = ordenados[0][0]
                self.after(
                    0,
                    lambda t=total_dl, w=workers, m=melhor_nome: self.status_var.set(
                        f"{sets_locais_reaproveitados} já locais. Baixando {t} mapa(s) (melhor: {m}, {w} simultâneos)..."
                    ),
                )

                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool_dl:
                    futuros = {
                        pool_dl.submit(baixar_set_worker, sid, diffs, router): (sid, diffs[0]["titulo"])
                        for sid, diffs in para_baixar
                    }
                    for fut in concurrent.futures.as_completed(futuros):
                        res = fut.result()
                        dl_concluidos += 1
                        progresso_atual += 1

                        if res.get("cancelado"):
                            cancelado = True
                        elif res.get("falhou"):
                            falhas_set.append(res["set_id"])
                        else:
                            sets_baixados_ok += 1
                            m_usado = res.get("mirror") or "?"
                            uso_por_mirror[m_usado] = uso_por_mirror.get(m_usado, 0) + 1
                            hashes_para_adicionar.extend(res.get("hashes", []))
                            diffs_nao_encontradas.extend(res.get("nao_encontradas", []))

                        sid_res = res["set_id"]
                        tit_res = res.get("titulo") or str(sid_res)
                        m_txt = f" via {res['mirror']}" if res.get("mirror") else ""
                        self.after(
                            0,
                            lambda p=progresso_atual, c=dl_concluidos, t=total_dl, s=sid_res, tit=tit_res, mt=m_txt: (
                                self.progresso_collector.configure(value=p),
                                self.status_var.set(f"Baixando ({c}/{t}){mt}: [{s}] {tit}"),
                            ),
                        )
            elif self.download_cancel_event.is_set():
                cancelado = True

            def finalizar():
                self.baixando_collector = False
                self.btn_baixar_col.config(state="normal")
                self.btn_buscar_col.config(state="normal")
                self.btn_testar_mirrors.config(state="normal")
                self.btn_login_osu.config(state="normal")
                self.btn_cancelar_col.config(state="disabled")
                self._atualizar_estado_btn_stats()

                try:
                    if db.exists():
                        self.version, self.collections = ler_collection_db(db)
                    antes = len(set(self.collections.get(nome_col, [])))
                    combinados = self.collections.get(nome_col, []) + hashes_para_adicionar
                    self.collections[nome_col] = list(dict.fromkeys(combinados))
                    depois = len(self.collections[nome_col])
                    if hashes_para_adicionar or nome_col not in self.collections:
                        salvar_collection_db(db, self.version, self.collections, backup=True)
                    self.carregar_colecoes()
                except Exception as exc:
                    messagebox.showerror("Erro ao salvar coleção", str(exc))
                    return

                adicionados = depois - antes
                titulo_msg = "Download cancelado (progresso salvo)" if cancelado else "Concluído"
                linhas = [
                    f"Coleção '{nome_col}' atualizada!",
                    f"Já existentes em Songs (reaproveitados): {sets_locais_reaproveitados}",
                    f"Sets baixados: {sets_baixados_ok}/{len(por_set)}",
                    f"Dificuldades específicas adicionadas (novas): {adicionados}",
                ]
                if uso_por_mirror:
                    resumo_uso = ", ".join(f"{k}: {v}" for k, v in sorted(uso_por_mirror.items(), key=lambda x: -x[1]))
                    linhas.append(f"Uso por servidor: {resumo_uso}")
                if falhas_set:
                    amostra = ", ".join(map(str, falhas_set[:15]))
                    extra = f" (+{len(falhas_set) - 15})" if len(falhas_set) > 15 else ""
                    linhas.append(f"\nSets sem resposta ({len(falhas_set)}): {amostra}{extra}")
                if diffs_nao_encontradas:
                    amostra_d = "\n  - ".join(diffs_nao_encontradas[:10])
                    extra_d = f"\n  ... e mais {len(diffs_nao_encontradas) - 10}" if len(diffs_nao_encontradas) > 10 else ""
                    linhas.append(f"\nDificuldades específicas não encontradas no .osz ({len(diffs_nao_encontradas)}):\n  - {amostra_d}{extra_d}")

                self.status_var.set(f"+{adicionados} dificuldade(s) específica(s) adicionadas em '{nome_col}'.")
                messagebox.showinfo(titulo_msg, "\n".join(linhas))

            self.after(0, finalizar)

        threading.Thread(target=tarefa, daemon=True).start()

    def _db_path(self) -> Path | None:
        raw = self.pasta_osu_var.get().strip()
        if not raw:
            return None
        return Path(raw).expanduser() / "collection.db"

    def _songs_path(self) -> Path | None:
        raw = self.pasta_osu_var.get().strip()
        if not raw:
            return None
        return Path(raw).expanduser() / "Songs"

    def escolher_pasta_osu(self):
        pasta = filedialog.askdirectory(title="Selecione a pasta raiz do osu! stable")
        if pasta:
            self.pasta_osu_var.set(pasta)
            self._preencher_comando_padrao()
            self.carregar_colecoes()

    def carregar_colecoes(self):
        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return

        try:
            if db.exists():
                self.version, self.collections = ler_collection_db(db)
            else:
                self.version, self.collections = 20250101, {}
        except Exception as exc:
            messagebox.showerror("Erro ao ler collection.db", str(exc))
            return

        atual = self._colecao_selecionada()
        self.lista_col.delete(0, tk.END)
        nomes_ordenados = sorted(self.collections.keys(), key=str.lower)
        for nome in nomes_ordenados:
            qtd = len(self.collections[nome])
            self.lista_col.insert(tk.END, f"{nome}  ({qtd} mapas)")
            if atual == nome:
                self.lista_col.selection_set(tk.END)

        self.combo_collector_nome["values"] = nomes_ordenados
        self.combo_cls_colecao["values"] = nomes_ordenados
        if nomes_ordenados and not self.cls_colecao_var.get():
            self.cls_colecao_var.set(nomes_ordenados[0])
            self._carregar_regras_padrao_para(nomes_ordenados[0])

        self.status_var.set(f"Carregadas {len(self.collections)} coleções de {db}")

    def _colecao_selecionada(self) -> str | None:
        sel = self.lista_col.curselection()
        if not sel:
            return None
        texto = self.lista_col.get(sel[0])
        idx = texto.rfind("  (")
        return texto[:idx] if idx != -1 else texto

    def _validar_selecao_colecao(self) -> tuple[Path, str] | None:
        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return None
        nome_col = self._colecao_selecionada()
        if not nome_col or nome_col not in self.collections:
            messagebox.showwarning("Nenhuma coleção", "Selecione uma coleção válida na lista.")
            return None
        return db, nome_col

    def acao_1_deletar_colecao(self):
        validado = self._validar_selecao_colecao()
        if not validado:
            return
        db, nome_col = validado

        if not messagebox.askyesno(
            "1: Deletar Coleção",
            f"Deletar apenas a coleção '{nome_col}' do collection.db?\nOs mapas na pasta Songs serão mantidos.",
        ):
            return

        try:
            if db.exists():
                self.version, self.collections = ler_collection_db(db)
            if nome_col in self.collections:
                del self.collections[nome_col]
                salvar_collection_db(db, self.version, self.collections, backup=True)
        except Exception as exc:
            messagebox.showerror("Erro ao deletar coleção", str(exc))
            return

        self.carregar_colecoes()
        self.status_var.set(f"Coleção '{nome_col}' removida.")
        messagebox.showinfo("Concluído", f"Coleção '{nome_col}' deletada. Mapas preservados.")

    def acao_2_deletar_mapas_colecao(self):
            validado = self._validar_selecao_colecao()
            if not validado:
                return
            db, nome_col = validado
            songs_dir = self._songs_path()
            if not songs_dir or not songs_dir.exists():
                messagebox.showwarning("Pasta Songs não encontrada", "A pasta Songs não foi encontrada.")
                return

            try:
                if db.exists():
                    self.version, self.collections = ler_collection_db(db)
            except Exception as exc:
                messagebox.showerror("Erro ao ler collection.db", str(exc))
                return

            hashes_alvo = {h.lower() for h in self.collections.get(nome_col, []) if h}
            if not hashes_alvo:
                messagebox.showinfo("Coleção vazia", f"A coleção '{nome_col}' não possui mapas.")
                return

            if not messagebox.askyesno(
                "2: Deletar Mapas da Coleção",
                f"Apagar da pasta Songs os mapas exclusivos da coleção '{nome_col}'?\n\n"
                f"Mapas (ou pastas/.osz) que também estejam em outras coleções serão\n"
                f"mantidos para não quebrar suas outras coleções.\nA coleção continuará na lista.",
            ):
                return

            protected_hashes = {
                h.lower()
                for col_name, hs in self.collections.items()
                if col_name != nome_col
                for h in hs
                if h
            }

            try:
                removidos, hashes_removidos, protegidos = deletar_mapas_por_hashes(
                    songs_dir,
                    hashes_alvo,
                    protected_hashes=protected_hashes,
                )
                self.collections[nome_col] = [
                    h for h in self.collections.get(nome_col, [])
                    if h.lower() not in hashes_removidos
                ]
                if hashes_removidos:
                    salvar_collection_db(db, self.version, self.collections, backup=True)
            except Exception as exc:
                messagebox.showerror("Erro ao deletar mapas", str(exc))
                return

            self.carregar_colecoes()
            self.status_var.set(f"{removidos} mapa(s) apagados de Songs ({protegidos} protegidos).")
            msg = f"{removidos} conjunto(s) de mapas removidos de Songs."
            if protegidos:
                msg += f"\n{protegidos} conjunto(s) foram mantidos por também estarem em outras coleções."
            messagebox.showinfo("Concluído", msg)

    def acao_3_deletar_colecao_e_mapas(self):
        validado = self._validar_selecao_colecao()
        if not validado:
            return
        db, nome_col = validado
        songs_dir = self._songs_path()
        if not songs_dir or not songs_dir.exists():
            messagebox.showwarning("Pasta Songs não encontrada", "A pasta Songs não foi encontrada.")
            return

        try:
            if db.exists():
                self.version, self.collections = ler_collection_db(db)
        except Exception as exc:
            messagebox.showerror("Erro ao ler collection.db", str(exc))
            return

        hashes_alvo = {h.lower() for h in self.collections.get(nome_col, []) if h}
        if not messagebox.askyesno(
            "3: Deletar Coleção e Mapas da Coleção",
            f"Remover a coleção '{nome_col}' do collection.db E apagar da pasta Songs\n"
            f"os mapas exclusivos dela?\n\n"
            f"Mapas compartilhados com outras coleções serão preservados em Songs.",
        ):
            return

        protected_hashes = {
            h.lower()
            for col_name, hs in self.collections.items()
            if col_name != nome_col
            for h in hs
            if h
        }

        try:
            removidos, _, protegidos = deletar_mapas_por_hashes(
                songs_dir,
                hashes_alvo,
                protected_hashes=protected_hashes,
            )
            if nome_col in self.collections:
                del self.collections[nome_col]
            salvar_collection_db(db, self.version, self.collections, backup=True)
        except Exception as exc:
            messagebox.showerror("Erro ao deletar coleção e mapas", str(exc))
            return

        self.carregar_colecoes()
        self.status_var.set(f"Coleção '{nome_col}' e {removidos} mapa(s) removidos.")
        msg = f"Coleção '{nome_col}' deletada e {removidos} conjunto(s) de mapas apagados de Songs."
        if protegidos:
            msg += f"\n{protegidos} conjunto(s) foram preservados por também estarem em outras coleções."
        messagebox.showinfo("Concluído", msg)

    def criar_colecao(self):
        nome = self.nova_colecao_var.get().strip()
        if not nome:
            messagebox.showwarning("Nome vazio", "Digite um nome para a nova coleção.")
            return

        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return

        if nome not in self.collections:
            self.collections[nome] = []
            try:
                salvar_collection_db(db, self.version, self.collections, backup=True)
            except Exception as exc:
                messagebox.showerror("Erro ao salvar", str(exc))
                return

        self.nova_colecao_var.set("")
        self.carregar_colecoes()
        for i in range(self.lista_col.size()):
            texto_item = self.lista_col.get(i)
            idx_par = texto_item.rfind("  (")
            nome_item = texto_item[:idx_par] if idx_par != -1 else texto_item
            if nome_item == nome:
                self.lista_col.selection_clear(0, tk.END)
                self.lista_col.selection_set(i)
                self.lista_col.see(i)
                break
        self.status_var.set(f"Coleção '{nome}' pronta.")

    def renomear_colecao(self):
        validado = self._validar_selecao_colecao()
        if not validado:
            return
        db, nome_atual = validado

        novo_nome_raw = simpledialog.askstring(
            "Renomear coleção",
            f"Novo nome para a coleção '{nome_atual}':",
            initialvalue=nome_atual,
            parent=self,
        )
        if novo_nome_raw is None:
            return

        novo_nome = novo_nome_raw.strip()
        if not novo_nome:
            messagebox.showwarning("Nome vazio", "O nome da coleção não pode ficar em branco.")
            return
        if novo_nome == nome_atual:
            return

        try:
            if db.exists():
                self.version, self.collections = ler_collection_db(db)
            if nome_atual not in self.collections:
                messagebox.showwarning("Não encontrada", f"A coleção '{nome_atual}' não existe mais no collection.db.")
                self.carregar_colecoes()
                return

            if novo_nome in self.collections:
                if not messagebox.askyesno(
                    "Coleção já existe",
                    f"Já existe uma coleção chamada '{novo_nome}'.\n"
                    f"Deseja mesclar os mapas de '{nome_atual}' dentro de '{novo_nome}' e remover '{nome_atual}'?",
                ):
                    return
                combinados = self.collections[novo_nome] + self.collections[nome_atual]
                self.collections[novo_nome] = list(dict.fromkeys(combinados))
                del self.collections[nome_atual]
            else:
                novas_cols: dict[str, list[str]] = {}
                for k, v in self.collections.items():
                    if k == nome_atual:
                        novas_cols[novo_nome] = v
                    else:
                        novas_cols[k] = v
                self.collections = novas_cols

            salvar_collection_db(db, self.version, self.collections, backup=True)
        except Exception as exc:
            messagebox.showerror("Erro ao renomear coleção", str(exc))
            return

        if self.cls_colecao_var.get() == nome_atual:
            self.cls_colecao_var.set(novo_nome)
        if self.cls_col_origem_analisada == nome_atual:
            self.cls_col_origem_analisada = novo_nome
        if self.collector_nome_var.get() == nome_atual:
            self.collector_nome_var.set(novo_nome)

        self.carregar_colecoes()
        for i in range(self.lista_col.size()):
            texto_item = self.lista_col.get(i)
            idx_par = texto_item.rfind("  (")
            nome_item = texto_item[:idx_par] if idx_par != -1 else texto_item
            if nome_item == novo_nome:
                self.lista_col.selection_clear(0, tk.END)
                self.lista_col.selection_set(i)
                self.lista_col.see(i)
                break

        self.status_var.set(f"Coleção '{nome_atual}' renomeada para '{novo_nome}'.")

    def _atualizar_lista_osz(self):
        self.selected_osz = list(dict.fromkeys(self.selected_osz))
        self.lista_osz.delete(0, tk.END)
        for p in self.selected_osz:
            self.lista_osz.insert(tk.END, p.name)
        self.lbl_osz.config(text=f"{len(self.selected_osz)} arquivo(s) .osz selecionado(s).")

    def escolher_arquivos_osz(self):
        arquivos = filedialog.askopenfilenames(
            title="Selecione arquivos .osz",
            filetypes=[("Mapas osu!", "*.osz"), ("Todos os arquivos", "*.*")],
        )
        if arquivos:
            self.selected_osz.extend(Path(a) for a in arquivos)
            self._atualizar_lista_osz()

    def escolher_pasta_osz(self):
        pasta = filedialog.askdirectory(title="Selecione a pasta com arquivos .osz")
        if pasta:
            self.selected_osz.extend(sorted(Path(pasta).rglob("*.osz")))
            self._atualizar_lista_osz()

    def limpar_osz(self):
        self.selected_osz.clear()
        self._atualizar_lista_osz()

    def adicionar_na_colecao(self):
        db = self._db_path()
        if not db:
            messagebox.showwarning("Pasta ausente", "Selecione primeiro a pasta do osu! stable.")
            return

        nome_col = self._colecao_selecionada()
        if not nome_col:
            messagebox.showwarning("Nenhuma coleção", "Selecione uma coleção na lista à esquerda.")
            return

        if not self.selected_osz:
            messagebox.showwarning("Sem mapas", "Escolha pelo menos um arquivo .osz ou pasta.")
            return

        songs_dir = (Path(self.pasta_osu_var.get()).expanduser() / "Songs") if self.copiar_songs_var.get() else None

        try:
            novos_hashes, copiados = extrair_hashes_osz(self.selected_osz, songs_dir)
            antes = len(set(self.collections.get(nome_col, [])))
            combinados = self.collections.get(nome_col, []) + novos_hashes
            self.collections[nome_col] = list(dict.fromkeys(combinados))
            depois = len(self.collections[nome_col])
            salvar_collection_db(db, self.version, self.collections, backup=True)
        except Exception as exc:
            messagebox.showerror("Erro ao adicionar mapas", str(exc))
            return

        adicionados = depois - antes
        self.carregar_colecoes()
        self.status_var.set(f"+{adicionados} dificuldades em '{nome_col}'.")
        messagebox.showinfo(
            "Concluído",
            f"Coleção '{nome_col}' atualizada!\n"
            f"Novas dificuldades adicionadas: {adicionados}\n"
            f"Arquivos .osz copiados para Songs: {copiados}",
        )

    def abrir_osu(self):
        cmd = self.comando_abrir_var.get().strip()
        if not cmd:
            pasta = Path(self.pasta_osu_var.get().strip()).expanduser()
            exe = pasta / "osu!.exe"
            if exe.exists():
                cmd = f'wine "{exe}"' if sys.platform.startswith("linux") else f'"{exe}"'
            else:
                messagebox.showwarning("Comando vazio", "Informe o comando para abrir o osu!.")
                return

        try:
            subprocess.Popen(cmd, shell=True)
            self.status_var.set(f"Iniciando osu! ({cmd})...")
        except Exception as exc:
            messagebox.showerror("Erro ao iniciar osu!", str(exc))


if __name__ == "__main__":
    OsuCollectionsApp().mainloop()
