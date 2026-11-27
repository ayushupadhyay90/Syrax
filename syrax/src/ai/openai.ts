// src/ai/openai.ts
/**
 * OpenAI client — one place for the user's key, speech-to-text (STT),
 * text-to-speech (TTS) and chat.
 *
 * Everything runs browser → api.openai.com directly with the user's OWN key.
 * The key is saved only in this browser (localStorage) and never in the repo.
 */
const KEY_LS = 'syrax-openai-key'
const VOICE_LS = 'syrax-openai-voice'
const BASE = 'https://api.openai.com/v1'

/** Voices supported by gpt-4o-mini-tts / tts-1. */
export const OPENAI_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
] as const
export type OpenAIVoice = (typeof OPENAI_VOICES)[number]

export type ApiErrorCode =
  | 'no-key'
  | 'bad-key'
  | 'quota'
  | 'rate-limit'
  | 'network'
  | 'timeout'
  | 'unsupported'
  | 'http'

export class ApiError extends Error {
  readonly code: ApiErrorCode
  readonly status: number
  constructor(code: ApiErrorCode, message: string, status = 0) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/* ── key + voice storage (per device) ───────────────────────────────────── */

export function getOpenAIKey(): string {
  try {
    return localStorage.getItem(KEY_LS) ?? ''
  } catch {
    return ''
  }
}

export function setOpenAIKey(k: string): void {
  try {
    if (k.trim()) localStorage.setItem(KEY_LS, k.trim())
    else localStorage.removeItem(KEY_LS)
  } catch {
    /* private mode */
  }
}

export function hasOpenAIKey(): boolean {
  return getOpenAIKey().trim().length > 8
}

export function getOpenAIVoice(): OpenAIVoice {
  try {
    const v = localStorage.getItem(VOICE_LS) ?? ''
    return (OPENAI_VOICES as readonly string[]).includes(v) ? (v as OpenAIVoice) : 'nova'
  } catch {
    return 'nova'
  }
}

export function setOpenAIVoice(v: string): void {
  try {
    if ((OPENAI_VOICES as readonly string[]).includes(v)) localStorage.setItem(VOICE_LS, v)
  } catch {
    /* ignore */
  }
}

/* ── low-level request plumbing ─────────────────────────────────────────── */

async function call(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(BASE + path, { ...init, signal: ctrl.signal })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') {
      throw new ApiError('timeout', 'OpenAI took too long to answer — check your connection.', 0)
    }
    throw new ApiError('network', "Couldn't reach OpenAI — check your internet connection.", 0)
  } finally {
    window.clearTimeout(timer)
  }
}

async function failure(res: Response, what: string): Promise<ApiError> {
  let msg = ''
  let code = ''
  try {
    const j = (await res.json()) as { error?: { message?: string; code?: string; type?: string } }
    msg = j.error?.message ?? ''
    code = j.error?.code ?? j.error?.type ?? ''
  } catch {
    /* body was not JSON */
  }
  const blob = `${code} ${msg}`.toLowerCase()
  if (res.status === 401) {
    return new ApiError('bad-key', 'OpenAI rejected that API key (401). Re-paste it in ⚙ API keys.', 401)
  }
  if (res.status === 429 && /quota|billing|credit/.test(blob)) {
    return new ApiError('quota', 'This OpenAI key is out of credit/quota — top up billing or use another key.', 429)
  }
  if (res.status === 429) {
    return new ApiError('rate-limit', 'OpenAI is rate-limiting requests — wait a second and try again.', 429)
  }
  if (res.status === 403) {
    return new ApiError('unsupported', 'OpenAI refused the request (403) — check billing and your region.', 403)
  }
  if (res.status >= 500) {
    return new ApiError('http', 'OpenAI had a server hiccup — try again in a moment.', res.status)
  }
  return new ApiError('http', msg || `${what} failed (${res.status}).`, res.status)
}

/** Human sentence for a thrown ApiError (used by the UI). */
export function describeError(e: unknown): string {
  if (e instanceof ApiError) return e.message
  return e instanceof Error ? e.message : 'Something went wrong.'
}

/* ── speech to text ─────────────────────────────────────────────────────── */

