import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { AppError, createStore, migrateState, removeParticipants } from "../scripts/store.mjs";
import { decodeToken, verifyTokenSignature } from "../scripts/atem-core.mjs";
import { channelFor, hashToken } from "../scripts/discussions/model.mjs";
import { createDiscussions } from "../scripts/discussions/service.mjs";

const root = new URL("../", import.meta.url).pathname;
const secret = "s".repeat(32), appId = "a".repeat(32), certificate = "c".repeat(32);
const ownerId = "ab" + "1".padStart(26, "0"), otherId = "ab" + "2".padStart(26, "0");
const failure = (status, code, extra = {}) => ({ status, details: { code, ...extra } });
const linkToken = (link) => link.slice(link.lastIndexOf("/") + 1);
const privileges = (token) => decodeToken(token).services.map(({ privileges, details }) => ({ privileges, account: details.account, channel: details.channel }));

async function setup(t, { name = "Lee", random, roomsPerDay } = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), "discussions-service-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clock = { now: 1800000000000 };
  const now = () => clock.now;
  const store = createStore(resolve(root, "data/people.json"), resolve(directory, "state.json"), { now });
  await store.signIn({ sub: ownerId, sid: "sid-1", name, idToken: "id-token" });
  await store.signIn({ sub: otherId, sid: "sid-2", name: "Kim", idToken: "id-token" });
  // The server's own Agora project, as agoraConfig reads it from AGORA_APP_ID and AGORA_APP_CERTIFICATE.
  const service = (agora) => createDiscussions({ store, agora, secret, siteUrl: "https://agora.build", now, random, roomsPerDay });
  const discussions = service({ appId, certificate, ready: true });
  // The same store in a process started without those settings.
  const unset = () => service({ appId: "", certificate: "", ready: false });
  // A room of the owner's with the owner in it.
  const open = async (owner = ownerId) => {
    const room = await discussions.create(owner);
    return { ...room, token: linkToken(room.link), entry: await discussions.enter(owner, room.id) };
  };
  const join = (token, name) => discussions.join({ token, name });
  const endRoom = (id, reason) => store.transaction((state) => { Object.assign(state.discussions.find((room) => room.id === id), { endedAt: clock.now, endReason: reason }); });
  // Keeps every lease of the room running, for a test that moves the clock on by more than a lease.
  const stay = () => store.transaction((state) => { for (const row of state.discussions[0].people) row.leaseExpiresAt = clock.now + 60000; });
  return { store, discussions, unset, clock, open, join, endRoom, stay };
}

// Lets other work run until `ready()` holds.
const until = async (ready) => { while (!ready()) await new Promise((resolve) => setImmediate(resolve)); };
// Counts the store's reads and writes. A read waits for `hold` (a promise, when set) before it answers, so a test can let
// other work happen between a request's look at the room and what it does next.
function watch(store) {
  const { snapshot, transaction } = store, seen = { reads: 0, writes: 0, hold: null };
  store.snapshot = async () => { const state = await snapshot(); seen.reads++; await seen.hold; return state; };
  store.transaction = (change) => { seen.writes++; return transaction(change); };
  return seen;
}

