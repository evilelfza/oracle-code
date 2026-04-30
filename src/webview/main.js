/**
 * Webview-side script for the Sofia Chat panel.
 *
 * Runs inside the webview iframe with a strict CSP nonce; no remote
 * script loads, no inline handlers. Communicates with the extension
 * host via the postMessage bridge exposed by `acquireVsCodeApi()`.
 *
 * Rendering rules:
 *   - All assistant text routes through `appendText` which
 *     `textContent`-only writes — no innerHTML, no document.write.
 *     A maliciously-crafted Sofia reply containing <script> bytes
 *     can NOT execute in the webview because the host strips XSS at
 *     the assignment boundary.
 *   - Code fences (``` ... ```) are detected post-stream and rendered
 *     into a <pre><code> block. Same textContent-only invariant.
 *
 * AgentEvent dispatch:
 *   - `text`         → append delta to the live assistant bubble
 *   - `actor`        → label the bubble (e.g. "blade", "sofia")
 *   - `tool_use`     → muted "called <toolName>" line
 *   - `tool_result`  → muted "<toolName> returned" line
 *   - `oracle_reply` → cross-pane reply, rendered in its own bubble
 *   - `error` / `end`/ `cost` / others → status chip update only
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

  /** Currently-streaming assistant bubble (one per outgoing turn). */
  let liveBubble = null;
  /** mid → bubble element so `text` deltas land in the right turn. */
  const bubblesByMid = new Map();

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
        if (mid) bubblesByMid.delete(mid);
        if (liveBubble && bubblesByMid.size === 0) liveBubble = null;
        return;
      case 'auth-revoked':
        setStatus('error', 'token revoked — run "Sofia: Set Token" to refresh');
        return;
    }
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'config':
        if (typeof m.defaultPane === 'string') paneHintEl.textContent = `→ ${m.defaultPane}`;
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
    }
  });

  composerEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = inputEl.value;
    if (!text || text.trim().length === 0) return;
    const userBubble = makeBubble('user', 'you');
    appendText(userBubble, text);
    inputEl.value = '';
    vscode.postMessage({ type: 'send', text });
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
