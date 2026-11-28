/**
 * Frankenroom — room UI
 * Plain ES module. No framework, no external CDN, no build step.
 * Talks only to the API documented in .kiro/specs/frankenroom-core/design.md
 */

// ── Constants ────────────────────────────────────────────────────────────────

const POLL_MS  = 1500;  // events poll interval
const TICK_MS  = 2000;  // sim tick interval
const SPARKLINE_MAX = 120; // max temperature history points

/** Human-readable action labels per ALLOWED_ACTIONS */
const ACTION_LABELS = {
  close_door:                'Close the freezer door (remote latch)',
  boost_compressor:          'Boost compressor to 100%',
  switch_backup_compressor:  'Switch to backup compressor',
  comment_ticket:            'Post status to the ticket',
  page_on_call:              'Page the on-call engineer',
};

// ── State ────────────────────────────────────────────────────────────────────

const state = {
  roomId:        'lab',
  lastEventId:   0,
  counts:        {},
  device:        null,
  tempHistory:   [],   // { ts, temp }[]
  proposals:     [],   // Proposal[] (pending)
  seenEventIds:  new Set(),
  seenPropIds:   new Set(),
  pollTimer:     null,
  tickTimer:     null,
  pollOk:        false,
  /** Whether the user has scrolled away from the bottom of the timeline */
  timelineScrolledUp: false,
  /** collapsed sensor group row in the timeline, updated in place */
  sensorGroupEl: null,
  sensorGroupData: {},
};

// ── Boot ─────────────────────────────────────────────────────────────────────

function boot() {
  // Room id from URL hash, default "lab"
  const hash = location.hash.slice(1).trim();
  state.roomId = hash || 'lab';

  // Keep hash in sync
  if (!location.hash) history.replaceState(null, '', '#' + state.roomId);

  // Reflect room id in the badge
  el('room-id-badge').textContent = '#' + state.roomId;

  // Populate endpoint codes and curl samples
  buildEndpointUI();

  // Restore composer name from localStorage
  const savedName = localStorage.getItem('frankenroom.name');
  if (savedName) el('composer-name').value = savedName;

  // Wire up composer
  el('composer').addEventListener('submit', onSendMessage);
  el('composer-name').addEventListener('change', () => {
    localStorage.setItem('frankenroom.name', el('composer-name').value.trim());
  });

  // Wire up fault buttons
  el('btn-door-ajar').addEventListener('click', () => injectFault('door_ajar'));
  el('btn-comp-fail').addEventListener('click', () => injectFault('compressor_fail'));
  el('btn-clear-fault').addEventListener('click', () => injectFault('clear'));

  // Track whether user has scrolled up in the timeline
  el('timeline').addEventListener('scroll', onTimelineScroll, { passive: true });

  // Jump back to the newest events
  el('jump-to-latest').addEventListener('click', () => {
    state.timelineScrolledUp = false;
    const t = el('timeline');
    t.scrollTop = t.scrollHeight;
    el('jump-to-latest').hidden = true;
  });

  // Wire up copy buttons
  document.querySelectorAll('.btn-copy').forEach(btn => {
    btn.addEventListener('click', onCopy);
  });

  // Wire up Try-it buttons
  document.querySelectorAll('.btn-try').forEach(btn => {
    btn.addEventListener('click', onTryIt);
  });

  // Start polling and ticking
  startPolling();
  startTicking();
}

// ── API helpers ───────────────────────────────────────────────────────────────

function apiBase() {
  return `/api/rooms/${state.roomId}`;
}

