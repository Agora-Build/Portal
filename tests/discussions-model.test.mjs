import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cleanName, fitName, uniqueName } from "../scripts/discussions/names.mjs";
import { LIMITS, channelFor, hashToken, newSecret, newUid, utcDay } from "../scripts/discussions/model.mjs";

const length = (value) => [...value].length;

test("names are trimmed, NFC-normalized and have inner spaces made one", () => {
  assert.equal(cleanName("  Lee  "), "Lee");
  assert.equal(cleanName("a   b"), "a b");
  assert.equal(cleanName("e\u0301"), "\u00E9");
});
test("names lose controls, direction marks, zero-width spaces, separators and private use", () => {
  assert.equal(cleanName("A\u202Eb"), "Ab");
  assert.equal(cleanName("x\u200By\uFEFF"), "xy");
  assert.equal(cleanName("Tom\u0007"), "Tom");
  for (const mark of ["\u200E", "\u200F", "\u061C", "\u202A", "\u202E", "\u2066", "\u2069", "\u200B", "\u2060", "\uFEFF", "\u2028", "\u2029", "\uE000", "\u{F0000}", "\u{100000}"]) assert.equal(cleanName("a" + mark + "b"), "ab", "U+" + mark.codePointAt(0).toString(16));
});
test("names keep the joiners and emoji tags that emoji and scripts need", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  assert.equal(cleanName(family), family);
  assert.equal(cleanName("a\u200Cb"), "a\u200Cb");
  const flag = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  assert.equal(cleanName(flag), flag);
});
test("names lose every other format character and lone surrogates", () => {
  for (const mark of ["\u00AD", "\u180E", "\u2061", "\u2064", "\uFFF9", "\uFFFB", "\u{E0001}", "\uD800", "\uDFFF"]) assert.equal(cleanName("a" + mark + "b"), "ab", "U+" + mark.codePointAt(0).toString(16));
});
test("names are NFC-normalized again once characters are taken out", () => {
  assert.equal(cleanName("e\u200B\u0301"), "\u00E9");
});
test("a name of only joiners, emoji tags and spaces is null", () => {
  assert.equal(cleanName("\u200D"), null);
  assert.equal(cleanName("\u200C \u200D"), null);
  assert.equal(cleanName("\u{E0067}\u{E0062}\u{E007F}"), null);
});
test("a name has 1 to 40 code points, else it is null", () => {
  assert.equal(cleanName("x".repeat(40)), "x".repeat(40));
  assert.equal(cleanName("\u{1F600}".repeat(40)), "\u{1F600}".repeat(40));
  assert.equal(cleanName("x".repeat(41)), null);
  assert.equal(cleanName(""), null);
  assert.equal(cleanName("   "), null);
  assert.equal(cleanName("\u202E\u200B"), null);
  assert.equal(cleanName("\uE000"), null);
  assert.equal(cleanName(42), null);
  assert.equal(cleanName(undefined), null);
});
test("a taken name gets the next free number", () => {
  assert.equal(uniqueName("Tom", []), "Tom");
  assert.equal(uniqueName("Tom", ["Tom"]), "Tom 2");
  assert.equal(uniqueName("Tom", ["Tom", "Tom 2"]), "Tom 3");
});
test("a numbered name is shortened by whole code points to stay within 40", () => {
  const long = "x".repeat(40);
  const second = uniqueName(long, [long]);
  assert.equal(second, "x".repeat(38) + " 2");
  assert.equal(length(second), 40);
  const emoji = "\u{1F600}".repeat(40);
  assert.equal(uniqueName(emoji, [emoji]), "\u{1F600}".repeat(38) + " 2");
  const taken = [long, ...Array.from({ length: 8 }, (_, i) => "x".repeat(38) + " " + (i + 2))];
  assert.equal(uniqueName(long, taken), "x".repeat(37) + " 10");
});
test("shortening a numbered name leaves no double space", () => {
  const name = "x".repeat(37) + " yz";
  assert.equal(uniqueName(name, [name]), "x".repeat(37) + " 2");
});
test("shortening a numbered name never cuts a ZWJ sequence", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const name = family.repeat(8);
  assert.equal(length(name), 40);
  assert.equal(uniqueName(name, [name]), family.repeat(7) + " 2");
});
test("shortening a numbered name never cuts a flag tag sequence", () => {
  const flag = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  const first = flag.repeat(5) + "abcde";
  assert.equal(uniqueName(first, [first]), flag.repeat(5) + "abc 2");
  const last = "abcde" + flag.repeat(5);
  assert.equal(length(last), 40);
  assert.equal(uniqueName(last, [last]), "abcde" + flag.repeat(4) + " 2");
});
test("a name that is one long cluster gives way to the number alone", () => {
  const name = "a" + "\u0300".repeat(39);
  const taken = [cleanName(name)];
  assert.equal(length(taken[0]), 39);
  assert.equal(uniqueName(taken[0], taken), "2");
  assert.equal(uniqueName(taken[0], [...taken, "2"]), "3");
});
test("an account's name is cleaned, and shortened by whole grapheme clusters instead of refused", () => {
  assert.equal(fitName("  Lee\u200B "), "Lee");
  assert.equal(fitName("x".repeat(40)), "x".repeat(40));
  assert.equal(fitName("x".repeat(45)), "x".repeat(40));
  assert.equal(fitName("x".repeat(39) + " yz"), "x".repeat(39));
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  assert.equal(fitName(family.repeat(9)), family.repeat(8));
  assert.equal(fitName("abc" + family.repeat(8)), "abc" + family.repeat(7));
  for (const nothing of ["", "  ", "\u200B\u202E", "\u200D".repeat(50), null, undefined, 42]) assert.equal(fitName(nothing), null, String(nothing));
});

