// Engine: rooms, append(), propose(), decide(), actuation.
// Works over a tiny {all, first, run} db interface so the same code
// runs on Cloudflare D1 and node:sqlite in tests.
//
// db interface:
//   all(sql, ...params)         -> Array of row objects
//   first(sql, ...params)       -> row object | null
//   run(sql, ...params)         -> void
//   runMeta(sql, ...params)     -> { changes: number } (optional; falls back to run)
//
// Concurrency: every write to rooms.sim uses compare-and-swap (CAS) via
//   UPDATE rooms SET sim=? WHERE id=? AND sim=<old-json>
// If another writer updated sim first (changes=0), the caller re-reads and
// re-applies the pure transformation (max MAX_CAS_RETRIES attempts). This
// prevents the tick→fault lost-update race described in the live-test defect.
// Tick additionally guards last_tick in its WHERE so two concurrent tabs
// cannot double-tick (the loser gets ticked:false without inserting events).

import { makeEvent, sanitize, StitchError } from './event.js';
import { initial as simInitial, step as simStep, applyCommand, injectFault, toSenML } from './sim.js';
import { detectAnomalies } from './rules.js';
import { parse as parseSenML } from './stitches/senml.js';

const ROOM_ID_RE = /^[a-z0-9-]{3,40}$/;

// Keep at most this many signal events per room (delete older ones on tick)
const MAX_SIGNAL_EVENTS = 400;

// Maximum attempts for optimistic CAS retries on rooms.sim writes
const MAX_CAS_RETRIES = 3;

// ── Compare-and-swap helpers ──────────────────────────────────────────────────

/**
 * Apply a pure sim transformation with up to MAX_CAS_RETRIES CAS retries.
 * `transformFn(sim) -> newSim` must be a pure function of the current state.
 * If a concurrent writer changed sim first (changes = 0), the new state is
 * re-read and the transformation re-applied on top of it, so fault and
 * command writes always win eventually.
 */
async function withSimCAS(db, roomId, transformFn) {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const row = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
    if (!row) throw new StitchError(`Room "${roomId}" not found`, 404);

    const oldJson = row.sim ?? JSON.stringify(simInitial());
    const newSim = transformFn(simState(row));
    const newJson = JSON.stringify(newSim);

    if (typeof db.runMeta === 'function') {
      const meta = await db.runMeta(
        'UPDATE rooms SET sim = ? WHERE id = ? AND sim = ?',
        newJson, roomId, oldJson,
      );
      if ((meta?.changes ?? 0) > 0) return newSim;
    } else {
      // No runMeta: cannot detect the conflict, write optimistically
      await db.run(
        'UPDATE rooms SET sim = ? WHERE id = ? AND sim = ?',
        newJson, roomId, oldJson,
      );
      return newSim;
    }
    // CAS lost – loop and re-read
  }
  throw new StitchError('Room is busy, could not update sim state', 503);
}

