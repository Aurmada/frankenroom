// Deterministic cold-room simulator for a -80 °C biobank freezer.
// Pure functions only – no I/O.
// State: { temp, door, load, fault, setpoint, t, boost, backup }

/** Create the initial simulator state. */
export function initial() {
  return {
    temp: -80,      // current temperature (°C)
    door: 0,        // 0 = closed, 1 = ajar/open
    load: 0.55,     // compressor load 0..1
    fault: null,    // 'door_ajar' | 'compressor_fail' | null
    setpoint: -80,  // target temperature
    t: 0,           // simulation clock (seconds)
    boost: false,   // boost_compressor command active
    backup: false,  // backup compressor active
  };
}

const HEAT_BASE = 0.004;       // °C/s base heat leak
const HEAT_DOOR = 0.06;        // extra °C/s when door is open
const HEAT_FAIL = 0.03;        // extra °C/s when compressor_fail (warming from no cooling)
const LOAD_NORMAL = 0.55;      // normal target load
const LOAD_BOOST  = 1.0;       // boosted target load
const LOAD_RATE   = 0.05;      // how fast load moves toward target per second

// Equilibrium offset so cooling = heat leak at load=0.55, temp=-80, door closed:
//   HEAT_BASE = 0.004; cooling = 0.55 * 0.05 * (temp - setpoint + K) / 10
//   At equilibrium: 0.55 * 0.05 * K / 10 = 0.004  → K = 0.004*10/(0.55*0.05) ≈ 1.4545
const COOLING_OFFSET = 0.004 * 10 / (LOAD_NORMAL * 0.05); // ≈ 1.4545

/**
 * Advance the simulation by dtSeconds.
 * Returns a new state object (pure – does not mutate the input).
 * Deterministic for a given (state, dt) pair.
 */
export function step(state, dtSeconds) {
  if (typeof dtSeconds !== 'number' || dtSeconds <= 0) {
    return { ...state };
  }
  let { temp, door, load, fault, setpoint, t, boost, backup } = state;

  // Heat leak
  const heatLeak = HEAT_BASE + (door ? HEAT_DOOR : 0) + (fault === 'compressor_fail' && !backup ? HEAT_FAIL : 0);

  // Cooling: disabled when compressor_fail and no backup
  const coolingActive = fault !== 'compressor_fail' || backup;
  const targetLoad = boost ? LOAD_BOOST : LOAD_NORMAL;

  // Euler integration over dtSeconds
  let newTemp = temp;
  let newLoad = load;
  let newBoost = boost;
  let remaining = dtSeconds;
  const DT = 1; // integrate in 1-second steps for accuracy

  while (remaining > 0) {
    const dt = Math.min(remaining, DT);

    // Load moves toward target
    const loadDelta = (targetLoad - newLoad) * LOAD_RATE * dt;
    newLoad = Math.max(0, Math.min(1, newLoad + loadDelta));

    // Cooling power: proportional to load and temperature differential
    // Offset ensures equilibrium at setpoint with normal load
    const cooling = coolingActive
      ? newLoad * 0.05 * (newTemp - setpoint + COOLING_OFFSET) / 10
      : 0;

    // dT = heat leak - cooling (per second × dt)
    newTemp += (heatLeak - cooling) * dt;

    remaining -= dt;
  }

  // Auto-disable boost once temperature has recovered to within 2 °C of setpoint
  if (newBoost && newTemp <= setpoint + 2 && fault === null) {
    newBoost = false;
  }

  return {
    ...state,
    temp: newTemp,
    load: newLoad,
    boost: newBoost,
    t: t + dtSeconds,
  };
}

/**
 * Apply an operator command to the state.
 * Returns a new state.
 * Commands: 'close_door', 'boost_compressor', 'switch_backup_compressor', 'reset'
 */
export function applyCommand(state, command) {
  switch (command) {
    case 'close_door':
      return { ...state, door: 0, fault: state.fault === 'door_ajar' ? null : state.fault };
    case 'boost_compressor':
      return { ...state, boost: true };
    case 'switch_backup_compressor':
      return { ...state, backup: true };
    case 'reset':
      return { ...initial(), t: state.t };
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

/**
 * Inject a fault into the state.
 * faultName: 'door_ajar' | 'compressor_fail' | 'clear'
 */
export function injectFault(state, faultName) {
  switch (faultName) {
    case 'door_ajar':
      return { ...state, door: 1, fault: 'door_ajar' };
    case 'compressor_fail':
      return { ...state, fault: 'compressor_fail', boost: false, backup: false };
    case 'clear':
      return { ...state, door: 0, fault: null, boost: false, backup: false };
    default:
      throw new Error(`Unknown fault: ${faultName}`);
  }
}

/**
 * Emit the current state as a SenML pack.
 * @param {object} state
 * @param {string} [baseName='urn:dev:freezer-07:']
 * @returns {Array} SenML JSON array
 */
export function toSenML(state, baseName = 'urn:dev:freezer-07:') {
  const bt = state.t > 0 ? state.t : Math.floor(Date.now() / 1000);
  return [
    { bn: baseName, bt, bu: 'Cel', n: 'freezer.temp', v: state.temp },
    { n: 'door.open',       u: '1',  v: state.door },
    { n: 'compressor.load', u: '1',  v: state.load },
    { n: 'power.kw',        u: 'kW', v: +(state.load * 2.2).toFixed(3) },
  ];
}
