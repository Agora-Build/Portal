// The guests' page of a discussion room (docs/design.md §3.17). A guest types a name and joins through the link in this
// page's address. The page keeps the lease, hears the people and the room's voice AI, shows the owner's shared screen,
// whom the voice AI hears and its written words, lets the guest ask to talk to it, and has a microphone that starts off.
// All text is set as text, never as HTML.
import { api, el } from "./script.js";
import { createRtcClient } from "./world/rtc-client.js";
import { loadRtc } from "./world/sdk.js";
import { createLease } from "./stoa/lease.js";
import { createAssembler, createWords } from "./stoa/transcript.js";

// Astation's download page. "Get Astation" shows only once it is set.
const GET_ASTATION_URL = "";
const ownerTitle = (owner) => "Join " + owner + "'s discussion";
const noScreen = (owner) => owner + " isn't sharing a screen or camera.";
// The voice AI hears one person at a time, whom the owner chooses; a guest can ask to be the one.
const HEARS_ONE = "The voice AI hears one person at a time. You can ask to talk to it.";
const hearsName = (name) => "The voice AI hears " + name + ".";
const HEARS_YOU = "The voice AI hears you. So do the others.";
const NO_VOICE = "The voice AI isn't here right now.";
const ASK = "Ask to Talk to the Voice AI";
const CANCEL = "Cancel";
const DONE = "Done";
const asked = (owner) => "Asked. " + owner + " decides.";
const notNow = (owner) => owner + " said not now.";
// While the guest asks, the page beats every 5 seconds, so the owner's answer shows soon.
const ASK_BEAT_MS = 5000;
const MIC_ON = "Microphone on";
const MIC_OFF = "Microphone off";
const TALKING = "talking";
// Agora's volume levels run from 0 to 100; above 5 is usually somebody speaking.
const TALKING_LEVEL = 5;
// What the page says for each code the Portal answers with.
const STATUS = {
  link_off: "This link isn't on. Ask for a new one.",
  ended: "This discussion has ended.",
  full: "This discussion is full.",
  name: "Choose a name of 1 to 40 characters.",
  too_many_tries: "Too many tries. Wait a few minutes and try again.",
  taken_out: "You were taken out of this discussion.",
  lost: "The connection was lost."
};
const JOINING = "Joining...";
const JOINED = "You're in. Your microphone is off until you turn it on.";
const IN = "You're in.";
const LEFT = "You left the discussion.";
const NO_CALL = "The call couldn't load in this browser, so you can't hear or speak here. You still see who is here.";
const UNREACHABLE = "The discussion couldn't be reached. Check your connection and try again.";

const $ = (selector) => document.querySelector(selector);
const title = $("#discussion-title"), status = $("#discussion-status"), form = $("#discussion-form"), again = $("#discussion-again");
const apps = $("#discussion-apps"), room = $("#discussion-room"), screens = $("#discussion-screens"), note = $("#discussion-screen-note");
const mic = $("#discussion-mic"), resume = $("#discussion-resume"), leave = $("#discussion-leave"), peopleList = $("#discussion-people"), wordsList = $("#discussion-words");
const wordsNote = $("#discussion-words-note"), askButton = $("#discussion-ask"), askNote = $("#discussion-ask-note");
const token = location.pathname.slice("/stoa/j/".length);
$("#discussion-astation").href = "astation://stoa/j/" + token;
$("#discussion-hears").textContent = HEARS_ONE;
if (GET_ASTATION_URL) Object.assign($("#discussion-get"), { href: GET_ASTATION_URL, hidden: false });

// The visit the page is in (its last entry, its lease and its call), or null. The SDK is loaded once.
let here = null, name = "", joining = false, AgoraRTC = null;
const tiles = new Map(), shown = new Map();
const say = (text) => { status.textContent = text; };
const heardName = (entry) => entry.people.find((row) => row.uid === entry.hears)?.name ?? null;
const asksNow = (entry) => entry.people.some((row) => row.uid === entry.me.uid && row.asks === true);
const withAsks = ({ asks, ...row }, on) => (on ? { ...row, asks: true } : row);

// Focus moves only off a control that was just hidden, never away from where the person is.
function refocus(target) {
  const active = document.activeElement;
  if (!active || active === document.body || active.closest("[hidden]")) target.focus();
}

async function join() {
  if (joining || here) return;
  joining = true;
  say(JOINING);
  try { start(await api("/api/stoa/discussions/join", { method: "POST", body: JSON.stringify({ token, name }) })); }
  catch (error) { say(STATUS[error.data?.code] || (error.status ? error.message : UNREACHABLE)); }
  finally { joining = false; }
}

