"""2-Key Tiles beatmap backend.

POST /api/analyze  { "url": "<youtube_or_spotify_url>" }
  -> { "videoId": "...", "title": "...", "duration": 180.5, "source": "youtube",
       "audioUrl": "/api/audio/<token>",
       "notes": [ { "time": 1.24, "lane": 0, "strength": 0.8 }, ... ] }

GET  /api/audio/<token>   stream the cached audio for in-browser playback
GET  /api/health          {"status": "ok"}
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlencode, urlparse

import librosa
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from yt_dlp import YoutubeDL

app = FastAPI(title="2-Key Tiles Beatmap API", version="1.1.0")

# CORS open for local frontend testing (file://, localhost, any port).
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
HOP_LENGTH = 512          # STFT / onset-envelope hop
SAMPLE_RATE = 22050       # analysis sample rate
MIN_GAP = 0.14            # minimum seconds between consecutive notes (140 ms)
RAPID_GAP = 0.30          # below this gap, same-lane repeats alternate lanes
MIN_STRENGTH = 0.08       # drop very weak onsets
HOLD_MIN = 0.45           # shortest hold (seconds) that becomes a long tile
HOLD_MAX = 2.0            # longest hold (seconds)
HOLD_SUSTAIN_RATIO = 0.45 # sound must stay above this share of the onset level
HOLD_SPACING = 1.2        # minimum seconds between two hold starts
HOLD_GAP = 0.15           # gap kept between a hold end and the next note in its lane

YOUTUBE_HOSTS = {
    "youtube.com",
    "music.youtube.com",
    "m.youtube.com",
    "youtube-nocookie.com",
    "www.youtube.com",
    "www.music.youtube.com",
    "www.youtube-nocookie.com",
}
SPOTIFY_HOSTS = {"open.spotify.com", "play.spotify.com", "spotify.com", "www.spotify.com"}

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
SPOTIFY_ID_RE = re.compile(r"^[A-Za-z0-9]{22}$")

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)

# Short-lived playback cache: the analyzed audio is kept so the browser can
# play it when a YouTube video blocks embedded playback.
CACHE_DIR = os.path.join(tempfile.gettempdir(), "2keytiles_audio_cache")
CACHE_TTL_SECONDS = 30 * 60
MAX_CACHE_FILES = 6
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
AUDIO_MEDIA_TYPES = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".webm": "audio/webm",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
}


# ---------------------------------------------------------------------------
# Request model
# ---------------------------------------------------------------------------
class AnalyzeRequest(BaseModel):
    url: str
    lanes: int = 2  # number of lanes (tiles across), 2..8


# ---------------------------------------------------------------------------
# Link parsing
# ---------------------------------------------------------------------------
def extract_video_id(url: str) -> str:
    """Return the 11-character YouTube video ID, or raise ValueError."""
    if not url or not isinstance(url, str):
        raise ValueError("Please provide a YouTube or Spotify link.")

    raw = url.strip()
    if "://" not in raw:
        raw = "https://" + raw

    try:
        parsed = urlparse(raw)
    except Exception:
        raise ValueError("That is not a valid URL.")

    host = (parsed.hostname or "").lower()

    if host == "youtu.be":
        vid = parsed.path.strip("/").split("/")[0]
        if VIDEO_ID_RE.match(vid):
            return vid
        raise ValueError("Could not find a video ID in that youtu.be link.")

    if host not in YOUTUBE_HOSTS:
        raise ValueError("Only YouTube, YouTube Music and Spotify links are supported.")

    query = parse_qs(parsed.query)
    if "v" in query and query["v"]:
        vid = query["v"][0].strip()
        if VIDEO_ID_RE.match(vid):
            return vid

    # /embed/<id>, /shorts/<id>, /live/<id>, /v/<id>
    match = re.match(r"^/(?:embed|shorts|live|v)/([A-Za-z0-9_-]{11})", parsed.path or "")
    if match:
        return match.group(1)

    raise ValueError("Could not find a video ID in that YouTube link.")


def parse_source(url: str) -> Tuple[str, str]:
    """Return ("youtube", video_id) or ("spotify", track_id), or raise ValueError."""
    raw = url.strip()

    # spotify:track:<id> URI
    if raw.lower().startswith("spotify:"):
        parts = raw.split(":")
        if len(parts) >= 3 and parts[1].lower() == "track" and SPOTIFY_ID_RE.match(parts[2]):
            return "spotify", parts[2]
        raise ValueError("Only Spotify track links are supported. Open a song and copy its link.")

    candidate = raw if "://" in raw else "https://" + raw
    try:
        host = (urlparse(candidate).hostname or "").lower()
    except Exception:
        host = ""

    if host in SPOTIFY_HOSTS:
        segments = [s for s in (urlparse(candidate).path or "").split("/") if s]
        if segments and segments[0].lower().startswith("intl-"):
            segments = segments[1:]
        if len(segments) >= 2 and SPOTIFY_ID_RE.match(segments[1]):
            kind = segments[0].lower()
            if kind == "track":
                return "spotify", segments[1]
            if kind in ("album", "playlist", "artist", "episode", "show"):
                raise ValueError("Only Spotify track links are supported. Open one song and copy its link.")
        raise ValueError("Could not find a track ID in that Spotify link.")

    return "youtube", extract_video_id(raw)


# ---------------------------------------------------------------------------
# Spotify -> YouTube resolution (no Spotify account or API key needed)
# ---------------------------------------------------------------------------
def resolve_spotify_track(track_id: str) -> Dict[str, Any]:
    """Read the track title and artists from Spotify's public embed page."""
    meta: Dict[str, Any] = {"title": None, "artists": [], "duration_ms": None}

    try:
        req = urllib.request.Request(
            f"https://open.spotify.com/embed/track/{track_id}",
            headers={"User-Agent": BROWSER_UA},
        )
        html = urllib.request.urlopen(req, timeout=15).read().decode("utf-8", "replace")
        match = re.search(
            r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>',
            html,
            re.S,
        )
        if match:
            data = json.loads(match.group(1))
            entity = (
                data.get("props", {})
                .get("pageProps", {})
                .get("state", {})
                .get("data", {})
                .get("entity", {})
            )
            if isinstance(entity, dict):
                meta["title"] = entity.get("name") or entity.get("title")
                meta["artists"] = [
                    a.get("name")
                    for a in entity.get("artists", []) or []
                    if isinstance(a, dict) and a.get("name")
                ]
                meta["duration_ms"] = entity.get("duration")
    except Exception:
        pass

    if not meta["title"]:
        # oEmbed fallback (title only).
        try:
            req = urllib.request.Request(
                f"https://open.spotify.com/oembed?url=https://open.spotify.com/track/{track_id}",
                headers={"User-Agent": BROWSER_UA},
            )
            data = json.loads(urllib.request.urlopen(req, timeout=15).read().decode("utf-8", "replace"))
            title = re.sub(r"^Spotify Embed:\s*", "", str(data.get("title") or "")).strip()
            if title:
                meta["title"] = title
        except Exception:
            pass

    if not meta["title"]:
        raise ValueError("Could not read that Spotify track. Check the link, or paste a YouTube link instead.")

    return meta


