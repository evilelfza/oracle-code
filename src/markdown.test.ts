/**
 * Phase 8 PR-B — markdown extractor unit tests.
 *
 * Coverage:
 *   1. parseSegments — single fenced block, leading + trailing text,
 *      multiple blocks, no blocks, empty buffer, imbalanced fence
 *      (no closer) renders as text not lost.
 *   2. parseFenceOpener — bare fence, lang only, lang + path, leading
 *      indent (CommonMark up to 3 spaces), non-fence lines.
 *   3. inferPathFromBody — `// path:`, `# path:`, `/* path: ... *‌/`,
 *      `<!-- path: -->`, no path, blank-leading-lines tolerance, case-
 *      insensitive on `path` keyword.
 */

import { describe, expect, it } from 'vitest';

import {
  inferPathFromBody,
  parseFenceOpener,
  parseSegments,
  type Segment,
} from './markdown.js';

const FENCE = '```';

function joinSeg(s: Segment): string {
  return s.kind === 'text' ? `T:${s.text}` : `C:${s.lang}|${s.path ?? '<null>'}|${s.code}`;
}

describe('parseSegments', () => {
  it('returns empty array for empty / non-string input', () => {
    expect(parseSegments('')).toEqual([]);
    expect(parseSegments(undefined as unknown as string)).toEqual([]);
  });

  it('returns single text segment when no fences present', () => {
    const r = parseSegments('hello world\nthis is plain text');
    expect(r).toHaveLength(1);
    expect(r[0]).toEqual({ kind: 'text', text: 'hello world\nthis is plain text' });
  });

  it('extracts a single fenced block with no surrounding text', () => {
    const buf = `${FENCE}typescript\nconst x = 1;\n${FENCE}`;
    const r = parseSegments(buf);
    expect(r).toHaveLength(1);
    expect(r[0]).toEqual({
      kind: 'code',
      lang: 'typescript',
      path: null,
      code: 'const x = 1;',
    });
  });

  it('extracts fence with lang + path (Continue/Cursor convention)', () => {
    const buf = `${FENCE}typescript src/foo.ts\nconst x = 1;\n${FENCE}`;
    const r = parseSegments(buf);
    expect(r[0]).toMatchObject({
      kind: 'code',
      lang: 'typescript',
      path: 'src/foo.ts',
      code: 'const x = 1;',
    });
  });

  it('preserves leading + trailing text + interleaves with code', () => {
    const buf =
      `Here's a fix:\n${FENCE}ts foo.ts\nconst y = 2;\n${FENCE}\nand here's another:\n${FENCE}css style.css\n.app { color: red }\n${FENCE}\nDone.`;
    const r = parseSegments(buf);
    expect(r.map(joinSeg)).toEqual([
      'T:Here\'s a fix:',
      'C:ts|foo.ts|const y = 2;',
      'T:and here\'s another:',
      'C:css|style.css|.app { color: red }',
      'T:Done.',
    ]);
  });

  it('falls back to first-line `// path:` when fence info has no path', () => {
    const buf = `${FENCE}typescript\n// path: src/api/foo.ts\nconst x = 1;\n${FENCE}`;
    const r = parseSegments(buf);
    expect(r[0]).toMatchObject({
      kind: 'code',
      lang: 'typescript',
      path: 'src/api/foo.ts',
    });
    expect((r[0] as { code: string }).code).toContain('// path:');
  });

  it('imbalanced fence (no closer) emits all bytes as text — no silent eat', () => {
    const buf = `intro\n${FENCE}typescript\nconst x = 1;\nstill going\nno close ever`;
    const r = parseSegments(buf);
    // Every byte round-trips into text segments — no code segment is
    // emitted for the unclosed fence.
    expect(r.every((s) => s.kind === 'text')).toBe(true);
    const allText = r.map((s) => (s as { text: string }).text).join('\n');
    expect(allText).toContain('intro');
    expect(allText).toContain(FENCE + 'typescript');
    expect(allText).toContain('const x = 1;');
    expect(allText).toContain('no close ever');
  });

  it('handles fence with no language tag', () => {
    const buf = `${FENCE}\nplain code\n${FENCE}`;
    const r = parseSegments(buf);
    expect(r[0]).toMatchObject({ kind: 'code', lang: '', path: null, code: 'plain code' });
  });

  it('multi-line code body preserved verbatim', () => {
    const code = 'line 1\nline 2\n  indented\nline 4';
    const buf = `${FENCE}js src/x.js\n${code}\n${FENCE}`;
    const r = parseSegments(buf);
    expect((r[0] as { code: string }).code).toBe(code);
  });
});

describe('parseFenceOpener', () => {
  it('returns null for non-fence lines', () => {
    expect(parseFenceOpener('hello')).toBe(null);
    expect(parseFenceOpener('``not enough')).toBe(null);
    expect(parseFenceOpener('````too many backticks')).toBe(null);
  });

  it('parses bare fence', () => {
    expect(parseFenceOpener(FENCE)).toEqual({ lang: '', path: null });
  });

  it('parses fence with lang only', () => {
    expect(parseFenceOpener(`${FENCE}typescript`)).toEqual({ lang: 'typescript', path: null });
  });

  it('parses fence with lang + path', () => {
    expect(parseFenceOpener(`${FENCE}ts src/foo.ts`)).toEqual({ lang: 'ts', path: 'src/foo.ts' });
  });

  it('accepts up to 3 leading spaces (CommonMark)', () => {
    expect(parseFenceOpener(`   ${FENCE}js`)).toEqual({ lang: 'js', path: null });
    expect(parseFenceOpener(`    ${FENCE}js`)).toBe(null); // 4 spaces = code block
  });
});

describe('inferPathFromBody', () => {
  it('extracts // path: comment (TS / JS / Java / Go / Rust style)', () => {
    expect(inferPathFromBody('// path: src/foo.ts\nconst x = 1;')).toBe('src/foo.ts');
  });

  it('extracts # path: comment (Python / shell / Ruby style)', () => {
    expect(inferPathFromBody('# path: scripts/setup.sh\necho hi')).toBe('scripts/setup.sh');
  });

  it('extracts /* path: */ block comment (C / CSS style)', () => {
    expect(inferPathFromBody('/* path: src/x.c */\nint main() {}')).toBe('src/x.c');
  });

  it('extracts <!-- path: --> HTML comment', () => {
    expect(inferPathFromBody('<!-- path: docs/README.md -->\n# Title')).toBe('docs/README.md');
  });

  it('is case-insensitive on the `path` keyword', () => {
    expect(inferPathFromBody('// PATH: src/foo.ts')).toBe('src/foo.ts');
    expect(inferPathFromBody('// Path: src/foo.ts')).toBe('src/foo.ts');
  });

  it('skips leading blank lines', () => {
    expect(inferPathFromBody('\n\n  \n// path: src/foo.ts\nconst x = 1;')).toBe('src/foo.ts');
  });

  it('returns null when first non-empty line is not a path comment', () => {
    expect(inferPathFromBody('const x = 1;')).toBe(null);
    expect(inferPathFromBody('// some other comment\n// path: src/foo.ts')).toBe(null);
  });

  it('returns null on empty / non-string input', () => {
    expect(inferPathFromBody('')).toBe(null);
    expect(inferPathFromBody(undefined as unknown as string)).toBe(null);
  });
});
