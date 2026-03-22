/**
 * WhisperLive — Real-time Transcription Web UI
 *
 * Architecture:
 *   Browser mic → float32 PCM → WebSocket → WhisperLive server
 *   Server segments ← WebSocket ← UI renders instantly
 *
 * Zero-lag design:
 *   - Mic + waveform start IMMEDIATELY on click
 *   - Audio BEFORE server ready is DISCARDED (no buffering = no backlog)
 *   - MediaRecorder + timer start only when server sends SERVER_READY
 *   - Server segments rendered directly (no client-side dedup)
 */

import { useState, useRef, useEffect, useCallback } from 'react'
import { saveRecording, listRecordings, getRecording, deleteRecording } from './db.js'

// ── Helpers ─────────────────────────────────────────────────────────
const fmtTime = (s) => {
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s) % 60).padStart(2, '0')}`
}
const fmtTimestamp = (s) => {
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60)
  const sec = Math.floor(s % 60); const ms = Math.floor((s % 1) * 1000)
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}.${String(ms).padStart(3,'0')}`
}
const fmtDate = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

const S = { IDLE: 'idle', RECORDING: 'recording', PLAYBACK: 'playback' }
const MODELS = ['tiny','tiny.en','base','base.en','small','small.en','medium','medium.en','large-v2','large-v3']

