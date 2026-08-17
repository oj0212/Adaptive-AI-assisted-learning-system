/* ============================================================
   Suite 6 — upload interception in the real inject.js

   The claim this suite exists to prove: ChatGPT does not upload
   attachments as multipart FormData. It asks /backend-api/files for a
   presigned URL and then PUTs the raw bytes to blob storage. That body is
   a File, not FormData, so the v1.1.0 interceptor never saw it — which is
   why ChatGPT images produced no row at all, rather than a row without
   content.

   Pointing this suite at v1.1.0's inject.js fails the raw-PUT assertions,
   which is the evidence that the gap was real and is now closed.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require(path.join(__dirname, "..", "..", "node_modules", "jsdom"));
const { assert, assertEq, section, summary } = require("./harness");

const SRC = process.env.LL_SRC || path.join(__dirname, "..");

/** boot inject.js in a page world and collect what it posts */
function bootInject(url) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url, runScripts: "outside-only" });
  const win = dom.window;

  const posted = [];
  win.addEventListener("message", (e) => {
    if (e.data && e.data.__ll) posted.push(e.data);
  });

  // Record what the site actually sent, and return a benign response.
  const requests = [];
  win.fetch = async (input, init) => {
    requests.push({ url: typeof input === "string" ? input : input.url, init });
    return { ok: true, status: 200, body: null, clone: () => ({ body: null }) };
  };
  win.XMLHttpRequest = class {
    open(m, u) { this.__m = m; this.__u = u; }
    send() {}
    addEventListener() {}
  };

  win.eval(fs.readFileSync(path.join(SRC, "inject.js"), "utf8"));
  return { dom, win, posted, requests };
}

/** a REAL File, built in the page's own realm. jsdom's FormData coerces
 *  non-Blob values to strings, so a hand-rolled stand-in would never survive
 *  fd.entries() and the test would be exercising nothing. */
function file(win, name, type, size) {
  const data = new Uint8Array(size).fill(3);
  return new win.File([data], name, { type });
}

const settle = (win, ms = 40) => new Promise(r => win.setTimeout(r, ms));
const attachmentPosts = (t) => t.posted.filter(p => p.kind === "attachment_detected");
const allItems = (t) => attachmentPosts(t).flatMap(p => p.data.items);

