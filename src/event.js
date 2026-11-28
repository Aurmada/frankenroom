// RoomEvent schema: sources, kinds, sanitisation, validation.
// Pure module: no I/O.

export const SOURCES = ['human', 'agent', 'mcp', 'a2a', 'ticket', 'sensor', 'warden', 'system'];

export const KINDS = ['message', 'signal', 'anomaly', 'ticket', 'proposal', 'decision', 'action'];

export const BODY_MAX = 500;
export const ACTOR_MAX = 60;
export const DATA_MAX_BYTES = 4096;

/** Typed error for malformed inbound payloads. `status` is an HTTP status code. */
export class StitchError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'StitchError';
    this.status = status;
  }
}

/** Strip HTML tags and control characters, collapse leftover whitespace. */
export function stripText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, '') // HTML tags
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // control chars (keep \t \n \r)
    .trim();
}

function cap(str, max) {
  return str.length > max ? str.slice(0, max) : str;
}

/** Enforce the RoomEvent caps (Req 1.3-1.4). Returns a new event object. */
export function sanitize(event) {
  const out = { ...event };
  out.body = cap(stripText(out.body ?? ''), BODY_MAX);
  out.actor = cap(stripText(out.actor ?? ''), ACTOR_MAX);
  const room = stripText(out.room ?? '');
  out.room = room.length > 120 ? room.slice(0, 120) : room;
  if (typeof out.ts !== 'number' || !Number.isFinite(out.ts)) {
    out.ts = Date.now();
  }
  let data = out.data;
  if (data === undefined || data === null) {
    data = {};
  }
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      data = { raw: data };
    }
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    data = { value: data };
  }
  let json;
  try {
    json = JSON.stringify(data);
  } catch {
    json = String(data);
  }
  if (json === undefined) json = '{}';
  out.data = json.length > DATA_MAX_BYTES ? { truncated: true } : data;
  return out;
}

/** Validate a RoomEvent against the schema. Returns `{ ok, errors[] }`. */
export function validate(event) {
  const errors = [];
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { ok: false, errors: ['event must be an object'] };
  }
  if (typeof event.room !== 'string' || event.room.length === 0) {
    errors.push('room must be a non-empty string');
  }
  if (!SOURCES.includes(event.source)) {
    errors.push(`source must be one of {${SOURCES.join(', ')}}`);
  }
  if (!KINDS.includes(event.kind)) {
    errors.push(`kind must be one of {${KINDS.join(', ')}}`);
  }
  if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) {
    errors.push('ts must be a finite number');
  }
  if (typeof event.actor !== 'string') {
    errors.push('actor must be a string');
  }
  if (typeof event.body !== 'string') {
    errors.push('body must be a string');
  }
  if (event.body && event.body.length > BODY_MAX) {
    errors.push(`body must be at most ${BODY_MAX} characters`);
  }
  if (event.actor && event.actor.length > ACTOR_MAX) {
    errors.push(`actor must be at most ${ACTOR_MAX} characters`);
  }
  if (event.data !== undefined && event.data !== null) {
    const json = JSON.stringify(event.data);
    if (json === undefined || json.length > DATA_MAX_BYTES) {
      errors.push(`data must serialise to at most ${DATA_MAX_BYTES} bytes`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Build a sanitised RoomEvent. Throws StitchError on schema violations. */
export function makeEvent({ room, source, kind, ts, actor, body, data }) {
  if (!SOURCES.includes(source)) {
    throw new StitchError(`unknown source: ${JSON.stringify(source)}`);
  }
  if (!KINDS.includes(kind)) {
    throw new StitchError(`unknown kind: ${JSON.stringify(kind)}`);
  }
  if (typeof room !== 'string' || room.trim() === '') {
    throw new StitchError('room is required');
  }
  const event = sanitize({
    id: null,
    room,
    ts: typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now(),
    source,
    kind,
    actor: actor ?? source,
    body: body ?? '',
    data: data ?? {},
  });
  const check = validate(event);
  if (!check.ok) {
    throw new StitchError(check.errors.join('; '));
  }
  return event;
}
