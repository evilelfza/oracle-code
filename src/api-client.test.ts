/**
 * Phase 8 PR-A — api-client unit tests.
 *
 * Coverage:
 *   1. postChat — happy path returns { ok, sessionId, mid }, threads
 *      sessionId on subsequent calls, attaches Bearer header,
 *      Content-Type JSON, body shape.
 *   2. postChat — non-2xx returns shaped error, network throw returns
 *      shaped error, malformed JSON envelope rejected.
 *   3. streamSessionUrl — pure URL builder, trailing-slash strip,
 *      sid encoded.
 */

import { describe, expect, it, vi } from 'vitest';

import { postChat, streamSessionUrl } from './api-client.js';

function makeJsonResp(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('postChat', () => {
  it('happy path — returns { ok, sessionId, mid } envelope', async () => {
    const fetchImpl = vi.fn(async () => makeJsonResp(200, {
      sessionId: '11111111-1111-4111-8111-111111111111',
      mid: 'm-abc',
    })) as unknown as typeof fetch;
    const r = await postChat({
      endpoint: 'http://test',
      bearer: 'tok',
      text: 'hello',
      fetchImpl,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sessionId).toBe('11111111-1111-4111-8111-111111111111');
      expect(r.mid).toBe('m-abc');
    }
  });

  it('attaches Bearer authorization + Content-Type json + bearer in path', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn(async (u: string, init: RequestInit) => {
      capturedUrl = u;
      capturedInit = init;
      return makeJsonResp(200, { sessionId: 'sid', mid: 'mid' });
    }) as unknown as typeof fetch;

    await postChat({
      endpoint: 'http://test',
      bearer: 'my-tok',
      text: 'hi',
      fetchImpl,
    });

    expect(capturedUrl).toBe('http://test/webchat/my-tok/chat');
    expect(capturedInit!.method).toBe('POST');
    const headers = capturedInit!.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe('Bearer my-tok');
    const body = JSON.parse(capturedInit!.body as string);
    expect(body.text).toBe('hi');
    expect(body.sessionId).toBeUndefined();
  });

  it('threads sessionId when caller provides one', async () => {
    let capturedBody = '';
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      capturedBody = init.body as string;
      return makeJsonResp(200, { sessionId: 'sid', mid: 'mid' });
    }) as unknown as typeof fetch;

    await postChat({
      endpoint: 'http://test',
      bearer: 'tok',
      text: 'follow-up',
      sessionId: 'existing-uuid',
      fetchImpl,
    });
    const body = JSON.parse(capturedBody);
    expect(body.sessionId).toBe('existing-uuid');
  });

  it('strips trailing slashes from endpoint', async () => {
    let capturedUrl = '';
    const fetchImpl = vi.fn(async (u: string) => {
      capturedUrl = u;
      return makeJsonResp(200, { sessionId: 'sid', mid: 'mid' });
    }) as unknown as typeof fetch;
    await postChat({
      endpoint: 'http://test///',
      bearer: 'tok',
      text: 'x',
      fetchImpl,
    });
    expect(capturedUrl).toBe('http://test/webchat/tok/chat');
  });

  it('returns shaped error on non-2xx', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 422,
      json: async () => ({}),
      text: async () => 'message blocked: invisible-unicode-suspicious',
    })) as unknown as typeof fetch;
    const r = await postChat({
      endpoint: 'http://test', bearer: 'tok', text: 'x', fetchImpl,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(422);
      expect(r.error).toContain('blocked');
    }
  });

  it('returns shaped error on network throw', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const r = await postChat({
      endpoint: 'http://test', bearer: 'tok', text: 'x', fetchImpl,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(0);
      expect(r.error).toContain('ECONNREFUSED');
    }
  });

  it('rejects malformed envelope (missing sessionId / mid)', async () => {
    const fetchImpl = vi.fn(async () => makeJsonResp(200, { not: 'expected' })) as unknown as typeof fetch;
    const r = await postChat({
      endpoint: 'http://test', bearer: 'tok', text: 'x', fetchImpl,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('bad envelope');
  });
});

describe('streamSessionUrl', () => {
  it('builds /webchat/<TOK>/stream/session?sid=<uuid>', () => {
    const url = streamSessionUrl('http://test', 'tok', 'sid-123');
    expect(url).toBe('http://test/webchat/tok/stream/session?sid=sid-123');
  });

  it('strips trailing slashes from endpoint', () => {
    const url = streamSessionUrl('http://test/', 'tok', 'sid-1');
    expect(url).toBe('http://test/webchat/tok/stream/session?sid=sid-1');
  });

  it('encodes token + sid', () => {
    const url = streamSessionUrl('http://test', 't o k', 'sid+1');
    expect(url).toContain('/webchat/t%20o%20k/');
    expect(url).toContain('sid=sid%2B1');
  });
});
