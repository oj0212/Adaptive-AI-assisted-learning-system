const $ = (i) => document.getElementById(i);
const send = (m) => new Promise((r) => { try { chrome.runtime.sendMessage(m, r); } catch (e) { r(null); } });

// ---------------- state / refresh ----------------
async function refresh() {
  const s = await send({ type: "GET_STATS" });
  if (!s) return;

  // auth section
  $("loggedIn").classList.toggle("hide", !s.loggedIn);
  $("loggedOut").classList.toggle("hide", !!s.loggedIn);
  if (s.loggedIn) $("whoami").textContent = s.user_email || s.user_id || "signed in";
  // Shown back to the participant so a wrong cohort is visible immediately,
  // not discovered when their topic list looks unfamiliar.
  if ($("pStudy")) setPill($("pStudy"), s.study_label || s.study_id || "not set", !!s.study_id);

  // consent pills
  $("consent").checked = !!s.consentGiven;
  setPill($("pConsent"), s.consentGiven ? "Consent: given" : "Consent: none", s.consentGiven);
  const recActive = s.loggedIn && s.consentGiven && !s.paused;
  setPill($("pRec"), recActive ? "Recording: active" : "Recording: off", recActive);
  setPill($("pBackend"), s.configured ? "Backend: set" : "Backend: not set", s.configured);

  $("s-sent").textContent = s.sentCount || 0;
  $("s-pending").textContent = s.pending || 0;

  // gating: consent/topics/data only meaningful once logged in
  const gated = !s.loggedIn;
  ["consentCard","topicsCard","dataCard"].forEach(id => $(id).style.opacity = gated ? .5 : 1);
}
function setPill(el, text, on) {
  el.textContent = text;
  el.className = "pill " + (on ? "on" : "off");
}

// ---------------- auth ----------------
// Sign-in errors are spelled out rather than shown as a raw code: a
// mistyped study id and a wrong password produce very different remedies,
// and a participant who cannot tell them apart will retry the wrong one.
const LOGIN_ERRORS = {
  study_id_required: "Enter the study ID your coordinator gave you.",
  unknown_study: "That study ID was not recognised. Check it with your study coordinator — it must match exactly.",
  study_check_failed: "Could not verify the study ID (network problem). Please try again.",
};

$("loginBtn").addEventListener("click", async () => {
  const email = $("email").value.trim(), password = $("password").value;
  const study_id = $("studyId").value.trim();
  if (!email || !password) { $("authMsg").textContent = "Enter email and password."; return; }
  if (!study_id) { $("authMsg").textContent = LOGIN_ERRORS.study_id_required; return; }
  $("authMsg").textContent = "Signing in…";
  const r = await send({ type: "LOGIN", email, password, study_id });
  if (r && r.ok) {
    $("authMsg").textContent = "Signed in" + (r.study_label ? " — " + r.study_label + "." : ".");
  } else {
    const code = (r && r.error) || "unknown";
    $("authMsg").textContent = LOGIN_ERRORS[code] || ("Sign-in failed: " + code);
  }
  refresh(); loadTopics(); loadContexts();
});
$("signupBtn").addEventListener("click", async () => {
  const email = $("email").value.trim(), password = $("password").value;
  if (!email || !password) { $("authMsg").textContent = "Enter email and password."; return; }
  // The cohort is bound at sign-in, not at signup, so creating an account
  // without one is fine — but say so, or the field looks ignored.
  if (!$("studyId").value.trim()) {
    $("authMsg").textContent = "Account will be created — you will still need your study ID to sign in.";
  }
  $("authMsg").textContent = "Creating account…";
  const r = await send({ type: "SIGNUP", email, password });
  if (r && r.ok) {
    $("authMsg").textContent = r.needs_confirmation
      ? "Account created — check your email to confirm, then sign in."
      : "Account created and signed in.";
  } else if (r && r.error === "email_in_use") {
    // One account per email, by design: it is what keeps a participant's
    // data under a single id across devices. Say so plainly rather than
    // letting them try to register again.
    $("authMsg").textContent =
      "This email already has an account. Please sign in instead — use " +
      "'Forgot password?' via your study coordinator if you cannot get in.";
  } else {
    $("authMsg").textContent = "Signup failed: " + ((r && r.error) || "unknown");
  }
  refresh();
});
$("logoutBtn").addEventListener("click", async () => {
  await send({ type: "LOGOUT" });
  $("authMsg2").textContent = "Signed out.";
  refresh();
});

// ---------------- consent ----------------
$("saveConsent").addEventListener("click", async () => {
  if (!$("consent").checked) { $("consentMsg").textContent = "Please tick the consent box first."; return; }
  await send({ type: "SET_CONSENT", value: true });
  await send({ type: "SET_PAUSED", value: false });
  $("consentMsg").textContent = "Consent saved. You'll be asked per-chat which conversations to log.";
  refresh();
});
$("withdraw").addEventListener("click", async () => {
  await send({ type: "SET_CONSENT", value: false });
  $("consent").checked = false;
  $("consentMsg").textContent = "Consent withdrawn. Recording stopped.";
  refresh();
});