function start(entry) {
  const visit = { entry, lease: null, rtc: null, asked: new Set(), talking: new Set(), assembler: createAssembler(), asking: false, notNow: false, putting: false, changes: 0, pace: null, voiceHere: false, voiceJoins: 0, countDue: false, newestTurn: -1, hears: entry.hears };
  visit.words = createWords({ nameOf: () => heardName(visit.entry) });
  here = visit;
  title.textContent = ownerTitle(entry.owner);
  form.hidden = apps.hidden = again.hidden = true;
  room.hidden = false;
  shown.clear();
  wordsList.replaceChildren();
  showPeople(visit);
  showVoice(visit);
  say(JOINED);
  visit.lease = createLease({ api: (url, init) => beatApi(visit, url, init), base: "/api/stoa/discussions/" + entry.id, beatPath: "/beat", body: () => ({ lease: visit.entry.lease, epoch: visit.entry.epoch, ...(visit.renew ? { renew: true } : {}) }),
    onAccess: (next) => beat(visit, next), onLost: (error) => lost(visit, error.data?.code) });
  render(visit);
  connect(visit, false);
}

// A beat sent before the page's last ask was answered may not know of it: whom the voice AI hears and the guest's own
// ask stay as that answer left them, until a later beat.
async function beatApi(visit, url, init) {
  const sent = visit.changes, next = await api(url, init);
  if ((sent === visit.changes && !visit.putting) || !next?.people) return next;
  const mine = asksNow(visit.entry);
  return { ...next, hears: visit.entry.hears, people: next.people.map((row) => (row.uid === next.me.uid ? withAsks(row, mine) : row)) };
}

// A beat's answer has the people now, and a token only when it renewed one; until then the last one stays. An open ask
// that it no longer shows, while the voice AI doesn't hear this guest, was the owner's "not now".
function beat(visit, next) {
  if (here !== visit) return;
  const moved = next.channel !== visit.entry.channel;
  if (visit.asking && !asksNow(next)) visit.notNow = next.hears !== next.me.uid;
  if (next.hears === next.me.uid) visit.notNow = false;
  visit.asking = asksNow(next);
  visit.entry = { ...next, me: next.me.token ? next.me : visit.entry.me };
  if (next.me.token) visit.renew = false;
  showPeople(visit);
  showVoice(visit);
  if (moved) move(visit); else visit.rtc?.recheck();
}

// Taking somebody out moves the room to a new channel: the call leaves the old one and joins the new, with the
// microphone as it was. A call still being set up joins the new channel by itself.
async function move(visit) {
  const old = visit.rtc;
  if (!old) return;
  const audio = old.snapshot().audio;
  visit.rtc = null;
  visit.talking = new Set();
  showPeople(visit);
  render(visit);
  await old.leave();
  if (here === visit && !visit.rtc) connect(visit, audio);
}

// The call. Without the SDK or a microphone the page still shows the people and the words.
async function connect(visit, audio) {
  if (!AgoraRTC) {
    try { AgoraRTC = await loadRtc(); }
    catch { if (here === visit) { say(NO_CALL); refocus(leave); } return; }
  }
  if (here !== visit || visit.rtc) return;
  AgoraRTC.setLogLevel?.(3);
  // The call is over for this page: leave the room and offer to join again.
  const ended = (message) => { if (visit.rtc === call && out(visit)) { visit.lease.leave(); say(message); again.hidden = false; refocus(again); } };
  const call = createRtcClient({
    AgoraRTC,
    // A renewal beats at once and asks for a new token, also when the answer with the last one was lost.
    fetchCredentials: async (uid) => {
      if (uid !== undefined) { visit.renew = true; await visit.lease.beatNow({ force: true }); }
      const { appId, channel, me } = visit.entry;
      return { appId, channel, uid: me.uid, token: me.token };
    },
    subscribe: (user, media) => allows(visit, user.uid, media),
    onMessage: (uid, payload) => heard(visit, uid, payload),
    onVolume: (levels) => { if (visit.rtc === call) talk(visit, levels); },
    screenOf: (uid) => visit.entry.people.some((row) => row.uid === uid && row.role === "owner"),
    onChange: (now) => { if (visit.rtc === call) { render(visit); voiceSeen(visit, now.peers); } },
    onError: (message) => { if (visit.rtc === call) say(message); },
    onEnded: ended
  });
  visit.rtc = call;
  render(visit);
  if (!await call.join({ audio })) ended(STATUS.lost);
  else if (visit.rtc === call) refocus(mic);
}

