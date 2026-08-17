/* ============================================================
   Suite 3 — the background service worker

   Imports the REAL background.js as an ES module with stubbed browser
   globals, then drives its message router. Covers the two new trust
   boundaries: the content script is untrusted input (a page-injected
   context value must not reach the database), and the admin's policy
   switches must actually be enforced in the worker rather than only
   hidden in the UI.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { assert, assertEq, section, summary } = require("./harness");

const SRC = process.env.LL_SRC || path.join(__dirname, "..");

// ---------------- minimal in-memory IndexedDB ----------------
// background.js buffers every event through IndexedDB. Rather than mock
// bufferAdd (which would stop the test exercising the real path), this is a
// small store implementing only the surface background.js actually touches.
function fakeIndexedDB() {
  const rows = [];
  let auto = 1;
  const store = {
    add(v) { rows.push({ ...v, id: auto++ }); return req(); },
    getAll(_r, n) { return req(rows.slice(0, n == null ? rows.length : n)); },
    count() { return req(rows.length); },
    delete(id) { const i = rows.findIndex(r => r.id === id); if (i >= 0) rows.splice(i, 1); return req(); },
    openCursor() { return req(null); },
  };
  function req(result) {
    const r = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => { if (r.onsuccess) r.onsuccess(); });
    return r;
  }
  return {
    rows,
    api: {
      open() {
        const r = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => store,
          transaction() {
            const tx = { objectStore: () => store, oncomplete: null, onerror: null, onabort: null };
            queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
            return tx;
          },
        };
        r.result = db;
        queueMicrotask(() => { if (r.onsuccess) r.onsuccess(); });
        return r;
      },
    },
  };
}

// ---------------- load background.js with stubbed globals ----------------
async function loadWorker(opts = {}) {
  const { allowCustomTopics = true, topicRows = [], authed = true } = opts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-bg-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));

  let cfg = fs.readFileSync(path.join(SRC, "config.js"), "utf8");
  if (!allowCustomTopics) cfg = cfg.replace("ALLOW_CUSTOM_TOPICS: true", "ALLOW_CUSTOM_TOPICS: false");
  fs.writeFileSync(path.join(dir, "config.js"), cfg);
  fs.copyFileSync(path.join(SRC, "background.js"), path.join(dir, "background.js"));

  const storage = {
    consentGiven: true, paused: false,
    study_id: opts.studyId === undefined ? "btech-2026" : opts.studyId,
    access_token: authed ? "tok" : null,
    refresh_token: authed ? "ref" : null,
    user_id: authed ? "aaaaaaaa-0000-0000-0000-000000000001" : null,
    user_email: authed ? "p@example.edu" : null,
    token_expires_at: Date.now() + 3600e3,
  };

  const listeners = [];
  const tabMessages = [];
  const fetches = [];

  globalThis.indexedDB = fakeIndexedDB().api;
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      openOptionsPage: () => {},
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach(k => { if (k in storage) out[k] = storage[k]; });
          return out;
        },
        set: async (obj) => { Object.assign(storage, obj); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete storage[k]); },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    tabs: {
      query: async () => [],
      sendMessage: async (tabId, msg) => { tabMessages.push({ tabId, msg }); },
    },
  };
  globalThis.fetch = async (url, init) => {
    fetches.push({ url: String(url), init });
    if (String(url).includes("/rest/v1/studies")) {
      const m = String(url).match(/id=eq\.([^&]+)/);
      const want = m ? decodeURIComponent(m[1]) : null;
      const rows = (opts.studies || STUDIES).filter(x => x.id === want && x.active !== false);
      return { ok: opts.studiesFail ? false : true, status: opts.studiesFail ? 500 : 200,
               json: async () => rows, text: async () => JSON.stringify(rows) };
    }
    if (String(url).includes("/rest/v1/contexts")) {
      const all = opts.contextRows === undefined ? CONTEXTS_SERVER : opts.contextRows;
      const rows = applyStudyFilter(all, String(url));
      return { ok: opts.contextsFail ? false : true, status: opts.contextsFail ? 500 : 200,
               json: async () => rows, text: async () => JSON.stringify(rows) };
    }
    if (String(url).includes("/auth/v1/token")) {
      const body = opts.loginResponse || {
        access_token: "tok", refresh_token: "ref", expires_in: 3600,
        user: { id: "aaaaaaaa-0000-0000-0000-000000000001", email: "a@b.c" },
      };
      return { ok: opts.loginOk !== false, status: opts.loginOk === false ? 400 : 200,
               json: async () => body, text: async () => JSON.stringify(body) };
    }
    if (String(url).includes("/auth/v1/signup")) {
      const body = opts.signupResponse || { user: { id: "u1", email: "a@b.c", identities: [{ id: "i1" }] }, access_token: "t", refresh_token: "r", expires_in: 3600 };
      return { ok: opts.signupOk !== false, status: opts.signupOk === false ? 400 : 200,
               json: async () => body, text: async () => JSON.stringify(body) };
    }
    if (String(url).includes("/rest/v1/topics") && (!init || init.method !== "POST")) {
      const rows = applyStudyFilter(topicRows, String(url));
      return { ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows) };
    }
    if (String(url).includes("/rest/v1/topics")) {
      const body = JSON.parse(init.body)[0];
      const created = { id: "server-" + (body.label || "x"), label: body.label, keywords: body.keywords || [], is_preset: false };
      return { ok: true, status: 201, json: async () => [created], text: async () => JSON.stringify([created]) };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
  };

  await import(path.join(dir, "background.js") + "?v=" + Math.random());

  const call = (msg, sender = { tab: { id: 7 } }) =>
    new Promise((resolve) => {
      let done = false;
      const respond = (r) => { if (!done) { done = true; resolve(r); } };
      for (const fn of listeners) fn(msg, sender, respond);
      setTimeout(() => respond(undefined), 300);
    });

  return { call, storage, tabMessages, fetches };
}

const STUDIES = [
  { id: "btech-2026", label: "B.Tech cohort 2026", active: true },
  { id: "phd-2026",   label: "PhD cohort 2026",    active: true },
  { id: "old-2024",   label: "Retired cohort",     active: false },
];

// Mimics PostgREST's `or=(study_id.eq.X,study_id.is.null)`. Without this the
// stub would return every row regardless of the query and the isolation
// assertions below would pass without testing anything.
function applyStudyFilter(rows, url) {
  const m = url.match(/study_id\.eq\.([^,)]+)/);
  if (!m) return rows;
  const want = decodeURIComponent(m[1]);
  return rows.filter(r => r.study_id === want || r.study_id == null);
}

const CONTEXTS_SERVER = [
  { id: "tutorial",   label: "Tutorial",                sort_order: 10, active: true },
  { id: "self_study", label: "Self study",              sort_order: 20, active: true },
  { id: "lab",        label: "Lab",                     sort_order: 30, active: true },
  { id: "lecture",    label: "Understanding a lecture", sort_order: 40, active: true },
  { id: "exam_prep",  label: "Exam preparation",        sort_order: 50, active: true },
];

const PRESETS = [
  { id: "p1", label: "Digital Design", keywords: ["digital"], is_preset: true, sort_order: 10, active: true },
  { id: "o1", label: "My own topic", keywords: ["own"], is_preset: false, active: true },
];

(async () => {

  // ------------------------------------------------------------
  section("Preset topics are fetched and offered");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    const r = await w.call({ type: "LIST_TOPICS" });
    assert(r && r.ok, "LIST_TOPICS succeeds");
    assertEq(r.topics.map(t => t.id), ["p1", "o1"], "presets and own topics both come back");

    const q = w.fetches.map(f => f.url).find(u => u.includes("/rest/v1/topics"));
    assert(q.includes("active=eq.true"), "retired topics are filtered out server-side");
    assert(q.includes("is_preset.desc"), "presets are ordered first for every participant identically");
    assert(q.includes("sort_order.asc"), "the admin's sort_order drives preset ordering");
    assert(q.includes("is_preset"), "the is_preset flag is selected so the UI can group the list");
  }

  // ------------------------------------------------------------
  section("The consent prompt is given the context taxonomy");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({ type: "REQUEST_CONSENT_UI", platform: "chatgpt", conversation_id: "c9", first_prompt: "hello" });
    const shown = w.tabMessages.map(m => m.msg).find(m => m.type === "WIDGET_SHOW_CONSENT");
    assert(!!shown, "the widget is asked to render");
    assert(Array.isArray(shown.contexts) && shown.contexts.length >= 4,
      "the configured contexts travel to the widget");
    assert(["tutorial", "self_study", "lab", "lecture"].every(id => shown.contexts.some(c => c.id === id)),
      "the four core context ids are present and are the stable analytical values");
    assertEq(shown.require_context, true, "REQUIRE_CONTEXT is passed through");
    assertEq(shown.allow_custom_topics, true, "ALLOW_CUSTOM_TOPICS is passed through");
    assert(shown.topics.every(t => "is_preset" in t), "each topic carries its preset flag to the widget");
  }

  // ------------------------------------------------------------
  section("Context from the page is untrusted input");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "c1",
      log: true, topic_id: "p1", topic_label: "Digital Design", context: "lab",
    });
    const d = w.storage.conv_decisions["chatgpt:c1"];
    assertEq(d.context, "lab", "a valid context is stored on the decision");
    const relay = w.tabMessages.map(m => m.msg).find(m => m.type === "CONV_DECISION_SET");
    assertEq(relay.context, "lab", "and relayed back to the content script");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "c2",
      log: true, topic_id: "p1", topic_label: "T", context: "'; drop table events;--",
    });
    assertEq(w.storage.conv_decisions["chatgpt:c2"].context, null,
      "a context value not in the configured taxonomy is rejected, not stored");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "c3",
      log: false, topic_id: "p1", context: "lab",
    });
    const d = w.storage.conv_decisions["chatgpt:c3"];
    assertEq(d.log, false, "a declined chat is recorded as declined");
    assertEq(d.context, null, "a declined chat stores no context even if one was sent");
    assertEq(d.topic_id, null, "and no topic");
  }

  // ------------------------------------------------------------
  section("ALLOW_CUSTOM_TOPICS is enforced in the worker, not just the UI");
  {
    const w = await loadWorker({ topicRows: PRESETS, allowCustomTopics: false });
    const r = await w.call({ type: "CREATE_TOPIC", label: "Smuggled topic" });
    assertEq(r.ok, false, "CREATE_TOPIC is refused when custom topics are off");
    assertEq(r.error, "custom_topics_disabled", "and says why");
    assert(!w.fetches.some(f => f.init && f.init.method === "POST" && f.url.includes("topics")),
      "no topic row is written to the database");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS, allowCustomTopics: false });
    const r = await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "c4",
      log: true, topic_id: null, new_topic_label: "Smuggled topic", context: "lab",
    });
    assertEq(r.ok, false, "a new topic arriving from the page is refused too");
    assert(!(w.storage.conv_decisions || {})["chatgpt:c4"],
      "and no decision is written — the chat is re-asked rather than logged with no topic");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS, allowCustomTopics: true });
    const r = await w.call({ type: "CREATE_TOPIC", label: "Signals and Systems" });
    assertEq(r.ok, true, "with custom topics allowed, creation still works");
    assertEq(r.topic.label, "Signals and Systems", "the created topic comes back");
  }

  // ------------------------------------------------------------
  section("Config exposed to the options page");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    const r = await w.call({ type: "GET_CONFIG" });
    assert(Array.isArray(r.config.CONTEXTS) && r.config.CONTEXTS.length === 4,
      "the options page can read the context taxonomy");
    assertEq(r.config.ALLOW_CUSTOM_TOPICS, true, "and the topic policy");
    assert(!("SUPABASE_ANON_KEY" in r.config) || typeof r.config.SUPABASE_ANON_KEY === "string",
      "existing config fields are unchanged");
  }

  // ------------------------------------------------------------
  section("Event stamping is unchanged");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    const ev = { session_id: "s1", platform: "chatgpt", conversation_id: "c1",
                 topic_id: "p1", context: "lab", event_type: "turn", ts: 1, payload: { role: "learner" } };
    const r = await w.call({ type: "EVENT", ev });
    assertEq(r.ok, true, "an event from a consented, logged-in participant is accepted");
    assertEq(ev.participant_id, "aaaaaaaa-0000-0000-0000-000000000001", "participant_id is stamped");
    assertEq(ev.client_version, "1.4.0", "client_version is stamped and bumped");
    assertEq(ev.context, "lab", "the context set by content.js is left intact");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS, authed: false });
    const r = await w.call({ type: "EVENT", ev: { event_type: "turn", payload: {} } });
    assertEq(r.ok, false, "a signed-out client uploads nothing");
  }

  // ------------------------------------------------------------
  section("Contexts come from the SERVER (v1.3.0)");
  {
    const w = await loadWorker({ topicRows: PRESETS });
    const r = await w.call({ type: "LIST_CONTEXTS" });
    assert(r && r.ok, "LIST_CONTEXTS succeeds");
    assertEq(r.contexts.map(c => c.id),
      ["tutorial", "self_study", "lab", "lecture", "exam_prep"],
      "the server's list is returned, including one the bundled config does not have");

    const q = w.fetches.map(f => f.url).find(u => u.includes("/rest/v1/contexts"));
    assert(q.includes("active=eq.true"), "retired contexts are filtered out server-side");
    assert(q.includes("sort_order.asc"), "the admin's ordering is used");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({ type: "REQUEST_CONSENT_UI", platform: "chatgpt", conversation_id: "c9", first_prompt: "hi" });
    const shown = w.tabMessages.map(m => m.msg).find(m => m.type === "WIDGET_SHOW_CONSENT");
    assertEq(shown.contexts.length, 5, "the widget is given the SERVER list, not the bundled seed");
    assert(shown.contexts.some(c => c.id === "exam_prep"),
      "an admin-added context reaches the participant with no rebuild");
  }
  {
    // An admin mid-edit must not strip every option from the prompt.
    const w = await loadWorker({ topicRows: PRESETS, contextRows: [] });
    const r = await w.call({ type: "LIST_CONTEXTS" });
    assert(r.contexts.length >= 4, "an EMPTY server list falls back to the seed rather than leaving no options");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS, contextsFail: true });
    const r = await w.call({ type: "LIST_CONTEXTS" });
    assert(r.contexts.length >= 4, "a failed fetch falls back to the cache/seed — offline still classifies chats");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({ type: "LIST_CONTEXTS" });          // populates the cache
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "cx1",
      log: true, topic_id: "p1", topic_label: "T", context: "exam_prep",
    });
    assertEq(w.storage.conv_decisions["chatgpt:cx1"].context, "exam_prep",
      "a context that exists only on the server is accepted");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({ type: "LIST_CONTEXTS" });
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "cx2",
      log: true, topic_id: "p1", topic_label: "T", context: "made_up_by_a_page",
    });
    assertEq(w.storage.conv_decisions["chatgpt:cx2"].context, null,
      "a context in NO list is still rejected — the page remains untrusted");
  }
  {
    const w = await loadWorker({ topicRows: PRESETS });
    await w.call({
      type: "CONSENT_WIDGET_RESULT", platform: "chatgpt", conversation_id: "cx3",
      log: true, topic_id: "p1", topic_label: "T", context: "lab",
    });
    assertEq(w.storage.conv_decisions["chatgpt:cx3"].context, "lab",
      "a seed context is accepted before any fetch has run");
  }

  // ------------------------------------------------------------
  section("One account per email address");
  {
    // GoTrue answers a duplicate signup with 200 and a decoy user carrying
    // an empty identities array, to avoid revealing which emails exist.
    // authed:false so the storage starts with no token — otherwise the
    // harness's own seeded session would mask whether signup wrote one.
    const w = await loadWorker({
      authed: false,
      signupResponse: { user: { id: "existing", email: "a@b.c", identities: [] } },
    });
    const r = await w.call({ type: "SIGNUP", email: "a@b.c", password: "pw" });
    assertEq(r.ok, false, "a duplicate signup is reported as a failure, not a success");
    assertEq(r.error, "email_in_use", "and names the reason so the UI can say something useful");
    assert(!w.storage.access_token, "no session is stored for a duplicate signup");
    assert(!w.storage.user_id, "and no participant id is adopted");
  }
  {
    const w = await loadWorker({ signupOk: false, signupResponse: { msg: "User already registered" } });
    const r = await w.call({ type: "SIGNUP", email: "a@b.c", password: "pw" });
    assertEq(r.error, "email_in_use", "an explicit duplicate error is normalised to the same code");
  }
  {
    const w = await loadWorker({
      signupResponse: { user: { id: "new", email: "n@b.c", identities: [{ id: "i" }] }, access_token: "tok", refresh_token: "r", expires_in: 3600 },
    });
    const r = await w.call({ type: "SIGNUP", email: "n@b.c", password: "pw" });
    assertEq(r.ok, true, "a genuinely new signup still succeeds");
    assertEq(w.storage.user_id, "new", "and its session is stored");
  }
  {
    // Confirmation-required projects return a user WITH identities, no token.
    const w = await loadWorker({
      signupResponse: { user: { id: "new2", email: "n2@b.c", identities: [{ id: "i" }] } },
    });
    const r = await w.call({ type: "SIGNUP", email: "n2@b.c", password: "pw" });
    assertEq(r.ok, true, "a confirmation-required signup is not mistaken for a duplicate");
    assertEq(r.needs_confirmation, true, "and asks the participant to confirm");
  }
  {
    const w = await loadWorker({ signupOk: false, signupResponse: { msg: "Password too short" } });
    const r = await w.call({ type: "SIGNUP", email: "x@b.c", password: "p" });
    assertEq(r.error, "Password too short", "unrelated signup errors are passed through unchanged");
  }

  // ------------------------------------------------------------
  section("Cohorts: two groups, one extension build (v1.4.0)");

  const BT = { id: "t-bt", label: "Microprocessors",  is_preset: true, study_id: "btech-2026", active: true };
  const PH = { id: "t-ph", label: "Research Methods", is_preset: true, study_id: "phd-2026",   active: true };
  const SH = { id: "t-sh", label: "Academic Writing", is_preset: true, study_id: null,          active: true };
  const CTX_BT = { id: "coursework", label: "Coursework",        study_id: "btech-2026", active: true };
  const CTX_PH = { id: "thesis",     label: "Thesis work",       study_id: "phd-2026",   active: true };
  const CTX_SH = { id: "lab",        label: "Lab",               study_id: null,          active: true };

  {
    const w = await loadWorker({ studyId: "btech-2026", topicRows: [BT, PH, SH],
                                 contextRows: [CTX_BT, CTX_PH, CTX_SH] });
    const t = await w.call({ type: "LIST_TOPICS" });
    const ids = t.topics.map(x => x.id);
    assert(ids.includes("t-bt"), "a B.Tech participant sees the B.Tech topic");
    assert(ids.includes("t-sh"), "and the shared topic");
    assert(!ids.includes("t-ph"), "COHORT ISOLATION: they do NOT see the PhD topic");

    const c = await w.call({ type: "LIST_CONTEXTS" });
    const cids = c.contexts.map(x => x.id);
    assert(cids.includes("coursework"), "they see the B.Tech context");
    assert(cids.includes("lab"), "and the shared context");
    assert(!cids.includes("thesis"), "COHORT ISOLATION: not the PhD context");
  }
  {
    const w = await loadWorker({ studyId: "phd-2026", topicRows: [BT, PH, SH],
                                 contextRows: [CTX_BT, CTX_PH, CTX_SH] });
    const ids = (await w.call({ type: "LIST_TOPICS" })).topics.map(x => x.id);
    assert(ids.includes("t-ph") && ids.includes("t-sh"), "a PhD participant sees their own and the shared topic");
    assert(!ids.includes("t-bt"), "COHORT ISOLATION: not the B.Tech topic");
    const cids = (await w.call({ type: "LIST_CONTEXTS" })).contexts.map(x => x.id);
    assert(cids.includes("thesis") && !cids.includes("coursework"), "and the mirror-image context split");
  }
  {
    const w = await loadWorker({ studyId: "phd-2026", topicRows: [BT, PH, SH] });
    await w.call({ type: "LIST_TOPICS" });
    const q = w.fetches.map(f => f.url).find(u => u.includes("/rest/v1/topics"));
    assert(!!q, "a topics fetch was made");
    assert(q.includes("study_id.eq.phd-2026"), "the cohort filter is applied server-side, not after the fact");
    assert(q.includes("study_id.is.null"), "and shared rows are included by the same query");
  }

  // ------------------------------------------------------------
  section("The study ID is validated at sign-in");
  {
    const w = await loadWorker({ authed: false, studyId: null });
    const r = await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "btech-2026" });
    assertEq(r.ok, true, "a valid study id signs in");
    assertEq(r.study_label, "B.Tech cohort 2026", "and the cohort's label is returned for confirmation");
    assertEq(w.storage.study_id, "btech-2026", "the cohort is stored");
  }
  {
    const w = await loadWorker({ authed: false, studyId: null });
    const r = await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "btech2026" });
    assertEq(r.ok, false, "a MISTYPED study id is rejected rather than silently accepted");
    assertEq(r.error, "unknown_study", "and named, so the UI can say what to fix");
    assert(!w.storage.access_token, "no session is left behind after a rejected cohort");
    assert(!w.storage.study_id, "and no cohort is stored");
  }
  {
    const w = await loadWorker({ authed: false, studyId: null });
    const r = await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "old-2024" });
    assertEq(r.error, "unknown_study", "a RETIRED cohort cannot be joined");
  }
  {
    const w = await loadWorker({ authed: false, studyId: null });
    const r = await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "" });
    assertEq(r.error, "study_id_required", "signing in without a study id is refused");
    assert(!w.storage.access_token, "and does not authenticate");
  }
  {
    const w = await loadWorker({ authed: false, studyId: null, studiesFail: true });
    const r = await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "btech-2026" });
    assertEq(r.error, "study_check_failed", "an unreachable server is distinguished from a wrong id");
    assert(!w.storage.study_id, "and no cohort is assumed");
  }
  {
    // A shared lab machine: the previous participant was in the PhD cohort
    // and their lists are still cached. The cache is repopulated immediately
    // after sign-in, so what matters is not that it is empty but that none
    // of the PREVIOUS cohort's rows survive into the new session.
    const w = await loadWorker({
      authed: false, studyId: null,
      topicRows: [BT, PH, SH], contextRows: [CTX_BT, CTX_PH, CTX_SH],
    });
    w.storage.topics_cache = [PH];
    w.storage.contexts_cache = [CTX_PH];
    await w.call({ type: "LOGIN", email: "a@b.c", password: "pw", study_id: "btech-2026" });

    const cachedTopics = (w.storage.topics_cache || []).map(t => t.id);
    const cachedCtx = (w.storage.contexts_cache || []).map(c => c.id);
    assert(!cachedTopics.includes("t-ph"),
      "the previous cohort's cached topic does not survive a new sign-in");
    assert(!cachedCtx.includes("thesis"),
      "nor their cached context");
    assert(cachedTopics.includes("t-bt"),
      "and the new cohort's list is loaded in its place");
  }

  // ------------------------------------------------------------
  section("Events are stamped with the PARTICIPANT's cohort");
  {
    const w = await loadWorker({ studyId: "phd-2026" });
    const ev = { session_id: "s1", platform: "chatgpt", conversation_id: "c1",
                 topic_id: "t-ph", context: "thesis", event_type: "turn", ts: 1, payload: { role: "learner" } };
    await w.call({ type: "EVENT", ev });
    assertEq(ev.study_id, "phd-2026", "the stored cohort is stamped, not the build's fallback constant");
  }
  {
    const w = await loadWorker({ studyId: null });
    const ev = { session_id: "s1", platform: "chatgpt", conversation_id: "c1",
                 event_type: "turn", ts: 1, payload: { role: "learner" } };
    await w.call({ type: "EVENT", ev });
    assertEq(ev.study_id, "pilot-2026", "a legacy install with no cohort falls back to the config constant");
  }
  {
    const w = await loadWorker({ studyId: "btech-2026" });
    await w.call({ type: "LOGOUT" });
    assert(!w.storage.study_id, "signing out clears the cohort");
    assert(!w.storage.topics_cache && !w.storage.contexts_cache, "and its cached lists");
  }

  summary("Suite 3 — background worker");
  process.exit(process.exitCode || 0);
})();
