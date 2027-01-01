// HTTP routes for discussion rooms (docs/design.md §3.17). Astation calls the owner's routes under /api/v1 with an
// access token that has stoa:rooms; they don't exist without the version. Guests join, beat, leave and ask for the voice
// AI: the browser at /api/stoa/discussions/… with the guest cookie, Astation's app under /api/v1 with the X-Stoa-Guest
// header. The owner's device says not now to an ask under /api/v1 on the same route.
import { AppError } from "../store.mjs";
import { LIMITS, hashToken } from "./model.mjs";

const SCOPE = "stoa:rooms";
const ROOM = /^\/api\/stoa\/discussions\/([0-9a-f-]{36})\/(enter|voice|end|beat|leave|link|people\/([0-9]{1,10}))$/;
const MINUTE_MS = 60000;
const COOKIE_MAX_AGE_S = 43200;

export const discussionPath = (path) => path === "/api/stoa/discussions" || path.startsWith("/api/stoa/discussions/");
export const guestCookieName = (secure) => secure ? "__Host-stoa_guest" : "stoa_guest";
const guestCookie = (secure, value) => guestCookieName(secure) + "=" + value + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + COOKIE_MAX_AGE_S + (secure ? "; Secure" : "");

// DISCUSSIONS_PER_DAY: the rooms one account may make in a UTC day, a whole number from 1 to 1000. Unset (or empty, as
// in .env.example) is the default; anything else is the default too, logged once by the setting's name.
export function discussionsPerDay(value, log = () => {}) {
  if (value === undefined || value === "") return LIMITS.roomsPerDay;
  const count = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0;
  if (count >= 1 && count <= 1000) return count;
  log("DISCUSSIONS_PER_DAY must be a whole number from 1 to 1000; using " + LIMITS.roomsPerDay + ".");
  return LIMITS.roomsPerDay;
}

const needsGuest = () => new AppError(401, "Join this discussion through its link first.", { code: "guest" });

// Maps HTTP requests to the discussions service. Returns null when the request is not a discussion route; a 204 has no
// body. `caller` is the verified access token (serve.mjs takes one only under /api/v1, and refuses a bad one with
// `invalidToken` before this); `guestHeader` and `guestCookie` are the guest token as the app and the browser send it.
export async function handleDiscussions({ path, method, versioned, read, caller, scoped, invalidToken, guestHeader, guestCookie: cookieToken, secure, discussions, limit, ip }) {
  if (!discussionPath(path)) return null;
  // A limit's 429 tells the apps that tries ran out; the service's own 429 (daily_limit) keeps its code.
  const tries = (key, max, ms) => {
    try { limit(key, max, ms); } catch (error) { throw error.status === 429 ? new AppError(429, error.message, { code: "too_many_tries" }) : error; }
  };
  const owner = () => {
    if (!caller) throw invalidToken("Discussion rooms need an auth.agora.build access token.");
    let sub;
    try { sub = scoped(SCOPE); } catch (error) { throw Object.assign(error, { details: { code: "insufficient_scope" } }); }
    tries("discussion-owner:" + sub, LIMITS.ownerPerMinute, MINUTE_MS);
    return sub;
  };
  // On beat, leave and asks the caller is a guest by the header under /api/v1, also beside an access token (an app that is a
  // guest in somebody else's room), and by the cookie without the version. Otherwise a token with stoa:rooms is the
  // owner's device. A guest is never given an ownerId; guests' requests are limited per guest token and per address.
  const who = () => {
    const guestToken = versioned ? guestHeader : cookieToken;
    // Without a guest token, an access token is the owner's; one without stoa:rooms answers 403 insufficient_scope.
    if (!guestToken && caller) return { ownerId: owner() };
    if (typeof guestToken !== "string" || !guestToken) throw needsGuest();
    tries("discussion-ip:" + ip, LIMITS.guestAddressPerMinute, MINUTE_MS);
    tries("discussion-guest:" + hashToken(guestToken), LIMITS.guestPerMinute, MINUTE_MS);
    return { guestToken };
  };

  if (path === "/api/stoa/discussions/join") {
    if (method !== "POST") return null;
    tries("discussion-join-ip:" + ip, LIMITS.joinTries, LIMITS.joinWindowMs);
    const input = await read();
    if (typeof input.token === "string") tries("discussion-join-link:" + hashToken(input.token), LIMITS.joinTries, LIMITS.joinWindowMs);
    const { entry, guestToken } = await discussions.join(input);
    return { status: 201, body: { ...entry, guestToken }, ...(versioned ? {} : { headers: { "Set-Cookie": guestCookie(secure, guestToken) } }) };
  }
  if (path === "/api/stoa/discussions") return versioned && method === "POST" ? { status: 201, body: await discussions.create(owner(), await read()) } : null;
  const match = ROOM.exec(path);
  if (!match) return null;
  const [, id, action, uid] = match;
  const route = method + " " + (uid === undefined ? action : "people");
  if (route === "POST beat") return { status: 200, body: await discussions.beat(id, who(), await read()) };
  if (route === "POST leave") { await discussions.leave(id, who(), await read()); return { status: 204 }; }
  if (route === "PUT people") return { status: 200, body: await discussions.setAsks(id, who(), Number(uid), await read()) };
  if (!versioned) return null;
  if (route === "POST enter") return { status: 200, body: await discussions.enter(owner(), id) };
  if (route === "POST voice") return { status: 200, body: await discussions.voice(owner(), id, await read()) };
  if (route === "PUT link") return { status: 200, body: await discussions.setLink(owner(), id, await read()) };
  if (route === "POST end") return { status: 200, body: await discussions.end(owner(), id) };
  // The service compares uids as numbers; one above 2147483647 is in no room, so it answers 404 not_found.
  if (route === "DELETE people") return { status: 200, body: await discussions.takeOut(owner(), id, Number(uid)) };
  return null;
}
