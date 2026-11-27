// src/voice/stt.ts
/**
 * Speech-to-text with OpenAI (gpt-4o-mini-transcribe, whisper-1 fallback).
 *
 * The mic stays open while the user has it armed, but audio is only recorded
 * for an actual UTTERANCE: a lightweight voice-activity detector watches the
 * mic level, starts recording when speech begins and stops ~0.85 s after the
 * speaker pauses. That gives fast, complete transcripts — no 5-second slicing
 * that cut words in half and made Syrax feel deaf.
 */
import { micLevel } from './level'
import { transcribe, hasOpenAIKey, ApiError } from '../ai/openai'

export type SpeechHandlers = {
  onInterim: (text: string) => void
  onFinal: (text: string) => void
  onError?: (err: string) => void
}

/** How long a pause ends the utterance. */
const SILENCE_MS = 850
/** Utterances shorter than this are treated as noise. */
const MIN_SPEECH_MS = 320
/** Hard cap so a stuck-open mic can't record forever. */
const MAX_UTTERANCE_MS = 18_000
/** Consecutive loud frames needed to start recording (~3 × 16 ms). */
const TRIGGER_FRAMES = 3

export class SpeechRecognizer {
  /** True → a final lands only after the speaker paused (the UI can fire
   *  immediately instead of waiting for a long silence buffer). */
  readonly utteranceBased = true

  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private buf: Uint8Array<ArrayBuffer> | null = null
  private raf = 0
  private active = false

  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private recording = false
  private discard = false
  private startedAt = 0
  private lastVoiceAt = 0
  private loudFrames = 0
  private noise = 0.004

  private lastFinal = { text: '', at: 0 }

  constructor(private handlers: SpeechHandlers) {}

  get isActive() {
    return this.active
  }

  /** Drop filler-only noise + Chrome-style duplicate finals. */
  private acceptFinal(text: string): boolean {
    const t = text.toLowerCase().replace(/[.!?]+$/, '').trim()
    if (!t) return false
    if (/^(uh+|um+|er+|ah+|hmm+|mhm+|mm+|huh+|na|ah|you|thank you\.?)$/.test(t)) return false
    const now = Date.now()
    if (t === this.lastFinal.text && now - this.lastFinal.at < 2500) return false
    this.lastFinal = { text: t, at: now }
    return true
  }

  async start(): Promise<void> {
    if (this.active) return
    if (!hasOpenAIKey()) {
      this.handlers.onError?.('key-missing')
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (e) {
      const name = (e as DOMException)?.name ?? ''
      const noMic = name === 'NotFoundError' || name === 'DevicesNotFoundError'
      this.handlers.onError?.(noMic ? 'no-mic' : 'not-allowed')
      return
    }
    this.stream = stream
    this.active = true
    this.startMeter()
  }

  stop(): void {
    this.active = false
    if (this.raf) {
      cancelAnimationFrame(this.raf)
      this.raf = 0
    }
    micLevel.value = 0
    if (this.recording) {
      this.discard = true
      try {
        this.recorder?.stop()
      } catch {
        /* already stopped */
      }
    }
    this.recording = false
    this.recorder = null
    this.chunks = []
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    void this.ctx?.close().catch(() => undefined)
    this.ctx = null
    this.analyser = null
    this.buf = null
  }

  /* ── mic level + voice activity detection ─────────────────────────────── */

  private startMeter(): void {
    if (!this.stream) return
    try {
      this.ctx = new AudioContext()
      void this.ctx.resume().catch(() => undefined)
      const src = this.ctx.createMediaStreamSource(this.stream)
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 1024
      this.analyser.smoothingTimeConstant = 0.35
      src.connect(this.analyser)
      this.buf = new Uint8Array(new ArrayBuffer(this.analyser.fftSize))
      this.loop()
    } catch {
      /* level meter is optional — recording still works without it */
      this.active = false
      this.handlers.onError?.('audio-capture')
    }
  }

  private loop = (): void => {
    if (!this.active || !this.analyser || !this.buf) return
    this.analyser.getByteTimeDomainData(this.buf)
    let sum = 0
    for (let i = 0; i < this.buf.length; i++) {
      const v = (this.buf[i] - 128) / 128
      sum += v * v
    }
    const rms = Math.sqrt(sum / this.buf.length)
    const now = performance.now()

    // particle field reacts to the raw level
    micLevel.value = Math.min(1, rms * 5)

    // adaptive threshold — a quiet room sits around 2-6 ‰ and a voice is 5-20× louder
    if (!this.recording) this.noise = this.noise * 0.97 + rms * 0.03
    const threshold = Math.max(0.014, Math.min(0.06, this.noise * 2.6))
    const loud = rms > threshold

    if (!this.recording) {
      this.loudFrames = loud ? this.loudFrames + 1 : Math.max(0, this.loudFrames - 1)
      if (this.loudFrames >= TRIGGER_FRAMES) this.begin()
    } else {
      if (loud) this.lastVoiceAt = now
      const silence = now - this.lastVoiceAt
      const length = now - this.startedAt
      if (silence > SILENCE_MS || length > MAX_UTTERANCE_MS) this.finish()
    }

    this.raf = requestAnimationFrame(this.loop)
  }

  /* ── recording ────────────────────────────────────────────────────────── */

  private mime(): string {
    if (typeof MediaRecorder === 'undefined') return ''
    if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus'
    if (MediaRecorder.isTypeSupported('audio/webm')) return 'audio/webm'
    if (MediaRecorder.isTypeSupported('audio/mp4')) return 'audio/mp4'
    return ''
  }

  private begin(): void {
    if (!this.stream || this.recording || !this.active) return
    const mime = this.mime()
    let rec: MediaRecorder
    try {
      rec = mime
        ? new MediaRecorder(this.stream, { mimeType: mime, audioBitsPerSecond: 128000 })
        : new MediaRecorder(this.stream)
    } catch {
      return
    }
    this.recorder = rec
    this.chunks = []
    this.discard = false
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data)
    }
    rec.onstop = () => {
      const chunks = this.chunks
      this.chunks = []
      if (this.discard) {
        this.discard = false
        return
      }
      void this.handleUtterance(chunks, rec.mimeType || mime || 'audio/webm')
    }
    try {
      rec.start(200)
    } catch {
      this.recorder = null
      return
    }
    this.recording = true
    this.startedAt = performance.now()
    this.lastVoiceAt = this.startedAt
    this.loudFrames = 0
  }

  private finish(): void {
    if (!this.recording) return
    this.recording = false
    const rec = this.recorder
    this.recorder = null
    const tooShort = performance.now() - this.startedAt < MIN_SPEECH_MS
    this.discard = tooShort
    try {
      rec?.stop()
    } catch {
      /* already stopped */
    }
  }

  private async handleUtterance(chunks: Blob[], mime: string): Promise<void> {
    const blob = new Blob(chunks, { type: mime })
    if (blob.size < 1600) return
    if (!this.active) return
    this.handlers.onInterim('Transcribing…')
    try {
      const raw = await transcribe(blob)
      if (!this.active) {
        this.handlers.onInterim('')
        return
      }
      this.handlers.onInterim('')
      if (raw && this.acceptFinal(raw)) this.handlers.onFinal(raw)
    } catch (e) {
      this.handlers.onInterim('')
      const code = e instanceof ApiError ? e.code : 'network'
      this.handlers.onError?.(code)
    }
  }
}