def search_youtube_candidates(query: str, limit: int = 5) -> List[Dict[str, Any]]:
    """Return up to `limit` YouTube search results as {id, title, duration, views}."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "extract_flat": "in_playlist",
        "skip_download": True,
        "socket_timeout": 20,
        "js_runtimes": _js_runtimes(),
    }
    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{max(1, int(limit))}:{query}", download=False)

    out: List[Dict[str, Any]] = []
    for entry in info.get("entries") or []:
        if not entry or not entry.get("id"):
            continue
        vid = str(entry["id"])
        if not VIDEO_ID_RE.match(vid):
            continue
        out.append(
            {
                "id": vid,
                "title": str(entry.get("title") or ""),
                "duration": entry.get("duration"),
                "views": entry.get("view_count") or 0,
            }
        )
    if not out:
        raise RuntimeError("No matching video was found on YouTube.")
    return out


def search_youtube(query: str) -> str:
    """Return the video ID of the best YouTube search result for the query."""
    return search_youtube_candidates(query, 1)[0]["id"]


def rank_youtube_candidates(candidates: List[Dict[str, Any]], target_duration: Optional[float] = None) -> List[Dict[str, Any]]:
    """Put results whose length is close to the target first, then more popular ones."""

    def key(item: Dict[str, Any]) -> Tuple[int, float, int]:
        dur = item.get("duration")
        diff = 9999.0
        if dur and target_duration:
            try:
                diff = abs(float(dur) - float(target_duration))
            except (TypeError, ValueError):
                diff = 9999.0
        close = diff <= 10.0
        return (0 if close else 1, diff if close else 0.0, -int(item.get("views") or 0))

    return sorted(candidates, key=key)


# ---------------------------------------------------------------------------
# Playback cache (short-lived)
# ---------------------------------------------------------------------------
def _remove_cached(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def _cache_audio(path: str) -> str:
    """Copy the audio file into the short-lived cache and return its token."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    ext = os.path.splitext(path)[1].lower() or ".bin"
    token = secrets.token_urlsafe(18)
    dest = os.path.join(CACHE_DIR, token + ext)
    shutil.copyfile(path, dest)

    # Keep the cache small: drop the oldest files above the limit.
    try:
        files = sorted(
            (os.path.join(CACHE_DIR, name) for name in os.listdir(CACHE_DIR)),
            key=os.path.getmtime,
            reverse=True,
        )
        for old in files[MAX_CACHE_FILES:]:
            _remove_cached(old)
    except OSError:
        pass

    timer = threading.Timer(CACHE_TTL_SECONDS, _remove_cached, args=(dest,))
    timer.daemon = True
    timer.start()
    return token