// ---------------- topics ----------------
async function loadTopics() {
  const r = await send({ type: "LIST_TOPICS" });
  const list = $("topicList"); list.innerHTML = "";

  // Custom topics can be switched off for a cohort, in which case the
  // participant chooses only from the study's preset list.
  const cfg = await getConfig();
  const allowCustom = !cfg || cfg.ALLOW_CUSTOM_TOPICS !== false;
  $("addTopicRow").classList.toggle("hide", !allowCustom);
  $("addTopicHint").textContent = allowCustom
    ? "Chats you log are grouped by topic — across chats and across LLMs. Create a topic here or when prompted in a chat."
    : "Chats you log are grouped by topic — across chats and across LLMs. Your study coordinator sets the topic list.";

  if (!r || !r.ok || !Array.isArray(r.topics) || !r.topics.length) {
    list.innerHTML = '<li class="tiny">No topics yet.</li>'; return;
  }
  // textContent, not innerHTML: a topic label is participant-entered text.
  for (const t of r.topics) {
    const li = document.createElement("li");
    li.textContent = t.label;
    if (t.is_preset) {
      const tag = document.createElement("span");
      tag.className = "pill on";
      tag.style.marginLeft = "8px";
      tag.textContent = "study topic";
      li.appendChild(tag);
    }
    list.appendChild(li);
  }
}
// Contexts are read-only here: the list is server-controlled, so this card
// exists to show participants what they will be asked, not to edit it.
async function loadContexts() {
  const r = await send({ type: "LIST_CONTEXTS" });
  const list = $("contextList");
  if (!list) return;
  list.innerHTML = "";
  const items = (r && r.ok && Array.isArray(r.contexts)) ? r.contexts : [];
  if (!items.length) { list.innerHTML = '<li class="tiny">No contexts configured.</li>'; return; }
  for (const c of items) {
    const li = document.createElement("li");
    li.textContent = c.label || c.id;
    list.appendChild(li);
  }
}

$("addTopic").addEventListener("click", async () => {
  const label = $("newTopic").value.trim();
  if (!label) return;
  $("topicMsg").textContent = "Adding…";
  const r = await send({ type: "CREATE_TOPIC", label });
  $("topicMsg").textContent = r && r.ok
    ? "Topic added."
    : (r && r.error === "custom_topics_disabled"
        ? "Your study coordinator sets the topic list for this study."
        : "Could not add topic.");
  $("newTopic").value = "";
  loadTopics();
});

// ---------------- my data (authenticated read of own rows) ----------------
// Uses the same Supabase config the worker uses; RLS scopes the result to
// this participant automatically because we send their access token.
let CONFIG_CACHE = null;
async function getConfig() {
  if (CONFIG_CACHE) return CONFIG_CACHE;
  // Ask the worker for the values rather than importing config.js here:
  // the options page is a classic script, so no module import is needed
  // and there is one less failure mode.
  const r = await send({ type: "GET_CONFIG" });
  if (r && r.ok) { CONFIG_CACHE = r.config; return CONFIG_CACHE; }
  return null;
}
async function getToken() {
  const d = await chrome.storage.local.get(["access_token"]);
  return d.access_token || null;
}

let lastRows = null;
async function fetchMyData() {
  const cfg = await getConfig();
  const token = await getToken();
  if (!cfg) { $("dataMsg").textContent = "Backend not configured."; return null; }
  if (!token) { $("dataMsg").textContent = "Sign in first."; return null; }
  try {
    const r = await fetch(
      `${cfg.SUPABASE_URL}/rest/v1/${cfg.TABLE}?select=inserted_at,platform,conversation_id,topic_id,context,event_type,ts,local_hour,local_dow,tz_offset_min,client_version,payload&order=ts.asc`,
      { headers: {
        "apikey": cfg.SUPABASE_ANON_KEY,
        "Authorization": "Bearer " + token,
      }}
    );
    if (!r.ok) { $("dataMsg").textContent = "Fetch failed (" + r.status + ")."; return null; }
    const rows = await r.json();
    lastRows = Array.isArray(rows) ? rows : [];
    return lastRows;
  } catch (e) { $("dataMsg").textContent = "Network error."; return null; }
}

$("loadData").addEventListener("click", async () => {
  $("dataMsg").textContent = "Loading…";
  const rows = await fetchMyData();
  if (!rows) return;
  $("dataMsg").textContent = "";
  renderDataPreview(rows);
});

