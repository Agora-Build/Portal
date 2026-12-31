import { test } from "node:test";
import assert from "node:assert/strict";
import { createRtcClient, isScreen, mediaError } from "../world/rtc-client.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const me = "u1_aaaaaaaaaaaa", peer = "u2_bbbbbbbbbbbb";
const credentials = (n = 1) => ({ appId: "app", channel: "agora-build-space-x", uid: me, screenUid: me + "_screen", token: "t" + n, screenToken: "s" + n });
function fakeTrack(kind) {
  const track = { kind, enabled: true, closed: false, stopped: false, played: [], listeners: {}, async setEnabled(value) { track.enabled = value; }, close() { track.closed = true; }, stop() { track.stopped = true; }, play(element, options) { track.played.push([element, options]); }, on(type, listener) { track.listeners[type] = listener; } };
  return track;
}
function fakeAgora({ deny = null } = {}) {
  const sdk = {
    clients: [], tracks: [], checkSystemRequirements: () => true,
    createClient() {
      const client = {
        listeners: {}, remoteUsers: [], joined: null, published: [], left: false, renewed: [], connectionState: "DISCONNECTED",
        on(type, listener) { client.listeners[type] = listener; }, emit(type, ...args) { client.listeners[type]?.(...args); },
        async join(appId, channel, token, uid) { client.joined = { appId, channel, token, uid }; client.connectionState = "CONNECTED"; },
        async leave() { client.left = true; client.connectionState = "DISCONNECTED"; },
        async publish(tracks) { client.published.push(...[].concat(tracks)); },
        async subscribe(user, media) { user[media + "Track"] = fakeTrack(media); },
        async renewToken(token) { client.renewed.push(token); },
        enableAudioVolumeIndicator() { client.volumes = true; },
        removeAllListeners() { client.listeners = {}; }
      };
      sdk.clients.push(client);
      return client;
    },
    async createMicrophoneAudioTrack() { if (deny === "audio") throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }); const track = fakeTrack("audio"); sdk.tracks.push(track); return track; },
    async createCameraVideoTrack() { const track = fakeTrack("video"); sdk.tracks.push(track); return track; },
    async createScreenVideoTrack() { const track = fakeTrack("screen"); sdk.tracks.push(track); return track; }
  };
  return sdk;
}
function make({ sdk = fakeAgora(), fetch } = {}) {
  const fetches = [], errors = [], ended = [];
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: fetch || (async (uid) => { fetches.push(uid); return credentials(fetches.length); }), onError: (message) => errors.push(message), onEnded: (message) => ended.push(message) });
  return { rtc, sdk, fetches, errors, ended };
}
const own = (snapshot) => ({ joined: snapshot.joined, audio: snapshot.audio, video: snapshot.video, screen: snapshot.screen });

