// RFC 8428 SenML (JSON representation) -> signal RoomEvents.
// Pure function: (pack, {room}) -> RoomEvent[]. No I/O.

import { makeEvent, StitchError } from '../event.js';

const MAX_RECORDS = 100;

const VALUE_FIELDS = ['v', 'vs', 'vb', 'vd'];

// Minimum Unix timestamp (seconds) considered a plausible wall-clock time (2020-01-01).
const MIN_EPOCH_S = 1_577_836_800;

function isNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function recordValue(rec) {
  if (isNumber(rec.v)) return { value: rec.v, unitHint: null };
  if (typeof rec.vs === 'string') return { value: rec.vs, unitHint: null };
  if (typeof rec.vb === 'boolean') return { value: rec.vb, unitHint: null };
  if (typeof rec.vd === 'string') return { value: rec.vd, unitHint: null };
  return null;
}

function formatValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  return String(Number(value.toFixed(4)));
}

function isBaseRecord(rec) {
  // A base record carries base fields (bn/bt/bu/bv) and no value.
  return VALUE_FIELDS.every((f) => rec[f] === undefined);
}

/**
 * Parse a SenML pack (RFC 8428, JSON representation) into signal events.
 * Base fields (bn, bt, bu, bv) are resolved onto each subsequent record;
* records without a value field are skipped (base and version records).
 * Rejects non-array packs and packs longer than 100 records.
 */
export function parse(pack, { room, actor = 'device', baseName = '' } = {}) {
  if (!Array.isArray(pack)) {
    throw new StitchError('SenML pack must be a JSON array of records');
  }
  if (pack.length === 0) {
    throw new StitchError('SenML pack must contain at least one record');
  }
  if (pack.length > MAX_RECORDS) {
    throw new StitchError(`SenML pack exceeds ${MAX_RECORDS} records (${pack.length})`);
  }
  if (typeof room !== 'string' || room.trim() === '') {
    throw new StitchError('room is required');
  }

  const events = [];
  let bn = baseName;
  let bt = 0;
  let bu = null;
  let bv = 0;

  for (const rec of pack) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw new StitchError('SenML record must be an object');
    }
    // Resolve base fields (a record may both end a previous base and start a new one).
    const carriesBase = rec.bn !== undefined || rec.bt !== undefined || rec.bu !== undefined || rec.bv !== undefined;
    const value = recordValue(rec);
    const name = typeof rec.n === 'string' ? rec.n : null;
    if (carriesBase) {
      if (typeof rec.bn === 'string') bn = rec.bn;
      else if (rec.bn !== undefined) throw new StitchError('SenML base name (bn) must be a string');
      if (isNumber(rec.bt)) bt = rec.bt;
      else if (rec.bt !== undefined) throw new StitchError('SenML base time (bt) must be a number');
      if (typeof rec.bu === 'string') bu = rec.bu;
      else if (rec.bu !== undefined) throw new StitchError('SenML base unit (bu) must be a string');
      if (isNumber(rec.bv)) bv = rec.bv;
      else if (rec.bv !== undefined) throw new StitchError('SenML base value (bv) must be a number');
    }
    // A pure base / version record (no value, no name) just updates the base.
    if (!value && (isBaseRecord(rec) || name === null)) {
      continue;
    }
    if (!value) {
      // Has a name but no value field: skip (Req 2.2).
      continue;
    }
    const time = isNumber(rec.t) ? bt + rec.t : bt;
    const unit = typeof rec.u === 'string' ? rec.u : bu;
    const fullName = name !== null ? bn + name : bn;
    if (!fullName) {
      throw new StitchError('SenML record has no resolvable name (base bn and record n are both empty)');
    }
    const scaled = isNumber(value.value) && isNumber(bv) ? value.value + bv : value.value;

    // Keep the resolved SenML time as machine data, but store ts as wall clock
    // unless the resolved time is a plausible absolute epoch (> 2020-01-01).
    // The simulator emits bt = simulated seconds (small numbers like 216), which
    // must never become the event timestamp — the UI would render "12:05 AM".
    const ts = time >= MIN_EPOCH_S ? Math.round(time * 1000) : Date.now();

    events.push(
      makeEvent({
        room,
        source: 'sensor',
        kind: 'signal',
        ts,
        actor,
        body: `${fullName} = ${formatValue(scaled)}${unit ? ` ${unit}` : ''}`,
        data: {
          name: fullName,
          value: scaled,
          unit: unit ?? null,
          time,
          sim_t: time < MIN_EPOCH_S ? time : null,
        },
      })
    );
  }

  return events;
}