// ════════════════════════════════════════════════════════════════════
export default function App() {
  // ── State ─────────────────────────────────────────────────────────
  const [phase, setPhase] = useState(S.IDLE)
  const [segments, setSegments] = useState([])       // live transcript from server
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState(null)
  const [statusMsg, setStatusMsg] = useState('')
  const [historyList, setHistoryList] = useState([])
  const [host, setHost] = useState('localhost')
  const [port, setPort] = useState('9090')
  const [model, setModel] = useState('small')
  const [language, setLanguage] = useState('en')

  // Playback
  const [playbackData, setPlaybackData] = useState(null)
  const [playbackTime, setPlaybackTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const audioElRef = useRef(null)

  // ── Refs ──────────────────────────────────────────────────────────
  const wsRef = useRef(null)
  const uidRef = useRef('')
  const audioCtxRef = useRef(null)
  const analyserRef = useRef(null)
  const streamRef = useRef(null)
  const scriptNodeRef = useRef(null)
  const fullRecorderRef = useRef(null)
  const fullChunksRef = useRef([])
  const timerRef = useRef(null)
  const canvasRef = useRef(null)
  const rafRef = useRef(null)
  const transcriptEndRef = useRef(null)
  const elapsedRef = useRef(0)
  const activeSegRef = useRef(null)
  // (no pending buffer — audio before SERVER_READY is dropped to avoid backlog)
  const wsReadyRef = useRef(false)
  const completedSegsRef = useRef([])   // accumulated completed segments
  const phaseRef = useRef(S.IDLE)

  // Keep the phaseRef in sync so callbacks can read it
  useEffect(() => { phaseRef.current = phase }, [phase])

  // ── History ───────────────────────────────────────────────────────
  useEffect(() => { refreshHistory() }, [])
  const refreshHistory = useCallback(async () => {
    try { setHistoryList(await listRecordings()) } catch (e) { console.error('[db]', e) }
  }, [])

  // Auto-scroll transcript
  useEffect(() => { transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [segments])

  // ── Waveform ──────────────────────────────────────────────────────
  const drawWave = useCallback(() => {
    const canvas = canvasRef.current; const analyser = analyserRef.current
    if (!canvas || !analyser) return
    const ctx = canvas.getContext('2d'); const len = analyser.frequencyBinCount; const data = new Uint8Array(len)
    const draw = () => {
      rafRef.current = requestAnimationFrame(draw)
      analyser.getByteTimeDomainData(data)
      ctx.fillStyle = 'rgba(17, 24, 39, 0.3)'; ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.lineWidth = 2; ctx.strokeStyle = '#3b82f6'; ctx.beginPath()
      const step = canvas.width / len
      for (let i = 0; i < len; i++) { const y = (data[i] / 128) * (canvas.height / 2); i === 0 ? ctx.moveTo(0, y) : ctx.lineTo(i * step, y) }
      ctx.lineTo(canvas.width, canvas.height / 2); ctx.stroke()
    }
    draw()
  }, [])

  // ── Start recording (ZERO LAG) ────────────────────────────────────
  const startRecording = useCallback(async () => {
    setError(null)
    setSegments([])
    setStatusMsg('')
    completedSegsRef.current = []
    wsReadyRef.current = false
    uidRef.current = crypto.randomUUID()

    // ── 1. Start mic + waveform IMMEDIATELY ─────────────────────────
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { sampleRate: 16000, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
    } catch (e) {
      console.error('[mic]', e)
      setError('Microphone access denied')
      return
    }
    streamRef.current = stream
    setPhase(S.RECORDING) // show recording UI immediately

    const actx = new AudioContext({ sampleRate: 16000 }); audioCtxRef.current = actx
    const source = actx.createMediaStreamSource(stream)
    const analyser = actx.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.8
    source.connect(analyser); analyserRef.current = analyser

    // ScriptProcessor → stream PCM to server ONLY after SERVER_READY
    // Audio before server ready is DROPPED (not buffered) to avoid backlog
    const scriptNode = actx.createScriptProcessor(4096, 1, 1)
    scriptNode.onaudioprocess = (e) => {
      if (!wsReadyRef.current) return  // drop audio — server not ready yet
      if (wsRef.current?.readyState !== WebSocket.OPEN) return
      const pcm = new Float32Array(e.inputBuffer.getChannelData(0))
      wsRef.current.send(pcm.buffer)
    }
    source.connect(scriptNode); scriptNode.connect(actx.destination)
    scriptNodeRef.current = scriptNode

    // NOTE: MediaRecorder + timer are started later in onServerReady(),
    // so the saved recording matches the transcript exactly.
    drawWave()

    // ── 2. Connect WebSocket IN PARALLEL ────────────────────────────
    const wsUrl = `ws://${host}:${port}`
    setStatusMsg('Connecting…')
    const ws = new WebSocket(wsUrl)
    wsRef.current = ws

    ws.onopen = () => {
      ws.send(JSON.stringify({
        uid: uidRef.current, language: language || null, task: 'transcribe',
        model, use_vad: true, send_last_n_segments: 10,
        no_speech_thresh: 0.45, clip_audio: false, same_output_threshold: 10,
      }))
      setStatusMsg('Waiting for server…')
    }

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data)
        if (msg.uid && msg.uid !== uidRef.current) return

        if (msg.status) {
          if (msg.status === 'WAIT') { setStatusMsg(`Server full — wait ~${Math.round(msg.message)} min`); return }
          if (msg.status === 'ERROR') { setError(msg.message); return }
          if (msg.status === 'WARNING') { setStatusMsg(msg.message); return }
        }
        if (msg.message === 'SERVER_READY') {
          wsReadyRef.current = true
          setStatusMsg(`Connected — ${msg.backend || 'faster_whisper'}`)

          // ── NOW start MediaRecorder + timer (synced with transcript) ──
          const recStream = streamRef.current
          if (recStream) {
            const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mp4'
            const fr = new MediaRecorder(recStream, { mimeType })
            fullRecorderRef.current = fr; fullChunksRef.current = []
            fr.ondataavailable = (ev) => { if (ev.data.size > 0) fullChunksRef.current.push(ev.data) }
            fr.start()
          }
          setElapsed(0); elapsedRef.current = 0
          timerRef.current = setInterval(() => { setElapsed(t => t + 1); elapsedRef.current += 1 }, 1000)
          return
        }
        if (msg.message === 'DISCONNECT') { setStatusMsg('Server disconnected'); return }
        if (msg.language) {
          setStatusMsg(`Lang: ${msg.language} (${(msg.language_prob * 100).toFixed(0)}%)`)
          return
        }

        // ── REAL-TIME SEGMENTS ─────────────────────────────────────
        // Server sends the last N segments. The last one may be in-progress (completed=false).
        // We accumulate completed segments and always show the latest in-progress one.
        if (msg.segments && msg.segments.length > 0) {
          const serverSegs = msg.segments

          // Separate completed and in-progress
          const newCompleted = serverSegs.filter(s => s.completed)
          const inProgress = serverSegs.filter(s => !s.completed)

          // Merge new completed segments into our accumulated list
          if (newCompleted.length > 0) {
            const existing = completedSegsRef.current
            for (const seg of newCompleted) {
              const startF = parseFloat(seg.start)
              const alreadyExists = existing.some(e => Math.abs(e.startTime - startF) < 0.05 && e.text === seg.text.trim())
              if (!alreadyExists) {
                existing.push({
                  id: `c-${startF}-${existing.length}`,
                  text: seg.text.trim(),
                  startTime: startF,
                  endTime: parseFloat(seg.end),
                  completed: true,
                })
              }
            }
            existing.sort((a, b) => a.startTime - b.startTime)
            completedSegsRef.current = existing
          }

          // Build display: all completed + in-progress at the end
          const display = [...completedSegsRef.current]
          if (inProgress.length > 0) {
            const last = inProgress[inProgress.length - 1]
            if (last.text && last.text.trim()) {
              display.push({
                id: 'live',
                text: last.text.trim(),
                startTime: parseFloat(last.start),
                endTime: parseFloat(last.end),
                completed: false,
              })
            }
          }
          setSegments(display)
        }
      } catch (e) {
        console.error('[ws] parse error', e)
      }
    }

    ws.onerror = () => {
      setError(`Cannot connect to ${wsUrl} — is the server running?`)
    }

    ws.onclose = () => {
      wsReadyRef.current = false
      if (phaseRef.current === S.RECORDING) {
        setStatusMsg('Server disconnected')
      }
    }
  }, [host, port, model, language, drawWave])

  // ── Stop recording ────────────────────────────────────────────────
  const stopRecording = useCallback(async () => {
    clearInterval(timerRef.current)
    cancelAnimationFrame(rafRef.current)

    if (scriptNodeRef.current) { scriptNodeRef.current.disconnect(); scriptNodeRef.current = null }

    // Send END_OF_AUDIO
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(new TextEncoder().encode('END_OF_AUDIO'))
      setTimeout(() => { wsRef.current?.close(); wsRef.current = null }, 500)
    }

    // Stop full recorder
    const fullBlob = await new Promise((resolve) => {
      const fr = fullRecorderRef.current
      if (!fr || fr.state !== 'recording') { resolve(null); return }
      fr.onstop = () => { resolve(new Blob(fullChunksRef.current, { type: fr.mimeType })); fullChunksRef.current = [] }
      fr.stop()
    })

    streamRef.current?.getTracks().forEach(t => t.stop())
    if (audioCtxRef.current?.state !== 'closed') { audioCtxRef.current?.close(); audioCtxRef.current = null }

    setPhase(S.IDLE)
    setStatusMsg('')

    // Save to history
    if (fullBlob?.size > 0) {
      const finalSegs = completedSegsRef.current.map(s => ({ ...s }))
      saveRecording({
        id: Date.now().toString(), date: new Date().toISOString(),
        duration: elapsedRef.current, audioBlob: fullBlob, mimeType: fullBlob.type,
        segments: finalSegs, srcLang: language,
      }).then(() => refreshHistory()).catch(e => console.error('[db]', e))
    }
  }, [language, refreshHistory])

  const onMicClick = useCallback(() => {
    if (phase === S.RECORDING) return stopRecording()
    if (phase === S.IDLE) return startRecording()
  }, [phase, stopRecording, startRecording])

  // ── Playback ──────────────────────────────────────────────────────
  const openPlayback = useCallback(async (id) => {
    const rec = await getRecording(id)
    if (!rec) return
    setPlaybackData({ id: rec.id, audioUrl: URL.createObjectURL(rec.audioBlob), segments: rec.segments, srcLang: rec.srcLang, duration: rec.duration })
    setPlaybackTime(0); setIsPlaying(false); setPhase(S.PLAYBACK)
  }, [])

  const closePlayback = useCallback(() => {
    if (playbackData?.audioUrl) URL.revokeObjectURL(playbackData.audioUrl)
    setPlaybackData(null); setPhase(S.IDLE); setIsPlaying(false)
  }, [playbackData])

  const handleDelete = useCallback(async (id) => {
    await deleteRecording(id); refreshHistory()
    if (playbackData?.id === id) closePlayback()
  }, [refreshHistory, playbackData, closePlayback])

  // Smooth playback time via rAF
  const pbRaf = useRef(null)
  useEffect(() => {
    const el = audioElRef.current; if (!el) return
    const onPlay = () => { setIsPlaying(true); const tick = () => { setPlaybackTime(el.currentTime); pbRaf.current = requestAnimationFrame(tick) }; pbRaf.current = requestAnimationFrame(tick) }
    const onPause = () => { setIsPlaying(false); cancelAnimationFrame(pbRaf.current) }
    const onEnded = () => { setIsPlaying(false); cancelAnimationFrame(pbRaf.current) }
    el.addEventListener('play', onPlay); el.addEventListener('pause', onPause); el.addEventListener('ended', onEnded)
    return () => { cancelAnimationFrame(pbRaf.current); el.removeEventListener('play', onPlay); el.removeEventListener('pause', onPause); el.removeEventListener('ended', onEnded) }
  }, [playbackData])

  useEffect(() => { if (phase === S.PLAYBACK) activeSegRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }) }, [playbackTime, phase])

  // ── Derived ───────────────────────────────────────────────────────
  const activeSegs = phase === S.PLAYBACK ? (playbackData?.segments || []) : segments

  const copyAll = useCallback(() => {
    navigator.clipboard.writeText(activeSegs.map(s => `[${fmtTime(s.startTime)}] ${s.text}`).join('\n'))
  }, [activeSegs])

  const exportSRT = useCallback(() => {
    const content = activeSegs.filter(s => s.completed !== false).map((s, i) => {
      const a = fmtTimestamp(s.startTime).replace('.', ','); const b = fmtTimestamp(s.endTime).replace('.', ',')
      return `${i + 1}\n${a} --> ${b}\n${s.text}\n`
    }).join('\n')
    const blob = new Blob([content], { type: 'text/plain' }); const url = URL.createObjectURL(blob)
    const a = document.createElement('a'); a.href = url; a.download = `whisper-live-${new Date().toISOString().slice(0, 10)}.srt`; a.click(); URL.revokeObjectURL(url)
  }, [activeSegs])

  // ════════════════════════════════════════════════════════════════
  return (
    <div className="app">
      {/* Header */}
      <header className="header">
        <div className="header-left">
          <div className="logo"><div className="logo-mark">🎙️</div><span className="logo-type">WhisperLive</span></div>
          <span className="badge badge--cyan">Real-Time</span>
        </div>
        <div className="header-right">
          <button className="btn" disabled={activeSegs.length === 0} onClick={copyAll}>📋 Copy</button>
          <button className="btn" disabled={activeSegs.filter(s => s.completed !== false).length === 0} onClick={exportSRT}>📥 Export SRT</button>
        </div>
      </header>

      {/* Main split */}
      <div className="main-split">
        {/* Left */}
        <aside className="left-panel">
          <div className="config-card">
            <div className="config-title">Server Connection</div>
            <div className="config-grid">
              <div className="config-field"><label>Host</label><input type="text" value={host} onChange={e => setHost(e.target.value)} disabled={phase === S.RECORDING} placeholder="localhost" /></div>
              <div className="config-field"><label>Port</label><input type="text" value={port} onChange={e => setPort(e.target.value)} disabled={phase === S.RECORDING} placeholder="9090" /></div>
              <div className="config-field"><label>Model</label><select value={model} onChange={e => setModel(e.target.value)} disabled={phase === S.RECORDING}>{MODELS.map(m => <option key={m} value={m}>{m}</option>)}</select></div>
              <div className="config-field"><label>Language</label><input type="text" value={language} onChange={e => setLanguage(e.target.value)} disabled={phase === S.RECORDING} placeholder="en, zh, ja…" /></div>
            </div>
          </div>

          <div className="control-card">
            {error && <div className="error-msg">{error}</div>}

            {phase === S.PLAYBACK ? (
              <>
                <button className="btn btn-sm" onClick={closePlayback} style={{ alignSelf: 'flex-start', marginBottom: 8 }}>← Back</button>
                <audio ref={audioElRef} src={playbackData?.audioUrl} preload="auto" />
                <div className="playback-row">
                  <button className="mic-btn mic-btn--ready mic-btn--sm" onClick={() => { const el = audioElRef.current; el && (isPlaying ? el.pause() : el.play()) }}>{isPlaying ? '⏸' : '▶️'}</button>
                  <div className="playback-time">{fmtTime(playbackTime)} <span style={{ color: 'var(--text-3)' }}>/ {fmtTime(playbackData?.duration || 0)}</span></div>
                </div>
                <input type="range" className="scrubber" min={0} max={playbackData?.duration || 1} step={0.1} value={playbackTime}
                  onChange={e => { const t = parseFloat(e.target.value); setPlaybackTime(t); if (audioElRef.current) audioElRef.current.currentTime = t }} />
              </>
            ) : (
              <>
                <div className="rec-row">
                  <button className={`mic-btn mic-btn--${phase} mic-btn--sm`} onClick={onMicClick}>
                    {phase === S.RECORDING ? '⏹' : '🎙️'}
                  </button>
                  <div className="rec-info">
                    <div className="rec-status">
                      {phase === S.IDLE && 'Click to start recording'}
                      {phase === S.RECORDING && <><span className="dot" />Recording</>}
                    </div>
                    {phase === S.RECORDING && <div className="timer">{fmtTime(elapsed)}</div>}
                    {statusMsg && phase === S.RECORDING && <div className="status-detail">{statusMsg}</div>}
                  </div>
                </div>
                {phase === S.RECORDING && (
                  <div className="waveform"><canvas ref={canvasRef} width={280} height={40} /></div>
                )}
              </>
            )}
          </div>

          {/* History */}
          <div className="history-section">
            <div className="history-head"><h3>History</h3><span className="history-count">{historyList.length}</span></div>
            {historyList.length === 0 ? (
              <div className="history-empty">No recordings yet</div>
            ) : (
              <div className="history-list">
                {historyList.map(rec => (
                  <div className={`history-item ${playbackData?.id === rec.id ? 'history-item--active' : ''}`} key={rec.id}>
                    <div className="history-item-info" onClick={() => openPlayback(rec.id)}>
                      <div className="history-item-date">{fmtDate(rec.date)}</div>
                      <div className="history-item-meta">{fmtTime(rec.duration)} · {rec.segmentCount} segments</div>
                    </div>
                    <button className="btn-icon btn-icon--sm" onClick={() => handleDelete(rec.id)} title="Delete">🗑️</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>

        {/* Right — Transcript */}
        <main className="right-panel">
          {activeSegs.length === 0 ? (
            <div className="transcript-empty">
              <div className="empty-icon">💬</div>
              <p>{phase === S.PLAYBACK ? 'No transcript for this recording' : 'Transcript will appear here as you speak'}</p>
              {phase === S.IDLE && <p className="empty-hint">Configure the server on the left, then click the mic button</p>}
            </div>
          ) : (
            <div className="transcript-list">
              <div className="transcript-toolbar">
                <span className="seg-count">{activeSegs.filter(s => s.completed !== false).length} segments</span>
                <button className="btn-icon btn-icon--sm" onClick={copyAll} title="Copy all">📋</button>
                {phase !== S.PLAYBACK && <button className="btn-icon btn-icon--sm" onClick={() => { setSegments([]); completedSegsRef.current = [] }} title="Clear">🗑️</button>}
              </div>
              {activeSegs.map((seg, i) => {
                const isActive = phase === S.PLAYBACK && playbackTime >= seg.startTime && playbackTime < seg.endTime
                const isPast = phase === S.PLAYBACK && playbackTime >= seg.endTime
                return (
                  <div key={seg.id || i}
                    className={`seg ${isActive ? 'seg--active' : ''} ${isPast ? 'seg--past' : ''} ${!seg.completed ? 'seg--inprogress' : ''}`}
                    ref={isActive ? activeSegRef : undefined}
                    onClick={phase === S.PLAYBACK ? () => { if (audioElRef.current) audioElRef.current.currentTime = seg.startTime } : undefined}
                    style={phase === S.PLAYBACK ? { cursor: 'pointer' } : undefined}
                  >
                    <span className="seg-time">{fmtTime(seg.startTime)}</span>
                    <div className="seg-body"><div className="seg-text">{seg.text}</div></div>
                  </div>
                )
              })}
              <div ref={transcriptEndRef} />
            </div>
          )}
        </main>
      </div>
    </div>
  )
}
