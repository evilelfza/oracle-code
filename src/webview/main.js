/**
 * Webview-side script for the Sofia Chat panel.
 *
 * Runs inside the webview iframe with a strict CSP nonce; no remote
 * script loads, no inline handlers. Communicates with the extension
 * host via the postMessage bridge exposed by `acquireVsCodeApi()`.
 *
 * Rendering rules:
 *   - All assistant text routes through `textContent` writes — no
 *     innerHTML, no document.write. A maliciously-crafted Sofia
 *     reply containing <script> bytes can NOT execute in the webview
 *     because the host strips XSS at the assignment boundary.
 *   - Code fences (``` ... ```) are kept as raw text WHILE STREAMING
 *     so the user sees progress, then re-rendered on the turn's
 *     `end` event into structured `<pre><code>` blocks each with an
 *     Apply button. Same textContent-only invariant for all bytes.
 *
 * Apply flow (Phase 8 PR-B):
 *   - On `end`, re-parse the buffered raw text per mid via
 *     `parseSegmentsLite` (mirror of markdown.ts; kept in the webview
 *     so it doesn't need a postMessage round-trip).
 *   - Replace the bubble body with text segments + code blocks.
 *   - Each code block has an Apply button that posts
 *     `{ type: 'apply', mid, blockIndex, lang, path, code }` to the
 *     extension host. The extension host runs the path-safety + trust
 *     + diff-preview pipeline and applies via `vscode.WorkspaceEdit`.
 *
 * AgentEvent dispatch:
 *   - `text`         → append delta to live bubble + buffer raw
 *   - `actor`        → label the bubble (e.g. "blade", "sofia")
 *   - `tool_use`     → muted "called <toolName>" line
 *   - `tool_result`  → muted "<toolName> returned" line
 *   - `oracle_reply` → cross-pane reply, rendered in its own bubble
 *   - `end`          → re-parse buffered text + render structured
 *   - `error` / `cost` / others → status chip update only
 */

