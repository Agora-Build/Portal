// The discussion room model (docs/design.md §3.17): limits, uids, channel names and secrets. Pure.
import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";

export const LIMITS = Object.freeze({
  guests: 7,
  roomsPerDay: 10,
  leaseMs: 60000,
  ownerGoneMs: 300000,
  neverEnteredMs: 300000,
  purgeMs: 172800000,
  roomMs: 3600000,
  renewBelowS: 180,
  ttl: Object.freeze({ owner: 1800, guest: 600, voice: 1800 }),
  joinTries: 20,
  joinWindowMs: 600000,
  ownerPerMinute: 60,
  guestPerMinute: 30,
  guestAddressPerMinute: 240,
});

// Random, from 1 to 2^31 - 1 (the Station refuses larger) and not yet in the room; 0 would mean "any user" in a token.
export function newUid(taken, random = randomInt) {
  let uid;
  do uid = random(1, 2 ** 31); while (uid === 0 || taken.has(uid));
  return uid;
}

export const channelFor = (secret, id, epoch) => "ab-d-" + createHmac("sha256", secret).update("discussion:" + id + ":" + epoch).digest("hex").slice(0, 24);
export const newSecret = (bytes) => randomBytes(bytes).toString("base64url");
export const hashToken = (token) => createHash("sha256").update(token).digest("hex");
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
