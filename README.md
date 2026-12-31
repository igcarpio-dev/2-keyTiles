# 2-Key Tiles

A minimalist rhythm game for PC with 2 to 8 tiles (lanes). Paste a YouTube, YouTube Music or Spotify link to build a playable beatmap with synced lyrics, or play offline with a local MP3/WAV file or the built-in demo track.

## Controls

Choose the number of tiles (lanes) on the start screen: **2** to **8**.

| Tiles | Keys, left to right | Mouse |
| --- | --- | --- |
| 2 | `Z` / `D` (left), `X` / `K` (right) | Left click = first tile, right click = last tile |
| 3 to 8 | First N keys of `A S D F G H J K` | Left click = first tile, right click = last tile |

Timing: **Perfect** ±55 ms, **Good** ±110 ms, **Miss** past ±110 ms or on an empty tile.

**Long tiles (hold notes):** some tiles have a long tail. Press the key on the beat and keep it down until the tail reaches the hit line. The head and the tail each count as one judgment. If you let go too early (more than 120 ms before the end), the tail is a **Miss**. This works with keys and with left/right mouse buttons. Long tiles appear in link charts, the demo track, and uploaded MP3/WAV files.

**Hit sounds and combo flash:** every Perfect or Good hit plays a short sound (Perfect is brighter). Every 25 hits in a row shows a combo flash in the middle of the field.

**Rank and best score:** the results screen shows a letter rank from accuracy: **S** 95% and up, **A** 90% and up, **B** 80% and up, **C** 70% and up, **D** below 70%. A run with no Miss gets a **FULL COMBO** badge. The browser saves the best score for each song, lane count and mode (local storage, no account). The results screen shows that best score and a **NEW BEST** badge when you beat it.

**Pause:** press `Esc` on the keyboard or the **Pause** button in the top bar during a run. The pause menu has **Resume** to continue and **Exit** to go back to the menu.

## Lyrics

After analysis, the backend looks up timed (synced) lyrics on LRCLIB, a free public lyrics database that needs no key. During play the current line shows near the top of the playfield, with the next line below it. Lyrics appear only when a timed match is found; local files and the demo have no lyrics.

## Project structure

```
frontend/   index.html, styles.css, script.js   (vanilla HTML/CSS/JS, no build step)
backend/    main.py, requirements.txt           (FastAPI + yt-dlp + librosa)
```

## Backend setup

The backend needs Python 3.10+. Audio is converted to WAV with `ffmpeg`. The backend uses a system `ffmpeg` when it finds one, and otherwise uses the bundled `imageio-ffmpeg` binary (installed with the requirements).

```bash
cd backend
python -m venv .venv
```

Windows (Git Bash / PowerShell):
```bash
source .venv/Scripts/activate
```
macOS / Linux:
```bash
source .venv/bin/activate
```

Install dependencies and run the API:
```bash
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

The API runs at `http://127.0.0.1:8000`. Health check: `GET /api/health`.

### Endpoint

`POST /api/analyze`

```json
{ "url": "https://music.youtube.com/watch?v=dQw4w9WgXcQ", "lanes": 4 }
```

`lanes` is optional (default 2, allowed 2 to 8). It sets how many tiles the chart uses.

Returns:

```json
{
  "videoId": "dQw4w9WgXcQ",
  "title": "Track title",
  "duration": 180.5,
  "source": "youtube",
  "audioUrl": "/api/audio/<token>",
  "lanes": 4,
  "lyrics": { "synced": true, "lines": [{ "time": 19.32, "text": "We're no strangers to love" }] },
  "notes": [{ "time": 1.24, "lane": 0, "strength": 0.8 }, { "time": 5.10, "lane": 2, "strength": 0.9, "duration": 0.85 }]
}
```

A note with `duration` (seconds) is a long tile: hold the key from `time` to `time + duration`. Notes without `duration` are single taps.

