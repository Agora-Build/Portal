// The voice AI's written words, as Agora sends them over a call's data stream, and the lines a page shows for them. No DOM.
const WHOLE = /^[0-9]+$/;
const KINDS = new Map([["user.transcription", "u"], ["assistant.transcription", "a"]]);

// Joins "id|part|total|base64" parts (parts count from 1) into the JSON they carry. Anything malformed is ignored.
export function createAssembler() {
  const senders = new Map();
  return {
    push(uid, text) {
      const fields = typeof text === "string" ? text.split("|") : [];
      if (fields.length !== 4 || !fields[0] || !WHOLE.test(fields[1]) || !WHOLE.test(fields[2])) return null;
      const [id, , , data] = fields, part = Number(fields[1]), total = Number(fields[2]);
      if (part < 1 || part > total || total > 64) return null;
      if (!senders.has(uid)) senders.set(uid, new Map());
      const pending = senders.get(uid);
      let message = pending.get(id);
      if (message?.total !== total) {
        pending.delete(id);
        if (pending.size >= 32) pending.delete(pending.keys().next().value);
        pending.set(id, (message = { total, parts: new Map() }));
      }
      message.parts.set(part, data);
      if (message.parts.size < total) return null;
      pending.delete(id);
      try {
        const bytes = Uint8Array.from(atob(Array.from({ length: total }, (_, index) => message.parts.get(index + 1)).join("")), (char) => char.charCodeAt(0));
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        return value && typeof value === "object" && !Array.isArray(value) ? value : null;
      } catch { return null; }
    }
  };
}

// One line for each turn of each speaker, in the order the turns first appeared. A turn's new text replaces its old,
// and its line keeps the speaker it first got. Lines are kept per channel too: a voice AI restarted on a room's new
// channel counts its turns from the start again.
export function createWords({ nameOf }) {
  const lines = new Map();
  return {
    apply(voiceUid, message, channel = "") {
      const kind = KINDS.get(message?.object), turn = message?.turn_id;
      const text = typeof message?.text === "string" ? message.text.trim() : "";
      // Words that begin with "[" are notes to the voice AI, not speech.
      const key = kind && (typeof turn === "number" || typeof turn === "string") && text && !text.startsWith("[") ? (channel && channel + ":") + voiceUid + ":" + kind + ":" + turn : null;
      const speaker = key && (lines.get(key)?.speaker ?? (kind === "u" ? nameOf(voiceUid) : "Voice AI"));
      if (key && speaker != null) {
        lines.set(key, { key, speaker, text });
        if (lines.size > 200) lines.delete(lines.keys().next().value);
      }
      return [...lines.values()];
    }
  };
}
