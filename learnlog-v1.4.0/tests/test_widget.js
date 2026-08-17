/* ============================================================
   Suite 1 — the per-chat consent widget

   Every assertion here drives the REAL widget rendered by the real
   content.js. The five "glitch" tests at the end are regressions for
   defects that existed in v1.0.0.
   ============================================================ */
const { boot, tick, click, select, type, assert, assertEq, section, summary } = require("./harness");

const TOPICS = [
  { id: "p1", label: "Digital Design",   is_preset: true },
  { id: "p2", label: "Microprocessors",  is_preset: true },
  { id: "o1", label: "My own topic",     is_preset: false },
];
const CONTEXTS = [
  { id: "tutorial",   label: "Tutorial" },
  { id: "self_study", label: "Self study" },
  { id: "lab",        label: "Lab" },
  { id: "lecture",    label: "Understanding a lecture" },
];

function showMsg(over = {}) {
  return Object.assign({
    type: "WIDGET_SHOW_CONSENT",
    conversation_id: "conv-test-1",
    platform: "chatgpt",
    topics: TOPICS,
    contexts: CONTEXTS,
    require_context: true,
    allow_custom_topics: true,
    suggestion: null,
  }, over);
}

const els = (card) => ({
  card,
  sec:     card.querySelector('[data-sec="topicpick"]'),
  ctxSec:  card.querySelector('[data-sec="ctxpick"]'),
  sel:     card.querySelector('[data-el="topicsel"]'),
  ctxSel:  card.querySelector('[data-el="ctxsel"]'),
  newIn:   card.querySelector('[data-el="newtopic"]'),
  err:     card.querySelector('[data-el="err"]'),
  confirm: card.querySelector('[data-act="confirm"]'),
  yes:     card.querySelector('[data-act="yes"]'),
  no:      card.querySelector('[data-act="no"]'),
  dismiss: card.querySelector('[data-act="dismiss"]'),
});
// Null-safe so the suite can also be pointed at v1.0.0 (which has no
// context step) and report every failure instead of crashing on the first.
const hidden = (el) => (el ? el.classList.contains("hide") : true);
const results = (t) => t.sent.filter(m => m.type === "CONSENT_WIDGET_RESULT");