# ---------------------------------------------------------------------------
# Audio download + conversion (yt-dlp + ffmpeg)
# ---------------------------------------------------------------------------
class AudioDownloadError(RuntimeError):
    """The audio stream could not be downloaded."""


class AudioConvertError(RuntimeError):
    """The downloaded audio could not be converted to a readable WAV file."""


ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _clean_error(exc: Any) -> str:
    """Turn a yt-dlp error into one short line without color codes."""
    text = ANSI_RE.sub("", str(exc or "")).strip()
    text = re.sub(r"^ERROR:\s*", "", text)
    text = re.sub(r"^\[youtube\]\s*[A-Za-z0-9_-]{11}:\s*", "", text)
    return text


# Download strategies, tried in order. YouTube often answers HTTP 403 for one
# stream or client; a fresh extraction or another client usually works.
_DOWNLOAD_ATTEMPTS: Tuple[Tuple[str, Optional[str]], ...] = (
    ("bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio/best", None),
    ("bestaudio[ext=m4a]/bestaudio/best", None),
    ("140/139", None),
    ("251/250/bestaudio", None),
    ("bestaudio/best", None),
    ("140/bestaudio", None),
    ("139/bestaudio", None),
)

def _find_ffmpeg() -> Optional[str]:
    """Return a path to an ffmpeg binary (system or bundled with imageio-ffmpeg)."""
    system = shutil.which("ffmpeg")
    if system:
        return system
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.exists(exe):
            return exe
    except Exception:
        pass
    return None


def _js_runtimes() -> Dict[str, Any]:
    """Enable JavaScript runtimes yt-dlp can use for YouTube extraction."""
    runtimes: Dict[str, Any] = {"deno": {}}
    node = shutil.which("node")
    if node:
        runtimes["node"] = {"path": node}
    return runtimes


