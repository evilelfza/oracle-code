/**
 * Pure helpers for the Oracle Code audit row (Phase 8 PR-B). Split
 * out from `apply-handler.ts` so vitest can exercise them without
 * loading the `vscode` module — the extension-host side of the audit
 * pipeline (channel acquisition + appendLine) stays in apply-handler.
 */

import { createHash } from 'node:crypto';

/**
 * Pure: replace TAB / LF / CR / VT / FF / U+2028 / U+2029 with the
 * Unicode replacement char U+FFFD so a hostile string can't splice
 * extra TSV columns or fake rows into the audit log (Warden W-1
 * closure 2026-04-30).
 *
 * Kept narrow — preserves printable bytes verbatim so the operator
 * can still grep for slugs / reasons. Exported so the regression test
 * exercises the same surface the production audit emitter uses.
 */
export function sanitizeTsvField(s: unknown): string {
  if (typeof s !== 'string') return String(s ?? '');
  return s.replace(/[\t\n\r\v\f\u2028\u2029]/g, '�');
}

/** Pure helper — first 8 hex chars of sha256(code). Stable enough
 *  for audit-row de-dup without bloating the line. */
export function sha256First8(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 8);
}