async function apiFetch(path, opts = {}) {
  const url = path.startsWith('/') ? path : apiBase() + '/' + path;
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ── Polling ───────────────────────────────────────────────────────────────────

function startPolling() {
  poll(); // immediate first call
  state.pollTimer = setInterval(poll, POLL_MS);
}

async function poll() {
  try {
    const { ok, data } = await apiFetch(
      `/api/rooms/${state.roomId}/events?after=${state.lastEventId}`
    );
    if (!ok) { setPulse('warn'); return; }

    setPulse('ok');

    if (data.events?.length) {
      data.events.forEach(renderEvent);
      state.lastEventId = data.events[data.events.length - 1].id;
    }

    if (data.counts) updateCounts(data.counts);
    if (data.device) updateDevice(data.device);
    if (data.pending) syncProposals(data.pending);

  } catch {
    setPulse('error');
  }
}

// ── Ticking ───────────────────────────────────────────────────────────────────

function startTicking() {
  tick();
  state.tickTimer = setInterval(() => {
    if (!document.hidden) tick();
  }, TICK_MS);
}

async function tick() {
  await apiFetch(`/api/rooms/${state.roomId}/tick`, { method: 'POST', body: '{}' });
}

// ── Message composer ──────────────────────────────────────────────────────────

async function onSendMessage(e) {
  e.preventDefault();
  const actor = el('composer-name').value.trim() || 'Night shift';
  const body  = el('composer-body').value.trim();
  if (!body) return;

  const btn = el('composer').querySelector('.btn-primary');
  btn.disabled = true;

  try {
    const { ok } = await apiFetch(`/api/rooms/${state.roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ actor, body }),
    });
    if (ok) {
      el('composer-body').value = '';
      localStorage.setItem('frankenroom.name', actor);
    }
  } finally {
    btn.disabled = false;
    el('composer-body').focus();
  }
}

// ── Fault injection ───────────────────────────────────────────────────────────

async function injectFault(fault) {
  const { ok, data } = await apiFetch(`/api/rooms/${state.roomId}/fault`, {
    method: 'POST',
    body: JSON.stringify({ fault }),
  });
  if (ok && data.device) updateDevice(data.device);
}

// ── Timeline auto-scroll ──────────────────────────────────────────────────────

/**
 * Track whether the user has scrolled away from the newest events.
 * While at (or near) the bottom, new events auto-scroll into view;
 * once the user scrolls up, auto-scroll pauses so they can read history.
 */
function onTimelineScroll() {
  const t = el('timeline');
  const nearBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
  state.timelineScrolledUp = !nearBottom;
  const jump = el('jump-to-latest');
  if (jump) jump.hidden = !state.timelineScrolledUp;
}

/** Scroll the timeline to the newest event (used when the user is at the bottom). */
function maybeScrollToLatest() {
  if (state.timelineScrolledUp) return;
  const t = el('timeline');
  t.scrollTop = t.scrollHeight;
}

// ── Render events ─────────────────────────────────────────────────────────────

/**
 * Render a single RoomEvent into the timeline.
 * Sensor signal events are merged into a single live group row.
 */
function renderEvent(ev) {
  if (state.seenEventIds.has(ev.id)) return;
  state.seenEventIds.add(ev.id);

  const timeline = el('timeline');
  const empty    = el('timeline-empty');
  if (empty) empty.remove();

  // Group sensor signals in one updating row
  if (ev.source === 'sensor' && ev.kind === 'signal') {
    updateSensorGroup(ev, timeline);
    maybeScrollToLatest();
    return;
  }

  // All other events get their own row
  const row = buildEventRow(ev);
  timeline.appendChild(row);
  maybeScrollToLatest();
}

function updateSensorGroup(ev, timeline) {
  // Merge the new reading into the shared group object.
  // The sensor name may be a full URN like 'urn:dev:freezer-07:freezer.temp';
  // key the group by the suffix after the last ':' so lookups are consistent
  // regardless of base name.
  const data = ev.data || {};
  if (data.name) {
    const key = data.name.includes(':')
      ? data.name.slice(data.name.lastIndexOf(':') + 1)
      : data.name;
    state.sensorGroupData[key] = { value: data.value, unit: data.unit };
  }

  if (!state.sensorGroupEl || !timeline.contains(state.sensorGroupEl)) {
    // Create the grouped row
    const row = document.createElement('div');
    row.className = 'event-row sensor-group';
    row.setAttribute('role', 'listitem');
    row.innerHTML = `
      <div class="event-tab src-sensor" aria-hidden="true"></div>
      <div class="event-content">
        <div class="event-meta">
          <span class="event-actor">freezer-07</span>
          <time class="event-time" data-ts="${ev.ts}">${relTime(ev.ts)}</time>
        </div>
        <div class="sensor-group-data" id="sensor-group-data"></div>
      </div>`;
    timeline.appendChild(row);
    state.sensorGroupEl = row;
  }

  // Update the timestamp
  const timeEl = state.sensorGroupEl.querySelector('[data-ts]');
  if (timeEl) { timeEl.dataset.ts = ev.ts; timeEl.textContent = relTime(ev.ts); }

  // Re-render the sensor data chips
  const dataEl = state.sensorGroupEl.querySelector('#sensor-group-data');
  if (dataEl) dataEl.innerHTML = renderSensorGroupData(state.sensorGroupData);
}

function renderSensorGroupData(grouped) {
  const parts = [];
  const temp  = grouped['freezer.temp'];
  const door  = grouped['door.open'];
  const load  = grouped['compressor.load'];
  const power = grouped['power.kw'];

  if (temp !== undefined) {
    const cls = temp.value > -60 ? 'temp-crit' : temp.value > -70 ? 'temp-warn' : '';
    parts.push(`<span class="sensor-datum ${cls}">${temp.value.toFixed(1)} °C</span>`);
  }
  if (door !== undefined) {
    const cls  = door.value ? 'door-open' : '';
    const text = door.value ? 'door open' : 'door closed';
    parts.push(`<span class="sensor-datum ${cls}">${text}</span>`);
  }
  if (load !== undefined) {
    parts.push(`<span class="sensor-datum">load ${(load.value * 100).toFixed(0)}%</span>`);
  }
  if (power !== undefined) {
    parts.push(`<span class="sensor-datum">${power.value.toFixed(2)} kW</span>`);
  }
  return parts.join('');
}

function buildEventRow(ev) {
  const row = document.createElement('div');
  const anomalyClass = ev.kind === 'anomaly'
    ? (ev.data?.level === 'critical' ? ' anomaly-crit' : ' anomaly-warn')
    : '';
  row.className = `event-row${anomalyClass}`;
  row.setAttribute('role', 'listitem');

  const chip = buildChip(ev);

  row.innerHTML = `
    <div class="event-tab src-${ev.source}" aria-hidden="true"></div>
    <div class="event-content">
      <div class="event-meta">
        <span class="event-actor" title="${esc(ev.actor)}">${esc(truncate(ev.actor, 28))}</span>
        <time class="event-time" datetime="${new Date(ev.ts).toISOString()}">${relTime(ev.ts)}</time>
      </div>
      <div class="event-body">${esc(ev.body)}</div>
      ${chip ? `<div>${chip}</div>` : ''}
    </div>`;

  return row;
}

function buildChip(ev) {
  const d = ev.data || {};
  if (ev.kind === 'ticket') {
    const key   = d.key   || d.number || '';
    const prio  = d.priority || '';
    const sys   = d.system ? d.system.toUpperCase() : '';
    const label = [sys, key, prio].filter(Boolean).join(' · ');
    return label ? `<span class="event-chip chip-ticket">${esc(label)}</span>` : '';
  }
  if (ev.kind === 'signal' && d.name) {
    const val = typeof d.value === 'number' ? d.value.toFixed(2) : d.value;
    const unit = d.unit ? ` ${d.unit}` : '';
    return `<span class="event-chip chip-signal">${esc(d.name)} ${esc(String(val))}${esc(unit)}</span>`;
  }
  if (ev.kind === 'action' && d.outbound) {
    const sys = d.system || d.outbound?.routing_key ? 'PagerDuty' : (d.outbound?.type ? 'Jira' : 'ticket');
    return `<span class="event-chip chip-action">${esc(sys)} · outbound payload recorded</span>`;
  }
  if (ev.kind === 'action') {
    return `<span class="event-chip chip-action">${esc(ev.body.slice(0, 60))}</span>`;
  }
  if (ev.source === 'warden' && ev.kind === 'proposal') {
    return `<span class="event-chip chip-warden">proposal pending</span>`;
  }
  return '';
}

// ── Update counts ─────────────────────────────────────────────────────────────

function updateCounts(counts) {
  const sources = ['human', 'mcp', 'a2a', 'ticket', 'sensor', 'warden', 'system'];
  sources.forEach(src => {
    const n   = counts[src] || 0;
    const cel = document.getElementById(`count-${src}`);
    if (!cel) return;
    cel.textContent = n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
    cel.classList.toggle('has-events', n > 0);
  });
  state.counts = counts;
}

// ── Update device card ────────────────────────────────────────────────────────

function updateDevice(device) {
  if (!device) return;
  state.device = device;

  const temp = typeof device.temp === 'number' ? device.temp : null;

  // Temperature display
  const tempEl = el('device-temp');
  if (temp !== null) {
    tempEl.textContent = temp.toFixed(1);
    tempEl.classList.remove('temp-warn', 'temp-crit');
    if (temp > -60)      tempEl.classList.add('temp-crit');
    else if (temp > -70) tempEl.classList.add('temp-warn');
  }

  // Track history for sparkline
  if (temp !== null) {
    state.tempHistory.push({ ts: Date.now(), temp });
    if (state.tempHistory.length > SPARKLINE_MAX) {
      state.tempHistory.shift();
    }
    drawSparkline();
  }

  // Door
  const doorEl = el('device-door');
  if (typeof device.door !== 'undefined') {
    const open = device.door === 1 || device.door === true;
    doorEl.textContent = open ? 'Open ⚠' : 'Closed';
    doorEl.style.color = open ? 'var(--amber)' : 'var(--green)';
  }

  // Compressor load bar
  const loadPct = typeof device.load === 'number' ? device.load : 0;
  const barEl   = el('device-load-bar');
  const barTrack = el('device-load-bar-track');
  const pctText  = el('device-load-pct');
  const pct      = Math.round(loadPct * 100);
  barEl.style.width = pct + '%';
  barTrack.setAttribute('aria-valuenow', pct);
  pctText.textContent = pct + '%';
  barEl.classList.remove('load-warn', 'load-crit');
  if (loadPct >= 0.98)      barEl.classList.add('load-crit');
  else if (loadPct >= 0.85) barEl.classList.add('load-warn');

  // Backup compressor
  const backupEl = el('device-backup');
  if (typeof device.backup !== 'undefined') {
    backupEl.textContent = device.backup ? 'Active' : 'Standby';
    backupEl.style.color = device.backup ? 'var(--green)' : 'var(--muted)';
  }

  // Fault badge
  const faultRow  = el('device-fault-row');
  const faultText = el('device-fault');
  if (device.fault) {
    faultRow.hidden = false;
    faultText.textContent = device.fault.replace(/_/g, ' ');
  } else {
    faultRow.hidden = true;
  }

  // Sim clock label
  if (device.time_scale) {
    const scaleEl = el('device-time-scale');
    if (scaleEl) scaleEl.textContent = `sim clock ×${device.time_scale}`;
  }
}

// ── Sparkline ─────────────────────────────────────────────────────────────────

function drawSparkline() {
  const canvas = /** @type {HTMLCanvasElement} */ (el('sparkline'));
  const ctx    = canvas.getContext('2d');
  const W = canvas.clientWidth  || canvas.width;
  const H = canvas.clientHeight || canvas.height;

  // Respect device pixel ratio for crisp rendering
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
    canvas.width  = W * dpr;
    canvas.height = H * dpr;
    ctx.scale(dpr, dpr);
  }

  ctx.clearRect(0, 0, W, H);

  const pts = state.tempHistory;
  if (pts.length < 2) return;

  const vals = pts.map(p => p.temp);
  const min  = Math.min(...vals, -85);
  const max  = Math.max(...vals, -55);
  const range = max - min || 1;

  const toX = i => (i / (pts.length - 1)) * W;
  const toY = v => H - ((v - min) / range) * H * 0.85 - H * 0.075;

  // Setpoint line at -80 °C
  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = '#2e3238';
  ctx.lineWidth = 1;
  const spY = toY(-80);
  ctx.beginPath();
  ctx.moveTo(0, spY);
  ctx.lineTo(W, spY);
  ctx.stroke();
  ctx.restore();

  // Temperature line
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = toX(i);
    const y = toY(p.temp);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });

  // Colour based on latest temperature
  const latest = vals[vals.length - 1];
  const lineColor = latest > -60 ? '#c0574b' : latest > -70 ? '#d6a14a' : '#8fbf8a';
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.stroke();
}

// ── Proposals ─────────────────────────────────────────────────────────────────

function syncProposals(pending) {
  const list = el('proposals-list');
  const badge = el('proposals-count-badge');
  const emptyEl = el('proposals-empty');

  // Remove decided proposals that are no longer pending
  const pendingIds = new Set(pending.map(p => p.id));

  // Remove cards that are no longer in the pending list
  list.querySelectorAll('.proposal-card').forEach(card => {
    if (!pendingIds.has(card.dataset.pid)) {
      card.remove();
    }
  });

  // Add new proposals
  pending.forEach(proposal => {
    if (!state.seenPropIds.has(proposal.id)) {
      state.seenPropIds.add(proposal.id);
      const card = buildProposalCard(proposal);
      list.insertBefore(card, list.firstChild);
    }
  });

  // Update empty state and badge
  const count = list.querySelectorAll('.proposal-card').length;
  if (emptyEl) emptyEl.style.display = count === 0 ? '' : 'none';
  badge.hidden = count === 0;
  badge.textContent = String(count);
}

function buildProposalCard(proposal) {
  const card = document.createElement('div');
  card.className = 'proposal-card';
  card.dataset.pid = proposal.id;
  card.setAttribute('role', 'article');
  card.setAttribute('aria-label', `Proposal: ${ACTION_LABELS[proposal.action] || proposal.action}`);

  const sourceLabel = proposal.by_source === 'warden' ? 'Warden'
    : proposal.by_source === 'mcp'    ? 'MCP agent'
    : proposal.by_source === 'a2a'    ? 'A2A agent'
    : proposal.by_source;

  const actionLabel = ACTION_LABELS[proposal.action] || proposal.action;

  card.innerHTML = `
    <div class="proposal-by">
      <span class="proposal-by-badge">${esc(sourceLabel)}</span>
      <span>${esc(proposal.by_actor || '')}</span>
    </div>
    <div class="proposal-action">${esc(actionLabel)}</div>
    <div class="proposal-rationale">${esc(proposal.rationale || '')}</div>
    <div class="proposal-buttons">
      <button class="btn-approve" aria-label="Approve: ${esc(actionLabel)}">Approve</button>
      <button class="btn-deny"    aria-label="Deny: ${esc(actionLabel)}">Deny</button>
    </div>`;

  card.querySelector('.btn-approve').addEventListener('click', () => onDecide(proposal.id, 'approve', card));
  card.querySelector('.btn-deny').addEventListener('click', () => onDecide(proposal.id, 'deny', card));

  return card;
}

async function onDecide(pid, decision, card) {
  const by = el('composer-name').value.trim() || 'Night shift';

  // Disable both buttons immediately
  card.querySelectorAll('button').forEach(b => b.disabled = true);

  const { ok, status, data } = await apiFetch(
    `/api/rooms/${state.roomId}/proposals/${pid}/decision`,
    { method: 'POST', body: JSON.stringify({ decision, by }) }
  );

  if (status === 409) {
    // Already decided by someone else
    card.querySelector('.proposal-buttons').innerHTML =
      `<div class="proposal-decided">Already decided.</div>`;
    setTimeout(() => card.remove(), 2000);
    return;
  }

  if (ok) {
    if (decision === 'approve') {
      triggerLightning();
    }
    // Show decided state briefly then remove
    card.querySelector('.proposal-buttons').innerHTML =
      `<div class="proposal-decided ${decision === 'approve' ? 'approved' : 'denied'}">
        ${decision === 'approve' ? '✓ Approved' : '✗ Denied'}
      </div>`;
    setTimeout(() => {
      card.remove();
      const count = el('proposals-list').querySelectorAll('.proposal-card').length;
      el('proposals-count-badge').hidden = count === 0;
      el('proposals-count-badge').textContent = String(count);
      if (count === 0) {
        const emptyEl = el('proposals-empty');
        if (emptyEl) emptyEl.style.display = '';
      }
    }, 1800);
  } else {
    // Re-enable on failure
    card.querySelectorAll('button').forEach(b => b.disabled = false);
  }
}

// ── Lightning flash ───────────────────────────────────────────────────────────

function triggerLightning() {
  const overlay = el('lightning');
  overlay.classList.add('active');
  setTimeout(() => overlay.classList.remove('active'), 1600);
}

// ── Endpoint UI ───────────────────────────────────────────────────────────────

function buildEndpointUI() {
  const id = state.roomId;
  const origin = location.origin;

  const endpoints = {
    mcp:    `/api/rooms/${id}/mcp`,
    a2a:    `/api/rooms/${id}/a2a`,
    ticket: `/api/rooms/${id}/webhooks/ticket`,
    senml:  `/api/rooms/${id}/senml`,
  };

  // Set endpoint path display
  for (const [key, path] of Object.entries(endpoints)) {
    const el_ = document.getElementById(`ep-${key}`);
    if (el_) el_.textContent = path;
  }

  // Build sample payloads
  const mcpPayload = {
    jsonrpc: '2.0', id: 1,
    method: 'tools/call',
    params: {
      name: 'post_message',
      arguments: { actor: 'night-ops-agent', body: 'Checking freezer-07 status.' }
    }
  };

  const a2aPayload = {
    jsonrpc: '2.0', id: 2,
    method: 'message/send',
    params: {
      message: {
        role: 'user',
        parts: [{ type: 'text', text: 'Is dry ice needed for freezer-07?' }]
      },
      metadata: { from: 'LabSupplyAgent', protocol: 'a2a/0.2' }
    }
  };

  const ticketPayload = {
    webhookEvent: 'jira:issue_created',
    issue: {
      id: '10099',
      key: 'LAB-142',
      self: `${origin}/rest/api/3/issue/10099`,
      fields: {
        summary: 'Biobank freezer 07 alarm beeping',
        priority: { name: 'P2' },
        status:   { name: 'Open' }
      }
    }
  };

  // Handheld probe SenML pack
  const now = Math.floor(Date.now() / 1000);
  const senmlPayload = [
    { bn: 'urn:dev:probe-01:', bt: now, bu: 'Cel', n: 'freezer.temp', v: -71.4 },
    { n: 'door.open',       u: '1',  v: 1 },
    { n: 'compressor.load', u: '1',  v: 0.92 },
    { n: 'power.kw',        u: 'kW', v: 2.02 },
  ];

  // Render payload previews
  document.getElementById('try-mcp-payload').textContent    = JSON.stringify(mcpPayload, null, 2);
  document.getElementById('try-a2a-payload').textContent    = JSON.stringify(a2aPayload, null, 2);
  document.getElementById('try-ticket-payload').textContent = JSON.stringify(ticketPayload, null, 2);
  document.getElementById('try-senml-payload').textContent  = JSON.stringify(senmlPayload, null, 2);

  // Store payloads for the Try-it buttons
  window.__tryPayloads = { mcpPayload, a2aPayload, ticketPayload, senmlPayload };

  // Build curl strings for the Copy buttons
  window.__curlStrings = {
    'ep-mcp':    buildCurl(`${origin}${endpoints.mcp}`,    mcpPayload),
    'ep-a2a':    buildCurl(`${origin}${endpoints.a2a}`,    a2aPayload),
    'ep-ticket': buildCurl(`${origin}${endpoints.ticket}`, ticketPayload),
    'ep-senml':  buildCurl(`${origin}${endpoints.senml}`,  senmlPayload),
  };
}

function buildCurl(url, payload) {
  return `curl -s -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(payload)}'`;
}

// ── Copy curl ─────────────────────────────────────────────────────────────────

function onCopy(e) {
  const btn     = e.currentTarget;
  const copyKey = btn.dataset.copy;
  const text    = window.__curlStrings?.[copyKey] || document.getElementById(copyKey)?.textContent || '';

  navigator.clipboard.writeText(text).then(() => {
    btn.textContent = 'Copied!';
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = 'Copy curl';
      btn.classList.remove('copied');
    }, 1800);
  }).catch(() => {
    // Fallback: select the code element
    const codeEl = document.getElementById(copyKey);
    if (codeEl) {
      const range = document.createRange();
      range.selectNode(codeEl);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    }
  });
}

