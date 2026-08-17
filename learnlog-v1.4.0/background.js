/* ============================================================
   LearnLog — background.js  v1.4.0  (MV3 service worker)

   Adds over v0.8.x:
     - Supabase email/password AUTH (login = cross-device identity).
       The participant id is the Supabase user id, so the same login on
       any browser/device resolves to the same participant.
     - Per-conversation consent + topic binding store.
     - Topic list management (create / list), backed by Supabase and
       mirrored in chrome.storage for offline resilience. v1.1.0: the list
       now also carries the admin's PRESET topics, which every participant
       sees and none can edit.
     - v1.1.0: learning context (tutorial / self_study / lab / lecture),
       chosen with the topic and stamped on every row of that chat.
     - Routing of consent + attachment-permission prompts to the tab's
       shadow-DOM widget, and receipt of the participant's decisions.
     - Related-topic suggestion for new chats (keyword overlap).
     - Existing IndexedDB buffer + batched flush, now with auth headers
       and per-row participant/topic stamping.
   ============================================================ */

import { CONFIG, isConfigured } from "./config.js";

// ================================================================
// IndexedDB buffer (offline-safe)
// ================================================================
const DB = "learnlog3", VER = 1, STORE = "buffer";
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
// Hard cap on the local buffer. A participant who is offline or signed out
// for weeks would otherwise grow this without limit until Chrome throws a
// quota error and every subsequent event vanished with no signal at all.
// At the cap we drop the OLDEST events (already-uploaded data is gone from
// the buffer, so the oldest surviving rows are the least recoverable anyway)
// and record the loss so it is visible rather than silent.
const BUFFER_MAX = 20000;
const BUFFER_TRIM = 2000;

async function bufferAdd(ev) {
  const db = await openDB();
  try {
    await new Promise((res, rej) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).add(ev);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error("abort"));
    });
  } catch (e) {
    // Most likely QuotaExceededError. Trim and retry once.
    await bufferTrim(BUFFER_TRIM);
    try {
      await new Promise((res, rej) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).add(ev);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    } catch (e2) {
      const h = await getHealth();
      await setHealth({ droppedLocal: (h.droppedLocal || 0) + 1, lastError: "buffer_write_failed" });
      return false;
    }
  }

  // Proactive cap so we rarely reach the quota error path at all.
  const n = await bufferCount();
  if (n > BUFFER_MAX) await bufferTrim(BUFFER_TRIM);
  return true;
}

// Delete the N oldest buffered events (autoIncrement key = insertion order).
async function bufferTrim(n) {
  try {
    const oldest = await bufferTake(n);
    if (!oldest.length) return 0;
    await bufferDelete(oldest.map((e) => e.id));
    const h = await getHealth();
    await setHealth({
      droppedLocal: (h.droppedLocal || 0) + oldest.length,
      lastError: "buffer_trimmed",
    });
    return oldest.length;
  } catch (e) { return 0; }
}
async function bufferTake(n) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll(undefined, n);
    req.onsuccess = () => res(req.result || []); req.onerror = () => rej(req.error);
  });
}
async function bufferDelete(ids) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readwrite");
    const os = tx.objectStore(STORE);
    ids.forEach((id) => os.delete(id));
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}
async function bufferCount() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).count();
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
}

// ================================================================
// Auth state (Supabase GoTrue, email + password)
// ================================================================
async function getAuth() {
  const d = await chrome.storage.local.get([
    "access_token", "refresh_token", "user_id", "user_email", "token_expires_at",
  ]);
  return {
    access_token: d.access_token || null,
    refresh_token: d.refresh_token || null,
    user_id: d.user_id || null,
    user_email: d.user_email || null,
    token_expires_at: d.token_expires_at || 0,
  };
}
async function setAuth(obj) { await chrome.storage.local.set(obj); }
async function clearAuth() {
  await chrome.storage.local.remove([
    "access_token", "refresh_token", "user_id", "user_email", "token_expires_at",
  ]);
}

async function authFetch(path, body, method = "POST") {
  const url = CONFIG.SUPABASE_URL + path;
  const r = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "apikey": CONFIG.SUPABASE_ANON_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { ok: r.ok, status: r.status, json };
}

// The participant's cohort. Entered at sign-in, validated against
// public.studies, and thereafter the key that decides which topics and
// contexts they see and what every event row is stamped with.
async function getStudyId() {
  const d = await chrome.storage.local.get(["study_id"]);
  return d.study_id || CONFIG.STUDY_ID || null;
}