Spotify track links (`open.spotify.com/track/...`, `spotify:track:...`) also work. The backend reads the track title and artists from Spotify's public embed page (no account or API key), searches YouTube for the matching audio, and charts that audio. `source` is then `"spotify"`.

`audioUrl` points to `GET /api/audio/<token>`: a copy of the analyzed audio, kept for 30 minutes (max 6 tracks). The frontend uses it when a YouTube video blocks embedded playback.

Lanes are numbered from left (0) to right (`lanes - 1`) and split by pitch: lower-frequency hits go to the left lanes, higher-frequency hits to the right lanes, in equal groups. Notes are at least 140 ms apart, and rapid same-tile repeats move to a neighbouring tile. Some onsets followed by sustained sound become long tiles (`duration`, 0.45 to 2 s). A long tile never overlaps the next note in its lane, and long tiles start at least 1.2 s apart. `lyrics.lines` is empty and `lyrics.synced` is `false` when no timed lyrics are found. The temporary audio file is always deleted after analysis.

Errors return JSON `{ "detail": "..." }` with status 400 (bad link / download failed) or 422 (no beats found).

## Frontend setup

Open a second terminal:

```bash
cd frontend
python -m http.server 5173
```

Then open `http://127.0.0.1:5173` in a browser (Chrome, Edge or Firefox).

No build step is needed. On `localhost` / `127.0.0.1` the frontend calls the backend at `http://127.0.0.1:8000`. On a hosted copy, set `window.API_BASE = 'https://your-backend-url'` before `script.js` loads.

## Using the app

1. **YouTube or Spotify link** — paste a `youtube.com`, `youtu.be`, `music.youtube.com` or `open.spotify.com/track/...` link and click **Generate & Play**. The backend builds the beatmap, then the game embeds a small YouTube player in the corner and stays synced to its playback clock. The tile scroll starts on the first `PLAYING` state, after buffering. If the video owner blocks embedded playback (YouTube error 101/150), the game plays the backend audio copy instead and stays synced with the Web Audio clock.
2. **Upload Local MP3 / WAV** — analyze a local file in the browser with the Web Audio API. No backend needed. Long tiles are made with the same rules as the backend (0.45 to 2 s, holds kept apart and before the next note in the lane).
3. **Demo Track** — a synthesized Web Audio beat (36 s, 120 BPM). Works offline right away.
4. **Themes** — click **Themes** on the start screen, or the palette icon in the pause menu. Pick one of 10 templates (Midnight Classic, Cyber Neon, Lost in Heaven, Crimson Telemetry, Sakura Dusk, Retro Terminal, Oceanic Synth, Golden Hour, Matcha Minimal, Monochrome Flash). The colours, glow and font change at once, and the choice is saved in the browser. **Custom photo:** click **Upload Photo** and pick a PNG, JPG or WEBP image. It is shown behind the lanes and always fits the whole game area: the full image stays visible, and a soft blurred copy fills the sides. Use the **Dim** and **Blur** sliders to keep the tiles readable. **Clear Photo** removes it. The photo, dim, blur and theme are saved in browser storage and restored on reload. If the photo is too large, the app makes a smaller JPEG copy; if it still does not fit, the photo is used for the current session only and the other settings are still saved.

Settings bar: **Scroll Speed** changes how fast tiles approach the hit line. **Audio Offset** shifts the chart against the audio (ms) for calibration.

## Deployment

- GitHub: `https://github.com/igcarpio-dev/2-keyTiles`
- Vercel serves the static frontend from `frontend/` (see `vercel.json`). Demo Track, local MP3/WAV upload, themes, custom photo and best scores work fully there.
- Link analysis needs the FastAPI backend. It uses yt-dlp, librosa and ffmpeg, so it is too heavy for a Vercel function and needs a separate server host (for example Render or Railway). Set `window.API_BASE` to that server URL to enable link analysis on the Vercel site.
