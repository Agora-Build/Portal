// The guests' page of a discussion room (docs/design.md §3.17): its markup, its copy, what it subscribes to, where its
// written words come from, its lease, and that every module it imports is served. scripts/browser-smoke-discussions.mjs
// drives it in a real browser.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createAppServer } from "../scripts/serve.mjs";
import { createModelClient, modelConfig } from "../scripts/models.mjs";
import { agoraConfig, createAgoraCalls } from "../scripts/calls.mjs";

const root = new URL("../", import.meta.url).pathname;
const read = (name) => readFile(resolve(root, name), "utf8");
const close = (instance) => new Promise((done) => { instance.close(done); instance.closeIdleConnections(); });
// The body of a function declared in the page's script, up to the next top-level function.
const body = (script, name) => script.slice(script.indexOf("function " + name + "("), script.indexOf("\nfunction ", script.indexOf("function " + name + "(") + 1));

test("the page has the name form, a polite status, the controls, and lists with accessible names", async () => {
  const html = await read("stoa-join.html");
  assert.match(html, /<h1 id="discussion-title">Join a discussion<\/h1>/);
  const form = html.match(/<form class="discussion-form" id="discussion-form">[\s\S]*?<\/form>/)?.[0] || "";
  assert.match(form, /<label for="discussion-name">Your name<\/label>/);
  assert.match(form, /<input id="discussion-name" name="name" required autocomplete="name">/);
  assert.match(form, /<button class="button" type="submit">Join<\/button>/);
  assert.match(html, /<p class="discussion-status" id="discussion-status" role="status" aria-live="polite"><\/p>/);
  assert.match(html, /<button class="button button-small" type="button" id="discussion-again" hidden>Join again<\/button>/);
  assert.match(html, /<a class="button button-secondary button-small" id="discussion-astation">Open in Astation<\/a>/);
  assert.match(html, /<a class="button button-secondary button-small" id="discussion-get" hidden>Get Astation<\/a>/);
  assert.match(html, /<div class="discussion-room" id="discussion-room" hidden>/);
  assert.match(html, /<button class="button button-small" type="button" id="discussion-mic" aria-disabled="true">Microphone off<\/button>/);
  assert.match(html, /<button class="button button-secondary button-small" type="button" id="discussion-leave">Leave<\/button>/);
  for (const [list, id, tag] of [["people", "discussion-people", "ul"], ["words", "discussion-words", "ol"]]) {
    assert.match(html, new RegExp("<" + tag + " class=\"" + id + "\" id=\"" + id + "\"" + (tag === "ol" ? " role=\"log\"" : "") + " aria-labelledby=\"" + id + "-title\"></" + tag + ">"), list);
    assert.match(html, new RegExp("<h2 class=\"discussion-heading\" id=\"" + id + "-title\">[^<]+</h2>"), list);
  }
});

test("the page says whom the voice AI hears: one person at a time before joining, and who it is in the room", async () => {
  const [html, script] = await Promise.all([read("stoa-join.html"), read("stoa-join.js")]);
  assert.match(html.match(/<form class="discussion-form" id="discussion-form">[\s\S]*?<\/form>/)[0], /<p class="discussion-hint" id="discussion-hears"><\/p>/);
  assert.match(html, /id="discussion-words-title">What is said<\/h2>\s*<p class="discussion-hint" id="discussion-words-note" aria-live="polite"><\/p>/);
  for (const line of [
    'const HEARS_ONE = "The voice AI hears one person at a time. You can ask to talk to it.";',
    'const hearsName = (name) => "The voice AI hears " + name + ".";',
    'const HEARS_YOU = "The voice AI hears you. So do the others.";',
    'const NO_VOICE = "The voice AI isn\'t here right now.";'
  ]) assert.ok(script.includes(line), line);
  assert.match(script, /\$\("#discussion-hears"\)\.textContent = HEARS_ONE;/);
  const show = body(script, "showVoice");
  assert.match(show, /const words = !heardRow \? NO_VOICE : hears === me\.uid \? HEARS_YOU : hearsName\(heardRow\.name\);/);
  // Set only when it changes, so the live note speaks only when the voice AI hears somebody else.
  assert.match(show, /if \(wordsNote\.textContent !== words\) wordsNote\.textContent = words;/);
  assert.match(body(script, "start"), /showVoice\(visit\);/);
  assert.match(body(script, "beat"), /showVoice\(visit\);/);
  assert.doesNotMatch(script, /HEARS_OWNER|hearsOnly/);
});