(function () {
  'use strict';
  const vscode = acquireVsCodeApi();

  const messagesEl = document.getElementById('messages');
  const inputEl = document.getElementById('input');
  const composerEl = document.getElementById('composer');
  const sendBtn = document.getElementById('sendBtn');
  const cancelBtn = document.getElementById('cancelBtn');
  const statusEl = document.getElementById('status');
  const paneHintEl = document.getElementById('paneHint');
  const attachToggleEl = document.getElementById('attachToggle');
  const attachToggleLabelEl = attachToggleEl
    ? attachToggleEl.querySelector('.attach-toggle-label')
    : null;

  /** Currently-streaming assistant bubble (one per outgoing turn). */
  let liveBubble = null;
  /** mid → bubble element so `text` deltas land in the right turn. */
  const bubblesByMid = new Map();
  /** mid → raw text buffer accumulated during streaming. Re-parsed on
   *  `end` to extract fenced code blocks for the Apply button. */
  const bufferByMid = new Map();
  /** mid → applied flag per blockIndex so the user can't double-apply. */
  const appliedByMid = new Map();
  /** Workspace-trust state mirrored from the extension host. The
   *  Apply button is hidden until trust is granted (Warden I-1
   *  2026-04-30 — defense-in-depth: the extension-host gate in
   *  apply-handler.ts is still authoritative, this just removes the
   *  dead button so the user clicks "Manage Workspace Trust" instead
   *  of an Apply that's going to be refused). Default false until
   *  the first `config` message lands. */
  let workspaceTrusted = false;
  /** Header element → { mid, blockIndex, seg } so revealApplyButtons
   *  can swap a trust-required hint into a real Apply button mid-
   *  session when the user grants trust. WeakMap so detached cards
   *  don't pin memory. */
  const headerMeta = new WeakMap();
  /** Workspace-context auto-attach state (Phase 8 PR-C). Sticky
   *  toggle, default OFF per Sofia Q1 ACK 2026-04-30. Persisted via
   *  vscode.setState so a webview reload restores the user's choice
   *  for the panel lifetime. */
  let attachContext = false;
  try {
    const persisted = vscode.getState();
    if (persisted && typeof persisted.attachContext === 'boolean') {
      attachContext = persisted.attachContext;
    }
  } catch { /* getState may not be available in older hosts */ }

  function setStatus(kind, message) {
    statusEl.dataset.kind = kind;
    statusEl.textContent = message || kind;
    cancelBtn.hidden = kind !== 'sending' && kind !== 'streaming';
    sendBtn.disabled = kind === 'sending' || kind === 'streaming';
  }

  function makeBubble(role, label) {
    const el = document.createElement('article');
    el.className = `bubble bubble-${role}`;
    if (label) {
      const lab = document.createElement('span');
      lab.className = 'bubble-label';
      lab.textContent = label;
      el.appendChild(lab);
    }
    const body = document.createElement('div');
    body.className = 'bubble-body';
    el.appendChild(body);
    messagesEl.appendChild(el);
    el.scrollIntoView({ block: 'end', behavior: 'smooth' });
    return el;
  }

  function appendText(bubble, text) {
    const body = bubble.querySelector('.bubble-body');
    // Append to the trailing text node when present so consecutive
    // deltas don't fragment into hundreds of nodes. textContent-only
    // assignment — no HTML interpretation.
    const last = body.lastChild;
    if (last && last.nodeType === Node.TEXT_NODE) {
      last.appendData(text);
    } else {
      body.appendChild(document.createTextNode(text));
    }
  }

  function appendMutedLine(text) {
    const el = document.createElement('div');
    el.className = 'muted-line';
    el.textContent = text;
    messagesEl.appendChild(el);
    el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }

  function handleAgentEvent(event, payload) {
    const mid = payload && typeof payload.mid === 'string' ? payload.mid : '';
    switch (event) {
      case 'init':
        // Open a fresh assistant bubble for this turn.
        liveBubble = makeBubble('assistant', 'Sofia');
        if (mid) bubblesByMid.set(mid, liveBubble);
        return;
      case 'actor':
        if (typeof payload.actor === 'string') {
          const target = (mid && bubblesByMid.get(mid)) || liveBubble;
          if (target) {
            const lab = target.querySelector('.bubble-label');
            if (lab) lab.textContent = payload.actor;
          }
        }
        return;
      case 'text': {
        if (typeof payload.delta !== 'string') return;
        const target = (mid && bubblesByMid.get(mid)) || liveBubble || makeBubble('assistant', 'Sofia');
        liveBubble = target;
        if (mid && !bubblesByMid.has(mid)) bubblesByMid.set(mid, target);
        appendText(target, payload.delta);
        if (mid) {
          const prev = bufferByMid.get(mid) || '';
          bufferByMid.set(mid, prev + payload.delta);
        }
        return;
      }
      case 'tool_use':
        if (typeof payload.name === 'string') appendMutedLine(`called ${payload.name}`);
        return;
      case 'tool_result':
        if (typeof payload.preview === 'string') {
          appendMutedLine(payload.isError ? `tool error: ${payload.preview}` : `tool returned: ${payload.preview}`);
        }
        return;
      case 'oracle_reply': {
        const fromOracle = typeof payload.fromOracle === 'string' ? payload.fromOracle : 'oracle';
        const text = typeof payload.text === 'string' ? payload.text : '';
        const bubble = makeBubble('oracle', fromOracle);
        appendText(bubble, text);
        return;
      }
      case 'cost':
        // Quiet — no UI noise on cost events.
        return;
      case 'error':
        if (typeof payload.message === 'string') {
          setStatus('error', payload.message);
        }
        return;
      case 'end':
        if (mid) {
          // Re-parse the buffered text into structured segments and
          // replace the bubble body. If no fenced blocks were found,
          // we leave the live-streamed plain-text rendering alone
          // (no visual flicker).
          const buf = bufferByMid.get(mid) || '';
          const segments = parseSegmentsLite(buf);
          const hasCode = segments.some((s) => s.kind === 'code');
          const bubble = bubblesByMid.get(mid);
          if (hasCode && bubble) {
            renderStructured(bubble, segments, mid);
          }
          bubblesByMid.delete(mid);
          bufferByMid.delete(mid);
        }
        if (liveBubble && bubblesByMid.size === 0) liveBubble = null;
        return;
      case 'auth-revoked':
        setStatus('error', 'token revoked — run "Sofia: Set Token" to refresh');
        return;
    }
  }

  // --- Apply pipeline (Phase 8 PR-B) ---------------------------------

  /** Mirror of markdown.ts parseSegments — pure, lives in the webview
   *  so we don't need a round-trip to the extension host for parsing.
   *  Imbalanced fences fall through as text (no silent eating). */
  function parseSegmentsLite(buffer) {
    if (typeof buffer !== 'string' || buffer.length === 0) return [];
    const segments = [];
    const lines = buffer.split('\n');
    let i = 0;
    let pendingText = [];
    function flushText() {
      if (pendingText.length === 0) return;
      const joined = pendingText.join('\n');
      if (joined.length > 0 || segments.length > 0) {
        segments.push({ kind: 'text', text: joined });
      }
      pendingText = [];
    }
    while (i < lines.length) {
      const line = lines[i];
      const fence = matchFenceOpener(line);
      if (fence) {
        const bodyLines = [];
        let j = i + 1;
        let closed = false;
        while (j < lines.length) {
          if (/^[ ]{0,3}```[ \t]*$/.test(lines[j])) { closed = true; break; }
          bodyLines.push(lines[j]);
          j++;
        }
        if (!closed) {
          pendingText.push(line);
          for (let k = i + 1; k < lines.length; k++) pendingText.push(lines[k]);
          i = lines.length;
          continue;
        }
        flushText();
        const code = bodyLines.join('\n');
        segments.push({
          kind: 'code',
          lang: fence.lang,
          path: fence.path || inferPathFromBodyLite(code),
          code,
        });
        i = j + 1;
        continue;
      }
      pendingText.push(line);
      i++;
    }
    flushText();
    return segments;
  }

  function matchFenceOpener(line) {
    const m = /^[ ]{0,3}```([^`]*)$/.exec(line);
    if (!m) return null;
    const info = m[1].trim();
    if (info.length === 0) return { lang: '', path: null };
    const ws = info.search(/\s/);
    if (ws < 0) return { lang: info, path: null };
    return { lang: info.slice(0, ws), path: info.slice(ws + 1).trim() || null };
  }

  function inferPathFromBodyLite(code) {
    const firstLine = code.split('\n').find((l) => l.trim().length > 0);
    if (!firstLine) return null;
    const stripped = firstLine
      .replace(/^\s*(\/\/|#|<!--|\/\*)\s*/, '')
      .replace(/\s*(\*\/|-->)\s*$/, '')
      .trim();
    const m = /^path:\s*([^\s].*?)\s*$/i.exec(stripped);
    return m ? m[1] : null;
  }

  /** Replace bubble body with text segments + per-block code+Apply. */
  function renderStructured(bubble, segments, mid) {
    const body = bubble.querySelector('.bubble-body');
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    let codeIdx = 0;
    for (const seg of segments) {
      if (seg.kind === 'text') {
        if (seg.text.length > 0) {
          const p = document.createElement('div');
          p.className = 'segment-text';
          p.textContent = seg.text;
          body.appendChild(p);
        }
      } else {
        const card = document.createElement('div');
        card.className = 'code-card';
        const header = document.createElement('div');
        header.className = 'code-header';
        const lang = document.createElement('span');
        lang.className = 'code-lang';
        lang.textContent = seg.lang || 'code';
        header.appendChild(lang);
        if (seg.path) {
          const path = document.createElement('span');
          path.className = 'code-path';
          path.textContent = seg.path;
          header.appendChild(path);
        } else {
          const path = document.createElement('span');
          path.className = 'code-path code-path-pick';
          path.textContent = '(pick file…)';
          header.appendChild(path);
        }
        const blockIndex = codeIdx++;
        headerMeta.set(header, { mid, blockIndex, seg });
        header.appendChild(makeApplyControl(header, mid, blockIndex, seg));
        card.appendChild(header);
        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        codeEl.textContent = seg.code;
        pre.appendChild(codeEl);
        card.appendChild(pre);
        body.appendChild(card);
      }
    }
  }

  /** Build the per-block control: real Apply button if trusted, a
   *  muted "trust required" hint otherwise. Encapsulated so trust-
   *  grant mid-session can rebuild the control without rerunning the
   *  parser. */
  function makeApplyControl(header, mid, blockIndex, seg) {
    if (workspaceTrusted) {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'code-apply';
      applyBtn.textContent = 'Apply';
      applyBtn.dataset.mid = mid;
      applyBtn.dataset.blockIndex = String(blockIndex);
      applyBtn.addEventListener('click', () => {
        if (isApplied(mid, blockIndex)) return;
        applyBtn.disabled = true;
        applyBtn.textContent = 'Applying…';
        vscode.postMessage({
          type: 'apply',
          mid,
          blockIndex,
          lang: seg.lang,
          path: seg.path,
          code: seg.code,
        });
      });
      return applyBtn;
    }
    // Untrusted workspace: muted hint pointing the user at "Manage
    // Workspace Trust". Marker class `code-apply-trust-required`
    // keeps the regression grep cheap.
    const hint = document.createElement('span');
    hint.className = 'code-apply-trust-required';
    hint.textContent = 'trust required';
    hint.title = 'Apply is disabled in untrusted workspaces — use "Manage Workspace Trust"';
    hint.dataset.mid = mid;
    hint.dataset.blockIndex = String(blockIndex);
    return hint;
  }

  /** Trust granted mid-session — swap every hint in the DOM into a
   *  real Apply button so the user doesn't have to refresh. */
  function revealApplyButtons() {
    const hints = document.querySelectorAll('.code-apply-trust-required');
    hints.forEach((hint) => {
      const header = hint.parentElement;
      if (!header) return;
      const meta = headerMeta.get(header);
      if (!meta) return;
      const ctrl = makeApplyControl(header, meta.mid, meta.blockIndex, meta.seg);
      header.replaceChild(ctrl, hint);
    });
  }

  function isApplied(mid, blockIndex) {
    const set = appliedByMid.get(mid);
    return !!(set && set.has(blockIndex));
  }
  function markApplied(mid, blockIndex) {
    let set = appliedByMid.get(mid);
    if (!set) { set = new Set(); appliedByMid.set(mid, set); }
    set.add(blockIndex);
  }

  function handleApplyResult(result) {
    const { mid, blockIndex, ok, reason, relPath } = result || {};
    if (typeof mid !== 'string' || typeof blockIndex !== 'number') return;
    const btn = document.querySelector(
      `button.code-apply[data-mid="${cssEscape(mid)}"][data-block-index="${blockIndex}"]`,
    );
    if (!btn) return;
    if (ok) {
      markApplied(mid, blockIndex);
      btn.disabled = true;
      btn.textContent = `Applied${relPath ? ' → ' + relPath : ''}`;
      btn.classList.add('code-apply-ok');
    } else {
      btn.disabled = false;
      btn.textContent = 'Apply';
      btn.classList.add('code-apply-err');
      btn.title = `failed: ${reason || 'unknown'}`;
    }
  }

  // --- Workspace-context attach (Phase 8 PR-C) -----------------------

  function setAttachContext(next) {
    attachContext = !!next;
    if (attachToggleEl) {
      attachToggleEl.dataset.state = attachContext ? 'on' : 'off';
      attachToggleEl.setAttribute('aria-pressed', String(attachContext));
    }
    if (attachToggleLabelEl) {
      attachToggleLabelEl.textContent = attachContext ? 'Attach context: ON' : 'Attach context: OFF';
    }
    try { vscode.setState({ attachContext }); } catch { /* ignore */ }
  }

  /** Render a one-line muted notice describing the context-attach
   *  outcome. Lands beside the just-sent user bubble so the result is
   *  visible immediately, not buried after the assistant reply. */
  function handleContextResult(m) {
    if (!m || typeof m !== 'object') return;
    if (m.ok) {
      const mode = typeof m.mode === 'string' ? m.mode : 'context';
      const path = typeof m.relPath === 'string' ? m.relPath : '?';
      const range = typeof m.lineRange === 'string' && m.lineRange ? `:${m.lineRange}` : '';
      const truncatedHint = m.truncated
        ? ` (truncated ${m.attachedLen}/${m.originalLen} B)`
        : (typeof m.attachedLen === 'number' ? ` (${m.attachedLen} B)` : '');
      appendMutedLine(`context attached: ${mode} ${path}${range}${truncatedHint}`);
      // Truncation warning — flash chip yellow so the user sees the
      // cap was hit even if they don't read the muted line.
      if (m.truncated && attachToggleEl) {
        attachToggleEl.dataset.state = 'warn';
        setTimeout(() => {
          if (attachToggleEl) attachToggleEl.dataset.state = attachContext ? 'on' : 'off';
        }, 4000);
      }
    } else {
      const reason = typeof m.reason === 'string' ? m.reason : 'unknown';
      appendMutedLine(`context not attached: ${reason}`);
    }
  }

  if (attachToggleEl) {
    attachToggleEl.addEventListener('click', () => setAttachContext(!attachContext));
    setAttachContext(attachContext); // sync DOM with restored state
  }

  function cssEscape(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/"/g, '\\"');
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'config':
        if (typeof m.defaultPane === 'string') paneHintEl.textContent = `→ ${m.defaultPane}`;
        if (typeof m.trusted === 'boolean') workspaceTrusted = m.trusted;
        return;
      case 'trust':
        if (typeof m.trusted === 'boolean') {
          workspaceTrusted = m.trusted;
          // Re-render any already-displayed code blocks so the Apply
          // button appears mid-session when the user grants trust.
          // Cheap-and-correct approach: swap the trust-required hints
          // into Apply buttons in place.
          if (workspaceTrusted) revealApplyButtons();
        }
        return;
      case 'tokenMissing':
        setStatus('error', 'no token — run "Sofia: Set Token"');
        return;
      case 'status':
        setStatus(m.kind || 'idle', m.message);
        return;
      case 'agentEvent':
        handleAgentEvent(m.event, m.payload || {});
        return;
      case 'applyResult':
        handleApplyResult(m);
        return;
      case 'contextResult':
        handleContextResult(m);
        return;
    }
  });

  composerEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = inputEl.value;
    if (!text || text.trim().length === 0) return;
    const userBubble = makeBubble('user', 'you');
    appendText(userBubble, text);
    inputEl.value = '';
    vscode.postMessage({ type: 'send', text, attachContext });
  });

  cancelBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'cancel' });
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      composerEl.requestSubmit();
    }
  });

  setStatus('idle');
  vscode.postMessage({ type: 'ready' });
})();
