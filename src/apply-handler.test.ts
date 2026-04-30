/**
 * Phase 8 PR-B amend — apply-handler pure-helper unit tests.
 *
 * Covers Warden W-1 (2026-04-30) closure: TSV injection in the audit
 * row. A hostile path / reason / kind containing TAB / LF / CR / VT /
 * FF / U+2028 / U+2029 could splice a fake column or whole row into
 * the Oracle Code OutputChannel, corrupting the forensic trail. The
 * fix routes every string field through `sanitizeTsvField`, which
 * replaces those bytes with the Unicode replacement char (U+FFFD).
 *
 * Also covers `sha256First8` happy path so a future refactor can't
 * silently widen the slice.
 *
 * VS Code-bound code (the `applyEdit` pipeline itself) is exercised
 * by the Bastion live probe — vitest can't host the `vscode` module.
 */

import { describe, expect, it } from 'vitest';

import { sanitizeTsvField, sha256First8 } from './audit-tsv.js';

const REPLACEMENT = '�';

describe('sanitizeTsvField — Warden W-1 audit-row TSV injection', () => {
  it('replaces TAB with U+FFFD (no extra column splice)', () => {
    expect(sanitizeTsvField('foo\tbar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces LF with U+FFFD (no fake row splice)', () => {
    expect(sanitizeTsvField('foo\nbar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces CR with U+FFFD (Windows-style row splice blocked)', () => {
    expect(sanitizeTsvField('foo\rbar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces CRLF with two replacement chars', () => {
    expect(sanitizeTsvField('foo\r\nbar')).toBe(`foo${REPLACEMENT}${REPLACEMENT}bar`);
  });

  it('replaces VT (\\v) with U+FFFD', () => {
    expect(sanitizeTsvField('foo\vbar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces FF (\\f) with U+FFFD', () => {
    expect(sanitizeTsvField('foo\fbar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces U+2028 (line separator) with U+FFFD', () => {
    expect(sanitizeTsvField('foo\u2028bar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces U+2029 (paragraph separator) with U+FFFD', () => {
    expect(sanitizeTsvField('foo\u2029bar')).toBe(`foo${REPLACEMENT}bar`);
  });

  it('replaces every offending byte in a multi-injection payload', () => {
    const hostile = 'a\tb\nc\rd\ve\ff\u2028g\u2029h';
    const sanitized = sanitizeTsvField(hostile);
    expect(sanitized).toBe(`a${REPLACEMENT}b${REPLACEMENT}c${REPLACEMENT}d${REPLACEMENT}e${REPLACEMENT}f${REPLACEMENT}g${REPLACEMENT}h`);
    // No TAB / LF / CR / VT / FF / U+2028 / U+2029 survives.
    expect(sanitized).not.toMatch(/[\t\n\r\v\f\u2028\u2029]/);
  });

  it('preserves printable ASCII verbatim (operator can still grep slugs)', () => {
    const printable = 'apply-path-rejected:absolute /etc/passwd (..)';
    expect(sanitizeTsvField(printable)).toBe(printable);
  });

  it('preserves non-Latin printable bytes (UTF-8 path safe)', () => {
    expect(sanitizeTsvField('src/นายท่าน.ts')).toBe('src/นายท่าน.ts');
  });

  it('returns empty string for null / undefined (defensive)', () => {
    expect(sanitizeTsvField(null)).toBe('');
    expect(sanitizeTsvField(undefined)).toBe('');
  });

  it('coerces non-string scalars to string (defensive — should never fire in prod)', () => {
    expect(sanitizeTsvField(42)).toBe('42');
    expect(sanitizeTsvField(true)).toBe('true');
  });

  it('blocks the documented W-1 attack — hostile path splicing a fake apply-applied row', () => {
    // Realistic attack shape: a Sofia-supplied path containing LF +
    // tabs to inject `apply-applied\tsecret.pem\t...` and make the
    // audit log look like a successful write to a denied target.
    const hostilePath = 'src/foo.ts\tx\n2026-04-30T00:00:00.000Z\tSOFIA\tapply-applied\tsecret.pem\t1024\tdeadbeef';
    const sanitized = sanitizeTsvField(hostilePath);
    expect(sanitized).not.toContain('\t');
    expect(sanitized).not.toContain('\n');
    // The literal slug bytes survive (so a forensic reviewer sees the
    // attempt) but they sit inside a single TSV cell now, not a fresh
    // row.
    expect(sanitized).toContain('apply-applied');
    expect(sanitized).toContain('secret.pem');
  });
});

describe('sha256First8 — pure helper stability', () => {
  it('returns 8 hex chars', () => {
    const r = sha256First8('hello');
    expect(r).toMatch(/^[0-9a-f]{8}$/);
    expect(r.length).toBe(8);
  });

  it('is deterministic for the same input', () => {
    expect(sha256First8('abc')).toBe(sha256First8('abc'));
  });

  it('differs across distinct inputs', () => {
    expect(sha256First8('abc')).not.toBe(sha256First8('abd'));
  });

  it('is empty-string safe', () => {
    expect(sha256First8('')).toMatch(/^[0-9a-f]{8}$/);
  });
});
