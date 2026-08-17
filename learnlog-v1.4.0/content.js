/* ============================================================
   LearnLog — content.js  v1.4.0  (isolated world)

   Responsibilities:
     - Inject the MAIN-world network interceptor (inject.js) and relay
       its messages.
     - Per-chat consent + topic + context binding: nothing is logged for
       a conversation until the participant answers "log this chat?" and
       (if yes) picks a topic and a learning context. Managed via a
       shadow-DOM widget (robust against host-site redesigns) driven from
       the background worker.
     - Completeness reconciliation: stream vs conv_fetch (history) vs DOM.
       Longest cleanly-terminated copy wins; nothing dropped. Turns are
       keyed on (conversation_id, role, normalized-text) so the three
       sources dedupe and supersede correctly.
     - Behavioural signals (Tier 1/2): reading/composition time, edits,
       copy-from-AI, idle, focus, regenerate/edit.
     - Scroll-back-to-turn via IntersectionObserver.
     - Attachment permission prompts (per upload).

   Inherited fixes (kept): BUG-5 stable Claude testid selectors;
   BUG-6 tightened input selectors; BUG-7 copy-from-AI heuristic.
   ============================================================ */
(() => {
  "use strict";
  if (window.__learnlog_140__) return;
  window.__learnlog_140__ = true;
  console.log("[LL-content] v1.4.0 on", location.hostname);

  const CAPTURE_TIER3 = false;

  // ---------------- platform ----------------
  const host = location.hostname;
  const PLATFORM =
    host.includes("chatgpt.com") || host.includes("openai.com") ? "chatgpt" :
    host.includes("claude.ai") ? "claude" :
    host.includes("gemini.google.com") ? "gemini" : null;
  if (!PLATFORM) return;

  const CONV = {
    chatgpt: () => idFrom(location.pathname, /\/c\/([\w-]+)/),
    claude:  () => idFrom(location.pathname, /\/chat\/([\w-]+)/),
    gemini:  () => idFrom(location.pathname, /\/app\/([\w-]+)/),
  }[PLATFORM];

  // BUG-5 / BUG-6 selectors
  const DOM = {
    chatgpt: {
      sel: '[data-message-author-role]',
      role: (n) => {
        const r = n.getAttribute("data-message-author-role");
        return r === "user" ? "learner" : r === "assistant" ? "ai" : null;
      },
      input: () => document.querySelector('#prompt-textarea'),
      msgNodes: () => document.querySelectorAll('[data-message-author-role]'),
    },
    claude: {
      sel: '[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message',
      role: (n) => {
        const t = n.getAttribute("data-testid") || "";
        if (t === "user-message") return "learner";
        if (t === "assistant-message") return "ai";
        if (n.classList.contains("font-claude-message")) return "ai";
        return null;
      },
      input: () => document.querySelector('[contenteditable="true"].ProseMirror'),
      msgNodes: () => document.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message'),
    },
    gemini: {
      sel: 'user-query, model-response',
      role: (n) => {
        const t = n.tagName.toLowerCase();
        if (t === "user-query") return "learner";
        if (t === "model-response") return "ai";
        return null;
      },
      input: () => document.querySelector('.ql-editor[contenteditable="true"]'),
      msgNodes: () => document.querySelectorAll('user-query, model-response'),
    },
  }[PLATFORM];

  // Gemini exposes the active model in its UI rather than in the stream.
  // Read it from the model-selector text; harmless no-op on other platforms.
  function uiModelHint() {
    if (PLATFORM !== "gemini") return null;
    try {
      const sels = [
        '[data-test-id="bard-mode-menu-button"]',
        'button[aria-label*="model" i]',
        '.gds-mode-switch-button',
      ];
      for (const s of sels) {
        const el = document.querySelector(s);
        const t = el && (el.innerText || el.textContent || "").trim();
        if (t) {
          const m = t.match(/gemini[\s-]?[0-9.]+[a-z-]*(?:\s?(?:pro|flash|ultra|nano))?/i);
          if (m) return m[0].toLowerCase().replace(/\s+/g, "-");
          if (t.length < 40) return t.toLowerCase().replace(/\s+/g, "-");
        }
      }
    } catch (e) {}
    return null;
  }

  // ---------------- small utils ----------------
  function idFrom(p, re) { const m = p.match(re); return m ? m[1] : "root"; }
  function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0; return Math.abs(h).toString(36); }
  function cleanText(raw) {
    if (!raw) return "";
    let t = raw.trim();
    t = t.replace(/^You said\s*/i, "")
         .replace(/^Gemini said\s*/i, "")
         .replace(/^ChatGPT said:?\s*/i, "")
         .replace(/^Searching the web\s*/i, "");
    return t.trim();
  }
  function nodeText(n) { return cleanText(n.innerText || n.textContent || ""); }
  function scrub(t) {
    return t ? t
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[EMAIL]")
      .replace(/\b(?:\+?\d[\s-]?){10,}\b/g, "[NUMBER]")
      : t;
  }
  // normalized key for reconciliation: whole-text hash (not truncated),
  // whitespace-collapsed so trivial rendering differences still match.
  function normKey(role, text) {
    const norm = (text || "").replace(/\s+/g, " ").trim();
    return role + ":" + hash(norm) + ":" + norm.length;
  }

  const sessionId = getStableSessionId();
  function getStableSessionId() {
    // Stable within a page context; background persists the durable one.
    try {
      const k = "__ll_sid_" + PLATFORM;
      let v = sessionStorage.getItem(k);
      if (!v) {
        v = (crypto.randomUUID ? crypto.randomUUID() : "s-" + Date.now() + "-" + hash(navigator.userAgent));
        sessionStorage.setItem(k, v);
      }
      return v;
    } catch (e) {
      return (crypto.randomUUID ? crypto.randomUUID() : "s-" + Date.now());
    }
  }

  // ---------------- runtime state ----------------
  let consentGiven = false;      // global study consent (login + consent)
  let paused = false;
  let loggedIn = false;

  // per-conversation logging decision, resolved from background:
  //   { decided, log, topic_id, topic_label, context }
  // `context` is the learning situation the participant selected alongside
  // the topic (tutorial / self_study / lab / lecture). It is chosen once per
  // conversation and stamped on every row that conversation produces.
  let convDecision = { decided: false, log: false, topic_id: null, topic_label: null, context: null };
  let askingConsent = false;     // guard against duplicate prompts
  let consentDismissed = false;  // widget was dismissed without deciding (re-ask)
  let lastConsentAskAt = 0;      // rate-limit re-asks

  // timing / behavioural
  let lastAIComplete = null, firstKeystrokeAt = null, editCount = 0, pasteIntoInput = 0;
  let lastActivityAt = Date.now(), blurStart = null, awayDuringReply = false;

  // completeness store: key -> { role, text, verified, source, turn_index,
  //                              index_authoritative, model }
  const turnStore = new Map();
  let turnCounterConv = null;

  // ---- STABLE TURN INDEXING (fix C4) -------------------------------
  // turn_index is the message's POSITION IN THE CONVERSATION and must be
  // identical across page loads, otherwise (a) the DB dedupe key wobbles
  // and every reload duplicates rows, and (b) cqdi pairing mispairs
  // prompts with responses. Sources, in order of authority:
  //   1. conv_fetch ordinal  — the server's own ordering. Authoritative.
  //   2. DOM position        — index among rendered message nodes. Authoritative.
  //   3. provisional         — highest known + 1, used only for a live
  //                            stream turn that has not rendered yet.
  // A provisional index is CORRECTED the moment an authoritative source
  // reports the same text. Index correction is deliberately independent
  // of text reconciliation: a DOM copy may lose the text contest and
  // still be the authority on position.
  let maxKnownIndex = -1;        // highest index seen in this conversation

  // ---- PRE-CONSENT HOLDING QUEUE (fix C1) --------------------------
  // Turns that arrive before the participant answers "log this chat?"
  // used to be discarded outright, which permanently lost the opening
  // exchange of every conversation. They are now held here and either
  // flushed (consent yes) or dropped (consent no / dismissed).
  const pendingEvents = [];
  const PENDING_MAX = 400;       // hard cap: memory safety on a long chat
  let pendingDropped = 0;

  // recent AI hashes for copy-matching
  const recentAIHashes = [];
  function rememberAI(text) {
    recentAIHashes.push(hash((text || "").slice(0, 300)));
    if (recentAIHashes.length > 12) recentAIHashes.shift();
  }

  const markActivity = () => { lastActivityAt = Date.now(); };

  function resetConvCounters() {
    turnCounterConv = CONV();
    turnStore.clear();
    maxKnownIndex = -1;
    pendingEvents.length = 0;
    pendingDropped = 0;
  }

  // Provisional index for a turn with no authoritative position yet.
  function provisionalIndex() {
    if (turnCounterConv !== CONV()) resetConvCounters();
    return maxKnownIndex + 1;
  }
  function noteIndex(i) {
    if (typeof i === "number" && i >= 0 && i > maxKnownIndex) maxKnownIndex = i;
  }


  // ================================================================
  // Shadow-DOM widget (robust against host-site redesigns; CSS-isolated)
  //   Renders the per-chat consent/topic prompt and the attachment
  //   permission prompt. All styles are scoped inside a shadow root so
  //   the host page can never break or restyle it.
  // ================================================================
  const LLWidget = (() => {
    let hostEl = null, shadow = null;

    function ensureRoot() {
      if (hostEl && document.documentElement.contains(hostEl)) return;
      hostEl = document.createElement("div");
      hostEl.id = "ll-widget-host";
      hostEl.style.cssText = "position:fixed;z-index:2147483647;right:18px;bottom:18px;width:0;height:0;";
      (document.documentElement || document.body).appendChild(hostEl);
      shadow = hostEl.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = `
        .card{position:fixed;right:18px;bottom:18px;width:340px;max-width:calc(100vw - 36px);
          background:#fff;color:#1a1a1a;border:1px solid #e3e3e3;border-radius:14px;
          box-shadow:0 10px 40px rgba(0,0,0,.18);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;
          padding:16px;box-sizing:border-box;}
        .card h3{margin:0 0 6px;font-size:15px;font-weight:650;}
        .card p{margin:0 0 12px;color:#444;font-size:13px;}
        .row{display:flex;gap:8px;flex-wrap:wrap;}
        .btn{appearance:none;border:1px solid #d0d0d0;background:#f6f6f6;border-radius:9px;
          padding:8px 12px;font-size:13px;cursor:pointer;color:#1a1a1a;}
        .btn:hover{background:#eee;}
        .btn.primary{background:#2b6cff;border-color:#2b6cff;color:#fff;}
        .btn.primary:hover{background:#1f5be0;}
        .btn.ghost{background:transparent;}
        .btn[disabled]{opacity:.45;cursor:not-allowed;}
        .btn[disabled]:hover{background:#f6f6f6;}
        .btn.primary[disabled]:hover{background:#2b6cff;}
        select,input[type=text]{width:100%;box-sizing:border-box;padding:8px;border:1px solid #d0d0d0;
          border-radius:9px;font-size:13px;margin:4px 0 10px;background:#fff;color:#1a1a1a;}
        select:focus,input[type=text]:focus{outline:2px solid #2b6cff;outline-offset:0;border-color:#2b6cff;}
        .muted{color:#888;font-size:12px;}
        .suggest{background:#eef4ff;border:1px solid #cfe0ff;border-radius:9px;padding:8px 10px;margin:0 0 10px;font-size:12.5px;}
        .err{color:#b4231a;font-size:12px;margin:-4px 0 8px;min-height:0;}
        .hide{display:none;}
        .close{position:absolute;top:10px;right:12px;border:none;background:none;font-size:16px;cursor:pointer;color:#999;}
      `;
      shadow.appendChild(style);
    }

    // Removing an open consent card silently would leave content.js believing
    // it is still asking (askingConsent stays true), so the chat would never
    // be prompted again. Anything that tears the card down therefore reports
    // a dismissal, which is the state the re-ask machinery already handles.
    function clear() {
      if (!shadow) return;
      if (openConsent && shadow.contains(openConsent.card)) {
        const cb = openConsent.onResult;
        openConsent = null;
        if (typeof cb === "function") { try { cb({ dismissed: true }); } catch (e) {} }
      }
      openConsent = null;
      shadow.querySelectorAll(".card").forEach(c => c.remove());
    }

    // The open consent card, if any. Re-showing the prompt for the SAME
    // conversation while the participant is halfway through answering it
    // used to destroy the card and rebuild it from scratch, silently
    // discarding a topic they had already picked. A re-show is now a no-op
    // while the card is open; only a genuinely different conversation
    // replaces it.
    let openConsent = null;   // { conversation_id, card }

    function consentIsOpen(conversation_id) {
      if (!openConsent) return false;
      if (!shadow || !shadow.contains(openConsent.card)) { openConsent = null; return false; }
      return conversation_id == null || openConsent.conversation_id === conversation_id;
    }

    // The host page (ChatGPT/Claude/Gemini) installs document-level keyboard
    // and pointer handlers: "/" jumps to the composer, Enter sends, Escape
    // closes panels, click-away refocuses the prompt box. Shadow DOM isolates
    // STYLES but not EVENTS — they still bubble out to document — so without
    // this the participant's keystrokes get stolen mid-typing and land in the
    // site's message box instead of the field they are looking at. Containing
    // the events at the card is what makes typing land where it is aimed.
    const CONTAINED_EVENTS = [
      "keydown", "keyup", "keypress", "input", "beforeinput",
      "paste", "cut", "copy", "mousedown", "mouseup", "click",
      "pointerdown", "pointerup", "touchstart",
    ];
    function containEvents(card) {
      for (const type of CONTAINED_EVENTS) {
        card.addEventListener(type, (e) => { e.stopPropagation(); });
      }
    }

    function showConsent({ conversation_id, platform, topics, contexts, suggestion,
                           require_context, allow_custom_topics }, onResult) {
      ensureRoot();

      // Already asking about this same chat: leave the participant's
      // half-finished answer alone.
      if (consentIsOpen(conversation_id)) return false;
      clear();

      const allowCustom = allow_custom_topics !== false;
      const needContext = require_context !== false;
      const ctxList = Array.isArray(contexts) ? contexts : [];

      // The suggested topic is rendered once, at the top. It used to be
      // rendered as its own option AND again inside the main list, so the
      // same topic appeared twice in the dropdown.
      const list = (topics || []).filter(t => t && t.id != null);
      const rest = suggestion ? list.filter(t => String(t.id) !== String(suggestion.id)) : list;

      // data-label carries the TRUE label. Reading it back from the option's
      // visible text stored "Digital Design (suggested)" as the topic label
      // on every event of that conversation.
      const opt = (id, label, extra) =>
        `<option value="${escapeAttr(id)}" data-label="${escapeAttr(label)}">${escapeHtml(label)}${extra || ""}</option>`;

      const presetOpts = rest.filter(t => t.is_preset).map(t => opt(t.id, t.label)).join("");
      const ownOpts    = rest.filter(t => !t.is_preset).map(t => opt(t.id, t.label)).join("");

      const topicOptions =
        (suggestion ? opt(suggestion.id, suggestion.label, " — suggested") : "") +
        (presetOpts ? `<optgroup label="Study topics">${presetOpts}</optgroup>` : "") +
        (ownOpts ? `<optgroup label="My topics">${ownOpts}</optgroup>` : "") +
        (allowCustom ? `<option value="__new__" data-label="">+ Create new topic…</option>` : "");

      const contextOptions = ctxList
        .map(c => `<option value="${escapeAttr(c.id)}" data-label="${escapeAttr(c.label)}">${escapeHtml(c.label)}</option>`)
        .join("");

      const suggestBlock = suggestion
        ? `<div class="suggest">This chat looks related to <b>${escapeHtml(suggestion.label)}</b>.</div>` : "";

      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = `
        <button class="close" data-act="dismiss" title="Not now">×</button>
        <h3>Log this chat?</h3>
        <p>LearnLog can record this conversation for the study. You choose whether to log it, under which topic, and what you are using it for.</p>
        ${suggestBlock}
        <div class="row" style="margin-bottom:10px;">
          <button class="btn primary" data-act="yes">Yes, log it</button>
          <button class="btn" data-act="no">No</button>
        </div>
        <div data-sec="topicpick" class="hide">
          <div class="muted">Topic — chats on the same topic are grouped, across LLMs:</div>
          <select data-el="topicsel">
            <option value="" data-label="" selected>Choose a topic…</option>
            ${topicOptions}
          </select>
          <input type="text" data-el="newtopic" class="hide" placeholder="New topic name" />

          <div data-sec="ctxpick" class="hide">
            <div class="muted">Context — what are you using this chat for?</div>
            <select data-el="ctxsel">
              <option value="" data-label="" selected>Choose a context…</option>
              ${contextOptions}
            </select>
          </div>

          <div class="err hide" data-el="err"></div>
          <div class="row">
            <button class="btn primary" data-act="confirm" disabled>Confirm</button>
            <button class="btn ghost" data-act="back">Back</button>
          </div>
        </div>
      `;
      shadow.appendChild(card);
      containEvents(card);
      openConsent = { conversation_id, card, onResult };

      const sec       = card.querySelector('[data-sec="topicpick"]');
      const ctxSec    = card.querySelector('[data-sec="ctxpick"]');
      const sel       = card.querySelector('[data-el="topicsel"]');
      const ctxSel    = card.querySelector('[data-el="ctxsel"]');
      const newInput  = card.querySelector('[data-el="newtopic"]');
      const errEl     = card.querySelector('[data-el="err"]');
      const confirmBtn= card.querySelector('[data-act="confirm"]');

      // If there are no contexts configured, never block on one.
      const contextRequired = needContext && ctxList.length > 0;

      function setErr(msg) {
        errEl.textContent = msg || "";
        errEl.classList.toggle("hide", !msg);
      }

      function topicChosen() {
        if (!sel.value) return false;
        if (sel.value === "__new__") return !!(newInput.value || "").trim();
        return true;
      }
      function contextChosen() { return !contextRequired || !!ctxSel.value; }

      // Single source of truth for what the controls currently allow. Called
      // after every interaction, so the Confirm button can never be enabled
      // in a state that would submit an incomplete answer — which makes a
      // stray click during the layout shift a no-op rather than a bad record.
      function sync() {
        const wantNew = sel.value === "__new__";
        newInput.classList.toggle("hide", !wantNew);
        // The context step appears once a topic is settled.
        ctxSec.classList.toggle("hide", !topicChosen());
        confirmBtn.disabled = !(topicChosen() && contextChosen());
        if (confirmBtn.disabled === false) setErr("");
      }

      sel.addEventListener("change", () => {
        setErr("");
        const wantNew = sel.value === "__new__";
        sync();
        // Focus is moved only after the browser has laid the element out;
        // focusing a still-hidden element is a no-op and leaves the caret
        // wherever it was.
        if (wantNew) requestAnimationFrame(() => newInput.focus());
        else if (contextRequired && sel.value) requestAnimationFrame(() => ctxSel.focus());
      });
      ctxSel.addEventListener("change", () => { setErr(""); sync(); });
      // `input`, not `keyup`: fires for paste, IME composition and autofill
      // too, so the Confirm button tracks the field's real content.
      newInput.addEventListener("input", () => { setErr(""); sync(); });
      newInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); if (!confirmBtn.disabled) confirmBtn.click(); }
      });

      function finish(result) {
        openConsent = null;
        card.remove();
        onResult(result);
      }

      card.addEventListener("click", (e) => {
        // closest(), not e.target: a click landing on text inside a button
        // returns the text node's element, whose data-act is null — the
        // button then did nothing and the widget looked frozen.
        const el = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
        if (!el || !card.contains(el)) return;
        if (el.disabled) return;
        const act = el.getAttribute("data-act");

        if (act === "yes") {
          sec.classList.remove("hide");
          sync();
          requestAnimationFrame(() => sel.focus());
        }
        else if (act === "back") { sec.classList.add("hide"); setErr(""); }
        else if (act === "no")      finish({ log: false });
        else if (act === "dismiss") finish({ dismissed: true });
        else if (act === "confirm") {
          let topic_id = sel.value || null;
          let topic_label = null;
          let new_topic_label = null;

          if (!topic_id) { setErr("Please choose a topic."); return; }

          if (topic_id === "__new__") {
            new_topic_label = (newInput.value || "").trim();
            if (!new_topic_label) { setErr("Please name the new topic."); newInput.focus(); return; }
            topic_id = null;
          } else {
            const o = sel.options[sel.selectedIndex];
            topic_label = o ? (o.getAttribute("data-label") || o.textContent) : null;
          }

          const context = ctxSel.value || null;
          if (contextRequired && !context) { setErr("Please choose a context."); ctxSel.focus(); return; }

          finish({ log: true, topic_id, topic_label, new_topic_label, context });
        }
      });

      // Initialise from the rendered state rather than waiting for a change
      // event. With no topics and no suggestion the first option used to be
      // "+ Create new topic…", so the select opened already on __new__ while
      // its text field stayed hidden and Confirm did nothing.
      sync();
      return true;
    }

    function showAttachment({ count, meta }, onResult) {
      ensureRoot(); clear();
      const card = document.createElement("div");
      card.className = "card";
      const names = (meta || []).map(m => escapeHtml(m.name || m.kind || m.content_type || "file")).join(", ");
      card.innerHTML = `
        <button class="close" data-act="deny" title="Don't log content">×</button>
        <h3>Attachment detected</h3>
        <p>This message includes ${count} attachment${count > 1 ? "s" : ""}${names ? ` (${names})` : ""}.
        Store a copy of ${count > 1 ? "these files" : "this file"} for the study? Files are kept
        privately under your participant ID and you can view or delete them at any time.
        If you decline, only the file name, type and size are recorded.</p>
        <div class="row">
          <button class="btn primary" data-act="allow">Log content</button>
          <button class="btn" data-act="deny">Metadata only</button>
        </div>
      `;
      shadow.appendChild(card);
      containEvents(card);
      card.addEventListener("click", (e) => {
        const el = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
        if (!el || !card.contains(el)) return;
        const act = el.getAttribute("data-act");
        if (act === "allow") { card.remove(); onResult({ allow_content: true }); }
        else if (act === "deny") { card.remove(); onResult({ allow_content: false }); }
      });
    }

    function escapeHtml(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
    function escapeAttr(s){ return escapeHtml(s); }

    return { showConsent, showAttachment };
  })();

  // ================================================================
  // Background messaging
  // ================================================================
  function bg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(r);
        });
      } catch (e) { resolve(null); }
    });
  }

  async function refreshState() {
    const r = await bg({ type: "GET_STATE" });
    if (!r) return;
    consentGiven = !!r.consentGiven;
    paused = !!r.paused;
    loggedIn = !!r.loggedIn;
  }

  // Resolve the per-conversation logging decision from the background.
  // If undecided AND the participant is logged in + consented, ask.
  // Resolve the per-chat decision. The consent prompt is a hard requirement
  // of the study design, so this is written to be persistent: if the widget
  // cannot be shown (tab not ready, transient messaging failure) it retries
  // with backoff, and a dismissed prompt is re-asked on the next turn.
  const CONSENT_REASK_MS = 20000;

  async function resolveConversationDecision(opts) {
    const force = !!(opts && opts.force);
    const convId = CONV();
    if (!convId || convId === "root") {
      // Brand-new chat: the site has not minted a conversation id yet.
      // Do NOT reset anything — the first prompt is often already in flight.
      convDecision = { decided: false, log: false, topic_id: null, topic_label: null, context: null };
      return;
    }

    const r = await bg({ type: "GET_CONV_DECISION", platform: PLATFORM, conversation_id: convId });
    if (r && r.decided) {
      const wasUndecided = !convDecision.decided;
      convDecision = {
        decided: true,
        log: !!r.log,
        topic_id: r.topic_id || null,
        topic_label: r.topic_label || null,
        context: r.context || null,
      };
      consentDismissed = false;
      if (wasUndecided && convDecision.log && convDecision.topic_id) flushPendingEvents();
      return;
    }
    convDecision = { decided: false, log: false, topic_id: null, topic_label: null, context: null };

    if (!studyActive()) return;

    // Guard against duplicate prompts, but allow a re-ask after a dismissal
    // or after the rate-limit window has passed.
    const since = Date.now() - lastConsentAskAt;
    const mayAsk = force || !askingConsent || (consentDismissed && since > CONSENT_REASK_MS);
    if (!mayAsk) return;

    askingConsent = true;
    lastConsentAskAt = Date.now();
    try {
      const firstPrompt = getFirstVisibleLearnerPrompt();
      const ask = await bg({
        type: "REQUEST_CONSENT_UI",
        platform: PLATFORM,
        conversation_id: convId,
        url_path: location.pathname,
        first_prompt: firstPrompt ? firstPrompt.slice(0, 400) : null,
      });
      if (!ask || ask.shown === false) {
        askingConsent = false;
        // Could not render (tab not ready / worker asleep). Retry with backoff
        // rather than leaving the conversation permanently unprompted.
        if (!(ask && ask.decided)) scheduleConsentRetry();
      }
    } catch (e) {
      askingConsent = false;
      scheduleConsentRetry();
    }
  }

  let consentRetryTimer = null, consentRetries = 0;
  function scheduleConsentRetry() {
    if (consentRetryTimer) return;
    if (consentRetries > 6) return;                 // give up quietly; turn-trigger still covers it
    const delay = Math.min(30000, 1500 * Math.pow(2, consentRetries++));
    consentRetryTimer = setTimeout(() => {
      consentRetryTimer = null;
      if (!convDecision.decided && studyActive()) resolveConversationDecision({ force: true });
    }, delay);
  }

  function getFirstVisibleLearnerPrompt() {
    try {
      const nodes = DOM.msgNodes();
      for (const n of nodes) {
        if (DOM.role(n) === "learner") return nodeText(n);
      }
    } catch (e) {}
    return null;
  }

  const canLogNow = () =>
    consentGiven && !paused && loggedIn &&
    convDecision.decided && convDecision.log && !!convDecision.topic_id;

  // ================================================================
  // Emit a finished event to the background buffer
  // ================================================================
  // Study is active for this participant (independent of the per-chat choice)
  const studyActive = () => consentGiven && !paused && loggedIn;

  function buildEvent(eventType, payload) {
    const now = new Date();
    return {
      session_id: sessionId,
      platform: PLATFORM,
      conversation_id: CONV(),
      topic_id: convDecision.topic_id,          // may be null while pending
      context: convDecision.context,            // may be null while pending
      event_type: eventType,
      ts: now.getTime(),
      // ---- time-of-day (fix G1) --------------------------------------
      // ts alone is UTC epoch ms, which cannot distinguish a 2am session in
      // one timezone from an afternoon one in another. The local offset and
      // hour make time-of-day analysis possible across a distributed cohort.
      tz_offset_min: -now.getTimezoneOffset(),  // minutes EAST of UTC (IST = +330)
      local_hour: now.getHours(),
      local_dow: now.getDay(),                  // 0=Sun
      url_path: location.pathname,
      payload: payload || {},
    };
  }

  function emitEvent(eventType, payload) {
    // Fully cleared to log -> send immediately.
    if (canLogNow()) { bg({ type: "EVENT", ev: buildEvent(eventType, payload) }); return; }

    // Study inactive (no consent / signed out / paused) -> genuinely drop.
    if (!studyActive()) return;

    // Study active but this conversation is UNDECIDED -> hold, do not drop.
    // This is the opening exchange of a new chat: it happens while the
    // consent widget is still on screen. Dropping it lost the single most
    // analytically valuable turn of every conversation.
    if (!convDecision.decided) {
      if (pendingEvents.length >= PENDING_MAX) { pendingDropped++; return; }
      pendingEvents.push({ eventType, payload });
      return;
    }
    // Decided and the answer was "no" -> drop.
  }

  // Called once the participant answers the consent widget.
  function flushPendingEvents() {
    if (!pendingEvents.length) return;
    if (!canLogNow()) { pendingEvents.length = 0; return; }  // answered "no"
    const held = pendingEvents.splice(0, pendingEvents.length);
    for (const p of held) {
      const ev = buildEvent(p.eventType, p.payload);
      ev.topic_id = convDecision.topic_id;   // stamp the topic chosen just now
      ev.context  = convDecision.context;    // and the context chosen with it
      ev.held_pre_consent = true;            // provenance, for QA
      bg({ type: "EVENT", ev });
    }
    if (pendingDropped) {
      bg({ type: "EVENT", ev: buildEvent("capture_warning", {
        reason: "pending_overflow", dropped: pendingDropped,
      })});
      pendingDropped = 0;
    }
  }

  // ================================================================
  // Completeness reconciliation
  //   Sources ranked: conv_fetch (ground truth) >= stream(verified)
  //                    > stream(unverified) > dom
  //   Rule: keep the longest cleanly-terminated copy; supersede shorter
  //   or less-trusted copies of the SAME logical turn. Nothing dropped:
  //   a superseded copy is replaced in place, and only the winner is
  //   emitted (or re-emitted as an update) to the backend.
  // ================================================================
  function sourceRank(source, verified) {
    if (source === "conv_fetch") return 4;
    if (source === "stream" && verified) return 3;
    if (source === "stream") return 2;
    return 1; // dom
  }

  // Decide whether incoming beats the stored copy for the same key.
  function shouldReplace(existing, incoming) {
    if (!existing) return true;
    const er = sourceRank(existing.source, existing.verified);
    const ir = sourceRank(incoming.source, incoming.verified);
    if (ir > er) return true;
    if (ir < er) return false;
    // same rank: prefer the longer (more complete) text
    return (incoming.text.length > existing.text.length);
  }

  // ingestTurn — the single entry point for every captured turn.
  //   index: authoritative conversation position (conv_fetch ordinal or
  //          DOM position), or null/undefined when unknown (live stream).
  function ingestTurn({ role, text, source, verified, model, index }) {
    text = scrub(text || "");
    if (!text) return;
    const convId = CONV();
    if (turnCounterConv !== convId) resetConvCounters();

    const hasAuthIndex = (typeof index === "number" && index >= 0);
    if (hasAuthIndex) noteIndex(index);

    const key = normKey(role, text);
    const incoming = { role, text, source, verified, model };

    // ---- Fast path: this exact normalized text is already stored ----
    if (turnStore.has(key)) {
      const existing = turnStore.get(key);
      let changed = false;

      // (a) text/source contest
      if (shouldReplace(existing, incoming)) {
        existing.text = text;
        existing.source = source;
        existing.verified = verified;
        changed = true;
      }
      // (b) index correction — INDEPENDENT of the text contest. A DOM copy
      //     can lose (a) and still be the authority on position.
      if (hasAuthIndex && existing.turn_index !== index) {
        existing.turn_index = index;
        existing.index_authoritative = true;
        changed = true;
      }
      // (c) model backfill
      if (model && !existing.model) { existing.model = model; changed = true; }

      if (changed) emitTurnRow(existing, /*update*/ true);
      return;
    }

    // ---- Near-duplicate: a longer copy of a turn we already hold ----
    // (e.g. conv_fetch completing a stream that was cut off)
    for (const [k, ex] of turnStore) {
      if (ex.role !== role) continue;
      if (!ex.text) continue;
      const shorter = ex.text.length <= text.length ? ex.text : text;
      const longer  = ex.text.length <= text.length ? text : ex.text;
      const probe = shorter.slice(0, Math.min(shorter.length, 120));
      if (probe.length < 24) continue;              // too short to be safe
      if (!longer.startsWith(probe)) continue;

      const winsText = shouldReplace(ex, incoming);
      const merged = {
        role,
        text: winsText ? text : ex.text,
        source: winsText ? source : ex.source,
        verified: winsText ? verified : ex.verified,
        model: model || ex.model || null,
        turn_index: hasAuthIndex ? index : ex.turn_index,
        index_authoritative: hasAuthIndex ? true : !!ex.index_authoritative,
      };
      turnStore.delete(k);
      turnStore.set(normKey(merged.role, merged.text), merged);
      emitTurnRow(merged, /*update*/ true);
      return;
    }

    // ---- New logical turn ----
    const idx = hasAuthIndex ? index : provisionalIndex();
    noteIndex(idx);
    const rec = {
      role, text, source, verified,
      model: model || (role === "ai" ? uiModelHint() : null),
      turn_index: idx,
      index_authoritative: hasAuthIndex,
    };
    turnStore.set(key, rec);
    emitTurnRow(rec, /*update*/ false);
  }

  // Convert a reconciled turn record into an event row and buffer it.
  function emitTurnRow(rec, isUpdate) {
    // A turn just happened. If this conversation is still undecided, that is
    // exactly the moment the prompt must be on screen — the URL poll may have
    // missed the transition, or a previous prompt was dismissed.
    if (studyActive() && !convDecision.decided && !isUpdate) {
      const since = Date.now() - lastConsentAskAt;
      if (!askingConsent || (consentDismissed && since > CONSENT_REASK_MS)) {
        resolveConversationDecision({ force: consentDismissed });
      }
    }
    const now = Date.now();
    const payload = {
      role: rec.role,
      text: rec.text,
      char_len: rec.text.length,
      turn_index: rec.turn_index,
      capture_method: rec.source === "dom" ? "dom" : "network",
      source: rec.source,
      verified: !!rec.verified,
      is_update: !!isUpdate,
      model: rec.model || null,
    };
    if (rec.role === "learner") {
      payload.reading_time_ms = (firstKeystrokeAt && lastAIComplete) ? firstKeystrokeAt - lastAIComplete : null;
      payload.composition_time_ms = firstKeystrokeAt ? now - firstKeystrokeAt : null;
      payload.edits = editCount;
      payload.paste_into_input = pasteIntoInput;
      // reset per-prompt behavioural accumulators once attached
      firstKeystrokeAt = null; editCount = 0; pasteIntoInput = 0;
    } else {
      lastAIComplete = now;
      payload.away_during_reply = awayDuringReply;
      awayDuringReply = false;
      rememberAI(rec.text);
    }
    emitEvent("turn", payload);
  }

  // ================================================================
  // Inject MAIN-world interceptor and relay its messages
  // ================================================================
  function doInject() {
    try {
      const mount = document.head || document.documentElement;
      if (!mount) return false;
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("inject.js");
      s.onload = () => { s.remove(); };
      s.onerror = (e) => { console.error("[LL-content] inject.js load failed (CSP?)", e); };
      mount.appendChild(s);
      return true;
    } catch (e) { console.error("[LL-content] injectMain error", e); return false; }
  }
  function injectMain() {
    if (doInject()) return;
    let tries = 0;
    const iv = setInterval(() => { tries++; if (doInject() || tries > 50) clearInterval(iv); }, 20);
  }

  // pending attachment items awaiting the participant's permission
  let pendingAttachments = null;
  // attachments seen before the chat-consent question was answered
  let deferredAttachments = null;

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || !e.data.__ll) return;
    const { kind, data } = e.data;
    try {
      if (kind === "turn") {
        ingestTurn({
          role: data.role, text: data.text,
          source: data.source || "stream",
          verified: !!data.verified,
          model: data.model || null,
        });
      } else if (kind === "history_batch") {
        // full stored conversation (ground truth) — ingest each message
        if (Array.isArray(data.messages)) {
          for (const m of data.messages) {
            ingestTurn({
              role: m.role, text: m.text,
              source: "conv_fetch", verified: true,
              model: m.model || null,
              index: (typeof m.ordinal === "number" ? m.ordinal : null),
            });
          }
        }
      } else if (kind === "attachment_detected") {
        handleAttachmentDetected(data.items);
      }
    } catch (err) { /* swallow: never break the page */ }
  });

  // ================================================================
  // Attachment binaries -> Supabase Storage
  // ================================================================
  // Bytes go to object storage, never into events.payload. The event row
  // carries a path and a hash only. Three reasons this is not negotiable:
  // base64 inflates by a third; the non-turn fingerprint is md5(payload),
  // so every insert would hash an entire file; and turns_complete
  // full-scans the events table, which megabyte rows would wreck.
  //
  // The upload is done HERE rather than in the worker because
  // chrome.runtime.sendMessage is JSON-serialised — a Blob cannot survive
  // that hop, and base64ing it across would reintroduce the inflation we
  // are avoiding. postMessage from inject.js structured-clones the File
  // natively, so the bytes arrive intact and are uploaded straight from
  // here. The worker remains the sole owner of the EVENT queue, unchanged.
  let ATT_CFG = null;
  async function attCfg() {
    if (ATT_CFG) return ATT_CFG;
    const r = await bg({ type: "GET_CONFIG" });
    ATT_CFG = (r && r.ok && r.config) ? r.config : null;
    return ATT_CFG;
  }

  function extOf(name) {
    if (!name) return "";
    const m = String(name).toLowerCase().match(/\.([a-z0-9]{1,8})$/);
    return m ? m[1] : "";
  }

  // Decides whether a file's BYTES may be stored. Returns null when allowed,
  // or a reason string when not — the reason is recorded on the event so a
  // missing file is always explainable rather than mysterious.
  function attachmentRejection(cfg, eff) {
    const a = cfg && cfg.ATTACHMENTS;
    if (!a || !a.ENABLED) return "disabled";
    const size = eff.size;
    if (size != null && size > a.MAX_BYTES) return "too_large";
    if (!size) return "empty";
    const ext = eff.ext;
    if (ext && a.ALLOW_EXT.indexOf(ext) >= 0) return null;
    const ct = (eff.content_type || "").toLowerCase();
    if (ct && (a.ALLOW_MIME_PREFIX || []).some(p => ct.indexOf(p) === 0)) return null;
    return ext ? "type_not_allowed" : "unknown_type";
  }

  // Gemini uploads arrive with NO filename and NO content type — just bytes.
  // The allowlist had nothing to match on and correctly refused, which is why
  // Gemini attachments landed as `unknown_type` with the right size.
  //
  // File signatures are the answer, and they are better evidence than either
  // of the missing fields: a filename is a claim the site makes, whereas the
  // first bytes are the file itself. A .png renamed to .txt is still a PNG.
  const MAGIC = [
    { ext: "png",  mime: "image/png",       sig: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    { ext: "jpg",  mime: "image/jpeg",      sig: [0xff, 0xd8, 0xff] },
    { ext: "gif",  mime: "image/gif",       sig: [0x47, 0x49, 0x46, 0x38] },
    { ext: "bmp",  mime: "image/bmp",       sig: [0x42, 0x4d] },
    { ext: "pdf",  mime: "application/pdf", sig: [0x25, 0x50, 0x44, 0x46] },            // %PDF
    { ext: "gz",   mime: "application/gzip",sig: [0x1f, 0x8b] },
    { ext: "7z",   mime: "application/x-7z-compressed", sig: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
    { ext: "rar",  mime: "application/vnd.rar", sig: [0x52, 0x61, 0x72, 0x21] },
    { ext: "doc",  mime: "application/msword", sig: [0xd0, 0xcf, 0x11, 0xe0] },         // legacy OLE2
  ];

  function startsWith(u8, sig) {
    if (u8.length < sig.length) return false;
    for (let i = 0; i < sig.length; i++) if (u8[i] !== sig[i]) return false;
    return true;
  }

  // RIFF....WEBP — the marker is at byte 8, not the start.
  function isWebp(u8) {
    return u8.length > 12 && startsWith(u8, [0x52, 0x49, 0x46, 0x46]) &&
      u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50;
  }

  function sniffMagic(u8) {
    if (!u8 || !u8.length) return null;
    if (isWebp(u8)) return { ext: "webp", mime: "image/webp" };
    for (const m of MAGIC) if (startsWith(u8, m.sig)) return { ext: m.ext, mime: m.mime };
    // ZIP container. docx/xlsx/pptx are ZIPs, and the specific type needs the
    // central directory, so without a filename it is reported as a zip. The
    // bytes are stored correctly either way; only the label is coarser.
    if (startsWith(u8, [0x50, 0x4b, 0x03, 0x04]) || startsWith(u8, [0x50, 0x4b, 0x05, 0x06])) {
      return { ext: "zip", mime: "application/zip" };
    }
    return null;
  }

  async function sha256Hex(buf) {
    const d = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  // Reads the bytes ONCE, then decides. The old order asked the allowlist
  // first using only the declared name and type, so a file whose type could
  // only be learned from its bytes was refused before anything was read.
  async function prepareAttachment(cfg, item) {
    const buf = await item.file.arrayBuffer();
    const u8 = new Uint8Array(buf.slice(0, 16));
    const sniff = sniffMagic(u8);

    // The declared values win when present — a real filename carries more
    // information than a signature (it distinguishes .docx from .zip). The
    // signature is the fallback for when there is nothing else, and the
    // corrector when the declaration is obviously absent.
    const declaredExt = extOf(item.name);
    // Three tiers, most trustworthy first: a real filename, then the file's
    // own signature, then the declared MIME type. The last one matters for
    // pasted screenshots, which have image/png but no name and may be
    // re-encoded into a format with no signature we recognise.
    const mimeExt = (String(item.content_type || "").split("/")[1] || "")
      .replace(/[^a-z0-9]/gi, "").replace(/^jpeg$/, "jpg");
    const eff = {
      name: item.name || (sniff ? "attachment." + sniff.ext : null),
      content_type: item.content_type || (sniff ? sniff.mime : null),
      size: item.size != null ? item.size : buf.byteLength,
      ext: declaredExt || (sniff ? sniff.ext : "") || mimeExt,
      sniffed: !!sniff && (!item.name || !item.content_type),
    };
    return { buf, eff, sha: await sha256Hex(buf) };
  }

  async function uploadAttachment(cfg, item, prepared) {
    const a = cfg.ATTACHMENTS;
    const { buf, eff, sha } = prepared;
    const ext = eff.ext || "bin";
    const d = await chrome.storage.local.get(["access_token", "user_id"]);
    if (!d.access_token || !d.user_id) return { ok: false, error: "signed_out", sha256: sha };

    const path = `${d.user_id}/${sha}.${ext}`;
    const url = `${cfg.SUPABASE_URL}/storage/v1/object/${a.BUCKET}/${encodeURI(path)}`;
    const retries = a.UPLOAD_RETRIES || 3;
    const ct = eff.content_type || "application/octet-stream";

    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: {
            "apikey": cfg.SUPABASE_ANON_KEY,
            "Authorization": "Bearer " + d.access_token,
            "Content-Type": ct,
            // Identical bytes already stored is success, not an error.
            "x-upsert": "true",
          },
          body: new Blob([buf], { type: ct }),
        });
        if (r.ok || r.status === 409) return { ok: true, path, sha256: sha, bytes: buf.byteLength };
        // 4xx other than 409 will not succeed on retry.
        if (r.status >= 400 && r.status < 500) return { ok: false, error: "http_" + r.status, sha256: sha };
      } catch (e) { /* network — fall through to retry */ }
      await new Promise(res => setTimeout(res, 800 * Math.pow(2, attempt)));
    }
    return { ok: false, error: "upload_failed", sha256: sha };
  }

  // ================================================================
  async function handleAttachmentDetected(items) {
    if (!studyActive()) return;
    if (!items || !items.length) return;
    // If the chat-consent question is still open, defer: stacking two
    // prompts is confusing, and an attachment on the very first message
    // must not be lost while the participant is still deciding.
    if (!convDecision.decided) { deferredAttachments = items; return; }
    if (!convDecision.log) return;
    pendingAttachments = items;
    // Ask the participant, via the shadow-DOM widget (background-driven).
    const r = await bg({
      type: "REQUEST_ATTACHMENT_PERMISSION",
      platform: PLATFORM,
      conversation_id: CONV(),
      count: items.length,
      // only metadata is ever offered up-front
      meta: items.map(it => ({
        kind: it.kind || null, name: it.name || null,
        content_type: it.content_type || null,
        size: it.size || null,
        has_bytes: !!it.file,
      })),
    });
    // Decision returns via ATTACHMENT_PERMISSION_SET; default = metadata only.
    if (r && r.shown === false) {
      // widget could not be shown -> safe default: metadata only, not content
      emitEvent("attachment", { logged: false, reason: "no_ui", items_meta: pendingAttachments.map(sanitizeAttMeta) });
      pendingAttachments = null;
    }
  }
  function sanitizeAttMeta(it) {
    return {
      kind: it.kind || null,
      name: it.name ? "[NAME]" : null,
      content_type: it.content_type || null,
      size: it.size || null,
      had_extractable_text: !!it.text,   // presence only; never the text itself
    };
  }

  // ================================================================
  // DOM fallback observer (verified=false) with adaptive settle
  // ================================================================
  const aiSettle = new WeakMap();
  const aiLastLen = new WeakMap();

  function considerDOM(node) {
    if (!(node instanceof HTMLElement)) return;
    // studyActive (not canLogNow): during the consent window we must still
    // capture, because the DOM is the authority on turn position and the
    // fallback text. Emission is gated downstream in emitEvent.
    if (!studyActive()) return;
    const list = [];
    if (node.matches && node.matches(DOM.sel)) list.push(node);
    node.querySelectorAll && node.querySelectorAll(DOM.sel).forEach((n) => list.push(n));
    for (const m of list) {
      const role = DOM.role(m);
      if (!role) continue;
      tagTurnNode(m, role); // for scroll-back mapping
      if (role === "learner") {
        if (m.dataset.llId) continue;
        m.dataset.llId = "1";
        ingestTurn({ role: "learner", text: nodeText(m), source: "dom", verified: false,
                     index: domPosition(m) });
      } else {
        // adaptive settle: wait until the node stops growing
        if (m.dataset.llDone) continue;
        const curLen = (m.innerText || "").length;
        aiLastLen.set(m, curLen);
        if (aiSettle.has(m)) clearTimeout(aiSettle.get(m));
        const started = m.__llStart || (m.__llStart = Date.now());
        aiSettle.set(m, setTimeout(function check() {
          if (m.dataset.llDone) return;
          const nowLen = (m.innerText || "").length;
          const prev = aiLastLen.get(m);
          const quiet = nowLen === prev;
          const elapsed = Date.now() - started;
          if ((quiet && elapsed >= 300) || elapsed >= 6000) {
            m.dataset.llDone = "1";
            ingestTurn({ role: "ai", text: nodeText(m), source: "dom", verified: false,
                         index: domPosition(m) });
          } else {
            aiLastLen.set(m, nowLen);
            aiSettle.set(m, setTimeout(check, 900));
          }
        }, 900));
      }
    }
  }

  const mo = new MutationObserver((muts) => {
    bindInput();
    for (const mu of muts) {
      mu.addedNodes && mu.addedNodes.forEach(considerDOM);
      if (mu.type === "childList" && mu.target) considerDOM(mu.target);
    }
  });

  // ================================================================
  // Scroll-back-to-turn (IntersectionObserver)
  //   Tags each message node with its turn ordinal, watches which
  //   earlier turn re-enters the viewport, and records the target turn
  //   plus dwell time. Only fires for genuine back-scrolls (target is
  //   well above the newest turn).
  // ================================================================
  let maxSeenOrdinal = -1;
  const ordinalEnter = new Map(); // ordinal -> enter ts

  // Authoritative conversation position of a rendered message node: its
  // index among all message nodes in document order. Stable across reloads.
  function domPosition(node) {
    try {
      const all = DOM.msgNodes();
      for (let i = 0; i < all.length; i++) if (all[i] === node) return i;
    } catch (e) {}
    return null;
  }

  function tagTurnNode(node, role) {
    if (node.dataset.llOrd != null) { maxSeenOrdinal = Math.max(maxSeenOrdinal, +node.dataset.llOrd); return; }
    const ord = ++nodeOrdinalCounter;
    node.dataset.llOrd = String(ord);
    node.dataset.llRole = role;
    maxSeenOrdinal = Math.max(maxSeenOrdinal, ord);
    if (scrollObserver) { try { scrollObserver.observe(node); } catch (e) {} }
  }
  let nodeOrdinalCounter = -1;

  let scrollObserver = null;
  function initScrollObserver() {
    try {
      scrollObserver = new IntersectionObserver((entries) => {
        if (!studyActive()) return;
        for (const en of entries) {
          const ord = +(en.target.dataset.llOrd ?? -1);
          if (ord < 0) continue;
          if (en.isIntersecting) {
            ordinalEnter.set(ord, Date.now());
            // genuine back-scroll: this turn is well above the newest one
            if (ord <= maxSeenOrdinal - 2) {
              emitEvent("scrollback", {
                to_turn_ordinal: ord,
                to_turn_role: en.target.dataset.llRole || null,
                from_newest_ordinal: maxSeenOrdinal,
                event: "enter",
              });
            }
          } else {
            const t0 = ordinalEnter.get(ord);
            if (t0 != null) {
              const dwell = Date.now() - t0;
              ordinalEnter.delete(ord);
              if (ord <= maxSeenOrdinal - 2 && dwell > 400) {
                emitEvent("scrollback", {
                  to_turn_ordinal: ord,
                  to_turn_role: en.target.dataset.llRole || null,
                  from_newest_ordinal: maxSeenOrdinal,
                  event: "dwell",
                  dwell_ms: dwell,
                });
              }
            }
          }
        }
      }, { threshold: 0.5 });
    } catch (e) { scrollObserver = null; }
  }

  // ================================================================
  // Behavioural signals (Tier 1/2)
  // ================================================================
  function bindInput() {
    const inp = DOM.input();
    if (!inp || inp.__ll__) return;
    inp.__ll__ = true;
    inp.addEventListener("keydown", () => { if (firstKeystrokeAt === null) firstKeystrokeAt = Date.now(); markActivity(); });
    inp.addEventListener("beforeinput", (e) => { if (e.inputType && e.inputType.startsWith("delete")) editCount++; });
    inp.addEventListener("paste", () => { pasteIntoInput++; markActivity(); });
  }

  // copy-from-AI (BUG-7 heuristic kept)
  document.addEventListener("copy", () => {
    markActivity();
    if (!studyActive()) return;
    try {
      const sel = (window.getSelection ? window.getSelection().toString() : "") || "";
      if (!sel) { if (CAPTURE_TIER3) emitEvent("copy", { matched_ai: false }); return; }
      const h = hash(sel.slice(0, 300));
      const hashMatch = recentAIHashes.includes(h);
      const lengthHeuristic = !hashMatch && sel.length > 80 && recentAIHashes.length > 0;
      if (hashMatch || lengthHeuristic) {
        emitEvent("copy_from_ai", { chars: sel.length, hash_match: hashMatch });
      } else if (CAPTURE_TIER3) {
        emitEvent("copy", { matched_ai: false });
      }
    } catch (e) {}
  }, true);

  window.addEventListener("blur", () => {
    blurStart = Date.now();
    if (lastAIComplete && Date.now() - lastAIComplete < 4000) awayDuringReply = true;
  });
  window.addEventListener("focus", () => {
    const away = blurStart ? Date.now() - blurStart : null;
    blurStart = null;
    if (away != null) emitEvent("focus", { away_ms: away });
    markActivity();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && lastAIComplete && Date.now() - lastAIComplete < 4000)
      awayDuringReply = true;
    if (CAPTURE_TIER3) emitEvent("visibility", { state: document.visibilityState });
    if (document.visibilityState === "visible") markActivity();
  });

  setInterval(() => {
    if (!studyActive()) return;
    const gap = Date.now() - lastActivityAt;
    if (gap > 60000) { emitEvent("idle", { idle_ms: gap }); lastActivityAt = Date.now(); }
  }, 30000);

  document.addEventListener("click", (e) => {
    if (!studyActive()) return;
    try {
      const el = e.target.closest("button, [role=button]"); if (!el) return;
      const label = (el.getAttribute("aria-label") || el.innerText || "").toLowerCase();
      if (/regenerate|try again|retry/.test(label)) emitEvent("regenerate", {});
      else if (/^edit$|edit message/.test(label)) emitEvent("edit_message", {});
    } catch (e) {}
  }, true);

  // ================================================================
  // Messages FROM background (decisions made in the shadow-DOM widget,
  // which the background renders/controls; and state changes)
  // ================================================================
  chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
    (async () => {
      try {
        if (!m || !m.type) return;
        switch (m.type) {
          case "STATE_CHANGED":
            consentGiven = !!m.consentGiven;
            paused = !!m.paused;
            loggedIn = !!m.loggedIn;
            // re-resolve this conversation now that state changed
            await resolveConversationDecision();
            break;

          case "CONV_DECISION_SET":
            // background tells us the participant's choice for a chat
            if (m.conversation_id === CONV()) {
              convDecision = {
                decided: true,
                log: !!m.log,
                topic_id: m.topic_id || null,
                topic_label: m.topic_label || null,
                context: m.context || null,
              };
              askingConsent = false;
              consentDismissed = false;
              // The DOM may already hold earlier turns (mid-conversation
              // consent). Ingest what is visible first so the held queue and
              // the store agree, then release everything captured while the
              // participant was deciding.
              if (convDecision.log && convDecision.topic_id) {
                backfillVisibleTurns();
                flushPendingEvents();
                if (deferredAttachments) {
                  const items = deferredAttachments;
                  deferredAttachments = null;
                  handleAttachmentDetected(items);
                }
              } else {
                // answered "no": discard everything held for this chat
                pendingEvents.length = 0;
                pendingDropped = 0;
                deferredAttachments = null;
              }
            }
            break;

          case "ATTACHMENT_PERMISSION_SET":
            if (pendingAttachments) {
              const allow = !!m.allow_content;
              if (allow) {
                // Permission granted. Binaries are uploaded to Storage
                // first, then the event records where they landed. The
                // upload is awaited so the row and the object are never
                // out of step; a failure degrades to metadata with a
                // reason rather than claiming a file that is not there.
                const items = pendingAttachments;
                pendingAttachments = null;
                (async () => {
                  const cfg = await attCfg();
                  const out = [];
                  for (const it of items) {
                    const rec = {
                      kind: it.kind || null,
                      name: it.name || null,
                      size: it.size || null,
                      content_type: it.content_type || null,
                      text: it.text ? scrub(it.text) : null,
                      text_truncated: !!it.text_truncated,
                      text_full_len: it.text_full_len || null,
                      has_content: !!it.text,
                      storage_path: null,
                      sha256: null,
                      stored_bytes: null,
                      storage_error: null,
                      type_sniffed: false,
                    };
                    if (!it.file) {
                      rec.storage_error = "no_bytes";
                    } else {
                      try {
                        // Bytes are read once here: the sniff, the allowlist
                        // decision, the hash and the upload all use the same
                        // buffer, so a file is never read twice.
                        const prep = await prepareAttachment(cfg, it);
                        rec.sha256 = prep.sha;
                        // Recover the name and type the site never declared.
                        if (!rec.name) rec.name = prep.eff.name;
                        if (!rec.content_type) rec.content_type = prep.eff.content_type;
                        if (rec.size == null) rec.size = prep.eff.size;
                        rec.type_sniffed = prep.eff.sniffed;

                        const reject = attachmentRejection(cfg, prep.eff);
                        if (reject) {
                          rec.storage_error = reject;
                        } else {
                          const up = await uploadAttachment(cfg, it, prep);
                          if (up.ok) { rec.storage_path = up.path; rec.stored_bytes = up.bytes; }
                          else rec.storage_error = up.error;
                        }
                      } catch (e) { rec.storage_error = "exception"; }
                    }
                    out.push(rec);
                  }
                  emitEvent("attachment", {
                    logged: true,
                    items: out,
                    items_meta: items.map(sanitizeAttMeta),
                  });
                })();
              } else {
                // Declined: metadata only. Extracted text and the File
                // reference are discarded here and never reach the buffer,
                // the network, or Storage.
                emitEvent("attachment", {
                  logged: false,
                  reason: "declined",
                  items_meta: pendingAttachments.map(sanitizeAttMeta),
                });
                pendingAttachments = null;
              }
            }
            break;

          case "WIDGET_SHOW_CONSENT":
            try {
              LLWidget.showConsent(
                {
                  conversation_id: m.conversation_id, platform: m.platform,
                  topics: m.topics, contexts: m.contexts, suggestion: m.suggestion,
                  require_context: m.require_context,
                  allow_custom_topics: m.allow_custom_topics,
                },
                (res) => {
                  if (res.dismissed) {
                    // Not a decision. Re-ask on the next turn rather than
                    // leaving the conversation silently unlogged forever.
                    askingConsent = false;
                    consentDismissed = true;
                    return;
                  }
                  bg({
                    type: "CONSENT_WIDGET_RESULT",
                    platform: m.platform,
                    conversation_id: m.conversation_id,
                    log: !!res.log,
                    topic_id: res.topic_id || null,
                    topic_label: res.topic_label || null,
                    new_topic_label: res.new_topic_label || null,
                    context: res.context || null,
                  });
                }
              );
            } catch (e) { askingConsent = false; }
            break;

          case "WIDGET_SHOW_ATTACHMENT":
            try {
              LLWidget.showAttachment(
                { count: m.count, meta: m.meta },
                (res) => {
                  bg({ type: "ATTACHMENT_WIDGET_RESULT", allow_content: !!res.allow_content });
                }
              );
            } catch (e) {}
            break;

          case "SHOW_DEBUG":
            window.__LL_DEBUG__ = !!m.value;
            break;
        }
      } catch (e) { /* never throw back to background */ }
      finally { try { sendResponse && sendResponse({ ok: true }); } catch (e) {} }
    })();
    return true;
  });

  // ================================================================
  // Completeness sweep
  //   Walks every rendered message node and re-ingests it with its
  //   authoritative DOM position. Reconciliation makes this idempotent:
  //   a DOM copy cannot overwrite better network text, but it CAN supply a
  //   missing turn and correct a provisional index.
  //
  //   This is the completeness backstop for Gemini, whose transport is an
  //   obfuscated batchexecute payload with no parseable history endpoint.
  //   It also catches anything the stream missed on ChatGPT/Claude — e.g. a
  //   reply that finished while the service worker was asleep.
  //   Gemini turns remain verified=false, which is honest: completeness_audit
  //   will show them as DOM-grade rather than claiming network verification.
  // ================================================================
  const SWEEP_DELAYS = [2000, 8000, 30000];
  let sweepTimers = [];

  function clearSweeps() {
    for (const t of sweepTimers) clearTimeout(t);
    sweepTimers = [];
  }
  function scheduleSweeps() {
    clearSweeps();
    for (const d of SWEEP_DELAYS) {
      sweepTimers.push(setTimeout(() => {
        if (studyActive()) backfillVisibleTurns();
      }, d));
    }
  }

  // Periodic safety sweep: cheap, and the only thing standing between a
  // silently-broken parser and a lost semester of that student's data.
  setInterval(() => {
    if (!studyActive()) return;
    if (document.visibilityState !== "visible") return;
    // only when the conversation has been quiet for a moment
    if (Date.now() - lastActivityAt < 5000) return;
    backfillVisibleTurns();
  }, 60000);

  // When consent is granted mid-conversation, capture already-visible turns.
  function backfillVisibleTurns() {
    try {
      const nodes = DOM.msgNodes();
      nodes.forEach((n) => {
        const role = DOM.role(n);
        if (!role) return;
        tagTurnNode(n, role);
        ingestTurn({ role, text: nodeText(n), source: "dom", verified: false,
                     index: domPosition(n) });
      });
    } catch (e) {}
  }

  // ================================================================
  // SPA navigation: new conversation -> reset counters + re-resolve
  // ================================================================
  let lastPath = location.pathname;
  let lastConvId = CONV();

  setInterval(async () => {
    if (location.pathname === lastPath) return;
    const prev = lastPath;
    const prevConv = lastConvId;
    lastPath = location.pathname;
    const nowConv = CONV();
    lastConvId = nowConv;

    // A brand-new chat starts at "/" (conversation id "root") and the site
    // mints the real id only after the first message is sent. That is the
    // SAME conversation, so state must carry over — resetting here would
    // discard the very opening exchange the pre-consent queue exists to save.
    const isNewChatMint = (!prevConv || prevConv === "root") && nowConv && nowConv !== "root";

    if (isNewChatMint) {
      // Re-key, keep everything: store, held queue, indices.
      turnCounterConv = nowConv;
    } else {
      if (canLogNow()) emitEvent("navigation", { from: prev, to: location.pathname });
      resetConvCounters();
      nodeOrdinalCounter = -1;
      maxSeenOrdinal = -1;
      ordinalEnter.clear();
      askingConsent = false;
      consentDismissed = false;
      consentRetries = 0;
      if (consentRetryTimer) { clearTimeout(consentRetryTimer); consentRetryTimer = null; }
    }
    lastAIComplete = null;
    firstKeystrokeAt = null;

    await refreshState();
    await resolveConversationDecision();
    scheduleSweeps();
  }, 1000);

  // ================================================================
  // Startup
  // ================================================================
  async function start() {
    initScrollObserver();
    injectMain();
    try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    bindInput();
    await refreshState();
    await resolveConversationDecision();
    // observe existing message nodes for scroll-back tagging
    try {
      DOM.msgNodes().forEach((n) => { const r = DOM.role(n); if (r) tagTurnNode(n, r); });
    } catch (e) {}
    // If already decided to log, backfill any pre-existing turns.
    if (studyActive()) backfillVisibleTurns();
    scheduleSweeps();
  }

  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start);

  // Test hook: inert in production (the global is never set by the extension).
  // Exists so the integration suite can drive the REAL capture pipeline
  // instead of a reimplementation of it.
  try {
    if (typeof globalThis !== "undefined" && typeof globalThis.__LL_TEST_HOOK__ === "function") {
      globalThis.__LL_TEST_HOOK__({
        ingestTurn,
        emitEvent,
        flushPendingEvents,
        resolveConversationDecision,
        backfillVisibleTurns,
        domPosition,
        get state() {
          return {
            convDecision, consentGiven, paused, loggedIn,
            pendingCount: pendingEvents.length,
            pendingDropped, maxKnownIndex,
            turnStoreSize: turnStore.size,
            askingConsent, consentDismissed,
          };
        },
        setState(s) {
          if ("consentGiven" in s) consentGiven = s.consentGiven;
          if ("paused" in s) paused = s.paused;
          if ("loggedIn" in s) loggedIn = s.loggedIn;
          if ("convDecision" in s) convDecision = s.convDecision;
        },
        turns() { return [...turnStore.values()]; },
      });
    }
  } catch (e) {}
})();