test("making a room answers its link and keeps neither the link nor anything of Agora's", async (t) => {
  const { store, discussions } = await setup(t);
  const made = await discussions.create(ownerId);
  assert.deepEqual(Object.keys(made), ["id", "link", "linkOn"]);
  assert.match(made.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(made.link, /^https:\/\/agora\.build\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  assert.equal(made.linkOn, true);
  const state = await store.snapshot();
  const stored = JSON.stringify(state);
  assert.equal(stored.includes(certificate), false);
  assert.equal(stored.includes(linkToken(made.link)), false);
  const [{ voice }] = state.discussions;
  assert.ok(Number.isInteger(voice) && voice >= 1 && voice <= 2147483647);
  assert.deepEqual(state.discussions, [{ id: made.id, ownerId, epoch: 0, voice, hears: null, linkHash: hashToken(linkToken(made.link)), createdAt: 1800000000000, endedAt: null, endReason: null, removed: [], people: [] }]);
  await assert.rejects(discussions.create(ownerId), failure(409, "room_open", { id: made.id }));
  // Another account may have its own room at the same time.
  assert.match((await discussions.create(otherId)).link, /\/stoa\/j\//);
});

test("an owner makes at most the day's limit of rooms per UTC day, ended or not", async (t) => {
  const { store, discussions, clock, endRoom } = await setup(t);
  await store.transaction((state) => {
    for (let n = 0; n < 10; n++) state.discussions.push({ id: "00000000-0000-4000-8000-00000000000" + n, ownerId, epoch: 0, linkHash: null, createdAt: clock.now - n * 60000, endedAt: clock.now, endReason: "ended_by_owner", removed: [], people: [] });
  });
  await assert.rejects(discussions.create(ownerId), failure(429, "daily_limit"));
  clock.now = Date.UTC(2027, 0, 16); // the next UTC day
  const made = await discussions.create(ownerId);
  await endRoom(made.id, "ended_by_owner");
  assert.ok(await discussions.create(ownerId));
});

test("the day's limit can be set", async (t) => {
  const { discussions, endRoom } = await setup(t, { roomsPerDay: 1 });
  await endRoom((await discussions.create(ownerId)).id, "ended_by_owner");
  await assert.rejects(discussions.create(ownerId), failure(429, "daily_limit"));
});

test("without Agora's settings on the server, making, entering and joining answer 503 agora_unavailable and write nothing", async (t) => {
  const { store, unset, open } = await setup(t);
  const unavailable = failure(503, "agora_unavailable");
  await assert.rejects(unset().create(ownerId), unavailable);
  assert.deepEqual((await store.snapshot()).discussions, []);
  const { id, token } = await open();
  const before = JSON.stringify(await store.snapshot());
  await assert.rejects(unset().enter(ownerId, id), unavailable);
  await assert.rejects(unset().join({ token, name: "Tom" }), unavailable);
  assert.equal(JSON.stringify(await store.snapshot()), before);
});
test("the owner enters with an owner token, and the entry says when the room closes", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token, entry } = await open();
  assert.deepEqual(Object.keys(entry), ["id", "lease", "epoch", "appId", "channel", "voice", "hears", "voiceAI", "linkOn", "owner", "endsAt", "closesAt", "me", "people"]);
  assert.equal(entry.id, id);
  assert.match(entry.lease, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([entry.epoch, entry.appId, entry.channel, entry.hears, entry.voiceAI, entry.linkOn, entry.owner, entry.endsAt], [0, appId, channelFor(secret, id, 0), null, true, true, "Lee", null]);
  assert.ok(Number.isInteger(entry.me.uid) && entry.me.uid >= 1 && entry.me.uid <= 2147483647);
  assert.equal(entry.me.expiresAt, 1800000000000 + 1800000);
  assert.deepEqual(privileges(entry.me.token), [{ privileges: { 1: 1800, 2: 1800, 3: 1800 }, account: String(entry.me.uid), channel: entry.channel }]);
  assert.equal(entry.people.length, 1);
  const [me] = entry.people;
  assert.deepEqual(me, { uid: entry.me.uid, name: "Lee", role: "owner" });
  assert.ok(Number.isInteger(entry.voice) && entry.voice >= 1 && entry.voice <= 2147483647 && entry.voice !== me.uid);
  // A room closes 60 minutes after it was made.
  assert.equal(entry.closesAt, 1800000000000 + 3600000);
  for (const name of ["Tom", "Ann", "Bo"]) assert.equal((await join(token, name)).entry.closesAt, entry.closesAt);
  await assert.rejects(discussions.enter(otherId, id), failure(404, "not_found"));
});

test("an owner without an account name is \"the owner\"", async (t) => {
  const { discussions } = await setup(t);
  const { id } = await discussions.create(otherId);
  assert.equal((await discussions.enter(otherId, id)).owner, "Kim");
  const { open } = await setup(t, { name: null });
  const { entry } = await open();
  assert.equal(entry.owner, "the owner");
  assert.equal(entry.people[0].name, "the owner");
});

test("the owner's account name is cleaned, and a long one shortened by whole grapheme clusters", async (t) => {
  const { store, discussions, open } = await setup(t);
  const { id } = await open();
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const named = async (name) => {
    await store.transaction((state) => { state.accounts.find((account) => account.id === ownerId).name = name; });
    const entry = await discussions.enter(ownerId, id);
    assert.equal(entry.people.at(-1).name, entry.owner);
    return entry.owner;
  };
  assert.equal(await named("Lee\u200B\u202E"), "Lee");
  assert.equal(await named("x".repeat(45)), "x".repeat(40));
  assert.equal(await named("Lee " + family.repeat(8)), "Lee " + family.repeat(7));
  assert.equal(await named("\u200B\u2066"), "the owner");
});

test("a guest joins through the link with a guest token for their own uid", async (t) => {
  const { store, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const { entry, guestToken } = await join(token, "  Tom\u200B ");
  assert.match(guestToken, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(entry), ["id", "lease", "epoch", "appId", "channel", "voice", "hears", "voiceAI", "owner", "endsAt", "closesAt", "me", "people"]);
  assert.deepEqual([entry.id, entry.channel, entry.voiceAI, entry.owner, entry.endsAt], [id, owner.channel, true, "Lee", null]);
  assert.equal(entry.me.expiresAt, 1800000000000 + 600000);
  assert.deepEqual(privileges(entry.me.token), [{ privileges: { 1: 600, 2: 600 }, account: String(entry.me.uid), channel: owner.channel }]);
  assert.deepEqual(entry.people.map(({ name, role }) => [name, role]), [["Lee", "owner"], ["Tom", "guest"]]);
  assert.equal(entry.voice, owner.voice);
  assert.deepEqual(entry.people.map((person) => Object.keys(person)), [["uid", "name", "role"], ["uid", "name", "role"]]);
  const uids = [entry.voice, ...entry.people.map((person) => person.uid)];
  assert.equal(entry.people[1].uid, entry.me.uid);
  assert.equal(new Set(uids).size, 3);
  for (const uid of uids) assert.ok(Number.isInteger(uid) && uid >= 1 && uid <= 2147483647);
  const stored = JSON.stringify(await store.snapshot());
  for (const secretValue of [guestToken, entry.lease, owner.lease]) assert.equal(stored.includes(secretValue), false);
  assert.equal((await store.snapshot()).discussions[0].people[1].guestHash, hashToken(guestToken));
});

test("uids come from the given random source, and no person gets the room's voice uid", async (t) => {
  // The room's voice uid is drawn first. Later seats draw it again, and 0, before they get a new one.
  let next = 6;
  const draws = [5, 5];
  const { discussions, open, join } = await setup(t, { random: (min, max) => { assert.deepEqual([min, max], [1, 2147483648]); return draws.shift() ?? next++; } });
  const { id, token, entry } = await open();
  assert.deepEqual([entry.voice, entry.me.uid], [5, 6]);
  const seats = [entry];
  for (let n = 1; n <= 7; n++) { draws.push(5, 6); seats.push((await join(token, "Guest " + n)).entry); }
  draws.push(0, 5);
  seats.push(await discussions.enter(ownerId, id));
  assert.deepEqual(seats.map((seat) => seat.me.uid), [6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.ok(seats.every((seat) => seat.voice === 5));
});

test("two guests named alike at the same moment are \"Tom\" and \"Tom 2\"", async (t) => {
  const { open, join } = await setup(t);
  const { token } = await open();
  const names = (await Promise.all([join(token, "Tom"), join(token, "Tom")])).map(({ entry }) => entry.people.at(-1).name);
  assert.deepEqual(names.sort(), ["Tom", "Tom 2"]);
});

test("a join needs a working link and a name", async (t) => {
  const { open, join } = await setup(t);
  const { token } = await open();
  for (const bad of ["x".repeat(32), "", undefined, 42, { token }]) await assert.rejects(join(bad, "Tom"), failure(403, "link_off"), String(bad));
  for (const bad of ["", "   ", "\u200B\u200E", undefined, "x".repeat(41)]) await assert.rejects(join(token, bad), failure(422, "name"), String(bad));
});

test("seven guests fit, beside any number of the owner's devices", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token } = await open();
  const second = await discussions.enter(ownerId, id);
  assert.deepEqual(second.people.map(({ role, name }) => [role, name]), [["owner", "Lee"], ["owner", "Lee"]]);
  assert.notEqual(second.people[0].uid, second.people[1].uid);
  for (let n = 1; n <= 7; n++) await join(token, "Guest " + n);
  await assert.rejects(join(token, "Late"), failure(409, "full"));
  const third = await discussions.enter(ownerId, id);
  assert.equal(third.people.length, 10);
});

test("every request about an ended room answers 410 ended with its reason", async (t) => {
  const { discussions, open, join, endRoom } = await setup(t);
  const { id, token, entry } = await open();
  const guest = await join(token, "Tom");
  await endRoom(id, "owner_left");
  const ended = failure(410, "ended", { reason: "owner_left" });
  await assert.rejects(discussions.enter(ownerId, id), ended);
  await assert.rejects(join(token, "Ann"), ended);
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 }), ended);
  await assert.rejects(discussions.beat(id, { guestToken: guest.guestToken }, { lease: guest.entry.lease, epoch: 0 }), ended);
  await assert.rejects(discussions.leave(id, { guestToken: guest.guestToken }, { lease: guest.entry.lease }), ended);
  await assert.rejects(discussions.setAsks(id, { guestToken: guest.guestToken }, guest.entry.me.uid, { asks: true }), ended);
  // A room that is no longer kept counts as ended by its owner.
  const gone = "00000000-0000-4000-8000-000000000000", byOwner = failure(410, "ended", { reason: "ended_by_owner" });
  await assert.rejects(discussions.enter(ownerId, gone), byOwner);
  await assert.rejects(discussions.beat(gone, { ownerId }, { lease: entry.lease, epoch: 0 }), byOwner);
  await assert.rejects(discussions.leave(gone, { guestToken: guest.guestToken }, { lease: guest.entry.lease }), byOwner);
  // The room is looked at before the beat's epoch.
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: entry.lease }), ended);
  await assert.rejects(discussions.beat(gone, { ownerId }), byOwner);
});

