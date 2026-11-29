# How we used Kiro to build Frankenroom

Frankenroom was built spec-first with **Kiro CLI** (headless, `kiro-cli chat --agent stitcher --no-interactive`). A human wrote the product intent; Kiro wrote the code, the tests and kept the specs honest. Everything Kiro used lives in `/.kiro` at the repo root, and the raw session logs of every Kiro run are in `docs/kiro-sessions/`.

## 1. Steering (`.kiro/steering/`)
Four steering files act as the project's constitution:

- **product.md** — the five "body parts" (humans, MCP agents, A2A agents, ticket webhooks, SenML sensors), the one rule that matters ("Humans approve. No agent may execute an action without a recorded human decision"), and "every stitch is a real protocol a judge can call with curl".
- **tech.md** — free-tier Cloudflare stack, no framework / no build step, and the code rules that shaped the architecture: every stitch is a **pure function** `(foreignPayload) -> RoomEvent[]`, every stitch rejects bad input with a typed `StitchError`, standard JSON-RPC error codes, size caps, and *every new stitch ships with a fixture and a property test*.
- **structure.md** — where files go, so the agent never invents a new folder.
- **design-system.md** (`inclusion: fileMatch` on `public/**`, so it only loads when Kiro touches the UI) — the "lab at 3 a.m." look (bone, galvanic green, warning amber, no blue/purple), type scale and layout rules for the room UI.

Steering is why the generated code is consistent across runs: the same purity, error and test rules show up in all four stitches without being repeated in prompts.

## 2. Specs (`.kiro/specs/`)
Two specs, each with `requirements.md` (EARS-style "WHEN … THEN the system SHALL …"), `design.md` and `tasks.md`:

- **frankenroom-core** — event model, the four stitches, the cold-room simulator, rules with hysteresis, the room API and UI.
- **warden-agent** — the resident AI agent: when it wakes (per-trigger debounce), grounded JSON proposals, the allow-list of actions, model timeout → deterministic playbook fallback, and the human approve/deny loop (409 on a second decision).

We drove Kiro **task by task** from `tasks.md` (core 1–3, then 4–5, then UI, then engine/API/Warden). The stitcher agent ticks the checkbox when a task is done, so the spec doubles as the build log. When live testing found real defects (the Warden silently ignoring model output, debounce swallowing a ticket that arrived 2 s after an anomaly, simulator equilibrium not at the setpoint), we wrote them up as a defect list and Kiro **updated the requirements and design first**, then the code and tests — the spec never drifted from what shipped.

## 3. Custom agents (`.kiro/agents/`)
- **stitcher** — the build agent. Its prompt binds it to the specs and steering ("implement exactly the task you are given, nothing more"), loads steering/specs as resources, and has **agent hooks**:
  - `agentSpawn`: prints `git status` and the open spec tasks so every run starts oriented;
  - `postToolUse` on writes: runs the test suite and shows the tail, so a broken edit is caught on the next step;
  - `stop`: prints the pass/fail line so a run cannot end red without saying so.
- **judge** — a read-only reviewer that maps every numbered acceptance criterion to the function that implements it and the test that proves it, and lists anything MISSING.

## 4. Hooks (`.kiro/hooks/`)
IDE hooks for anyone opening the repo in Kiro IDE:
- **Run tests on save** — `npm test` when `src/**` or `test/**` changes.
- **Stitch contract guard** — when a file in `src/stitches/` changes, the agent checks it is still pure, still throws only `StitchError`, and still has a fixture + property test.
- **Spec task sync** — when a `requirements.md` changes, every acceptance criterion without a design note or task gets one in `design.md` / `tasks.md`.
- **Keep curl docs in sync** — when the router changes, the README curl examples and the in-app copyable curl snippets are updated, and no route is invented.

## 5. Property-based testing
Every stitch has a **fast-check** property test: for arbitrary JSON it never throws anything but a `StitchError`, and every event it emits validates against the `RoomEvent` schema. The simulator has properties too (recovery is monotonic after an approved command; the rules engine alternates anomaly/clear under hysteresis). Tests run on Node's built-in runner with in-memory `node:sqlite` standing in for D1, so the same engine code is tested end to end: SenML in → anomaly → Warden proposal → human approval → actuation → recovery.

## 6. MCP
`.kiro/settings/mcp.json` points Kiro at the live room's own MCP endpoint (`/api/rooms/lab/mcp`, with `read_room` and `get_sensor_state` auto-approved). The monster is its own tool server: Kiro (or any MCP client) can read the room and post into it, while `propose_action` always waits for a human.

## What Kiro changed about how we build
The steering + spec + agent-hook combination let us run Kiro **headless and unattended** for whole tasks and still trust the output: the steering kept the architecture uniform, the spec kept the scope tight, and the hooks made "tests green" a condition of finishing rather than a hope. The Frankenstein problem — four protocols with nothing in common — became four small pure functions behind one schema, which is exactly the shape the steering asked for.

## 7. What was not written by Kiro (disclosure)
- Session 08 (compare-and-swap writes on `rooms.sim`, Requirement 7) ran out of Kiro free-tier credit mid-run. Kiro had already written the `withSimCAS()` helper and the CAS tick; a human removed one dead helper, wrote `test/concurrency.test.js` and added Requirement 7 to the spec by hand.
- Two small CSS fixes for the 390 px layout (fixed-height room card; panels not shrinking in the stacked layout) were made by hand after the credit ran out.
- One CSS rule (`.device-stat[hidden] { display: none; }`) was added by hand so the freezer's Fault row hides once a fault clears (the flex display rule was overriding the `hidden` attribute).
- The session-06 transcript was lost when the build sandbox restarted; its prompt is kept in `docs/kiro-sessions/06-*.md` and its output is commit `6d706d1`.
- Deployment scripts, demo-video tooling and the README/LICENSE are outside the app and were written by hand.