// Validation is not optional. A participant who typed "btech2026" instead of
// "btech-2026" would otherwise sign in happily, see an empty topic list, and
// have every row stamped with a cohort that does not exist — silent data
// corruption that only surfaces at analysis time.
async function validateStudyId(token, studyId) {
  try {
    const r = await fetch(
      `${CONFIG.SUPABASE_URL}/rest/v1/studies?select=id,label,active&id=eq.${encodeURIComponent(studyId)}&active=eq.true`,
      { headers: { "apikey": CONFIG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + token } }
    );
    if (!r.ok) return { ok: false, error: "unreachable" };
    const rows = await r.json();
    if (Array.isArray(rows) && rows.length) return { ok: true, study: rows[0] };
    return { ok: false, error: "unknown_study" };
  } catch (e) { return { ok: false, error: "unreachable" }; }
}

async function login(email, password, studyId) {
  try {
    const sid = (studyId || "").trim();
    if (!sid) return { ok: false, error: "study_id_required" };

    const { ok, json } = await authFetch(CONFIG.AUTH.TOKEN_PATH, { email, password });
    if (!ok || !json || !json.access_token) {
      return { ok: false, error: (json && (json.error_description || json.msg || json.error)) || "Login failed" };
    }

    // Validated with the fresh token BEFORE the session is committed. A bad
    // study id must leave no signed-in state behind, or the participant ends
    // up half-authenticated with no cohort.
    const v = await validateStudyId(json.access_token, sid);
    if (!v.ok) {
      return {
        ok: false,
        error: v.error === "unknown_study" ? "unknown_study" : "study_check_failed",
      };
    }

    await setAuth({
      access_token: json.access_token,
      refresh_token: json.refresh_token,
      user_id: json.user && json.user.id,
      user_email: json.user && json.user.email,
      token_expires_at: Date.now() + (json.expires_in ? json.expires_in * 1000 : 3600 * 1000),
    });
    await chrome.storage.local.set({ study_id: sid, study_label: v.study.label || sid });
    // A different cohort means a different list; drop caches from the old one
    // rather than showing another group's topics until the next fetch.
    await chrome.storage.local.remove(["topics_cache", "contexts_cache"]);
    await broadcastState();
    return { ok: true, study_id: sid, study_label: v.study.label || sid };
  } catch (e) { return { ok: false, error: String(e) }; }
}

// One account per email address.
//
// Supabase already enforces uniqueness on auth.users.email, so a second
// signup can never create a second participant id for the same address —
// the database constraint, not this function, is what guarantees that.
//
// What this function fixes is the CONFUSION. To avoid leaking which email
// addresses are registered, GoTrue answers a duplicate signup with HTTP 200
// and a decoy user object: an empty `identities` array and no session. The
// old code read that as "created, needs confirmation", so a participant who
// forgot they had signed up was told to check their email for a message that
// would never arrive — and would try again, and again.
//
// The decoy is identifiable: a genuinely new user always comes back with at
// least one identity. Detecting it lets us say the true thing, which is
// "this email already has an account, sign in instead".
function isExistingUserDecoy(json) {
  if (!json || !json.user) return false;
  if (json.access_token) return false;                 // real new session
  return Array.isArray(json.user.identities) && json.user.identities.length === 0;
}

async function signup(email, password) {
  try {
    const { ok, json } = await authFetch(CONFIG.AUTH.SIGNUP_PATH, { email, password });
    if (!ok) {
      const msg = (json && (json.msg || json.error_description || json.message)) || "Signup failed";
      // Some GoTrue versions do return an explicit error for a duplicate.
      if (/already regist|already exist|user exists/i.test(msg)) {
        return { ok: false, error: "email_in_use" };
      }
      return { ok: false, error: msg };
    }
    if (isExistingUserDecoy(json)) return { ok: false, error: "email_in_use" };

    // Some projects require email confirmation; if a session is returned, store it.
    if (json && json.access_token) {
      await setAuth({
        access_token: json.access_token,
        refresh_token: json.refresh_token,
        user_id: json.user && json.user.id,
        user_email: json.user && json.user.email,
        token_expires_at: Date.now() + (json.expires_in ? json.expires_in * 1000 : 3600 * 1000),
      });
    }
    await broadcastState();
    return { ok: true, needs_confirmation: !(json && json.access_token) };
  } catch (e) { return { ok: false, error: String(e) }; }
}

