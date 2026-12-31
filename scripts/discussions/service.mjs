// Discussion rooms (docs/design.md §3.17): making a room, the owner's devices entering, guests joining through the
// link, beats and leaving. The project's certificate is held only in this process's memory, keyed by room id.
import { randomInt, randomUUID } from "node:crypto";
import { AppError } from "../store.mjs";
import { LIMITS, channelFor, hashToken, newSecret, newUid, utcDay } from "./model.mjs";
import { cleanName, fitName, uniqueName } from "./names.mjs";
import { signFor } from "./tokens.mjs";

const PROJECT_ID_MAX = 128;
const badProject = () => new AppError(422, "Choose an Agora project.", { code: "bad_request" });
const notFound = () => new AppError(404, "This discussion room was not found.", { code: "not_found" });
const ended = (reason) => new AppError(410, "This discussion has ended.", { code: "ended", reason });
const lost = () => new AppError(410, "You are no longer in this discussion.", { code: "lost" });
const linkOff = () => new AppError(403, "This link doesn't open a discussion.", { code: "link_off" });

// Console's refusals as the codes the apps read. Its own sentences stay out: the apps say what to do.
function consoleError(error) {
  switch (error?.status) {
    case 401: return new AppError(409, "Connect Agora Console again.", { code: "connect_agora" });
    case 403: return new AppError(409, "Connect Agora Console first.", { code: "connect_agora" });
    case 404: return new AppError(404, "This Agora project was not found in your account.", { code: "no_project" });
    case 422: return badProject();
    case 503: return new AppError(503, "Agora Console can't be reached right now.", { code: "agora_unavailable" });
    default: return error;
  }
}

// The room while it lives. Every request about an ended room answers its reason; a room no longer kept was ended by
// its owner.
function liveRoom(state, id) {
  const room = state.discussions.find((entry) => entry.id === id);
  if (!room) throw ended("ended_by_owner");
  if (room.endedAt !== null) throw ended(room.endReason);
  return room;
}

function ownedRoom(state, ownerId, id) {
  const room = liveRoom(state, id);
  if (room.ownerId !== ownerId) throw notFound();
  return room;
}

// The caller's own row, found by its lease, while the lease lives: for an owner among the owner rows of their own
// room, for a guest the row of their guest token.
function attending(state, id, who, lease, at) {
  const room = liveRoom(state, id);
  const guestHash = typeof who?.guestToken === "string" ? hashToken(who.guestToken) : null;
  const mine = (row) => who?.ownerId ? row.role === "owner" && room.ownerId === who.ownerId : guestHash !== null && row.guestHash === guestHash;
  const leaseHash = typeof lease === "string" ? hashToken(lease) : null;
  const person = leaseHash && room.people.find((row) => row.leaseHash === leaseHash && mine(row));
  if (!person || person.leaseExpiresAt <= at) throw lost();
  return { room, person };
}

