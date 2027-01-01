import { test } from "node:test";
import assert from "node:assert/strict";
import { createAssembler, createWords } from "../stoa/transcript.js";

const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
const split = (id, value, total) => {
  const data = encode(value), size = Math.ceil(data.length / total);
  return Array.from({ length: total }, (_, index) => `${id}|${index + 1}|${total}|${data.slice(index * size, (index + 1) * size)}`);
};
const said = (turn_id, text) => ({ object: "user.transcription", turn_id, text, final: true });
const answered = (turn_id, text) => ({ object: "assistant.transcription", turn_id, text });
const words = () => createWords({ nameOf: (uid) => ({ 1203: "Lee", 1303: "Tom" })[uid] ?? null });

test("parts are joined into their message, in any order, per sender and id", () => {
  const assembler = createAssembler();
  const [first, second] = split("m1", said(4, "hi"), 2);
  assert.equal(assembler.push(1203, first), null);
  assert.deepEqual(assembler.push(1203, second), said(4, "hi"));
  const [a, b, c] = split("m2", said(5, "héllo 👋"), 3);
  assert.equal(assembler.push(1203, c), null);
  assert.equal(assembler.push(1203, a), null);
  assert.equal(assembler.push(1203, a), null, "a part twice");
  assert.equal(assembler.push(1303, b), null, "another sender's part doesn't complete it");
  assert.deepEqual(assembler.push(1203, b), said(5, "héllo 👋"));
});
test("anything malformed is ignored", () => {
  const assembler = createAssembler();
  const good = encode(said(1, "x"));
  const bad = [undefined, "", "junk", "m|1|1", `m|1|1|${good}|more`, `|1|1|${good}`, `m|a|1|${good}`, `m|1|b|${good}`, `m|1.0|1|${good}`, `m|0|1|${good}`, `m|2|1|${good}`, `m|1|0|${good}`, `m|1|65|${good}`,
    "m|1|1|***", `m|1|1|${encode("{not json")}`, `m|1|1|${Buffer.from([0x22, 0xff, 0x22]).toString("base64")}`, `m|1|1|${encode("7")}`, `m|1|1|${encode("null")}`, `m|1|1|${encode("[1]")}`];
  for (const text of bad) assert.equal(assembler.push(1203, text), null, String(text));
  assert.deepEqual(assembler.push(1203, `m|1|1|${good}`), said(1, "x"));
});
test("a message of 64 parts is accepted", () => {
  const assembler = createAssembler();
  const parts = split("big", said(6, "long ".repeat(40)), 64);
  for (const part of parts.slice(0, -1)) assert.equal(assembler.push(1203, part), null);
  assert.deepEqual(assembler.push(1203, parts.at(-1)), said(6, "long ".repeat(40)));
});
test("at most 32 unfinished messages are kept for a sender, the oldest dropped first", () => {
  const assembler = createAssembler();
  const messages = Array.from({ length: 33 }, (_, index) => split("m" + index, said(index, "x"), 2));
  for (const [first] of messages) assembler.push(1203, first);
  assert.deepEqual(assembler.push(1203, messages[1][1]), said(1, "x"));
  assert.equal(assembler.push(1203, messages[0][1]), null, "the oldest was dropped");
});
test("a turn's new text replaces its line in place, and the voice AI is one speaker", () => {
  const lines = words();
  assert.deepEqual(lines.apply(1203, said(4, "hi")), [{ key: "1203:u:4", speaker: "Lee", text: "hi" }]);
  lines.apply(1303, answered(4, "Hello"));
  assert.deepEqual(lines.apply(1203, said(4, "hi there")), [{ key: "1203:u:4", speaker: "Lee", text: "hi there" }, { key: "1303:a:4", speaker: "Voice AI", text: "Hello" }]);
});
test("bracketed words, unknown speakers and other objects add nothing and change nothing", () => {
  const lines = words();
  const kept = lines.apply(1203, said(1, "hi"));
  for (const message of [said(1, "[Claude finished]"), said(2, "  [Claude finished]"), answered(2, "[note]"), { object: "message.state", turn_id: 1, text: "x" }, said(3, 7), said(undefined, "x"), null,
    ...["toString", "constructor", "__proto__", "hasOwnProperty"].map((object) => ({ object, turn_id: 1, text: "x" })),
    ...[null, true, {}, [1], Object.create(null), () => 1].map((turn) => said(turn, "x"))]) assert.deepEqual(lines.apply(1203, message), kept);
  assert.deepEqual(lines.apply(9999, said(1, "who")), kept);
  assert.deepEqual(kept, [{ key: "1203:u:1", speaker: "Lee", text: "hi" }]);
  assert.equal(lines.apply(1203, said("t-2", "by name")).at(-1).key, "1203:u:t-2", "a turn id may be a string");
});
test("only the newest 200 lines are kept", () => {
  const lines = words();
  let shown;
  for (let turn = 1; turn <= 201; turn += 1) shown = lines.apply(1203, said(turn, "x"));
  assert.deepEqual([shown.length, shown[0].key, shown.at(-1).key], [200, "1203:u:2", "1203:u:201"]);
});
test("the same turn on two channels gives two lines: a voice AI restarted after a channel move counts its turns again", () => {
  const lines = words();
  lines.apply(1203, said(1, "before the move"), "ab-d-old");
  assert.deepEqual(lines.apply(1203, said(1, "after the move"), "ab-d-new"), [
    { key: "ab-d-old:1203:u:1", speaker: "Lee", text: "before the move" },
    { key: "ab-d-new:1203:u:1", speaker: "Lee", text: "after the move" }
  ]);
  assert.equal(lines.apply(1203, said(1, "replaced"), "ab-d-new").at(-1).text, "replaced", "on one channel a turn still replaces its words");
});
test("a turn's line keeps the speaker it first got, so words repeated after a hand-over aren't renamed", () => {
  let heard = "Lee";
  const lines = createWords({ nameOf: () => heard });
  lines.apply(1203, said(3, "first words"));
  heard = "Tom";
  assert.deepEqual(lines.apply(1203, said(3, "first words, repeated")), [{ key: "1203:u:3", speaker: "Lee", text: "first words, repeated" }]);
  assert.equal(lines.apply(1203, said(4, "new words")).at(-1).speaker, "Tom");
  heard = null;
  assert.equal(lines.apply(1203, said(4, "new words, repeated")).at(-1).text, "new words, repeated", "a line already shown keeps changing while it hears nobody");
});
