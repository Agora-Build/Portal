// Drives a real headless Chromium through a discussion room's guests' page (docs/design.md §3.17) at a desktop
// (1280×800) and two mobile (390×844, 375×812) viewports. Not part of `npm test`, and no dependency of this package,
// like scripts/browser-smoke-integrations.mjs: point it at an existing playwright-core install and Chromium binary.
//
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core CHROMIUM_PATH=/path/to/chrome \
//     node scripts/browser-smoke-discussions.mjs
//
// The Portal runs in this process with its room service over a temporary store and a Console connection that always
// has the certificate, and a stand-in auth.agora.build, so script.js's quiet sign-in check is set up as in production.
// The owner and the other guests act through the service. The browser gets a stub AgoraRTC for /assets/agora-rtc.js
// that records joins, subscriptions and publishing, and lets this script fire user-published, user-left and
// stream-message, or fail the next join. The page's clock is Playwright's, so a beat comes when this script moves it on.
//
// At each viewport it checks: Referrer-Policy and no quiet sign-in trip; the name form, Open in Astation, Get Astation
// hidden; joining with the keyboard; the people (owner and guests); the microphone starting off, then on, and the
// status with it; the owner's video subscribed and a guest's not, the owner's screen shown (and a note before); Play
// call audio when autoplay is blocked; who is talking, from volume levels; written words with their speaker, and none
// starting with "["; whom the voice AI hears, asking for it, Cancel, the owner's Not Now, being chosen while asking,
// the voice AI restarting with its turns counted anew, and Done; a late speaker heard after one beat at once; a second tab losing the first ("Join again");
// somebody else taken out moving the call to the new channel; a failed call join; taken out; ended; no Signaling SDK; without the SDK still the people and a
// status; a full room; a link turned off; no horizontal overflow; no console errors; and the link's token in no other
// address and no server log line. With SCREENSHOT_DIR set, it saves the joined page at each viewport there.
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { createAppServer } from "./serve.mjs";
import { createStore } from "./store.mjs";
import { createModelClient, modelConfig } from "./models.mjs";
import { agoraConfig, createAgoraCalls } from "./calls.mjs";
import { createSignaling, signalingConfig } from "./spaces/signaling.mjs";
import { createIdp } from "./idp.mjs";
import { channelFor } from "./discussions/model.mjs";
import { createDiscussions } from "./discussions/service.mjs";
import { createFakeIdp } from "../tests/helpers/fake-idp.mjs";

const { PLAYWRIGHT_CORE: playwrightPath, CHROMIUM_PATH: chromiumPath, SCREENSHOT_DIR: screenshotDir } = process.env;
if (!playwrightPath || !chromiumPath) {
  console.error("Set PLAYWRIGHT_CORE (a playwright-core directory) and CHROMIUM_PATH (a Chromium or Chrome binary).");
  process.exit(2);
}
// playwright-core is CommonJS; require resolves a package directory as well as a file.
const { chromium } = createRequire(import.meta.url)(isAbsolute(playwrightPath) ? playwrightPath : resolve(playwrightPath));
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

const failures = [];
const check = (ok, message) => {
  console.log((ok ? "ok      " : "FAILED  ") + message);
  if (!ok) failures.push(message);
  return ok;
};
async function step(label, run) {
  try { await run(); }
  catch (error) { check(false, label + ": " + String(error?.message || error).split("\n")[0]); }
}
const until = async (test, label, timeout = 8000) => { const end = Date.now() + timeout; while (!(await test())) { if (Date.now() > end) throw new Error("timed out waiting for " + label); await new Promise((done) => setTimeout(done, 100)); } };

