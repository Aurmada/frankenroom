# Requirements: the Warden (resident agent) and human approvals

## Introduction
The Warden is the room's resident AI agent. It reads the shared context (signals, anomalies, tickets, human and agent messages) and proposes actions. Humans decide.

## Requirement 1: Wake on what matters
1. WHEN an `anomaly` or `ticket` event is appended, or a human message mentions `@warden`, THEN the system SHALL wake the Warden for that room.
2. The system SHALL not wake the Warden more than once per 20 seconds **per trigger kind** (anomaly / ticket / mention have independent debounce timers), except for an explicit `@warden` mention which always fires immediately.
   - Consequence: a `ticket` event arriving 2 s after an `anomaly` wake SHALL still wake the Warden because the ticket timer is fresh.

## Requirement 2: Grounded proposals
1. WHEN woken THEN the Warden SHALL read the last 30 events and the current device state and return JSON `{ say, proposals: [{ action, target, params, rationale }] }`.
2. `action` SHALL be one of the room's allowed actions: `close_door`, `boost_compressor`, `switch_backup_compressor`, `comment_ticket`, `page_on_call`.
3. IF the model output is not valid JSON or names an unknown action THEN the system SHALL discard that proposal and fall back to the deterministic rule playbook.
4. IF the model is unavailable or times out (8 s) THEN the system SHALL use the rule playbook and say so in the room.
5. The Warden SHALL not propose an action that is already pending in the room.

## Requirement 3: Humans decide
1. Every proposal from the Warden, an MCP client or an A2A agent SHALL be stored as `pending` and shown with Approve / Deny.
2. WHEN a human approves THEN the system SHALL record a `decision` event, execute the action through its stitch (device command or outbound ticket comment), and record an `action` event with the result.
3. WHEN a human denies THEN the system SHALL record the decision and execute nothing.
4. A proposal SHALL be decided at most once; a second decision SHALL return HTTP 409.
