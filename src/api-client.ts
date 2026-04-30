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
  let envelope: { sessionId?: unknown; mid?: unknown };
  try {
    envelope = (await resp.json()) as { sessionId?: unknown; mid?: unknown };
  } catch (err) {
    return { ok: false, status: resp.status, error: `bad envelope: ${errorMessage(err)}` };
  }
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