test("the limits are the agreed ones and can't be changed", () => {
  assert.deepEqual(LIMITS, { guests: 7, roomsPerDay: 10, leaseMs: 60000, ownerGoneMs: 300000, neverEnteredMs: 300000, purgeMs: 172800000, roomMs: 3600000, renewBelowS: 180, ttl: { owner: 1800, guest: 600, voice: 1800 }, joinTries: 20, joinWindowMs: 600000, ownerPerMinute: 60, guestPerMinute: 30, guestAddressPerMinute: 240 });
  assert.ok(Object.isFrozen(LIMITS));
  assert.ok(Object.isFrozen(LIMITS.ttl));
});
test("a new uid skips taken values and 0", () => {
  const draws = [5, 0, 7];
  const ranges = [];
  assert.equal(newUid(new Set([5]), (min, max) => { ranges.push([min, max]); return draws.shift(); }), 7);
  assert.deepEqual(ranges, Array(3).fill([1, 2 ** 31]));
});
test("the largest uid is 2147483647, which is accepted", () => {
  assert.equal(newUid(new Set(), () => 2147483647), 2147483647);
});
test("a new uid is a whole number from 1 to 2147483647 by default", () => {
  for (let i = 0; i < 1000; i++) {
    const uid = newUid(new Set());
    assert.ok(Number.isInteger(uid) && uid >= 1 && uid <= 2147483647, String(uid));
  }
});
test("a channel is named by the secret, the room and its epoch", () => {
  const channel = channelFor("s", "id", 0);
  assert.match(channel, /^ab-d-[0-9a-f]{24}$/);
  assert.equal(channel, "ab-d-" + createHmac("sha256", "s").update("discussion:id:0").digest("hex").slice(0, 24));
  assert.notEqual(channelFor("s", "id", 1), channel);
});
test("secrets are random base64url and tokens are stored as SHA-256 hex", () => {
  assert.match(newSecret(24), /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(newSecret(24), newSecret(24));
  assert.equal(hashToken("a"), "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
});
test("a day is the UTC date", () => {
  assert.equal(utcDay(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), "2026-12-31");
  assert.equal(utcDay(Date.UTC(2027, 0, 1)), "2027-01-01");
});
