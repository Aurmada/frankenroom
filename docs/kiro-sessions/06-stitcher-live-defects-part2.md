# Session 06: stitcher agent, live-test defect fixes part 2
Prompt: see prompt below. The raw CLI transcript was lost when the sandbox restarted (it lived in /tmp); the resulting diff is this commit.
Result: npm test 144/144 pass (15 suites).

Continue the live-test defect fixes (a previous run was throttled mid-way; its edits are committed in HEAD — read `git show --stat HEAD` and `cat prompt5.txt` for the original 6 defects). Remaining work:
A. npm test has 2 failures: (1) test/a2a.test.js expects agentCard url `${origin}/api/rooms/${id}/a2a` but code produces `/a2a/a2a` — fix src/stitches/a2a.js (or its caller) so url is exactly the JSON-RPC endpoint; (2) test/sim.test.js "door.open anomaly fires when door=1" — rules now require 60 simulated seconds open; update the test to reflect the new rule (fires once door open >= 60 sim s, not before) rather than weakening the rule.
B. public/app.js + public/index.html: timeline auto-scrolls to newest unless the user scrolled up; composer always visible at the bottom of the centre column (100vh grid with header fixed height); show "sim clock ×12" next to the Freezer 07 title using device.time_scale; Warden tab colour bone/green only. Make it work at 390px wide too (stack columns, room timeline first, composer sticky at bottom).
C. src/sim.js / engine: verify boost auto-off once temp < -78 and fault null; HEAT_FAIL 0.03 °C/s; equilibrium at setpoint at load 0.55. Add unit tests for: equilibrium, compressor_fail warming, boost auto-off, per-trigger debounce (ticket 2 s after anomaly still wakes Warden), model returning an object parses, parse failure records error, /.well-known/agent-card.json serves the lab card.
D. Update .kiro/specs/frankenroom-core and warden-agent requirements/design (and tasks.md checkboxes) for the changed behaviour.
Touch src/, functions/, test/, public/ and .kiro/specs only. Finish with npm test fully green and print the summary line.