test("without Agora's settings, a beat that needs no renewal still extends the lease", async (t) => {
  const { store, clock, open, join, unset } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  const discussions = unset();
  clock.now += 50000;
  const beaten = await discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 });
  assert.deepEqual(beaten.me, { uid: tom.entry.me.uid });
  assert.equal((await discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 })).lease, owner.lease);
  assert.deepEqual((await store.snapshot()).discussions[0].people.map((row) => row.leaseExpiresAt), [clock.now + 60000, clock.now + 60000]);
});
test("without Agora's settings, a beat for a new channel answers 503 and changes nothing", async (t) => {
  const { store, clock, open, join, unset } = await setup(t);
  const { id, token } = await open();
  const tom = await join(token, "Tom"), ann = await join(token, "Ann");
  const row = async () => (await store.snapshot()).discussions[0].people.find((person) => person.uid === tom.entry.me.uid);
  const before = await row();
  clock.now += 10000;
  // The caller's epoch isn't the room's.
  await assert.rejects(unset().beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 1 }), failure(503, "agora_unavailable"));
  // The room moved on.
  await unset().takeOut(ownerId, id, ann.entry.me.uid);
  await assert.rejects(unset().beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), failure(503, "agora_unavailable"));
  assert.deepEqual(await row(), before);
});
test("a beat that asks to renew gets a new token, in case the answer with the last one was lost", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token } = await open();
  const { entry, guestToken } = await join(token, "Tom");
  const guest = { guestToken };
  clock.now += 20000;
  assert.deepEqual((await discussions.beat(id, guest, { lease: entry.lease, epoch: 0 })).me, { uid: entry.me.uid });
  clock.now += 20000;
  const renewed = await discussions.beat(id, guest, { lease: entry.lease, epoch: 0, renew: true });
  assert.equal(renewed.me.expiresAt, clock.now + 600000);
  assert.deepEqual(privileges(renewed.me.token), [{ privileges: { 1: 600, 2: 600 }, account: String(entry.me.uid), channel: entry.channel }]);
  // Only true asks.
  clock.now += 20000;
  assert.deepEqual((await discussions.beat(id, guest, { lease: entry.lease, epoch: 0, renew: "yes" })).me, { uid: entry.me.uid });
});

test("without Agora's settings, a beat whose token is only due still extends the lease and answers without a token", async (t) => {
  const { store, discussions, clock, open, join, unset } = await setup(t);
  const { id, token } = await open();
  const tom = await join(token, "Tom");
  clock.now += 20000;
  const beaten = await unset().beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0, renew: true });
  assert.deepEqual(beaten.me, { uid: tom.entry.me.uid });
  const row = (await store.snapshot()).discussions[0].people.find((person) => person.uid === tom.entry.me.uid);
  assert.equal(row.leaseExpiresAt, clock.now + 60000);
  assert.equal(row.tokenExpiresAt, tom.entry.me.expiresAt);
  // With the settings back, the next beat that asks gets its token.
  clock.now += 20000;
  assert.equal((await discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0, renew: true })).me.expiresAt, clock.now + 600000);
});
test("without Agora's settings, a beat whose token has fewer than 180 seconds left still extends the lease and answers without a token", async (t) => {
  const { store, clock, open, join, unset, stay } = await setup(t);
  const { id, token } = await open();
  const tom = await join(token, "Tom");
  clock.now = tom.entry.me.expiresAt - 170000;
  await stay();
  const beaten = await unset().beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 });
  assert.deepEqual(beaten.me, { uid: tom.entry.me.uid });
  const row = (await store.snapshot()).discussions[0].people.find((person) => person.uid === tom.entry.me.uid);
  assert.deepEqual([row.leaseExpiresAt, row.tokenExpiresAt], [clock.now + 60000, tom.entry.me.expiresAt]);
});
test("a beat echoes the lease and keeps the token until fewer than 180 seconds are left", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const { entry, guestToken } = await join(token, "Tom");
  const guest = { guestToken };
  const beat = (who, lease) => discussions.beat(id, who, { lease, epoch: 0 });
  // The lease lasts 60 seconds, so the clock moves in smaller steps with a beat at each.
  for (const at of [50, 100, 150, 200, 250, 300, 350, 400, 420]) {
    clock.now = 1800000000000 + at * 1000;
    const beaten = await beat(guest, entry.lease);
    assert.equal(beaten.lease, entry.lease);
    assert.deepEqual(beaten.me, { uid: entry.me.uid }, "at " + at + " s");
    assert.deepEqual(beaten.people.map(({ name }) => name), ["Lee", "Tom"]);
    assert.equal((await beat({ ownerId }, owner.lease)).lease, owner.lease);
  }
  clock.now = 1800000000000 + 421000;
  const renewed = await beat(guest, entry.lease);
  assert.equal(renewed.lease, entry.lease);
  assert.equal(renewed.me.uid, entry.me.uid);
  assert.equal(renewed.me.expiresAt, clock.now + 600000);
  assert.deepEqual(privileges(renewed.me.token), [{ privileges: { 1: 600, 2: 600 }, account: String(entry.me.uid), channel: entry.channel }]);
  clock.now += 20000;
  assert.deepEqual((await beat(guest, entry.lease)).me, { uid: entry.me.uid });
  assert.equal(JSON.stringify(await store.snapshot()).includes(entry.lease), false);
});

