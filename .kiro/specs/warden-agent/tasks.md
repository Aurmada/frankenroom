# Implementation plan: the Warden

- [ ] 1. `src/warden.js`: ALLOWED_ACTIONS, `buildContext()`, `parseWardenJSON()`, `playbook()`, `think()` with timeout + fallback _Req 2_
- [ ] 2. Engine hooks: wake + debounce on append _Req 1_; `propose()`, `decide()` with 409 on re-decision _Req 3.4_
- [ ] 3. Actuation: device commands via `sim.applyCommand`; outbound ticket/page payload builders per system _Design: Actuation_
- [ ] 4. Tests: parse property test, playbook unit tests, double-decision test
- [x] 5. UI: pending proposal cards with Approve / Deny, "It's alive." moment on approve