// Audio only from the people in the room and its voice AI; video only from an owner, whose video is the shared
// screen. Nothing else is subscribed to, so nothing else costs or shows.
function allows(visit, uid, media) {
  const { people, voice } = visit.entry;
  const person = people.find((row) => row.uid === uid), ai = uid === voice;
  // Somebody published before a beat named them: one beat at once, and its answer asks again.
  if (!person && !ai && !visit.asked.has(uid)) { visit.asked.add(uid); visit.lease.beatNow(); }
  return media === "video" ? person?.role === "owner" : Boolean(person || ai);
}

// The voice AI joining or leaving the call is the owner choosing whom it hears: one beat at once tells whom. Its turn
// numbers start again each time it joins, so its lines are counted per join.
function voiceSeen(visit, peers) {
  const present = peers.some((peer) => peer.uid === visit.entry.voice);
  if (present === visit.voiceHere) return;
  visit.voiceHere = present;
  if (present) newCount(visit);
  visit.lease.beatNow();
}

function newCount(visit) {
  visit.voiceJoins += 1; visit.countDue = false; visit.newestTurn = -1;
}

// Written words come only from the voice uid, as Agora's voice AI sends them over the data stream. A person's words are
// the words of whom it hears.
function heard(visit, uid, payload) {
  if (here !== visit || uid !== visit.entry.voice) return;
  const message = visit.assembler.push(uid, typeof payload === "string" ? payload : new TextDecoder().decode(payload));
  // After whom it hears changed, a turn lower than the newest one seen is a new voice AI whose leave and join the page
  // missed: its lines start a new count.
  const turn = message?.turn_id;
  if (Number.isInteger(turn)) {
    if (visit.countDue && turn < visit.newestTurn) newCount(visit);
    visit.newestTurn = Math.max(visit.newestTurn, turn);
  }
  if (message) showWords(visit.words.apply(uid, message, visit.entry.channel + ":" + visit.voiceJoins));
}

// Whom the voice AI hears, and the guest's button: Ask, Cancel while asking, Done while heard. The notes are set only
// when they change, so their live regions speak only then.
function showVoice(visit) {
  const { people, me, hears, owner } = visit.entry;
  const heardRow = people.find((row) => row.uid === hears), asks = asksNow(visit.entry);
  // A new person heard means a new voice AI, but the old one repeats its last words until it leaves: a new count is
  // only due, and starts when the new one joins or its turns start again.
  if (hears !== visit.hears) { visit.hears = hears; visit.countDue = true; }
  const words = !heardRow ? NO_VOICE : hears === me.uid ? HEARS_YOU : hearsName(heardRow.name);
  if (wordsNote.textContent !== words) wordsNote.textContent = words;
  askButton.textContent = hears === me.uid ? DONE : asks ? CANCEL : ASK;
  askButton.setAttribute("aria-disabled", String(visit.putting));
  const said = asks ? asked(owner) : visit.notNow ? notNow(owner) : "";
  if (askNote.textContent !== said) askNote.textContent = said;
  pace(visit, asks);
}

// Beats every 5 seconds while the guest asks.
function pace(visit, fast) {
  if (fast && !visit.pace) visit.pace = setInterval(() => visit.lease.beatNow(), ASK_BEAT_MS);
  if (!fast && visit.pace) { clearInterval(visit.pace); visit.pace = null; }
}

// Ask, Cancel and Done, on the guest's own row. The answer shows at once.
async function toggleAsk(visit) {
  if (visit.putting) return;
  const { id, me, hears } = visit.entry;
  const asks = hears !== me.uid && !asksNow(visit.entry);
  Object.assign(visit, { putting: true, asking: false, notNow: false, changes: visit.changes + 1 });
  askButton.setAttribute("aria-disabled", "true");
  try {
    const answer = await api("/api/stoa/discussions/" + id + "/people/" + me.uid, { method: "PUT", body: JSON.stringify({ asks }) });
    if (here === visit) {
      visit.asking = answer.asks;
      visit.entry = { ...visit.entry, hears: answer.hears, people: visit.entry.people.map((row) => (row.uid === me.uid ? withAsks(row, answer.asks) : row)) };
    }
  } catch (error) { if (here === visit) say(STATUS[error.data?.code] || (error.status ? error.message : UNREACHABLE)); }
  finally {
    Object.assign(visit, { putting: false, changes: visit.changes + 1 });
    if (here === visit) showVoice(visit);
  }
}