test("a beat renews the token for the new channel until the caller sends the new epoch", async (t) => {
  const { store, discussions, open } = await setup(t);
  const { id, entry } = await open();
  await store.transaction((state) => { state.discussions[0].epoch = 1; });
  const beat = (epoch) => discussions.beat(id, { ownerId }, { lease: entry.lease, epoch });
  const moved = await beat(0);
  assert.deepEqual([moved.epoch, moved.channel], [1, channelFor(secret, id, 1)]);
  assert.deepEqual(privileges(moved.me.token), [{ privileges: { 1: 1800, 2: 1800, 3: 1800 }, account: String(entry.me.uid), channel: moved.channel }]);
  // That answer was lost on the way: the caller still sends the old epoch, and gets a token for the new channel again.
  const again = await beat(0);
  assert.deepEqual(privileges(again.me.token), [{ privileges: { 1: 1800, 2: 1800, 3: 1800 }, account: String(entry.me.uid), channel: moved.channel }]);
  assert.deepEqual((await beat(1)).me, { uid: entry.me.uid });
  for (const bad of [undefined, null, -1, 0.5, "1", Number.NaN]) await assert.rejects(beat(bad), failure(422, "bad_request"), String(bad));
  await assert.rejects(discussions.beat(id, { ownerId }), failure(422, "bad_request"));
});

test("a beat without its own live lease is lost", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const { entry, guestToken } = await join(token, "Tom");
  const other = await open(otherId);
  const lost = failure(410, "lost");
  await assert.rejects(discussions.beat(id, { guestToken }, { lease: "x".repeat(43), epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { guestToken }, { epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { guestToken }, { lease: owner.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { guestToken: "x".repeat(43) }, { lease: entry.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, {}, { lease: entry.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(other.id, { guestToken }, { lease: entry.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { ownerId: otherId }, { lease: owner.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 }), lost);
  clock.now += 59000;
  assert.ok(await discussions.beat(id, { guestToken }, { lease: entry.lease, epoch: 0 }));
  clock.now += 61000;
  await assert.rejects(discussions.beat(id, { guestToken }, { lease: entry.lease, epoch: 0 }), lost);
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 }), lost);
});

test("leaving ends the lease, frees the seat and the name", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  for (let n = 2; n <= 7; n++) await join(token, "Guest " + n);
  await assert.rejects(join(token, "Late"), failure(409, "full"));
  assert.equal(await discussions.leave(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease }), undefined);
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), failure(410, "lost"));
  await assert.rejects(discussions.leave(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease }), failure(410, "lost"));
  const after = await discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 });
  assert.equal(after.people.some(({ uid }) => uid === tom.entry.me.uid), false);
  const again = await join(token, "Tom");
  assert.equal(again.entry.people.at(-1).name, "Tom");
  assert.notEqual(again.entry.me.uid, tom.entry.me.uid);
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 }), failure(410, "lost"));
});

const byOwner = failure(410, "ended", { reason: "ended_by_owner" });
const voiceToken = (token, uid, channel) => assert.deepEqual(decodeToken(token).services, [
  { service_type: 1, privileges: { 1: 1800, 2: 1800, 4: 1800 }, details: { kind: "rtc", channel, account: String(uid) } },
  { service_type: 2, privileges: { 1: 1800 }, details: { kind: "rtm", user_id: String(uid) } },
]);

test("voice names whom the voice AI hears, anybody in the room, and signs a token for the room's voice uid", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token, entry } = await open();
  const second = await discussions.enter(ownerId, id);
  const tom = await join(token, "Tom");
  const tomBeat = () => discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 });
  for (const hears of [entry.me.uid, second.me.uid, tom.entry.me.uid]) {
    const answer = await discussions.voice(ownerId, id, { hears });
    assert.deepEqual(Object.keys(answer), ["epoch", "appId", "channel", "voice"]);
    assert.deepEqual([answer.epoch, answer.appId, answer.channel], [0, appId, entry.channel]);
    assert.deepEqual(Object.keys(answer.voice), ["uid", "hears", "token", "expiresAt"]);
    assert.deepEqual([answer.voice.uid, answer.voice.hears, answer.voice.expiresAt], [entry.voice, hears, clock.now + 1800000]);
    voiceToken(answer.voice.token, entry.voice, entry.channel);
    assert.equal(verifyTokenSignature(answer.voice.token, certificate), true);
    assert.equal((await store.snapshot()).discussions[0].hears, hears);
    assert.equal((await tomBeat()).hears, hears);
  }
  const refused = failure(422, "bad_request");
  for (const hears of [entry.voice, 12345, String(entry.me.uid), 1.5, Number.NaN, [entry.me.uid], undefined]) await assert.rejects(discussions.voice(ownerId, id, { hears }), refused, String(hears));
  await assert.rejects(discussions.voice(ownerId, id, {}), refused);
  await assert.rejects(discussions.voice(ownerId, id), refused);
  await assert.rejects(discussions.voice(otherId, id, { hears: entry.me.uid }), failure(404, "not_found"));
  assert.equal((await store.snapshot()).discussions[0].hears, tom.entry.me.uid, "a refused voice changes nothing");
  // A device that left, and one whose lease ran out, can't be named.
  await discussions.leave(id, { ownerId }, { lease: second.lease });
  await assert.rejects(discussions.voice(ownerId, id, { hears: second.me.uid }), refused);
  clock.now += 61000;
  await assert.rejects(discussions.voice(ownerId, id, { hears: entry.me.uid }), refused);
});

test("voice with hears null answers no token, also without Agora's settings, and the entries say it hears nobody", async (t) => {
  const { discussions, unset, open } = await setup(t);
  const { id, entry } = await open();
  await discussions.voice(ownerId, id, { hears: entry.me.uid });
  assert.deepEqual(await unset().voice(ownerId, id, { hears: null }), { epoch: 0, appId: "", channel: entry.channel, voice: { uid: entry.voice, hears: null } });
  assert.deepEqual(await discussions.voice(ownerId, id, { hears: null }), { epoch: 0, appId, channel: entry.channel, voice: { uid: entry.voice, hears: null } });
  assert.equal((await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 })).hears, null);
  await assert.rejects(unset().voice(ownerId, id, { hears: entry.me.uid }), failure(503, "agora_unavailable"));
});
test("the voice AI hears nobody once its person leaves, their lease runs out or they are taken out", async (t) => {
  // The room's voice uid is 5 and the owner's 6; Tom is 7, Ann 8 and Bo 9. Once Bo is taken out, Cy draws 9 again.
  const draws = [5, 6, 7, 8, 9, 9];
  const { store, discussions, clock, open, join } = await setup(t, { random: () => draws.shift() });
  const { id, token, entry } = await open();
  const hears = async () => (await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: (await store.snapshot()).discussions[0].epoch })).hears;
  const tom = await join(token, "Tom"), ann = await join(token, "Ann");
  await discussions.voice(ownerId, id, { hears: ann.entry.me.uid });
  await discussions.leave(id, { guestToken: ann.guestToken }, { lease: ann.entry.lease });
  assert.equal(await hears(), null, "left");
  await discussions.voice(ownerId, id, { hears: tom.entry.me.uid });
  clock.now += 40000;
  assert.equal(await hears(), tom.entry.me.uid);
  clock.now += 21000;
  assert.equal(await hears(), null, "lease ran out");
  const bo = await join(token, "Bo");
  await discussions.voice(ownerId, id, { hears: bo.entry.me.uid });
  const out = await discussions.takeOut(ownerId, id, bo.entry.me.uid);
  assert.equal(await hears(), null, "taken out");
  const cy = await join(linkToken(out.link), "Cy");
  assert.equal(cy.entry.me.uid, bo.entry.me.uid);
  assert.deepEqual([cy.entry.hears, await hears()], [null, null], "a new guest with the same uid isn't heard");
});

