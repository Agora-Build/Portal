// Room tokens (docs/design.md §3.17), built with agora-token: atem-core's explicit mode needs every privilege, and these omit some.
import accessToken2 from "agora-token/src/AccessToken2.js"; // the package root exports neither the class nor its services
import { AppError } from "../store.mjs";
import { LIMITS } from "./model.mjs";

const { AccessToken2, ServiceRtc, ServiceRtm } = accessToken2;
const { kPrivilegeJoinChannel: JOIN, kPrivilegePublishAudioStream: AUDIO, kPrivilegePublishVideoStream: VIDEO, kPrivilegePublishDataStream: DATA } = ServiceRtc;
const GRANTS = { owner: [JOIN, AUDIO, VIDEO], guest: [JOIN, AUDIO], voice: [JOIN, AUDIO, DATA] };

// A token for one uid in `channel`, valid from `now` (ms) for the kind's lifetime, cut to end at `until` (ms, the room's
// hour, rounded up to a whole second) but never shorter than renewBelowS seconds, so a token given near the end isn't renewed at once. A voice token
// also logs the uid into RTM.
export function signFor(kind, { appId, certificate, channel, uid, now, until = Infinity }) {
  // 0 would mean "any user" in a token, and the Station refuses anything past 2^31 - 1.
  if (!Number.isInteger(uid) || uid < 1 || uid > 0x7fffffff) throw new RangeError("A room token needs a uid from 1 to 2147483647.");
  // Rounded up, so a token cut to `until` reaches it and a beat doesn't renew it again.
  const ttl = Math.max(LIMITS.renewBelowS, Math.min(LIMITS.ttl[kind], Math.ceil((until - now) / 1000)));
  let token = "";
  try {
    const access = new AccessToken2(appId, certificate, Math.floor(now / 1000), ttl);
    const rtc = new ServiceRtc(channel, uid);
    for (const privilege of GRANTS[kind]) rtc.add_privilege(privilege, ttl);
    access.add_service(rtc);
    if (kind === "voice") {
      const rtm = new ServiceRtm(String(uid));
      rtm.add_privilege(ServiceRtm.kPrivilegeLogin, ttl);
      access.add_service(rtm);
    }
    token = access.build();
  } catch {
    // The library's own error is dropped: it could repeat what it was given.
  }
  if (!token) throw new AppError(503, "Agora tokens can't be made right now.", { code: "agora_unavailable" });
  return { token, expiresAt: now + ttl * 1000 };
}
