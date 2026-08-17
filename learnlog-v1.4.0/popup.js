const $ = (i) => document.getElementById(i);
const send = (m) => new Promise((r) => { try { chrome.runtime.sendMessage(m, r); } catch(e){ r(null);} });

// Problems the participant can actually act on are surfaced here. A client
// that has silently stopped uploading is the single most expensive failure
// in a multi-month study, so it is never left invisible.
function diagnose(s) {
  const h = s.health || {};
  if (!s.configured) return { level: "err", msg: "Backend not configured. Contact the study coordinator." };
  if (!s.loggedIn)   return { level: "err", msg: "Signed out — data is being saved locally but not uploaded. Sign in to resume." };
  if (h.lastError === "signed_out") return { level: "err", msg: "Your session expired. Please sign in again." };
  if (!s.consentGiven) return { level: "warn", msg: "Consent not given yet. Open settings to complete setup." };
  if ((h.droppedLocal || 0) > 0) return { level: "err", msg: `Local storage filled and ${h.droppedLocal} events were dropped. Please report this.` };
  if ((h.consecutiveFailures || 0) >= 3) return { level: "warn", msg: "Uploads are failing. Check your internet connection." };
  if ((s.pending || 0) > 2000) return { level: "warn", msg: `${s.pending} events waiting to upload.` };
  return null;
}

async function refresh() {
  const s = await send({ type: "GET_STATS" });
  if (!s) return;
  $("pause").checked = !!s.paused;
  const dot = $("dot"), st = $("st");
  $("pauserow").style.display = s.loggedIn ? "flex" : "none";

  const d = diagnose(s);
  const warn = $("loginwarn");
  if (d) {
    warn.style.display = "block";
    warn.textContent = d.msg;
    warn.className = d.level === "err" ? "warn err" : "warn";
  } else {
    warn.style.display = "none";
  }

  if (!s.loggedIn) { dot.className = "dot"; st.textContent = "Signed out"; }
  else if (!s.consentGiven) { dot.className = "dot"; st.textContent = "Consent needed"; }
  else if (s.paused) { dot.className = "dot paused"; st.textContent = "Paused"; }
  else if (d && d.level === "err") { dot.className = "dot"; st.textContent = "Needs attention"; }
  else { dot.className = "dot on"; st.textContent = "Recording (per-chat)"; }

  const parts = [];
  if (s.user_email) parts.push(s.user_email);
  parts.push(`${s.sentCount || 0} sent`);
  if (s.pending) parts.push(`${s.pending} queued`);
  $("mini").textContent = parts.join(" · ");
}
$("pause").addEventListener("change", async (e) => { await send({ type: "SET_PAUSED", value: e.target.checked }); refresh(); });
$("opts").addEventListener("click", () => chrome.runtime.openOptionsPage());
refresh();
setInterval(refresh, 3000);
