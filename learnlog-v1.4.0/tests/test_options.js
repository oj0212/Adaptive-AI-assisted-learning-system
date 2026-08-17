/* ============================================================
   Suite 7 — the options page "My data" view

   Rows are fetched in ASCENDING time order because the CSV/JSON export is
   an analysis artefact and must stay chronological. The on-screen preview
   is a different thing: a participant opening "My data" wants to see what
   they just did, not their first week. Those two requirements pull in
   opposite directions, so both are pinned here.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require(path.join(__dirname, "..", "..", "node_modules", "jsdom"));
const { assert, assertEq, section, summary } = require("./harness");

const SRC = process.env.LL_SRC || path.join(__dirname, "..");

let loginReply = null;
function bootOptions(rows) {
  const html = fs.readFileSync(path.join(SRC, "options.html"), "utf8");
  const dom = new JSDOM(html, { url: "chrome-extension://test/options.html", runScripts: "outside-only" });
  const win = dom.window;

  const downloads = [];
  win.chrome = {
    runtime: {
      sendMessage: (msg, cb) => {
        let r = { ok: true };
        if (msg.type === "GET_STATS") r = { loggedIn: true, consentGiven: true, paused: false, configured: true, sentCount: 5, pending: 0, study_id: "btech-2026", study_label: "B.Tech cohort 2026" };
        if (msg.type === "LIST_CONTEXTS") r = { ok: true, contexts: [{ id: "lab", label: "Lab" }] };
        if (msg.type === "LOGIN") r = loginReply || { ok: true, study_id: "btech-2026", study_label: "B.Tech cohort 2026" };
        if (msg.type === "GET_CONFIG") r = { ok: true, config: { SUPABASE_URL: "https://t.supabase.co", SUPABASE_ANON_KEY: "k", TABLE: "events", ALLOW_CUSTOM_TOPICS: true, CONTEXTS: [] } };
        if (msg.type === "LIST_TOPICS") r = { ok: true, topics: [] };
        if (typeof cb === "function") cb(r);
        return Promise.resolve(r);
      },
      openOptionsPage: () => {},
    },
    storage: { local: { get: async () => ({ access_token: "tok" }) } },
  };
  win.fetch = async () => ({ ok: true, status: 200, json: async () => rows });
  win.URL.createObjectURL = () => "blob:x";
  win.URL.revokeObjectURL = () => {};
  const origBlob = win.Blob;
  win.Blob = function (parts, opts) { downloads.push({ text: parts.join(""), type: opts && opts.type }); return new origBlob(parts, opts); };

  win.eval(fs.readFileSync(path.join(SRC, "options.js"), "utf8"));
  return { dom, win, doc: win.document, downloads };
}

/** n rows, ascending in time — the order the REST query returns */
function makeRows(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      inserted_at: new Date(Date.UTC(2026, 0, 1 + i, 9, 0, 0)).toISOString(),
      platform: "chatgpt", conversation_id: "c" + i, topic_id: "p1", context: "lab",
      event_type: "turn", ts: 1000 + i, local_hour: 9, local_dow: 1, tz_offset_min: 330,
      client_version: "1.2.0",
      payload: { role: "learner", text: "message number " + i, turn_index: i },
    });
  }
  return out;
}

const rowsOf = (doc) => [...doc.querySelectorAll("#dataTable tr")].slice(1);
const cellText = (tr, i) => tr.children[i].textContent;
const tick = (win, ms = 30) => new Promise(r => win.setTimeout(r, ms));