// ── Schema bootstrap (for node:sqlite in tests) ───────────────────────────────

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rooms (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  sim         TEXT    NOT NULL DEFAULT '{}',
  last_tick   INTEGER NOT NULL DEFAULT 0,
  warden_at   INTEGER NOT NULL DEFAULT 0,
  warden_json TEXT    NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  room    TEXT    NOT NULL,
  ts      INTEGER NOT NULL,
  source  TEXT    NOT NULL,
  kind    TEXT    NOT NULL,
  actor   TEXT    NOT NULL DEFAULT '',
  body    TEXT    NOT NULL DEFAULT '',
  data    TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_room_id ON events (room, id);
CREATE TABLE IF NOT EXISTS proposals (
  id          TEXT    PRIMARY KEY,
  room        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  by_source   TEXT    NOT NULL,
  by_actor    TEXT    NOT NULL DEFAULT '',
  action      TEXT    NOT NULL,
  target      TEXT,
  params      TEXT    NOT NULL DEFAULT '{}',
  rationale   TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'pending',
  decided_by  TEXT,
  decided_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_proposals_room ON proposals (room, created_at);
`;

// ── Room helpers ──────────────────────────────────────────────────────────────

function simState(room) {
  try {
    return JSON.parse(room.sim) ?? simInitial();
  } catch {
    return simInitial();
  }
}

/**
 * Ensure the room exists, creating it with an initial sim state if needed.
 * Race-safe: uses INSERT OR IGNORE so concurrent callers never produce a
 * duplicate-key error. The greeting is seeded only when this call actually
 * inserted the row (detected via db.runMeta or a re-select row-count check).
 * Returns the room row (always has .sim, .last_tick, .warden_at).
 */
export async function ensureRoom(db, roomId, name) {
  if (!ROOM_ID_RE.test(roomId)) {
    throw new StitchError(`Invalid room id: "${roomId}"`, 400);
  }

  const now = Date.now();
  const initSim = simInitial();

  // INSERT OR IGNORE is idempotent: second call does nothing (changes = 0).
  // Use runMeta when available (node:sqlite adapter exposes it); fall back to run.
  let inserted = false;
  if (typeof db.runMeta === 'function') {
    const meta = await db.runMeta(
      'INSERT OR IGNORE INTO rooms (id, name, created_at, sim, last_tick, warden_at, warden_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      roomId,
      name ?? roomId,
      now,
      JSON.stringify(initSim),
      0,
      0,
      '{}',
    );
    inserted = (meta?.changes ?? 0) > 0;
  } else {
    // Fallback: check whether the row already exists before inserting.
    const existing = await db.first('SELECT id FROM rooms WHERE id = ?', roomId);
    if (!existing) {
      await db.run(
        'INSERT OR IGNORE INTO rooms (id, name, created_at, sim, last_tick, warden_at, warden_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        roomId,
        name ?? roomId,
        now,
        JSON.stringify(initSim),
        0,
        0,
        '{}',
      );
      // Confirm we actually inserted (another concurrent caller may have beaten us).
      const after = await db.first('SELECT created_at FROM rooms WHERE id = ?', roomId);
      inserted = after?.created_at === now;
    }
  }

  if (inserted) {
    // Seed the room with a system greeting only on the first insert.
    await appendRaw(db, {
      room: roomId,
      source: 'system',
      kind: 'message',
      actor: 'system',
      body: `Room "${roomId}" is alive. Frankenroom — a Rooms by Aurmada experiment.`,
      data: {},
    });
  }

  return db.first('SELECT * FROM rooms WHERE id = ?', roomId);
}

/** Get room or throw 404. */
export async function getRoom(db, roomId) {
  const room = await db.first('SELECT * FROM rooms WHERE id = ?', roomId);
  if (!room) throw new StitchError(`Room "${roomId}" not found`, 404);
  return room;
}

// ── Append ────────────────────────────────────────────────────────────────────

/**
 * Raw insert: low-level, skips Warden wake.
 * Returns the inserted event with its id.
 */
async function appendRaw(db, { room, source, kind, actor, body, data, ts }) {
  const event = makeEvent({ room, source, kind, actor, body, data, ts });
  const dataStr = typeof event.data === 'string'
    ? event.data
    : JSON.stringify(event.data);
  await db.run(
    'INSERT INTO events (room, ts, source, kind, actor, body, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    event.room,
    event.ts,
    event.source,
    event.kind,
    event.actor,
    event.body,
    dataStr,
  );
  const row = await db.first(
    'SELECT * FROM events WHERE room = ? ORDER BY id DESC LIMIT 1',
    event.room,
  );
  return rowToEvent(row);
}

/**
 * Append one event and optionally wake the Warden.
 * wardenThink is an optional async function(db, roomId, env) -> void.
 */
export async function append(db, { room, source, kind, actor, body, data, ts }, wardenThink) {
  const event = await appendRaw(db, { room, source, kind, actor, body, data, ts });

  // Wake the Warden when warranted (Req 1.1)
  if (wardenThink && shouldWakeWarden(event)) {
    const roomRow = await db.first('SELECT warden_at, warden_json FROM rooms WHERE id = ?', room);
    const now = Date.now();
    const isExplicit = isAtWarden(event);
    const debounceMs = 20_000;

    // Per-trigger debounce: each trigger kind (anomaly | ticket | mention) has its own timer
    const triggerKind = isExplicit ? 'mention'
      : event.kind === 'anomaly' ? 'anomaly'
      : event.kind === 'ticket'  ? 'ticket'
      : 'other';

    let wardenJson = {};
    try { wardenJson = JSON.parse(roomRow?.warden_json ?? '{}'); } catch {}

    const lastWakeForTrigger = wardenJson[triggerKind] ?? 0;

    if (isExplicit || (now - lastWakeForTrigger) >= debounceMs) {
      // Update this trigger's debounce timestamp before the async call
      wardenJson[triggerKind] = now;
      await db.run(
        'UPDATE rooms SET warden_at = ?, warden_json = ? WHERE id = ?',
        now,
        JSON.stringify(wardenJson),
        room,
      );
      try {
        await wardenThink(db, room);
      } catch (e) {
        // Never let the Warden crash the append
        console.error('[warden] think error', e);
      }
    }
  }

  return event;
}

function shouldWakeWarden(event) {
  if (event.kind === 'anomaly') return true;
  if (event.kind === 'ticket') return true;
  if (isAtWarden(event)) return true;
  return false;
}

function isAtWarden(event) {
  return event.source === 'human' && typeof event.body === 'string' &&
    event.body.toLowerCase().includes('@warden');
}

// ── Events query ──────────────────────────────────────────────────────────────

export async function getEvents(db, roomId, afterId = 0, limit = 200) {
  return (await db.all(
    'SELECT * FROM events WHERE room = ? AND id > ? ORDER BY id ASC LIMIT ?',
    roomId, afterId, limit,
  )).map(rowToEvent);
}

function rowToEvent(row) {
  if (!row) return null;
  let data;
  try { data = JSON.parse(row.data); } catch { data = {}; }
  return {
    id:     row.id,
    room:   row.room,
    ts:     row.ts,
    source: row.source,
    kind:   row.kind,
    actor:  row.actor,
    body:   row.body,
    data,
  };
}

// ── Proposals ─────────────────────────────────────────────────────────────────

function genId() {
  return `prop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function propose(db, { room, by_source, by_actor, action, target, params, rationale }) {
  const id = genId();
  const now = Date.now();
  await db.run(
    `INSERT INTO proposals (id, room, created_at, by_source, by_actor, action, target, params, rationale, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    id, room, now, by_source, by_actor ?? '', action,
    target ?? null,
    JSON.stringify(params ?? {}),
    rationale ?? '',
  );
  return getProposal(db, id);
}

export async function getProposal(db, id) {
  const row = await db.first('SELECT * FROM proposals WHERE id = ?', id);
  if (!row) return null;
  return rowToProposal(row);
}

export async function getPendingProposals(db, roomId) {
  return (await db.all(
    "SELECT * FROM proposals WHERE room = ? AND status = 'pending' ORDER BY created_at ASC",
    roomId,
  )).map(rowToProposal);
}

function rowToProposal(row) {
  let params;
  try { params = JSON.parse(row.params); } catch { params = {}; }
  return {
    id:         row.id,
    room:       row.room,
    created_at: row.created_at,
    by_source:  row.by_source,
    by_actor:   row.by_actor,
    action:     row.action,
    target:     row.target ?? null,
    params,
    rationale:  row.rationale,
    status:     row.status,
    decided_by: row.decided_by ?? null,
    decided_at: row.decided_at ?? null,
  };
}

/**
 * Decide a proposal: 'approve' | 'deny'.
 * Returns { proposal, result } or throws StitchError 409 if already decided.
 * On approval, executes the action via actuate() and appends action events.
 * wardenThink is passed through to append (so anomalies from actuation wake the Warden).
 */
export async function decide(db, proposalId, decision, decidedBy, wardenThink) {
  const proposal = await getProposal(db, proposalId);
  if (!proposal) throw new StitchError('Proposal not found', 404);
  if (proposal.status !== 'pending') {
    throw new StitchError('Proposal already decided', 409);
  }

  const now = Date.now();
  await db.run(
    "UPDATE proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?",
    decision === 'approve' ? 'approved' : 'denied',
    decidedBy ?? 'operator',
    now,
    proposalId,
  );

  // Record decision event
  await appendRaw(db, {
    room:   proposal.room,
    source: 'human',
    kind:   'decision',
    actor:  decidedBy ?? 'operator',
    body:   `${decision === 'approve' ? 'Approved' : 'Denied'}: ${proposal.action}`,
    data:   { proposal_id: proposalId, decision, action: proposal.action },
    ts:     now,
  });

  let result = null;
  if (decision === 'approve') {
    result = await actuate(db, proposal, wardenThink);
  }

  const updated = await getProposal(db, proposalId);
  return { proposal: updated, result };
}

// ── Actuation ─────────────────────────────────────────────────────────────────

/**
 * Execute an approved proposal: device commands or outbound ticket payloads.
 */
async function actuate(db, proposal, wardenThink) {
  const { room, action, target, params } = proposal;

  // Device commands
  const DEVICE_COMMANDS = ['close_door', 'boost_compressor', 'switch_backup_compressor', 'reset'];
  if (DEVICE_COMMANDS.includes(action)) {
    return actuateDevice(db, room, action, proposal, wardenThink);
  }

  if (action === 'comment_ticket') {
    return actuateCommentTicket(db, room, proposal, wardenThink);
  }

  if (action === 'page_on_call') {
    return actuatePageOnCall(db, room, proposal, wardenThink);
  }

  // Unknown action — record it but don't crash
  await append(db, {
    room,
    source: 'system',
    kind:   'action',
    actor:  'system',
    body:   `Unknown action "${action}" — no actuator configured.`,
    data:   { proposal_id: proposal.id, action },
  }, wardenThink);

  return { status: 'unknown_action', action };
}

async function actuateDevice(db, room, action, proposal, wardenThink) {
  // CAS: re-read + re-apply until the write lands (fault/command must always win)
  const sim = await withSimCAS(db, room, (s) => applyCommand(s, action));

  await append(db, {
    room,
    source: 'system',
    kind:   'action',
    actor:  'system',
    body:   `Command "${action}" sent to freezer-07. ${describeSimState(sim)}`,
    data:   {
      proposal_id: proposal.id,
      action,
      target:    proposal.target ?? 'freezer-07',
      sim_state: { temp: sim.temp, door: sim.door, load: sim.load, fault: sim.fault, backup: sim.backup },
    },
  }, wardenThink);

  return { status: 'sent', action, device: deviceSummary(sim) };
}

async function actuateCommentTicket(db, room, proposal, wardenThink) {
  // Find the most recent ticket event to determine target system
  const ticketRow = await db.first(
    "SELECT data FROM events WHERE room = ? AND kind = 'ticket' ORDER BY id DESC LIMIT 1",
    room,
  );
  let ticketData = {};
  try { ticketData = JSON.parse(ticketRow?.data ?? '{}'); } catch {}

  // Get current device state for context
  const roomRow = await db.first('SELECT sim FROM rooms WHERE id = ?', room);
  const sim = simState(roomRow);

  const outbound = buildCommentPayload(ticketData, sim, proposal.rationale);

  await append(db, {
    room,
    source: 'system',
    kind:   'action',
    actor:  'system',
    body:   `Ticket comment payload built for ${ticketData.system ?? 'ticket'} ${ticketData.key ?? ''}. No external call in demo.`,
    data:   {
      proposal_id: proposal.id,
      action:      'comment_ticket',
      system:      ticketData.system ?? 'unknown',
      outbound,
    },
  }, wardenThink);

  return { status: 'payload_built', outbound };
}

async function actuatePageOnCall(db, room, proposal, wardenThink) {
  const roomRow = await db.first('SELECT sim FROM rooms WHERE id = ?', room);
  const sim = simState(roomRow);

  const outbound = buildPagePayload(sim, proposal.rationale);

  await append(db, {
    room,
    source: 'system',
    kind:   'action',
    actor:  'system',
    body:   `PagerDuty page-on-call payload built. No external call in demo.`,
    data:   {
      proposal_id: proposal.id,
      action:      'page_on_call',
      outbound,
    },
  }, wardenThink);

  return { status: 'payload_built', outbound };
}

function buildCommentPayload(ticketData, sim, rationale) {
  const temp = typeof sim.temp === 'number' ? sim.temp.toFixed(2) : 'unknown';
  const comment = `Frankenroom Warden: ${rationale ?? 'Status update'} Current temp: ${temp} °C, door: ${sim.door ? 'open' : 'closed'}, compressor load: ${(sim.load * 100).toFixed(0)}%.`;

  switch (ticketData.system) {
    case 'jira': {
      return {
        type: 'jira_comment',
        issue_key: ticketData.key,
        url: ticketData.key
          ? `POST /rest/api/3/issue/${ticketData.key}/comment`
          : 'POST /rest/api/3/issue/{key}/comment',
        body: {
          body: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: comment }] }],
          },
        },
      };
    }
    case 'servicenow': {
      return {
        type: 'servicenow_comment',
        number: ticketData.key,
        body: { work_notes: comment },
      };
    }
    case 'pagerduty': {
      return {
        type: 'pagerduty_note',
        incident_id: ticketData.key,
        body: { note: comment },
      };
    }
    default: {
      return { type: 'generic_comment', body: comment };
    }
  }
}

function buildPagePayload(sim, rationale) {
  const temp = typeof sim.temp === 'number' ? sim.temp.toFixed(2) : 'unknown';
  return {
    type:    'pagerduty_trigger',
    routing_key: '<PAGERDUTY_INTEGRATION_KEY>',
    event_action: 'trigger',
    payload: {
      summary:   `Frankenroom alert: ${rationale ?? 'Lab anomaly detected'}`,
      severity:  sim.temp > -60 ? 'critical' : 'warning',
      source:    'freezer-07',
      custom_details: {
        temperature: `${temp} °C`,
        door:        sim.door ? 'open' : 'closed',
        load:        `${(sim.load * 100).toFixed(0)}%`,
        fault:       sim.fault ?? 'none',
      },
    },
  };
}

function describeSimState(sim) {
  return `Temp: ${sim.temp.toFixed(2)} °C, door: ${sim.door ? 'open' : 'closed'}, load: ${(sim.load * 100).toFixed(0)}%.`;
}

// ── Sim tick ──────────────────────────────────────────────────────────────────

// Simulated seconds per real second for the demo room
const TIME_SCALE = 12;

/**
 * Advance the simulation by real elapsed seconds (capped at 30 s per tick),
 * at most once per 2 s per room. The demo runs at TIME_SCALE=12 simulated
 * seconds per real second. Ingests SenML readings, runs rules,
 * and trims old signal events to MAX_SIGNAL_EVENTS.
 * Returns { ticked, device }.
 *
 * Concurrency: the sim+last_tick write is a compare-and-swap guarded by both
 * `sim = <oldJson>` AND `last_tick = <oldLastTick>`:
 *   - Two concurrent ticks: only one wins; the loser re-reads, sees the
 *     fresh last_tick, and returns { ticked: false } with no signal events
 *     (same observable behaviour as the 2 s min-gap guard).
 *   - A fault/command write landing between this tick's read and write makes
 *     the CAS fail; the tick re-reads (now containing the fault), re-steps
 *     the physics from that state and retries, so the fault survives.
 */
export async function tick(db, roomId, wardenThink) {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const room = await db.first('SELECT * FROM rooms WHERE id = ?', roomId);
    if (!room) throw new StitchError(`Room "${roomId}" not found`, 404);

    const nowSec = Math.floor(Date.now() / 1000);
    const minGap = 2; // seconds
    if (room.last_tick > 0 && (nowSec - room.last_tick) < minGap) {
      const sim = simState(room);
      return { ticked: false, device: deviceSummary(sim) };
    }

    const dtRealRaw = room.last_tick > 0 ? nowSec - room.last_tick : 1;
    const dtReal = Math.min(dtRealRaw, 30); // cap at 30 real seconds per tick
    const dt = dtReal * TIME_SCALE;         // convert to simulated seconds

    const oldSim = simState(room);
    const oldSimJson = room.sim ?? JSON.stringify(simInitial());
    const oldLastTick = room.last_tick;

    // Step the sim physics (pure)
    const steppedSim = simStep(oldSim, dt);
    const newSimJson = JSON.stringify(steppedSim);

    // CAS: UPDATE ... WHERE id=? AND sim=? AND last_tick=?
    let casWon;
    if (typeof db.runMeta === 'function') {
      const meta = await db.runMeta(
        'UPDATE rooms SET sim = ?, last_tick = ? WHERE id = ? AND sim = ? AND last_tick = ?',
        newSimJson, nowSec, roomId, oldSimJson, oldLastTick,
      );
      casWon = (meta?.changes ?? 0) > 0;
    } else {
      // Adapter without runMeta: optimistic
      await db.run(
        'UPDATE rooms SET sim = ?, last_tick = ? WHERE id = ? AND sim = ? AND last_tick = ?',
        newSimJson, nowSec, roomId, oldSimJson, oldLastTick,
      );
      casWon = true;
    }

    if (!casWon) {
      if (attempt === MAX_CAS_RETRIES - 1) {
        // Out of attempts: another writer (fault/command or tick) keeps winning.
        // A tick that loses the race must not insert signal events.
        const freshRow = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
        const freshSim = simState(freshRow);
        return { ticked: false, device: deviceSummary(freshSim) };
      }
      continue; // re-read and re-apply (preserves concurrent fault/command writes)
    }

    // We won the CAS – proceed with signal event ingestion
    // Ingest through SenML stitch (same path as a real device)
    const pack = toSenML(steppedSim, 'urn:dev:freezer-07:');
    let signalEvents;
    try {
      signalEvents = parseSenML(pack, { room: roomId, actor: 'freezer-07' });
    } catch {
      signalEvents = [];
    }

    // Insert signal events (bypassing Warden, they're not anomalies yet)
    for (const ev of signalEvents) {
      const dataStr = JSON.stringify(ev.data);
      await db.run(
        'INSERT INTO events (room, ts, source, kind, actor, body, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ev.room, ev.ts, ev.source, ev.kind, ev.actor, ev.body, dataStr,
      );
    }

    // Trim old signal events
    const signalRows = await db.all(
      "SELECT id FROM events WHERE room = ? AND kind = 'signal' ORDER BY id DESC",
      roomId,
    );
    if (signalRows.length > MAX_SIGNAL_EVENTS) {
      const toDelete = signalRows.slice(MAX_SIGNAL_EVENTS).map((r) => r.id);
      // Delete in batches of 100
      for (let i = 0; i < toDelete.length; i += 100) {
        const batch = toDelete.slice(i, i + 100);
        const placeholders = batch.map(() => '?').join(',');
        await db.run(`DELETE FROM events WHERE id IN (${placeholders})`, ...batch);
      }
    }

    // Run rules against signal events to detect anomalies (pass simT for door timer)
    const alarms = getAlarms(steppedSim);
    const anomalies = detectAnomalies(signalEvents, alarms, roomId, steppedSim.t);

    // Persist updated alarm state with another CAS so a concurrent fault
    // injection between our CAS win and now is preserved: the transform
    // merges alarms into whatever sim is current.
    let finalSim;
    try {
      finalSim = await withSimCAS(db, roomId, (current) => ({ ...current, alarms }));
    } catch {
      // Couldn't persist alarms (very unlikely); continue without crashing
      finalSim = { ...steppedSim, alarms };
    }

    for (const anomaly of anomalies) {
      // Use append (not appendRaw) so anomalies trigger the Warden
      await append(db, {
        room:   anomaly.room,
        source: anomaly.source,
        kind:   anomaly.kind,
        actor:  anomaly.actor,
        body:   anomaly.body,
        data:   anomaly.data,
        ts:     anomaly.ts,
      }, wardenThink);
    }

    return { ticked: true, device: deviceSummary(finalSim) };
  }

  // Should be unreachable, but keep a safe exit
  const row = await db.first('SELECT sim FROM rooms WHERE id = ?', roomId);
  return { ticked: false, device: deviceSummary(simState(row)) };
}

function getAlarms(sim) {
  if (sim.alarms && typeof sim.alarms === 'object') return sim.alarms;
  return {};
}

/** Build the device summary object the UI expects. */
export function deviceSummary(sim) {
  if (!sim) sim = simInitial();
  return {
    temp:       typeof sim.temp === 'number' ? sim.temp : -80,
    door:       sim.door ?? 0,
    load:       sim.load ?? 0.55,
    fault:      sim.fault ?? null,
    backup:     sim.backup ?? false,
    boost:      sim.boost ?? false,
    power_kw:   +(((sim.load ?? 0.55) * 2.2).toFixed(3)),
    time_scale: TIME_SCALE,
  };
}

// ── Fault injection ───────────────────────────────────────────────────────────

export async function injectFaultInRoom(db, roomId, faultName) {
  // CAS: re-read + re-apply until the write lands (a concurrent tick that
  // stepped the sim must not silently wipe the injected fault)
  let sim;
  try {
    sim = await withSimCAS(db, roomId, (s) => injectFault(s, faultName));
  } catch (e) {
    // Very unlikely (needs 3 lost races in a row) — rethrow as StitchError
    if (e instanceof StitchError) throw e;
    throw new StitchError('Room is busy, retry the fault injection', 503);
  }
  return deviceSummary(sim);
}

// ── Source counts ─────────────────────────────────────────────────────────────

export async function getCounts(db, roomId) {
  const rows = await db.all(
    'SELECT source, COUNT(*) as n FROM events WHERE room = ? GROUP BY source',
    roomId,
  );
  const counts = {};
  for (const row of rows) counts[row.source] = row.n;
  return counts;
}
