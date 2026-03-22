# WhisperLive Real-Time Transcription Web UI

Build a professional two-column web UI inside the WhisperLive repo that captures microphone audio, streams it to the WhisperLive WebSocket server (port 9090), and displays real-time transcription in a polished dark-themed interface.

## Architecture

```
Browser (React + Vite)                WhisperLive Server
──────────────────────                ──────────────────
getUserMedia → AudioContext           ws://localhost:9090
  ScriptProcessor → float32 PCM  ──→  recv_audio()
                                       ↓
                  JSON segments  ←──  {segments: [{start, end, text, completed}]}
  UI renders live transcript
  IndexedDB stores history
```

## Proposed Changes

### Web UI (New Vite + React app)

#### [NEW] [web-ui/](file:///Users/tao.x.cao/tcaiml/WhisperLive/web-ui/)

Standalone Vite + React project inside the WhisperLive repo.

#### [NEW] [App.jsx](file:///Users/tao.x.cao/tcaiml/WhisperLive/web-ui/src/App.jsx)

Two-column layout adapted from the echoflow-transcription design:

- **Left panel** (320px): Server connection config (host/port/model), recording controls with mic button, waveform canvas, elapsed timer, recording history list
- **Right panel** (flexible): Full-height scrollable transcript with timestamps, playback mode with synced highlighting
- **WebSocket integration**: On record start, opens `ws://host:port`, sends config JSON (`{uid, language, task, model, use_vad}`), then streams float32 PCM from `ScriptProcessor` at 16kHz. Parses incoming `{segments}` messages to update UI.
- **State machine**: `IDLE → READY → RECORDING → READY` (no model loading phase needed — server handles models)

#### [NEW] [index.css](file:///Users/tao.x.cao/tcaiml/WhisperLive/web-ui/src/index.css)

Dark-themed design system reused from echoflow-transcription with the same tokens, split-panel layout, glassmorphism effects, and micro-animations.

#### [NEW] [db.js](file:///Users/tao.x.cao/tcaiml/WhisperLive/web-ui/src/db.js)

IndexedDB helper for recording history — save/list/get/delete recordings with audio blobs and transcript segments.

---

### Server (CORS for browser WebSocket)

The WhisperLive server uses the `websockets` library's sync server which doesn't have built-in CORS. Browser WebSocket connections don't require CORS headers (only HTTP does). **No server changes are needed** — the browser WebSocket API connects directly without CORS preflight.

## Verification Plan

### Browser Testing (automated via browser tool)
1. Start the WhisperLive server: `python run_server.py --port 9090 --backend faster_whisper`
2. Start the web UI dev server: `cd web-ui && npm run dev`
3. Open http://localhost:5173 in the browser
4. Verify the two-column layout renders correctly (left panel with controls, right panel with empty transcript state)
5. Click the mic button and verify WebSocket connection attempt is made

### Manual Verification (by user)
1. Run the WhisperLive server with a model of your choice
2. Run `cd WhisperLive/web-ui && npm run dev`
3. Open http://localhost:5173, click the mic button, speak, and verify real-time transcript appears
4. Stop recording and verify it saves to history
5. Click a history item and verify playback with synced transcript
