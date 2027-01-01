// Discussion rooms (docs/design.md §3.17): making a room, the owner's devices entering, guests joining through the
// link, beats and leaving, whom the voice AI hears and guests asking for it, the link, taking a guest out, ending, and
// the sweep that ends rooms past their hour or without an owner and purges ended ones. Every room is on the server's
// own Agora project: `agora` is agoraConfig's { appId, certificate, ready }, from AGORA_APP_ID and AGORA_APP_CERTIFICATE.
import { randomInt, randomUUID } from "node:crypto";
import { AppError } from "../store.mjs";
import { LIMITS, channelFor, hashToken, newSecret, newUid, utcDay } from "./model.mjs";
import { cleanName, fitName, uniqueName } from "./names.mjs";
import { signFor } from "./tokens.mjs";

const badRequest = (sentence) => new AppError(422, sentence, { code: "bad_request" });
const unavailable = () => new AppError(503, "Discussion rooms aren't available on this server right now.", { code: "agora_unavailable" });
const notFound = () => new AppError(404, "This discussion room was not found.", { code: "not_found" });
const ended = (reason) => new AppError(410, "This discussion has ended.", { code: "ended", reason });
const lost = () => new AppError(410, "You are no longer in this discussion.", { code: "lost" });
const linkOff = () => new AppError(403, "This link doesn't open a discussion.", { code: "link_off" });
const takenOut = () => new AppError(410, "You were taken out of this discussion.", { code: "taken_out" });
const notInRoom = () => new AppError(404, "This person is not in the discussion.", { code: "not_found" });
// Thrown inside the service for a live room that must end now. The store drops a transaction that throws, so the
// request then ends the room in a transaction of its own and answers why.
class Overdue extends Error { constructor(id) { super("This discussion room is past its end."); this.id = id; } }

// The room while it lives. Every request about an ended room answers its reason; a room no longer kept was ended by
// its owner; a room that must end has ended even before the sweep comes.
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
// A room lasts at most an hour from when it was made.
const closesAt = (room) => room.createdAt + LIMITS.roomMs;

// Null while an owner lease runs. Otherwise when the room ends: 5 minutes after the last owner lease ended, or after the
// room was made if no owner ever entered. Owner rows stay while the room lives, so their leases tell.
function endsAt(room, at) {
  const owners = room.people.filter((row) => row.role === "owner");
  if (owners.some((row) => row.leaseExpiresAt > at)) return null;
  return owners.length ? Math.max(...owners.map((row) => row.leaseExpiresAt)) + LIMITS.ownerGoneMs : room.createdAt + LIMITS.neverEnteredMs;
}

// Why a live room must end now, or null: no owner came back in time (owner_left), or its hour is up (time_limit).
// owner_left is looked at first, so a room whose owner left before the hour ends with the reason that came first.
function overdue(room, at) {
  const ends = endsAt(room, at);
  if (ends !== null && at >= ends) return "owner_left";
  return at >= closesAt(room) ? "time_limit" : null;
}

// Whether the sweep has work: a live room to end, or an ended room to purge.
function due(room, at) {
  if (room.endedAt !== null) return at >= room.endedAt + LIMITS.purgeMs;
  return overdue(room, at) !== null;
}

// Nothing about the people is kept once a room has ended. Its link hash stays until the purge, so the link answers
// that the room has ended.
const close = (room, reason, at) => Object.assign(room, { endedAt: at, endReason: reason, hears: null, people: [], removed: [] });