def _download_audio(url: str, tmpdir: str) -> Tuple[str, Dict[str, Any]]:
    """Download the best audio-only stream into tmpdir and convert it to WAV.

    Returns (path_to_wav_file, info_dict). Raises AudioDownloadError when the
    download fails and AudioConvertError when ffmpeg cannot make a WAV.
    """
    opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "outtmpl": os.path.join(tmpdir, "audio.%(ext)s"),
        "nocheckcertificate": True,
        "retries": 3,
        "socket_timeout": 20,
        "js_runtimes": _js_runtimes(),
    }

    # YouTube often returns HTTP 403 for one audio stream or client. Try the
    # strategies in order; each one extracts fresh stream URLs.
    info: Optional[Dict[str, Any]] = None
    last_exc: Optional[Exception] = None
    for attempt, (fmt, client) in enumerate(_DOWNLOAD_ATTEMPTS):
        if attempt > 0:
            time.sleep(0.4)  # do not hammer YouTube with back-to-back requests
        for name in os.listdir(tmpdir):
            try:
                os.remove(os.path.join(tmpdir, name))
            except OSError:
                pass
        opts["format"] = fmt
        if client:
            opts["extractor_args"] = {"youtube": {"player_client": [client]}}
        else:
            opts.pop("extractor_args", None)
        try:
            with YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
            if info is not None:
                break
        except Exception as exc:
            last_exc = exc
            info = None

    if info is None:
        raise AudioDownloadError(_clean_error(last_exc) if last_exc else "yt-dlp returned no information for that link.")

    # Playlists: keep the first entry.
    if info.get("entries"):
        entries = [e for e in info["entries"] if e]
        if not entries:
            raise AudioDownloadError("That playlist has no playable videos.")
        info = entries[0]

    raw_path: Optional[str] = None
    for name in sorted(os.listdir(tmpdir)):
        if name.startswith("audio."):
            candidate = os.path.join(tmpdir, name)
            if os.path.getsize(candidate) > 0:
                raw_path = candidate
                break

    if not raw_path:
        raise AudioDownloadError("The audio file was not created by the downloader.")

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        # No ffmpeg: only containers the analyzer reads directly can work.
        if os.path.splitext(raw_path)[1].lower() in (".wav", ".mp3", ".ogg", ".flac"):
            return raw_path, info
        raise AudioConvertError("no ffmpeg binary was found on this computer.")

    wav_path = os.path.join(tmpdir, "converted.wav")
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        raw_path,
        "-vn",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-c:a",
        "pcm_s16le",
        wav_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    except Exception as exc:
        raise AudioConvertError(f"ffmpeg did not run: {exc}")

    if proc.returncode != 0 or not os.path.exists(wav_path) or os.path.getsize(wav_path) == 0:
        lines = [line.strip() for line in (proc.stderr or "").splitlines() if line.strip()]
        detail = lines[-1] if lines else f"ffmpeg exit code {proc.returncode}"
        raise AudioConvertError(detail)

    return wav_path, info


