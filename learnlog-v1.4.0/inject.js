/* ============================================================
   LearnLog — inject.js  v1.0.0  (MAIN world, network capture)

   Purpose: capture the COMPLETE learner prompt and the COMPLETE
   LLM reply, exactly, with no summarisation or truncation.

   Completeness model (three sources, reconciled downstream):
     (1) STREAM      — the live SSE/stream of a reply as it generates.
                       Sealed verified=true ONLY on an explicit terminal
                       signal (finished_successfully / message_stream_complete
                       / message_stop / stop_reason). A dropped stream stays
                       verified=false.
     (2) CONV_FETCH  — the site's own "load full conversation" response
                       (opening/reloading/navigating a chat). This is the
                       server's complete stored copy = ground truth. Every
                       message in it is emitted with source=conv_fetch,
                       verified=true. This is the completeness BACKSTOP:
                       even if a live stream was missed or truncated, the
                       full text is recovered here.
     (3) DOM         — handled in content.js, last resort, verified=false.

   Reconciliation (content.js + DB): keyed on (conversation_id, role,
   turn_key). Longest cleanly-terminated copy wins; nothing is dropped.

   Also captures:
     - model identity (per AI turn) from request/response traffic
     - attachment PRESENCE (metadata only here; content is gated by a
       per-upload permission prompt handled in content.js)

   Inherited fixes from v0.8.x (kept):
     BUG-1 no self-set finished; BUG-2 replace op; BUG-3 SSE accumulation;
     BUG-4 Claude learner msg from request body.
   ============================================================ */
