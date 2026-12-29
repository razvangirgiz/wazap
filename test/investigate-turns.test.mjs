import test from "node:test";
import assert from "node:assert/strict";
import { Sequences } from "../dist/investigate/sequence.js";
import { investigate } from "../dist/investigate/engine.js";
import { display } from "../dist/investigate/display.js";
import { asksForOutcome } from "../dist/investigate/turns.js";

const start = Date.parse("2026-03-28T21:40:00Z");
function row(id, minutes, from_me, text, props = {}) {
  return {
    source: "whatsapp",
    account_id: "default",
    chat_id: "123@lid",
    chat_name: "Mara",
    message_id: id,
    text,
    from_me,
    timestamp: new Date(start + minutes * 60000).toISOString(),
    match: "concept",
    ...props,
  };
}
const question = "Ce a răspuns Mara când am întrebat de factura pentru pachet?";
const a = row("a", 0, true, "Ai primit factura pentru pachet?");
const b = row("b", 1321, false, "Da");
function seq(items, query = question) {
  const s = new Sequences(query);
  s.extend("whatsapp", { messages: [] }, items, [["factura"], ["pachet"], ["mara"]]);
  return s;
}
async function result(query, item) {
  return investigate(
    { query, sources: ["whatsapp"] },
    async (_source, tool) =>
      tool === "search" ? { account_id: "default", messages: [item] } : { status: "not_found", account_id: "default" },
    { account: "default" }
  );
}
test("a delayed change of speaker is a scoped lead even when the answer has no search words", () => {
  const s = seq([b, a]);
  for (const d of [s.details([a], a), s.details([a], undefined, [0], "automatic")]) {
    assert.equal(d.context[0]?.message_id, "b");
    assert.equal(d.context[0]?.sender, "other");
    assert.deepEqual(d.follow_ups, [
      { index: 0, context_index: 0, elapsed_seconds: 1321 * 60, relation: "possible_reply" },
    ]);
    assert.equal(d.possible_replies, undefined);
  }
  const visible = s.details([a, b], a);
  assert.deepEqual(visible.context, []);
  assert.deepEqual(visible.follow_ups, [
    { index: 0, timeline_index: 1, elapsed_seconds: 1321 * 60, relation: "possible_reply" },
  ]);
});
test("no expansion on a stale anchor, ambiguous ordering, another thread, direction or intervening turn", () => {
  for (const change of [
    { account_id: "other" },
    { source: "mezzenger" },
    { chat_id: "234@lid" },
    { chat_kind: "group" },
    { anchor_id: "forged" },
    { from_me: true },
    { from_me: undefined },
    { timestamp: new Date(start + 48 * 3600000 + 1).toISOString() },
  ]) {
    assert.deepEqual(seq([a, { ...b, ...change }]).details([a], a).context, []);
  }
  for (const middle of [
    row("new", 60, true, "Alt subiect?"),
    row("tied", 1321, false, "Salut"),
    row("tied", 0, true, "Altă întrebare?"),
    row("unknown", 33, undefined, "Poate"),
  ]) {
    assert.equal(seq([a, middle, b]).details([a], a).follow_ups, undefined);
  }
  assert.equal(seq([a, { ...b, timestamp: a.timestamp }]).details([a], a).follow_ups, undefined);
  for (const change of [{ from_me: false }, { text: "edited" }, { timestamp: b.timestamp }, { chat_kind: "group" }]) {
    assert.deepEqual(seq([a, b]).details([{ ...a, ...change }], a).context, []);
  }
  for (const change of [
    { from_me: true },
    { text: "edited" },
    { timestamp: a.timestamp },
    { chat_kind: "group" },
    { anchor_id: "other" },
  ]) {
    assert.equal(seq([a, b]).details([a, { ...b, ...change }], a).follow_ups, undefined);
  }
  assert.equal(seq([a, b]).details([a], { ...a, message_id: "wrong" }).follow_ups, undefined);
});
test("delayed context is bounded, manual on topic searches and never bypasses the selected anchor", () => {
  const answer = row("end", 48 * 60, false, "yes ".repeat(200));
  const s = seq([a, answer], "Factura pentru pachet");
  assert.deepEqual(s.details([a], undefined, [0], "automatic").context, []);
  const d = s.details([a], a);
  assert.equal(d.context[0]?.text.length, 480);
  assert.equal(d.context[0]?.truncated, true);
  assert.equal(d.follow_ups[0].elapsed_seconds, 48 * 3600);
  assert.deepEqual(s.details([a], undefined, false).context, []);
});
test("sender comes from the source even with a false premise, quoted text or a missing flag", async () => {
  for (const [q, sender, conflict] of [
    ["Când i-am scris Marei de factura pentru pachet?", false, true],
    ["Când mi-a scris Mara de factura pentru pachet?", true, true],
    ["Ce a venit întâi, mesajul pentru Mara despre factura pentru pachet sau scrisoarea lui Ion?", false, true],
    ["Cine a zis „i-am scris de factura pentru pachet”?", false, false],
    ["Când am trimis factura pentru pachet?", undefined, false],
  ]) {
    const d = await result(q, { ...a, from_me: sender });
    assert.equal(d.timeline.length, 1);
    assert.equal(d.timeline[0].sender, sender === undefined ? "unknown" : sender ? "self" : "other");
    assert.equal(d.timeline[0].author_check === "possible_mismatch", conflict);
    assert.match(display(d), sender === undefined ? /autor necunoscut/ : sender ? /trimis de tine/ : /primit/);
  }
});
test("an embedded statement about receiving something does not flip the writer", async () => {
  const d = await result("Când i-am scris Marei că nu am primit factura pentru pachet?", {
    ...a,
    from_me: false,
    text: "Nu am primit factura pentru pachet",
  });
  assert.equal(d.timeline[0].author_check, "possible_mismatch");
});
test("prefer the named conversation before opening another conversation about the same invoice", () => {
  const unrelated = { chat_name: "Sonia", chat_id: "234@lid" };
  const a2 = row("c", 0, true, a.text, unrelated);
  const b2 = row("d", 50, false, "Other", unrelated);
  const d = seq([a2, b2, a, b]).details([a2, a], undefined, [0, 1], "automatic");
  assert.deepEqual(
    d.context.map((x) => x.message_id),
    ["b"]
  );
  assert.equal(d.follow_ups[0].index, 1);
});
test("an intervening question blocks a tempting time match even in simple lookups", () => {
  const second = row("second", 2, true, "Când închide magazinul?");
  const third = row("third", 3, false, "18:30");
  const s = seq([a, second, third], "La ce oră au expediat factura pentru pachet?");
  assert.deepEqual(s.details([a], undefined, [0], "automatic").context, []);
});
test("a Messenger continuation is labelled by direction and never treated as a late response", () => {
  const chat = { source: "mezzenger", chat_id: "m", account_id: undefined };
  const x = row("a", 0, false, "Factura pentru pachet", chat);
  const y = row("b", 2, false, "O vei primi azi", chat);
  const s = new Sequences("Ce a adăugat după factura pentru pachet?");
  s.extend("mezzenger", { matches: [] }, [x, y], [["factura"], ["pachet"]]);
  const d = s.details([x], x);
  assert.equal(d.context[0].sender, "other");
  assert.deepEqual(d.follow_ups, [{ index: 0, context_index: 0, elapsed_seconds: 120, relation: "same_sender" }]);
});