test("screen-share uids and device errors are recognised", () => {
  assert.equal(isScreen(me + "_screen"), true);
  assert.equal(isScreen(me), false);
  assert.match(mediaError({ code: "PERMISSION_DENIED" }), /declined/);
  assert.match(mediaError({ name: "NotFoundError" }), /could not be found/);
  assert.equal(mediaError({ status: 403, message: "Step in first." }), "Step in first.");
});
test("joining publishes the chosen devices, toggles work, and leaving releases everything", async () => {
  const { rtc, sdk } = make();
  assert.equal(await rtc.join({ audio: true }), true);
  const [client] = sdk.clients;
  assert.deepEqual(client.joined, { appId: "app", channel: "agora-build-space-x", token: "t1", uid: me });
  assert.deepEqual(client.published.map((track) => track.kind), ["audio"]);
  assert.deepEqual(own(rtc.snapshot()), { joined: true, audio: true, video: false, screen: false });
  await rtc.toggle("audio");
  assert.equal(rtc.snapshot().audio, false);
  await rtc.toggle("video");
  assert.equal(rtc.snapshot().video, true);
  await rtc.leave();
  assert.ok(sdk.tracks.every((track) => track.closed), "every device is released");
  assert.equal(client.left, true);
  assert.equal(await rtc.toggle("audio"), false, "nothing runs after leaving");
});
test("people appear as they publish and disappear as they leave; your own screen is not a peer", async () => {
  const { rtc, sdk } = make();
  await rtc.join({});
  const [client] = sdk.clients, user = { uid: peer };
  client.remoteUsers.push(user);
  client.emit("user-joined", user);
  client.emit("user-published", user, "video");
  await tick();
  assert.deepEqual(rtc.snapshot().peers, [{ uid: peer, audio: false, video: true, screen: false }]);
  const element = {};
  assert.equal(rtc.play(peer, element), true);
  assert.deepEqual(user.videoTrack.played, [[element, { fit: "cover" }]]);
  client.emit("user-unpublished", user, "video");
  assert.equal(rtc.snapshot().peers[0].video, false);
  assert.equal(rtc.play(peer, element), false);
  client.emit("user-joined", { uid: me + "_screen" });
  assert.equal(rtc.snapshot().peers.length, 1);
  client.remoteUsers = [];
  client.emit("user-left", user);
  assert.deepEqual(rtc.snapshot().peers, []);
});
test("tokens renew with the same identity, and a refused renewal ends the call", async () => {
  let refuse = false;
  const fetches = [];
  const { rtc, sdk, ended } = make({ fetch: async (uid) => { fetches.push(uid); if (refuse) throw Object.assign(new Error("Step into this space before joining its call."), { status: 403 }); return credentials(fetches.length); } });
  await rtc.join({ audio: true });
  const [client] = sdk.clients;
  client.emit("token-privilege-will-expire");
  await tick(); await tick();
  assert.deepEqual([fetches, client.renewed], [[undefined, me], ["t2"]]);
  refuse = true;
  client.emit("token-privilege-did-expire");
  for (let index = 0; index < 5; index += 1) await tick();
  assert.deepEqual(ended, ["Step into this space before joining its call."]);
  assert.equal(client.left, true);
  assert.ok(sdk.tracks.every((track) => track.closed));
});
test("a declined microphone still joins to listen, with a clear reason", async () => {
  const { rtc, errors } = make({ sdk: fakeAgora({ deny: "audio" }) });
  assert.equal(await rtc.join({ audio: true }), true);
  assert.deepEqual(own(rtc.snapshot()), { joined: true, audio: false, video: false, screen: false });
  assert.match(errors[0], /declined/);
});
test("leaving while still joining releases everything and never joins", async () => {
  let release;
  const sdk = fakeAgora();
  const { rtc } = make({ sdk, fetch: () => new Promise((resolve) => { release = resolve; }) });
  const joining = rtc.join({ audio: true });
  await tick();
  const leaving = rtc.leave();
  release(credentials());
  await leaving;
  assert.equal(await joining, false);
  assert.equal(sdk.clients.length, 0);
  assert.equal(sdk.tracks.length, 0);
});
test("screen sharing uses a second client and stops when the browser ends it", async () => {
  const { rtc, sdk } = make();
  await rtc.join({});
  assert.equal(await rtc.share(), true);
  const screenClient = sdk.clients[1];
  assert.deepEqual([screenClient.joined.uid, screenClient.joined.token], [me + "_screen", "s2"]);
  assert.equal(rtc.snapshot().screen, true);
  const element = {};
  assert.equal(rtc.play(me + "_screen", element), true);
  const [screenTrack] = screenClient.published;
  assert.deepEqual(screenTrack.played, [[element, { fit: "contain" }]]);
  screenTrack.listeners["track-ended"]();
  await tick(); await tick();
  assert.equal(rtc.snapshot().screen, false);
  assert.equal(screenClient.left, true);
  assert.equal(screenTrack.closed, true);
});
test("an unexpected disconnect ends the call", async () => {
  const { rtc, sdk, ended } = make();
  await rtc.join({});
  sdk.clients[0].emit("connection-state-change", "DISCONNECTED", "CONNECTED");
  for (let index = 0; index < 5; index += 1) await tick();
  assert.deepEqual(ended, ["The call disconnected. Join again when you're ready."]);
  assert.equal(rtc.snapshot().joined, false);
});
test("leaving starts leaving the connection before a pending join settles", async () => {
  const sdk = fakeAgora(), create = sdk.createClient;
  let finish;
  sdk.createClient = () => { const client = create(); client.join = () => new Promise((resolve) => { finish = resolve; }); return client; };
  const { rtc } = make({ sdk });
  const joining = rtc.join({ audio: true });
  for (let index = 0; index < 3; index += 1) await tick();
  const leaving = rtc.leave();
  assert.equal(rtc.leave(), leaving, "a second leave shares the first");
  await tick();
  assert.equal(sdk.clients[0].left, true);
  finish();
  await leaving;
  assert.equal(await joining, false);
});
test("the browser ending a share while its client is joining reports no error", async () => {
  const sdk = fakeAgora(), create = sdk.createClient;
  let finish;
  sdk.createClient = () => { const client = create(); if (sdk.clients.length === 2) client.join = () => new Promise((resolve) => { finish = resolve; }); return client; };
  const { rtc, errors } = make({ sdk });
  await rtc.join({});
  const sharing = rtc.share();
  for (let index = 0; index < 5; index += 1) await tick();
  sdk.tracks.at(-1).listeners["track-ended"]();
  await tick();
  finish();
  assert.equal(await sharing, false);
  assert.deepEqual(errors, []);
  assert.equal(rtc.snapshot().screen, false);
});
test("actions before joining resolve false", async () => {
  const { rtc } = make();
  assert.equal(await rtc.toggle("audio"), false);
  assert.equal(await rtc.share(), false);
});
test("a screen client that disconnects while failing to join is reported once", async () => {
  const sdk = fakeAgora(), create = sdk.createClient;
  sdk.createClient = () => { const client = create(); if (sdk.clients.length === 2) client.join = async () => { client.emit("connection-state-change", "DISCONNECTED", "CONNECTING"); throw new Error("join failed"); }; return client; };
  const { rtc, errors } = make({ sdk });
  await rtc.join({});
  assert.equal(await rtc.share(), false);
  assert.equal(errors.length, 1);
  assert.equal(rtc.snapshot().screen, false);
});
test("a track the subscribe rule refuses is never subscribed, and each publish is asked again", async () => {
  const sdk = fakeAgora(), asked = [], subscribed = [];
  let videoToo = false;
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials(), subscribe: (user, media) => { asked.push([user.uid, media]); return media === "audio" || videoToo; } });
  await rtc.join({});
  const [client] = sdk.clients, user = { uid: peer }, real = client.subscribe;
  client.subscribe = (who, media) => { subscribed.push(media); return real(who, media); };
  client.remoteUsers.push(user);
  client.emit("user-published", user, "video");
  await tick();
  assert.deepEqual(subscribed, []);
  assert.deepEqual(rtc.snapshot().peers, [{ uid: peer, audio: false, video: false, screen: false }], "still listed");
  assert.equal(rtc.play(peer, {}), false);
  client.emit("user-published", user, "audio");
  await tick();
  videoToo = true;
  client.emit("user-published", user, "video");
  await tick();
  assert.deepEqual(subscribed, ["audio", "video"]);
  assert.deepEqual(asked, [[peer, "video"], [peer, "audio"], [peer, "video"]]);
  assert.deepEqual(rtc.snapshot().peers, [{ uid: peer, audio: true, video: true, screen: false }]);
});
test("data stream messages reach onMessage until the call is left", async () => {
  const sdk = fakeAgora(), messages = [];
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials(), onMessage: (uid, payload) => messages.push([uid, payload]) });
  await rtc.join({});
  const [client] = sdk.clients, payload = new Uint8Array([104, 105]), late = client.listeners["stream-message"];
  client.emit("stream-message", 1203, payload);
  assert.deepEqual(messages, [[1203, payload]]);
  await rtc.leave();
  late(1203, payload);
  assert.equal(messages.length, 1);
});
test("screenOf says whose video is a screen, in the snapshot and when playing", async () => {
  const sdk = fakeAgora();
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials(), screenOf: (uid) => uid === 1201 });
  await rtc.join({});
  const [client] = sdk.clients, owner = { uid: 1201 }, guest = { uid: 1301 };
  for (const user of [owner, guest]) { client.remoteUsers.push(user); client.emit("user-published", user, "video"); }
  await tick();
  assert.deepEqual(rtc.snapshot().peers.map((each) => [each.uid, each.screen]), [[1201, true], [1301, false]]);
  const element = {};
  rtc.play(1201, element); rtc.play(1301, element);
  assert.deepEqual([owner.videoTrack.played[0][1], guest.videoTrack.played[0][1]], [{ fit: "contain" }, { fit: "cover" }]);
});
test("recheck asks the subscribe rule again about refused tracks still published, and subscribes each once", async () => {
  const sdk = fakeAgora(), subscribed = [];
  let allowed = new Set();
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials(), subscribe: (user, media) => allowed.has(user.uid + " " + media) });
  await rtc.join({});
  const [client] = sdk.clients, late = { uid: 1301 }, gone = { uid: 1401 }, real = client.subscribe;
  client.subscribe = (who, media) => { subscribed.push([who.uid, media]); return real(who, media); };
  for (const user of [late, gone]) { client.remoteUsers.push(user); client.emit("user-published", user, "audio"); }
  client.emit("user-published", late, "video");
  rtc.recheck();
  await tick();
  assert.deepEqual(subscribed, [], "the rule still refuses");
  client.emit("user-unpublished", gone, "audio");
  allowed = new Set(["1301 audio", "1401 audio"]);
  rtc.recheck();
  await tick();
  assert.deepEqual(subscribed, [[1301, "audio"]], "only a refused track that is still published, where the rule now allows it");
  assert.equal(late.audioTrack.played.length, 1);
  assert.deepEqual(rtc.snapshot().peers, [{ uid: 1301, audio: true, video: false, screen: false }, { uid: 1401, audio: false, video: false, screen: false }]);
  rtc.recheck();
  await tick();
  assert.deepEqual(subscribed, [[1301, "audio"]], "a subscribed track isn't asked for again");
  await rtc.leave();
  rtc.recheck();
  assert.deepEqual(subscribed, [[1301, "audio"]], "nothing after leaving");
});
test("onVolume turns on Agora's volume indicator and passes on each event's levels until the call is left", async () => {
  const sdk = fakeAgora(), heard = [];
  const quiet = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials() });
  await quiet.join({});
  assert.equal(sdk.clients[0].volumes, undefined, "not asked for without onVolume");
  const rtc = createRtcClient({ AgoraRTC: sdk, fetchCredentials: async () => credentials(), onVolume: (levels) => heard.push(levels) });
  await rtc.join({});
  const client = sdk.clients[1], levels = [{ uid: me, level: 40 }, { uid: 1301, level: 2 }], late = client.listeners["volume-indicator"];
  assert.equal(client.volumes, true);
  client.emit("volume-indicator", levels);
  assert.deepEqual(heard, [levels]);
  await rtc.leave();
  late([{ uid: me, level: 50 }]);
  assert.equal(heard.length, 1, "nothing after leaving");
});
