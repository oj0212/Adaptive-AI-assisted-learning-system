/* ============================================================
   Suite 5 — attachment capture (v1.2.0)

   Drives the real content.js attachment path: the permission prompt, the
   allowlist decision, the Supabase Storage upload, and the degradation
   paths. The whole point of this release is that a student's image or PDF
   is retrievable afterwards, so these assertions follow the bytes from the
   intercepted upload through to a resolvable storage_path.
   ============================================================ */
const { boot, tick, click, assert, assertEq, section, summary } = require("./harness");

const DECIDED = { decided: true, log: true, topic_id: "p1", topic_label: "Digital Design", context: "lab" };

const CFG = {
  SUPABASE_URL: "https://test.supabase.co",
  SUPABASE_ANON_KEY: "anon-key",
  TABLE: "events",
  ATTACHMENTS: {
    ENABLED: true,
    BUCKET: "attachments",
    MAX_BYTES: 25 * 1024 * 1024,
    ALLOW_EXT: ["png","jpg","jpeg","gif","webp","pdf","doc","docx","xlsx","pptx","md","txt","csv","py","zip","tar","gz"],
    ALLOW_MIME_PREFIX: ["image/", "application/pdf", "text/"],
    UPLOAD_RETRIES: 3,
  },
};

/** a File whose first bytes are a real format signature, for sniff tests */
function fakeFileWithSig(win, sig, size) {
  const data = new Uint8Array(size);
  sig.forEach((b, i) => { data[i] = b; });
  return {
    name: null, type: "", size,
    arrayBuffer: async () => data.buffer,
    text: async () => "",
  };
}

/** a stand-in File: real Blob semantics, no filesystem */
function fakeFile(win, { name, type, bytes }) {
  const data = new Uint8Array(bytes || 32).fill(7);
  return {
    name, type, size: data.length,
    arrayBuffer: async () => data.buffer,
    text: async () => "x".repeat(data.length),
  };
}

function makeBoot(over = {}) {
  const uploads = [];
  const t = boot({
    decision: DECIDED,
    onSend: (m) => {
      if (m.type === "GET_CONFIG") return { ok: true, config: over.config || CFG };
      if (m.type === "REQUEST_ATTACHMENT_PERMISSION") return { shown: true };
      return null;
    },
  });
  // chrome.storage must yield a signed-in participant for the upload path.
  t.win.chrome.storage.local.get = async () => ({
    access_token: "tok-123",
    user_id: "aaaaaaaa-0000-0000-0000-000000000001",
  });
  // Intercept the Storage upload.
  t.win.fetch = async (url, init) => {
    uploads.push({ url: String(url), init });
    const status = over.uploadStatus || 200;
    return { ok: status >= 200 && status < 300, status };
  };
  t.uploads = uploads;
  return t;
}

const attEvents = (t) =>
  t.sent.filter(m => m.type === "EVENT" && m.ev.event_type === "attachment").map(m => m.ev);

/** feed inject.js's postMessage payload straight into content.js.
 *  content.js guards on `e.source !== window`, and jsdom's postMessage does
 *  not populate `source`, so the event is constructed explicitly — this is
 *  what a real page-world post looks like from the isolated world's side. */
function detect(t, items) {
  const ev = new t.win.MessageEvent("message", {
    data: { __ll: true, kind: "attachment_detected", data: { items, ts: Date.now() } },
    origin: t.win.location.origin,
  });
  Object.defineProperty(ev, "source", { value: t.win });
  t.win.dispatchEvent(ev);
}

async function grant(t, allow = true) {
  t.msgTo({ type: "ATTACHMENT_PERMISSION_SET", allow_content: allow });
  await tick(t.win, 60);
}

