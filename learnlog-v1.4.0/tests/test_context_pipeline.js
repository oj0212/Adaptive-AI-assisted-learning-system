/* ============================================================
   Suite 2 — context through the real capture pipeline

   Drives the production emitEvent / hold / flush path via the
   __LL_TEST_HOOK__ already built into content.js. The pre-consent
   holding queue is the delicate part: v1.0.0 lost the opening exchange
   of every conversation there, and the context stamp has to ride along
   with the topic stamp when the held turns are finally released.
   ============================================================ */
const { boot, tick, assert, assertEq, section, summary } = require("./harness");

const events = (t) => t.sent.filter(m => m.type === "EVENT").map(m => m.ev);
const turns  = (t) => events(t).filter(e => e.event_type === "turn");

const DECIDED = {
  decided: true, log: true,
  topic_id: "p1", topic_label: "Digital Design", context: "lab",
};

(async () => {

  // ------------------------------------------------------------
  section("Context is stamped on every event of a decided chat");
  {
    const t = boot({ decision: DECIDED });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({ loggedIn: true, consentGiven: true, paused: false, convDecision: { ...DECIDED } });

    h.emitEvent("turn", { role: "learner", text: "how do I debounce this switch", turn_index: 0 });
    h.emitEvent("focus", { away_ms: 4200 });
    await tick(t.win);

    const evs = events(t);
    assertEq(evs.length, 2, "both events reach the background buffer");
    assert(evs.every(e => e.context === "lab"), "context is stamped on turn AND behavioural events");
    assert(evs.every(e => e.topic_id === "p1"), "topic is stamped alongside it");
    assert(evs.every(e => "context" in e), "context is a top-level field, not buried in payload");
    assert(evs.every(e => !("context" in (e.payload || {}))),
      "context is NOT duplicated into payload — it must stay out of the non-turn fingerprint");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Pre-consent hold: the opening exchange keeps its context");
  {
    const t = boot({ decision: { decided: false } });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({
      loggedIn: true, consentGiven: true, paused: false,
      convDecision: { decided: false, log: false, topic_id: null, topic_label: null, context: null },
    });

    // The opening exchange, captured while the consent card is still open.
    h.emitEvent("turn", { role: "learner", text: "why is my FSM glitching", turn_index: 0 });
    h.emitEvent("turn", { role: "ai", text: "check for asynchronous inputs", turn_index: 1 });
    await tick(t.win);

    assertEq(events(t).length, 0, "nothing is uploaded while the chat is undecided");
    assertEq(h.state.pendingCount, 2, "both opening turns are HELD, not dropped");

    // Participant answers: topic + context.
    t.msgTo({
      type: "CONV_DECISION_SET", conversation_id: "conv-test-1",
      log: true, topic_id: "p1", topic_label: "Digital Design", context: "lab",
    });
    await tick(t.win, 20);

    const held = turns(t);
    assertEq(held.length, 2, "both held turns are released once the answer arrives");
    assert(held.every(e => e.context === "lab"),
      "released turns carry the context chosen at the moment of consent");
    assert(held.every(e => e.topic_id === "p1"), "released turns carry the topic too");
    assert(held.every(e => e.held_pre_consent === true),
      "released turns keep their held_pre_consent provenance flag");
    assertEq(h.state.pendingCount, 0, "the holding queue is emptied");
    assertEq(h.state.convDecision.context, "lab", "the decision state records the context");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Declining destroys held turns rather than logging them contextless");
  {
    const t = boot({ decision: { decided: false } });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({
      loggedIn: true, consentGiven: true, paused: false,
      convDecision: { decided: false, log: false, topic_id: null, topic_label: null, context: null },
    });
    h.emitEvent("turn", { role: "learner", text: "private question", turn_index: 0 });
    await tick(t.win);
    assertEq(h.state.pendingCount, 1, "the turn is held while undecided");

    t.msgTo({ type: "CONV_DECISION_SET", conversation_id: "conv-test-1", log: false, topic_id: null, context: null });
    await tick(t.win, 20);

    assertEq(events(t).length, 0, "answering 'No' uploads nothing at all");
    assertEq(h.state.pendingCount, 0, "held turns are destroyed, never left in memory");
    assertEq(h.state.convDecision.context, null, "no context is recorded for a declined chat");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Context never gates capture");
  {
    // A decision that logs but carries no context (REQUIRE_CONTEXT = false).
    // Capture must still proceed: gating uploads on context would recreate
    // the class of bug that lost the opening exchange in v0.9.
    const t = boot({ decision: { decided: true, log: true, topic_id: "p1", topic_label: "T", context: null } });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({
      loggedIn: true, consentGiven: true, paused: false,
      convDecision: { decided: true, log: true, topic_id: "p1", topic_label: "T", context: null },
    });
    h.emitEvent("turn", { role: "learner", text: "still logged", turn_index: 0 });
    await tick(t.win);

    assertEq(turns(t).length, 1, "a chat with no context is still captured");
    assertEq(turns(t)[0].context, null, "its context is recorded as null, not invented");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Signed out / paused still drops rather than holds");
  {
    const t = boot({ state: { loggedIn: false, consentGiven: false, paused: false }, decision: { decided: false } });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({ loggedIn: false, consentGiven: false, paused: false });
    h.emitEvent("turn", { role: "learner", text: "not consented", turn_index: 0 });
    await tick(t.win);
    assertEq(events(t).length, 0, "no upload when the study is inactive");
    assertEq(h.state.pendingCount, 0, "and nothing is held either — inactive means drop");
    t.dom.window.close();
  }

  // ------------------------------------------------------------
  section("Context survives a re-resolve from the stored decision");
  {
    const t = boot({ decision: DECIDED });
    await tick(t.win, 30);
    const h = t.getHook();
    h.setState({ loggedIn: true, consentGiven: true, paused: false });
    await h.resolveConversationDecision();
    await tick(t.win);
    assertEq(h.state.convDecision.context, "lab",
      "reopening a decided chat rehydrates its context from the stored decision");

    h.emitEvent("turn", { role: "learner", text: "later turn", turn_index: 4 });
    await tick(t.win);
    assertEq(turns(t).slice(-1)[0].context, "lab",
      "turns captured after a page reload carry the same context");
    t.dom.window.close();
  }

  summary("Suite 2 — context pipeline");
  process.exit(process.exitCode || 0);
})();
