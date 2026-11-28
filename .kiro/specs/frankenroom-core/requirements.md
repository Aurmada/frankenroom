# Requirements: Frankenroom core

## Introduction
Frankenroom stitches humans, AI agents (MCP, A2A), enterprise ticket webhooks and IoT sensor streams into one shared room timeline. This spec covers the event model, the four protocol stitches, the cold-room simulator and the room API. The Warden agent and approvals are in `../warden-agent`.

## Requirement 1: One event model
**User story:** As an operator, I want every source to land in one timeline, so that I see the whole picture in one place.

1. WHEN any stitch accepts a payload THEN the system SHALL convert it into one or more `RoomEvent` objects with fields `id, room, ts, source, kind, actor, body, data`.
2. The system SHALL reject any event whose `source` or `kind` is outside the allowed sets.
3. The system SHALL strip HTML tags and control characters from `body` and `actor`, cap `body` at 500 characters and `actor` at 60.
4. IF `data` serialises to more than 4096 bytes THEN the system SHALL replace it with `{ "truncated": true }`.
5. WHEN a client asks for events after id N THEN the system SHALL return events with id > N in ascending order, at most 200.

## Requirement 2: SenML sensor stitch
**User story:** As a facilities engineer, I want devices to post standard SenML, so that any sensor can join without custom code.

1. WHEN a SenML pack (RFC 8428 JSON array) is posted THEN the system SHALL resolve base fields (`bn`, `bt`, `bu`, `bv`) and emit one `signal` event per record with `name`, `value`, `unit`, `time`.
2. IF a record has no value field (`v`, `vs`, `vb`, `vd`) THEN the system SHALL skip that record.
3. IF the payload is not an array or contains more than 100 records THEN the system SHALL reject it with HTTP 400.
4. WHEN a signal crosses a configured threshold THEN the rules engine SHALL emit one `anomaly` event, and SHALL NOT emit another for the same sensor until it has returned to normal (hysteresis).

## Requirement 3: Ticket webhook stitch
**User story:** As an IT lead, I want our ticketing system's webhooks to appear in the room, so that incidents and sensor alarms meet.

1. WHEN a Jira Cloud `jira:issue_created` or `jira:issue_updated` webhook is posted THEN the system SHALL emit a `ticket` event with key, summary, priority and status.
2. WHEN a ServiceNow incident payload (`number`, `short_description`, `priority`) is posted THEN the system SHALL emit a `ticket` event.
3. WHEN a PagerDuty v3 webhook (`event.event_type` starting `incident.`) is posted THEN the system SHALL emit a `ticket` event.
4. IF the payload matches none of the shapes THEN the system SHALL reject it with HTTP 400 and name the supported shapes.

## Requirement 4: MCP stitch
**User story:** As an agent developer, I want my MCP client to join the room as a tool server, so that my agent can read and write the shared context.

1. The system SHALL expose a JSON-RPC 2.0 endpoint per room implementing `initialize`, `notifications/initialized`, `tools/list` and `tools/call` (Streamable HTTP, JSON responses).
2. The tool list SHALL contain `read_room`, `post_message`, `get_sensor_state` and `propose_action`.
3. WHEN `propose_action` is called THEN the system SHALL create a pending proposal that requires a human decision; it SHALL NOT execute the action.
4. Malformed requests SHALL return the standard JSON-RPC error codes.

## Requirement 5: A2A stitch
**User story:** As a builder of A2A agents, I want to discover the room and message it, so that external agents can collaborate with it.

1. The system SHALL serve an agent card at `/.well-known/agent-card.json` and per room at `/api/rooms/{id}/a2a/agent-card.json`. The card's `url` field SHALL be the room's A2A JSON-RPC endpoint itself (`…/api/rooms/{id}/a2a`), never the REST base with an extra suffix.
2. WHEN a JSON-RPC `message/send` arrives THEN the system SHALL post the text parts into the room as an `a2a` message and reply with a completed task containing a summary of the current room state.

## Requirement 6: Cold-room simulator
**User story:** As a judge, I want the demo room to be alive with no hardware, so that I can test it instantly.

1. The demo room SHALL simulate a −80 °C biobank freezer: `freezer.temp`, `door.open`, `compressor.load`, `power.kw`.
2. WHEN a client ticks the room THEN the system SHALL advance the simulation and ingest the readings through the SenML stitch (the same path as a real device), at most once per 2 seconds per room. The demo clock SHALL run at 12 simulated seconds per real second, and the device summary SHALL expose `time_scale` so the UI can show it.
3. Operators SHALL be able to inject a fault (`door_ajar`, `compressor_fail`). WHEN an approved actuator command arrives THEN the simulation SHALL respond physically (temperature recovers). A `boost_compressor` command SHALL auto-off once the temperature recovers to within 2 °C of the setpoint and no fault is active.
4. The simulation SHALL be deterministic for a given state and elapsed time. With door closed, no fault and normal load (0.55) the freezer SHALL hold equilibrium at the −80 °C setpoint; under `compressor_fail` (no backup) it SHALL warm at the 0.03 °C/s failure rate.
5. The `door.open` anomaly SHALL fire only after the door has been open for at least 60 simulated seconds, and SHALL reset its timer when the door closes before that.

## Requirement 7: Concurrent writers never lose device state
**User story:** As an operator, when I inject a fault or approve a command while browsers are ticking the simulator, my change must stick.
1. WHEN a fault injection or device command is written while a tick is in flight THEN the system SHALL preserve the fault/command and apply the tick on top of it.
2. WHEN two clients tick the same room concurrently THEN the system SHALL advance the simulator once and insert one set of signal events; the losing tick SHALL return `ticked: false`.
3. IF a writer loses the race 3 times in a row THEN the system SHALL return HTTP 503 (fault/command) or `ticked: false` (tick) rather than overwrite state.
