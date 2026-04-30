/**
 * Minimal SSE consumer over fetch's ReadableStream — no `eventsource`
 * polyfill needed (Node 18+ + the VS Code extension host both ship a
 * spec-compliant fetch + ReadableStream).
 *
 * Design choices:
 *   - Pure parser (`parseSseChunk`) is exported so unit tests can
 *     drive it without spinning a real HTTP roundtrip.
 *   - Reader-loop seam (`fetchImpl`) lets tests stub the fetch call
 *     with a hand-rolled Response-shaped object.
 *   - AbortController-bound — caller-side cancel is supported via the
 *     `signal` option (the chat panel disposes the stream when the
 *     webview closes).
 *
 * Event shape mirrors maw-js src/api/webchat.ts AgentEvent emission
 * pattern: each event has an `event:` directive (the AgentEvent
 * `type`) and a `data:` directive carrying the rest as JSON. Comment
 * lines starting with `:` are heartbeats — they reset idle timers
 * server-side and are ignored client-side.
 */

export type SseEvent = {
  event: string;
  data: string;
};

/**
 * Pure: feed a chunk of SSE bytes through the line-buffered parser.
 * Returns the events that completed within the chunk + the leftover
 * partial line that should be prepended to the next chunk's input.
 *
 * SSE record terminator is an EMPTY line (`\n\n` or `\r\n\r\n`). A
 * record without a terminator is held back as `pending` until the
 * next chunk closes it.
 */
export function parseSseChunk(
  prevPartial: string,
  chunk: string,
): { events: SseEvent[]; partial: string } {
  const buffer = prevPartial + chunk;
  const events: SseEvent[] = [];
  let curEvent = '';
  let curData = '';
  let i = 0;
  let lastDispatchEnd = 0;
  while (i < buffer.length) {
    const nl = buffer.indexOf('\n', i);
    if (nl < 0) break;
    const rawLine = buffer.slice(i, nl);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    i = nl + 1;
    if (line === '') {
      if (curData || curEvent) {
        events.push({ event: curEvent || 'message', data: curData });
      }
      curEvent = '';
      curData = '';
      lastDispatchEnd = i;
    } else if (line.startsWith(':')) {
      // Comment / heartbeat — server uses these to keep idle conns
      // alive through proxies. Discard.
    } else if (line.startsWith('event:')) {
      curEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const piece = line.slice(5).replace(/^ /, '');
      if (curData) curData += '\n';
      curData += piece;
    }
    // Other directives (id:, retry:) ignored — maw-js doesn't emit them.
  }
  // Anything past the last dispatched empty line is partial.
  return { events, partial: buffer.slice(lastDispatchEnd) };
}

export type SseSubscribeOpts = {
  url: string;
  bearer: string;
  /** Invoked with each fully-formed SseEvent. */
  onEvent: (ev: SseEvent) => void;
  /** Optional fetch override for tests. */
  fetchImpl?: typeof fetch;
  /** Caller-side cancel. */
  signal?: AbortSignal;
};

export type SseSubscribeResult =
  | 'stream-end'      // server closed the stream cleanly
  | 'aborted'         // caller cancelled via signal
  | 'http-error'      // non-2xx response
  | 'no-body'         // 2xx but no ReadableStream body
  | 'network-error';  // fetch threw before headers

/**
 * Subscribe to a maw-js SSE endpoint with bearer auth. Reads the
 * ReadableStream chunk-by-chunk, parses with `parseSseChunk`, and
 * fires `onEvent` for each completed record.
 *
 * Never throws — surfaces every outcome via the return value so the
 * caller (chat panel) can render a status without try/catch noise.
 */
export async function subscribeSse(opts: SseSubscribeOpts): Promise<SseSubscribeResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await fetchImpl(opts.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${opts.bearer}`,
      },
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') return 'aborted';
    return 'network-error';
  }
  if (!resp.ok) return 'http-error';
  if (!resp.body) return 'no-body';

  const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder('utf-8');
  let partial = '';
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        return opts.signal?.aborted ? 'aborted' : 'network-error';
      }
      if (chunk.done) return 'stream-end';
      const text = decoder.decode(chunk.value, { stream: true });
      const parsed = parseSseChunk(partial, text);
      partial = parsed.partial;
      for (const ev of parsed.events) opts.onEvent(ev);
    }
  } finally {
    try { await reader.cancel().catch(() => {}); } catch { /* ignore */ }
  }
}
