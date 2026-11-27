// src/ai/openai.ts
// OpenAI client helpers — key management + STT (Whisper) + TTS + chat.
// The key is stored per-device in localStorage (never in code/GitHub).
const KEY_LS = 'syrax-openai-key'

export function getOpenAIKey(): string {
  try { return localStorage.getItem(KEY_LS) ?? '' } catch { return '' }
}
export function setOpenAIKey(k: string): void {
  try {
    if (k.trim()) localStorage.setItem(KEY_LS, k.trim())
    else localStorage.removeItem(KEY_LS)
  } catch { /* private mode */ }
}
export function hasOpenAIKey(): boolean { return getOpenAIKey().length > 8 }

const BASE = 'https://api.openai.com/v1'

/** Transcribe an audio blob via OpenAI Whisper. */
export async function transcribe(blob: Blob, key?: string): Promise<string> {
  const k = key ?? getOpenAIKey()
  if (!k) return ''
  const fd = new FormData()
  fd.append('file', blob, 'audio.webm')
  fd.append('model', 'whisper-1')
  const ctrl = new AbortController()
  const to = window.setTimeout(() => ctrl.abort(), 30000)
  try {
    const res = await fetch(`${BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}` },
      body: fd,
      signal: ctrl.signal,
    })
    if (!res.ok) return ''
    const data = (await res.json().catch(() => ({}))) as { text?: string }
    return (data.text ?? '').trim()
  } catch {
    return ''
  } finally {
    window.clearTimeout(to)
  }
}

/** Synthesize speech via OpenAI TTS → audio blob (mp3). */
export async function tts(text: string, key?: string): Promise<Blob | null> {
  const k = key ?? getOpenAIKey()
  if (!k) return null
  const ctrl = new AbortController()
  const to = window.setTimeout(() => ctrl.abort(), 30000)
  try {
    const res = await fetch(`${BASE}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
      body: JSON.stringify({ model: 'tts-1', voice: 'nova', input: text, response_format: 'mp3' }),
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const blob = await res.blob()
    return blob.size ? blob : null
  } catch {
    return null
  } finally {
    window.clearTimeout(to)
  }
}

/** Chat completion via OpenAI. */
export async function chat(messages: { role: string; content: string }[], key?: string): Promise<string> {
  const k = key ?? getOpenAIKey()
  if (!k) return ''
  const ctrl = new AbortController()
  const to = window.setTimeout(() => ctrl.abort(), 15000)
  try {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.5,
        max_tokens: 384,
        messages,
      }),
    })
    if (!res.ok) {
      if (res.status === 401 || res.status === 402) return 'KEY_BAD'
      return ''
    }
    const data = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[] }
    return data.choices?.[0]?.message?.content ?? ''
  } catch {
    return ''
  } finally {
    window.clearTimeout(to)
  }
}
