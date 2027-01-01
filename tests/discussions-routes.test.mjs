// Discussion rooms over HTTP (docs/design.md §3.17): the owner's v1 routes with stoa:rooms, guests' join, beat and
// leave from the browser (cookie) and from apps (X-Stoa-Guest), the limits, the join page, the setting and the sweep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createAppServer } from "../scripts/serve.mjs";
import { createStore } from "../scripts/store.mjs";
import { createModelClient, modelConfig } from "../scripts/models.mjs";
import { agoraConfig, createAgoraCalls } from "../scripts/calls.mjs";
import { createSignaling, signalingConfig } from "../scripts/spaces/signaling.mjs";
import { createIdp } from "../scripts/idp.mjs";
import { decodeToken, verifyTokenSignature } from "../scripts/atem-core.mjs";
import { channelFor } from "../scripts/discussions/model.mjs";
import { createDiscussions } from "../scripts/discussions/service.mjs";
import { discussionsPerDay } from "../scripts/discussions/routes.mjs";
import { createFakeIdp } from "./helpers/fake-idp.mjs";

const root = new URL("../", import.meta.url).pathname;
const issuer = "https://auth.example";
const clientSecret = "portal-discussions-test-secret-".padEnd(48, "x");
const siteUrl = "http://localhost:3080";
const secret = "s".repeat(32), appId = "a".repeat(32), certificate = "c".repeat(32);
const env = { AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: "b".repeat(32), SPACES_SIGNALING_SECRET: secret };
const linkToken = (link) => link.slice(link.lastIndexOf("/") + 1);
const close = (instance) => new Promise((done) => { instance.close(done); instance.closeIdleConnections(); });