async function refreshToken() {
  const a = await getAuth();
  if (!a.refresh_token) return false;
  try {
    const { ok, json } = await authFetch(CONFIG.AUTH.REFRESH_PATH, { refresh_token: a.refresh_token });
    if (!ok || !json || !json.access_token) return false;
    await setAuth({
      access_token: json.access_token,
      refresh_token: json.refresh_token || a.refresh_token,
      token_expires_at: Date.now() + (json.expires_in ? json.expires_in * 1000 : 3600 * 1000),
    });
    return true;
  } catch (e) { return false; }
}

async function validToken() {
  const a = await getAuth();
  if (!a.access_token) return null;
  if (a.token_expires_at && Date.now() > a.token_expires_at - 60000) {
    const ok = await refreshToken();
    if (!ok) return null;
    return (await getAuth()).access_token;
  }
  return a.access_token;
}

async function logout() {
  const token = await validToken();
  try {
    if (token) {
      await fetch(CONFIG.SUPABASE_URL + CONFIG.AUTH.LOGOUT_PATH, {
        method: "POST",
        headers: { "apikey": CONFIG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + token },
      });
    }
  } catch (e) {}
  await clearAuth();
  // Clear the cohort and its cached lists too. On a shared lab machine the
  // next participant must not inherit the previous one's topics — or worse,
  // have their events stamped with the previous cohort.
  await chrome.storage.local.remove(["study_id", "study_label", "topics_cache", "contexts_cache"]);
  await broadcastState();
}

// ================================================================
// Global study state
// ================================================================
async function getState() {
  const d = await chrome.storage.local.get(["consentGiven", "paused"]);
  const a = await getAuth();
  return {
    consentGiven: !!d.consentGiven,
    paused: !!d.paused,
    loggedIn: !!a.user_id,
    user_id: a.user_id || null,
    user_email: a.user_email || null,
  };
}

async function broadcastState() {
  const s = await getState();
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: [
      "https://chatgpt.com/*", "https://chat.openai.com/*",
      "https://claude.ai/*", "https://gemini.google.com/*",
    ]});
  } catch (e) {}
  for (const t of tabs) {
    try {
      chrome.tabs.sendMessage(t.id, {
        type: "STATE_CHANGED",
        consentGiven: s.consentGiven, paused: s.paused, loggedIn: s.loggedIn,
      }).catch(() => {});
    } catch (e) {}
  }
}

// ================================================================
// Per-conversation decision store
//   key: platform + ":" + conversation_id
//   val: { decided, log, topic_id, topic_label, ts }
// Kept in chrome.storage.local under "conv_decisions".
// ================================================================
async function getDecisions() {
  const d = await chrome.storage.local.get(["conv_decisions"]);
  return d.conv_decisions || {};
}
async function setDecision(platform, convId, val) {
  const all = await getDecisions();
  all[platform + ":" + convId] = { ...val, ts: Date.now() };
  await chrome.storage.local.set({ conv_decisions: all });
}
async function getDecision(platform, convId) {
  const all = await getDecisions();
  return all[platform + ":" + convId] || null;
}

// ================================================================
// Topics
//   Stored server-side (table: topics) keyed to the auth user, mirrored
//   locally under "topics_cache" for offline use. Each topic:
//     { id, label, keywords:[...], created_at }
// ================================================================
async function getTopicsCache() {
  const d = await chrome.storage.local.get(["topics_cache"]);
  return d.topics_cache || [];
}
async function setTopicsCache(list) {
  await chrome.storage.local.set({ topics_cache: list });
}

// One request returns both kinds of topic: the admin's PRESET topics
// (is_preset = true, no owner) and this participant's own. The RLS select
// policy is what decides which rows come back, so the client does not need
// — and must not be trusted with — any filtering of its own.
//
// Ordering is done server-side so every participant sees the identical list
// in the identical order: presets first, in the admin's sort_order, then the
// participant's own topics newest-first.
async function fetchTopicsFromServer() {
  const token = await validToken();
  if (!token || !isConfigured()) return null;
  const sid = await getStudyId();
  if (!sid) return null;
  try {
    const r = await fetch(
      `${CONFIG.SUPABASE_URL}/rest/v1/topics` +
        `?select=id,label,keywords,created_at,is_preset,sort_order,active,study_id` +
        `&active=eq.true` +
        // This cohort's topics, plus anything marked shared (study_id null).
        // The participant's OWN topics also carry a null study_id and stay
        // visible; RLS is what keeps them private to them.
        `&or=(study_id.eq.${encodeURIComponent(sid)},study_id.is.null)` +
        `&order=is_preset.desc,sort_order.asc.nullslast,created_at.desc`,
      { headers: {
        "apikey": CONFIG.SUPABASE_ANON_KEY,
        "Authorization": "Bearer " + token,
      }}
    );
    if (!r.ok) return null;
    const rows = await r.json();
    if (Array.isArray(rows)) { await setTopicsCache(rows); return rows; }
    return null;
  } catch (e) { return null; }
}

