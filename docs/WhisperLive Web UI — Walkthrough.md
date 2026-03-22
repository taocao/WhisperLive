# WhisperLive Web UI — Walkthrough

## What was built

A professional two-column web UI for real-time microphone transcription, powered by the WhisperLive WebSocket server.

### File structure

```
WhisperLive/
├── start.sh                    ← One-click startup (server + UI)
└── web-ui/
    ├── package.json
    ├── vite.config.js
    ├── index.html
    └── src/
        ├── main.jsx
        ├── App.jsx             ← Main app (WebSocket streaming, two-column layout)
        ├── index.css           ← Dark-themed design system
        └── db.js               ← IndexedDB recording history
```

### Layout

| Left Panel (340px) | Right Panel (flexible) |
|---|---|
| Server config (host, port, model, language) | Full-height scrollable transcript |
| Mic button + waveform + timer | Timestamps + segment text |
| Recording history list | In-progress segments shown in italic/amber |

### How it works

1. Browser captures mic at 16kHz mono via `AudioContext` + `ScriptProcessor`
2. Raw float32 PCM is streamed directly to WhisperLive via WebSocket
3. Server returns JSON segments with `{start, end, text, completed}`
4. UI renders completed + in-progress segments in real-time
5. On stop, audio blob + transcript are saved to IndexedDB for later playback

## How to run

```bash
cd WhisperLive
./start.sh
```

This single command:
1. Installs web UI npm dependencies (first run only)
2. Starts the WhisperLive server on port 9090
3. Waits for server to be ready
4. Launches the web UI at http://localhost:5173 (auto-opens browser)
5. Ctrl+C stops everything

**Environment variables** to customize:
- `SERVER_PORT=9090` — WhisperLive WebSocket port
- `SERVER_BACKEND=faster_whisper` — backend type
- `UI_PORT=5173` — Web UI port

## Verified

- ✅ Vite production build compiles successfully (32 modules, 384ms)
- ✅ npm dependencies installed (109 packages)
- ✅ Startup script created and marked executable