export function createDiscussions({ store, agora, secret, siteUrl, now = Date.now, random = randomInt, roomsPerDay = LIMITS.roomsPerDay }) {
  // Ends the room if it must end now, and answers the reason it ended with; null when an owner came back meanwhile.
  function finish(id) {
    return store.transaction((state) => {
      const at = now(), room = state.discussions.find((entry) => entry.id === id);
      if (!room) return "ended_by_owner";
      if (room.endedAt !== null) return room.endReason;
      const why = overdue(room, at);
      if (why) close(room, why, at);
      return why;
    });
  }
  // Every request about a room. One that finds the room must end ends it and answers why; if an owner came back in the
  // moment it looked, it is made again.
  const request = (work) => async (...input) => {
    for (;;) {
      try { return await work(...input); } catch (error) {
        if (!(error instanceof Overdue)) throw error;
        const reason = await finish(error.id);
        if (reason) throw ended(reason);
      }
    }
  };

  // One open room per owner, and at most roomsPerDay made in one UTC day, ended or not.
  function mayCreate(state, ownerId, at) {
    const own = state.discussions.filter((room) => room.ownerId === ownerId);
    const open = own.find((room) => room.endedAt === null);
    if (open) throw new AppError(409, "You already have an open discussion room.", { code: "room_open", id: open.id });
    const today = utcDay(at);
    if (own.filter((room) => utcDay(room.createdAt) === today).length >= roomsPerDay) throw new AppError(429, "You have made as many discussion rooms today as one day allows.", { code: "daily_limit" });
  }

  const linkFor = (token) => siteUrl + "/stoa/j/" + token;
  const ownerName = (state, ownerId) => fitName(state.accounts.find((account) => account.id === ownerId)?.name) || "the owner";
  // A token on the server's project, ending with the room's hour (but given at least renewBelowS seconds).
  const sign = (kind, room, uid, at) => {
    if (!agora.ready) throw unavailable();
    return signFor(kind, { appId: agora.appId, certificate: agora.certificate, channel: channelFor(secret, room.id, room.epoch), uid, now: at, until: closesAt(room) });
  };

  // A token for the person's own uid on the room's channel now; the row keeps when it ends and its epoch.
  function issue(room, person, at) {
    const signed = sign(person.role, room, person.uid, at);
    Object.assign(person, { tokenExpiresAt: signed.expiresAt, epochSeen: room.epoch });
    return signed;
  }

  // A new row with its own uid, unused in the room and never the room's voice uid, a lease and a token. Only hashes are
  // kept.
  function seat(room, { name, role, guestHash }, at) {
    const uid = newUid(new Set([room.voice, ...room.people.map((row) => row.uid)]), random);
    const lease = newSecret(32);
    const person = { uid, name, role, leaseHash: hashToken(lease), leaseExpiresAt: at + LIMITS.leaseMs, tokenExpiresAt: null, epochSeen: null, ...(guestHash ? { guestHash } : {}) };
    room.people.push(person);
    return { person, lease, signed: issue(room, person, at) };
  }

  function entryFor(state, room, person, lease, signed, at) {
    return {
      id: room.id, lease, epoch: room.epoch, appId: agora.appId, channel: channelFor(secret, room.id, room.epoch), voice: room.voice, hears: heard(room, at), voiceAI: true,
      ...(person.role === "owner" ? { linkOn: room.linkHash !== null } : {}),
      owner: ownerName(state, room.ownerId), endsAt: endsAt(room, at), closesAt: closesAt(room),
      me: { uid: person.uid, ...signed },
      people: live(room, at).map(({ uid, name, role, asks }) => ({ uid, name, role, ...(asks ? { asks } : {}) })),
    };
  }

  return {
    // The owner's open room that must end is ended in the same write, before the new one is made. Nothing in the body
    // is read yet.
    async create(ownerId) {
      if (!agora.ready) throw unavailable();
      const link = newSecret(24);
      return store.transaction((state) => {
        const at = now();
        for (const room of state.discussions) if (room.ownerId === ownerId && room.endedAt === null && due(room, at)) close(room, overdue(room, at), at);
        mayCreate(state, ownerId, at);
        const room = { id: randomUUID(), ownerId, epoch: 0, voice: newUid(new Set(), random), hears: null, linkHash: hashToken(link), createdAt: at, endedAt: null, endReason: null, removed: [], people: [] };
        state.discussions.push(room);
        return { id: room.id, link: linkFor(link), linkOn: true };
      });
    },
    // Each of the owner's devices that enters is its own owner row, with the owner's name, taking no guest's seat.
    enter: request(async (ownerId, id) => store.transaction((state) => {
      const at = now(), room = ownedRoom(state, ownerId, id, at);
      const { person, lease, signed } = seat(room, { name: ownerName(state, ownerId), role: "owner" }, at);
      return entryFor(state, room, person, lease, signed, at);
    })),
    // Seats and names count only live rows; the name is made unique inside the transaction, so two at once differ.
    join: request(async (input) => {
      const token = input?.token;
      const linkHash = typeof token === "string" ? hashToken(token) : null;
      return store.transaction((state) => {
        const at = now(), linked = linkHash && state.discussions.find((entry) => entry.linkHash === linkHash);
        if (!linked) throw linkOff();
        const room = liveRoom(state, linked.id, at), present = live(room, at);
        const name = cleanName(input?.name);
        if (!name) throw new AppError(422, "Type a name of up to 40 characters.", { code: "name" });
        if (present.filter((row) => row.role === "guest").length >= LIMITS.guests) throw new AppError(409, "This discussion is full.", { code: "full" });
        const guestToken = newSecret(32);
        const { person, lease, signed } = seat(room, { name: uniqueName(name, present.map((row) => row.name)), role: "guest", guestHash: hashToken(guestToken) }, at);
        return { entry: entryFor(state, room, person, lease, signed, at), guestToken };
      });
    }),
    // A new lease, and a new token when the room's epoch is past the row's last token or isn't the caller's (the
    // answer that carried the new token may have been lost), when the caller asks with `renew: true` (its token is
    // about to end), or when fewer than renewBelowS seconds are left on it and it ends before the room's hour (a new one
    // couldn't last longer). Without Agora's settings a beat whose token is only due goes on without one; a new channel
    // always comes with its token.
    beat: request(async (id, who, input) => {
      const { lease, epoch, renew: asked } = input || {};
      return store.transaction((state) => {
        const at = now();
        liveRoom(state, id, at);
        if (!Number.isInteger(epoch) || epoch < 0) throw badRequest("Send the epoch of your last entry.");
        const { room, person } = attending(state, id, who, lease, at);
        const moved = person.epochSeen < room.epoch || epoch !== room.epoch;
        const due = asked === true || (person.tokenExpiresAt - at < LIMITS.renewBelowS * 1000 && person.tokenExpiresAt < closesAt(room));
        if (moved && !agora.ready) throw unavailable();
        person.leaseExpiresAt = at + LIMITS.leaseMs;
        const renew = agora.ready && (moved || due);
        return entryFor(state, room, person, lease, renew ? issue(room, person, at) : null, at);
      });
    }),
    leave: request(async (id, who, input) => {
      await store.transaction((state) => {
        const at = now();
        attending(state, id, who, input?.lease, at).person.leaseExpiresAt = at;
      });
    }),
    // Whom the voice AI hears: anybody in the room, or nobody (null). Naming somebody clears their ask and answers a
    // token for the room's voice uid; nobody needs no token.
    voice: request(async (ownerId, id, input) => store.transaction((state) => {
      const at = now(), room = ownedRoom(state, ownerId, id, at), hears = input?.hears;
      if (hears !== null && !live(room, at).some((row) => row.uid === hears)) throw badRequest("Name somebody in this discussion.");
      const signed = hears === null ? {} : sign("voice", room, room.voice, at);
      room.hears = hears;
      for (const row of room.people) if (row.uid === hears) delete row.asks;
      return { epoch: room.epoch, appId: agora.appId, channel: channelFor(secret, room.id, room.epoch), voice: { uid: room.voice, hears, ...signed } };
    })),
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
        if (!person) throw notInRoom();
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
      return { ended: true };
    }),
    // Every 15 seconds: ends rooms past their hour or whose owners have been gone too long, and purges rooms ended 48
    // hours ago. It writes only when a room is due.
    async sweep() {
      if (!(await store.snapshot()).discussions.some((room) => due(room, now()))) return;
      await store.transaction((state) => {
        const at = now();
        state.discussions = state.discussions.filter((room) => {
          if (!due(room, at)) return true;
          if (room.endedAt !== null) return false;
          close(room, overdue(room, at), at);
          return true;
        });
      });
    },
  };
}
