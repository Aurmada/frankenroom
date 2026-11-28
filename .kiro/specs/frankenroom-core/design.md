# Design: Frankenroom core

## Overview
```
 SenML devices ─┐                         ┌─> browser room UI (poll /events)
 Jira/SNOW/PD ──┤   stitches (pure)       │
 MCP clients ───┼─> normalise ─> engine ──┼─> D1 events / proposals / devices
 A2A agents ────┤                  │      │
 Humans (UI) ───┘                  └─> rules ─> anomaly ─> Warden ─> proposal ─> human decision ─> actuation
```

## Data model (D1)
- `rooms(id TEXT PK, name, created_at, sim TEXT JSON, last_tick INTEGER, warden_at INTEGER)`
- `events(id INTEGER PK AUTOINCREMENT, room, ts, source, kind, actor, body, data TEXT JSON)` index on `(room, id)`
- `proposals(id TEXT PK, room, created_at, by_source, by_actor, action TEXT, target, params TEXT JSON, rationale, status ['pending','approved','denied'], decided_by, decided_at)`

### Concurrency (Req 7)
Every write to `rooms.sim` is a compare-and-swap: `UPDATE rooms SET sim=? WHERE id=? AND sim=<json read>` (tick also guards `last_tick`). On `changes = 0` the writer re-reads and re-applies its pure transform (`injectFault`, `applyCommand`, `step`), max 3 attempts. The db adapter exposes `runMeta()` returning `{changes}` (D1 `meta.changes`, node:sqlite `changes`).

## RoomEvent
```js
{ id, room, ts, source: 'human'|'agent'|'mcp'|'a2a'|'ticket'|'sensor'|'warden'|'system',
  kind: 'message'|'signal'|'anomaly'|'ticket'|'proposal'|'decision'|'action',
  actor, body, data }
```
`validate(e)` returns `{ ok, errors[] }`; `sanitize(e)` enforces caps (Req 1.3–1.4).

## Stitches
| Stitch | Input | Output |
|---|---|---|
| `senml.parse(pack)` | RFC 8428 array | `signal` events `{name,value,unit,time}` |
| `tickets.parse(body)` | Jira / ServiceNow / PagerDuty | `ticket` event `{system,key,summary,priority,status,url}` |
| `mcp.handle(req, ctx)` | JSON-RPC 2.0 | JSON-RPC response; side effects via `ctx` |
| `a2a.handle(req, ctx)` | JSON-RPC `message/send` | A2A `Task` (state `completed`) |

Stitches throw `StitchError(message, status=400)` on bad input.

## Simulator (`sim.js`)
State `{ temp, door, load, fault, setpoint:-80, t, boost, backup }`. `step(state, dtSeconds)`:
- heat leak per second: base 0.004 °C; door open +0.06 °C/s; compressor fail (no backup) adds 0.03 °C/s.
- cooling: `load * 0.05 * (temp - setpoint + COOLING_OFFSET) / 10` where `COOLING_OFFSET ≈ 1.4545` ensures exact equilibrium at setpoint with load 0.55 door closed.
- boost auto-off: when `temp <= setpoint + 2` and `fault === null`, the `boost` flag is cleared.
- `toSenML(state, baseName)` emits a pack with `bn: "urn:dev:freezer-07:"`.
- `time_scale = 12`: the demo room advances 12 simulated seconds per real second.
Commands: `close_door`, `boost_compressor`, `switch_backup_compressor`, `reset`.

## Rules (`rules.js`)
Thresholds: `freezer.temp > -70` warn, `> -60` critical; `door.open == 1 for >= 60 simulated seconds` warn; `compressor.load >= 0.98` warn. Hysteresis state is kept in `rooms.sim.alarms`.

## API (single router `functions/api/[[route]].js`)
- `POST /api/rooms` create · `GET /api/rooms/:id` state
- `GET /api/rooms/:id/events?after=N`
- `POST /api/rooms/:id/messages` human message
- `POST /api/rooms/:id/tick` advance sim · `POST /api/rooms/:id/fault`
- `POST /api/rooms/:id/senml` · `POST /api/rooms/:id/webhooks/ticket`
- `POST /api/rooms/:id/mcp` · `POST /api/rooms/:id/a2a` · `GET /api/rooms/:id/a2a/agent-card.json`
- `POST /api/rooms/:id/proposals/:pid/decision` `{ decision: 'approve'|'deny', by }`

### Response shapes (the UI depends on these)
- `GET /api/rooms/:id/events?after=N` → `{ events: RoomEvent[], pending: Proposal[], device: { temp, door, load, fault, backup, power_kw }, counts: { [source]: n } }` (one poll gives the UI everything). The `lab` room is created on first access.
- `POST /api/rooms/:id/messages` `{ actor, body }` → `{ ok: true, event }`
- `POST /api/rooms/:id/tick` → `{ ok: true, ticked: boolean, device }`
- `POST /api/rooms/:id/fault` `{ fault: 'door_ajar'|'compressor_fail'|'clear' }` → `{ ok: true, device }`
- `POST /api/rooms/:id/proposals/:pid/decision` `{ decision, by }` → `{ ok: true, proposal, result }` or 409
- `POST /api/rooms/:id/senml` → `{ ok: true, accepted: n }` · `POST .../webhooks/ticket` → `{ ok: true, event }`
- Proposal JSON: `{ id, created_at, by_source, by_actor, action, target, params, rationale, status }`
- All endpoints send `Access-Control-Allow-Origin: *` and answer `OPTIONS`.

## Error handling
`StitchError` → 400 JSON `{ error }`. Unknown room → 404. Everything else → 500 with a generic message; details logged.

## Testing strategy
Unit tests per stitch with fixtures; property-based tests (fast-check) for: stitches never throw non-StitchError on arbitrary JSON; every emitted event validates; SenML base-field resolution is order-independent; simulator temperature is monotone non-increasing after `close_door` + `boost_compressor` from any warm state; hysteresis never emits two consecutive anomalies for one sensor without a recovery between them.