(async () => {

  // ------------------------------------------------------------
  section("Claude's multipart upload (worked in v1.1.0, must keep working)");
  {
    const t = bootInject("https://claude.ai/chat/abc");
    const fd = new t.win.FormData();
    fd.append("file", file(t.win, "notes.pdf", "application/pdf", 2048));
    await t.win.fetch("https://claude.ai/api/upload", { method: "POST", body: fd });
    await settle(t.win);

    const items = allItems(t);
    assertEq(items.length, 1, "a multipart upload is intercepted");
    assertEq(items[0] && items[0].name, "notes.pdf", "the filename is captured");
    assertEq(items[0] && items[0].content_type, "application/pdf", "the content type is captured");
    assertEq(items[0] && items[0].size, 2048, "the size is captured");
    assert(!!(items[0] && items[0].file), "the File object itself is handed to the isolated world");
    assert(!!(items[0].file && typeof items[0].file.arrayBuffer === "function"), "and its bytes are readable there");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("ChatGPT's presigned raw PUT (the v1.1.0 blind spot)");
  {
    const t = bootInject("https://chatgpt.com/c/abc");
    const png = file(t.win, "screenshot.png", "image/png", 40960);
    // This is the shape of ChatGPT's second step: raw bytes, no FormData,
    // to a blob-storage host with the filename only in the URL path.
    await t.win.fetch(
      "https://files.oaiusercontent.com/file-abc123/screenshot.png?se=2026-01-01&sig=xyz",
      { method: "PUT", body: png }
    );
    await settle(t.win);

    const items = allItems(t);
    assertEq(items.length, 1, "GAP CLOSED: a raw-body PUT is now intercepted");
    assert(!!(items[0] && items[0].file), "the bytes are captured, not just the metadata");
    assertEq(items[0] && items[0].size, 40960, "the size is captured");
    assertEq(items[0] && items[0].content_type, "image/png", "the content type is captured");
    assertEq(items[0] && items[0].name, "screenshot.png", "the filename is recovered from the presigned URL path");
    assertEq(items[0] && items[0].via, "raw_body", "the capture route is recorded for later diagnosis");
    t.dom.window.close();
  }

  {
    // A Blob with no filename anywhere: content.js must still be able to
    // classify it, which it does on the MIME type.
    const t = bootInject("https://chatgpt.com/c/abc");
    const blob = { size: 1024, type: "image/jpeg", arrayBuffer: async () => new ArrayBuffer(1024), text: async () => "" };
    await t.win.fetch("https://files.oaiusercontent.com/file-xyz", { method: "PUT", body: blob });
    await settle(t.win);
    const items = allItems(t);
    assertEq(items.length, 1, "a nameless Blob PUT is still intercepted");
    assertEq(items[0] ? items[0].name : "NO-ITEM", null, "no filename is invented when the URL carries none");
    assertEq(items[0] && items[0].content_type, "image/jpeg", "the MIME type is preserved so it can still be classified");
    t.dom.window.close();
  }

  {
    const t = bootInject("https://chatgpt.com/c/abc");
    const xhr = new t.win.XMLHttpRequest();
    xhr.open("PUT", "https://files.oaiusercontent.com/file-q/diagram.pdf?sig=1");
    xhr.send(file(t.win, "diagram.pdf", "application/pdf", 5000));
    await settle(t.win);
    assertEq(allItems(t).length, 1, "the XHR path intercepts raw PUTs too");
    assertEq((allItems(t)[0]||{}).name, "diagram.pdf", "and recovers the filename");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Interception is narrow — it must not sweep up ordinary traffic");
  {
    const t = bootInject("https://chatgpt.com/c/abc");
    await t.win.fetch("https://chatgpt.com/backend-api/me", { method: "GET" });
    await t.win.fetch("https://chatgpt.com/backend-api/prefs", {
      method: "POST", body: JSON.stringify({ theme: "dark" }),
    });
    await t.win.fetch("https://chatgpt.com/backend-api/x", {
      method: "POST", body: new t.win.URLSearchParams({ a: "b" }),
    });
    await settle(t.win);
    assertEq(attachmentPosts(t).length, 0,
      "GET requests, JSON string bodies and URLSearchParams are not mistaken for uploads");
    t.dom.window.close();
  }
  {
    const t = bootInject("https://chatgpt.com/c/abc");
    const empty = { size: 0, type: "image/png", arrayBuffer: async () => new ArrayBuffer(0) };
    await t.win.fetch("https://files.oaiusercontent.com/f", { method: "PUT", body: empty });
    await settle(t.win);
    assertEq(attachmentPosts(t).length, 0, "a zero-byte body is ignored");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Capture never delays or alters the upload");
  {
    const t = bootInject("https://claude.ai/chat/abc");
    const fd = new t.win.FormData();
    const f = file(t.win, "big.zip", "application/zip", 5 * 1024 * 1024);
    fd.append("file", f);
    const r = await t.win.fetch("https://claude.ai/api/upload", { method: "POST", body: fd });
    assertEq(r.status, 200, "the site's own request still resolves normally");
    assertEq(t.requests.length, 1, "exactly one request reaches the network — nothing is duplicated");
    assertEq(t.requests[0].init.body, fd, "the site's body is passed through untouched");
    await settle(t.win);
    assertEq((allItems(t)[0]||{}).name, "big.zip", "and the archive is still captured");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Every important file type reaches the isolated world");
  {
    const t = bootInject("https://claude.ai/chat/abc");
    const files = [
      ["photo.jpg", "image/jpeg"], ["scan.pdf", "application/pdf"],
      ["report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
      ["notes.md", "text/markdown"], ["code.zip", "application/zip"],
    ];
    const fd = new t.win.FormData();
    for (const [n, ty] of files) fd.append("f", file(t.win, n, ty, 256));
    await t.win.fetch("https://claude.ai/api/upload", { method: "POST", body: fd });
    await settle(t.win, 80);
    const names = allItems(t).map(i => i.name);
    for (const [n] of files) assert(names.includes(n), `${n} is intercepted`);
    assert(allItems(t).every(i => !!i.file), "every one of them carries its bytes");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Text extraction still happens inline");
  {
    const t = bootInject("https://claude.ai/chat/abc");
    const fd = new t.win.FormData();
    fd.append("f", file(t.win, "main.py", "text/x-python", 100));
    await t.win.fetch("https://claude.ai/api/upload", { method: "POST", body: fd });
    await settle(t.win, 80);
    const it = allItems(t)[0] || {};
    assert(typeof it.text === "string" && it.text.length > 0,
      "a text-like file still has its content extracted inline for the CQDI pipeline");
    assertEq(it.text_full_len, 100, "and its true length recorded");
    assert(!!it.file, "while the original file is also forwarded for storage");
    t.dom.window.close();
  }
  {
    const t = bootInject("https://claude.ai/chat/abc");
    const fd = new t.win.FormData();
    fd.append("f", file(t.win, "photo.png", "image/png", 4096));
    await t.win.fetch("https://claude.ai/api/upload", { method: "POST", body: fd });
    await settle(t.win, 80);
    assertEq((allItems(t)[0]||{}).text, null, "a binary contributes no bogus extracted text");
    t.dom.window.close();
  }

  summary("Suite 6 — upload interception");
  process.exit(process.exitCode || 0);
})();