(async () => {

  // ------------------------------------------------------------
  section("An image is captured and stored");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });

    const f = fakeFile(t.win, { name: "waveform.png", type: "image/png", bytes: 4096 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 30);

    const ask = t.sent.find(m => m.type === "REQUEST_ATTACHMENT_PERMISSION");
    assert(!!ask, "the participant is asked before any byte is uploaded");
    assertEq(t.uploads.length, 0, "nothing is uploaded while permission is pending");

    await grant(t, true);
    assertEq(t.uploads.length, 1, "granting permission uploads exactly one object");

    const u = t.uploads[0];
    assert(u.url.includes("/storage/v1/object/attachments/"), "it goes to the attachments bucket");
    assert(u.url.includes("aaaaaaaa-0000-0000-0000-000000000001/"),
      "the object is namespaced under the participant's uuid, which is what the bucket RLS checks");
    assert(/\/[0-9a-f]{64}\.png$/.test(u.url), "the object is content-addressed by sha256 with the real extension");
    assertEq(u.init.headers["x-upsert"], "true", "upsert makes a retry idempotent rather than duplicating");
    assertEq(u.init.headers["Content-Type"], "image/png", "the file's content type is preserved");
    assert(String(u.init.headers.Authorization).includes("tok-123"), "the participant's own token authorises the write");

    const ev = attEvents(t)[0];
    assertEq(ev.event_type, "attachment", "an attachment event is emitted");
    assertEq(ev.payload.logged, true, "it records that content was logged");
    const it = ev.payload.items[0];
    assert(!!it.storage_path, "the event carries the storage path");
    assert(/^aaaaaaaa-0000-0000-0000-000000000001\/[0-9a-f]{64}\.png$/.test(it.storage_path),
      "the path recorded matches the object actually written");
    assertEq(it.sha256.length, 64, "a sha256 is recorded for integrity checking");
    assertEq(it.storage_error, null, "no error is recorded on the happy path");
    assertEq(it.content_type, "image/png", "the content type survives to the database");
    assert(!("file" in it), "the File object itself never enters the event payload");
    assert(typeof JSON.stringify(ev).length === "number", "the event is JSON-serialisable for the worker hop");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Every important file type is accepted");
  {
    const cases = [
      ["diagram.pdf",  "application/pdf", "pdf"],
      ["report.docx",  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
      ["data.xlsx",    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
      ["slides.pptx",  "application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
      ["notes.md",     "text/markdown", "md"],
      ["project.zip",  "application/zip", "zip"],
      ["photo.jpg",    "image/jpeg", "jpg"],
      ["script.py",    "text/x-python", "py"],
    ];
    for (const [name, type, ext] of cases) {
      const t = makeBoot();
      await tick(t.win, 30);
      t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
      const f = fakeFile(t.win, { name, type, bytes: 128 });
      detect(t, [{ kind: "upload", name, size: f.size, content_type: type, file: f }]);
      await tick(t.win, 20);
      await grant(t, true);
      const it = attEvents(t)[0].payload.items[0];
      assert(!!it.storage_path, `${ext.toUpperCase()} is stored (${name})`);
      assert(it.storage_path.endsWith("." + ext), `${name} keeps its .${ext} extension in the bucket`);
      t.dom.window.close();
    }
  }

  // ------------------------------------------------------------
  section("A pasted screenshot with no filename still works");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: null, type: "image/png", bytes: 900 });
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: "image/png", file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assert(!!it.storage_path, "a nameless image is matched on its MIME type and stored");
    assert(it.storage_path.endsWith(".png"), "and gets a sensible extension from the MIME type");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Declining stores nothing");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "private.pdf", type: "application/pdf", bytes: 2048 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 20);
    await grant(t, false);

    assertEq(t.uploads.length, 0, "declining uploads nothing at all");
    const ev = attEvents(t)[0];
    assertEq(ev.payload.logged, false, "the event records that content was not logged");
    assertEq(ev.payload.reason, "declined", "and why");
    assert(!ev.payload.items, "no items[] — so no path, no hash, no filename");
    assert(!!ev.payload.items_meta, "metadata is still recorded, so the upload is not invisible to the study");
    assertEq(ev.payload.items_meta[0].name, "[NAME]", "the filename is redacted in the metadata-only record");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Degradation is explicit, never silent");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "lecture.mkv", type: "video/x-matroska", bytes: 512 });
    detect(t, [{ kind: "upload", name: f.name, size: 900 * 1024 * 1024, content_type: f.type, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assertEq(t.uploads.length, 0, "an oversized file is not uploaded");
    assertEq(it.storage_error, "too_large", "and the reason is recorded on the row");
    assertEq(it.storage_path, null, "no path is claimed for a file that was not stored");
    assertEq(it.name, "lecture.mkv", "its metadata is still captured");
    t.dom.window.close();
  }
  {
    // Two retries rather than three so the exponential backoff (800ms,
    // 1600ms) completes inside the test's patience.
    const t = makeBoot({ uploadStatus: 500, config: { ...CFG, ATTACHMENTS: { ...CFG.ATTACHMENTS, UPLOAD_RETRIES: 2 } } });
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "notes.pdf", type: "application/pdf", bytes: 256 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 20);
    t.msgTo({ type: "ATTACHMENT_PERMISSION_SET", allow_content: true });
    await tick(t.win, 5000);   // allow the backoff retries to run out
    const evs = attEvents(t);
    assert(evs.length === 1, "a failing upload still produces exactly one event");
    const it = evs[0].payload.items[0];
    assertEq(it.storage_path, null, "no path is recorded when the upload failed");
    assertEq(it.storage_error, "upload_failed", "the failure is named on the row");
    assert(t.uploads.length > 1, "the upload was retried before giving up");
    t.dom.window.close();
  }
  {
    const t = makeBoot({ uploadStatus: 403 });
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "x.png", type: "image/png", bytes: 64 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assertEq(it.storage_error, "http_403", "an auth failure is reported precisely, not as a generic error");
    assertEq(t.uploads.length, 1, "a 4xx is not retried — it will never succeed");
    t.dom.window.close();
  }
  {
    const t = makeBoot({ config: { ...CFG, ATTACHMENTS: { ...CFG.ATTACHMENTS, ENABLED: false } } });
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "x.png", type: "image/png", bytes: 64 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    assertEq(t.uploads.length, 0, "ENABLED=false uploads nothing");
    assertEq(attEvents(t)[0].payload.items[0].storage_error, "disabled",
      "and says so, so an empty bucket is never a mystery");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Text extraction still works alongside the binary");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFile(t.win, { name: "main.py", type: "text/x-python", bytes: 64 });
    detect(t, [{
      kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f,
      text: "print('hello')", text_truncated: false, text_full_len: 14,
    }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assertEq(it.text, "print('hello')", "extracted text is still stored inline for the CQDI pipeline");
    assertEq(it.has_content, true, "and flagged");
    assert(!!it.storage_path, "while the original file is ALSO kept in storage");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Attachment capture never bypasses chat consent");
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({
      loggedIn: true, consentGiven: true, paused: false,
      convDecision: { decided: true, log: false, topic_id: null, topic_label: null, context: null },
    });
    const f = fakeFile(t.win, { name: "x.png", type: "image/png", bytes: 64 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 40);
    assertEq(t.uploads.length, 0, "a chat the participant declined to log uploads no attachments");
    assertEq(attEvents(t).length, 0, "and emits no attachment event");
    t.dom.window.close();
  }
  {
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: false, consentGiven: false, paused: false });
    const f = fakeFile(t.win, { name: "x.png", type: "image/png", bytes: 64 });
    detect(t, [{ kind: "upload", name: f.name, size: f.size, content_type: f.type, file: f }]);
    await tick(t.win, 40);
    assertEq(t.uploads.length, 0, "a signed-out participant uploads no attachments");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Files with NO name and NO content type (the Gemini case)");
  {
    // Gemini uploads bytes with neither a filename nor a MIME type. The
    // allowlist had nothing to match on, so these landed as unknown_type
    // with the correct size — the bytes were there, the label was not.
    const PNG_SIG = [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, PNG_SIG, 4096);
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: null, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);

    const it = attEvents(t)[0].payload.items[0];
    assert(!!it.storage_path, "GEMINI FIX: a nameless, typeless PNG is now identified and stored");
    assert(it.storage_path.endsWith(".png"), "its real type is recovered from the file signature");
    assertEq(it.content_type, "image/png", "and recorded on the row");
    assertEq(it.type_sniffed, true, "the row records that the type came from the bytes, not the site");
    assertEq(t.uploads[0].init.headers["Content-Type"], "image/png",
      "the object is stored with its true content type, so it previews correctly");
    t.dom.window.close();
  }
  {
    const PDF_SIG = [0x25,0x50,0x44,0x46,0x2d,0x31,0x2e,0x34];   // %PDF-1.4
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, PDF_SIG, 76357);
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: null, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assert(it.storage_path && it.storage_path.endsWith(".pdf"), "a nameless PDF is identified by %PDF and stored");
    assertEq(it.content_type, "application/pdf", "with the right content type");
    t.dom.window.close();
  }
  {
    const ZIP_SIG = [0x50,0x4b,0x03,0x04];
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, ZIP_SIG, 2048);
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: null, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assert(it.storage_path && it.storage_path.endsWith(".zip"),
      "a nameless ZIP container is stored (docx/xlsx are ZIPs, so the label is coarse but the bytes are right)");
    t.dom.window.close();
  }
  {
    const JPEG_SIG = [0xff,0xd8,0xff,0xe0];
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, JPEG_SIG, 1024);
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: null, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    assert((attEvents(t)[0].payload.items[0].storage_path || "").endsWith(".jpg"),
      "a nameless JPEG is identified");
    t.dom.window.close();
  }
  {
    // Unrecognisable bytes must still be refused rather than hoovered up.
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, [0x00,0x01,0x02,0x03], 512);
    detect(t, [{ kind: "upload", name: null, size: f.size, content_type: null, file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assertEq(it.storage_path, null, "bytes matching no known signature are still refused");
    assertEq(it.storage_error, "unknown_type", "and say so");
    assertEq(t.uploads.length, 0, "nothing is uploaded for an unidentifiable file");
    t.dom.window.close();
  }
  {
    // A declared filename must win over the signature: .docx is a ZIP, and
    // sniffing alone would downgrade it to .zip.
    const t = makeBoot();
    await tick(t.win, 30);
    t.getHook().setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });
    const f = fakeFileWithSig(t.win, [0x50,0x4b,0x03,0x04], 4096);
    detect(t, [{ kind: "upload", name: "report.docx", size: f.size,
      content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", file: f }]);
    await tick(t.win, 20);
    await grant(t, true);
    const it = attEvents(t)[0].payload.items[0];
    assert(it.storage_path.endsWith(".docx"), "a real filename beats the signature — .docx stays .docx, not .zip");
    assertEq(it.type_sniffed, false, "and the row records that no sniffing was needed");
    t.dom.window.close();
  }

  summary("Suite 5 — attachments");
  process.exit(process.exitCode || 0);
})();