test("a guest asks to talk to the voice AI and cancels, only on their own row", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token, entry } = await open();
  const tom = await join(token, "Tom"), ann = await join(token, "Ann");
  const asTom = { guestToken: tom.guestToken };
  const people = async () => (await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 })).people;
  assert.deepEqual(await discussions.setAsks(id, asTom, tom.entry.me.uid, { asks: true }), { asks: true, hears: null });
  assert.deepEqual((await people()).map((row) => row.asks), [undefined, true, undefined]);
  assert.deepEqual((await people()).map((row) => Object.keys(row)), [["uid", "name", "role"], ["uid", "name", "role", "asks"], ["uid", "name", "role"]]);
  assert.deepEqual(await discussions.setAsks(id, asTom, tom.entry.me.uid, { asks: true }), { asks: true, hears: null }, "asking again");
  assert.deepEqual(await discussions.setAsks(id, asTom, tom.entry.me.uid, { asks: false }), { asks: false, hears: null });
  assert.deepEqual((await people()).map((row) => "asks" in row), [false, false, false]);
  // Only their own row: not another guest's, not the owner's; a uid that is nobody's is not found.
  for (const uid of [ann.entry.me.uid, entry.me.uid]) await assert.rejects(discussions.setAsks(id, asTom, uid, { asks: true }), failure(403, "owner"), String(uid));
  for (const uid of [entry.voice, 12345, String(tom.entry.me.uid), undefined]) await assert.rejects(discussions.setAsks(id, asTom, uid, { asks: true }), failure(404, "not_found"), String(uid));
  await assert.rejects(discussions.setAsks(id, { guestToken: "x".repeat(43) }, tom.entry.me.uid, { asks: true }), failure(403, "owner"));
  for (const input of [{}, { asks: "true" }, { asks: 1 }, { asks: null }, null, undefined]) await assert.rejects(discussions.setAsks(id, asTom, tom.entry.me.uid, input), failure(422, "bad_request"), JSON.stringify(input));
  // A guest who left is in the room no longer; one taken out is told so.
  await discussions.leave(id, { guestToken: ann.guestToken }, { lease: ann.entry.lease });
  await assert.rejects(discussions.setAsks(id, { guestToken: ann.guestToken }, ann.entry.me.uid, { asks: true }), failure(404, "not_found"));
  await discussions.takeOut(ownerId, id, tom.entry.me.uid);
  await assert.rejects(discussions.setAsks(id, asTom, tom.entry.me.uid, { asks: true }), failure(410, "taken_out"));
});

test("the owner says not now to anybody who asks, and can't ask for them", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token, entry } = await open();
  const tom = await join(token, "Tom");
  await discussions.setAsks(id, { guestToken: tom.guestToken }, tom.entry.me.uid, { asks: true });
  await assert.rejects(discussions.setAsks(id, { ownerId: otherId }, tom.entry.me.uid, { asks: false }), failure(404, "not_found"));
  for (const uid of [tom.entry.me.uid, entry.me.uid]) await assert.rejects(discussions.setAsks(id, { ownerId }, uid, { asks: true }), failure(403, "owner"), String(uid));
  assert.deepEqual(await discussions.setAsks(id, { ownerId }, tom.entry.me.uid, { asks: false }), { asks: false, hears: null });
  const { people } = await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 });
  assert.deepEqual(people.map((row) => "asks" in row), [false, false]);
});

test("naming a guest who asks clears the ask, and the heard guest's Done leaves the voice AI hearing nobody", async (t) => {
  const { discussions, open, join } = await setup(t);
  const { id, token, entry } = await open();
  const tom = await join(token, "Tom"), ann = await join(token, "Ann"), bo = await join(token, "Bo");
  const asks = (guest, value) => discussions.setAsks(id, { guestToken: guest.guestToken }, guest.entry.me.uid, { asks: value });
  await asks(tom, true);
  await asks(ann, true);
  await discussions.voice(ownerId, id, { hears: tom.entry.me.uid });
  let seen = await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 });
  assert.deepEqual([seen.hears, seen.people.map((row) => row.asks === true)], [tom.entry.me.uid, [false, false, true, false]]);
  // Asking while heard changes nothing.
  assert.deepEqual(await asks(tom, true), { asks: false, hears: tom.entry.me.uid });
  // The owner's not now on the heard guest clears no ear.
  assert.deepEqual(await discussions.setAsks(id, { ownerId }, tom.entry.me.uid, { asks: false }), { asks: false, hears: tom.entry.me.uid });
  // Taking somebody else out keeps whom the voice AI hears: uids don't change with the epoch.
  await discussions.takeOut(ownerId, id, bo.entry.me.uid);
  seen = await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 });
  assert.deepEqual([seen.epoch, seen.hears], [1, tom.entry.me.uid]);
  // Done: the heard guest's own false. Ann's ask stays.
  assert.deepEqual(await asks(tom, false), { asks: false, hears: null });
  seen = await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 1 });
  assert.deepEqual([seen.hears, seen.people.map((row) => row.asks === true)], [null, [false, false, true]]);
});

test("asking voice again gives a fresh token for the same voice uid, on the room's epoch now", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token, entry } = await open();
  const tom = await join(token, "Tom");
  const ask = () => discussions.voice(ownerId, id, { hears: entry.me.uid });
  const first = await ask();
  clock.now += 30000;
  const again = await ask();
  assert.notEqual(again.voice.token, first.voice.token);
  assert.deepEqual([again.voice.uid, again.voice.expiresAt], [entry.voice, first.voice.expiresAt + 30000]);
  // Taking somebody out changes the epoch, the channel and the tokens; the voice uid stays.
  await discussions.takeOut(ownerId, id, tom.entry.me.uid);
  const moved = await ask();
  assert.deepEqual([moved.epoch, moved.channel, moved.voice.uid], [1, channelFor(secret, id, 1), entry.voice]);
  voiceToken(moved.voice.token, entry.voice, moved.channel);
  assert.equal((await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 })).voice, entry.voice);
});