// The Portal, with the room service over a temporary store.
const root = new URL("../", import.meta.url).pathname;
const directory = await mkdtemp(resolve(tmpdir(), "discussions-smoke-"));
const secret = "s".repeat(32), appId = "a".repeat(32), certificate = "c".repeat(32), siteUrl = "http://localhost:3080";
const env = { AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: "b".repeat(32), SPACES_SIGNALING_SECRET: secret };
const store = createStore(resolve(root, "data/people.json"), resolve(directory, "state.json"), { log: () => {} });
const connections = { config: {}, async certificate(userId, projectId) { return { projectId, appId, certificate }; } };
const discussions = createDiscussions({ store, connections, secret, siteUrl });
const fake = await createFakeIdp({ issuer: "https://auth.example", clientId: "portal", clientSecret: "portal-discussions-smoke-secret-".padEnd(48, "x") });
const logs = [];
const server = createAppServer(root, {
  monitor: false, store, siteUrl, billingClients: null, integrations: null, connections, discussions, channelSecret: secret, trustProxy: "1", log: (line) => logs.push(line),
  idp: createIdp({ issuer: "https://auth.example", clientId: "portal", clientSecret: "portal-discussions-smoke-secret-".padEnd(48, "x"), siteUrl, request: fake.request }),
  models: createModelClient(modelConfig({})), calls: createAgoraCalls(agoraConfig(env)), signaling: createSignaling(signalingConfig(env))
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = "http://127.0.0.1:" + server.address().port;
const tokenOf = (link) => link.slice(link.lastIndexOf("/") + 1);
const tokens = new Set();
const pagePath = (token) => { tokens.add(token); return origin + "/stoa/j/" + token; };
console.log("        Portal " + origin);

// A stub AgoraRTC: it records what the page asks of it and lets this script play the other people in the call.
const STUB_RTC = `(() => {
  const record = { joins: [], subscribed: [], published: [], microphones: 0, plays: [], volume: false };
  let current = null;
  const track = (kind, uid) => ({ kind, enabled: true, async setEnabled(value) { this.enabled = value; }, close() {}, stop() {}, on() {},
    play(element, options) { record.plays.push([uid, kind, options?.fit || null]); if (element) { const video = document.createElement("div"); video.className = "stub-video"; element.append(video); } } });
  window.AgoraRTC = {
    checkSystemRequirements: () => true, setLogLevel() {},
    createClient() {
      const listeners = {};
      const client = { remoteUsers: [], connectionState: "DISCONNECTED",
        on(type, listener) { listeners[type] = listener; }, removeAllListeners() { for (const key of Object.keys(listeners)) delete listeners[key]; },
        emit(type, ...args) { listeners[type]?.(...args); },
        async join(appId, channel, token, uid) { if (window.__rtc.failJoin) { window.__rtc.failJoin = false; throw new Error("join refused"); } record.joins.push({ appId, channel, uid }); client.connectionState = "CONNECTED"; current = client; },
        async leave() { client.connectionState = "DISCONNECTED"; if (current === client) current = null; },
        async publish(tracks) { for (const one of [].concat(tracks)) record.published.push(one.kind); },
        async subscribe(user, media) { record.subscribed.push([user.uid, media]); user[media + "Track"] = track(media, user.uid); },
        async renewToken() {}, enableAudioVolumeIndicator() { record.volume = true; } };
      return client;
    },
    async createMicrophoneAudioTrack() { record.microphones += 1; return track("audio", "me"); },
    async createCameraVideoTrack() { return track("video", "me"); }
  };
  window.__rtc = {
    record,
    publish(uid, media) {
      if (!current) return false;
      let user = current.remoteUsers.find((each) => each.uid === uid);
      if (!user) { user = { uid, hasAudio: false, hasVideo: false }; current.remoteUsers.push(user); current.emit("user-joined", user); }
      user[media === "audio" ? "hasAudio" : "hasVideo"] = true;
      current.emit("user-published", user, media);
      return true;
    },
    leave(uid) { if (!current) return false; current.remoteUsers = current.remoteUsers.filter((each) => each.uid !== uid); current.emit("user-left", { uid }); return true; },
    message(uid, text) { if (!current) return false; current.emit("stream-message", uid, new TextEncoder().encode(text)); return true; },
    volume(levels) { if (!current) return false; current.emit("volume-indicator", levels); return true; },
    blockAutoplay() { window.AgoraRTC.onAutoplayFailed?.(); }
  };
})();`;

// A voice AI's message as Agora sends it: Base64 of the JSON, in two "id|part|total|data" parts.
let messageId = 0;
const voiceParts = (body) => {
  const data = Buffer.from(JSON.stringify(body)).toString("base64"), half = Math.ceil(data.length / 2), id = "m" + (messageId += 1);
  return [id + "|1|2|" + data.slice(0, half), id + "|2|2|" + data.slice(half)];
};

// Keeps a lease alive from this process, as the owner's Astation or another guest's page would.
function keep(id, who, entry) {
  let lease = entry.lease, epoch = entry.epoch;
  const timer = setInterval(() => discussions.beat(id, who, { lease, epoch }).then((next) => { epoch = next.epoch; }).catch(() => {}), 15000);
  return () => clearInterval(timer);
}

// A context with its own client address (the join limits are per address), reaching only this Portal. Without the
// SDK, /assets/agora-rtc.js fails to load.
async function newContext(browser, viewport, address, { sdk = true } = {}) {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, isMobile: viewport.mobile, hasTouch: viewport.mobile, extraHTTPHeaders: { "X-Forwarded-For": address } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/assets/agora-rtc.js") return sdk ? route.fulfill({ contentType: "text/javascript", body: STUB_RTC }) : route.abort();
    return route.continue();
  });
  await context.clock.install();
  return context;
}
// Console errors, the page's own requests, and what carried a link's token.
function watch(page, expected) {
  const errors = [], requests = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const at = message.location()?.url || "";
    // Refused third-party loads (fonts) are this context's doing, not the page's.
    if (/^Failed to load resource/.test(message.text()) && at && new URL(at).origin !== origin) return;
    if (/^Failed to load resource/.test(message.text()) && expected.some((pattern) => pattern.test(at + " " + message.text()))) return;
    errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error.message || error)));
  page.on("request", (request) => requests.push({ url: request.url(), referer: request.headers().referer || "", document: request.resourceType() === "document" }));
  return { errors, requests };
}
// The refusals the page is shown on purpose: a beat after a second tab, being taken out and the end; a full room; a
// link turned off.
const REFUSALS = [/\/api\/stoa\/discussions\/[0-9a-f-]{36}\/beat .*status of 410/, /\/api\/stoa\/discussions\/join .*status of (403|409)/];