test("outcomes follow statements across ranked direct chats without promoting later texts to replies", () => {
  const x = row("request", 0, true, "Factura pentru pachet ajunge azi");
  const y = row("other", 2, false, "Pachet expediat", { chat_id: "234@lid" });
  const more = [
    row("update", 90, true, "O mut pe mâine"),
    row("when", 450, false, "La 17?"),
    row("done", 1440, true, "Gata"),
    row("fourth", 1440 + 1, false, "Altceva"),
    row("there", 360, true, "La recepție", { chat_id: y.chat_id }),
  ];
  const s = seq([x, y, ...more], "Cum a rămas cu factura pentru pachet?");
  const page = [x, y];
  const d = s.details(page, undefined, [1, 0], "automatic");
  assert.deepEqual(d.context.map((it) => [it.index, it.message_id]), [[1, "there"], [0, "update"], [0, "when"], [0, "done"]]);
  assert.ok(d.context.every((it) => it.after_match));
  assert.equal(d.follow_ups, undefined);
  assert.equal(d.possible_replies, undefined);
  assert.deepEqual(s.details(page, x).context.map((it) => it.message_id), ["update", "when", "done"]);
  assert.deepEqual(s.details(page, undefined, false).context, []);
  assert.deepEqual(seq([x, ...more], "Unde e factura?").details([x], undefined, [0], "automatic").context, []);
});

