// Discussion rooms (docs/design.md §3.17): making a room, the owner's devices entering, guests joining through the
// link, beats and leaving, whom the voice AI hears and guests asking for it, the link, taking a guest out, ending, and
// the sweep that ends rooms without an owner and purges ended ones. The project's certificate is held only in this process's memory, keyed by
// room id.
import { randomInt, randomUUID } from "node:crypto";
import { AppError } from "../store.mjs";
import { LIMITS, channelFor, hashToken, newSecret, newUid, utcDay } from "./model.mjs";
import { cleanName, fitName, uniqueName } from "./names.mjs";
import { signFor } from "./tokens.mjs";

const PROJECT_ID_MAX = 128;
const badRequest = (sentence) => new AppError(422, sentence, { code: "bad_request" });
const badProject = () => badRequest("Choose an Agora project.");
const unreachable = () => new AppError(503, "Agora Console can't be reached right now.", { code: "agora_unavailable" });
const notFound = () => new AppError(404, "This discussion room was not found.", { code: "not_found" });
const ended = (reason) => new AppError(410, "This discussion has ended.", { code: "ended", reason });
const lost = () => new AppError(410, "You are no longer in this discussion.", { code: "lost" });
const linkOff = () => new AppError(403, "This link doesn't open a discussion.", { code: "link_off" });
const takenOut = () => new AppError(410, "You were taken out of this discussion.", { code: "taken_out" });
const notInRoom = () => new AppError(404, "This person is not in the discussion.", { code: "not_found" });
// What makes a room made earlier unusable after a restart: no Console connection, no such project, or no certificate.
const PROJECT_GONE = new Set(["connect_agora", "no_project", "no_certificate"]);
// Thrown inside the service for a live room past its endsAt. The store drops a transaction that throws, so the request
// then ends the room in a transaction of its own and answers owner_left.
class Overdue extends Error { constructor(id) { super("This discussion room is past its end."); this.id = id; } }

// Console's refusals as the codes the apps read. Its own sentences stay out: the apps say what to do.
function consoleError(error) {
  switch (error?.status) {
    case 401: return new AppError(409, "Connect Agora Console again.", { code: "connect_agora" });
    case 403: return new AppError(409, "Connect Agora Console first.", { code: "connect_agora" });
    case 404: return new AppError(404, "This Agora project was not found in your account.", { code: "no_project" });
    case 422: return badProject();
    case 503: return unreachable();
    default: return error;
  }
}

// The room while it lives. Every request about an ended room answers its reason; a room no longer kept was ended by
// its owner; a room past its endsAt has ended even before the sweep comes.
function liveRoom(state, id, at) {
  const room = state.discussions.find((entry) => entry.id === id);
  if (!room) throw ended("ended_by_owner");
  if (room.endedAt !== null) throw ended(room.endReason);
  if (due(room, at)) throw new Overdue(room.id);
  return room;
}

function ownedRoom(state, ownerId, id, at) {
  const room = liveRoom(state, id, at);
  if (room.ownerId !== ownerId) throw notFound();
  return room;
}

// The caller's own row, found by its lease, while the lease lives: for an owner among the owner rows of their own
// room, for a guest the row of their guest token. A guest taken out hears so, whatever their lease.
function attending(state, id, who, lease, at) {
  const room = liveRoom(state, id, at);
  const guestHash = !who?.ownerId && typeof who?.guestToken === "string" ? hashToken(who.guestToken) : null;
  if (guestHash !== null && room.removed.includes(guestHash)) throw takenOut();
  const mine = (row) => who?.ownerId ? row.role === "owner" && room.ownerId === who.ownerId : guestHash !== null && row.guestHash === guestHash;
  const leaseHash = typeof lease === "string" ? hashToken(lease) : null;
  const person = leaseHash && room.people.find((row) => row.leaseHash === leaseHash && mine(row));
  if (!person || person.leaseExpiresAt <= at) throw lost();
  return { room, person };
}

const live = (room, at) => room.people.filter((row) => row.leaseExpiresAt > at);
// Whom the voice AI hears: nobody once that person's lease has ended.
const heard = (room, at) => live(room, at).some((row) => row.uid === room.hears) ? room.hears : null;