test("the link turns off, and turning it on makes a new one each time", async (t) => {
  const { store, discussions, open, join } = await setup(t);
  const { id, token, entry } = await open();
  assert.deepEqual(await discussions.setLink(ownerId, id, { on: false }), { link: null, linkOn: false });
  assert.equal((await store.snapshot()).discussions[0].linkHash, null);
  await assert.rejects(join(token, "Tom"), failure(403, "link_off"));
  assert.equal((await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 })).linkOn, false);
  const first = await discussions.setLink(ownerId, id, { on: true });
  assert.deepEqual(Object.keys(first), ["link", "linkOn"]);
  assert.match(first.link, /^https:\/\/agora\.build\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  assert.equal(first.linkOn, true);
  await assert.rejects(join(token, "Tom"), failure(403, "link_off"));
  assert.equal((await discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 })).linkOn, true);
  // Turning it on while it is on makes a new one too, and the one before stops.
  const second = await discussions.setLink(ownerId, id, { on: true });
  assert.notEqual(second.link, first.link);
  await assert.rejects(join(linkToken(first.link), "Tom"), failure(403, "link_off"));
  assert.equal((await join(linkToken(second.link), "Tom")).entry.people.at(-1).name, "Tom");
  const stored = JSON.stringify(await store.snapshot());
  for (const link of [first.link, second.link]) assert.equal(stored.includes(linkToken(link)), false);
  for (const on of [undefined, null, "true", 1, 0]) await assert.rejects(discussions.setLink(ownerId, id, { on }), failure(422, "bad_request"), String(on));
  await assert.rejects(discussions.setLink(ownerId, id), failure(422, "bad_request"));
  await assert.rejects(discussions.setLink(otherId, id, { on: false }), failure(404, "not_found"));
});

test("taking a guest out moves everybody else to a new channel, and the old link stops", async (t) => {
  const { store, discussions, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom"), ann = await join(token, "Ann");
  const out = await discussions.takeOut(ownerId, id, tom.entry.me.uid);
  assert.deepEqual(Object.keys(out), ["epoch", "link"]);
  assert.equal(out.epoch, 1);
  assert.match(out.link, /^https:\/\/agora\.build\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  // The guest taken out hears so, before anything about their lease.
  const takenOut = failure(410, "taken_out");
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), takenOut);
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: "x".repeat(43), epoch: 0 }), takenOut);
  await assert.rejects(discussions.leave(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease }), takenOut);
  await assert.rejects(join(token, "Tom"), failure(403, "link_off"));
  // Everybody else's next beat with the old epoch carries the new channel and a token for it.
  const channel = channelFor(secret, id, 1);
  assert.notEqual(channel, owner.channel);
  const moved = await discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 });
  assert.deepEqual([moved.epoch, moved.channel], [1, channel]);
  assert.deepEqual(privileges(moved.me.token), [{ privileges: { 1: 1800, 2: 1800, 3: 1800 }, account: String(owner.me.uid), channel }]);
  assert.deepEqual(moved.people.map(({ name }) => name), ["Lee", "Ann"]);
  const guest = await discussions.beat(id, { guestToken: ann.guestToken }, { lease: ann.entry.lease, epoch: 0 });
  assert.deepEqual(privileges(guest.me.token), [{ privileges: { 1: 600, 2: 600 }, account: String(ann.entry.me.uid), channel }]);
  assert.equal((await discussions.voice(ownerId, id, { hears: owner.me.uid })).channel, channel);
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual(room.removed, [hashToken(tom.guestToken)]);
  assert.equal(room.people.some(({ uid }) => uid === tom.entry.me.uid), false);
  assert.equal(room.linkHash, hashToken(linkToken(out.link)));
  assert.ok(await join(linkToken(out.link), "Bo"));
  // With the link off, taking out keeps it off.
  await discussions.setLink(ownerId, id, { on: false });
  assert.deepEqual(await discussions.takeOut(ownerId, id, ann.entry.me.uid), { epoch: 2, link: null });
  assert.equal((await store.snapshot()).discussions[0].linkHash, null);
  // The owner's rows stay; only people in the room can be taken out, and only by its owner.
  const second = await discussions.enter(ownerId, id);
  for (const uid of [owner.me.uid, second.me.uid]) await assert.rejects(discussions.takeOut(ownerId, id, uid), failure(403, "owner"));
  for (const uid of [tom.entry.me.uid, owner.voice, 12345, String(second.people.at(-1).uid), undefined]) await assert.rejects(discussions.takeOut(ownerId, id, uid), failure(404, "not_found"), String(uid));
  await assert.rejects(discussions.takeOut(otherId, id, second.people.at(-1).uid), failure(404, "not_found"));
});

test("ending a room sends everybody out and stops its link", async (t) => {
  const { store, discussions, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  await discussions.voice(ownerId, id, { hears: tom.entry.me.uid });
  await assert.rejects(discussions.end(otherId, id), failure(404, "not_found"));
  assert.deepEqual(await discussions.end(ownerId, id), { ended: true });
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 }), byOwner);
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), byOwner);
  await assert.rejects(discussions.leave(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease }), byOwner);
  await assert.rejects(join(token, "Ann"), byOwner);
  await assert.rejects(discussions.enter(ownerId, id), byOwner);
  await assert.rejects(discussions.voice(ownerId, id, { hears: owner.me.uid }), byOwner);
  await assert.rejects(discussions.setLink(ownerId, id, { on: true }), byOwner);
  await assert.rejects(discussions.takeOut(ownerId, id, tom.entry.me.uid), byOwner);
  await assert.rejects(discussions.end(ownerId, id), byOwner);
  await assert.rejects(discussions.setAsks(id, { guestToken: tom.guestToken }, tom.entry.me.uid, { asks: true }), byOwner);
  // Another account hears only that the room has ended, as for any room no longer kept.
  await assert.rejects(discussions.voice(otherId, id, { hears: owner.me.uid }), byOwner);
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual([room.endedAt, room.endReason, room.people, room.removed, room.hears, room.linkHash], [1800000000000, "ended_by_owner", [], [], null, hashToken(token)]);
});

test("with no owner lease running, entries say when the room ends, and an owner entering clears it", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  const beat = async () => (await discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 })).endsAt;
  assert.equal(await beat(), null);
  clock.now += 10000;
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  const left = clock.now;
  assert.equal(await beat(), left + 300000);
  clock.now += 20000;
  assert.equal((await join(token, "Ann")).entry.endsAt, left + 300000);
  const back = await discussions.enter(ownerId, id), entered = clock.now;
  assert.equal(back.endsAt, null);
  assert.equal(await beat(), null);
  // This time the owner's lease runs out without a leave: the five minutes count from when it ended.
  clock.now += 50000;
  assert.equal(await beat(), null);
  clock.now += 20000;
  assert.equal(await beat(), entered + 60000 + 300000);
});