test("outcomes stay within three chats, three consecutive texts and one day from the latest primary", () => {
  const start = row("start", 0, true, "Factura");
  const topic = row("last", 1800, true, "Pachet");
  const inputs = [start, row("old", 180, false, "old"), topic];
  for (let i = 1; i <= 4; i++) inputs.push(row("new" + i, 1800 + 60 * i, true, "ok"));
  const heads = [topic];
  for (let i = 1; i <= 3; i++) {
    const chat = { chat_id: i + "@s.whatsapp.net" };
    const item = row("m" + i, 100, true, "Factura", chat);
    inputs.push(item, row("n" + i, 170, false, "da", chat));
    heads.push(item);
  }
  const s = seq(inputs, "Cum a rămas cu factura pentru pachet?");
  const d = s.details([start, ...heads], undefined, [0, 1, 2, 3, 4], "automatic");
  assert.deepEqual(d.context.map((it) => it.message_id), ["new1", "new2", "new3", "n1", "n2"]);
  assert.equal(d.context[0].index, 1);
  assert.deepEqual(s.details([start, ...heads], { ...start, message_id: "stale" }).context, []);
});

test("outcome context rejects stale citations, ambiguous time, unknown direction and out-of-scope messages", () => {
  const x = row("primary", 0, true, "Factura");
  const y = row("later", 61, false, "Achitată");
  const run = (items, hit = x) => seq([x, ...items], "Ce s-a întâmplat cu factura?").details([hit], undefined, [0], "automatic").context;
  assert.equal(run([y]).length, 1);
  for (const change of [{ chat_id: "other" }, { account_id: "work" }, { chat_kind: "group" }, { source: "mezzenger" }, { from_me: undefined }, { anchor_id: "a" }]) {
    assert.deepEqual(run([{ ...y, ...change }]), []);
  }
  assert.deepEqual(run([row("late", 1441, false, "da")]), []);
  assert.deepEqual(run([y, { ...y, message_id: "tie" }]), []);
  assert.deepEqual(run([row("unknown", 40, undefined, "?"), y]), []);
  assert.deepEqual(run([y], { ...x, text: "edited" }), []);
  assert.deepEqual(run([y], { ...x, timestamp: y.timestamp }), []);
  assert.deepEqual(run([y], { ...x, from_me: false }), []);
});

test("outcome wording alone does not open unrelated chats, and opt-out preserves ordinary lookup", () => {
  const x = row("topic", 0, true, "Factura a plecat");
  const y = row("later", 61, false, "Gata");
  const z = row("other", 120, true, "A rămas cheia la mine", { chat_id: "234@lid" });
  const unrelated = row("private", 190, false, "off topic", { chat_id: z.chat_id });
  const q = "Cum a rămas cu factura?";
  for (const [query, option, expected] of [[q, undefined, ["later"]], [q, false, []], ["Factura", true, ["later"]], ["Factura", undefined, []]]) {
    const s = new Sequences(query, undefined, undefined, option);
    s.extend("whatsapp", { messages: [] }, [x, y, z, unrelated], [["ramas"], ["factura"]]);
    const d = s.details([x, z], undefined, [1, 0], "automatic");
    assert.deepEqual(d.context.map((it) => it.message_id), expected);
  }
});

