/* ============================================================
   LearnLog test harness

   Loads the REAL content.js inside jsdom with a mocked chrome API, so
   the suites drive production code paths rather than a reimplementation
   of them. A reimplementation would have passed happily through every
   one of the widget bugs this release fixes.

   Exposes:
     boot(opts)  -> { win, doc, chrome, hook, widget, sent, msgTo }
     assert / assertEq / summary  — tiny assertion helpers
   ============================================================ */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require(path.join(__dirname, "..", "..", "node_modules", "jsdom"));

const SRC = process.env.LL_SRC || path.join(__dirname, "..");

// ---------------- assertions ----------------
let PASS = 0, FAIL = 0;
const FAILURES = [];

function assert(cond, msg) {
  if (cond) { PASS++; }
  else { FAIL++; FAILURES.push(msg); console.log("  ✗ " + msg); }
}
function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  assert(a === e, `${msg}  (expected ${e}, got ${a})`);
}
function section(name) { console.log("\n— " + name); }
function summary(suiteName) {
  console.log(`\n${suiteName}: ${PASS} passed, ${FAIL} failed`);
  if (FAIL) { FAILURES.forEach(f => console.log("   FAILED: " + f)); process.exitCode = 1; }
  return { pass: PASS, fail: FAIL };
}

// ---------------- boot ----------------
/**
 * opts.url            page URL (decides the platform adapter)
 * opts.html           initial body HTML
 * opts.state          GET_STATE reply  { loggedIn, consentGiven, paused }
 * opts.decision       GET_CONV_DECISION reply
 * opts.onSend         optional hook(msg) -> reply override
 */
function boot(opts = {}) {
  const url = opts.url || "https://chatgpt.com/c/conv-test-1";
  const dom = new JSDOM(
    `<!doctype html><html><body>${opts.html || ""}</body></html>`,
    { url, runScripts: "outside-only", pretendToBeVisual: true }
  );
  const win = dom.window, doc = win.document;

  // jsdom has no IntersectionObserver; content.js uses it for scroll-back.
  win.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
  };
  if (!win.crypto) win.crypto = {};
  if (!win.crypto.randomUUID) win.crypto.randomUUID = () => "uuid-" + Math.random().toString(36).slice(2);
  // jsdom ships window.crypto but not crypto.subtle, which content.js uses to
  // content-address attachments. Delegate to Node's real WebCrypto so the
  // hashes under test are genuine SHA-256, not a stub.
  if (!win.crypto.subtle) {
    const nodeCrypto = require("crypto");
    win.crypto.subtle = {
      digest: async (alg, data) => {
        const name = String(alg && alg.name ? alg.name : alg).toLowerCase().replace("-", "");
        const h = nodeCrypto.createHash(name === "sha256" ? "sha256" : name);
        h.update(Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data));
        return new Uint8Array(h.digest()).buffer;
      },
    };
  }
  if (!win.requestAnimationFrame) win.requestAnimationFrame = (fn) => win.setTimeout(fn, 0);

  // ---- chrome mock ----
  const sent = [];                 // every message content.js sent to background
  const listeners = [];            // background -> content listeners
  const state = Object.assign({ loggedIn: true, consentGiven: true, paused: false }, opts.state);
  const decision = opts.decision || { decided: false };

  const chrome = {
    runtime: {
      id: "test-extension",
      lastError: null,
      getURL: (p) => "chrome-extension://test/" + p,
      sendMessage: (msg, cb) => {
        sent.push(msg);
        let reply = null;
        if (opts.onSend) reply = opts.onSend(msg);
        if (reply === undefined || reply === null) {
          if (msg.type === "GET_STATE") reply = { ...state };
          else if (msg.type === "GET_CONV_DECISION") reply = { ...decision };
          else if (msg.type === "REQUEST_CONSENT_UI") reply = { shown: true };
          else reply = { ok: true };
        }
        if (typeof cb === "function") cb(reply);
        return Promise.resolve(reply);
      },
      onMessage: { addListener: (fn) => listeners.push(fn) },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  win.chrome = chrome;

  // ---- test hook ----
  let hook = null;
  win.__LL_TEST_HOOK__ = (api) => { hook = api; };
  // content.js reads globalThis.__LL_TEST_HOOK__; inside jsdom's script
  // context globalThis === window, so setting it on win is enough.

  // ---- load the real content script ----
  const code = fs.readFileSync(path.join(SRC, "content.js"), "utf8");
  win.eval(code);

  /** deliver a message from background to content.js */
  function msgTo(m) {
    for (const fn of listeners) { try { fn(m, {}, () => {}); } catch (e) {} }
  }

  /** the shadow root the widget renders into */
  function widget() {
    const host = doc.getElementById("ll-widget-host");
    return host ? host.shadowRoot : null;
  }
  function card() {
    const s = widget();
    return s ? s.querySelector(".card") : null;
  }

  return { dom, win, doc, chrome, sent, msgTo, widget, card, getHook: () => hook, state, decision };
}

/** flush pending microtasks + timers so requestAnimationFrame callbacks run */
function tick(win, ms = 5) {
  return new Promise((r) => win.setTimeout(r, ms));
}

/** click helper that dispatches a real bubbling MouseEvent on an element */
function click(win, el) {
  if (!el) return false;
  el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
  return true;
}
/** set a <select> value and fire the change event the browser would fire */
function select(win, el, value) {
  if (!el) return false;
  el.value = value;
  el.dispatchEvent(new win.Event("change", { bubbles: true }));
  return true;
}
/** type into an <input>, firing the input event */
function type(win, el, value) {
  if (!el) return false;
  el.value = value;
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
  return true;
}

module.exports = { boot, tick, click, select, type, assert, assertEq, section, summary };