const live = (room, at) => room.people.filter((row) => row.leaseExpiresAt > at);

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
    const fetching = fetchCertificate(room.ownerId, room.projectId).then(({ certificate }) => certificate).catch((error) => {
      if (certificates.get(room.id) === fetching) certificates.delete(room.id);
      throw error;
    });
    certificates.set(room.id, fetching);
    return fetching;
  }

  // One open room per owner, and at most roomsPerDay made in one UTC day, ended or not.
  function mayCreate(state, ownerId) {
    const own = state.discussions.filter((room) => room.ownerId === ownerId);
    const open = own.find((room) => room.endedAt === null);
    if (open) throw new AppError(409, "You already have an open discussion room.", { code: "room_open", id: open.id });
    const today = utcDay(now());
    if (own.filter((room) => utcDay(room.createdAt) === today).length >= roomsPerDay) throw new AppError(429, "You have made as many discussion rooms today as one day allows.", { code: "daily_limit" });
  }

  const ownerName = (state, ownerId) => fitName(state.accounts.find((account) => account.id === ownerId)?.name) || "the owner";

  // A token for the person's own uid on the room's channel now; the row keeps when it ends and its epoch.
  function issue(room, person, certificate, at) {
    const signed = signFor(person.role, { appId: room.appId, certificate, channel: channelFor(secret, room.id, room.epoch), uid: person.uid, now: at });
    Object.assign(person, { tokenExpiresAt: signed.expiresAt, epochSeen: room.epoch });
    return signed;
  }

  // A new row with its own uid and voice uid, both unused in the room, a lease and a token. Only hashes are kept.
  function seat(room, { name, role, guestHash }, certificate, at) {
    const taken = new Set(room.people.flatMap((row) => [row.uid, row.voice]));
    const uid = newUid(taken, random);
    const voice = newUid(taken.add(uid), random);
    const lease = newSecret(32);
    const person = { uid, voice, name, role, leaseHash: hashToken(lease), leaseExpiresAt: at + LIMITS.leaseMs, tokenExpiresAt: null, epochSeen: null, ...(guestHash ? { guestHash } : {}) };
    room.people.push(person);
    return { person, lease, signed: issue(room, person, certificate, at) };
  }

  function entryFor(state, room, person, lease, signed, at) {
    return {
      id: room.id, lease, epoch: room.epoch, appId: room.appId, channel: channelFor(secret, room.id, room.epoch), voiceAI: true,
      ...(person.role === "owner" ? { linkOn: room.linkHash !== null } : {}),
      owner: ownerName(state, room.ownerId), endsAt: null,
      me: { uid: person.uid, ...signed },
      people: live(room, at).map(({ uid, name, role, voice }) => ({ uid, name, role, voice })),
    };
  }

  return {
    // The limits are checked before Console is asked, and again when the room is written.
    async create(ownerId, input) {
      const projectId = input?.projectId;
      if (typeof projectId !== "string" || !projectId || projectId.length > PROJECT_ID_MAX) throw badProject();
      mayCreate(await store.snapshot(), ownerId);
      const { appId, certificate } = await fetchCertificate(ownerId, projectId);
      const link = newSecret(24);
      const id = await store.transaction((state) => {
        mayCreate(state, ownerId);
        const room = { id: randomUUID(), ownerId, projectId, appId, epoch: 0, linkHash: hashToken(link), createdAt: now(), endedAt: null, endReason: null, ownerLeftAt: null, removed: [], people: [] };
        state.discussions.push(room);
        return room.id;
      });
      certificates.set(id, Promise.resolve(certificate));
      return { id, link: siteUrl + "/stoa/j/" + link, linkOn: true };
    },
    // Each of the owner's devices that enters is its own owner row, with the owner's name, taking no guest's seat.
    async enter(ownerId, id) {
      const certificate = await certificateFor(ownedRoom(await store.snapshot(), ownerId, id));
      return store.transaction((state) => {
        const at = now(), room = ownedRoom(state, ownerId, id);
        const { person, lease, signed } = seat(room, { name: ownerName(state, ownerId), role: "owner" }, certificate, at);
        return entryFor(state, room, person, lease, signed, at);
      });
    },
    // Seats and names count only live rows; the name is made unique inside the transaction, so two at once differ.
    async join(input) {
      const token = input?.token;
      const linkHash = typeof token === "string" ? hashToken(token) : null;
      const linked = (state) => {
        const room = linkHash && state.discussions.find((entry) => entry.linkHash === linkHash);
        if (!room) throw linkOff();
        if (room.endedAt !== null) throw ended(room.endReason);
        return room;
      };
      const room = linked(await store.snapshot());
      const name = cleanName(input?.name);
      if (!name) throw new AppError(422, "Type a name of up to 40 characters.", { code: "name" });
      const certificate = await certificateFor(room);
      return store.transaction((state) => {
        const at = now(), room = linked(state), present = live(room, at);
        if (present.filter((row) => row.role === "guest").length >= LIMITS.guests) throw new AppError(409, "This discussion is full.", { code: "full" });
        const guestToken = newSecret(32);
        const { person, lease, signed } = seat(room, { name: uniqueName(name, present.map((row) => row.name)), role: "guest", guestHash: hashToken(guestToken) }, certificate, at);
        return { entry: entryFor(state, room, person, lease, signed, at), guestToken };
      });
    },
    // A new lease, and a new token only when fewer than renewBelowS seconds are left on it, or when the room's epoch
    // is past the row's last token or isn't the caller's (the answer that carried the new token may have been lost).
    async beat(id, who, input) {
      const { lease, epoch } = input || {};
      const state = await store.snapshot();
      liveRoom(state, id);
      if (!Number.isInteger(epoch) || epoch < 0) throw new AppError(422, "Send the epoch of your last entry.", { code: "bad_request" });
      const certificate = await certificateFor(attending(state, id, who, lease, now()).room);
      return store.transaction((state) => {
        const at = now(), { room, person } = attending(state, id, who, lease, at);
        person.leaseExpiresAt = at + LIMITS.leaseMs;
        const renew = person.tokenExpiresAt - at < LIMITS.renewBelowS * 1000 || person.epochSeen < room.epoch || epoch !== room.epoch;
        return entryFor(state, room, person, lease, renew ? issue(room, person, certificate, at) : null, at);
      });
    },
    async leave(id, who, input) {
      await store.transaction((state) => {
        const at = now();
        attending(state, id, who, input?.lease, at).person.leaseExpiresAt = at;
      });
    },
  };
}