// ── Try-it ────────────────────────────────────────────────────────────────────

async function onTryIt(e) {
  const btn    = e.currentTarget;
  const stitch = btn.dataset.stitch;
  const resultEl = document.getElementById(`try-${stitch}-result`);
  const p = window.__tryPayloads;

  const map = {
    mcp:    { path: `/api/rooms/${state.roomId}/mcp`,             body: p.mcpPayload },
    a2a:    { path: `/api/rooms/${state.roomId}/a2a`,             body: p.a2aPayload },
    ticket: { path: `/api/rooms/${state.roomId}/webhooks/ticket`, body: p.ticketPayload },
    senml:  { path: `/api/rooms/${state.roomId}/senml`,           body: p.senmlPayload },
  };

  const target = map[stitch];
  if (!target) return;

  btn.disabled = true;
  resultEl.className = 'try-result';
  resultEl.textContent = 'Sending…';
  resultEl.style.display = 'block';

  try {
    const { ok, status, data } = await apiFetch(target.path, {
      method: 'POST',
      body: JSON.stringify(target.body),
    });
    resultEl.className = ok ? 'try-result ok' : 'try-result fail';
    const preview = JSON.stringify(data).slice(0, 200);
    resultEl.textContent = ok
      ? `✓ ${status} — ${preview}`
      : `✗ ${status} — ${preview}`;
  } catch (err) {
    resultEl.className = 'try-result fail';
    resultEl.textContent = `✗ Network error: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ── Pulse dot ─────────────────────────────────────────────────────────────────

function setPulse(state_) {
  const dot = el('pulse-dot');
  dot.className = `pulse-dot pulse-${state_}`;
  const labels = {
    idle:  'Polling status: connecting',
    ok:    'Polling status: connected',
    warn:  'Polling status: degraded',
    error: 'Polling status: error',
  };
  dot.setAttribute('aria-label', labels[state_] || 'Polling status');
}

// ── Relative time ─────────────────────────────────────────────────────────────

function relTime(ts) {
  const delta = (Date.now() - ts) / 1000;
  if (delta < 5)   return 'just now';
  if (delta < 60)  return `${Math.floor(delta)}s ago`;
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function el(id) { return document.getElementById(id); }

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max) + '…' : str;
}

// Update relative times periodically so they stay fresh
setInterval(() => {
  document.querySelectorAll('time[data-ts]').forEach(el_ => {
    el_.textContent = relTime(Number(el_.dataset.ts));
  });
  document.querySelectorAll('time[datetime]').forEach(el_ => {
    const ts = new Date(el_.getAttribute('datetime')).getTime();
    if (!isNaN(ts)) el_.textContent = relTime(ts);
  });
}, 15_000);

// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', boot);
