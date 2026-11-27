/**
 * cloud.ts — OPTIONAL multi-device sync for Syrax.
 *
 * Design goals (kept deliberately boring):
 *   • The user's OWN free Supabase project is the database — we run no server
 *     and ship no credentials. Each device pastes the Project URL + anon key
 *     once (localStorage `syrax-sync-cfg`), then signs up/in with e-mail+password.
 *   • Raw fetch against Supabase's Auth + PostgREST endpoints — no SDK, so the
 *     bundle stays tiny and there is no third dependency in the middle.
 *   • Row Level Security (docs/sync_setup.sql) guarantees a signed-in user can
 *     only ever read or write THEIR OWN row: even with the anon key, nobody can
 *     touch another account's conversation.
 *   • Everything degrades to the current per-device guest mode: no config,
 *     no sign-in, no problem.
 *
 * What syncs: the conversation; the DeepSeek key ONLY if the user flips the
 * opt-in toggle (it is then stored as plain text in their own database row —
 * the modal says so honestly).
 */

const CFG_KEY = 'syrax-sync-cfg'
const SESSION_KEY = 'syrax-sync-session'
const KEYFLAG_KEY = 'syrax-sync-keyflag'

export type SyncCfg = { url: string; anon: string }

export type SyncSession = {
  access: string
  refresh: string
  email: string
  uid: string
  /** epoch ms when the access token expires (refresh 60s before) */
  expires: number
}

/** One stored chat row in public.syrax_state. */
export type CloudRow = {
  chat: unknown
  api_key: string | null
  updated_at: string | null
}

/** Structural twin of Stage's Msg — kept so this module stays type-independent. */
export type SyncMsg = { who: 'you' | 'syrax'; text: string; href?: string }

/* ── local config / session storage ─────────────────────────────────────── */

function parse<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function save(key: string, val: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(val))
  } catch {
    /* quota / private mode — sync silently stays off */
  }
}

/** Accepts a bare project URL or a pasted one with /rest/v1 (etc.) attached. */
function normaliseUrl(u: string): string {
  let s = u.trim().replace(/\/+$/, '')
  s = s.replace(/\/(rest|auth|realtime|storage|functions)\.v\d+.*/i, '')
  if (!/^https?:\/\//i.test(s)) throw new Error('bad-url')
  const host = s.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
  // real hostnames carry a dot; localhost / IP are allowed for self-hosting
  if (!host.includes('.') && host !== 'localhost' && host !== '127.0.0.1') throw new Error('bad-url')
  return s
}

export function getCfg(): SyncCfg | null {
  const c = parse<SyncCfg>(CFG_KEY)
  if (!c || typeof c.url !== 'string' || typeof c.anon !== 'string') return null
  if (!c.url || !c.anon) return null
  return c
}

export function setCfg(url: string, anon: string): void {
  const u = normaliseUrl(url)
  const k = anon.trim()
  if (k.length < 20) throw new Error('bad-key')
  save(CFG_KEY, { url: u, anon: k })
}

export function forgetCfg(): void {
  try {
    localStorage.removeItem(CFG_KEY)
    localStorage.removeItem(SESSION_KEY)
  } catch {
    /* ignore */
  }
}

function getSession(): SyncSession | null {
  const s = parse<SyncSession>(SESSION_KEY)
  if (!s || typeof s.access !== 'string' || typeof s.refresh !== 'string') return null
  return s
}

function setSession(s: SyncSession): void {
  save(SESSION_KEY, s)
}

export function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY)
  } catch {
    /* ignore */
  }
}

export function currentEmail(): string {
  return getSession()?.email ?? ''
}

export function keySyncEnabled(): boolean {
  try {
    return localStorage.getItem(KEYFLAG_KEY) === '1'
  } catch {
    return false
  }
}

export function setKeySync(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEYFLAG_KEY, '1')
    else localStorage.removeItem(KEYFLAG_KEY)
  } catch {
    /* ignore */
  }
}