test("a room ends with owner_left 300 seconds after its last owner lease ended", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  const beat = () => discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 });
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  const left = clock.now;
  for (const after of [50000, 100000, 150000, 200000, 250000, 299999]) {
    clock.now = left + after;
    await discussions.sweep();
    assert.equal((await beat()).endsAt, left + 300000);
  }
  clock.now = left + 300000;
  await discussions.sweep();
  const ownerLeft = failure(410, "ended", { reason: "owner_left" });
  await assert.rejects(beat(), ownerLeft);
  await assert.rejects(discussions.enter(ownerId, id), ownerLeft);
  await assert.rejects(join(token, "Ann"), ownerLeft);
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual([room.endedAt, room.endReason, room.people, room.removed], [left + 300000, "owner_left", [], []]);
});

test("a room whose owner never entered ends with owner_left 300 seconds after it was made", async (t) => {
  const { store, discussions, clock, join } = await setup(t);
  const { id, link } = await discussions.create(ownerId);
  const made = clock.now;
  assert.equal((await join(linkToken(link), "Tom")).entry.endsAt, made + 300000);
  clock.now = made + 299999;
  await discussions.sweep();
  assert.equal((await store.snapshot()).discussions[0].endedAt, null);
  clock.now = made + 300000;
  await discussions.sweep();
  await assert.rejects(discussions.enter(ownerId, id), failure(410, "ended", { reason: "owner_left" }));
});

test("an ended room is kept 48 hours with nothing about its people, then purged", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token } = await open();
  const tom = await join(token, "Tom"), ann = await join(token, "Ann");
  const { link } = await discussions.takeOut(ownerId, id, ann.entry.me.uid);
  clock.now += 30000;
  await discussions.end(ownerId, id);
  const endedAt = clock.now;
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual([room.people, room.removed], [[], []]);
  for (const name of ["Lee", "Tom", "Ann"]) assert.equal(JSON.stringify(room).includes(name), false, name);
  clock.now = endedAt + 172800000 - 1;
  await discussions.sweep();
  await assert.rejects(join(linkToken(link), "Bo"), byOwner);
  clock.now = endedAt + 172800000;
  await discussions.sweep();
  assert.deepEqual((await store.snapshot()).discussions, []);
  await assert.rejects(join(linkToken(link), "Bo"), failure(403, "link_off"));
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), byOwner);
});

test("the sweep writes only when a room is due", async (t) => {
  const { store, discussions, open, endRoom } = await setup(t);
  const other = await open(otherId);
  await open();
  const seen = watch(store);
  await discussions.sweep();
  assert.equal(seen.writes, 0);
  // Rooms that went or ended without the service.
  await store.transaction((state) => { removeParticipants(state, new Set([ownerId])); });
  await endRoom(other.id, "ended_by_owner");
  const writes = seen.writes;
  await discussions.sweep();
  assert.equal(seen.writes, writes);
});

test("removing the owner's account removes their room, and a guest's beat answers ended", async (t) => {
  const removals = {
    "removeParticipants": (state) => { removeParticipants(state, new Set([ownerId])); },
    // An account ID from before auth.agora.build's ab… IDs goes when a version 2 state moves to version 3.
    "removeForeignAccounts": (state) => {
      const foreign = "acct_01J00000000000000000000000";
      state.accounts.find((account) => account.id === ownerId).id = foreign;
      state.discussions.find((room) => room.ownerId === ownerId).ownerId = foreign;
      state.version = 2;
      migrateState(state);
    },
  };
  for (const [what, remove] of Object.entries(removals)) {
    const { store, discussions, open, join } = await setup(t);
    const { id, token } = await open();
    const kept = await open(otherId);
    const tom = await join(token, "Tom");
    await store.transaction(remove);
    assert.deepEqual((await store.snapshot()).discussions.map((room) => room.id), [kept.id], what);
    await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), byOwner, what);
  }
});

const ownerLeft = failure(410, "ended", { reason: "owner_left" });

test("a room past endsAt has ended with owner_left at every request, before the sweep comes", async (t) => {
  const requests = {
    "the owner's enter": ({ discussions, id }) => discussions.enter(ownerId, id),
    "a join": ({ join, token }) => join(token, "Ann"),
    "a guest's beat": ({ discussions, id, tom }) => discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }),
    "a guest's leave": ({ discussions, id, tom }) => discussions.leave(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease }),
    "voice": ({ discussions, id, owner }) => discussions.voice(ownerId, id, { hears: owner.me.uid }),
    "a guest's ask": ({ discussions, id, tom }) => discussions.setAsks(id, { guestToken: tom.guestToken }, tom.entry.me.uid, { asks: true }),
    "setLink": ({ discussions, id }) => discussions.setLink(ownerId, id, { on: true }),
    "takeOut": ({ discussions, id, tom }) => discussions.takeOut(ownerId, id, tom.entry.me.uid),
    "end": ({ discussions, id }) => discussions.end(ownerId, id),
  };
  for (const [what, ask] of Object.entries(requests)) {
    const { store, discussions, clock, open, join } = await setup(t);
    const { id, token, entry: owner } = await open();
    const tom = await join(token, "Tom");
    await discussions.leave(id, { ownerId }, { lease: owner.lease });
    clock.now += 300000;
    await assert.rejects(ask({ discussions, join, id, token, owner, tom }), ownerLeft, what);
    const [room] = (await store.snapshot()).discussions;
    assert.deepEqual([room.endedAt, room.endReason, room.people, room.removed], [clock.now, "owner_left", [], []], what);
    await assert.rejects(discussions.enter(ownerId, id), ownerLeft, what);
    await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), ownerLeft, what);
  }
});

test("a moment before endsAt the owner can still come back", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  const left = clock.now;
  clock.now = left + 299999;
  const back = await discussions.enter(ownerId, id);
  assert.equal(back.endsAt, null);
  clock.now = left + 300000;
  await discussions.sweep();
  assert.equal((await discussions.beat(id, { ownerId }, { lease: back.lease, epoch: 0 })).endsAt, null);
  assert.equal((await join(token, "Tom")).entry.endsAt, null);
});

test("an owner who came back in the moment a request found the room past endsAt keeps the room", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  const left = clock.now;
  clock.now = left + 300000;
  // The join finds the room past endsAt; before it is ended, the owner enters.
  const { transaction } = store;
  let writes = 0;
  store.transaction = async (change) => {
    writes += 1;
    if (writes === 2) { clock.now = left + 299999; await discussions.enter(ownerId, id); clock.now = left + 300000; }
    return transaction(change);
  };
  assert.equal((await join(token, "Tom")).entry.endsAt, null);
  assert.equal((await store.snapshot()).discussions[0].endedAt, null);
});
test("making a room while the open one is past its endsAt ends that one with owner_left first", async (t) => {
  const { store, discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  const left = clock.now;
  clock.now = left + 299999;
  await assert.rejects(discussions.create(ownerId), failure(409, "room_open", { id }));
  clock.now = left + 300000;
  const made = await discussions.create(ownerId);
  assert.notEqual(made.id, id);
  const rooms = (await store.snapshot()).discussions;
  const old = rooms.find((room) => room.id === id);
  assert.deepEqual([old.endedAt, old.endReason, old.people, old.removed], [clock.now, "owner_left", [], []]);
  assert.deepEqual(rooms.filter((room) => room.endedAt === null).map((room) => room.id), [made.id]);
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), failure(410, "ended", { reason: "owner_left" }));
});

