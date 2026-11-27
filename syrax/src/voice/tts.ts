// src/voice/tts.ts
/**
 * Text-to-speech with OpenAI (gpt-4o-mini-tts, tts-1 fallback).
 *
 * Audio is decoded into an AudioContext buffer, which avoids the autoplay
 * quirks of <audio> after async network calls and makes "stop talking"
 * instantaneous. If the API fails (no key / quota / offline) we fall back to
 * the browser voice so Syrax is never silent.
 */
import { tts as openaiTts, getOpenAIKey, ApiError, describeError } from '../ai/openai'

let ctx: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let audio: HTMLAudioElement | null = null
let speaking = false
let token = 0

export function isSpeaking(): boolean {
  return speaking
}

/** Call from a user gesture (mic tap / card click) so later playback is allowed. */
export function primeAudio(): void {
  try {
    if (!ctx) ctx = new AudioContext()
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
  } catch {
    /* no WebAudio — the <audio> path still works */
  }
}

export function stopSpeaking(): void {
  token += 1
  speaking = false
  if (source) {
    try {
      source.stop()
    } catch {
      /* already ended */
    }
    try {
      source.disconnect()
    } catch {
      /* ignore */
    }
    source = null
  }
  if (audio) {
    audio.pause()
    audio.src = ''
    audio = null
  }
  try {
    window.speechSynthesis.cancel()
  } catch {
    /* unsupported */
  }
}

export async function speak(text: string): Promise<{ ok: boolean; error?: string }> {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return { ok: true }
  const id = ++token
  speaking = true
  try {
    if (getOpenAIKey()) {
      try {
        const blob = await openaiTts(clean)
        if (id !== token) return { ok: true }
        await playBlob(blob)
        return { ok: true }
      } catch (e) {
        if (id !== token) return { ok: true }
        await browserSpeak(clean)
        return { ok: false, error: e instanceof ApiError ? describeError(e) : describeError(e) }
      }
    }
    await browserSpeak(clean)
    return { ok: true }
  } finally {
    if (id === token) speaking = false
  }
}

async function playBlob(blob: Blob): Promise<void> {
  // Preferred: WebAudio buffer (no autoplay gate after a gesture).
  try {
    if (!ctx) ctx = new AudioContext()
    if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined)
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer())
    await new Promise<void>((resolve) => {
      const src = ctx!.createBufferSource()
      src.buffer = buf
      src.connect(ctx!.destination)
      src.onended = () => {
        if (source === src) source = null
        resolve()
      }
      source = src
      try {
        src.start()
      } catch {
        resolve()
      }
    })
    return
  } catch {
    /* fall through to the media element */
  }

  // Fallback: a normal <audio> element.
  const url = URL.createObjectURL(blob)
  await new Promise<void>((resolve) => {
    audio = new Audio(url)
    audio.onended = () => resolve()
    audio.onerror = () => resolve()
    void audio.play().catch(() => resolve())
  })
  URL.revokeObjectURL(url)
}

function browserSpeak(text: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const u = new SpeechSynthesisUtterance(text)
      const voices = window.speechSynthesis.getVoices()
      const voice =
        voices.find(
          (v) => /(daniel|david|ryan|alex|george|fred|male|google uk english male)/i.test(v.name)
            && v.lang.toLowerCase().startsWith('en'),
        ) ??
        voices.find((v) => v.lang.toLowerCase().startsWith('en')) ??
        null
      if (voice) u.voice = voice
      u.rate = 1.05
      u.pitch = 0.95
      u.onend = () => resolve()
      u.onerror = () => resolve()
      window.speechSynthesis.speak(u)
      // some browsers never fire onend for long text
      window.setTimeout(resolve, Math.min(60_000, 2500 + text.length * 90))
    } catch {
      resolve()
    }
  })
}