// Who is talking, from the call's volume levels every two seconds. Each event replaces the last, so a mark clears when
// the next event no longer has that uid high.
function talk(visit, levels) {
  const next = new Set(levels.filter((entry) => entry.level > TALKING_LEVEL).map((entry) => entry.uid));
  if (next.size === visit.talking.size && [...next].every((uid) => visit.talking.has(uid))) return;
  visit.talking = next;
  showPeople(visit);
}

// Each turn's line changes in place, so the log announces only what is new; it follows the newest words when it was
// already at the end.
function showWords(lines) {
  const atEnd = wordsList.scrollTop + wordsList.clientHeight >= wordsList.scrollHeight - 4;
  const keep = new Set(lines.map((line) => line.key));
  for (const [key, item] of shown) if (!keep.has(key)) { item.remove(); shown.delete(key); }
  for (const line of lines) {
    let item = shown.get(line.key);
    if (!item) { item = el("li", {}, [el("strong", { text: line.speaker }), el("span")]); shown.set(line.key, item); wordsList.append(item); }
    if (item.lastChild.textContent !== line.text) item.lastChild.textContent = line.text;
  }
  if (atEnd) wordsList.scrollTop = wordsList.scrollHeight;
}

// Each of the owner's devices is its own row; the owner is listed once, talking when any of their devices is. The
// list is no live region, so marks that come and go aren't read out.
function showPeople(visit) {
  const { people, me } = visit.entry;
  const listed = people.filter((row, index) => row.role !== "owner" || people.findIndex((other) => other.role === "owner") === index);
  const talking = (row) => people.some((other) => visit.talking.has(other.uid) && (other === row || (row.role === "owner" && other.role === "owner")));
  peopleList.replaceChildren(...listed.map((row) => el("li", { class: "discussion-person" }, [
    el("span", { text: row.uid === me.uid ? row.name + " (you)" : row.name }),
    row.role === "owner" ? el("span", { class: "discussion-badge", text: "Owner" }) : null,
    talking(row) ? el("span", { class: "discussion-talking", text: TALKING }) : null
  ])));
}

// The microphone, Play call audio and the owner's shared screen, from the call's snapshot. The joined note's "microphone
// is off" stops once it is on.
function render(visit) {
  const now = visit.rtc?.snapshot();
  mic.textContent = now?.audio ? MIC_ON : MIC_OFF;
  mic.setAttribute("aria-disabled", String(!now?.joined));
  if (now?.audio && status.textContent === JOINED) say(IN);
  resume.hidden = !now?.audioBlocked;
  const sharing = (now?.peers || []).filter((peer) => peer.video);
  for (const [uid, tile] of tiles) if (!sharing.some((peer) => peer.uid === uid)) { tile.remove(); tiles.delete(uid); }
  for (const peer of sharing) {
    if (tiles.has(peer.uid)) continue;
    const tile = el("div", { class: "discussion-screen" });
    screens.append(tile);
    tiles.set(peer.uid, tile);
    visit.rtc.play(peer.uid, tile);
  }
  note.hidden = tiles.size > 0;
  note.textContent = noScreen(visit.entry.owner);
}

// Out of the room: the lease stops and the call is left. False when the page was no longer in this visit.
function out(visit) {
  if (here !== visit) return false;
  here = null;
  visit.lease.stop();
  pace(visit, false);
  const call = visit.rtc;
  visit.rtc = null;
  render(visit);
  call?.leave();
  room.hidden = true;
  return true;
}

// The lease ended: taken out, the room ended, or lost (another tab of this browser joined, or the beats stopped).
function lost(visit, code) {
  if (!out(visit)) return;
  say(STATUS[code] || STATUS.lost);
  again.hidden = code === "ended" || code === "taken_out";
  if (!again.hidden) refocus(again);
}

// Leaving shows the form again. Closing the page leaves with a beacon, so it still reaches the Portal.
function leaveRoom(closing) {
  const visit = here;
  if (!visit || !out(visit)) return;
  if (closing) visit.lease.leaveOnUnload(); else visit.lease.leave();
  form.hidden = apps.hidden = false;
  say(LEFT);
}

form.addEventListener("submit", (event) => { event.preventDefault(); name = form.elements.name.value; join(); });
again.addEventListener("click", join);
mic.addEventListener("click", () => here?.rtc?.toggle("audio"));
askButton.addEventListener("click", () => { if (here) toggleAsk(here); });
resume.addEventListener("click", () => { here?.rtc?.resumeAudio(); refocus(mic); });
leave.addEventListener("click", () => { leaveRoom(false); refocus($("#discussion-name")); });
addEventListener("pagehide", () => leaveRoom(true));