# ---------------------------------------------------------------------------
# Beatmap analysis (librosa)
# ---------------------------------------------------------------------------
def analyze_audio(path: str, lanes: int = 2) -> Tuple[List[Dict[str, Any]], float]:
    """Detect onsets/beats and turn them into a playable chart with 2..8 lanes."""
    y, sr = librosa.load(path, sr=SAMPLE_RATE, mono=True)
    if y.size == 0:
        raise ValueError("The downloaded audio is empty.")

    duration = float(librosa.get_duration(y=y, sr=sr))
    if duration < 1.0:
        raise ValueError("The downloaded audio is too short to chart.")

    # Onset strength envelope + detected onsets.
    onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP_LENGTH)
    onset_env = np.asarray(onset_env, dtype=np.float64)
    if onset_env.size == 0 or float(onset_env.max()) <= 0.0:
        return [], round(duration, 3)

    onset_frames = librosa.onset.onset_detect(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=HOP_LENGTH,
        backtrack=False,
        units="frames",
    )

    # Beat grid (fills quiet gaps where onsets are sparse).
    beat_frames: np.ndarray = np.array([], dtype=int)
    try:
        _, beat_frames = librosa.beat.beat_track(
            onset_envelope=onset_env,
            sr=sr,
            hop_length=HOP_LENGTH,
            units="frames",
        )
        beat_frames = np.asarray(beat_frames, dtype=int).ravel()
    except Exception:
        beat_frames = np.array([], dtype=int)

    # Spectral centroid per frame: used to split low hits (Left) vs high hits (Right).
    spec = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP_LENGTH))
    centroid = librosa.feature.spectral_centroid(S=spec, sr=sr)[0]
    n_frames = min(len(onset_env), len(centroid))
    env_max = float(onset_env.max())

    # Candidate frames: all onsets + strong beats that are not already onsets.
    beat_threshold = 0.25 * env_max
    onset_set = set(int(f) for f in onset_frames)
    candidates = set(onset_set)
    for b in beat_frames:
        bi = int(b)
        if 0 <= bi < n_frames and onset_env[bi] >= beat_threshold:
            candidates.add(bi)

    ordered = sorted(f for f in candidates if 0 <= f < n_frames)
    if not ordered:
        return [], round(duration, 3)

    # Keep notes with a minimum gap, drop weak hits.
    kept: List[Tuple[float, float, float]] = []  # (time, strength, centroid)
    last_time = -1e9
    for f in ordered:
        t = float(librosa.frames_to_time(f, sr=sr, hop_length=HOP_LENGTH))
        strength = float(onset_env[f]) / env_max
        if strength < MIN_STRENGTH:
            continue
        if t - last_time < MIN_GAP:
            continue
        kept.append((t, min(1.0, strength), float(centroid[f])))
        last_time = t

    if not kept:
        return [], round(duration, 3)

    # Lane split by spectral centroid: darker (lower) hits go to the low lanes,
    # brighter (higher) hits go to the high lanes, split into equal-sized groups.
    lane_count = max(2, min(8, int(lanes)))
    cents = np.array([k[2] for k in kept], dtype=np.float64)
    order = np.argsort(cents, kind="stable")
    rank = np.empty(len(kept), dtype=np.float64)
    rank[order] = np.arange(len(kept), dtype=np.float64)
    lane_of = np.minimum((rank / len(kept) * lane_count).astype(int), lane_count - 1)

    # Short-time loudness: a loud onset that stays loud becomes a hold note.
    rms = np.asarray(librosa.feature.rms(y=y, frame_length=2 * HOP_LENGTH, hop_length=HOP_LENGTH)[0], dtype=np.float64)
    n_rms = int(rms.size)

    def hold_length(t: float) -> float:
        """Seconds the sound stays loud after an onset at time t (0 if short)."""
        f = int(round(t * sr / HOP_LENGTH))
        if f < 0 or f + 3 >= n_rms:
            return 0.0
        peak = float(np.max(rms[f : f + 3]))
        if peak <= 1e-4:
            return 0.0
        thresh = peak * HOLD_SUSTAIN_RATIO
        j = f + 3
        limit = f + int(HOLD_MAX * sr / HOP_LENGTH)
        while j < n_rms and j <= limit and rms[j] >= thresh:
            j += 1
        length = (j - f) * HOP_LENGTH / sr
        return length if length >= HOLD_MIN else 0.0

    notes: List[Dict[str, Any]] = []
    prev_lane: Optional[int] = None
    prev_time = -1e9
    for (t, strength, _c), lane in zip(kept, lane_of):
        lane = int(lane)
        # Rapid consecutive hits move to a neighbouring lane so charts stay playable.
        if prev_lane is not None and lane == prev_lane and (t - prev_time) < RAPID_GAP:
            lane = lane + 1 if lane < lane_count - 1 else lane - 1
        notes.append(
            {
                "time": round(t, 3),
                "lane": int(lane),
                "strength": round(float(strength), 3),
                "_hold": hold_length(t),
            }
        )
        prev_lane = lane
        prev_time = t

    # Turn some onsets into long tiles. A hold must fit before the next note in
    # its lane, must not overlap another hold, and holds are spaced apart.
    per_lane: Dict[int, List[int]] = {}
    for idx, n in enumerate(notes):
        per_lane.setdefault(int(n["lane"]), []).append(idx)
    next_in_lane: Dict[int, float] = {}
    for lane_idx in per_lane.values():
        for k, idx in enumerate(lane_idx):
            nxt = notes[lane_idx[k + 1]]["time"] if k + 1 < len(lane_idx) else 1e9
            next_in_lane[idx] = float(nxt)

    prev_hold_end: Dict[int, float] = {lane: -1e9 for lane in per_lane}
    last_hold_start = -1e9
    for idx, n in enumerate(notes):
        cand = float(n.pop("_hold", 0.0))
        if cand <= 0.0:
            continue
        t = float(n["time"])
        lane = int(n["lane"])
        if t - last_hold_start < HOLD_SPACING:
            continue
        if t < prev_hold_end[lane] + 0.2:
            continue
        max_len = min(cand, HOLD_MAX, next_in_lane[idx] - t - HOLD_GAP, duration - t - 0.3)
        if max_len < HOLD_MIN:
            continue
        n["duration"] = round(max_len, 3)
        prev_hold_end[lane] = t + max_len
        last_hold_start = t

    return notes, round(duration, 3)