// A server with a stand-in auth.agora.build. The room service is made here over the same store, on the server's Agora
// settings, unless the test passes its own (`discussions`), or `own: true` lets the server make it.
async function start(t, { site = siteUrl, withIdp = true, own = false, discussions, server = {} } = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), "discussions-routes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fake = await createFakeIdp({ issuer, clientId: "portal", clientSecret });
  const idp = withIdp ? createIdp({ issuer, clientId: "portal", clientSecret, siteUrl: site, request: fake.request }) : null;
  const store = createStore(resolve(root, "data/people.json"), resolve(directory, "state.json"), { log: () => {} });
  const connections = { config: {} };
  const service = own ? undefined : discussions || createDiscussions({ store, agora: { appId, certificate, ready: true }, secret, siteUrl: site });
  const logs = [];
  const instance = createAppServer(root, {
    monitor: false, store, idp, siteUrl: site, billingClients: null, integrations: null, connections, log: (line) => logs.push(line),
    models: createModelClient(modelConfig({})), calls: createAgoraCalls(agoraConfig(env)), signaling: createSignaling(signalingConfig(env)), channelSecret: secret,
    ...(service ? { discussions: service } : {}), ...server
  });
  await new Promise((done) => instance.listen(0, "127.0.0.1", done));
  t.after(() => close(instance));
  return { fake, store, logs, instance, service, base: "http://127.0.0.1:" + instance.address().port };
}
// An account's access token with these scopes.
const tokenFor = async (app, scope = "stoa:rooms") => { const sub = app.fake.accountId(); return { sub, bearer: await app.fake.issueAccessToken({ sub, scope }) }; };
const call = (app, path, { method = "POST", bearer, guest, cookie, data, headers = {} } = {}) => fetch(app.base + path, {
  method, redirect: "manual",
  headers: { ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...(guest ? { "X-Stoa-Guest": guest } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
  ...(data !== undefined ? { body: JSON.stringify(data) } : {})
});
// An error answer: its status and code, and a sentence for people.
async function refused(response, status, code, extra = {}) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.match(body.error, /^[A-Z].*[.]$/);
  assert.deepEqual({ code: body.code, ...Object.fromEntries(Object.keys(extra).map((key) => [key, body[key]])) }, { code, ...extra });
  return body;
}
const ok = async (response, status = 200) => { const body = await response.json(); assert.equal(response.status, status, JSON.stringify(body)); return body; };
const v1 = (path) => "/api/v1/stoa/discussions" + path;
const browser = (path) => "/api/stoa/discussions" + path;
// The owner makes a room and enters it through the v1 API.
async function openRoom(app) {
  const owner = await tokenFor(app);
  const made = await ok(await call(app, v1(""), { bearer: owner.bearer, data: {} }), 201);
  const entry = await ok(await call(app, v1("/" + made.id + "/enter"), { bearer: owner.bearer }));
  return { owner, made, entry, id: made.id, token: linkToken(made.link) };
}

test("an owner makes a room under /api/v1 with stoa:rooms, and only there", async (t) => {
  const app = await start(t);
  const owner = await tokenFor(app);
  const made = await ok(await call(app, v1(""), { bearer: owner.bearer, data: {} }), 201);
  assert.deepEqual(Object.keys(made), ["id", "link", "linkOn"]);
  assert.match(made.link, /^http:\/\/localhost:3080\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  assert.equal(made.linkOn, true);
  await refused(await call(app, v1(""), { bearer: owner.bearer, data: {} }), 409, "room_open", { id: made.id });
  // A token without the scope, and no token at all.
  const credits = await tokenFor(app, "credits");
  const scope = await call(app, v1(""), { bearer: credits.bearer, data: {} });
  assert.match(scope.headers.get("www-authenticate"), /error="insufficient_scope", scope="stoa:rooms"/);
  await refused(scope, 403, "insufficient_scope");
  // An owner's beat with a token that lost the scope is told so, not sent to join as a guest.
  const entered = await ok(await call(app, v1("/" + made.id + "/enter"), { bearer: owner.bearer }));
  const beat = await call(app, v1("/" + made.id + "/beat"), { bearer: credits.bearer, data: { lease: entered.lease, epoch: 0 } });
  assert.match(beat.headers.get("www-authenticate"), /error="insufficient_scope", scope="stoa:rooms"/);
  await refused(beat, 403, "insufficient_scope");
  // No token, a token that isn't one, and an expired one: the same 401.
  const expired = await app.fake.issueAccessToken({ sub: owner.sub, scope: "stoa:rooms", exp: Math.floor(Date.now() / 1000) - 120 });
  for (const bearer of [undefined, "not-a-jwt", expired]) {
    for (const [path, method] of [["", "POST"], ["/" + made.id + "/enter", "POST"], ["/" + made.id + "/people/12", "DELETE"]]) {
      const response = await call(app, v1(path), { method, bearer, ...(method === "POST" ? { data: {} } : {}) });
      assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"', String(bearer).slice(0, 12) + " " + path);
      await refused(response, 401, "invalid_token");
    }
  }
  // Without the version, the owner's routes don't exist, with a token or without one.
  assert.equal((await call(app, browser(""), { bearer: owner.bearer, data: {} })).status, 404);
  assert.equal((await call(app, browser(""), { data: {} })).status, 404);
  for (const [method, path] of [["POST", "/enter"], ["POST", "/voice"], ["PUT", "/link"], ["DELETE", "/people/12"], ["POST", "/end"]]) {
    assert.equal((await call(app, browser("/" + made.id + path), { method, ...(method === "DELETE" ? {} : { data: {} }) })).status, 404, method + " " + path);
    assert.equal((await call(app, browser("/" + made.id + path), { method, bearer: owner.bearer, ...(method === "DELETE" ? {} : { data: {} }) })).status, 404, method + " " + path + " with a token");
  }
  // The route that signed a voice per person is gone.
  assert.equal((await call(app, v1("/" + made.id + "/voices"), { bearer: owner.bearer, data: { people: [] } })).status, 404);
  // Other methods and paths under the rooms are not routes.
  for (const [method, path] of [["GET", ""], ["GET", "/" + made.id + "/beat"], ["POST", "/" + made.id + "/link"], ["POST", "/" + made.id + "/other"]]) assert.equal((await call(app, v1(path), { method, bearer: owner.bearer })).status, 404, method + " " + path);
});

test("the owner's enter, voice, link, take out, beat and end answer under /api/v1", async (t) => {
  const app = await start(t);
  const { owner, id, token, entry } = await openRoom(app);
  assert.equal(entry.linkOn, true);
  assert.equal(entry.channel, channelFor(secret, id, 0));
  assert.deepEqual(decodeToken(entry.me.token).services.map(({ details }) => details.account), [String(entry.me.uid)]);
  const tom = await ok(await call(app, v1("/join"), { data: { token, name: "Tom" } }), 201);
  const answer = await ok(await call(app, v1("/" + id + "/voice"), { bearer: owner.bearer, data: { hears: entry.me.uid } }));
  assert.deepEqual(Object.keys(answer), ["epoch", "appId", "channel", "voice"]);
  assert.deepEqual([answer.voice.uid, answer.voice.hears], [entry.voice, entry.me.uid]);
  assert.equal((await ok(await call(app, v1("/" + id + "/voice"), { bearer: owner.bearer, data: { hears: tom.me.uid } }))).voice.hears, tom.me.uid);
  assert.deepEqual(await ok(await call(app, v1("/" + id + "/voice"), { bearer: owner.bearer, data: { hears: null } })), { epoch: 0, appId, channel: entry.channel, voice: { uid: entry.voice, hears: null } });
  await refused(await call(app, v1("/" + id + "/voice"), { bearer: owner.bearer, data: { hears: entry.voice } }), 422, "bad_request");
  // Only the owner names whom the voice AI hears: a guest's header is no token.
  await refused(await call(app, v1("/" + id + "/voice"), { guest: tom.guestToken, data: { hears: tom.me.uid } }), 401, "invalid_token");
  assert.deepEqual(await ok(await call(app, v1("/" + id + "/link"), { method: "PUT", bearer: owner.bearer, data: { on: false } })), { link: null, linkOn: false });
  const on = await ok(await call(app, v1("/" + id + "/link"), { method: "PUT", bearer: owner.bearer, data: { on: true } }));
  assert.match(on.link, /\/stoa\/j\/[A-Za-z0-9_-]{32}$/);
  // Taking Tom out: a new epoch and a new link; his header now answers taken_out.
  const out = await ok(await call(app, v1("/" + id + "/people/" + tom.me.uid), { method: "DELETE", bearer: owner.bearer }));
  assert.equal(out.epoch, 1);
  assert.notEqual(out.link, on.link);
  await refused(await call(app, v1("/" + id + "/beat"), { guest: tom.guestToken, data: { lease: tom.lease, epoch: 0 } }), 410, "taken_out");
  for (const uid of ["2147483648", "9999999999", "0", String(entry.me.uid + 1)]) await refused(await call(app, v1("/" + id + "/people/" + uid), { method: "DELETE", bearer: owner.bearer }), 404, "not_found");
  await refused(await call(app, v1("/" + id + "/people/" + entry.me.uid), { method: "DELETE", bearer: owner.bearer }), 403, "owner");
  // The owner's beat is told apart by the token, and moves to the new channel.
  const beat = await ok(await call(app, v1("/" + id + "/beat"), { bearer: owner.bearer, data: { lease: entry.lease, epoch: 0 } }));
  assert.deepEqual([beat.epoch, beat.channel, beat.lease, beat.linkOn], [1, channelFor(secret, id, 1), entry.lease, true]);
  // Another account's token is not the owner.
  const other = await tokenFor(app);
  await refused(await call(app, v1("/" + id + "/enter"), { bearer: other.bearer }), 404, "not_found");
  await refused(await call(app, v1("/" + id + "/beat"), { bearer: other.bearer, data: { lease: entry.lease, epoch: 1 } }), 410, "lost");
  assert.deepEqual(await ok(await call(app, v1("/" + id + "/end"), { bearer: owner.bearer })), { ended: true });
  await refused(await call(app, v1("/" + id + "/enter"), { bearer: owner.bearer }), 410, "ended", { reason: "ended_by_owner" });
  await refused(await call(app, v1("/" + id + "/beat"), { bearer: owner.bearer, data: { lease: entry.lease, epoch: 1 } }), 410, "ended", { reason: "ended_by_owner" });
});

test("a guest joins from the browser with a cookie, and from an app with X-Stoa-Guest", async (t) => {
  const app = await start(t);
  const { id, token } = await openRoom(app);
  const joined = await call(app, browser("/join"), { data: { token, name: "Tom" } });
  const tom = await ok(joined, 201);
  assert.equal(typeof tom.guestToken, "string");
  assert.deepEqual(joined.headers.getSetCookie(), ["stoa_guest=" + tom.guestToken + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200"]);
  assert.deepEqual([tom.id, "linkOn" in tom, tom.people.map(({ name }) => name)], [id, false, ["the owner", "Tom"]]);
  const cookie = "stoa_guest=" + tom.guestToken;
  const beat = await ok(await call(app, browser("/" + id + "/beat"), { cookie, data: { lease: tom.lease, epoch: 0 } }));
  assert.deepEqual([beat.lease, beat.me.uid], [tom.lease, tom.me.uid]);
  // The browser's path reads only the cookie.
  await refused(await call(app, browser("/" + id + "/beat"), { guest: tom.guestToken, data: { lease: tom.lease, epoch: 0 } }), 401, "guest");
  // An app joins under /api/v1 with no cookie, and beats with the header only.
  const appJoin = await call(app, v1("/join"), { data: { token, name: "Ann" } });
  const ann = await ok(appJoin, 201);
  assert.deepEqual(appJoin.headers.getSetCookie(), []);
  assert.equal(typeof ann.guestToken, "string");
  assert.equal((await ok(await call(app, v1("/" + id + "/beat"), { guest: ann.guestToken, data: { lease: ann.lease, epoch: 0 } }))).me.uid, ann.me.uid);
  await refused(await call(app, v1("/" + id + "/beat"), { cookie: "stoa_guest=" + ann.guestToken, data: { lease: ann.lease, epoch: 0 } }), 401, "guest");
  await refused(await call(app, v1("/" + id + "/leave"), { data: { lease: ann.lease } }), 401, "guest");
  // X-Stoa-Guest says who the caller is even beside a token, with stoa:rooms or without: an app that is a guest in
  // somebody else's room.
  for (const scope of ["stoa:rooms", "credits"]) {
    const other = await tokenFor(app, scope);
    const asGuest = await ok(await call(app, v1("/" + id + "/beat"), { bearer: other.bearer, guest: ann.guestToken, data: { lease: ann.lease, epoch: 0 } }));
    assert.deepEqual([asGuest.me.uid, "linkOn" in asGuest], [ann.me.uid, false], scope);
  }
  // Leaving answers 204 with nothing in it, on both paths.
  for (const [path, who, lease] of [[v1("/" + id + "/leave"), { guest: ann.guestToken }, ann.lease], [browser("/" + id + "/leave"), { cookie }, tom.lease]]) {
    const left = await call(app, path, { ...who, data: { lease } });
    assert.deepEqual([left.status, await left.text()], [204, ""], path);
  }
  await refused(await call(app, browser("/" + id + "/beat"), { cookie, data: { lease: tom.lease, epoch: 0 } }), 410, "lost");
  // Join's own refusals keep their codes.
  await refused(await call(app, browser("/join"), { data: { token: "x".repeat(32), name: "Bo" } }), 403, "link_off");
  await refused(await call(app, browser("/join"), { data: { token, name: " " } }), 422, "name");
});

test("a guest asks for the voice AI with the cookie or X-Stoa-Guest, and the owner says not now under /api/v1", async (t) => {
  const app = await start(t);
  const { owner, id, token } = await openRoom(app);
  const tom = await ok(await call(app, browser("/join"), { data: { token, name: "Tom" } }), 201);
  const ann = await ok(await call(app, v1("/join"), { data: { token, name: "Ann" } }), 201);
  const cookie = "stoa_guest=" + tom.guestToken;
  const ask = (path, uid, who, asks) => call(app, path("/" + id + "/people/" + uid), { method: "PUT", ...who, data: { asks } });
  assert.deepEqual(await ok(await ask(browser, tom.me.uid, { cookie }, true)), { asks: true, hears: null });
  assert.deepEqual(await ok(await ask(v1, ann.me.uid, { guest: ann.guestToken }, true)), { asks: true, hears: null });
  assert.deepEqual(await ok(await ask(v1, tom.me.uid, { bearer: owner.bearer }, false)), { asks: false, hears: null });
  await refused(await ask(v1, ann.me.uid, { bearer: owner.bearer }, true), 403, "owner");
  await refused(await ask(browser, ann.me.uid, { cookie }, false), 403, "owner");
  await refused(await ask(v1, ann.me.uid, { guest: ann.guestToken }, "yes"), 422, "bad_request");
  // The browser's path reads only the cookie, and v1 only the header; without either, a guest is asked to join.
  await refused(await ask(browser, ann.me.uid, { guest: ann.guestToken }, false), 401, "guest");
  await refused(await ask(v1, tom.me.uid, { cookie }, false), 401, "guest");
  await refused(await ask(v1, tom.me.uid, {}, false), 401, "guest");
  // A browser request from another site is refused.
  const across = await call(app, browser("/" + id + "/people/" + tom.me.uid), { method: "PUT", cookie, data: { asks: true }, headers: { Origin: "https://evil.example" } });
  assert.equal(across.status, 403);
});

test("over https the guest cookie is __Host-stoa_guest and Secure", async (t) => {
  const app = await start(t, { site: "https://agora.build", withIdp: false });
  const { id, link } = await app.service.create(app.fake.accountId());
  const joined = await call(app, browser("/join"), { data: { token: linkToken(link), name: "Tom" } });
  const tom = await ok(joined, 201);
  assert.deepEqual(joined.headers.getSetCookie(), ["__Host-stoa_guest=" + tom.guestToken + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200; Secure"]);
  assert.equal((await call(app, browser("/" + id + "/beat"), { cookie: "__Host-stoa_guest=" + tom.guestToken, data: { lease: tom.lease, epoch: 0 } })).status, 200);
  await refused(await call(app, browser("/" + id + "/beat"), { cookie: "stoa_guest=" + tom.guestToken, data: { lease: tom.lease, epoch: 0 } }), 401, "guest");
});

test("joining is limited to 20 tries in 10 minutes per client address and per link", async (t) => {
  const app = await start(t, { server: { trustProxy: "1" } });
  const { token } = await openRoom(app);
  const from = (address, data) => call(app, v1("/join"), { data, headers: { "X-Forwarded-For": address } });
  // One address: its 21st try is refused, whatever link it names; another address still gets through.
  for (let n = 0; n < 20; n++) await refused(await from("203.0.113.1", { token: "x".repeat(32), name: "Bo" }), 403, "link_off");
  await refused(await from("203.0.113.1", { token, name: "Bo" }), 429, "too_many_tries");
  assert.equal((await from("203.0.113.2", { token, name: "Bo" })).status, 201);
  // One link: its 21st try is refused from any address; other links from the same address still answer.
  for (let n = 1; n < 20; n++) await refused(await from("198.51.100." + n, { token, name: "" }), 422, "name");
  await refused(await from("198.51.100.200", { token, name: "Ann" }), 429, "too_many_tries");
  await refused(await from("198.51.100.200", { token: "y".repeat(32), name: "Ann" }), 403, "link_off");
  // The browser's path shares the same limits.
  await refused(await call(app, browser("/join"), { data: { token, name: "Ann" }, headers: { "X-Forwarded-For": "192.0.2.9" } }), 429, "too_many_tries");
});

test("a guest's beats and leaves are limited to 30 a minute per guest token and 240 a minute per client address", async (t) => {
  const app = await start(t, { server: { trustProxy: "1" } });
  const { id, token } = await openRoom(app);
  const as = (address, path, guest, data) => call(app, path, { guest, data, headers: { "X-Forwarded-For": address } });
  const tom = await ok(await as("203.0.113.1", v1("/join"), undefined, { token, name: "Tom" }), 201);
  const ann = await ok(await as("203.0.113.1", v1("/join"), undefined, { token, name: "Ann" }), 201);
  // One guest token: beats and leaves share its minute, on either path, from any address.
  for (let n = 0; n < 29; n++) await ok(await as("198.51.100." + n, v1("/" + id + "/beat"), tom.guestToken, { lease: tom.lease, epoch: 0 }));
  await ok(await call(app, browser("/" + id + "/beat"), { cookie: "stoa_guest=" + tom.guestToken, data: { lease: tom.lease, epoch: 0 } }));
  await refused(await as("198.51.100.99", v1("/" + id + "/beat"), tom.guestToken, { lease: tom.lease, epoch: 0 }), 429, "too_many_tries");
  await refused(await as("198.51.100.99", v1("/" + id + "/leave"), tom.guestToken, { lease: tom.lease }), 429, "too_many_tries");
  await ok(await as("198.51.100.99", v1("/" + id + "/beat"), ann.guestToken, { lease: ann.lease, epoch: 0 }));
  // One address: its 241st guest request is refused, whatever guest token it sends.
  for (let n = 0; n < 240; n++) await refused(await as("192.0.2.1", v1("/" + id + "/beat"), "unknown-" + n, { lease: "x", epoch: 0 }), 410, "lost");
  await refused(await as("192.0.2.1", v1("/" + id + "/beat"), ann.guestToken, { lease: ann.lease, epoch: 0 }), 429, "too_many_tries");
  await ok(await as("192.0.2.2", v1("/" + id + "/beat"), ann.guestToken, { lease: ann.lease, epoch: 0 }));
});

test("the owner's requests are limited to 60 a minute per account", async (t) => {
  const app = await start(t);
  // Making the room and entering it were the first two.
  const { owner, id, entry } = await openRoom(app);
  const ask = () => call(app, v1("/" + id + "/voice"), { bearer: owner.bearer, data: { hears: entry.me.uid } });
  for (let n = 2; n < 60; n++) await ok(await ask());
  await refused(await ask(), 429, "too_many_tries");
  // Another account has its own minute.
  const other = await tokenFor(app);
  assert.equal((await call(app, v1(""), { bearer: other.bearer, data: {} })).status, 201);
});

test("a browser join from another site is refused", async (t) => {
  const app = await start(t);
  const { token } = await openRoom(app);
  for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }]) {
    const response = await call(app, browser("/join"), { data: { token, name: "Eve" }, headers });
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.deepEqual(response.headers.getSetCookie(), []);
  }
});

test("the join page is served at /stoa/j/<token> with no referrer, and never logs the token", async (t) => {
  const app = await start(t);
  const { token } = await openRoom(app);
  for (const method of ["GET", "HEAD"]) {
    const page = await call(app, "/stoa/j/" + token, { method });
    assert.equal(page.status, 200, method);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    if (method === "GET") {
      const html = await page.text();
      assert.match(html, /<h1[^>]*>Join a discussion<\/h1>/);
      assert.match(html, /<script type="module" src="\/stoa-join\.js"><\/script>/);
      assert.match(html, /class="site-header"/);
      assert.match(html, /class="site-footer"/);
    }
  }
  const script = await call(app, "/stoa-join.js", { method: "GET" });
  assert.deepEqual([script.status, script.headers.get("content-type")], [200, "text/javascript; charset=utf-8"]);
  for (const path of ["/stoa/j/short", "/stoa/j/", "/stoa/j/" + token + "x", "/stoa/j/" + token + "/", "/stoa/j/" + token.slice(1) + "+", "/stoa-join.html"]) assert.equal((await call(app, path, { method: "GET" })).status, 404, path);
  assert.equal(app.logs.some((line) => line.includes(token)), false);
});

test("DISCUSSIONS_PER_DAY is a whole number from 1 to 1000, else 10 with one line naming the setting", () => {
  for (const [value, count] of [["1", 1], ["100", 100], ["1000", 1000]]) {
    const logs = [];
    assert.equal(discussionsPerDay(value, (line) => logs.push(line)), count, value);
    assert.deepEqual(logs, [], value);
  }
  for (const value of [undefined, ""]) {
    const logs = [];
    assert.equal(discussionsPerDay(value, (line) => logs.push(line)), 10, String(value));
    assert.deepEqual(logs, [], String(value));
  }
  // The same line for every wrong value, so none is echoed.
  const lines = new Set();
  for (const value of ["0", "1001", "-5", "2.5", "1e2", " 10", "ten", "10000"]) {
    const logs = [];
    assert.equal(discussionsPerDay(value, (line) => logs.push(line)), 10, value);
    assert.equal(logs.length, 1, value);
    lines.add(logs[0]);
  }
  assert.equal(lines.size, 1);
  assert.match([...lines][0], /^DISCUSSIONS_PER_DAY /);
});

test("without a service given, the server makes one with AGORA_APP_ID and AGORA_APP_CERTIFICATE, its site, channel secret and DISCUSSIONS_PER_DAY", async (t) => {
  const names = ["DISCUSSIONS_PER_DAY", "AGORA_APP_ID", "AGORA_APP_CERTIFICATE"];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const name of names) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
  Object.assign(process.env, { DISCUSSIONS_PER_DAY: "1", AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: certificate });
  const app = await start(t, { own: true });
  const { owner, id, made, entry } = await openRoom(app);
  assert.match(made.link, /^http:\/\/localhost:3080\/stoa\/j\//);
  assert.equal(entry.channel, channelFor(secret, id, 0));
  assert.equal(entry.appId, appId);
  assert.equal(verifyTokenSignature(entry.me.token, certificate), true);
  await ok(await call(app, v1("/" + id + "/end"), { bearer: owner.bearer }));
  // The service's own 429 keeps its code.
  await refused(await call(app, v1(""), { bearer: owner.bearer, data: {} }), 429, "daily_limit");
  process.env.DISCUSSIONS_PER_DAY = "0";
  const wrong = await start(t, { own: true });
  assert.equal(wrong.logs.filter((line) => line.includes("DISCUSSIONS_PER_DAY")).length, 1);
});

test("the room sweep runs every 15 seconds, a failed one is dropped, and it stops when the server closes", async (t) => {
  let sweeps = 0;
  const discussions = { async sweep() { sweeps += 1; throw new Error("the store was away"); } };
  const started = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const app = await start(t, { discussions });
  const every15 = started.mock.calls.filter((made) => made.arguments[1] === 15000);
  const sweepers = [];
  for (const made of every15) {
    const before = sweeps;
    made.arguments[0]();
    if (sweeps > before) sweepers.push(made.result);
  }
  assert.equal(sweepers.length, 1);
  await new Promise((done) => setImmediate(done));
  await close(app.instance);
  assert.ok(cleared.mock.calls.some((call) => call.arguments[0] === sweepers[0]));
});
