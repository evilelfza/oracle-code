/**
 * Phase 8 PR-B — path-safety unit tests (Sofia Q4 ACK 2026-04-30).
 *
 * Coverage matrix:
 *   - Rule 2 absolute paths: posix `/etc/passwd`, win `C:\…`, UNC.
 *   - Rule 3 traversal segments: `../foo`, `a/../../b`.
 *   - Rule 4 escape after normalize: `./../sibling`.
 *   - Rule 5 always-deny: `.git/config`, `node_modules/x`, `.env`,
 *     `.env.production`, `secret.pem`, `id.key`.
 *   - Rule 6 null bytes + control chars.
 *   - Rule 7 length cap at 260.
 *   - Happy paths: `src/foo.ts`, `nested/deep/file.md`, files at root.
 *   - Realpath gate via a hostile symlink in the resolved tree.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PATH_REJECT, checkPath } from './path-safety.js';

let workspace: string;
let outsideDir: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'oc-ws-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'oc-out-'));
});
afterEach(() => {
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(outsideDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('checkPath — happy paths', () => {
  it('accepts a simple relpath under the workspace root', () => {
    const r = checkPath('src/foo.ts', workspace);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.relPath).toBe('src/foo.ts');
      expect(r.absPath.startsWith(workspace)).toBe(true);
    }
  });

  it('accepts a deeply-nested relpath', () => {
    const r = checkPath('a/b/c/d/e/f.txt', workspace);
    expect(r.ok).toBe(true);
  });

  it('accepts a file at the workspace root', () => {
    const r = checkPath('README.md', workspace);
    expect(r.ok).toBe(true);
  });

  it('normalises ./ segments', () => {
    const r = checkPath('./src/foo.ts', workspace);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.relPath).toBe('src/foo.ts');
  });
});

describe('checkPath — Rule 2 absolute paths', () => {
  it('rejects POSIX absolute path', () => {
    const r = checkPath('/etc/passwd', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.ABSOLUTE);
  });

  it('rejects Windows drive-letter path', () => {
    const r = checkPath('C:\\Windows\\System32', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.ABSOLUTE);
  });

  it('rejects UNC path', () => {
    const r = checkPath('\\\\server\\share\\file.txt', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.ABSOLUTE);
  });
});

describe('checkPath — Rule 3 traversal', () => {
  it('rejects `..` at the start', () => {
    const r = checkPath('../foo.ts', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.TRAVERSAL);
  });

  it('rejects `..` mid-path', () => {
    const r = checkPath('a/../../b.ts', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.TRAVERSAL);
  });

  it('rejects `..` at the end', () => {
    const r = checkPath('a/b/..', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.TRAVERSAL);
  });

  it('rejects backslash-separated traversal', () => {
    const r = checkPath('a\\..\\..\\b.ts', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.TRAVERSAL);
  });
});

describe('checkPath — Rule 5 always-deny list', () => {
  it('rejects .git/* paths', () => {
    expect(checkPath('.git/config', workspace).ok).toBe(false);
    expect(checkPath('.git/HEAD', workspace).ok).toBe(false);
  });

  it('rejects node_modules/* paths', () => {
    expect(checkPath('node_modules/foo/index.js', workspace).ok).toBe(false);
  });

  it('rejects .env and .env.* files', () => {
    expect(checkPath('.env', workspace).ok).toBe(false);
    expect(checkPath('.env.local', workspace).ok).toBe(false);
    expect(checkPath('.env.production', workspace).ok).toBe(false);
  });

  it('rejects *.pem files anywhere in the tree', () => {
    expect(checkPath('secret.pem', workspace).ok).toBe(false);
    expect(checkPath('certs/server.pem', workspace).ok).toBe(false);
    expect(checkPath('CERTS/SERVER.PEM', workspace).ok).toBe(false);
  });

  it('rejects *.key files anywhere in the tree', () => {
    expect(checkPath('id.key', workspace).ok).toBe(false);
    expect(checkPath('keys/private.key', workspace).ok).toBe(false);
  });

  it('does NOT over-match — a normal file with .env in name passes', () => {
    expect(checkPath('docs/setup-env.md', workspace).ok).toBe(true);
    expect(checkPath('environment.ts', workspace).ok).toBe(true);
  });
});

describe('checkPath — Rule 6 null bytes + control chars', () => {
  it('rejects null bytes', () => {
    const r = checkPath('foo\0bar.ts', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.NULL_BYTE);
  });

  it('rejects control characters (LF / CR / TAB / DEL)', () => {
    expect(checkPath('foo\nbar.ts', workspace).ok).toBe(false);
    expect(checkPath('foo\rbar.ts', workspace).ok).toBe(false);
    expect(checkPath('foo\tbar.ts', workspace).ok).toBe(false);
    expect(checkPath('foo\x7Fbar.ts', workspace).ok).toBe(false);
  });
});

describe('checkPath — Rule 7 length cap', () => {
  it('accepts a path at exactly 260 chars', () => {
    const path = 'a/' + 'x'.repeat(258);
    expect(path.length).toBe(260);
    expect(checkPath(path, workspace).ok).toBe(true);
  });

  it('rejects a path > 260 chars', () => {
    const path = 'a/' + 'x'.repeat(259);
    expect(path.length).toBe(261);
    const r = checkPath(path, workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.TOO_LONG);
  });
});

describe('checkPath — input validation', () => {
  it('rejects empty', () => {
    const r = checkPath('', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.EMPTY);
  });

  it('rejects non-string', () => {
    const r1 = checkPath(undefined, workspace);
    const r2 = checkPath(123 as unknown as string, workspace);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe(PATH_REJECT.NOT_STRING);
  });
});

describe('checkPath — Rule 4 realpath escape (symlink trap)', () => {
  it('rejects a path that lands inside a symlink pointing outside the workspace', () => {
    // Set up: workspace/outside-link → outsideDir
    // Then attempt to write workspace/outside-link/secret.txt — the
    // realpath of the parent escapes the workspace root.
    const linkPath = join(workspace, 'outside-link');
    try {
      symlinkSync(outsideDir, linkPath, 'dir');
    } catch {
      // Symlink may not be available on some Windows CI configs;
      // skip the assertion on that platform.
      return;
    }
    // Pre-create the parent so realpath has something to follow.
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, '.placeholder'), '');

    const r = checkPath('outside-link/secret.txt', workspace);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(PATH_REJECT.REALPATH_ESCAPE);
  });
});