(async () => {

  // ------------------------------------------------------------
  section("Initial render and step gating");
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());

    assert(!!e.card, "the consent card renders");
    assert(hidden(e.sec), "topic step is hidden until the participant says yes");
    assertEq(e.sel && e.sel.value, "", "topic select opens on the placeholder, nothing pre-selected");
    assert(!e.confirm || e.confirm.disabled, "Confirm starts disabled");

    click(t.win, e.yes);
    await tick(t.win);
    assert(!hidden(e.sec), "'Yes, log it' reveals the topic step");
    assert(hidden(e.ctxSec), "context step stays hidden until a topic is chosen");
    assert(!e.confirm || e.confirm.disabled, "Confirm still disabled with no topic");

    select(t.win, e.sel, "p1");
    await tick(t.win);
    assert(!hidden(e.ctxSec), "choosing a topic reveals the context step");
    assert(!e.confirm || e.confirm.disabled, "Confirm still disabled with a topic but no context");

    select(t.win, e.ctxSel, "lab");
    await tick(t.win);
    assert(e.confirm && !e.confirm.disabled, "Confirm enables once topic AND context are chosen");

    click(t.win, e.confirm);
    await tick(t.win);
    const r = results(t);
    assertEq(r.length, 1, "confirming sends exactly one result");
    assertEq(r[0].log, true, "result records log = true");
    assertEq(r[0].topic_id, "p1", "result carries the chosen topic id");
    assertEq(r[0].topic_label, "Digital Design", "result carries the clean topic label");
    assertEq(r[0].context, "lab", "result carries the chosen context");
    assert(!t.card(), "the card closes after confirming");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Topic list composition");
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg({ suggestion: { id: "p1", label: "Digital Design", score: 0.8 } }));
    await tick(t.win);
    const e = els(t.card());

    const opts = e.sel ? [...e.sel.querySelectorAll("option")] : [];
    const p1count = opts.filter(o => o.value === "p1").length;
    assertEq(p1count, 1, "the suggested topic appears once, not duplicated in the main list");

    const groups = e.sel ? [...e.sel.querySelectorAll("optgroup")].map(g => g.getAttribute("label")) : [];
    assert(groups.includes("Study topics"), "admin presets are grouped under 'Study topics'");
    assert(groups.includes("My topics"), "participant topics are grouped under 'My topics'");

    const presetGroup = e.sel && e.sel.querySelector('optgroup[label="Study topics"]');
    const presetLabels = presetGroup ? [...presetGroup.querySelectorAll("option")].map(o => o.textContent) : [];
    assertEq(presetLabels, ["Microprocessors"], "preset group holds the presets (minus the promoted suggestion)");

    // GLITCH REGRESSION: the label written to the database must not carry
    // the " — suggested" decoration shown in the dropdown.
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "p1"); await tick(t.win);
    select(t.win, e.ctxSel, "tutorial"); await tick(t.win);
    click(t.win, e.confirm); await tick(t.win);
    assertEq(results(t)[0].topic_label, "Digital Design",
      "GLITCH: suggested topic stores its clean label, not '… — suggested'");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Creating a new topic");
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);

    assert(hidden(e.newIn), "the new-topic field is hidden by default");
    select(t.win, e.sel, "__new__"); await tick(t.win);
    assert(!hidden(e.newIn), "choosing '+ Create new topic' reveals the text field");
    assert(!e.confirm || e.confirm.disabled, "Confirm disabled while the new topic name is empty");

    type(t.win, e.newIn, "Signals and Systems"); await tick(t.win);
    assert(!hidden(e.ctxSec), "context step appears once the new topic is named");
    select(t.win, e.ctxSel, "self_study"); await tick(t.win);
    assert(e.confirm && !e.confirm.disabled, "Confirm enables with a named new topic and a context");

    click(t.win, e.confirm); await tick(t.win);
    const r = results(t)[0];
    assertEq(r.new_topic_label, "Signals and Systems", "new topic name is submitted");
    assertEq(r.topic_id, null, "no topic id is submitted for a brand-new topic");
    assertEq(r.context, "self_study", "context is submitted alongside the new topic");
    t.dom.window.close();
  }

  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "__new__"); await tick(t.win);
    type(t.win, e.newIn, "   "); await tick(t.win);
    assert(!e.confirm || e.confirm.disabled, "whitespace-only topic name does not enable Confirm");
    assertEq(results(t).length, 0, "nothing is submitted for a blank topic name");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Admin policy switches");
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg({ allow_custom_topics: false }));
    await tick(t.win);
    const e = els(t.card());
    const values = e.sel ? [...e.sel.querySelectorAll("option")].map(o => o.value) : [];
    assert(!values.includes("__new__"),
      "ALLOW_CUSTOM_TOPICS=false removes '+ Create new topic' from the prompt");
    assert(values.includes("p1"), "preset topics are still offered when custom topics are off");
    t.dom.window.close();
  }
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg({ require_context: false }));
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "p1"); await tick(t.win);
    assert(e.confirm && !e.confirm.disabled, "REQUIRE_CONTEXT=false lets a topic alone enable Confirm");
    click(t.win, e.confirm); await tick(t.win);
    assertEq(results(t)[0].context, null, "context is null when it is not required");
    t.dom.window.close();
  }
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg({ contexts: [] }));
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "p1"); await tick(t.win);
    assert(e.confirm && !e.confirm.disabled,
      "an empty context list never blocks logging, even with REQUIRE_CONTEXT on");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Declining and dismissing");
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    click(t.win, els(t.card()).no);
    await tick(t.win);
    const r = results(t);
    assertEq(r.length, 1, "'No' sends a decision");
    assertEq(r[0].log, false, "'No' records log = false");
    assertEq(r[0].context, null, "'No' carries no context");
    t.dom.window.close();
  }
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    click(t.win, els(t.card()).dismiss);
    await tick(t.win);
    assertEq(results(t).length, 0, "dismissing is not a decision and sends no result");
    assert(!t.card(), "dismissing closes the card");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("GLITCH REGRESSIONS (defects present in v1.0.0)");

  // 1. Clicks landing on a nested element inside a button.
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());
    const inner = t.doc.createElement("span");
    inner.textContent = "Yes, log it";
    if (e.yes) { e.yes.textContent = ""; e.yes.appendChild(inner); }
    click(t.win, inner);           // e.target is the span, not the button
    await tick(t.win);
    assert(!hidden(e.sec),
      "GLITCH: a click on content INSIDE a button still activates it (closest, not e.target)");
    t.dom.window.close();
  }

  // 2. Host-page keyboard handlers must never see the widget's keystrokes.
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "__new__"); await tick(t.win);

    let escaped = 0;
    const spy = () => { escaped++; };
    t.doc.addEventListener("keydown", spy);
    t.doc.addEventListener("input", spy);
    t.doc.addEventListener("paste", spy);

    // composed:true is what real browser key/mouse events carry — it is the
    // flag that lets an event escape a shadow root and reach the host page's
    // document listeners. Without it this test would pass vacuously.
    const target = e.newIn || e.sel || e.card;
    target.dispatchEvent(new t.win.KeyboardEvent("keydown", { key: "a", bubbles: true, composed: true }));
    target.dispatchEvent(new t.win.Event("input", { bubbles: true, composed: true }));
    target.dispatchEvent(new t.win.Event("paste", { bubbles: true, composed: true }));
    await tick(t.win);
    assertEq(escaped, 0,
      "GLITCH: keystrokes are contained in the card and never reach the host page's handlers");

    let clicksEscaped = 0;
    t.doc.addEventListener("click", () => { clicksEscaped++; });
    click(t.win, e.sel || e.card);
    await tick(t.win);
    assertEq(clicksEscaped, 0, "GLITCH: clicks are contained and cannot trigger host click-away handlers");
    t.dom.window.close();
  }

  // 3. A re-show must not wipe a half-finished answer.
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    select(t.win, e.sel, "p2"); await tick(t.win);

    t.msgTo(showMsg());            // same conversation asked again
    await tick(t.win);
    const after = els(t.card());
    assertEq(after.sel && after.sel.value, "p2",
      "GLITCH: re-prompting the SAME chat preserves the topic already chosen");
    assert(!hidden(after.sec), "GLITCH: re-prompting does not collapse the widget back to step 1");
    assertEq(t.widget().querySelectorAll(".card").length, 1, "only one card is ever on screen");
    t.dom.window.close();
  }

  // 4. A different conversation legitimately replaces the card, and the
  //    replaced one reports a dismissal so it can be re-asked.
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg());
    await tick(t.win);
    click(t.win, els(t.card()).yes); await tick(t.win);
    select(t.win, els(t.card()).sel, "p1"); await tick(t.win);

    t.msgTo(showMsg({ conversation_id: "conv-test-2" }));
    await tick(t.win);
    const e2 = els(t.card());
    assertEq(e2.sel && e2.sel.value, "", "a DIFFERENT conversation gets a fresh, unselected prompt");
    assertEq(t.widget().querySelectorAll(".card").length, 1, "the previous card is torn down, not stacked");
    t.dom.window.close();
  }

  // 5. No topics at all: the select must not open on "+ Create new topic".
  {
    const t = boot();
    await tick(t.win, 30);
    t.msgTo(showMsg({ topics: [], suggestion: null }));
    await tick(t.win);
    const e = els(t.card());
    click(t.win, e.yes); await tick(t.win);
    assertEq(e.sel && e.sel.value, "",
      "GLITCH: with no topics the select stays on the placeholder, not '__new__'");
    assert(hidden(e.newIn),
      "GLITCH: the new-topic field is not left hidden-but-active in the empty-list case");
    assert(!e.confirm || e.confirm.disabled, "GLITCH: Confirm cannot be pressed into a dead end in the empty-list case");
    t.dom.window.close();
  }

  summary("Suite 1 — widget");
  process.exit(process.exitCode || 0);
})();