const record = (page) => page.evaluate(() => window.__rtc.record);
const subscribed = async (page, uid, media) => (await record(page)).subscribed.some(([who, kind]) => who === uid && kind === media);
const statusOf = (page) => page.locator("#discussion-status").textContent();
const overflowCheck = async (page, tag, when) => {
  const [width, inner] = await page.evaluate(() => [document.scrollingElement.scrollWidth, innerWidth]);
  check(width <= inner, tag + "no horizontal overflow " + when + " (" + width + " ≤ " + inner + ")");
};
async function tabTo(page, locator, limit = 60) {
  for (let presses = 0; presses < limit; presses += 1) {
    await page.keyboard.press("Tab");
    if (await locator.evaluate((node) => node === document.activeElement).catch(() => false)) return true;
  }
  return false;
}
const focusShows = (page) => page.evaluate(() => { const style = getComputedStyle(document.activeElement); return (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none"; });
const focusedId = (page) => page.evaluate(() => document.activeElement?.id || "");
const roomOf = async (id) => (await store.snapshot()).discussions.find((room) => room.id === id);
async function joinAs(page, name) {
  await page.locator("#discussion-name").fill(name);
  await page.getByRole("button", { name: "Join", exact: true }).click();
}

const VIEWPORTS = [{ name: "desktop", width: 1280, height: 800, mobile: false }, { name: "mobile 390", width: 390, height: 844, mobile: true }, { name: "mobile 375", width: 375, height: 812, mobile: true }];

async function flow(browser, viewport, index) {
  const tag = viewport.name + ": ";
  const ownerId = "ab" + String(index + 1).padStart(26, "0");
  await store.signIn({ sub: ownerId, name: "Lee" });
  const made = await discussions.create(ownerId, { projectId: "p1" }), id = made.id;
  let link = tokenOf(made.link);
  const owner = await discussions.enter(ownerId, id);
  // The owner's Astation names the owner's device first.
  await discussions.voice(ownerId, id, { hears: owner.me.uid });
  const tom = await discussions.join({ token: link, name: "Tom" });
  const ownerUid = owner.me.uid, voice = owner.voice, tomUid = tom.entry.me.uid;
  // A uid that is neither a person's nor the room's voice uid.
  const stranger = [1, 2, 3, 4].find((uid) => ![voice, ownerUid, tomUid].includes(uid));
  const stops = [keep(id, { ownerId }, owner), keep(id, { guestToken: tom.guestToken }, tom.entry)];
  const context = await newContext(browser, viewport, "10.0.0." + (index + 1));
  const page = await context.newPage();
  const seen = watch(page, REFUSALS);
  try {
    await step(tag + "the page before joining", async () => {
      const response = await page.goto(pagePath(link));
      check(response.headers()["referrer-policy"] === "no-referrer", tag + "the page is served with Referrer-Policy: no-referrer");
      check(await page.locator("h1").textContent() === "Join a discussion", tag + "the title is \"Join a discussion\"");
      check(await page.getByRole("textbox", { name: "Your name" }).isVisible() && await page.getByRole("button", { name: "Join", exact: true }).isVisible(), tag + "the name form shows, with Join");
      check(await page.getByRole("link", { name: "Open in Astation" }).getAttribute("href") === "astation://stoa/j/" + link, tag + "Open in Astation is astation://stoa/j/<token>");
      check(await page.locator("#discussion-get").isHidden(), tag + "Get Astation is hidden while it has no address");
      check(await page.locator("#discussion-hears").textContent() === "The voice AI hears one person at a time. You can ask to talk to it.", tag + "the form says \"The voice AI hears one person at a time. You can ask to talk to it.\"");
      await page.waitForLoadState("networkidle");
      check(new URL(page.url()).pathname === "/stoa/j/" + link && !seen.requests.some((request) => new URL(request.url).pathname.startsWith("/auth/")), tag + "the quiet sign-in check doesn't take the guest away");
      await overflowCheck(page, tag, "before joining");
    });

    await step(tag + "joining with the keyboard", async () => {
      check(await tabTo(page, page.locator("#discussion-name")) && await focusShows(page), tag + "Tab reaches the name field, with visible focus");
      await page.keyboard.type("Ada");
      check(await tabTo(page, page.getByRole("button", { name: "Join", exact: true }), 3) && await focusShows(page), tag + "Tab reaches Join, with visible focus");
      await page.keyboard.press("Enter");
      await page.locator("#discussion-room").waitFor({ state: "visible", timeout: 5000 });
      check(await page.locator("h1").textContent() === "Join Lee's discussion", tag + "the title names the owner");
      const hears = page.locator("#discussion-words-note");
      check(await hears.isVisible() && await hears.textContent() === "The voice AI hears Lee.", tag + "under the words' heading it says \"The voice AI hears Lee.\"");
      check(await page.locator("#discussion-form").isHidden() && await page.locator("#discussion-apps").isHidden(), tag + "the form and the app links go once joined");
      await page.locator("#discussion-mic[aria-disabled=\"false\"]").waitFor({ timeout: 5000 });
      const ada = (await roomOf(id)).people.find((row) => row.name === "Ada");
      const { joins, microphones, published } = await record(page);
      check(joins.length === 1 && joins[0].appId === appId && joins[0].channel === channelFor(secret, id, 0) && joins[0].uid === ada.uid, tag + "the call joins the room's channel with the guest's own uid");
      check(await page.locator("#discussion-mic").textContent() === "Microphone off" && microphones === 0 && published.length === 0, tag + "the microphone starts off and nothing is published");
      const moved = await until(async () => await focusedId(page) === "discussion-mic", "focus on the microphone", 3000).then(() => true, () => false);
      check(moved && await focusShows(page), tag + "focus moves from Join to the microphone, visibly");
      await page.keyboard.press("Tab");
      check(await focusedId(page) === "discussion-leave" && await focusShows(page), tag + "Tab reaches Leave, with visible focus");
      await page.keyboard.press("Shift+Tab");
      const names = await page.locator("#discussion-people li > span:first-child").allTextContents();
      check(JSON.stringify(names) === JSON.stringify(["Lee", "Tom", "Ada (you)"]) && await page.locator("#discussion-people li").first().getByText("Owner").isVisible(), tag + "the people: the owner (marked), the other guest and you (" + names.join(", ") + ")");
    });

    await step(tag + "what is subscribed", async () => {
      const note = page.locator("#discussion-screen-note");
      check(await note.isVisible() && await note.textContent() === "Lee isn't sharing a screen or camera.", tag + "before the owner shares, the screen area says \"Lee isn't sharing a screen or camera.\"");
      await page.evaluate(([ownerUid, tomUid, voice, stranger]) => { for (const [uid, media] of [[ownerUid, "video"], [ownerUid, "audio"], [tomUid, "video"], [tomUid, "audio"], [voice, "audio"], [stranger, "audio"]]) window.__rtc.publish(uid, media); }, [ownerUid, tomUid, voice, stranger]);
      await until(async () => await subscribed(page, ownerUid, "video") && await subscribed(page, voice, "audio"), "the subscriptions");
      check(await subscribed(page, ownerUid, "video"), tag + "the owner's video (the shared screen) is subscribed");
      check(!await subscribed(page, tomUid, "video"), tag + "a guest's video is not subscribed");
      check(await subscribed(page, ownerUid, "audio") && await subscribed(page, tomUid, "audio") && await subscribed(page, voice, "audio"), tag + "audio from the owner, the guest and the room's voice AI is subscribed");
      check(!await subscribed(page, stranger, "audio"), tag + "audio from any other uid is not subscribed");
      await page.locator("#discussion-screens").waitFor({ state: "visible", timeout: 3000 });
      check(await page.locator("#discussion-screens .discussion-screen .stub-video").count() === 1 && (await record(page)).plays.some(([uid, kind, fit]) => uid === ownerUid && kind === "video" && fit === "contain"), tag + "the owner's screen plays in the page, fitted whole");
      check(await note.isHidden(), tag + "and the note goes");
    });

    await step(tag + "blocked autoplay", async () => {
      const audioPlays = async () => (await record(page)).plays.filter(([, kind]) => kind === "audio").length;
      const before = await audioPlays();
      await page.evaluate(() => window.__rtc.blockAutoplay());
      const button = page.getByRole("button", { name: "Play call audio" });
      await button.waitFor({ state: "visible", timeout: 3000 });
      check(true, tag + "when the browser blocks the call's audio, Play call audio shows");
      await button.click();
      await until(async () => await button.isHidden(), "Play call audio hidden");
      check(await audioPlays() > before, tag + "a click plays the call's audio and the button goes");
    });

    await step(tag + "who is talking", async () => {
      const me = (await record(page)).joins.at(-1).uid;
      const talking = () => page.locator("#discussion-people li").evaluateAll((items) => items.filter((item) => item.querySelector(".discussion-talking")?.textContent === "talking").map((item) => item.firstChild.textContent));
      check((await record(page)).volume, tag + "the call asks Agora for volume levels");
      await page.evaluate((levels) => window.__rtc.volume(levels), [{ uid: ownerUid, level: 40 }, { uid: me, level: 30 }, { uid: tomUid, level: 2 }]);
      await until(async () => (await talking()).length === 2, "two people talking");
      check(JSON.stringify(await talking()) === JSON.stringify(["Lee", "Ada (you)"]) && await page.locator("#discussion-people .discussion-talking").first().isVisible(), tag + "the owner and you show \"talking\" with its dot; a quiet guest doesn't");
      check(await page.locator("#discussion-people").evaluate((list) => !list.closest("[aria-live], [role=log], [role=status]")), tag + "the people list is outside any live region");
      await page.evaluate((levels) => window.__rtc.volume(levels), [{ uid: tomUid, level: 50 }, { uid: me, level: 1 }]);
      await until(async () => JSON.stringify(await talking()) === JSON.stringify(["Tom"]), "only Tom talking");
      check(true, tag + "the next event moves the marks: only Tom shows talking");
    });

    await step(tag + "written words", async () => {
      const send = (uid, body) => page.evaluate(([uid, parts]) => { for (const part of parts) window.__rtc.message(uid, part); }, [uid, voiceParts(body)]);
      await send(voice, { object: "user.transcription", text: "Shall we start", turn_id: 1 });
      await send(voice, { object: "user.transcription", text: "Shall we start with the parser?", turn_id: 1 });
      await send(voice, { object: "user.transcription", text: "[Lee is thinking]", turn_id: 2 });
      await send(tomUid, { object: "user.transcription", text: "Not from the voice uid", turn_id: 3 });
      await send(ownerUid, { object: "assistant.transcription", text: "Nor this", turn_id: 3 });
      await send(voice, { object: "assistant.transcription", text: "Sure, the parser first.", turn_id: 1 });
      await until(async () => await page.locator("#discussion-words li").count() === 2, "two lines");
      const lines = await page.locator("#discussion-words li").evaluateAll((items) => items.map((item) => [item.querySelector("strong").textContent, item.lastChild.textContent]));
      check(JSON.stringify(lines) === JSON.stringify([["Lee", "Shall we start with the parser?"], ["Voice AI", "Sure, the parser first."]]), tag + "a line shows with its speaker and replaces its turn's words; a \"[\" line and words from any other uid don't show (" + JSON.stringify(lines) + ")");
      await overflowCheck(page, tag, "with the screen and the words");
      if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, "discussion-" + viewport.name.replace(" ", "-") + ".png"), fullPage: true });
    });

    await step(tag + "a late speaker", async () => {
      const ann = await discussions.join({ token: link, name: "Ann" });
      stops.push(keep(id, { guestToken: ann.guestToken }, ann.entry));
      await page.evaluate((uid) => window.__rtc.publish(uid, "audio"), ann.entry.me.uid);
      await until(() => subscribed(page, ann.entry.me.uid, "audio"), "Ann's audio", 5000);
      check(true, tag + "somebody who publishes before a beat names them is heard after one beat at once");
      check((await page.locator("#discussion-people li > span:first-child").allTextContents()).includes("Ann"), tag + "and is listed");
    });

    await step(tag + "the microphone", async () => {
      await page.keyboard.press("Enter");
      await until(async () => await page.locator("#discussion-mic").textContent() === "Microphone on", "Microphone on");
      const { microphones, published } = await record(page);
      check(microphones === 1 && published.includes("audio"), tag + "Enter on the microphone turns it on and publishes it");
      check(await statusOf(page) === "You're in.", tag + "the status no longer says the microphone is off");
    });

    await step(tag + "asking to talk to the voice AI", async () => {
      const me = (await record(page)).joins.at(-1).uid;
      const button = page.locator("#discussion-ask"), said = page.locator("#discussion-ask-note"), hears = page.locator("#discussion-words-note");
      const row = async () => (await roomOf(id)).people.find((each) => each.uid === me);
      const beats = () => seen.requests.filter((request) => new URL(request.url).pathname.endsWith("/beat")).length;
      const asked = async (label) => { await button.click(); await until(async () => await said.textContent() === "Asked. Lee decides.", label); };
      check(await button.isVisible() && await button.textContent() === "Ask to Talk to the Voice AI", tag + "the button says \"Ask to Talk to the Voice AI\"");
      await asked("the asked note");
      check(await button.textContent() === "Cancel" && (await row()).asks === true, tag + "asking: \"Asked. Lee decides.\" with Cancel, and the row asks");
      const before = beats();
      await page.clock.fastForward(5000);
      await until(async () => beats() > before, "a beat within 5 seconds", 3000);
      check(true, tag + "while asking, the page beats within 5 seconds");
      await button.click();
      await until(async () => await button.textContent() === "Ask to Talk to the Voice AI" && await said.textContent() === "", "cancelled");
      check(!("asks" in await row()), tag + "Cancel takes the ask back, with no note");
      await asked("asked again");
      await discussions.setAsks(id, { ownerId }, me, { asks: false });
      await page.clock.fastForward(5000);
      await until(async () => await said.textContent() === "Lee said not now.", "the not-now note");
      check(await button.textContent() === "Ask to Talk to the Voice AI", tag + "the owner's Not Now: \"Lee said not now.\" and the button is back");
      // Later the owner gives the voice AI to this guest without a new ask: the "not now" is over.
      await discussions.voice(ownerId, id, { hears: me });
      await page.clock.fastForward(20000);
      await until(async () => await hears.textContent() === "The voice AI hears you. So do the others.", "hears you after a not now");
      check(await button.textContent() === "Done" && await said.textContent() === "", tag + "given the voice AI after a Not Now: \"The voice AI hears you. So do the others.\" with Done, and the \"not now\" note goes");
      await discussions.voice(ownerId, id, { hears: ownerUid });
      await page.clock.fastForward(20000);
      await until(async () => await hears.textContent() === "The voice AI hears Lee.", "back to Lee");
      await asked("asked a third time");
      await discussions.voice(ownerId, id, { hears: me });
      await page.clock.fastForward(5000);
      await until(async () => await hears.textContent() === "The voice AI hears you. So do the others.", "hears you");
      check(await button.textContent() === "Done" && await said.textContent() === "", tag + "chosen while asking: \"The voice AI hears you. So do the others.\" with Done, and no \"said not now\"");
      // The Station restarts the voice AI for its new person: it leaves the call and joins again, counting turns anew.
      const left = beats();
      await page.evaluate((uid) => window.__rtc.leave(uid), voice);
      await until(async () => beats() > left, "a beat when the voice AI leaves", 3000);
      check(true, tag + "the voice AI leaving the call brings a beat at once");
      await page.evaluate((uid) => window.__rtc.publish(uid, "audio"), voice);
      await until(() => subscribed(page, voice, "audio"), "the voice AI back");
      const say = (body) => page.evaluate(([uid, parts]) => { for (const part of parts) window.__rtc.message(uid, part); }, [voice, voiceParts(body)]);
      const lines = () => page.locator("#discussion-words li").evaluateAll((items) => items.map((item) => [item.querySelector("strong").textContent, item.lastChild.textContent]));
      await say({ object: "user.transcription", text: "Can you hear me?", turn_id: 1 });
      await say({ object: "user.transcription", text: "And the tests?", turn_id: 2 });
      await until(async () => (await lines()).length === 4, "four lines");
      const restarted = await lines();
      check(JSON.stringify(restarted[0]) === JSON.stringify(["Lee", "Shall we start with the parser?"]) && JSON.stringify(restarted.slice(2)) === JSON.stringify([["Ada", "Can you hear me?"], ["Ada", "And the tests?"]]), tag + "after the restart, turn 1 is a new line named for the guest it hears, and the owner's line stays (" + JSON.stringify(restarted) + ")");
      await button.click();
      await until(async () => await hears.textContent() === "The voice AI isn't here right now.", "nobody heard");
      check(await button.textContent() === "Ask to Talk to the Voice AI" && (await roomOf(id)).hears === null, tag + "Done: \"The voice AI isn't here right now.\", and it hears nobody");
      // The owner takes the voice AI back. Until the old voice AI leaves, it repeats its last words: no second copy, and
      // they keep the guest's name.
      await discussions.voice(ownerId, id, { hears: ownerUid });
      await page.clock.fastForward(20000);
      await until(async () => await hears.textContent() === "The voice AI hears Lee.", "back to Lee after Done");
      await say({ object: "user.transcription", text: "And the tests?", turn_id: 2 });
      await new Promise((done) => setTimeout(done, 300));
      check(JSON.stringify(await lines()) === JSON.stringify(restarted), tag + "the old voice AI's repeated words after the hand-over add no line and keep their speaker");
      // The new voice AI's leave and join weren't seen: its first turn, lower than the newest one, starts the new count.
      await say({ object: "user.transcription", text: "Back to me.", turn_id: 1 });
      await until(async () => (await lines()).length === 5, "a fifth line");
      const after = await lines();
      check(JSON.stringify(after.slice(0, 4)) === JSON.stringify(restarted) && JSON.stringify(after[4]) === JSON.stringify(["Lee", "Back to me."]), tag + "without a leave and join, a lower turn after the hand-over starts a new count: a new line for Lee (" + JSON.stringify(after) + ")");
      await overflowCheck(page, tag, "with the voice AI's button");
    });

    await step(tag + "a second tab of this browser", async () => {
      const second = await context.newPage();
      const other = watch(second, REFUSALS);
      await second.goto(pagePath(link));
      await joinAs(second, "Ada");
      await second.locator("#discussion-room").waitFor({ state: "visible", timeout: 5000 });
      await page.clock.fastForward(20000);
      await until(async () => await statusOf(page) === "The connection was lost.", "the lost status");
      check(await page.getByRole("button", { name: "Join again" }).isVisible() && await page.locator("#discussion-room").isHidden(), tag + "the first tab's beat is lost: \"The connection was lost.\" with Join again");
      check(!other.errors.length, tag + "no console errors in the second tab" + (other.errors.length ? " (" + other.errors.join("; ") + ")" : ""));
      await second.close({ runBeforeUnload: true });
      await page.evaluate(() => { window.__rtc.failJoin = true; });
      const left = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/leave"), { timeout: 5000 });
      await page.getByRole("button", { name: "Join again" }).click();
      await until(async () => await page.evaluate(() => !window.__rtc.failJoin) && await statusOf(page) === "The connection was lost.", "the failed join's status");
      check((await left).status() === 204, tag + "a call that can't be joined: the page leaves its lease");
      check(await page.getByRole("button", { name: "Join again" }).isVisible() && await page.locator("#discussion-room").isHidden(), tag + "and shows \"The connection was lost.\" with Join again");
      await page.getByRole("button", { name: "Join again" }).click();
      await page.locator("#discussion-room").waitFor({ state: "visible", timeout: 5000 });
      await page.locator("#discussion-mic[aria-disabled=\"false\"]").waitFor({ timeout: 5000 });
      check((await page.locator("#discussion-people li > span:first-child").allTextContents()).some((text) => text.startsWith("Ada") && text.endsWith("(you)")), tag + "Join again joins with the same name");
    });

    await step(tag + "somebody else taken out", async () => {
      const joins = (await record(page)).joins.length;
      await page.getByRole("button", { name: /^Microphone/ }).click();
      await until(async () => await page.locator("#discussion-mic").textContent() === "Microphone on", "Microphone on");
      const ann = (await roomOf(id)).people.find((row) => row.name === "Ann");
      link = tokenOf((await discussions.takeOut(ownerId, id, ann.uid)).link);
      await page.clock.fastForward(20000);
      await until(async () => (await record(page)).joins.length === joins + 1, "the rejoin");
      check((await record(page)).joins.at(-1).channel === channelFor(secret, id, 1), tag + "a new epoch: the call leaves and joins the new channel");
      await until(async () => await page.locator("#discussion-mic").textContent() === "Microphone on", "the microphone kept on");
      check(await statusOf(page) === "You're in.", tag + "the microphone stays as it was, and the status with it");
    });

    await step(tag + "taken out, then ended", async () => {
      const me = (await record(page)).joins.at(-1).uid;
      link = tokenOf((await discussions.takeOut(ownerId, id, me)).link);
      await page.clock.fastForward(20000);
      await until(async () => await statusOf(page) === "You were taken out of this discussion.", "the taken_out status");
      check(await page.locator("#discussion-again").isHidden() && await page.locator("#discussion-room").isHidden(), tag + "taken out: \"You were taken out of this discussion.\", no Join again");
      await page.goto(pagePath(link));
      await joinAs(page, "Ada");
      await page.locator("#discussion-room").waitFor({ state: "visible", timeout: 5000 });
      await discussions.end(ownerId, id);
      await page.clock.fastForward(20000);
      await until(async () => await statusOf(page) === "This discussion has ended.", "the ended status");
      check(await page.locator("#discussion-again").isHidden() && await page.locator("#discussion-room").isHidden(), tag + "ended: \"This discussion has ended.\", no Join again");
    });

    await step(tag + "without the SDK, a full room and a link turned off", async () => {
      const next = await discussions.create(ownerId, { projectId: "p1" });
      const nextOwner = await discussions.enter(ownerId, next.id);
      stops.push(keep(next.id, { ownerId }, nextOwner));
      const token = tokenOf(next.link);
      const bare = await newContext(browser, viewport, "10.0.1." + (index + 1), { sdk: false });
      try {
        const lone = await bare.newPage();
        const quiet = watch(lone, [/\/assets\/agora-rtc\.js /]);
        await lone.goto(pagePath(token));
        await joinAs(lone, "Bo");
        await until(async () => await statusOf(lone) === "The call couldn't load in this browser, so you can't hear or speak here. You still see who is here.", "the no-call status");
        check(JSON.stringify(await lone.locator("#discussion-people li > span:first-child").allTextContents()) === JSON.stringify(["Lee", "Bo (you)"]), tag + "without the SDK the page still shows the people, with a status");
        check(!quiet.errors.length, tag + "no other console errors without the SDK" + (quiet.errors.length ? " (" + quiet.errors.join("; ") + ")" : ""));
      } finally { await bare.close(); }
      // Guests through the service until the room is full (Bo may have left as the context closed).
      for (;;) { try { await discussions.join({ token, name: "Guest" }); } catch (error) { if (error.details?.code === "full") break; throw error; } }
      await page.goto(pagePath(token));
      await joinAs(page, "Ada");
      await until(async () => await statusOf(page) === "This discussion is full.", "the full status");
      check(await page.locator("#discussion-form").isVisible(), tag + "a full room: \"This discussion is full.\", the form stays");
      await discussions.setLink(ownerId, next.id, { on: false });
      await page.getByRole("button", { name: "Join", exact: true }).click();
      await until(async () => await statusOf(page) === "This link isn't on. Ask for a new one.", "the link_off status");
      check(true, tag + "a link turned off: \"This link isn't on. Ask for a new one.\"");
      await overflowCheck(page, tag, "with a status");
      await discussions.end(ownerId, next.id);
    });

    check(!seen.requests.some((request) => new URL(request.url).pathname === "/assets/agora-rtm.js"), tag + "the Signaling SDK is never asked for");
    check(!seen.errors.length, tag + "no console errors" + (seen.errors.length ? " (" + seen.errors.join("; ") + ")" : ""));
    const carried = seen.requests.filter((request) => [...tokens].some((token) => (!request.document && request.url.includes(token)) || request.referer.includes(token)));
    check(!carried.length, tag + "no other request carries a link's token, in its address or as a referrer" + (carried.length ? " (" + carried.map((request) => new URL(request.url).pathname).join(", ") + ")" : ""));
  } finally {
    for (const stop of stops) stop();
    await context.close();
  }
}

let browser = null;
try {
  browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
  for (const [index, viewport] of VIEWPORTS.entries()) {
    console.log("-- " + viewport.name + " " + viewport.width + "×" + viewport.height);
    await step(viewport.name + ": set up", () => flow(browser, viewport, index));
  }
  check(![...tokens].some((token) => logs.some((line) => line.includes(token))), "no server log line carries a link's token");
} finally {
  await browser?.close();
  await new Promise((done) => { server.close(done); server.closeIdleConnections(); });
  await rm(directory, { recursive: true, force: true });
}

if (failures.length) {
  console.error(failures.length + " check(s) failed.");
  process.exit(1);
}
console.log("All discussion browser checks passed.");
