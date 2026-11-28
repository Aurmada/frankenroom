// Threshold-based anomaly detection with hysteresis over signal events.
// Pure functions – no I/O.
// Alarms state is kept in rooms.sim.alarms (a plain object keyed by sensor name).

import { makeEvent } from './event.js';

// ---------- Thresholds ----------
// Each rule: { sensor, test(value, alarms) -> boolean, clearTest(value) -> boolean, severity }
// door.open is special: it fires only after DOOR_OPEN_SIMULATED_SECS of continuous open time.
// The alarm state tracks `door_open_since` (simulated seconds) for the door rule.

const DOOR_OPEN_THRESHOLD_SECS = 60; // simulated seconds

const RULES = [
  {
    // freezer.temp warn: > -70 °C
    sensor: 'freezer.temp',
    severity: 'warn',
    test:      (v) => typeof v === 'number' && v > -70 && v <= -60,
    clearTest: (v) => typeof v === 'number' && v <= -72, // 2 °C hysteresis band
  },
  {
    // freezer.temp critical: > -60 °C
    sensor: 'freezer.temp',
    severity: 'critical',
    test:      (v) => typeof v === 'number' && v > -60,
    clearTest: (v) => typeof v === 'number' && v <= -62, // 2 °C hysteresis band
  },
  {
    // door.open warn: open for >= 60 simulated seconds
    sensor: 'door.open',
    severity: 'warn',
    // test receives (value, alarms, simT) — simT is the current sim clock (seconds)
    test:      (v, alarms, simT) => {
      if (!(v === 1 || v === true)) return false;
      const since = alarms['door.open:since'];
      if (since === undefined) {
        // Start tracking — record when door first opened (simT may be undefined → use 0)
        alarms['door.open:since'] = typeof simT === 'number' ? simT : 0;
        return false; // not yet past threshold
      }
      const elapsed = typeof simT === 'number' ? simT - since : 0;
      return elapsed >= DOOR_OPEN_THRESHOLD_SECS;
    },
    clearTest: (v) => v === 0 || v === false,
    // Also clear the timer when door closes
    onClear: (alarms) => { delete alarms['door.open:since']; },
  },
  {
    // compressor.load warn: >= 0.98
    sensor: 'compressor.load',
    severity: 'warn',
    test:      (v) => typeof v === 'number' && v >= 0.98,
    clearTest: (v) => typeof v === 'number' && v < 0.95, // 3% hysteresis band
  },
];

/**
 * Process an array of signal events and return anomaly events where thresholds
 * are crossed, respecting hysteresis (never two consecutive anomalies for the
 * same sensor+severity without a recovery event between them).
 *
 * @param {object[]} signalEvents - RoomEvent[] with kind:'signal'
 * @param {object}   alarms       - mutable alarm state { [sensor:severity]: 'active'|'clear' }
 * @param {string}   room
 * @param {number}   [simT]       - current sim clock in simulated seconds (for door timer)
 * @returns {object[]} anomaly RoomEvent[]
 */
export function detectAnomalies(signalEvents, alarms, room, simT) {
  const anomalies = [];

  for (const event of signalEvents) {
    if (event.kind !== 'signal') continue;
    const { name, value } = event.data ?? {};
    if (name === undefined || value === undefined) continue;

    for (const rule of RULES) {
      // Only look at rules for this sensor name.
      // The sensor name in data.name may be fully qualified (e.g. 'urn:dev:freezer-07:freezer.temp').
      // Match if the name ends with the rule sensor.
      if (!name.endsWith(rule.sensor)) continue;

      const alarmKey = `${name}:${rule.severity}`;
      const isActive = alarms[alarmKey] === 'active';

      if (!isActive && rule.test(value, alarms, simT)) {
        // Threshold crossed → emit anomaly, mark alarm active.
        alarms[alarmKey] = 'active';
        // Clear door timer now that it's fired
        if (rule.sensor === 'door.open') {
          delete alarms['door.open:since'];
        }
        anomalies.push(
          makeEvent({
            room,
            source: 'sensor',
            kind: 'anomaly',
            ts: event.ts,
            actor: event.actor ?? 'sensor',
            body: buildAnomalyBody(rule.sensor, rule.severity, value),
            data: {
              sensor: name,
              value,
              severity: rule.severity,
              threshold: rule.sensor,
            },
          })
        );
      } else if (isActive && rule.clearTest(value)) {
        // Returned to normal → mark alarm cleared (no event, just hysteresis state).
        alarms[alarmKey] = 'clear';
        if (rule.onClear) rule.onClear(alarms);
      } else if (!isActive && rule.sensor === 'door.open' && (value === 0 || value === false)) {
        // Door closed before threshold → reset the timer
        delete alarms['door.open:since'];
      }
    }
  }

  return anomalies;
}

function formatValue(v) {
  if (typeof v === 'number') return v.toFixed(2);
  return String(v);
}

/**
 * Build a human-readable anomaly body.
 * Machine fields (sensor name, raw value, threshold) remain in `data`.
 */
function buildAnomalyBody(sensorKey, severity, value) {
  switch (sensorKey) {
    case 'freezer.temp': {
      const tempStr = typeof value === 'number' ? value.toFixed(1) : String(value);
      const threshold = severity === 'critical' ? '-60 °C' : '-70 °C';
      return `Freezer 07 temperature ${tempStr} °C crossed the ${severity} threshold (${threshold})`;
    }
    case 'door.open':
      return `Freezer 07 door has been open for over 60 s`;
    case 'compressor.load': {
      const pct = typeof value === 'number' ? (value * 100).toFixed(0) : String(value);
      return `Freezer 07 compressor load ${pct}% crossed the ${severity} threshold (98%)`;
    }
    default: {
      const valStr = typeof value === 'number' ? value.toFixed(2) : String(value);
      return `${sensorKey} crossed ${severity} threshold (value: ${valStr})`;
    }
  }
}
