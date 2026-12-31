import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { AppError, createStore } from "../scripts/store.mjs";
import { decodeToken } from "../scripts/atem-core.mjs";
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
  // A Console connection that answers with a certificate, or throws `error`, and counts its calls. It answers only once
  // `gate` (a promise, when set) settles.
  const connections = {
    calls: 0, error: null, gate: null, answer: { projectId: "p1", appId, certificate },
    async certificate(userId, projectId) { this.calls++; await this.gate; if (this.error) throw this.error; return { ...this.answer, projectId }; },
  };
  // The certificates a service holds, by room id, so the tests see what is kept and what is dropped.
  const service = (held) => createDiscussions({ store, connections, secret, siteUrl: "https://agora.build", now, random, roomsPerDay, certificates: held });
  const held = new Map();
  const discussions = service(held);
  // The same store in a new process, holding nothing.
  const restart = () => { const fresh = new Map(); return { discussions: service(fresh), held: fresh }; };
  // A room of the owner's with the owner in it.
  const open = async (owner = ownerId) => {
    const room = await discussions.create(owner, { projectId: "p1" });
    return { ...room, token: linkToken(room.link), entry: await discussions.enter(owner, room.id) };
  };
  const join = (token, name) => discussions.join({ token, name });
  const endRoom = (id, reason) => store.transaction((state) => { Object.assign(state.discussions.find((room) => room.id === id), { endedAt: clock.now, endReason: reason }); });
  return { store, connections, discussions, held, restart, clock, open, join, endRoom };
}

// Lets other work run until `ready()` holds.
const until = async (ready) => { while (!ready()) await new Promise((resolve) => setImmediate(resolve)); };
// Counts the store's snapshots that have been read, so a test knows when every request has got past its first one.
function countReads(store) {
  const read = store.snapshot, counter = { reads: 0 };
  store.snapshot = async () => { const state = await read(); counter.reads++; return state; };
  return counter;
}

