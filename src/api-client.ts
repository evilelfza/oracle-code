/**
 * Thin wrapper around the maw-js webchat surface. Two operations:
 *
 *   1. `postChat`    — POST /webchat/<TOK>/chat with a `text` body;
 *                      receives `{ ok, sessionId, mid }` envelope.
 *                      sessionId is the UUID the SSE consumer reads
 *                      events from on /webchat/<TOK>/stream/session.
 *
 *   2. `streamSessionUrl` — pure helper to build the SSE GET URL for
 *                      a given (endpoint, token, sessionId).
 *
 * No third-party HTTP client — uses `fetch` directly. `fetchImpl`
 * is exposed so unit tests can stub the call and assert request
 * shape without spinning a real maw-js.
 */

export type ChatPostResult =
  | { ok: true; sessionId: string; mid: string }
  | { ok: false; status: number; error: string };

export type ChatPostOpts = {
  endpoint: string;
  bearer: string;
  text: string;
  /** Optional UUID — when present, threads the message into an
   *  existing session (rolling chat history). When absent, the
   *  server mints a fresh sessionId and returns it in the envelope. */
  sessionId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

/**
 * POST a chat message. Returns the maw-js envelope on success or a
 * shaped error on any non-2xx / network failure. Never throws.
 */
export async function postChat(opts: ChatPostOpts): Promise<ChatPostResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${stripTrailingSlash(opts.endpoint)}/webchat/${encodeURIComponent(opts.bearer)}/chat`;
  const body: Record<string, string> = { text: opts.text };
  if (opts.sessionId) body.sessionId = opts.sessionId;
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.bearer}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    return { ok: false, status: 0, error: errorMessage(err) };
  }
  if (!resp.ok) {
    let detail = '';
    try { detail = await resp.text(); } catch { /* ignore */ }
    return { ok: false, status: resp.status, error: detail.slice(0, 400) };
  }
  let raw: unknown;
  try {
    raw = await resp.json();
  } catch (err) {
    return { ok: false, status: resp.status, error: `bad envelope: ${errorMessage(err)}` };
  }
  // Warden W-1 (2026-04-30) — runtime guard against `null`, primitives,
  // and arrays. The TS cast above is structural-only; a server that
  // emits literal `null` (or `[]`, `42`, `"ok"`) would otherwise crash
  // the next property access and break the file-header Never-throws
  // contract.
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: resp.status, error: 'bad envelope: not a JSON object' };
  }
  const envelope = raw as { sessionId?: unknown; mid?: unknown };
  if (typeof envelope.sessionId !== 'string' || typeof envelope.mid !== 'string') {
    return { ok: false, status: resp.status, error: 'bad envelope: missing sessionId or mid' };
  }
  return { ok: true, sessionId: envelope.sessionId, mid: envelope.mid };
}

export function streamSessionUrl(endpoint: string, token: string, sessionId: string): string {
  return `${stripTrailingSlash(endpoint)}/webchat/${encodeURIComponent(token)}/stream/session?sid=${encodeURIComponent(sessionId)}`;
}

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return String(err);
}

/**
 * Warden I-2 (2026-04-30) — validate the endpoint URL scheme so a
 * misconfigured `oracleCode.endpoint` doesn't leak the bearer token
 * over plaintext HTTP. `https://` is always allowed; `http://` is
 * allowed only against loopback hosts (`localhost`, `127.0.0.1`,
 * `[::1]`) so dev-host work against a local maw-js still functions.
 *
 * Pure — exported for unit tests + reused by the chat-panel before
 * any send. Returns `{ ok: true }` on accept; `{ ok: false, reason }`
 * with a user-readable explanation on reject.
 */
export function validateEndpoint(url: string): { ok: true } | { ok: false; reason: string } {
  if (typeof url !== 'string' || url.length === 0) {
    return { ok: false, reason: 'oracleCode.endpoint not configured' };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `oracleCode.endpoint is not a valid URL: ${url}` };
  }
  if (parsed.protocol === 'https:') return { ok: true };
  if (parsed.protocol === 'http:') {
    const h = parsed.hostname;
    const isLoopback = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
    if (isLoopback) return { ok: true };
    return {
      ok: false,
      reason:
        `oracleCode.endpoint must use https:// (plain http would leak the bearer token over the wire). ` +
        `http:// is allowed only for localhost / 127.0.0.1 / [::1].`,
    };
  }
  return { ok: false, reason: `oracleCode.endpoint scheme not allowed: ${parsed.protocol}` };
}
