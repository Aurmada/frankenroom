# Implementation plan: the Warden

- [x] 1. `src/warden.js`: ALLOWED_ACTIONS, `buildContext()`, `parseWardenJSON()`, `playbook()`, `think()` with timeout + fallback _Req 2_
- [x] 2. Engine hooks: wake + debounce on append _Req 1_; `propose()`, `decide()` with 409 on re-decision _Req 3.4_
  - [x] 2.1 Per-trigger debounce: anomaly, ticket and mention timers are independent so a ticket arriving within another trigger's debounce window still wakes the Warden _Req 1.2_
- [x] 3. Actuation: device commands via `sim.applyCommand`; outbound ticket/page payload builders per system _Design: Actuation_
- [x] 4. Tests: parse property test, playbook unit tests, double-decision test
  - [x] 4.1 `think()` with model returning a pre-parsed object (Workers AI response_format) is treated as model output _Defect fix_
  - [x] 4.2 `think()` falling back to playbook records `error: 'model output was not valid Warden JSON'` _Defect fix_
  - [x] 4.3 Per-trigger debounce test: ticket 2 s after anomaly still wakes Warden _Defect fix_
- [x] 5. UI: pending proposal cards with Approve / Deny, "It's alive." moment on approve