(() => {
  "use strict";
  if (window.__ll_inject_100__) return;
  window.__ll_inject_100__ = true;

  const host = location.hostname;
  const PLATFORM =
    host.includes("chatgpt.com") || host.includes("openai.com") ? "chatgpt" :
    host.includes("claude.ai") ? "claude" :
    host.includes("gemini.google.com") ? "gemini" : null;
  if (!PLATFORM) return;

  const DBG = () => !!window.__LL_DEBUG__;
  function dlog(...a) { if (DBG()) { try { console.log("[LL-inject]", ...a); } catch (e) {} } }
  function post(kind, data) {
    try { window.postMessage({ __ll: true, kind, data }, location.origin); } catch (e) {}
  }

  // ----------------------------------------------------------------
  // Endpoint matchers
  //   completion : the streaming reply endpoint (source = stream)
  //   history    : the "load full conversation" endpoint (source = conv_fetch)
  // ----------------------------------------------------------------
  const ENDPOINT = {
    chatgpt: {
      completion: (u) => /\/(backend-api|backend-anon)\/(f\/|lat\/|lab\/)?conversation(\b|\?)/.test(u)
                         && !/\/conversation\/[a-f0-9-]{16,}/.test(u),
      // GET /backend-api/conversation/<uuid>  -> full stored conversation
      history:    (u) => /\/(backend-api|backend-anon)\/conversation\/[a-f0-9-]{16,}(\b|\?|$)/.test(u),
    },
    claude: {
      completion: (u) => /\/chat_conversations\/[^/]+\/completion/.test(u) || /\/retry_completion/.test(u),
      // GET /api/organizations/<org>/chat_conversations/<uuid>?tree=true&rendering_mode=raw...
      history:    (u) => /\/chat_conversations\/[0-9a-f-]{16,}(\?|$)/.test(u) && !/\/completion/.test(u),
    },
    gemini: {
      completion: (u) => /StreamGenerate|GenerateContent|assistant\.lamda|batchexecute/.test(u),
      history:    (u) => false, // Gemini history is obfuscated; rely on stream + DOM
    },
  };

  const PUA = /[\ue200-\ue206]/g;

  // ---- string helpers ------------------------------------------------
  function stripPUA(s) { return typeof s === "string" ? s.replace(PUA, "") : s; }

  // ================================================================
  // SSE line accumulator (BUG-3 fix) — collects data: lines plus
  // continuation lines so embedded newlines in JSON values do not
  // shatter the parse.
  // ================================================================
  function sseEvents(raw) {
    const events = [];
    let cur = null;
    for (const line of raw.split("\n")) {
      if (line.startsWith("data:")) {
        if (cur !== null) events.push(cur);
        cur = line.slice(5);
      } else if (cur !== null && line.trim() !== "") {
        cur += "\n" + line;
      } else if (line.trim() === "" && cur !== null) {
        events.push(cur);
        cur = null;
      }
    }
    if (cur !== null) events.push(cur);
    return events;
  }

  // ================================================================
  // ChatGPT STREAM parser (reply as it generates)
  //   Returns { userMsg, aiText, finished, model }
  // ================================================================
  function parseChatGPT(raw) {
    let text = "", started = false, finished = false, userMsg = null, model = null;

    for (const raw_ev of sseEvents(raw)) {
      const payload = raw_ev.trim();
      if (!payload) continue;
      if (payload === "[DONE]") break;               // end of stream, NOT success
      if (payload === '"v1"' || payload === "v1") continue;

      let j;
      try { j = JSON.parse(payload); } catch (e) { continue; }

      // model slug often appears on the assistant skeleton / metadata
      try {
        const m = j?.v?.message?.metadata?.model_slug
               || j?.message?.metadata?.model_slug
               || j?.v?.message?.metadata?.default_model_slug;
        if (m && !model) model = m;
      } catch (e) {}

      if (j.type === "input_message" && j.input_message) {
        const parts = j.input_message.content?.parts;
        if (Array.isArray(parts)) userMsg = parts.filter(p => typeof p === "string").join("\n");
        continue;
      }
      if (j.o === "add" && j.v?.message?.author?.role === "assistant") {
        const parts = j.v.message.content?.parts;
        text = Array.isArray(parts) ? (parts[0] || "") : "";
        started = true;
        continue;
      }
      if (j.p === "/message/content/parts/0" && typeof j.v === "string") {
        if (j.o === "append") { text += j.v; started = true; }
        else if (j.o === "replace") { text = j.v; started = true; }
        continue;
      }
      if (j.p === undefined && typeof j.v === "string") {
        if (started) text += j.v;
        continue;
      }
      if (j.o === "patch" && Array.isArray(j.v)) {
        for (const op of j.v) {
          if (op.p === "/message/content/parts/0" && typeof op.v === "string") {
            if (op.o === "append") { text += op.v; started = true; }
            else if (op.o === "replace") { text = op.v; started = true; }
          }
          if (op.p === "/message/status" && op.v === "finished_successfully") finished = true;
        }
        continue;
      }
      if (j.p === undefined && Array.isArray(j.v)) {
        for (const op of j.v) {
          if (op.p === "/message/content/parts/0" && typeof op.v === "string") {
            if (op.o === "append") { text += op.v; started = true; }
            else if (op.o === "replace") { text = op.v; started = true; }
          }
        }
        continue;
      }
      if (j.type === "message_stream_complete") finished = true;
    }

    return { userMsg: userMsg ? userMsg.trim() : null, aiText: stripPUA(text).trim(), finished, model };
  }

  // ================================================================
  // ChatGPT HISTORY parser — full stored conversation (ground truth)
  // GET /backend-api/conversation/<uuid> returns a mapping of nodes.
  // We walk the mapping in order and emit every user/assistant message
  // complete. Each carries an ordinal so downstream can key/reconcile.
  // ================================================================
  function parseChatGPTHistory(raw) {
    const out = [];
    let j;
    try { j = JSON.parse(raw); } catch (e) { return out; }
    const mapping = j && j.mapping;
    if (!mapping || typeof mapping !== "object") return out;

    // Build order by following parent/children from the root.
    // Fallback: use create_time sort if the linked list is incomplete.
    const nodes = Object.values(mapping).filter(n => n && n.message);
    const withTime = nodes.map(n => {
      const msg = n.message;
      const role = msg.author && msg.author.role;
      let content = "";
      try {
        const parts = msg.content && msg.content.parts;
        if (Array.isArray(parts)) content = parts.filter(p => typeof p === "string").join("\n");
        else if (typeof msg.content?.text === "string") content = msg.content.text;
      } catch (e) {}
      const model = (msg.metadata && (msg.metadata.model_slug || msg.metadata.default_model_slug)) || null;
      return { role, content: stripPUA(content).trim(), t: msg.create_time || 0, model };
    }).filter(n => (n.role === "user" || n.role === "assistant") && n.content);

    withTime.sort((a, b) => (a.t || 0) - (b.t || 0));
    let ord = 0;
    for (const n of withTime) {
      out.push({
        role: n.role === "user" ? "learner" : "ai",
        text: n.content,
        ordinal: ord++,
        model: n.model,
      });
    }
    return out;
  }

  // ================================================================
  // Claude STREAM parser (AI reply only; learner msg via request body)
  // ================================================================
  function parseClaude(raw) {
    let text = "", finished = false, model = null;
    for (const raw_ev of sseEvents(raw)) {
      const payload = raw_ev.trim();
      try {
        const j = JSON.parse(payload);
        if (j.type === "content_block_delta" && j.delta && typeof j.delta.text === "string")
          text += j.delta.text;
        else if (typeof j.completion === "string")
          text += j.completion;
        if (j.model && !model) model = j.model;
        if (j.message && j.message.model && !model) model = j.message.model;
        if (j.type === "message_delta" && j.delta?.stop_reason) finished = true;
        if (j.type === "message_stop") finished = true;
      } catch (e) {}
    }
    return { userMsg: null, aiText: text.trim(), finished, model };
  }

  // ================================================================
  // Claude HISTORY parser — full stored conversation (ground truth)
  // GET .../chat_conversations/<uuid> returns { chat_messages: [...] }
  // with sender human/assistant and content blocks.
  // ================================================================
  function parseClaudeHistory(raw) {
    const out = [];
    let j;
    try { j = JSON.parse(raw); } catch (e) { return out; }
    const msgs = j && (j.chat_messages || j.messages);
    if (!Array.isArray(msgs)) return out;
    let ord = 0;
    for (const m of msgs) {
      const sender = m.sender || m.role;
      const role = (sender === "human" || sender === "user") ? "learner"
                 : (sender === "assistant") ? "ai" : null;
      if (!role) continue;
      let content = "";
      if (typeof m.text === "string" && m.text.trim()) {
        content = m.text;
      } else if (Array.isArray(m.content)) {
        content = m.content
          .filter(c => c && (c.type === "text" || typeof c.text === "string"))
          .map(c => c.text || "")
          .join("");
      }
      content = stripPUA(content).trim();
      if (!content) continue;
      out.push({ role, text: content, ordinal: ord++, model: m.model || null });
    }
    return out;
  }

  // ---- Claude learner message from POST body (BUG-4) -----------------
  function extractClaudeUserMsg(initBody) {
    try {
      if (!initBody || typeof initBody !== "string") return null;
      const body = JSON.parse(initBody);
      if (typeof body.prompt === "string" && body.prompt.trim()) return body.prompt.trim();
      if (Array.isArray(body.messages)) {
        for (let i = body.messages.length - 1; i >= 0; i--) {
          const m = body.messages[i];
          if (m.role !== "human" && m.role !== "user") continue;
          if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
          if (Array.isArray(m.content)) {
            const t = m.content.filter(c => c.type === "text").map(c => c.text).join("");
            if (t.trim()) return t.trim();
          }
        }
      }
    } catch (e) {}
    return null;
  }

  // ---- attachment detection, WITH content where the site exposes it ----
  // Two sources:
  //   (a) the completion request body — Claude ships the extracted text of
  //       text-like uploads inline as `extracted_content`, so the real
  //       content is available with no extra request.
  //   (b) FormData uploads — intercepted separately below.
  // Content is emitted to the isolated world but is NOT stored unless the
  // participant grants per-upload permission; see content.js.

  function capText(s) {
    if (typeof s !== "string") return null;
    if (s.length <= ATT_TEXT_CAP) return { text: s, truncated: false, full_len: s.length };
    return { text: s.slice(0, ATT_TEXT_CAP), truncated: true, full_len: s.length };
  }

  function detectAttachments(initBody) {
    try {
      if (!initBody || typeof initBody !== "string") return null;
      const body = JSON.parse(initBody);
      const found = [];

      // Claude: attachments[] carries file_name/file_size and often
      // extracted_content (the text of the uploaded document).
      if (Array.isArray(body.attachments)) {
        for (const a of body.attachments) {
          const c = capText(a.extracted_content || a.content || null);
          found.push({
            kind: "attachment",
            name: a.file_name || a.name || null,
            size: a.file_size || null,
            content_type: a.file_type || a.content_type || null,
            text: c ? c.text : null,
            text_truncated: c ? c.truncated : false,
            text_full_len: c ? c.full_len : null,
          });
        }
      }
      if (Array.isArray(body.files)) {
        for (const f of body.files) {
          found.push({
            kind: "file",
            name: (typeof f === "string" ? null : (f.file_name || f.name || null)),
            size: (typeof f === "object" && f) ? (f.file_size || null) : null,
            content_type: null, text: null,
          });
        }
      }

      // ChatGPT: multimodal parts reference uploaded assets by pointer.
      if (Array.isArray(body.messages)) {
        for (const m of body.messages) {
          const parts = m && m.content && m.content.parts;
          if (Array.isArray(parts)) {
            for (const p of parts) {
              if (p && typeof p === "object" && (p.asset_pointer || p.content_type)) {
                found.push({
                  kind: "media",
                  name: p.name || null,
                  size: p.size_bytes || null,
                  content_type: p.content_type || null,
                  text: null,
                });
              }
            }
          }
        }
      }
      return found.length ? found : null;
    } catch (e) { return null; }
  }

  // ---- FormData upload interception -----------------------------------
  // The general path: when the site uploads a file it POSTs multipart form
  // data. We read the File AFTER dispatching the request (the object stays
  // readable), so capture never delays or alters the upload.
  //
  // v1.2.0: binaries are no longer discarded. The File object itself is
  // handed to the isolated world via postMessage, whose structured-clone
  // algorithm carries File/Blob natively — no base64, no copy. The isolated
  // world then uploads it to Supabase Storage ONLY if the participant grants
  // per-upload permission. Bytes never leave the browser before that.
  const ATT_TEXT_CAP = 100000;          // chars; protects the DB from huge pastes

  const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-yaml|x-sh|sql|csv))/i;
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|jsx|ts|tsx|py|c|h|cpp|hpp|cc|java|kt|rs|go|rb|php|sh|bash|zsh|sql|ini|cfg|conf|toml|log|tex|r|m|swift|dts|overlay|kconfig)$/i;

  function isTextual(file) {
    if (!file) return false;
    if (file.type && TEXTUAL.test(file.type)) return true;
    if (file.name && TEXT_EXT.test(file.name)) return true;
    return false;
  }

  // Deliberately permissive here. inject.js runs in the PAGE's world and is
  // the least trustworthy place to enforce policy, so it forwards anything
  // file-shaped and lets content.js — which can read the real config — decide
  // what is actually stored. Forwarding a File is not storing it.
  function fileMeta(v) {
    return {
      kind: "upload",
      name: v.name || null,
      size: typeof v.size === "number" ? v.size : null,
      content_type: v.type || null,
      text: null, text_truncated: false, text_full_len: null,
    };
  }

  async function harvestFiles(files, where) {
    try {
      const items = [];
      for (const v of files) {
        if (!v || typeof v !== "object" || typeof v.arrayBuffer !== "function") continue;
        const meta = fileMeta(v);
        // Text is still extracted inline: it is what the CQDI pipeline reads
        // directly, and it keeps working even if Storage is switched off.
        if (isTextual(v) && v.size != null && v.size <= 2 * 1024 * 1024) {
          try {
            const t = await v.text();
            const c = capText(t);
            if (c) { meta.text = c.text; meta.text_truncated = c.truncated; meta.text_full_len = c.full_len; }
          } catch (e) {}
        }
        // The File rides alongside the metadata. postMessage structured-clones
        // it; it is not serialised into JSON anywhere on this path.
        meta.file = v;
        items.push(meta);
      }
      if (items.length) {
        dlog(where, "attachments", items.length);
        post("attachment_detected", { items, ts: Date.now() });
      }
    } catch (e) { dlog("harvestFiles error", e && e.message); }
  }

  async function harvestFormData(fd, where) {
    try {
      const files = [];
      for (const [, v] of fd.entries()) {
        if (v && typeof v === "object" && typeof v.arrayBuffer === "function") files.push(v);
      }
      if (files.length) await harvestFiles(files, where);
    } catch (e) { dlog("harvestFormData error", e && e.message); }
  }

  // ---- raw binary upload interception ---------------------------------
  // ChatGPT does NOT use multipart for attachments: it requests a presigned
  // URL from /backend-api/files and then PUTs the raw bytes straight to blob
  // storage. That body is a File/Blob, not FormData, so it fell through the
  // FormData branch entirely — which is why ChatGPT attachments produced no
  // row at all rather than a row without content.
  function harvestRawBody(body, url, method, where) {
    try {
      if (!body || typeof body !== "object") return;
      if (typeof FormData !== "undefined" && body instanceof FormData) return;   // handled above
      if (typeof body.arrayBuffer !== "function") return;                        // not Blob-like
      const m = String(method || "").toUpperCase();
      if (m !== "PUT" && m !== "POST") return;
      if (!body.size) return;

      // A Blob has no filename; recover one from the presigned URL path so
      // the extension is still recorded for the allowlist decision.
      let name = body.name || null;
      if (!name) {
        try {
          const clean = String(url || "").split("?")[0].split("#")[0];
          const last = clean.substring(clean.lastIndexOf("/") + 1);
          if (last && /\.[a-z0-9]{1,8}$/i.test(last)) name = decodeURIComponent(last);
        } catch (e) {}
      }
      const f = { name, size: body.size, type: body.type || null, arrayBuffer: () => body.arrayBuffer(), text: () => body.text() };
      const meta = fileMeta(f);
      meta.file = body;
      meta.via = "raw_body";
      dlog(where, "raw upload", name, body.size);
      post("attachment_detected", { items: [meta], ts: Date.now() });
    } catch (e) { dlog("harvestRawBody error", e && e.message); }
  }

  // ================================================================
  // Gemini STREAM parser (low confidence — obfuscated batchexecute)
  // ================================================================
  // Gemini's transport is an obfuscated batchexecute payload, so the reply is
  // recovered heuristically (longest plausible string) and always marked
  // low-confidence. Model identity is not present in the stream in a stable
  // form, so it is read from the UI instead (see content.js geminiModel()).
  const GEMINI_MODEL_HINT = /\b(gemini[- ]?[0-9.]+[a-z-]*(?:\s?(?:pro|flash|ultra|nano))?)\b/i;
  function parseGemini(raw) {
    const cand = [];
    for (let line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("[") && !t.startsWith("{")) continue;
      try { collect(JSON.parse(t), cand); } catch (e) {}
    }
    const best = cand.filter(s => s.length > 40).sort((a, b) => b.length - a.length)[0];
    let model = null;
    for (const s of cand) {
      const m = s.match(GEMINI_MODEL_HINT);
      if (m) { model = m[1].toLowerCase().replace(/\s+/g, "-"); break; }
    }
    return { userMsg: null, aiText: best || "", finished: false, low: true, model };
  }
  function collect(n, out) {
    if (typeof n === "string") { if (n.length > 1) out.push(n); }
    else if (Array.isArray(n)) for (const x of n) collect(x, out);
  }

  const STREAM_PARSER  = { chatgpt: parseChatGPT,        claude: parseClaude,        gemini: parseGemini }[PLATFORM];
  const HISTORY_PARSER = { chatgpt: parseChatGPTHistory, claude: parseClaudeHistory, gemini: null }[PLATFORM];

  // ================================================================
  // Emit a parsed STREAM reply/prompt
  // ================================================================
  function emitStream(raw, where) {
    if (!raw) { dlog("empty stream raw from", where); return; }
    let r;
    try { r = STREAM_PARSER(raw); } catch (e) { dlog("stream parse error", where, e && e.message); return; }
    dlog(where, "stream userMsg=", r.userMsg ? r.userMsg.slice(0, 40) : null,
         "aiLen=", r.aiText ? r.aiText.length : 0, "finished=", r.finished, "model=", r.model);
    if (r.userMsg)
      post("turn", { role: "learner", text: r.userMsg, source: "stream", capture_method: "network", verified: true, ts: Date.now() });
    if (r.aiText && r.aiText.length > 0)
      post("turn", {
        role: "ai", text: r.aiText, source: "stream", capture_method: "network",
        verified: !!r.finished && !r.low, model: r.model || null, ts: Date.now(),
      });
  }

  // ================================================================
  // Emit a parsed HISTORY (full conversation) — completeness backstop
  // ================================================================
  function emitHistory(raw, where) {
    if (!raw || !HISTORY_PARSER) return;
    let arr;
    try { arr = HISTORY_PARSER(raw); } catch (e) { dlog("history parse error", where, e && e.message); return; }
    if (!arr || !arr.length) { dlog("history empty from", where); return; }
    dlog(where, "history messages=", arr.length);
    post("history_batch", {
      messages: arr,           // [{role, text, ordinal, model}]
      source: "conv_fetch",
      capture_method: "network",
      verified: true,
      ts: Date.now(),
    });
  }

  // ================================================================
  // Robust stream reader (does not disturb the site's own consumption)
  // ================================================================
  async function drainReadable(stream, handler, where) {
    try {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
      buf += dec.decode();
      handler(buf, where);
    } catch (e) { dlog("drain error", where, e && e.message); }
  }

  // Choose a non-destructive copy of the response body.
  function cloneBody(resp, where) {
    try { return resp.clone().body; }
    catch (e1) {
      try { const [a] = resp.body.tee(); return a; }
      catch (e2) { dlog("clone+tee failed", where, e2 && e2.message); return null; }
    }
  }

  // ================================================================
  // fetch wrapper
  // ================================================================
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    let url = "", method = "GET";
    try {
      url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
      method = (args[1] && args[1].method) || (args[0] && args[0].method) || "GET";
    } catch (e) {}

    const EP = ENDPOINT[PLATFORM] || {};
    const isCompletion = url && EP.completion && EP.completion(url);
    const isHistory    = url && EP.history && EP.history(url);

    // --- capture outgoing prompt + attachments BEFORE sending ---
    if (isCompletion) {
      try {
        const init = args[1] || {};
        const body = typeof init.body === "string" ? init.body
          : (init.body instanceof URLSearchParams ? init.body.toString() : null);

        if (PLATFORM === "claude") {
          const learnerText = extractClaudeUserMsg(body);
          if (learnerText)
            post("turn", { role: "learner", text: learnerText, source: "stream", capture_method: "network", verified: true, ts: Date.now() });
        }
        const atts = detectAttachments(body);
        if (atts) post("attachment_detected", { items: atts, ts: Date.now() });
      } catch (e) { dlog("prebody read error", e && e.message); }
    }

    // FormData upload on any endpoint (file attachments). Harvested after
    // dispatch so the upload itself is never delayed.
    try {
      const init = args[1] || {};
      const b = init.body;
      if (b && typeof FormData !== "undefined" && b instanceof FormData) {
        harvestFormData(b, "fetch-upload:" + PLATFORM);
      } else if (b) {
        harvestRawBody(b, url, method, "fetch-rawupload:" + PLATFORM);
      }
    } catch (e) {}

    const resp = await origFetch.apply(this, args);

    try {
      if (isCompletion && resp && resp.body) {
        const s = cloneBody(resp, "fetch-completion:" + PLATFORM);
        if (s) drainReadable(s, emitStream, "fetch-completion:" + PLATFORM);
      } else if (isHistory && resp && resp.body && HISTORY_PARSER) {
        const s = cloneBody(resp, "fetch-history:" + PLATFORM);
        if (s) drainReadable(s, emitHistory, "fetch-history:" + PLATFORM);
      }
    } catch (e) { dlog("fetch handler error", e && e.message); }

    return resp;
  };

  // ================================================================
  // XMLHttpRequest wrapper (belt and suspenders)
  // ================================================================
  try {
    const OrigXHR = window.XMLHttpRequest;
    if (OrigXHR) {
      const open = OrigXHR.prototype.open;
      const send = OrigXHR.prototype.send;
      OrigXHR.prototype.open = function (method, url, ...rest) {
        this.__ll_url = url; this.__ll_method = method;
        return open.call(this, method, url, ...rest);
      };
      OrigXHR.prototype.send = function (...a) {
        try {
          if (a[0] && typeof FormData !== "undefined" && a[0] instanceof FormData) {
            harvestFormData(a[0], "xhr-upload:" + PLATFORM);
          } else if (a[0] && typeof a[0] === "object") {
            harvestRawBody(a[0], this.__ll_url, this.__ll_method, "xhr-rawupload:" + PLATFORM);
          }
        } catch (e) {}
        try {
          const url = this.__ll_url || "";
          const EP = ENDPOINT[PLATFORM] || {};
          const isCompletion = url && EP.completion && EP.completion(url);
          const isHistory    = url && EP.history && EP.history(url);

          if (isCompletion) {
            const body = (typeof a[0] === "string") ? a[0] : null;
            if (PLATFORM === "claude") {
              const learnerText = extractClaudeUserMsg(body);
              if (learnerText) post("turn", { role: "learner", text: learnerText, source: "stream", capture_method: "network", verified: true, ts: Date.now() });
            }
            const atts = detectAttachments(body);
            if (atts) post("attachment_detected", { items: atts, ts: Date.now() });
            this.addEventListener("load", () => { try { emitStream(this.responseText, "xhr-completion:" + PLATFORM); } catch (e) {} });
          } else if (isHistory && HISTORY_PARSER) {
            this.addEventListener("load", () => { try { emitHistory(this.responseText, "xhr-history:" + PLATFORM); } catch (e) {} });
          }
        } catch (e) {}
        return send.apply(this, a);
      };
    }
  } catch (e) { dlog("xhr wrap failed", e && e.message); }

  post("inject_ready", { platform: PLATFORM, version: "1.4.0" });
  console.log("[LL-inject] v1.0.0 ACTIVE on", PLATFORM, "— window.__LL_DEBUG__=true for logs");
})();