// ---- learning contexts (server-controlled, exactly like preset topics) ----
// The list lives in public.contexts and is read-only to participants, so it
// can be changed mid-study with no rebuild. It is cached locally so a chat
// can still be classified when the network is down — an unclassifiable chat
// would otherwise be an unloggable chat.
//
// CONFIG.CONTEXTS remains as the seed for a first run before any fetch has
// succeeded, so a fresh install on a flaky connection is never left with an
// empty picker.
async function getContextsCache() {
  const d = await chrome.storage.local.get(["contexts_cache"]);
  const c = d.contexts_cache;
  return Array.isArray(c) && c.length ? c : (CONFIG.CONTEXTS || []);
}
async function setContextsCache(list) {
  await chrome.storage.local.set({ contexts_cache: list });
}

async function fetchContextsFromServer() {
  const token = await validToken();
  if (!token || !isConfigured()) return null;
  const sid = await getStudyId();
  if (!sid) return null;
  try {
    const r = await fetch(
      `${CONFIG.SUPABASE_URL}/rest/v1/contexts` +
        `?select=id,label,sort_order,active,study_id` +
        `&active=eq.true` +
        // Same rule as topics: this cohort's, plus the shared ones.
        `&or=(study_id.eq.${encodeURIComponent(sid)},study_id.is.null)` +
        `&order=sort_order.asc.nullslast,id.asc`,
      { headers: {
        "apikey": CONFIG.SUPABASE_ANON_KEY,
        "Authorization": "Bearer " + token,
      }}
    );
    if (!r.ok) return null;
    const rows = await r.json();
    // An empty list is treated as a failed fetch, not as "no contexts". An
    // admin mid-edit must never silently strip every option from the prompt.
    if (Array.isArray(rows) && rows.length) { await setContextsCache(rows); return rows; }
    return null;
  } catch (e) { return null; }
}

// Validates a context arriving from the content script, which runs in a page
// the study does not control and is therefore untrusted. Checked against the
// live list, falling back to the cache, then to the bundled seed — so a
// context that was valid when the participant chose it stays acceptable even
// if the fetch fails on the way back.
async function validContext(v) {
  if (typeof v !== "string" || !v) return null;
  const list = await getContextsCache();
  if (list.some((c) => c && c.id === v)) return v;
  // A retired context is still a legitimate answer if it was on screen when
  // the participant answered; only an unknown value is rejected.
  const seed = CONFIG.CONTEXTS || [];
  return seed.some((c) => c && c.id === v) ? v : null;
}