test("later Messenger texts keep their source, deduplicate primary evidence and cannot chain", () => {
  const chat = { source: "mezzenger", chat_id: "m", account_id: undefined };
  const x = row("topic", 0, true, "Invoice", chat);
  const y = row("later", 61, false, "Arrived", chat);
  const z = row("note", 62, true, "OK ".repeat(300), chat);
  const s = new Sequences("What happened with the invoice?");
  s.extend("mezzenger", { matches: [] }, [x, y, z], [["invoice"]]);
  const d = s.details([x, y], undefined, [0, 1], "automatic");
  assert.deepEqual(d.context.map((it) => [it.source, it.index, it.message_id]), [["mezzenger", 0, "note"]]);
  assert.equal(d.context[0].truncated, true);
  assert.equal(d.context[0].text.length, 480);
  assert.deepEqual(s.details([x], z).context, []);
});

test("outcomes prefer the specific question over a later mention of one of its words", () => {
  const x = row("topic", 0, true, "Factura pentru pachet?");
  const y = row("later", 1500, true, "Alt pachet");
  const s = seq([x, row("answer", 60, false, "Da"), y, row("other", 1560, false, "Mai vedem")], "Cum a rămas cu factura pentru pachet?");
  const page = [x, y];
  const d = s.details(page, undefined, [1, 0], "automatic");
  assert.deepEqual(d.context.map((it) => [it.index, it.message_id]), [[0, "answer"]]);
  assert.deepEqual(s.details(page, y).context.map((it) => it.message_id), ["other"]);
});

test("a distinctive detail wins over repeated generic words within a chat and across chats", () => {
  const page = [], rows = [];
  for (let i = 0; i < 4; i++) {
    const chat = { chat_id: (i + 1) + "@lid" };
    const x = row("ask" + i, 0, true, i === 3 ? "Orion" : "Factura", chat);
    page.push(x);
    rows.push(x, row("answer" + i, 60, false, "Da", chat));
  }
  const last = row("new", 1500, true, "Factura factura factura", { chat_id: page[3].chat_id });
  page.push(last);
  rows.push(last, row("different", 1560, false, "Nu", { chat_id: last.chat_id }));
  const s = new Sequences("Cum a rămas cu factura Orion?");
  s.extend("whatsapp", { messages: [] }, rows, [["factura"], ["orion"]]);
  const d = s.details(page, undefined, [0, 1, 2, 3, 4], "automatic");
  assert.deepEqual(d.context.map((it) => it.message_id).sort(), ["answer0", "answer1", "answer3"]);
});

test("outcomes count inflections of a topic together but still require a literal clue", () => {
  const x = row("topic", 0, true, "Facturile Orion");
  const y = row("generic", 1500, true, "Alte facturi");
  const z = row("translation", 0, true, "Invoices", { chat_id: "88@lid" });
  const s = new Sequences("Cum a rămas cu facturi Orion?");
  s.extend("whatsapp", { messages: [] }, [
    x, row("answer", 60, false, "Da"),
    y, row("other", 1560, false, "Altceva"),
    z, row("unrelated", 60, false, "Da", { chat_id: z.chat_id }),
  ], [["facturi", "facturile", "invoices"], ["orion"]]);
  const d = s.details([x, z, y], undefined, [1, 2, 0], "automatic");
  assert.deepEqual(d.context.map((it) => it.message_id), ["answer"]);
});