// Null while an owner lease runs. Otherwise when the room ends: 5 minutes after the last owner lease ended, or after the
// room was made if no owner ever entered. Owner rows stay while the room lives, so their leases tell.
function endsAt(room, at) {
  const owners = room.people.filter((row) => row.role === "owner");
  if (owners.some((row) => row.leaseExpiresAt > at)) return null;
  return owners.length ? Math.max(...owners.map((row) => row.leaseExpiresAt)) + LIMITS.ownerGoneMs : room.createdAt + LIMITS.neverEnteredMs;
}

// Whether the sweep has work: a live room to end because no owner came back, or an ended room to purge.
function due(room, at) {
  if (room.endedAt !== null) return at >= room.endedAt + LIMITS.purgeMs;
  const ends = endsAt(room, at);
  return ends !== null && at >= ends;
}

// Nothing about the people is kept once a room has ended. Its link hash stays until the purge, so the link answers
// that the room has ended.
const close = (room, reason, at) => Object.assign(room, { endedAt: at, endReason: reason, hears: null, people: [], removed: [] });

// `certificates` holds, by room id, the promise of each room's certificate; a test may pass its own Map to see it.
export function createDiscussions({ store, connections, secret, siteUrl, now = Date.now, random = randomInt, roomsPerDay = LIMITS.roomsPerDay, certificates = new Map() }) {
  async function fetchCertificate(ownerId, projectId) {
    let project;
    try { project = await connections.certificate(ownerId, projectId); } catch (error) { throw consoleError(error); }
    if (!project.certificate) throw new AppError(409, "This Agora project has no App Certificate.", { code: "no_certificate" });
    return project;
  }
  // Fetched once per room in this process: when the room is made, or at its first request after a restart. Requests at
  // the same moment share one fetch; a failed one is forgotten, so the next request tries again.
  function certificateFor(room) {
    if (certificates.has(room.id)) return certificates.get(room.id);
    const fetching = fetchAgain(room).catch((error) => {
      if (certificates.get(room.id) === fetching) certificates.delete(room.id);
      throw error;
    });
    certificates.set(room.id, fetching);
    return fetching;
  }
  // When the connection, the project or its certificate is gone, the room ends with "project". When Console can't be
  // reached, the room goes on and the next request tries again. A room that ended meanwhile keeps no certificate.
  async function fetchAgain(room) {
    let certificate = null;
    try { ({ certificate } = await fetchCertificate(room.ownerId, room.projectId)); }
    catch (error) { if (!PROJECT_GONE.has(error.details?.code)) throw error; }
    if (!certificate) throw ended(await finish(room.id, "project"));
    liveRoom(await store.snapshot(), room.id, now());
    return certificate;
  }
  // Ends the room if it still lives, drops its certificate, and answers the reason it ended with. For owner_left only
  // while it is still past its endsAt: null when an owner came back meanwhile.
  async function finish(id, reason) {
    const why = await store.transaction((state) => {
      const at = now(), room = state.discussions.find((entry) => entry.id === id);
      if (!room) return "ended_by_owner";
      if (room.endedAt === null && reason === "owner_left" && !due(room, at)) return null;
      if (room.endedAt === null) close(room, reason, at);
      return room.endReason;
    });
    if (why) certificates.delete(id);
    return why;
  }
  // Every request about a room. One that finds the room past its endsAt ends it with owner_left and answers so; if an
  // owner came back in the moment it looked, it is made again.
  const request = (work) => async (...input) => {
    for (;;) {
      try { return await work(...input); } catch (error) {
        if (!(error instanceof Overdue)) throw error;
        const reason = await finish(error.id, "owner_left");
        if (reason) throw ended(reason);
      }
    }
  };

  // One open room per owner, and at most roomsPerDay made in one UTC day, ended or not. A room past its endsAt has
  // ended, so it doesn't count as open.
  function mayCreate(state, ownerId, at) {
    const own = state.discussions.filter((room) => room.ownerId === ownerId);
    const open = own.find((room) => room.endedAt === null && !due(room, at));
    if (open) throw new AppError(409, "You already have an open discussion room.", { code: "room_open", id: open.id });
    const today = utcDay(at);
    if (own.filter((room) => utcDay(room.createdAt) === today).length >= roomsPerDay) throw new AppError(429, "You have made as many discussion rooms today as one day allows.", { code: "daily_limit" });
  }

  const linkFor = (token) => siteUrl + "/stoa/j/" + token;
  const ownerName = (state, ownerId) => fitName(state.accounts.find((account) => account.id === ownerId)?.name) || "the owner";

  // A token for the person's own uid on the room's channel now; the row keeps when it ends and its epoch.
  function issue(room, person, certificate, at) {
    const signed = signFor(person.role, { appId: room.appId, certificate, channel: channelFor(secret, room.id, room.epoch), uid: person.uid, now: at });
    Object.assign(person, { tokenExpiresAt: signed.expiresAt, epochSeen: room.epoch });
    return signed;
  }

  // A new row with its own uid, unused in the room and never the room's voice uid, a lease and a token. Only hashes are
  // kept.
  function seat(room, { name, role, guestHash }, certificate, at) {
    const uid = newUid(new Set([room.voice, ...room.people.map((row) => row.uid)]), random);
    const lease = newSecret(32);
    const person = { uid, name, role, leaseHash: hashToken(lease), leaseExpiresAt: at + LIMITS.leaseMs, tokenExpiresAt: null, epochSeen: null, ...(guestHash ? { guestHash } : {}) };
    room.people.push(person);
    return { person, lease, signed: issue(room, person, certificate, at) };
  }

  function entryFor(state, room, person, lease, signed, at) {
    return {
      id: room.id, lease, epoch: room.epoch, appId: room.appId, channel: channelFor(secret, room.id, room.epoch), voice: room.voice, hears: heard(room, at), voiceAI: true,
      ...(person.role === "owner" ? { linkOn: room.linkHash !== null } : {}),
      owner: ownerName(state, room.ownerId), endsAt: endsAt(room, at),
      me: { uid: person.uid, ...signed },
      people: live(room, at).map(({ uid, name, role, asks }) => ({ uid, name, role, ...(asks ? { asks } : {}) })),
    };
  }

  return {
    // The limits are checked before Console is asked, and again when the room is written. The owner's open room that
    // is past its endsAt is ended with owner_left in the same write, before the new one is made.
    async create(ownerId, input) {
      const projectId = input?.projectId;
      if (typeof projectId !== "string" || !projectId || projectId.length > PROJECT_ID_MAX) throw badProject();
      mayCreate(await store.snapshot(), ownerId, now());
      const { appId, certificate } = await fetchCertificate(ownerId, projectId);
      const link = newSecret(24);
      const { id, overdue } = await store.transaction((state) => {
        const at = now();
        const overdue = state.discussions.filter((room) => room.ownerId === ownerId && room.endedAt === null && due(room, at));
        for (const room of overdue) close(room, "owner_left", at);
        mayCreate(state, ownerId, at);
        const room = { id: randomUUID(), ownerId, projectId, appId, epoch: 0, voice: newUid(new Set(), random), hears: null, linkHash: hashToken(link), createdAt: at, endedAt: null, endReason: null, removed: [], people: [] };
        state.discussions.push(room);
        return { id: room.id, overdue: overdue.map((room) => room.id) };
      });
      for (const ended of overdue) certificates.delete(ended);
      certificates.set(id, Promise.resolve(certificate));
      return { id, link: linkFor(link), linkOn: true };
    },
    // Each of the owner's devices that enters is its own owner row, with the owner's name, taking no guest's seat.
    enter: request(async (ownerId, id) => {
      const certificate = await certificateFor(ownedRoom(await store.snapshot(), ownerId, id, now()));
      return store.transaction((state) => {
        const at = now(), room = ownedRoom(state, ownerId, id, at);
        const { person, lease, signed } = seat(room, { name: ownerName(state, ownerId), role: "owner" }, certificate, at);
        return entryFor(state, room, person, lease, signed, at);
      });
    }),
    // Seats and names count only live rows; the name is made unique inside the transaction, so two at once differ.
    join: request(async (input) => {
      const token = input?.token;
      const linkHash = typeof token === "string" ? hashToken(token) : null;
      const linked = (state, at) => {
        const room = linkHash && state.discussions.find((entry) => entry.linkHash === linkHash);
        if (!room) throw linkOff();
        return liveRoom(state, room.id, at);
      };
      const room = linked(await store.snapshot(), now());
      const name = cleanName(input?.name);
      if (!name) throw new AppError(422, "Type a name of up to 40 characters.", { code: "name" });
      const certificate = await certificateFor(room);
      return store.transaction((state) => {
        const at = now(), room = linked(state, at), present = live(room, at);
        if (present.filter((row) => row.role === "guest").length >= LIMITS.guests) throw new AppError(409, "This discussion is full.", { code: "full" });
        const guestToken = newSecret(32);
        const { person, lease, signed } = seat(room, { name: uniqueName(name, present.map((row) => row.name)), role: "guest", guestHash: hashToken(guestToken) }, certificate, at);
        return { entry: entryFor(state, room, person, lease, signed, at), guestToken };
      });
    }),
    // A new lease, and a new token only when fewer than renewBelowS seconds are left on it, or when the room's epoch
    // is past the row's last token or isn't the caller's (the answer that carried the new token may have been lost),
    // or when the caller asks with `renew: true` (its token is about to end: the answer with a new one may have been lost).
    // Only a beat that renews needs the certificate, so the others go on while Console can't be reached; so does one
    // whose token is only due, without a new token. A new channel always comes with its token.
    beat: request(async (id, who, input) => {
      const { lease, epoch, renew: asked } = input || {};
      const state = await store.snapshot();
      liveRoom(state, id, now());
      if (!Number.isInteger(epoch) || epoch < 0) throw new AppError(422, "Send the epoch of your last entry.", { code: "bad_request" });
      const moved = ({ room, person }) => person.epochSeen < room.epoch || epoch !== room.epoch;
      const due = ({ person }, at) => asked === true || person.tokenExpiresAt - at < LIMITS.renewBelowS * 1000;
      const looked = now(), seen = attending(state, id, who, lease, looked);
      let certificate = null;
      if (moved(seen) || due(seen, looked)) {
        try { certificate = await certificateFor(seen.room); }
        catch (error) { if (moved(seen) || error.details?.code !== "agora_unavailable") throw error; }
      }
      return store.transaction((state) => {
        const at = now(), { room, person } = attending(state, id, who, lease, at);
        // The room moved on since the look above: this beat fails whole, and the next one fetches.
        if (moved({ room, person }) && !certificate) throw unreachable();
        person.leaseExpiresAt = at + LIMITS.leaseMs;
        const renew = certificate && (moved({ room, person }) || due({ person }, at));
        return entryFor(state, room, person, lease, renew ? issue(room, person, certificate, at) : null, at);
      });
    }),
    leave: request(async (id, who, input) => {
      await store.transaction((state) => {
        const at = now();
        attending(state, id, who, input?.lease, at).person.leaseExpiresAt = at;
      });
    }),
    // Whom the voice AI hears: anybody in the room, or nobody (null). Naming somebody clears their ask and answers a
    // token for the room's voice uid; nobody needs no token, so Console isn't asked.
    voice: request(async (ownerId, id, input) => {
      const hears = input?.hears;
      const check = (room, at) => { if (hears !== null && !live(room, at).some((row) => row.uid === hears)) throw badRequest("Name somebody in this discussion."); };
      const looked = ownedRoom(await store.snapshot(), ownerId, id, now());
      check(looked, now());
      const certificate = hears === null ? null : await certificateFor(looked);
      return store.transaction((state) => {
        const at = now(), room = ownedRoom(state, ownerId, id, at);
        check(room, at);
        room.hears = hears;
        for (const row of room.people) if (row.uid === hears) delete row.asks;
        const channel = channelFor(secret, room.id, room.epoch);
        const signed = certificate ? signFor("voice", { appId: room.appId, certificate, channel, uid: room.voice, now: at }) : {};
        return { epoch: room.epoch, appId: room.appId, channel, voice: { uid: room.voice, hears, ...signed } };
      });
    }),
    // A guest asks to talk to the voice AI, or stops asking, on their own row only; stopping while it hears them (Done)
    // leaves it hearing nobody. The owner may only stop an ask (Not Now), on any row.
    setAsks: request(async (id, who, uid, input) => {
      if (typeof input?.asks !== "boolean") throw badRequest("Say whether you ask to talk to the voice AI.");
      return store.transaction((state) => {
        const at = now(), room = who?.ownerId ? ownedRoom(state, who.ownerId, id, at) : liveRoom(state, id, at);
        const guestHash = !who?.ownerId && typeof who?.guestToken === "string" ? hashToken(who.guestToken) : null;
        if (guestHash !== null && room.removed.includes(guestHash)) throw takenOut();
        const person = live(room, at).find((row) => row.uid === uid);
        if (!person) throw notInRoom();
        const own = guestHash !== null && person.guestHash === guestHash;
        if (!own && (input.asks || !who?.ownerId)) throw new AppError(403, "Only that guest can ask to talk to the voice AI.", { code: "owner" });
        if (input.asks && room.hears !== person.uid) person.asks = true;
        if (!input.asks) {
          delete person.asks;
          if (own && room.hears === person.uid) room.hears = null;
        }
        return { asks: person.asks === true, hears: heard(room, at) };
      });
    }),
    // Turning the link on always makes a new one, and the one before stops.
    setLink: request(async (ownerId, id, input) => {
      return store.transaction((state) => {
        const room = ownedRoom(state, ownerId, id, now());
        if (typeof input?.on !== "boolean") throw badRequest("Say whether the link is on.");
        const link = input.on ? newSecret(24) : null;
        room.linkHash = link && hashToken(link);
        return { link: link && linkFor(link), linkOn: link !== null };
      });
    }),
    // The guest's row goes and their guest token is refused from now on. Everybody else moves to a new channel, and a
    // link that was on is replaced, so the guest can't come back with it.
    takeOut: request(async (ownerId, id, uid) => {
      return store.transaction((state) => {
        const room = ownedRoom(state, ownerId, id, now());
        const person = room.people.find((row) => row.uid === uid);
        if (!person) throw new AppError(404, "This person is not in the discussion.", { code: "not_found" });
        if (person.role === "owner") throw new AppError(403, "The owner's own devices can't be taken out.", { code: "owner" });
        room.removed.push(person.guestHash);
        room.people = room.people.filter((row) => row !== person);
        if (room.hears === uid) room.hears = null;
        room.epoch += 1;
        const link = room.linkHash === null ? null : newSecret(24);
        if (link) room.linkHash = hashToken(link);
        return { epoch: room.epoch, link: link && linkFor(link) };
      });
    }),
    end: request(async (ownerId, id) => {
      await store.transaction((state) => {
        const at = now();
        close(ownedRoom(state, ownerId, id, at), "ended_by_owner", at);
      });
      certificates.delete(id);
      return { ended: true };
    }),
    // Every 15 seconds: drops the certificates of rooms gone or ended, ends rooms whose owners have been gone too long,
    // and purges rooms ended 48 hours ago. It writes only when a room is due.
    async sweep() {
      // The ids are taken before the snapshot is read: a room made after the read isn't in it, and isn't among them.
      const held = [...certificates.keys()];
      const state = await store.snapshot();
      const kept = new Map(state.discussions.map((room) => [room.id, room]));
      for (const id of held) {
        const room = kept.get(id);
        if (!room || room.endedAt !== null) certificates.delete(id);
      }
      if (!state.discussions.some((room) => due(room, now()))) return;
      const closed = await store.transaction((state) => {
        const at = now(), closed = [];
        state.discussions = state.discussions.filter((room) => {
          if (!due(room, at)) return true;
          if (room.endedAt !== null) return false;
          close(room, "owner_left", at);
          closed.push(room.id);
          return true;
        });
        return closed;
      });
      for (const id of closed) certificates.delete(id);
    },
  };
}
