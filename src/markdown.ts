/**
 * Pure markdown extractor — fenced code blocks only.
 *
 * V1 scope per Sofia Q1 ACK 2026-04-30: PR-B's goal is files-on-disk,
 * not rich markdown rendering. The only structure we ACT on is the
 * triple-backtick fenced code block. Bold / italic / lists / headings
 * stay as raw markdown bytes in the chat bubble until a future polish
 * PR ships markdown-it (or similar).
 *
 * The exported `parseSegments` walks an assistant-text buffer and
 * returns an alternating list of text + code segments. Each code
 * segment carries the inferred file path (when present) so the
 * webview can attach an Apply button per block.
 *
 * Path inference precedence per Sofia Q2 ACK:
 *   (a) fence info string after the language —
 *       triple-backtick<lang> <path>
 *   (c) first non-empty line of the code body — a `//` or `#` or
 *       block-comment line of the form `path: <path>` or just the
 *       bare relpath when the file's own header convention puts the
 *       path on the first line (e.g. C/C++ files often start with
 *       `// src/foo.c`).
 *   When neither matches, `path` is `null` — the webview shows an
 *       Apply button that opens a file picker so the user can target
 *       the block manually.
 *
 * Note this module performs NO path-safety validation — that lives
 * in path-safety.ts and runs at the apply boundary, not at parse
 * time. A malicious path inferred here is harmless until the apply
 * handler tries to act on it.
 */

export type CodeSegment = {
  kind: 'code';
  /** Language tag from the fence info string (typescript, html, …). */
  lang: string;
  /** Relative path inferred from fence or first-line comment, or null
   *  when the user must pick a target via the file picker. */
  path: string | null;
  /** Raw code body without the surrounding fence lines. */
  code: string;
};

export type TextSegment = {
  kind: 'text';
  text: string;
};

export type Segment = TextSegment | CodeSegment;

/**
 * Walk a buffer and return its segments in order. Imbalanced fences
 * (a triple-backtick that opens but never closes) are returned as a
 * trailing text segment containing the raw bytes — we never silently
 * eat user content.
 */
export function parseSegments(buffer: string): Segment[] {
  if (typeof buffer !== 'string' || buffer.length === 0) return [];

  const segments: Segment[] = [];
  // Tokenize by lines for fence detection; the fence opener / closer
  // must be on its own line (CommonMark-aligned). Inline triple-
  // backticks inside a paragraph aren't fences.
  const lines = buffer.split('\n');
  let i = 0;
  let pendingText: string[] = [];

  function flushPendingText() {
    if (pendingText.length === 0) return;
    const joined = pendingText.join('\n');
    if (joined.length > 0 || segments.length > 0) {
      segments.push({ kind: 'text', text: joined });
    }
    pendingText = [];
  }

  while (i < lines.length) {
    const line = lines[i];
    const fence = parseFenceOpener(line);
    if (fence) {
      // Collect body until closing fence.
      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (isFenceCloser(lines[j])) {
          closed = true;
          break;
        }
        bodyLines.push(lines[j]);
        j++;
      }
      if (!closed) {
        // Imbalanced — emit the rest of the buffer as text. Do not
        // open a code segment that lacks a closer.
        pendingText.push(line);
        for (let k = i + 1; k < lines.length; k++) pendingText.push(lines[k]);
        i = lines.length;
        continue;
      }
      flushPendingText();
      const code = bodyLines.join('\n');
      const inferredPath = fence.path ?? inferPathFromBody(code);
      segments.push({
        kind: 'code',
        lang: fence.lang,
        path: inferredPath,
        code,
      });
      i = j + 1;
      continue;
    }
    pendingText.push(line);
    i++;
  }
  flushPendingText();
  return segments;
}

/**
 * Recognise a fence opener and split the info string. Accepts an
 * arbitrary lang token followed by an optional space-separated path.
 * Returns null when the line isn't a fence opener.
 *
 * Lines like ` ``` ` or ` ```typescript src/foo.ts ` open; lines like
 * `not a fence` don't.
 */
export function parseFenceOpener(line: string): { lang: string; path: string | null } | null {
  if (typeof line !== 'string') return null;
  // CommonMark allows up to 3 leading spaces before a fence; we
  // accept the same.
  const m = /^[ ]{0,3}```([^`]*)$/.exec(line);
  if (!m) return null;
  const info = m[1].trim();
  if (info.length === 0) return { lang: '', path: null };
  // First whitespace-separated token = language, remainder = path.
  const ws = info.search(/\s/);
  if (ws < 0) return { lang: info, path: null };
  return {
    lang: info.slice(0, ws),
    path: info.slice(ws + 1).trim() || null,
  };
}

function isFenceCloser(line: string): boolean {
  return typeof line === 'string' && /^[ ]{0,3}```[ \t]*$/.test(line);
}

/**
 * Walk the code body's first non-empty line and try to extract a
 * `path:` annotation. Recognised forms (case-insensitive on `path`):
 *
 *   // path: src/foo.ts
 *   # path: scripts/setup.sh
 *   /* path: include/foo.h * /
 *   <!-- path: docs/README.md -->
 *
 * Returns null when the convention isn't matched. Pure — a malicious
 * path here is harmless until path-safety.ts inspects it.
 */
export function inferPathFromBody(code: string): string | null {
  if (typeof code !== 'string' || code.length === 0) return null;
  const firstLine = code.split('\n').find((l) => l.trim().length > 0);
  if (!firstLine) return null;
  // Strip common comment prefixes / suffixes before regex.
  const stripped = firstLine
    .replace(/^\s*(\/\/|#|<!--|\/\*)\s*/, '')
    .replace(/\s*(\*\/|-->)\s*$/, '')
    .trim();
  const m = /^path:\s*([^\s].*?)\s*$/i.exec(stripped);
  if (!m) return null;
  return m[1];
}