test("a later outgoing follow-up can add two texts without displacing the specific exchange", () => {
  const x = row("topic", 0, false, "Factura pentru pachet");
  const y = row("follow", 1800, true, "Mai schimbăm factura?");
  const s = seq([
    x, row("first", 60, true, "Verific"), row("second", 61, false, "E urgent"), row("third", 62, true, "Aștept"),
    y, row("wait", 1860, false, "Stai"), row("decision", 1861, false, "Rămâne așa"), row("extra", 1862, false, "Altceva"),
  ], "Cum a rămas cu factura pentru pachet?");
  const page = [x, y];
  const d = s.details(page, undefined, [1, 0], "automatic");
  assert.deepEqual(d.context.map((it) => [it.index, it.message_id]), [
    [0, "first"], [0, "second"], [0, "third"], [1, "wait"], [1, "decision"],
  ]);
  assert.ok(d.context.every((it) => it.after_match));
  assert.equal(d.possible_replies, undefined);
  assert.deepEqual(s.details(page, x).context.map((it) => it.message_id), ["first", "second", "third"]);
  assert.deepEqual(s.details(page, y).context.map((it) => it.message_id), ["wait", "decision", "extra"]);
  assert.deepEqual(s.details(page, undefined, false).context, []);
  const stale = s.details([x, { ...y, text: "Factura editată" }], undefined, [0, 1], "automatic");
  assert.deepEqual(stale.context.map((it) => it.message_id), ["first", "second", "third"]);
});

test("overlapping outcome windows use only spare places, keeping the original citation", () => {
  const x = row("topic", 0, true, "Factura pentru pachet");
  const y = row("follow", 90, false, "Factura e gata");
  const s = seq([
    x, row("first", 60, true, "Am întrebat"), y, row("shared", 91, false, "Am trimis"),
    row("decision", 92, true, "Am primit"), row("extra", 93, true, "Altceva"),
  ], "Cum a rămas cu factura pentru pachet?");
  const d = s.details([x, y], undefined, [0, 1], "automatic");
  assert.deepEqual(d.context.map((it) => [it.index, it.message_id]), [[0, "first"], [0, "shared"], [1, "decision"]]);
});

test("common ways to ask how something ended are recognised, ordinary and quoted ones are not", () => {
  for (const q of [
    "Cum a rămas cu factura?", "Cum rămâne cu factura?", "Ce s-a hotărât cu factura?", "Ce ați stabilit cu factura?", "S-a rezolvat cu factura?",
    "Cum s-a terminat cu factura?", "What happened with the invoice?", "What was decided about the invoice?", "What did we decide about the invoice?",
    "How did it turn out with the invoice?", "Did they pay the invoice in the end?",
  ])
    assert.equal(asksForOutcome(q), true, q);
  for (const q of ["Unde e factura?", "Când s-a terminat contractul?", "Where is the invoice?", "Cine a scris „cum a rămas”?", "Cât a rămas de plată?"])
    assert.equal(asksForOutcome(q), false, q);
});

test("a word that asks for the outcome never makes an unrelated chat a lead", () => {
  for (const [query, word] of [
    ["What was decided about the invoice?", "decided"],
    ["Ce s-a hotărât cu factura?", "hotărât"],
    ["Cum rămâne cu factura?", "rămâne"],
    ["How did it turn out with the invoice?", "turn"],
  ]) {
    const x = row("topic", 0, true, "Invoice / factura");
    const y = row("later", 61, false, "Paid");
    const z = row("other", 120, true, "Vacation: " + word, { chat_id: "234@lid" });
    const unrelated = row("unrelated", 190, false, "Beach it is", { chat_id: z.chat_id });
    for (const outcome of [undefined, true]) {
      const s = new Sequences(query, undefined, undefined, outcome);
      s.extend("whatsapp", { messages: [] }, [x, y, z, unrelated], [["invoice", "factura"], [word]]);
      assert.deepEqual(s.details([x, z], undefined, [0, 1], "automatic").context.map((it) => it.message_id), ["later"], query);
    }
  }
});
