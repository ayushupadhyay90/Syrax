// src/voice/tts.ts
// Text-to-Speech via OpenAI TTS (user's own key). Falls back to the browser
// SpeechSynthesis API when no key is set.
import { tts as openaiTts, getOpenAIKey } from '../ai/openai'

let audio: HTMLAudioElement | null = null
let speaking = false

export function isSpeaking() { return speaking }

export function stopSpeaking() {
  speaking = false
  if (audio) { audio.pause(); audio.src = ''; audio = null }
  window.speechSynthesis.cancel()
}

export async function speak(text: string): Promise<void> {
  if (!text.trim()) return
  speaking = true
  try {
    const key = getOpenAIKey()
    if (key) {
      const blob = await openaiTts(text, key)
      if (blob) { await play(URL.createObjectURL(blob)); return }
    }
    await browserSpeak(text)
  } finally {
    speaking = false
  }
}

function play(url: string): Promise<void> {
  return new Promise((resolve) => {
    audio = new Audio(url)
    audio.onended = () => { URL.revokeObjectURL(url); resolve() }
    audio.onerror = () => resolve()
    audio.play().catch(() => resolve())
  })
}

function browserSpeak(text: string): Promise<void> {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text)
    const voices = window.speechSynthesis.getVoices()
    const voice =
      voices.find((v) => /(daniel|david|ryan|alex|george|fred|male)/i.test(v.name) && v.lang.startsWith('en')) ??
      voices.find((v) => v.lang.startsWith('en')) ?? null
    if (voice) u.voice = voice
    u.rate = 1.1
    u.pitch = 0.8
    u.onend = () => resolve()
    u.onerror = () => resolve()
    window.speechSynthesis.speak(u)
  })
}