function renderDataPreview(rows) {
  const stats = summarize(rows);
  $("dataStats").innerHTML =
    `Total events: <b>${rows.length}</b> · turns: <b>${stats.turns}</b> · topics: <b>${stats.topics}</b> · contexts: <b>${stats.contexts}</b> · conversations: <b>${stats.convs}</b>`;
  const table = $("dataTable");
  table.classList.remove("hide");
  // The LAST 40 rows, newest first. Rows are fetched in ascending time order
  // (which the CSV/JSON export needs), so slicing from the front showed the
  // participant their oldest activity — usually from months earlier, and
  // never what they had just done.
  const preview = rows.slice(-40).reverse();
  let html = "<tr><th>time (IST)</th><th>platform</th><th>context</th><th>type</th><th>role</th><th>text (preview)</th></tr>";
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  for (const r of preview) {
    const p = r.payload || {};
    const text = esc((p.text || "").slice(0, 120));
    html += `<tr><td>${esc(istPretty(r.ts, r.inserted_at))}</td>`
         +  `<td>${esc(r.platform)}</td><td>${esc(r.context)}</td><td>${esc(r.event_type)}</td>`
         +  `<td>${esc(p.role)}</td><td>${text}</td></tr>`;
  }
  table.innerHTML = html;
  if (rows.length > 40) $("dataMsg").textContent = `Showing the 40 most recent of ${rows.length}. Download for the full set.`;
}
// The raw value is UTC epoch ms. A participant reading their own data wants
// their own clock, written the way a person writes a time — not an ISO
// string with a Z on the end. `ts` is preferred over `inserted_at` because
// it is when the event HAPPENED, not when the server received it.
function istPretty(ts, fallbackIso) {
  const ms = Number(ts) || (fallbackIso ? Date.parse(fallbackIso) : NaN);
  if (!ms || Number.isNaN(ms)) return "";
  try {
    return new Date(ms).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true,
    });
  } catch (e) { return new Date(ms).toISOString().slice(0, 16).replace("T", " "); }
}

function summarize(rows) {
  const topics = new Set(), convs = new Set(), contexts = new Set(); let turns = 0;
  for (const r of rows) {
    if (r.topic_id) topics.add(r.topic_id);
    if (r.conversation_id) convs.add(r.conversation_id);
    if (r.context) contexts.add(r.context);
    if (r.event_type === "turn") turns++;
  }
  return { turns, topics: topics.size, convs: convs.size, contexts: contexts.size };
}

$("dlJson").addEventListener("click", async () => {
  const rows = lastRows || await fetchMyData();
  if (!rows) return;
  // Exports stay in ascending time order regardless of how the preview is
  // sorted: the download is an analysis artefact, not a screen view.
  download("learnlog_mydata.json", JSON.stringify(rows, null, 2), "application/json");
});
$("dlCsv").addEventListener("click", async () => {
  const rows = lastRows || await fetchMyData();
  if (!rows) return;
  download("learnlog_mydata.csv", toCsv(rows), "text/csv");
});

// Attachment events carry an items[] array; surface the first item's stored
// file in the flat CSV so a participant can see what was kept.
function firstItem(payload, key) {
  const it = payload && Array.isArray(payload.items) ? payload.items[0] : null;
  return it ? (it[key] == null ? "" : it[key]) : "";
}

function toCsv(rows) {
  const cols = ["inserted_at","platform","conversation_id","topic_id","context","event_type","ts",
                "local_hour","local_dow","tz_offset_min","role","turn_index","source",
                "verified","model","char_len","text","storage_path","sha256"];
  cols.splice(1, 0, "when_ist");
  const esc = (v) => {
    if (v == null) return "";
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [cols.join(",")];
  for (const r of rows) {
    const p = r.payload || {};
    lines.push([
      r.inserted_at, istPretty(r.ts, r.inserted_at),
      r.platform, r.conversation_id, r.topic_id, r.context, r.event_type, r.ts,
      r.local_hour, r.local_dow, r.tz_offset_min,
      p.role, p.turn_index, p.source, p.verified, p.model, p.char_len, p.text,
      firstItem(p, "storage_path"), firstItem(p, "sha256"),
    ].map(esc).join(","));
  }
  return lines.join("\n");
}

function download(name, content, mime) {
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    $("dataMsg").textContent = "Downloaded " + name;
  } catch (e) { $("dataMsg").textContent = "Download failed."; }
}

// ---------------- maintenance ----------------
$("flush").addEventListener("click", async () => {
  $("dmsg").textContent = "Sending…";
  await send({ type: "FLUSH_NOW" });
  setTimeout(() => { $("dmsg").textContent = "Done."; refresh(); }, 1200);
});
$("wipe").addEventListener("click", async () => {
  if (!confirm("Clear data still queued on this device that hasn't uploaded yet?")) return;
  await send({ type: "WIPE_LOCAL" });
  $("dmsg").textContent = "Local queue cleared.";
  refresh();
});

// ---------------- init ----------------
refresh();
loadTopics();
loadContexts();
setInterval(refresh, 4000);
