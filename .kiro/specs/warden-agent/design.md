# Design: the Warden

## Flow
`engine.append()` → if event qualifies (Req 1) and debounce allows → `warden.think(context, model)` → `engine.propose()` for each valid proposal → UI shows pending cards → `POST /decision` → `engine.decide()` → `actuate()`.

## Prompt
System: "You are the Warden of a night-shift lab room. You see sensor signals, tickets, and messages from humans and agents. Propose at most 2 actions from ALLOWED_ACTIONS. Answer ONLY JSON." The context is rendered as compact lines `[source/kind] actor: body`.

## Model
`env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages, max_tokens: 300, response_format: { type: 'json_object' } })`, wrapped in an 8 s timeout. `parseWardenJSON()` extracts the first JSON object, validates with the allow-list, and drops duplicates of pending actions.

## Rule playbook (fallback, also unit-tested)
| Trigger | Proposal |
|---|---|
| anomaly `door.open` | `close_door` |
| anomaly `freezer.temp` warn | `boost_compressor` |
| anomaly `compressor.load` or temp critical | `switch_backup_compressor` + `page_on_call` |
| new ticket mentioning freezer/temp | `comment_ticket` with current temperature |

## Actuation
- Device actions → `sim.applyCommand()` and a `system` action event "command sent to freezer-07".
- `comment_ticket` → builds the outbound payload in the format of the ticket's own system (Jira `POST /rest/api/3/issue/{key}/comment` ADF body, ServiceNow `work_notes`, PagerDuty note) and records it in the `action` event `data.outbound`. No external call is made in the demo (no credentials), and the UI says so.
- `page_on_call` → records a PagerDuty Events v2 `trigger` payload in `data.outbound`.

## Testing
- `parseWardenJSON` property test: arbitrary strings never throw and never yield an action outside the allow-list.
- `parseWardenJSON` accepts a pre-parsed object directly (Workers AI `response_format: json_object` returns an object, not a string); model returning an object is treated as model output not a fallback.
- `think()` falls back to the playbook when the model returns structurally invalid JSON (empty proposals); the `error` field records `'model output was not valid Warden JSON'`.
- Playbook unit tests for each trigger.
- Engine test: double decision returns 409.
- Per-trigger debounce: a ticket event arriving in a fresh debounce window still wakes the Warden even if an anomaly fired recently.
