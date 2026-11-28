// The Warden: the room's resident AI agent.
// Prompt building, model call (Cloudflare Workers AI), JSON parsing,
// and a deterministic rule-based fallback playbook.
// Pure functions except think(), which takes a `model` async fn.

import { makeEvent } from './event.js';

export const ALLOWED_ACTIONS = [
  'close_door',
  'boost_compressor',
  'switch_backup_compressor',
  'comment_ticket',
  'page_on_call',
];

// ── buildContext: render the last N events + device state as compact lines ──

/**
 * @param {object[]} events   - RoomEvent[] (most recent last)
 * @param {object}   device   - { temp, door, load, fault, backup, power_kw }
 * @returns {string[]} compact lines like "[source/kind] actor: body"
 */
export function buildContext(events, device) {
  const lines = [];
  lines.push(`DEVICE freezer-07: temp=${fmt(device?.temp)}°C door=${device?.door ? 'open' : 'closed'} load=${Math.round((device?.load ?? 0) * 100)}% fault=${device?.fault ?? 'none'} backup=${device?.backup ? 'on' : 'standby'}`);
  for (const ev of events) {
    const d = ev.data ?? {};
    let extra = '';
    if (ev.kind === 'signal' && d.name) {
      extra = ` (${d.name} = ${d.value})`;
    } else if (ev.kind === 'anomaly' && d.sensor) {
      extra = ` (${d.sensor} severity=${d.severity} value=${d.value})`;
    } else if (ev.kind === 'ticket' && d.key) {
      extra = ` (${d.system} ${d.key} priority=${d.priority})`;
    }
    lines.push(`[${ev.source}/${ev.kind}] ${ev.actor}: ${ev.body}${extra}`);
  }
  return lines;
}

function fmt(v) {
  return typeof v === 'number' ? v.toFixed(1) : String(v);
}

// ── parseWardenJSON: extract + validate model output ─────────────────────────

/**
 * Extract the first JSON object from arbitrary model output and validate
 * proposals against the allow-list. Never throws.
 * Accepts string, already-parsed object (Workers AI response_format: json_object returns
 * an object directly), or anything else (coerced to string).
 * @param {string|object} raw   - raw model output
 * @param {object} [pendingActions] - Set/array of action names already pending in the room
 * @returns {{ say: string, proposals: Array<{action,target,params,rationale}> } | null}
 */
export function parseWardenJSON(raw, pendingActions = new Set()) {
  try {
    let obj;
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      // Workers AI with response_format: json_object returns the object directly
      obj = raw;
    } else {
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '';
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start === -1 || end === -1 || end <= start) return null;
      const candidate = text.slice(start, end + 1);
      try {
        obj = JSON.parse(candidate);
      } catch {
        return null;
      }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

    const say = typeof obj.say === 'string' ? obj.say : '';

    const rawProposals = Array.isArray(obj.proposals) ? obj.proposals : [];
    const proposals = [];
    const seen = new Set();
    for (const p of rawProposals) {
      if (!p || typeof p !== 'object') continue;
      if (typeof p.action !== 'string' || !ALLOWED_ACTIONS.includes(p.action)) continue;
      if (pendingActions.has(p.action) || seen.has(p.action)) continue; // dup of pending or itself
      const params = (p.params && typeof p.params === 'object' && !Array.isArray(p.params)) ? p.params : {};
      proposals.push({
        action: p.action,
        target: typeof p.target === 'string' ? p.target : defaultTarget(p.action),
        params,
        rationale: typeof p.rationale === 'string' ? p.rationale : '',
      });
      seen.add(p.action);
      if (proposals.length >= 2) break; // at most 2 proposals
    }

    return { say, proposals };
  } catch {
    return null;
  }
}

function defaultTarget(action) {
  switch (action) {
    case 'close_door':
    case 'boost_compressor':
    case 'switch_backup_compressor':
      return 'freezer-07';
    case 'comment_ticket':
      return 'latest-ticket';
    case 'page_on_call':
      return 'on-call';
    default:
      return null;
  }
}

// ── Rule playbook (deterministic fallback) ─────────────────────────────────────

/**
 * Deterministic rule-based proposals (Design: rule playbook table).
 * @param {object[]} events - recent RoomEvents
 * @param {object}   device - current device state
 * @param {object}   pendingActions - Set of action names already pending
 * @returns {{ say: string, proposals: Array<{action,target,params,rationale}> }}
 */
