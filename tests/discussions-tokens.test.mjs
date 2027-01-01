import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import accessToken2 from "agora-token/src/AccessToken2.js";
import { buildRtcToken, decodeToken, verifyTokenSignature } from "../scripts/atem-core.mjs";
import { signFor } from "../scripts/discussions/tokens.mjs";

const { AccessToken2, ServiceRtc } = accessToken2;
const appId = "0123456789abcdef0123456789abcdef", certificate = "abcdef0123456789abcdef0123456789";
const channel = "ab-d-0123456789abcdef01234567", uid = 1203, now = 1800000000999;
const input = { appId, certificate, channel, uid, now };
const rtc = (privileges) => ({ service_type: 1, privileges, details: { kind: "rtc", channel, account: "1203" } });
const EXPECTED = {
  owner: { ttl: 1800, services: [rtc({ 1: 1800, 2: 1800, 3: 1800 })] },
  guest: { ttl: 600, services: [rtc({ 1: 600, 2: 600 })] },
  voice: { ttl: 1800, services: [rtc({ 1: 1800, 2: 1800, 4: 1800 }), { service_type: 2, privileges: { 1: 1800 }, details: { kind: "rtm", user_id: "1203" } }] },
};

for (const [kind, { ttl, services }] of Object.entries(EXPECTED)) {
  test(kind + " tokens carry only the granted privileges", () => {
    const { token, expiresAt } = signFor(kind, input);
    const decoded = decodeToken(token);
    assert.deepEqual(decoded.services, services);
    assert.equal(decoded.app_id, appId);
    assert.equal(decoded.issued_at, 1800000000);
    assert.equal(decoded.expire, ttl);
    assert.equal(expiresAt, now + ttl * 1000);
    assert.equal(verifyTokenSignature(token, certificate), true);
    assert.equal(verifyTokenSignature(token, "f".repeat(32)), false);
  });
}

test("a token ends at `until` when that comes first, but lasts at least 180 seconds", () => {
  const lasting = (kind, until) => { const { token, expiresAt } = signFor(kind, { ...input, until }); return [decodeToken(token).expire, decodeToken(token).services[0].privileges[1], expiresAt - now]; };
  assert.deepEqual(lasting("owner", now + 600000), [600, 600, 600000]);
  // Rounded up to a whole second, so the token reaches `until`.
  assert.deepEqual(lasting("voice", now + 600001), [601, 601, 601000]);
  assert.deepEqual(lasting("guest", now + 3600000), [600, 600, 600000]);
  assert.deepEqual(lasting("owner", now + 60000), [180, 180, 180000]);
  assert.deepEqual(lasting("guest", now - 5000), [180, 180, 180000]);
});

// The token strings differ (Node's zlib compresses differently from atem-core's), so compare what they carry: signature and content.
const unpacked = (token) => inflateSync(Buffer.from(token.slice(3), "base64"));

test("agora-token encodes as atem-core does, byte for byte", () => {
  const issuedAt = 1800000000, salt = 12345, ttl = 600;
  const access = new AccessToken2(appId, certificate, issuedAt, ttl);
  access.salt = salt; // the constructor draws a random one and takes none
  const service = new ServiceRtc(channel, uid);
  for (const privilege of [ServiceRtc.kPrivilegeJoinChannel, ServiceRtc.kPrivilegePublishAudioStream, ServiceRtc.kPrivilegePublishVideoStream, ServiceRtc.kPrivilegePublishDataStream]) service.add_privilege(privilege, ttl);
  access.add_service(service);
  assert.deepEqual(unpacked(access.build()), unpacked(buildRtcToken({ appId, certificate, channel, uid, role: "explicit", tokenExpire: ttl, privilegeExpire: ttl, join: ttl, audio: ttl, video: ttl, data: ttl, issuedAt, salt })));
});

test("a token is for one uid from 1 to 2147483647", () => {
  for (const bad of [0, 2147483648, -1, 1.5, "1203", undefined]) assert.throws(() => signFor("guest", { ...input, uid: bad }), RangeError, String(bad));
  for (const good of [1, 2147483647]) assert.equal(decodeToken(signFor("guest", { ...input, uid: good }).token).services[0].details.account, String(good));
});

test("an app id or certificate that can't sign answers 503 without naming it", () => {
  for (const broken of [{ certificate: "not-a-certificate" }, { appId: "not-an-app-id" }, { certificate: undefined }]) {
    assert.throws(() => signFor("owner", { ...input, ...broken }), { status: 503, message: "Agora tokens can't be made right now.", details: { code: "agora_unavailable" } });
  }
});