/* ── Supabase Auth (raw REST) ───────────────────────────────────────────── */

function extractMsg(j: unknown): string {
  if (!j || typeof j !== 'object') return ''
  const o = j as Record<string, unknown>
  for (const k of ['error_description', 'msg', 'message', 'error', 'hint']) {
    const v = o[k]
    if (typeof v === 'string' && v) return v
  }
  return ''
}

function requireCfg(): SyncCfg {
  const c = getCfg()
  if (!c) throw new Error('no-cfg')
  return c
}

async function authReq(path: string, body: unknown, access?: string): Promise<Record<string, unknown>> {
  const cfg = requireCfg()
  const ctrl = new AbortController()
  const t = window.setTimeout(() => ctrl.abort(), 12000)
  try {
    const r = await fetch(cfg.url + '/auth/v1' + path, {
      method: 'POST',
      headers: {
        apikey: cfg.anon,
        'Content-Type': 'application/json',
        ...(access ? { Authorization: `Bearer ${access}` } : {}),
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const j = (await r.json().catch(() => null)) as Record<string, unknown> | null
    if (!r.ok) throw new Error(extractMsg(j) || `Auth failed (${r.status})`)
    return j ?? {}
  } finally {
    window.clearTimeout(t)
  }
}

function sessionFrom(j: Record<string, unknown>, fallbackEmail: string, fallbackUid = ''): SyncSession {
  const access = typeof j.access_token === 'string' ? j.access_token : ''
  const refresh = typeof j.refresh_token === 'string' ? j.refresh_token : ''
  if (!access || !refresh) throw new Error('Email not confirmed — open the confirmation link Supabase sent you (or switch Confirm email OFF in your dashboard).')
  const user = j.user as { email?: string; id?: string } | undefined
  const expiresIn = typeof j.expires_in === 'number' ? j.expires_in : 3600
  const expires =
    typeof j.expires_at === 'number' ? j.expires_at * 1000 : Date.now() + expiresIn * 1000
  return {
    access,
    refresh,
    email: user?.email ?? fallbackEmail,
    uid: user?.id ?? fallbackUid,
    expires,
  }
}

/** Create an account. Returns true when e-mail confirmation is pending. */
export async function signUp(email: string, password: string): Promise<boolean> {
  const j = await authReq('/signup', { email, password })
  if (typeof j.access_token === 'string' && j.access_token) {
    setSession(sessionFrom(j, email))
    return false
  }
  return true
}

export async function signIn(email: string, password: string): Promise<SyncSession> {
  const j = await authReq('/token?grant_type=password', { email, password })
  const s = sessionFrom(j, email)
  setSession(s)
  return s
}

export async function signOut(): Promise<void> {
  const s = getSession()
  if (s) {
    try {
      await authReq('/logout', {}, s.access)
    } catch {
      /* local sign-out matters more than the server call */
    }
  }
  clearSession()
}

/** Valid session, refreshed if the token is (about to be) expired. */
export async function ensureSession(): Promise<SyncSession | null> {
  const s = getSession()
  if (!s) return null
  if (s.expires - 60_000 > Date.now()) return s
  try {
    const j = await authReq('/token?grant_type=refresh_token', { refresh_token: s.refresh })
    const ns = sessionFrom(j, s.email, s.uid)
    setSession(ns)
    return ns
  } catch {
    clearSession() // refresh revoked/expired → next open asks to sign in again
    return null
  }
}

/* ── PostgREST (the actual data) ────────────────────────────────────────── */

async function restReq(path: string, init: RequestInit & { prefer?: string }): Promise<Response> {
  const cfg = requireCfg()
  const s = await ensureSession()
  if (!s) throw new Error('signed-out')
  const ctrl = new AbortController()
  const t = window.setTimeout(() => ctrl.abort(), 15000)
  try {
    return await fetch(cfg.url + '/rest/v1' + path, {
      method: init.method ?? 'GET',
      headers: {
        apikey: cfg.anon,
        Authorization: `Bearer ${s.access}`,
        'Content-Type': 'application/json',
        ...(init.prefer ? { Prefer: init.prefer } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      ...(init.body ? { body: init.body as BodyInit } : {}),
      signal: ctrl.signal,
    })
  } finally {
    window.clearTimeout(t)
  }
}

/** The signed-in user's row, or null when none exists yet. */
export async function pullRow(): Promise<CloudRow | null> {
  const r = await restReq('/syrax_state?select=chat,api_key,updated_at', {
    headers: { Accept: 'application/vnd.pgrst.object+json' },
  })
  if (r.status === 406) return null // PostgREST: "no rows" for single-object GET
  const j = (await r.json().catch(() => null)) as Record<string, unknown> | null
  if (!r.ok) throw new Error(extractMsg(j) || `Sync read failed (${r.status})`)
  return (j as CloudRow) ?? null
}

/** Upsert the whole row (RLS: only ever the caller's own row can change). */
export async function pushRow(chat: SyncMsg[], apiKey: string | null, updatedAt: string): Promise<void> {
  const s = await ensureSession()
  if (!s) throw new Error('signed-out')
  const body: Record<string, unknown> = { chat, api_key: apiKey, updated_at: updatedAt }
  if (s.uid) body.user_id = s.uid // else the DB default auth.uid() fills it
  const r = await restReq('/syrax_state?on_conflict=user_id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: JSON.stringify([body]),
  })
  if (!r.ok && r.status !== 204) {
    const j = (await r.json().catch(() => null)) as Record<string, unknown> | null
    throw new Error(extractMsg(j) || `Sync write failed (${r.status})`)
  }
}

/* ── helpers ────────────────────────────────────────────────────────────── */

/** Keep only well-formed messages from a possibly-hostile cloud payload. */
export function sanitizeChat(raw: unknown): SyncMsg[] {
  if (!Array.isArray(raw)) return []
  const out: SyncMsg[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const m = item as Record<string, unknown>
    if ((m.who !== 'you' && m.who !== 'syrax') || typeof m.text !== 'string') continue
    out.push({
      who: m.who,
      text: m.text.slice(0, 4000),
      ...(typeof m.href === 'string' && m.href.length < 2048 ? { href: m.href } : {}),
    })
    if (out.length >= 200) break
  }
  return out
}

/** Turn raw fetch failures into one human sentence for the modal. */
export function friendly(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e ?? '')
  if (m === 'no-cfg') return 'Save your database URL and anon key first.'
  if (m === 'signed-out') return 'Sign in first.'
  if (m === 'bad-url') return 'That Project URL looks wrong — it should look like https://xxxx.supabase.co'
  if (m === 'bad-key') return 'That anon key looks too short — copy the full "anon public" key.'
  if (m === 'timeout' || m === 'AbortError') return 'Your database did not answer in time — check your net.'
  if (m.includes('Failed to fetch') || m === 'network')
    return "Couldn't reach the database — check the URL, your internet, and that the SQL script ran."
  if (/invalid login credentials/i.test(m)) return 'Wrong e-mail or password.'
  if (/already registered|user already/i.test(m)) return 'That e-mail already has an account — sign in instead.'
  if (/email not confirmed/i.test(m)) return 'Confirm your e-mail first (or switch Confirm email OFF in Supabase → Authentication → Providers).'
  if (/password/i.test(m) && /6/i.test(m)) return 'Password needs at least 6 characters.'
  if (/api key|apikey|invalid.*key/i.test(m)) return 'The anon key was rejected — re-copy the full "anon public" value.'
  if (/does not exist|schema cache/i.test(m)) return 'Table not found — run docs/sync_setup.sql in the SQL Editor first.'
  if (/row-level security|permission denied/i.test(m)) return 'Blocked by Row Level Security — re-run the SQL script so the policies exist.'
  return m || 'Something went wrong — try again.'
}