export function playbook(events, device, pendingActions = new Set()) {
  const proposals = [];
  const push = (action, rationale, params = {}) => {
    if (pendingActions.has(action) || proposals.some((p) => p.action === action)) return;
    if (proposals.length >= 2) return;
    proposals.push({ action, target: defaultTarget(action), params, rationale });
  };

  const temp = device?.temp;
  const door = device?.door;
  const load = device?.load;
  const fault = device?.fault;

  // Scan recent events (most relevant last). Anomalies and tickets drive the playbook.
  const anomalies = events.filter((e) => e.kind === 'anomaly');
  const tickets = events.filter((e) => e.kind === 'ticket');
  const lastTicket = tickets[tickets.length - 1];

  let say = 'Warden watching. All quiet in the lab.';

  // Rule 1: anomaly door.open -> close_door
  const doorAnomaly = anomalies.some((a) => {
    const name = a.data?.sensor ?? '';
    return name.endsWith('door.open');
  }) || door === 1;
  if (doorAnomaly || fault === 'door_ajar' || door === 1) {
    push('close_door', 'Freezer door is open — closing it will stop the temperature rise.');
    say = 'The freezer door is ajar. Proposing to close it.';
  }

  // Rule 2: freezer.temp warn (-70 < temp <= -60) -> boost_compressor
  const tempWarnAnomaly = anomalies.some((a) => {
    const name = a.data?.sensor ?? '';
    return name.endsWith('freezer.temp') && a.data?.severity === 'warn';
  });
  if (tempWarnAnomaly || (typeof temp === 'number' && temp > -70 && temp <= -60)) {
    push('boost_compressor', `Temperature ${fmt(temp)} °C is above the warn threshold (-70 °C). Boosting the compressor.`);
    say = 'Temperature is drifting warm. Proposing a compressor boost.';
  }

  // Rule 3: compressor.load high or temp critical -> switch_backup_compressor + page_on_call
  const loadAnomaly = anomalies.some((a) => {
    const name = a.data?.sensor ?? '';
    return name.endsWith('compressor.load');
  });
  const tempCritical = typeof temp === 'number' && temp > -60;
  const tempCritAnomaly = anomalies.some((a) => {
    const name = a.data?.sensor ?? '';
    return name.endsWith('freezer.temp') && a.data?.severity === 'critical';
  });

  if (loadAnomaly || (typeof load === 'number' && load >= 0.98) || fault === 'compressor_fail') {
    push('switch_backup_compressor', 'Compressor load critical or failed — switching to backup.');
    say = 'The compressor is failing. Proposing the backup and a page.';
  }
  if (tempCritical || tempCritAnomaly || fault === 'compressor_fail') {
    push('switch_backup_compressor', 'Temperature critical — switching to backup compressor.');
    push('page_on_call', `Temperature ${fmt(temp)} °C exceeds the critical threshold (-60 °C).`);
    say = 'Temperature critical. Proposing backup compressor and paging on-call.';
  }

  // Rule 4: new ticket mentioning freezer/temp -> comment_ticket with current temperature
  if (lastTicket) {
    const t = lastTicket.data ?? {};
    const text = `${t.summary ?? ''} ${lastTicket.body ?? ''}`.toLowerCase();
    if (/freezer|temp|cold|biobank|lab/.test(text) && !pendingActions.has('comment_ticket')) {
      const tempStr = typeof temp === 'number' ? `${temp.toFixed(2)} °C` : 'unknown';
      push('comment_ticket',
        `Post current freezer status (temp ${tempStr}) as a comment on ${t.system} ticket ${t.key}.`,
        { comment: `Current freezer-07 temperature: ${tempStr}.` });
      say = 'A new ticket mentions the freezer. Proposing a status comment.';
    }
  }

  return { say, proposals };
}

// ── think: model call with timeout, fallback to playbook ───────────────────────

const MODEL_ID = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const THINK_TIMEOUT_MS = 8_000;

/**
 * Build the system + user prompts.
 */
export function buildMessages(contextLines) {
  return [
    {
      role: 'system',
      content:
        'You are the Warden of a night-shift lab room. You see sensor signals, tickets, and messages ' +
        'from humans and agents. Propose at most 2 actions from ALLOWED_ACTIONS. Answer ONLY JSON.',
    },
    {
      role: 'user',
      content:
        'ALLOWED_ACTIONS: ' + ALLOWED_ACTIONS.join(', ') +
        '\n\nRoom context (most recent last):\n' + contextLines.join('\n') +
        '\n\nRespond with ONLY a JSON object: {"say": "one short sentence to the room", ' +
        '"proposals": [{"action": "...", "target": "...", "params": {}, "rationale": "..."}]}',
    },
  ];
}

/**
 * Model adapter: `run(messages)` -> string. Falls back to the playbook
 * when the model is unavailable, slow (> 8 s), or returns invalid JSON.
 *
 * @param {object}   opts
 * @param {object[]} opts.events   - last 30 events
 * @param {object}   opts.device   - current device state
 * @param {Set}      opts.pendingActions - actions already pending in the room
 * @param {Function} [opts.model]  - async (messages) => string; defaults to env-less (always fallback)
 * @param {number}   [opts.timeoutMs]
 * @returns {Promise<{say, proposals, used: 'model'|'playbook', error?: string}>}
 */
export async function think({ events, device, pendingActions, model, timeoutMs = THINK_TIMEOUT_MS }) {
  const pending = pendingActions instanceof Set ? pendingActions : new Set(pendingActions ?? []);

  if (typeof model === 'function') {
    let raw;
    try {
      const messages = buildMessages(buildContext(events, device));
      raw = await withTimeout(model(messages), timeoutMs);
    } catch (e) {
      // Model unavailable or timed out
      const result = playbook(events, device, pending);
      return {
        ...result,
        say: `${result.say} (Warden model unavailable — using the rule playbook.)`,
        used: 'playbook',
        error: e instanceof Error ? e.message : String(e),
      };
    }

    const parsed = parseWardenJSON(raw, pending);
    if (parsed && (parsed.proposals.length > 0 || parsed.say)) {
      return { ...parsed, used: 'model' };
    }

    // Model returned output we could not parse or produced no valid proposals
    const result = playbook(events, device, pending);
    return {
      ...result,
      used: 'playbook',
      error: 'model output was not valid Warden JSON',
    };
  }

  const result = playbook(events, device, pending);
  return {
    say: model
      ? result.say
      : `${result.say} (Warden is running the rule playbook.)`,
    proposals: result.proposals,
    used: 'playbook',
  };
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Warden model timed out after ${ms} ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}
