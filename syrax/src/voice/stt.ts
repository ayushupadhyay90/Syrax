// src/voice/stt.ts
// Speech-to-Text via OpenAI Whisper (user's own key). Records audio with
// MediaRecorder and transcribes in ~5s cycles so the user gets feedback while
// speaking. Falls back to a clear error if no key / no mic.
import { micLevel } from './level'
import { transcribe, getOpenAIKey } from '../ai/openai'

export type SpeechHandlers = {
  onInterim: (text: string) => void
  onFinal: (text: string) => void
  onError?: (err: string) => void
}

export class SpeechRecognizer {
  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private raf = 0
  private active = false
  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private cycleTimer = 0
  private lastFinal = { text: '', at: 0 }

  constructor(private handlers: SpeechHandlers) {}

  private acceptFinal(text: string): boolean {
    const t = text.toLowerCase().replace(/[.!?]+$/, '').trim()
    if (!t) return false
    if (/^(uh+|um+|er+|ah+|hmm+|mhm+|mm+|huh+|na|ah)$/.test(t)) return false
    const now = Date.now()
    if (t === this.lastFinal.text && now - this.lastFinal.at < 2500) return false
    this.lastFinal = { text: t, at: now }
    return true
  }

  get isActive() { return this.active }

  async start(): Promise<void> {
    if (this.active) return
    if (!getOpenAIKey()) {
      this.handlers.onError?.('No OpenAI API key — tap 🔑 (now ⚙) and paste your key first.')
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
    } catch {
      this.handlers.onError?.('Microphone blocked — allow mic access and try again.')
      return
    }
    this.stream = stream
    this.active = true
    this.startLevelMeter()
    this.startCycle()
  }

  private startCycle(): void {
    if (!this.active || !this.stream) return
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm'
    const rec = new MediaRecorder(this.stream, { mimeType: mime })
    this.recorder = rec
    this.chunks = []
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data)
    }
    rec.onstop = () => {
      const blob = new Blob(this.chunks, { type: mime })
      this.chunks = []
      if (blob.size > 0) {
        this.handlers.onInterim('Transcribing…')
        void transcribe(blob).then((text) => {
          if (text && this.acceptFinal(text)) this.handlers.onFinal(text)
          this.handlers.onInterim('')
          if (this.active) this.startCycle()
        })
      } else {
        if (this.active) this.startCycle()
      }
    }
    rec.start()
    this.cycleTimer = window.setTimeout(() => {
      if (this.recorder && this.recorder.state === 'recording') this.recorder.stop()
    }, 5000)
  }

  stop(): void {
    this.active = false
    if (this.cycleTimer) { window.clearTimeout(this.cycleTimer); this.cycleTimer = 0 }
    micLevel.value = 0
    cancelAnimationFrame(this.raf)
    if (this.recorder && this.recorder.state === 'recording') this.recorder.stop()
    this.recorder = null
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    void this.ctx?.close()
    this.ctx = null
    this.analyser = null
  }

  private startLevelMeter(): void {
    if (!this.stream) return
    try {
      this.ctx = new AudioContext()
      const src = this.ctx.createMediaStreamSource(this.stream)
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 512
      src.connect(this.analyser)
      const buf = new Uint8Array(this.analyser.fftSize)
      const tick = () => {
        if (!this.active || !this.analyser) return
        this.analyser.getByteTimeDomainData(buf)
        let sum = 0
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128
          sum += v * v
        }
        micLevel.value = Math.min(1, Math.sqrt(sum / buf.length) * 4)
        this.raf = requestAnimationFrame(tick)
      }
      this.raf = requestAnimationFrame(tick)
    } catch { /* optional */ }
  }
}