test("the owner can take out a guest whose lease has run out", async (t) => {
  const { discussions, clock, open, join } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  clock.now += 50000;
  await discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0 });
  clock.now += 20000;
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), failure(410, "lost"));
  const out = await discussions.takeOut(ownerId, id, tom.entry.me.uid);
  assert.equal(out.epoch, 1);
  await assert.rejects(discussions.beat(id, { guestToken: tom.guestToken }, { lease: tom.entry.lease, epoch: 0 }), failure(410, "taken_out"));
  await assert.rejects(join(token, "Tom"), failure(403, "link_off"));
});

test("a room ends with time_limit 60 minutes after it was made, with its owner in it", async (t) => {
  const { store, discussions, clock, open, join, stay } = await setup(t);
  const { id, token, entry: owner } = await open();
  const tom = await join(token, "Tom");
  const beat = (who, lease) => discussions.beat(id, who, { lease, epoch: 0 });
  clock.now = owner.closesAt - 1;
  await stay();
  assert.equal((await beat({ ownerId }, owner.lease)).closesAt, owner.closesAt);
  clock.now = owner.closesAt;
  const timeUp = failure(410, "ended", { reason: "time_limit" });
  await assert.rejects(beat({ guestToken: tom.guestToken }, tom.entry.lease), timeUp);
  await assert.rejects(beat({ ownerId }, owner.lease), timeUp);
  await assert.rejects(discussions.enter(ownerId, id), timeUp);
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual([room.endedAt, room.endReason, room.people], [owner.closesAt, "time_limit", []]);
  // The owner may make another room.
  assert.ok((await discussions.create(ownerId)).id);
});

test("the sweep ends a room at its 60 minutes with time_limit, and an owner gone earlier still with owner_left", async (t) => {
  const { store, discussions, clock, open, stay } = await setup(t);
  const { entry: owner } = await open();
  clock.now = owner.closesAt - 1;
  await stay();
  await discussions.sweep();
  assert.equal((await store.snapshot()).discussions[0].endedAt, null);
  clock.now = owner.closesAt;
  await discussions.sweep();
  assert.equal((await store.snapshot()).discussions[0].endReason, "time_limit");
  // An owner who left 10 minutes before the hour: the room ended 5 minutes after, with owner_left.
  const next = await discussions.create(ownerId);
  const entry = await discussions.enter(ownerId, next.id);
  clock.now = entry.closesAt - 600000;
  await store.transaction((state) => { state.discussions.find((room) => room.id === next.id).people[0].leaseExpiresAt = clock.now; });
  clock.now = entry.closesAt;
  await discussions.sweep();
  const ended = (await store.snapshot()).discussions.find((room) => room.id === next.id);
  assert.equal(ended.endReason, "owner_left");
});

test("an owner gone less than 5 minutes before the hour: the room ends at the hour with time_limit", async (t) => {
  const { store, discussions, clock, open, stay } = await setup(t);
  const { id, entry: owner } = await open();
  clock.now = owner.closesAt - 120000;
  await stay();
  await discussions.leave(id, { ownerId }, { lease: owner.lease });
  clock.now = owner.closesAt - 1;
  await discussions.sweep();
  assert.equal((await store.snapshot()).discussions[0].endedAt, null);
  clock.now = owner.closesAt;
  await discussions.sweep();
  const [room] = (await store.snapshot()).discussions;
  assert.deepEqual([room.endedAt, room.endReason], [owner.closesAt, "time_limit"]);
});

test("tokens end with the room's hour, but always give at least 3 minutes", async (t) => {
  const { discussions, clock, open, join, stay } = await setup(t);
  const { id, token, entry: owner } = await open();
  const renewed = () => discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0, renew: true });
  clock.now = owner.closesAt - 600000;
  await stay();
  const ten = await renewed();
  assert.equal(ten.me.expiresAt, owner.closesAt);
  assert.deepEqual(privileges(ten.me.token), [{ privileges: { 1: 600, 2: 600, 3: 600 }, account: String(owner.me.uid), channel: owner.channel }]);
  assert.equal((await discussions.voice(ownerId, id, { hears: owner.me.uid })).voice.expiresAt, owner.closesAt);
  clock.now = owner.closesAt - 60000;
  await stay();
  assert.equal((await renewed()).me.expiresAt, clock.now + 180000);
  assert.equal((await discussions.voice(ownerId, id, { hears: owner.me.uid })).voice.expiresAt, clock.now + 180000);
  assert.equal((await join(token, "Tom")).entry.me.expiresAt, clock.now + 180000);
});

test("a token cut to the room's hour reaches it even when the clock isn't on a whole second, so it isn't renewed again", async (t) => {
  const { discussions, clock, open, stay } = await setup(t);
  const { id, entry: owner } = await open();
  const beat = (renew) => discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0, ...(renew ? { renew } : {}) });
  clock.now = owner.closesAt - 600000 + 563;
  await stay();
  const cut = await beat(true);
  assert.ok(cut.me.expiresAt >= owner.closesAt && cut.me.expiresAt < owner.closesAt + 1000);
  clock.now = owner.closesAt - 170000;
  await stay();
  assert.deepEqual((await beat()).me, { uid: owner.me.uid });
});

test("near the room's end, a beat doesn't renew a token that already lasts to the room's hour", async (t) => {
  const { discussions, clock, open, stay } = await setup(t);
  const { id, entry: owner } = await open();
  const beat = (renew) => discussions.beat(id, { ownerId }, { lease: owner.lease, epoch: 0, ...(renew ? { renew } : {}) });
  clock.now = owner.closesAt - 600000;
  await stay();
  assert.equal((await beat(true)).me.expiresAt, owner.closesAt);
  // Fewer than 180 seconds are left on it, but a new one couldn't last longer.
  clock.now = owner.closesAt - 170000;
  await stay();
  assert.deepEqual((await beat()).me, { uid: owner.me.uid });
  // A token given its 3 minutes past the hour isn't renewed at every beat either.
  clock.now = owner.closesAt - 60000;
  await stay();
  assert.equal((await beat(true)).me.expiresAt, clock.now + 180000);
  clock.now += 20000;
  await stay();
  assert.deepEqual((await beat()).me, { uid: owner.me.uid });
});