test("a guest asks to talk to the voice AI on their own row, cancels, and says Done while it hears them", async () => {
  const [html, script] = await Promise.all([read("stoa-join.html"), read("stoa-join.js")]);
  assert.match(html, /<div class="discussion-ask"><button class="button button-secondary button-small" type="button" id="discussion-ask">Ask to Talk to the Voice AI<\/button><span class="discussion-hint" id="discussion-ask-note" aria-live="polite"><\/span><\/div>/);
  for (const line of [
    'const ASK = "Ask to Talk to the Voice AI";',
    'const CANCEL = "Cancel";',
    'const DONE = "Done";',
    'const asked = (owner) => "Asked. " + owner + " decides.";',
    'const notNow = (owner) => owner + " said not now.";',
    "const ASK_BEAT_MS = 5000;"
  ]) assert.ok(script.includes(line), line);
  const toggle = body(script, "toggleAsk");
  // Ask when neither asking nor heard; otherwise Cancel or Done, both false.
  assert.match(toggle, /const asks = hears !== me\.uid && !asksNow\(visit\.entry\);/);
  assert.match(toggle, /api\("\/api\/stoa\/discussions\/" \+ id \+ "\/people\/" \+ me\.uid, \{ method: "PUT", body: JSON\.stringify\(\{ asks \}\) \}\)/);
  assert.match(toggle, /if \(visit\.putting\) return;/);
  assert.match(script, /askButton\.addEventListener\("click", \(\) => \{ if \(here\) toggleAsk\(here\); \}\);/);
  const show = body(script, "showVoice");
  assert.match(show, /askButton\.textContent = hears === me\.uid \? DONE : asks \? CANCEL : ASK;/);
  assert.match(show, /const said = asks \? asked\(owner\) : visit\.notNow \? notNow\(owner\) : "";/);
  // An open ask that a beat no longer shows, without the voice AI hearing this guest, was the owner's "not now".
  assert.match(body(script, "beat"), /if \(visit\.asking && !asksNow\(next\)\) visit\.notNow = next\.hears !== next\.me\.uid;/);
  // Once the voice AI hears this guest, an earlier "not now" is over.
  assert.match(body(script, "beat"), /if \(next\.hears === next\.me\.uid\) visit\.notNow = false;/);
  // Beats every 5 seconds while the ask is open; none once the page is out.
  assert.match(body(script, "pace"), /visit\.pace = setInterval\(\(\) => visit\.lease\.beatNow\(\), ASK_BEAT_MS\);/);
  assert.match(body(script, "showVoice"), /pace\(visit, asks\);/);
  assert.match(body(script, "out"), /pace\(visit, false\);/);
  // A beat sent before the last ask answered keeps that answer's hears and ask.
  assert.match(body(script, "beatApi"), /const sent = visit\.changes, next = await api\(url, init\);/);
  assert.match(body(script, "beatApi"), /if \(\(sent === visit\.changes && !visit\.putting\) \|\| !next\?\.people\) return next;/);
  assert.match(body(script, "start"), /createLease\(\{ api: \(url, init\) => beatApi\(visit, url, init\),/);
});

test("the voice AI joining or leaving the call beats at once, and counts its joins", async () => {
  const script = await read("stoa-join.js");
  assert.match(body(script, "connect"), /onChange: \(now\) => \{ if \(visit\.rtc === call\) \{ render\(visit\); voiceSeen\(visit, now\.peers\); \} \}/);
  const seen = body(script, "voiceSeen");
  assert.match(seen, /const present = peers\.some\(\(peer\) => peer\.uid === visit\.entry\.voice\);/);
  assert.match(seen, /visit\.lease\.beatNow\(\);/);
  // A change of whom it hears only makes a new count due: the old voice AI repeats its last words until it leaves.
  assert.match(body(script, "showVoice"), /if \(hears !== visit\.hears\) \{ visit\.hears = hears; visit\.countDue = true; \}/);
  assert.match(seen, /if \(present\) newCount\(visit\);/);
  assert.match(body(script, "newCount"), /visit\.voiceJoins \+= 1; visit\.countDue = false; visit\.newestTurn = -1;/);
  // If its leave and join were missed, the new count starts at the first turn lower than the newest one seen.
  const heard = body(script, "heard");
  assert.match(heard, /if \(visit\.countDue && turn < visit\.newestTurn\) newCount\(visit\);/);
  assert.match(heard, /visit\.newestTurn = Math\.max\(visit\.newestTurn, turn\);/);
});

test("the page has the Portal's header and footer, and what script.js needs", async () => {
  const [page, stoa] = await Promise.all([read("stoa-join.html"), read("stoa.html")]);
  const actions = stoa.match(/<div class="header-actions">.*?<\/div>/)[0];
  assert.ok(page.includes(actions), "header-actions with Take a seat and the nav toggle");
  assert.match(page, /<script type="module" src="\/script\.js"><\/script><script type="module" src="\/stoa-join\.js"><\/script>/);
  assert.match(page, /class="site-footer"/);
  // script.js reads the profile dialog when it loads and writes notes into #toast.
  for (const id of ["join-dialog", "profile-form", "profile-submit", "profile-delete", "profile-error", "person-dialog", "toast"]) assert.match(page, new RegExp("id=\"" + id + "\""), id);
});

test("the script has the page's copy as constants and sets text only", async () => {
  const script = await read("stoa-join.js");
  for (const line of [
    'const ownerTitle = (owner) => "Join " + owner + "\'s discussion";',
    'const MIC_ON = "Microphone on";',
    'const MIC_OFF = "Microphone off";',
    'const GET_ASTATION_URL = "";',
    'link_off: "This link isn\'t on. Ask for a new one."',
    'ended: "This discussion has ended."',
    'full: "This discussion is full."',
    'name: "Choose a name of 1 to 40 characters."',
    'too_many_tries: "Too many tries. Wait a few minutes and try again."',
    'taken_out: "You were taken out of this discussion."',
    'lost: "The connection was lost."'
  ]) assert.ok(script.includes(line), line);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(script, /console\./);
  // The link's token comes from the page's own path, and only Astation's link carries it on.
  assert.match(script, /const token = location\.pathname\.slice\("\/stoa\/j\/"\.length\);/);
  assert.match(script, /\.href = "astation:\/\/stoa\/j\/" \+ token;/);
  assert.match(script, /if \(GET_ASTATION_URL\) Object\.assign\(\$\("#discussion-get"\), \{ href: GET_ASTATION_URL, hidden: false \}\);/);
  // The join sends the token and the name; the microphone starts off.
  assert.match(body(script, "join"), /api\("\/api\/stoa\/discussions\/join", \{ method: "POST", body: JSON\.stringify\(\{ token, name \}\) \}\)/);
  assert.match(body(script, "start"), /connect\(visit, false\);/);
  assert.match(body(script, "render"), /mic\.textContent = now\?\.audio \? MIC_ON : MIC_OFF;/);
  // Each status by its code; a refusal without one of them says the Portal's sentence.
  assert.match(body(script, "join"), /say\(STATUS\[error\.data\?\.code\] \|\| \(error\.status \? error\.message : UNREACHABLE\)\);/);
});

test("the subscribe filter takes audio from the people and the room's voice uid, and video only from owners", async () => {
  const allows = body(await read("stoa-join.js"), "allows");
  assert.match(allows, /const \{ people, voice \} = visit\.entry;\s*const person = people\.find\(\(row\) => row\.uid === uid\), ai = uid === voice;/);
  assert.match(allows, /return media === "video" \? person\?\.role === "owner" : Boolean\(person \|\| ai\);/);
  // A publisher the roster doesn't name yet gets one beat at once; the answer's roster is checked again.
  assert.match(allows, /if \(!person && !ai && !visit\.asked\.has\(uid\)\) \{ visit\.asked\.add\(uid\); visit\.lease\.beatNow\(\); \}/);
  assert.match(body(await read("stoa-join.js"), "beat"), /if \(moved\) move\(visit\); else visit\.rtc\?\.recheck\(\);/);
});

test("the page loads only the RTC SDK: it never uses Signaling", async () => {
  const script = await read("stoa-join.js");
  assert.match(script, /import \{ loadRtc \} from "\.\/world\/sdk\.js";/);
  assert.match(body(script, "connect"), /AgoraRTC = await loadRtc\(\);/);
  assert.doesNotMatch(script, /loadAgora|AgoraRTM/);
  const sdk = await read("world/sdk.js");
  assert.doesNotMatch(sdk.match(/export async function loadRtc\(\) \{[\s\S]*?\n\}/)[0], /rtm/i);
});

test("a first join of the call that fails ends the visit as a call that ended does", async () => {
  const connect = body(await read("stoa-join.js"), "connect");
  assert.match(connect, /const ended = \(message\) => \{ if \(visit\.rtc === call && out\(visit\)\) \{ visit\.lease\.leave\(\); say\(message\); again\.hidden = false; refocus\(again\); \} \};/);
  assert.match(connect, /onEnded: ended\n/);
  assert.match(connect, /if \(!await call\.join\(\{ audio \}\)\) ended\(STATUS\.lost\);\n\s*else if \(visit\.rtc === call\) refocus\(mic\);/);
});

test("written words come only from the room's voice uid, through createWords", async () => {
  const script = await read("stoa-join.js");
  assert.match(script, /import \{ createAssembler, createWords \} from "\.\/stoa\/transcript\.js";/);
  const heard = body(script, "heard");
  assert.match(heard, /if \(here !== visit \|\| uid !== visit\.entry\.voice\) return;/);
  // Its turn numbers start again each time it joins the call, so lines are kept per channel and per join.
  assert.match(heard, /if \(message\) showWords\(visit\.words\.apply\(uid, message, visit\.entry\.channel \+ ":" \+ visit\.voiceJoins\)\);/);
  // A person's words are named for whom the voice AI hears when they come; none while it hears nobody.
  assert.match(body(script, "start"), /createWords\(\{ nameOf: \(\) => heardName\(visit\.entry\) \}\)/);
  assert.match(script, /const heardName = \(entry\) => entry\.people\.find\(\(row\) => row\.uid === entry\.hears\)\?\.name \?\? null;/);
  // A line is text: the speaker and the words, each set with textContent.
  assert.match(body(script, "showWords"), /el\("li", \{\}, \[el\("strong", \{ text: line\.speaker \}\), el\("span"\)\]\)/);
  assert.match(body(script, "showWords"), /item\.lastChild\.textContent = line\.text;/);
});

test("the beat uses createLease with the room's base, /beat and the lease and epoch; a new channel leaves and rejoins", async () => {
  const script = await read("stoa-join.js");
  assert.match(script, /import \{ createLease \} from "\.\/stoa\/lease\.js";/);
  assert.match(body(script, "start"), /createLease\(\{ api: \(url, init\) => beatApi\(visit, url, init\), base: "\/api\/stoa\/discussions\/" \+ entry\.id, beatPath: "\/beat", body: \(\) => \(\{ lease: visit\.entry\.lease, epoch: visit\.entry\.epoch, \.\.\.\(visit\.renew \? \{ renew: true \} : \{\}\) \}\),/);
  // A renewal asks for a new token until a beat brings one.
  assert.match(script, /visit\.renew = true; await visit\.lease\.beatNow\(\{ force: true \}\);/);
  assert.match(script, /if \(next\.me\.token\) visit\.renew = false;/);
  const beat = body(script, "beat");
  assert.match(beat, /const moved = next\.channel !== visit\.entry\.channel;/);
  // A beat brings a token only when it renews one; until then the last one stays.
  assert.match(beat, /visit\.entry = \{ \.\.\.next, me: next\.me\.token \? next\.me : visit\.entry\.me \};/);
  const move = body(script, "move");
  assert.match(move, /await old\.leave\(\);/);
  assert.match(move, /if \(here === visit && !visit\.rtc\) connect\(visit, audio\);/);
  // Leaving the page leaves the room with a beacon; losing the lease offers "Join again" except when ended or taken out.
  assert.match(script, /addEventListener\("pagehide", /);
  assert.match(script, /leaveOnUnload\(\)/);
  assert.match(body(script, "lost"), /again\.hidden = code === "ended" \|\| code === "taken_out";/);
});

test("script.js keeps the link's token out of other addresses: no quiet sign-in check on the page, and sign-in returns to the Stoa", async () => {
  const script = await read("script.js");
  assert.match(script, /const here = \(\) => location\.pathname\.startsWith\("\/stoa\/j\/"\) \? "\/stoa\/" : location\.pathname \+ location\.search;/);
  assert.match(script, /export const returnTarget = \(\) => \(location\.pathname === "\/account\/" && samePath\(new URLSearchParams\(location\.search\)\.get\("returnTo"\)\)\) \|\| here\(\);/);
  assert.match(script, /export const seatHref = \(\) => "\/account\/\?returnTo=" \+ encodeURIComponent\(here\(\)\);/);
  const check = script.slice(script.indexOf("const SSO_CHECKED"), script.indexOf("});", script.indexOf("const SSO_CHECKED")) + 3);
  assert.match(check, /location\.pathname\.startsWith\("\/stoa\/j\/"\)\) return;/);
});

test("the page and every module it imports are served as JavaScript", async (t) => {
  const temporary = await mkdtemp(resolve(tmpdir(), "discussions-page-"));
  const instance = createAppServer(root, { monitor: false, storageFile: resolve(temporary, "store.json"), models: createModelClient(modelConfig({})), calls: createAgoraCalls(agoraConfig({})), idp: null });
  await new Promise((done) => instance.listen(0, "127.0.0.1", done));
  t.after(async () => { await close(instance); await rm(temporary, { recursive: true, force: true }); });
  const origin = "http://127.0.0.1:" + instance.address().port;
  const seen = new Set(), queue = ["/script.js", "/stoa-join.js"];
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^text\/javascript/, path);
    for (const [, target] of (await response.text()).matchAll(/^import [^"]+ from "(\.{1,2}\/[^"]+)";$/gm)) queue.push(new URL(target, origin + path).pathname);
  }
  for (const module of ["/world/rtc-client.js", "/world/sdk.js", "/stoa/lease.js", "/stoa/transcript.js"]) assert.ok(seen.has(module), module);
});

test("who is talking: the call's volume levels mark each person's row as text, outside any live region", async () => {
  const [script, html] = await Promise.all([read("stoa-join.js"), read("stoa-join.html")]);
  assert.match(script, /const TALKING = "talking";/);
  assert.match(script, /const TALKING_LEVEL = 5;/);
  assert.match(body(script, "connect"), /onVolume: \(levels\) => \{ if \(visit\.rtc === call\) talk\(visit, levels\); \}/);
  // Each event replaces the last, so a mark clears when the next event no longer has that uid high.
  const talk = body(script, "talk");
  assert.match(talk, /const next = new Set\(levels\.filter\(\(entry\) => entry\.level > TALKING_LEVEL\)\.map\(\(entry\) => entry\.uid\)\);/);
  assert.match(talk, /visit\.talking = next;/);
  assert.match(body(script, "move"), /visit\.talking = new Set\(\);/);
  // Your own row too; the owner's row for any of the owner's devices.
  const people = body(script, "showPeople");
  assert.match(people, /const talking = \(row\) => people\.some\(\(other\) => visit\.talking\.has\(other\.uid\) && \(other === row \|\| \(row\.role === "owner" && other\.role === "owner"\)\)\);/);
  assert.match(people, /talking\(row\) \? el\("span", \{ class: "discussion-talking", text: TALKING \}\) : null/);
  // The people list isn't a live region, so marks coming and going aren't read out.
  assert.doesNotMatch(html.match(/<ul [^>]*id="discussion-people"[^>]*>/)[0], /aria-live|role="(log|status|alert)"/);
});

test("blocked autoplay shows Play call audio; the joined note and the empty screen area say what is true", async () => {
  const [script, html] = await Promise.all([read("stoa-join.js"), read("stoa-join.html")]);
  // As in the Stoa's calls: the button shows while the browser blocks the call's audio, and a click plays it.
  assert.match(html, /<button class="button button-secondary button-small" type="button" id="discussion-resume" hidden>Play call audio<\/button>/);
  const render = body(script, "render");
  assert.match(render, /resume\.hidden = !now\?\.audioBlocked;/);
  assert.match(script, /resume\.addEventListener\("click", \(\) => \{ here\?\.rtc\?\.resumeAudio\(\); refocus\(mic\); \}\);/);
  // "Your microphone is off" stops once it is on, also after a channel move keeps it on.
  assert.match(script, /const IN = "You're in\.";/);
  assert.match(render, /if \(now\?\.audio && status\.textContent === JOINED\) say\(IN\);/);
  // While no owner video shows, the area says so, as text.
  assert.match(html, /<div class="discussion-screens" id="discussion-screens" role="region" aria-label="Shared screen"><p class="discussion-screen-note" id="discussion-screen-note"><\/p><\/div>/);
  assert.match(script, /const noScreen = \(owner\) => owner \+ " isn't sharing a screen or camera\.";/);
  assert.match(render, /note\.hidden = tiles\.size > 0;/);
  assert.match(render, /note\.textContent = noScreen\(visit\.entry\.owner\);/);
  // Lines are kept per channel and per join, so a voice AI that restarts its turns adds lines.
  assert.match(body(script, "heard"), /showWords\(visit\.words\.apply\(uid, message, visit\.entry\.channel \+ ":" \+ visit\.voiceJoins\)\)/);
});