# ---------------------------------------------------------------------------
# Synced lyrics (LRCLIB, public and key-free)
# ---------------------------------------------------------------------------
LRC_TIME_RE = re.compile(r"\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\]")


def parse_lrc(text: str) -> List[Dict[str, Any]]:
    """Parse LRC text into sorted [{time, text}] lines."""
    lines: List[Dict[str, Any]] = []
    for raw in (text or "").splitlines():
        raw = raw.strip()
        if not raw:
            continue
        stamps = LRC_TIME_RE.findall(raw)
        if not stamps:
            continue
        lyric = LRC_TIME_RE.sub("", raw).strip()
        if not lyric:
            continue
        for minutes, seconds in stamps:
            lines.append({"time": round(int(minutes) * 60 + float(seconds), 3), "text": lyric})
    lines.sort(key=lambda item: item["time"])
    out: List[Dict[str, Any]] = []
    for line in lines:
        if out and out[-1]["text"] == line["text"] and abs(out[-1]["time"] - line["time"]) < 0.01:
            continue
        out.append(line)
    return out


def _http_json(url: str) -> Any:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "2KeyTiles/1.0 (local rhythm game)", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def fetch_lyrics(track_name: str, artist_name: str = "", duration: Optional[float] = None) -> Dict[str, Any]:
    """Look up timed lyrics on LRCLIB. Returns {synced, lines} (empty when not found)."""
    empty: Dict[str, Any] = {"synced": False, "lines": []}
    track_name = (track_name or "").strip()
    artist_name = (artist_name or "").strip()
    if not track_name:
        return empty

    if artist_name:
        query = urlencode({"track_name": track_name, "artist_name": artist_name})
    else:
        query = urlencode({"q": track_name})

    try:
        results = _http_json(f"https://lrclib.net/api/search?{query}")
    except Exception:
        return empty
    if not isinstance(results, list) or not results:
        return empty

    timed = [r for r in results if isinstance(r, dict) and r.get("syncedLyrics")]
    if not timed:
        return empty

    def distance(result: Dict[str, Any]) -> float:
        try:
            d = float(result.get("duration") or 0)
        except (TypeError, ValueError):
            d = 0.0
        if duration and d:
            return abs(d - float(duration))
        return 9999.0

    timed.sort(key=distance)
    for result in timed[:3]:
        lines = parse_lrc(str(result.get("syncedLyrics") or ""))
        if len(lines) >= 4:
            return {"synced": True, "lines": lines}
    return empty


def split_youtube_title(title: str) -> Tuple[str, str]:
    """Guess (track_name, artist_name) from a YouTube video title."""
    cleaned = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", title or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if " - " in cleaned:
        artist, track = cleaned.split(" - ", 1)
        return track.strip(), artist.strip()
    return cleaned, ""


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health() -> Dict[str, str]:
    return {"status": "ok"}


@app.get("/api/audio/{token}")
def get_audio(token: str) -> FileResponse:
    if not TOKEN_RE.match(token):
        raise HTTPException(status_code=404, detail="Audio not found.")
    try:
        names = os.listdir(CACHE_DIR)
    except OSError:
        names = []
    for name in names:
        if name.startswith(token + "."):
            path = os.path.join(CACHE_DIR, name)
            media_type = AUDIO_MEDIA_TYPES.get(os.path.splitext(name)[1].lower(), "application/octet-stream")
            return FileResponse(path, media_type=media_type)
    raise HTTPException(status_code=404, detail="Audio expired. Analyze the track again.")


