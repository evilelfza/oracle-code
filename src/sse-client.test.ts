/**
 * Phase 8 PR-A — sse-client unit tests.
 *
 * Coverage:
 *   1. parseSseChunk — single complete event, multiple events in one
 *      chunk, multi-line `data:` re-assembly, comment / heartbeat
 *      ignore, partial event held until terminator, CRLF tolerance.
 *   2. subscribeSse — happy path emits each parsed event,
 *      http-error on non-2xx, no-body on null body, network-error
 *      on fetch throw, aborted on signal, headers carry bearer +
 *      Accept text/event-stream.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  parseSseChunk,
  subscribeSse,
  type SseEvent,
} from './sse-client.js';

// ---------- 1) parseSseChunk ----------

describe('parseSseChunk', () => {
  it('parses a single complete event', () => {
    const r = parseSseChunk('', 'event: text\ndata: hello\n\n');
    expect(r.events).toEqual([{ event: 'text', data: 'hello' }]);
    expect(r.partial).toBe('');
  });

  it('parses multiple events in one chunk', () => {
    const sse =
      'event: init\ndata: {"mid":"a"}\n\n' +
      'event: text\ndata: hi\n\n' +
      'event: end\ndata: {"mid":"a"}\n\n';
    const r = parseSseChunk('', sse);
    expect(r.events).toHaveLength(3);
    expect(r.events.map((e) => e.event)).toEqual(['init', 'text', 'end']);
    expect(r.partial).toBe('');
  });

  it('reassembles multi-line data: into a single string with newlines', () => {
    const sse = 'event: msg\ndata: line one\ndata: line two\ndata: line three\n\n';
    const r = parseSseChunk('', sse);
    expect(r.events).toEqual([{ event: 'msg', data: 'line one\nline two\nline three' }]);
  });

  it('ignores SSE comment / heartbeat lines (starting with `:`)', () => {
    const sse =
      ': hb 1714492800000\n' +
      ': another comment\n' +
      'event: text\ndata: ok\n\n';
    const r = parseSseChunk('', sse);
    expect(r.events).toEqual([{ event: 'text', data: 'ok' }]);
  });

  it('holds a partial event when terminator missing', () => {
    const r = parseSseChunk('', 'event: text\ndata: incomplete');
    expect(r.events).toEqual([]);
    expect(r.partial).toContain('event: text');
    expect(r.partial).toContain('data: incomplete');
  });

  it('completes a partial event on the next chunk', () => {
    const r1 = parseSseChunk('', 'event: text\ndata: hel');
    const r2 = parseSseChunk(r1.partial, 'lo\n\n');
    expect(r2.events).toEqual([{ event: 'text', data: 'hello' }]);
  });

  it('handles CRLF line endings (proxy-injected \\r\\n)', () => {
    const sse = 'event: text\r\ndata: ok\r\n\r\n';
    const r = parseSseChunk('', sse);
    expect(r.events).toEqual([{ event: 'text', data: 'ok' }]);
  });

  it('strips a single leading space after `data:` per spec', () => {
    const r = parseSseChunk('', 'event: text\ndata: with space\n\n');
    expect(r.events[0].data).toBe('with space');
    const r2 = parseSseChunk('', 'event: text\ndata:no space\n\n');
    expect(r2.events[0].data).toBe('no space');
  });

  it('defaults event field to "message" when only data: present', () => {
    const r = parseSseChunk('', 'data: ok\n\n');
    expect(r.events).toEqual([{ event: 'message', data: 'ok' }]);
  });

  it('ignores unknown directives (id:, retry:)', () => {
    const sse = 'id: 1\nretry: 5000\nevent: text\ndata: ok\n\n';
    const r = parseSseChunk('', sse);
    expect(r.events).toEqual([{ event: 'text', data: 'ok' }]);
  });
});

// ---------- 2) subscribeSse ----------

function makeStreamingResponse(chunks: string[]): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(new TextEncoder().encode(chunks[i++]));
      } else {
        controller.close();
      }
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

describe('subscribeSse', () => {
  it('emits each parsed event from a streaming response', async () => {
    const fetchImpl = vi.fn(async () => makeStreamingResponse([
      'event: init\ndata: {"mid":"a"}\n\n',
      'event: text\ndata: hi\n\n',
      'event: end\ndata: {"mid":"a"}\n\n',
    ])) as unknown as typeof fetch;

    const events: SseEvent[] = [];
    const r = await subscribeSse({
      url: 'http://test/stream',
      bearer: 'tok',
      onEvent: (ev) => events.push(ev),
      fetchImpl,
    });
    expect(r).toBe('stream-end');
    expect(events.map((e) => e.event)).toEqual(['init', 'text', 'end']);
  });

  it('attaches Accept text/event-stream + Authorization Bearer headers', async () => {
    let captured: RequestInit | undefined;
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      captured = init;
      return makeStreamingResponse(['event: end\ndata: {}\n\n']);
    }) as unknown as typeof fetch;
    await subscribeSse({
      url: 'http://test/stream',
      bearer: 'my-token',
      onEvent: () => {},
      fetchImpl,
    });
    expect((captured!.headers as Record<string, string>).Accept).toBe('text/event-stream');
    expect((captured!.headers as Record<string, string>).Authorization).toBe('Bearer my-token');
  });

  it('returns "http-error" on non-2xx', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 401, body: null })) as unknown as typeof fetch;
    const r = await subscribeSse({
      url: 'http://test/stream', bearer: 'tok',
      onEvent: () => {}, fetchImpl,
    });
    expect(r).toBe('http-error');
  });

  it('returns "no-body" when 2xx but body is null', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, body: null })) as unknown as typeof fetch;
    const r = await subscribeSse({
      url: 'http://test/stream', bearer: 'tok',
      onEvent: () => {}, fetchImpl,
    });
    expect(r).toBe('no-body');
  });

  it('returns "network-error" when fetch throws (non-abort)', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const r = await subscribeSse({
      url: 'http://test/stream', bearer: 'tok',
      onEvent: () => {}, fetchImpl,
    });
    expect(r).toBe('network-error');
  });

  it('returns "aborted" when fetch throws AbortError', async () => {
    const fetchImpl = vi.fn(async () => {
      const e = new Error('aborted'); e.name = 'AbortError'; throw e;
    }) as unknown as typeof fetch;
    const ctl = new AbortController();
    ctl.abort();
    const r = await subscribeSse({
      url: 'http://test/stream', bearer: 'tok',
      onEvent: () => {}, fetchImpl, signal: ctl.signal,
    });
    expect(r).toBe('aborted');
  });

  it('chunked stream — partial events flush across chunks', async () => {
    const fetchImpl = vi.fn(async () => makeStreamingResponse([
      'event: text\ndata: hel',  // partial
      'lo\n\n',                   // close it
      'event: text\ndata: world\n\n',
    ])) as unknown as typeof fetch;
    const events: SseEvent[] = [];
    await subscribeSse({
      url: 'http://test/stream', bearer: 'tok',
      onEvent: (ev) => events.push(ev), fetchImpl,
    });
    expect(events).toEqual([
      { event: 'text', data: 'hello' },
      { event: 'text', data: 'world' },
    ]);
  });
});