test("making a room answers its link and keeps neither the certificate nor the link", async (t) => {
  const { store, discussions, connections } = await setup(t);
  const made = await discussions.create(ownerId, { projectId: "p1" });
  assert.deepEqual(Object.keys(made), ["id", "link", "linkOn"]);
  assert.match(made.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(made.link, /^https:\/\/agora\.build\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  assert.equal(made.linkOn, true);
  const state = await store.snapshot();
  const stored = JSON.stringify(state);
  assert.equal(stored.includes(certificate), false);
  assert.equal(stored.includes(linkToken(made.link)), false);
  assert.deepEqual(state.discussions, [{ id: made.id, ownerId, projectId: "p1", appId, epoch: 0, linkHash: hashToken(linkToken(made.link)), createdAt: 1800000000000, endedAt: null, endReason: null, ownerLeftAt: null, removed: [], people: [] }]);
  await assert.rejects(discussions.create(ownerId, { projectId: "p1" }), failure(409, "room_open", { id: made.id }));
  assert.equal(connections.calls, 1);
  // Another account may have its own room at the same time.
  assert.match((await discussions.create(otherId, { projectId: "p1" })).link, /\/stoa\/j\//);
});

test("an owner makes at most the day's limit of rooms per UTC day, ended or not", async (t) => {
  const { store, discussions, clock, endRoom } = await setup(t);
  await store.transaction((state) => {
    for (let n = 0; n < 10; n++) state.discussions.push({ id: "00000000-0000-4000-8000-00000000000" + n, ownerId, projectId: "p1", appId, epoch: 0, linkHash: null, createdAt: clock.now - n * 60000, endedAt: clock.now, endReason: "ended_by_owner", ownerLeftAt: null, removed: [], people: [] });
  });
  await assert.rejects(discussions.create(ownerId, { projectId: "p1" }), failure(429, "daily_limit"));
  clock.now = Date.UTC(2027, 0, 16); // the next UTC day
  const made = await discussions.create(ownerId, { projectId: "p1" });
  await endRoom(made.id, "ended_by_owner");
  assert.ok(await discussions.create(ownerId, { projectId: "p1" }));
});

test("the day's limit can be set", async (t) => {
  const { discussions, endRoom } = await setup(t, { roomsPerDay: 1 });
  await endRoom((await discussions.create(ownerId, { projectId: "p1" })).id, "ended_by_owner");
  await assert.rejects(discussions.create(ownerId, { projectId: "p1" }), failure(429, "daily_limit"));
});

test("Console answers become codes, and a failed make keeps nothing", async (t) => {
  const { store, discussions, connections } = await setup(t);
  // Console's sentences, each marked so that the test sees whether it reaches the answer.
  const cases = [
    [new AppError(404, "This Agora project was not found in your account. (Console 404)"), failure(404, "no_project")],
    [new AppError(403, "Connect your Agora account to access its projects. (Console 403)"), failure(409, "connect_agora")],
    [new AppError(401, "Reconnect Agora Console to renew its access. (Console 401)", { reconnect: true }), failure(409, "connect_agora")],
    [new AppError(422, "Choose a project. (Console 422)"), failure(422, "bad_request")],
    [new AppError(503, "Agora could not be reached. (Console 503)"), failure(503, "agora_unavailable")],
  ];
  for (const [error, expected] of cases) {
    connections.error = error;
    await assert.rejects(discussions.create(ownerId, { projectId: "p1" }), (thrown) => {
      assert.deepEqual({ status: thrown.status, details: thrown.details }, expected);
      // Console's own sentence stays out: the apps say what to do.
      assert.equal(JSON.stringify([thrown.message, thrown.details]).includes("(Console"), false);
      return true;
    }, error.message);
  }
  connections.error = null;
  connections.answer = { projectId: "p1", appId, certificate: null };
  await assert.rejects(discussions.create(ownerId, { projectId: "p1" }), failure(409, "no_certificate"));
  const calls = connections.calls;
  for (const projectId of [undefined, "", 7, "p".repeat(129)]) await assert.rejects(discussions.create(ownerId, { projectId }), failure(422, "bad_request"), String(projectId));
  await assert.rejects(discussions.create(ownerId), failure(422, "bad_request"));
  assert.equal(connections.calls, calls);
  assert.deepEqual((await store.snapshot()).discussions, []);
});

test("the owner enters with an owner token, and the certificate is fetched once for the room", async (t) => {
  const { discussions, connections, open, join } = await setup(t);
  const { id, token, entry } = await open();
  assert.deepEqual(Object.keys(entry), ["id", "lease", "epoch", "appId", "channel", "voiceAI", "linkOn", "owner", "endsAt", "me", "people"]);
  assert.equal(entry.id, id);
  assert.match(entry.lease, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([entry.epoch, entry.appId, entry.channel, entry.voiceAI, entry.linkOn, entry.owner, entry.endsAt], [0, appId, channelFor(secret, id, 0), true, true, "Lee", null]);
  assert.ok(Number.isInteger(entry.me.uid) && entry.me.uid >= 1 && entry.me.uid <= 2147483647);
  assert.equal(entry.me.expiresAt, 1800000000000 + 1800000);
  assert.deepEqual(privileges(entry.me.token), [{ privileges: { 1: 1800, 2: 1800, 3: 1800 }, account: String(entry.me.uid), channel: entry.channel }]);
  assert.equal(entry.people.length, 1);
  const [me] = entry.people;
  assert.deepEqual(me, { uid: entry.me.uid, name: "Lee", role: "owner", voice: me.voice });
  assert.ok(Number.isInteger(me.voice) && me.voice !== me.uid);
  for (const name of ["Tom", "Ann", "Bo"]) await join(token, name);
  assert.equal(connections.calls, 1);
  await assert.rejects(discussions.enter(otherId, id), failure(404, "not_found"));
});

test("an owner without an account name is \"the owner\"", async (t) => {
  const { discussions } = await setup(t);
  const { id } = await discussions.create(otherId, { projectId: "p1" });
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
  assert.deepEqual(Object.keys(entry), ["id", "lease", "epoch", "appId", "channel", "voiceAI", "owner", "endsAt", "me", "people"]);
  assert.deepEqual([entry.id, entry.channel, entry.voiceAI, entry.owner, entry.endsAt], [id, owner.channel, true, "Lee", null]);
  assert.equal(entry.me.expiresAt, 1800000000000 + 600000);
  assert.deepEqual(privileges(entry.me.token), [{ privileges: { 1: 600, 2: 600 }, account: String(entry.me.uid), channel: owner.channel }]);
  assert.deepEqual(entry.people.map(({ name, role }) => [name, role]), [["Lee", "owner"], ["Tom", "guest"]]);
  const uids = [entry.me.uid, ...entry.people.flatMap((person) => [person.uid, person.voice])];
  assert.equal(entry.people[1].uid, entry.me.uid);
  assert.equal(new Set(uids).size, 4);
  for (const uid of uids) assert.ok(Number.isInteger(uid) && uid >= 1 && uid <= 2147483647);
  const stored = JSON.stringify(await store.snapshot());
  for (const secretValue of [guestToken, entry.lease, owner.lease]) assert.equal(stored.includes(secretValue), false);
  assert.equal((await store.snapshot()).discussions[0].people[1].guestHash, hashToken(guestToken));
});

test("uids come from the given random source, unique across people and voices", async (t) => {
  const draws = [5, 5, 6, 5, 6, 7];
  let next = 8;
  const { open, join } = await setup(t, { random: (min, max) => { assert.deepEqual([min, max], [1, 2147483648]); return draws.shift() ?? next++; } });
  const { token, entry } = await open();
  assert.deepEqual([entry.me.uid, entry.people[0].voice], [5, 6]);
  const guest = await join(token, "Tom");
  assert.deepEqual([guest.entry.me.uid, guest.entry.people[1].voice], [7, 8]);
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
  // A room that is no longer kept counts as ended by its owner.
  const gone = "00000000-0000-4000-8000-000000000000", byOwner = failure(410, "ended", { reason: "ended_by_owner" });
  await assert.rejects(discussions.enter(ownerId, gone), byOwner);
  await assert.rejects(discussions.beat(gone, { ownerId }, { lease: entry.lease, epoch: 0 }), byOwner);
  await assert.rejects(discussions.leave(gone, { guestToken: guest.guestToken }, { lease: guest.entry.lease }), byOwner);
  // The room is looked at before the beat's epoch.
  await assert.rejects(discussions.beat(id, { ownerId }, { lease: entry.lease }), ended);
  await assert.rejects(discussions.beat(gone, { ownerId }), byOwner);
});

test("after a restart, beats at the same moment fetch the certificate once, and a failed fetch is tried again", async (t) => {
  const { store, connections, open, join, restart } = await setup(t);
  const { id, token, entry } = await open();
  const guest = await join(token, "Tom");
  const beats = (discussions) => Promise.allSettled([
    discussions.beat(id, { ownerId }, { lease: entry.lease, epoch: 0 }),
    discussions.beat(id, { guestToken: guest.guestToken }, { lease: guest.entry.lease, epoch: 0 }),
  ]);
  const counter = countReads(store);
  // Console answers only once both beats have read the room, so both are waiting for the certificate at once.
  const atOnce = async (discussions) => {
    let open;
    connections.gate = new Promise((resolve) => { open = resolve; });
    const calls = connections.calls, reads = counter.reads, both = beats(discussions);
    await until(() => counter.reads >= reads + 2);
    open();
    const results = await both;
    connections.gate = null;
    return { calls: connections.calls - calls, results };
  };
  connections.error = new AppError(503, "Agora could not be reached.");
  const { discussions } = restart();
  const failed = await atOnce(discussions);
  assert.equal(failed.calls, 1);
  for (const { status, reason } of failed.results) assert.deepEqual([status, reason.status, reason.details], ["rejected", 503, { code: "agora_unavailable" }]);
  connections.error = null;
  const renewed = await atOnce(discussions);
  assert.equal(renewed.calls, 1);
  assert.deepEqual(renewed.results.map(({ status, value }) => [status, value.lease]), [["fulfilled", entry.lease], ["fulfilled", guest.entry.lease]]);
  const later = await atOnce(discussions);
  assert.equal(later.calls, 0);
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