(async () => {

  // ------------------------------------------------------------
  section("The preview shows the MOST RECENT activity");
  {
    const t = bootOptions(makeRows(100));
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);

    const trs = rowsOf(t.doc);
    assertEq(trs.length, 40, "40 rows are previewed");

    const texts = trs.map(tr => cellText(tr, 5));
    assert(texts[0].includes("message number 99"),
      "the FIRST row shown is the newest event, not the oldest");
    assert(texts[texts.length - 1].includes("message number 60"),
      "the LAST row shown is the 40th-newest — i.e. the window is the tail, not the head");
    assert(!texts.some(x => x.includes("message number 0")),
      "the participant's very first event is no longer what greets them");

    // Ordering within the window must be strictly newest-first.
    const nums = texts.map(x => parseInt(x.match(/number (\d+)/)[1], 10));
    let desc = true;
    for (let i = 1; i < nums.length; i++) if (nums[i] > nums[i - 1]) desc = false;
    assert(desc, "the preview is sorted newest-first throughout");

    const msg = t.doc.getElementById("dataMsg").textContent;
    assert(/most recent/i.test(msg), "the caption says the 40 most recent, not 'first 40'");
    assert(msg.includes("100"), "and states the true total");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Small datasets are unaffected");
  {
    const t = bootOptions(makeRows(5));
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    const trs = rowsOf(t.doc);
    assertEq(trs.length, 5, "fewer than 40 rows shows all of them");
    assert(cellText(trs[0], 5).includes("message number 4"), "still newest-first");
    assertEq(t.doc.getElementById("dataMsg").textContent, "", "no truncation caption when nothing is truncated");
    t.dom.window.close();
  }
  {
    const t = bootOptions([]);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    assertEq(rowsOf(t.doc).length, 0, "an empty dataset renders no rows and does not throw");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("The EXPORT stays chronological");
  {
    const t = bootOptions(makeRows(100));
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    t.doc.getElementById("dlJson").click();
    await tick(t.win, 60);

    const json = JSON.parse(t.downloads[t.downloads.length - 1].text);
    assertEq(json.length, 100, "the export contains every row, not just the previewed window");
    assert(json[0].payload.text.includes("number 0"), "the export still STARTS at the oldest event");
    assert(json[99].payload.text.includes("number 99"), "and ends at the newest");
    assertEq(json[0].ts < json[99].ts, true, "export order is ascending — the analysis artefact is unchanged");
    t.dom.window.close();
  }
  {
    const t = bootOptions(makeRows(10));
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    t.doc.getElementById("dlCsv").click();
    await tick(t.win, 60);

    const csv = t.downloads[t.downloads.length - 1].text.split("\n");
    const header = csv[0];
    assert(header.includes("context"), "the CSV carries the context column");
    assert(header.includes("storage_path"), "and the attachment storage path");
    assert(header.includes("sha256"), "and its hash");
    assert(csv[1].includes("number 0"), "the CSV body is chronological, oldest first");
    assertEq(csv.length, 11, "one header plus one row per event");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Attachment rows surface their stored file");
  {
    const rows = makeRows(2);
    rows.push({
      inserted_at: "2026-02-01T10:00:00.000Z", platform: "chatgpt", conversation_id: "c9",
      topic_id: "p1", context: "lab", event_type: "attachment", ts: 9999,
      local_hour: 10, local_dow: 1, tz_offset_min: 330, client_version: "1.2.0",
      payload: { logged: true, items: [{ name: "waveform.png", content_type: "image/png",
        storage_path: "uid/abc.png", sha256: "abc" }] },
    });
    const t = bootOptions(rows);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    t.doc.getElementById("dlCsv").click();
    await tick(t.win, 60);

    const csv = t.downloads[t.downloads.length - 1].text;
    assert(csv.includes("uid/abc.png"), "a participant can see which of their files was kept");
    const first = rowsOf(t.doc)[0];
    assertEq(cellText(first, 3), "attachment", "the attachment event is visible in the preview");
    assertEq(cellText(first, 2), "lab", "with its context");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Untrusted text is escaped, not injected");
  {
    const rows = makeRows(1);
    rows[0].payload.text = '<img src=x onerror="window.__pwned=1">';
    rows[0].platform = '<script>window.__pwned2=1</script>';
    const t = bootOptions(rows);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    assert(!t.win.__pwned && !t.win.__pwned2,
      "a filename or message containing HTML cannot execute in the options page");
    assert(t.doc.querySelector("#dataTable").innerHTML.includes("&lt;"),
      "it is rendered as escaped text instead");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Times are shown in IST, written the way a person writes them");
  {
    // 1786568648830 ms — the same value captured in the field, where the
    // client recorded local_hour = 2. IST renders it as 02:34 AM on 13 Aug.
    const rows = makeRows(1);
    rows[0].ts = 1786568648830;
    rows[0].inserted_at = "2026-08-12T21:04:15.472Z";
    const t = bootOptions(rows);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);

    const shown = cellText(rowsOf(t.doc)[0], 0);
    assert(/13 Aug 2026/.test(shown), "the IST calendar date is shown, not the UTC one");
    assert(/02:34/.test(shown), "at the IST wall-clock time");
    assert(/am/i.test(shown), "with am/pm rather than a 24-hour string");
    assert(!/T|Z|GMT|UTC/.test(shown), "and no ISO or UTC artefacts");

    const header = t.doc.querySelector("#dataTable tr").children[0].textContent;
    assert(/IST/.test(header), "the column says which timezone it is");
    t.dom.window.close();
  }
  {
    // The event's own time, not the server's receipt time — they differ
    // whenever an event was buffered offline and uploaded later.
    const rows = makeRows(1);
    rows[0].ts = 1786568648830;                       // 13 Aug 2026 02:34 IST
    rows[0].inserted_at = "2026-09-01T00:00:00.000Z"; // uploaded weeks later
    const t = bootOptions(rows);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    const shown = cellText(rowsOf(t.doc)[0], 0);
    assert(/13 Aug 2026/.test(shown), "a buffered event shows when it HAPPENED, not when it uploaded");
    t.dom.window.close();
  }
  {
    const rows = makeRows(1);
    delete rows[0].ts;
    rows[0].inserted_at = "2026-08-12T21:04:15.472Z";
    const t = bootOptions(rows);
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    assert(/13 Aug 2026/.test(cellText(rowsOf(t.doc)[0], 0)),
      "a row with no ts falls back to inserted_at rather than showing blank");
    t.dom.window.close();
  }
  {
    const t = bootOptions(makeRows(3));
    await tick(t.win);
    t.doc.getElementById("loadData").click();
    await tick(t.win, 60);
    t.doc.getElementById("dlCsv").click();
    await tick(t.win, 60);
    const csv = t.downloads[t.downloads.length - 1].text.split("\n");
    assert(csv[0].includes("when_ist"), "the CSV gains a readable IST column");
    assert(csv[0].includes("inserted_at") && csv[0].includes("ts"),
      "while keeping the raw UTC values — the export must stay machine-readable");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Study ID at sign-in (v1.4.0)");
  {
    const t = bootOptions([]);
    await tick(t.win);
    assert(!!t.doc.getElementById("studyId"), "the sign-in form has a study ID field");
    assert(/IST|Study/i.test(t.doc.body.textContent), "the form explains what it is for");
    t.dom.window.close();
  }
  {
    loginReply = null;
    const t = bootOptions([]);
    await tick(t.win);
    t.doc.getElementById("email").value = "a@b.c";
    t.doc.getElementById("password").value = "pw";
    // deliberately blank study id
    t.doc.getElementById("loginBtn").click();
    await tick(t.win, 40);
    assert(/study ID/i.test(t.doc.getElementById("authMsg").textContent),
      "signing in without a study ID is refused before any network call");
    t.dom.window.close();
  }
  {
    loginReply = { ok: false, error: "unknown_study" };
    const t = bootOptions([]);
    await tick(t.win);
    t.doc.getElementById("email").value = "a@b.c";
    t.doc.getElementById("password").value = "pw";
    t.doc.getElementById("studyId").value = "btech2026";
    t.doc.getElementById("loginBtn").click();
    await tick(t.win, 40);
    const msg = t.doc.getElementById("authMsg").textContent;
    assert(/not recognised|coordinator/i.test(msg),
      "a mistyped study ID gets an explanation, not a raw error code");
    assert(!/unknown_study/.test(msg), "and the internal code is not shown to the participant");
    t.dom.window.close();
  }
  {
    loginReply = { ok: true, study_id: "phd-2026", study_label: "PhD cohort 2026" };
    const t = bootOptions([]);
    await tick(t.win);
    t.doc.getElementById("email").value = "a@b.c";
    t.doc.getElementById("password").value = "pw";
    t.doc.getElementById("studyId").value = "phd-2026";
    t.doc.getElementById("loginBtn").click();
    await tick(t.win, 40);
    assert(/PhD cohort 2026/.test(t.doc.getElementById("authMsg").textContent),
      "a successful sign-in confirms WHICH cohort was joined");
    loginReply = null;
    t.dom.window.close();
  }
  {
    const t = bootOptions([]);
    await tick(t.win, 40);
    assert(/B\.Tech cohort 2026/.test(t.doc.getElementById("pStudy").textContent),
      "the signed-in view shows the current cohort, so a wrong one is visible immediately");
    t.dom.window.close();
  }

  summary("Suite 7 — options page");
  process.exit(process.exitCode || 0);
})();