async function createTopic(label) {
  const token = await validToken();
  const a = await getAuth();
  const keywords = deriveKeywords(label);
  const local = { id: "local-" + Date.now().toString(36), label, keywords, created_at: new Date().toISOString() };
  if (!token || !isConfigured()) {
    // offline: keep locally; will need a re-sync path in a later pass
    const list = await getTopicsCache(); list.unshift(local); await setTopicsCache(list);
    return local;
  }
  try {
    const r = await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/topics`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": CONFIG.SUPABASE_ANON_KEY,
        "Authorization": "Bearer " + token,
        "Prefer": "return=representation",
      },
      body: JSON.stringify([{ user_id: a.user_id, label, keywords }]),
    });
    if (r.ok) {
      const rows = await r.json();
      const created = Array.isArray(rows) && rows[0] ? rows[0] : local;
      const list = await getTopicsCache(); list.unshift(created); await setTopicsCache(list);
      return created;
    }
  } catch (e) {}
  const list = await getTopicsCache(); list.unshift(local); await setTopicsCache(list);
  return local;
}

// ================================================================
// Local -> server topic reconciliation (fix H3)
// A topic created while offline gets a provisional "local-…" id. Left alone
// it never becomes a real row, so topic_streams_v joins to nothing and every
// turn recorded under it is orphaned from its topic. On reconnect we create
// the real topic and rewrite every reference: the cache, the per-conversation
// decisions, and any events still sitting in the local buffer.
// ================================================================
async function reconcileLocalTopics() {
  const token = await validToken();
  if (!token || !isConfigured()) return 0;
  const a = await getAuth();
  if (!a.user_id) return 0;

  const cache = await getTopicsCache();
  const locals = cache.filter((t) => t && typeof t.id === "string" && t.id.startsWith("local-"));
  if (!locals.length) return 0;

  let fixed = 0;
  for (const lt of locals) {
    try {
      const r = await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/topics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CONFIG.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token,
          "Prefer": "return=representation",
        },
        body: JSON.stringify([{ user_id: a.user_id, label: lt.label, keywords: lt.keywords || [] }]),
      });
      if (!r.ok) continue;
      const rows = await r.json();
      const real = Array.isArray(rows) && rows[0];
      if (!real || !real.id) continue;
      await remapTopicId(lt.id, real.id);
      fixed++;
    } catch (e) { /* try again next cycle */ }
  }
  if (fixed) await fetchTopicsFromServer();
  return fixed;
}

async function remapTopicId(oldId, newId) {
  // cache
  const cache = await getTopicsCache();
  await setTopicsCache(cache.map((t) => (t && t.id === oldId ? { ...t, id: newId } : t)));

  // per-conversation decisions
  const all = await getDecisions();
  let touched = false;
  for (const k of Object.keys(all)) {
    if (all[k] && all[k].topic_id === oldId) { all[k].topic_id = newId; touched = true; }
  }
  if (touched) await chrome.storage.local.set({ conv_decisions: all });

  // events still buffered locally
  try {
    const db = await openDB();
    await new Promise((res, rej) => {
      const tx = db.transaction(STORE, "readwrite");
      const os = tx.objectStore(STORE);
      const req = os.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        const v = cur.value;
        if (v && v.topic_id === oldId) { v.topic_id = newId; cur.update(v); }
        cur.continue();
      };
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (e) {}
}

function deriveKeywords(text) {
  const stop = new Set(["the","a","an","and","or","of","to","in","on","for","with","how","what","why","is","are","do","does","i","my","me","we","our","this","that","it","about"]);
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 2 && !stop.has(w))
    .slice(0, 12);
}

// Related-topic suggestion: keyword overlap between a new chat's first
// prompt and each existing topic's keywords/label.
function suggestRelatedTopic(firstPrompt, topics) {
  if (!firstPrompt || !Array.isArray(topics) || !topics.length) return null;
  const words = new Set(deriveKeywords(firstPrompt));
  if (!words.size) return null;
  let best = null, bestScore = 0;
  for (const t of topics) {
    const tk = new Set([...(t.keywords || []), ...deriveKeywords(t.label || "")]);
    let overlap = 0;
    for (const w of words) if (tk.has(w)) overlap++;
    const score = overlap / Math.max(1, Math.min(words.size, tk.size || 1));
    if (overlap >= 2 && score > bestScore) { best = t; bestScore = score; }
  }
  return best ? { topic: best, score: bestScore } : null;
}

// ================================================================
// Widget routing helpers
//   The consent/topic and attachment prompts render in the tab's
//   shadow-DOM widget (in content.js). Background asks a specific tab
//   to show the widget, passing the data it needs.
// ================================================================
async function showConsentWidget(tabId, data) {
  const topics = (await fetchTopicsFromServer()) || (await getTopicsCache());
  const contexts = (await fetchContextsFromServer()) || (await getContextsCache());
  const suggestion = suggestRelatedTopic(data.first_prompt, topics);
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "WIDGET_SHOW_CONSENT",
      conversation_id: data.conversation_id,
      platform: data.platform,
      topics: topics.map(t => ({ id: t.id, label: t.label, is_preset: !!t.is_preset })),
      // content.js is not a module and cannot import config.js, so the
      // context list travels with the message that opens the widget. It is
      // the server's list, so an admin edit reaches participants on their
      // next prompt with no rebuild.
      contexts,
      require_context: CONFIG.REQUIRE_CONTEXT !== false,
      allow_custom_topics: CONFIG.ALLOW_CUSTOM_TOPICS !== false,
      suggestion: suggestion ? { id: suggestion.topic.id, label: suggestion.topic.label, score: suggestion.score } : null,
    });
    return true;
  } catch (e) { return false; }
}

async function showAttachmentWidget(tabId, data) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "WIDGET_SHOW_ATTACHMENT",
      conversation_id: data.conversation_id,
      count: data.count,
      meta: data.meta,
    });
    return true;
  } catch (e) { return false; }
}

// ================================================================
// Message router
// ================================================================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const s = await getState();
      switch (msg.type) {

        // ---- state ----
        case "GET_STATE":
          sendResponse(s); break;

        case "GET_STATS": {
          const pending = await bufferCount();
          const sent = (await chrome.storage.local.get(["sentCount"])).sentCount || 0;
          const h = await getHealth();
          const sd = await chrome.storage.local.get(["study_id", "study_label"]);
          sendResponse({ ...s, pending, sentCount: sent, configured: isConfigured(), health: h,
                         study_id: sd.study_id || null, study_label: sd.study_label || null });
          break;
        }

        // ---- auth ----
        case "LOGIN": {
          const r = await login(msg.email, msg.password, msg.study_id);
          if (r.ok) {
            await setHealth({ lastError: null, consecutiveFailures: 0 });
            await fetchTopicsFromServer();
            await fetchContextsFromServer();
            await reconcileLocalTopics();
            flush();
          }
          sendResponse(r); break;
        }
        case "SIGNUP": {
          const r = await signup(msg.email, msg.password);
          sendResponse(r); break;
        }
        case "LOGOUT":
          await logout(); sendResponse({ ok: true }); break;

        // ---- consent (global study consent, separate from per-chat) ----
        case "SET_CONSENT":
          await chrome.storage.local.set({ consentGiven: !!msg.value });
          await broadcastState(); sendResponse({ ok: true }); break;
        case "SET_PAUSED":
          await chrome.storage.local.set({ paused: !!msg.value });
          await broadcastState(); sendResponse({ ok: true }); break;

        // ---- topics ----
        case "LIST_TOPICS": {
          const t = (await fetchTopicsFromServer()) || (await getTopicsCache());
          sendResponse({ ok: true, topics: t }); break;
        }
        case "LIST_CONTEXTS": {
          const c = (await fetchContextsFromServer()) || (await getContextsCache());
          sendResponse({ ok: true, contexts: c }); break;
        }
        case "CREATE_TOPIC": {
          if (CONFIG.ALLOW_CUSTOM_TOPICS === false) {
            sendResponse({ ok: false, error: "custom_topics_disabled" }); break;
          }
          const t = await createTopic(msg.label);
          sendResponse({ ok: true, topic: t }); break;
        }

        // ---- per-conversation decision ----
        case "GET_CONV_DECISION": {
          const d = await getDecision(msg.platform, msg.conversation_id);
          if (d) sendResponse({ decided: true, ...d });
          else sendResponse({ decided: false });
          break;
        }

        case "REQUEST_CONSENT_UI": {
          // only when logged in + consented + not paused
          if (!(s.loggedIn && s.consentGiven && !s.paused)) { sendResponse({ shown: false }); break; }
          const already = await getDecision(msg.platform, msg.conversation_id);
          if (already && already.decided) { sendResponse({ shown: false, decided: true }); break; }
          const tabId = sender.tab && sender.tab.id;
          if (tabId == null) { sendResponse({ shown: false }); break; }
          const shown = await showConsentWidget(tabId, msg);
          sendResponse({ shown }); break;
        }

        // participant answered the consent widget
        case "CONSENT_WIDGET_RESULT": {
          const { platform, conversation_id, log } = msg;
          let topic_id = msg.topic_id || null, topic_label = msg.topic_label || null;
          if (log && !topic_id && msg.new_topic_label) {
            if (CONFIG.ALLOW_CUSTOM_TOPICS === false) {
              // Custom topics are off for this cohort. Refuse rather than
              // silently logging the chat with no topic: an untopiced chat
              // is invisible to topic_streams_v and effectively lost.
              sendResponse({ ok: false, error: "custom_topics_disabled" }); break;
            }
            const t = await createTopic(msg.new_topic_label);
            topic_id = t.id; topic_label = t.label;
          }
          const context = log ? await validContext(msg.context) : null;
          await setDecision(platform, conversation_id, {
            decided: true, log: !!log,
            topic_id: log ? topic_id : null,
            topic_label: log ? topic_label : null,
            context,
          });
          const tabId = sender.tab && sender.tab.id;
          if (tabId != null) {
            chrome.tabs.sendMessage(tabId, {
              type: "CONV_DECISION_SET",
              conversation_id, log: !!log,
              topic_id: log ? topic_id : null, topic_label: log ? topic_label : null,
              context,
            }).catch(() => {});
          }
          sendResponse({ ok: true }); break;
        }

        // ---- attachment permission ----
        case "REQUEST_ATTACHMENT_PERMISSION": {
          const tabId = sender.tab && sender.tab.id;
          if (tabId == null) { sendResponse({ shown: false }); break; }
          const shown = await showAttachmentWidget(tabId, msg);
          sendResponse({ shown }); break;
        }
        case "ATTACHMENT_WIDGET_RESULT": {
          const tabId = sender.tab && sender.tab.id;
          if (tabId != null) {
            chrome.tabs.sendMessage(tabId, {
              type: "ATTACHMENT_PERMISSION_SET",
              allow_content: !!msg.allow_content,
            }).catch(() => {});
          }
          sendResponse({ ok: true }); break;
        }

        // ---- events ----
        case "EVENT": {
          if (!(s.loggedIn && s.consentGiven && !s.paused)) { sendResponse({ ok: false }); break; }
          const ev = msg.ev;
          ev.participant_id = s.user_id;                 // cross-device stable id
          ev.study_id = (await getStudyId()) || CONFIG.STUDY_ID;
          ev.consent_version = CONFIG.CONSENT_VERSION;
          ev.client_version = CONFIG.CLIENT_VERSION;
          await bufferAdd(ev);
          sendResponse({ ok: true });
          break;
        }

        // ---- config (for the options page "My data" reader) ----
        case "GET_CONFIG":
          sendResponse({
            ok: true,
            config: {
              SUPABASE_URL: CONFIG.SUPABASE_URL,
              SUPABASE_ANON_KEY: CONFIG.SUPABASE_ANON_KEY,
              TABLE: CONFIG.TABLE,
              CONTEXTS: CONFIG.CONTEXTS || [],
              ALLOW_CUSTOM_TOPICS: CONFIG.ALLOW_CUSTOM_TOPICS !== false,
              ATTACHMENTS: CONFIG.ATTACHMENTS || { ENABLED: false },
              CONTEXTS_LIVE: await getContextsCache(),
            },
          });
          break;

        // ---- maintenance ----
        case "FLUSH_NOW":
          await flush(); sendResponse({ ok: true }); break;
        case "WIPE_LOCAL": {
          const all = await bufferTake(100000);
          await bufferDelete(all.map((e) => e.id));
          sendResponse({ ok: true }); break;
        }

        default: sendResponse({ ok: false });
      }
    } catch (e) {
      try { sendResponse({ ok: false, error: String(e) }); } catch (_) {}
    }
  })();
  return true;
});

// ================================================================
// Flush to Supabase (authenticated; row-level security scopes writes)
// ================================================================
let flushing = false;

// Upload health, surfaced in the popup/options and shipped as a heartbeat.
async function getHealth() {
  const d = await chrome.storage.local.get(["health"]);
  return d.health || { lastFlushOk: null, lastError: null, consecutiveFailures: 0, droppedLocal: 0, poisonRows: 0 };
}
async function setHealth(patch) {
  const h = await getHealth();
  await chrome.storage.local.set({ health: { ...h, ...patch } });
}

async function flush() {
  if (flushing) return;
  if (!isConfigured()) return;
  const token = await validToken();
  if (!token) {
    // Signed out or refresh token expired. Nothing is lost (the buffer keeps
    // growing) but the participant must be told — silent sign-out was a way
    // to lose a whole semester of data.
    const a = await getAuth();
    if (a.refresh_token || a.user_id) await setHealth({ lastError: "signed_out" });
    return;
  }
  flushing = true;
  try {
    let guard = 0;
    let batch = await bufferTake(CONFIG.BATCH_SIZE);
    while (batch.length && guard++ < 200) {
      const rows = batch.map(({ id, ...rest }) => rest);
      const res = await postRows(rows, token);

      if (res.ok) {
        await bufferDelete(batch.map((e) => e.id));
        const cur = (await chrome.storage.local.get(["sentCount"])).sentCount || 0;
        await chrome.storage.local.set({ sentCount: cur + rows.length });
        await setHealth({ lastFlushOk: Date.now(), lastError: null, consecutiveFailures: 0 });
      } else if (res.retryable) {
        // Network / auth / server-side transient: stop, keep the batch, retry
        // on the next alarm. Nothing is dropped.
        const h = await getHealth();
        await setHealth({ lastError: res.reason, consecutiveFailures: (h.consecutiveFailures || 0) + 1 });
        break;
      } else {
        // Non-retryable batch rejection (a malformed row). Previously this
        // deadlocked the queue forever: the same batch was re-taken every
        // tick and rejected every time, silently ending that participant's
        // uploads. Fall back to per-row inserts so one bad row cannot
        // block the other 49.
        const bad = await postRowsIndividually(rows, batch, token);
        const h = await getHealth();
        await setHealth({ lastError: res.reason, poisonRows: (h.poisonRows || 0) + bad });
      }
      batch = await bufferTake(CONFIG.BATCH_SIZE);
    }
  } catch (e) {
    await setHealth({ lastError: "flush_exception" });
  } finally {
    flushing = false;
  }
}

// Returns { ok, retryable, reason }
async function postRows(rows, token) {
  try {
    const r = await fetch(
      // on_conflict + ignore-duplicates: re-fetched conversation history
      // produces byte-identical rows. Without this a single duplicate
      // returned 409 and rejected the entire batch.
      `${CONFIG.SUPABASE_URL}/rest/v1/${CONFIG.TABLE}?on_conflict=fingerprint`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CONFIG.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token,
          "Prefer": "return=minimal,resolution=ignore-duplicates",
        },
        body: JSON.stringify(rows),
      }
    );
    if (r.ok) return { ok: true };
    if (r.status === 409) return { ok: true };          // duplicate: already stored
    if (r.status === 401 || r.status === 403) {
      const refreshed = await refreshToken();
      return { ok: false, retryable: true, reason: refreshed ? "auth_refreshed" : "auth_failed" };
    }
    if (r.status === 429 || r.status >= 500) return { ok: false, retryable: true, reason: "server_" + r.status };
    return { ok: false, retryable: false, reason: "rejected_" + r.status };
  } catch (e) {
    return { ok: false, retryable: true, reason: "network" };
  }
}

// Per-row fallback. Any row the server refuses individually is genuinely
// malformed; it is dropped and counted so it can never stall the queue.
async function postRowsIndividually(rows, batch, token) {
  let dropped = 0;
  for (let i = 0; i < rows.length; i++) {
    const res = await postRows([rows[i]], token);
    if (res.ok) {
      await bufferDelete([batch[i].id]);
    } else if (!res.retryable) {
      await bufferDelete([batch[i].id]);   // poison row: drop, keep the queue moving
      dropped++;
    } else {
      break;                                // transient: leave the rest queued
    }
  }
  return dropped;
}

// ================================================================
// Alarms / lifecycle
// ================================================================
// ================================================================
// Heartbeat (item 12)
// With 200 participants over five months there is otherwise no way to learn
// that a client stopped capturing until the data is analysed at the end. A
// daily heartbeat carrying buffer depth, last-success time and error state
// turns a silent semester-long failure into something visible within a day.
// ================================================================
async function heartbeat() {
  try {
    const s = await getState();
    if (!s.loggedIn || !s.consentGiven) return;
    const h = await getHealth();
    const pending = await bufferCount();
    const sent = (await chrome.storage.local.get(["sentCount"])).sentCount || 0;
    const now = new Date();
    await bufferAdd({
      session_id: "worker",
      platform: "extension",
      conversation_id: null,
      topic_id: null,
      context: null,           // worker row: no conversation, so no context
      event_type: "heartbeat",
      ts: now.getTime(),
      tz_offset_min: -now.getTimezoneOffset(),
      local_hour: now.getHours(),
      local_dow: now.getDay(),
      participant_id: s.user_id,
      study_id: (await getStudyId()) || CONFIG.STUDY_ID,
      consent_version: CONFIG.CONSENT_VERSION,
      client_version: CONFIG.CLIENT_VERSION,
      payload: {
        pending_buffer: pending,
        sent_total: sent,
        last_flush_ok: h.lastFlushOk || null,
        last_error: h.lastError || null,
        consecutive_failures: h.consecutiveFailures || 0,
        dropped_local: h.droppedLocal || 0,
        poison_rows: h.poisonRows || 0,
        paused: !!s.paused,
      },
    });
    await flush();
  } catch (e) {}
}

chrome.alarms.create("flush", { periodInMinutes: Math.max(0.5, CONFIG.FLUSH_INTERVAL_MS / 60000) });
chrome.alarms.create("heartbeat", { periodInMinutes: 60 * 6 });
chrome.alarms.create("reconcile", { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "flush") flush();
  else if (a.name === "heartbeat") heartbeat();
  else if (a.name === "reconcile") reconcileLocalTopics();
});
chrome.runtime.onStartup.addListener(() => flush());
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.runtime.openOptionsPage();
});