/** Newest first; older models are the fallback when an account can't use one. */
const STT_MODELS = ['gpt-4o-mini-transcribe', 'whisper-1'] as const
const STT_HINT =
  'Syrax voice assistant. Commands mention YouTube, songs, artists, open a tab, search the web, '
  + 'Syrax, Ayush, Navam, Sandeep, OpenAI, gpt-4o-mini, GitHub Pages.'

export async function transcribe(blob: Blob, key?: string): Promise<string> {
  const k = (key ?? getOpenAIKey()).trim()
  if (!k) throw new ApiError('no-key', 'No OpenAI API key saved yet.')
  if (blob.size < 800) return ''
  let last: ApiError | null = null
  for (const model of STT_MODELS) {
    const fd = new FormData()
    const ext = blob.type.includes('mp4') ? 'm4a' : 'webm'
    fd.append('file', blob, `speech.${ext}`)
    fd.append('model', model)
    fd.append('response_format', 'json')
    fd.append('language', 'en')
    fd.append('prompt', STT_HINT)
    const res = await call(
      '/audio/transcriptions',
      { method: 'POST', headers: { Authorization: `Bearer ${k}` }, body: fd },
      45000,
    )
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as { text?: string } | null
      return (j?.text ?? '').trim()
    }
    const err = await failure(res, 'Transcription')
    // model not enabled for this account → try the next one
    if (res.status === 400 || res.status === 404) {
      last = err
      continue
    }
    throw err
  }
  throw last ?? new ApiError('http', 'Transcription failed.')
}

/* ── text to speech ─────────────────────────────────────────────────────── */

const TTS_MODELS = ['gpt-4o-mini-tts', 'tts-1'] as const
const TTS_STYLE =
  'Voice: warm, confident, lightly energetic assistant. Natural pacing, crisp consonants, '
  + 'no monotone, no shouting, never rushed.'

export async function tts(text: string, key?: string): Promise<Blob> {
  const k = (key ?? getOpenAIKey()).trim()
  if (!k) throw new ApiError('no-key', 'No OpenAI API key saved yet.')
  const input = text.replace(/\s+/g, ' ').trim().slice(0, 3800)
  if (!input) throw new ApiError('http', 'Nothing to say.')
  const voice = getOpenAIVoice()
  let last: ApiError | null = null
  for (const model of TTS_MODELS) {
    const body =
      model === 'tts-1'
        ? { model, voice, input, response_format: 'mp3', speed: 1.02 }
        : { model, voice, input, response_format: 'mp3', instructions: TTS_STYLE }
    const res = await call(
      '/audio/speech',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
        body: JSON.stringify(body),
      },
      45000,
    )
    if (res.ok) {
      const b = await res.blob()
      if (b.size) return b
      last = new ApiError('http', 'OpenAI returned an empty voice clip.')
      continue
    }
    const err = await failure(res, 'Text-to-speech')
    if (res.status === 400 || res.status === 404) {
      last = err
      continue
    }
    throw err
  }
  throw last ?? new ApiError('http', 'Text-to-speech failed.')
}

/* ── chat ───────────────────────────────────────────────────────────────── */

export type ChatTurn = { role: string; content: string }

export async function chat(messages: ChatTurn[], key?: string): Promise<string> {
  const k = (key ?? getOpenAIKey()).trim()
  if (!k) throw new ApiError('no-key', 'No OpenAI API key saved yet.')
  const res = await call(
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.5,
        max_tokens: 500,
        response_format: { type: 'json_object' },
        messages,
      }),
    },
    25000,
  )
  if (!res.ok) throw await failure(res, 'Chat')
  const data = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
  } | null
  return data?.choices?.[0]?.message?.content ?? ''
}

/* ── key check (used by the settings sheet) ─────────────────────────────── */

export async function verifyKey(key?: string): Promise<{ ok: boolean; error?: string }> {
  const k = (key ?? getOpenAIKey()).trim()
  if (!k) return { ok: false, error: 'Paste a key first.' }
  try {
    const res = await call('/models', { headers: { Authorization: `Bearer ${k}` } }, 20000)
    if (res.ok) return { ok: true }
    return { ok: false, error: (await failure(res, 'Key check')).message }
  } catch (e) {
    return { ok: false, error: describeError(e) }
  }
}

/* ── leftovers for the sync layer ───────────────────────────────────────── */