@app.post("/api/analyze")
def analyze(req: AnalyzeRequest) -> Dict[str, Any]:
    url = (req.url or "").strip()
    if not url:
        raise HTTPException(status_code=400, detail="Please provide a YouTube or Spotify link.")

    lanes = int(req.lanes)
    if lanes < 2 or lanes > 8:
        raise HTTPException(status_code=400, detail="The number of tiles must be between 2 and 8.")

    try:
        source, source_id = parse_source(url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    spotify_meta: Optional[Dict[str, Any]] = None
    if source == "spotify":
        try:
            spotify_meta = resolve_spotify_track(source_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Could not read that Spotify track. {exc}")

        query = " ".join([*spotify_meta["artists"], spotify_meta["title"]])
        try:
            found = search_youtube_candidates(query, 5)
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Found the Spotify track, but could not find its audio on YouTube. {_clean_error(exc)}",
            )
        target = (spotify_meta.get("duration_ms") or 0) / 1000.0
        candidates = rank_youtube_candidates(found, target if target > 0 else None)
        video_id = candidates[0]["id"]
    else:
        video_id = source_id
        candidates = [{"id": video_id, "title": "", "duration": None, "views": 0}]

    tmpdir = tempfile.mkdtemp(prefix="2keytiles_")
    try:
        # Try the best match first; when its audio cannot be downloaded (for
        # example HTTP 403), move on to the next YouTube search result.
        audio_path: Optional[str] = None
        info: Optional[Dict[str, Any]] = None
        last_error: Optional[Exception] = None
        for cand in candidates:
            cand_id = str(cand["id"])
            try:
                audio_path, info = _download_audio(f"https://www.youtube.com/watch?v={cand_id}", tmpdir)
                video_id = str(info.get("id") or cand_id)
                break
            except AudioConvertError as exc:
                raise HTTPException(
                    status_code=500,
                    detail=f"Downloaded the audio, but could not convert it to WAV. {_clean_error(exc)}",
                )
            except Exception as exc:
                last_error = exc
                audio_path = None
                info = None

        if audio_path is None or info is None:
            detail = _clean_error(last_error) or "unknown error"
            if source == "spotify":
                raise HTTPException(
                    status_code=400,
                    detail=f"Found \"{spotify_meta['title']}\", but could not download its audio. {detail}",
                )
            raise HTTPException(
                status_code=400,
                detail=f"Could not download audio from that link. {detail}",
            )

        try:
            notes, analyzed_duration = analyze_audio(audio_path, lanes)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Could not analyze audio. {exc}")

        if not notes:
            raise HTTPException(
                status_code=422,
                detail="No clear beats were found in this track. Try another song.",
            )

        # Keep a short-lived copy so the browser can play the audio itself
        # when the YouTube video blocks embedded playback.
        try:
            token = _cache_audio(audio_path)
            audio_url: Optional[str] = f"/api/audio/{token}"
        except Exception:
            audio_url = None

        duration = info.get("duration") or analyzed_duration
        try:
            duration = float(duration)
        except (TypeError, ValueError):
            duration = analyzed_duration

        title = info.get("title") or f"YouTube track {video_id}"

        # Timed lyrics: find the song name and artist, then ask LRCLIB.
        if source == "spotify" and spotify_meta:
            lyric_track = str(spotify_meta.get("title") or "")
            lyric_artist = ", ".join(spotify_meta.get("artists") or [])
        else:
            yt_track = info.get("track")
            yt_artist = info.get("artist")
            if yt_track:
                lyric_track = str(yt_track)
                lyric_artist = str(yt_artist or "")
            else:
                lyric_track, lyric_artist = split_youtube_title(str(title))
        try:
            lyrics = fetch_lyrics(lyric_track, lyric_artist, duration)
        except Exception:
            lyrics = {"synced": False, "lines": []}

        return {
            "videoId": info.get("id") or video_id,
            "title": str(title),
            "duration": round(duration, 3),
            "source": source,
            "audioUrl": audio_url,
            "lanes": lanes,
            "lyrics": lyrics,
            "notes": notes,
        }
    finally:
        # Always remove the temporary download folder after analysis.
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
