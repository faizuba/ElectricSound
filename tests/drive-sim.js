/*
 * A tiny GPS "drive simulator" for the speed-filter tests.
 *
 * It describes a drive as true speed over time, turns it into the GPS fixes a
 * phone would report once a second, feeds them to the filter, and reads the
 * filter's estimate 60 times a second like the app does.
 */
'use strict';

const GPS = require('../js/gps-filter.js');

const M_PER_DEG_LAT = 111320;
const MPH = 0.44704; // metres per second in one mph

// Run a drive through a fresh filter.
//   speedAt(t)   true speed in m/s, t in seconds from the start of the drive
//   duration     seconds to simulate
//   opts.doppler 'true' (default) reports the real speed, 'null' reports none,
//                'zero' reports a constant 0 like some buggy browsers
//   opts.jitter  function(i) -> [northMetres, eastMetres] noise for fix i
//   opts.fixEvery seconds between fixes (default 1)
//   opts.gaps    [[from, to]] time ranges with no fixes
//   opts.maxLead passed to the filter
// Returns { filter, samples: [{ t, v, est, age }] } with est in m/s.
function drive(speedAt, duration, opts) {
  opts = opts || {};
  const T0 = 100; // the filter treats lastFixT === 0 as "no fix yet", so never start the clock at 0
  let clock = T0;
  const filter = GPS.create(() => clock, opts.maxLead === undefined ? undefined : { maxLead: opts.maxLead });
  const fixEvery = opts.fixEvery || 1;
  const step = 1 / 60;
  const samples = [];
  let dist = 0, nextFix = 0, fixIndex = 0;
  const inGap = (t) => (opts.gaps || []).some(([a, b]) => t >= a && t < b);

  for (let i = 0; i * step <= duration + 1e-9; i++) {
    const t = i * step;
    if (i > 0) dist += 0.5 * (speedAt(t - step) + speedAt(t)) * step; // trapezoid rule
    clock = T0 + t;
    if (t + 1e-9 >= nextFix) {
      nextFix += fixEvery;
      if (!inGap(t)) {
        const [jn, je] = opts.jitter ? opts.jitter(fixIndex) : [0, 0];
        const lat = 41.88 + (dist + jn) / M_PER_DEG_LAT;
        const lon = -87.63 + je / (M_PER_DEG_LAT * Math.cos(41.88 * Math.PI / 180));
        const mode = opts.doppler || 'true';
        const speed = mode === 'null' ? null : mode === 'zero' ? 0 : speedAt(t);
        filter.onFix({ timestamp: (T0 + t) * 1000, coords: { latitude: lat, longitude: lon, accuracy: opts.accuracy || 5, speed } });
        fixIndex++;
      }
    }
    const e = filter.estimate(clock);
    samples.push({ t, v: speedAt(t), est: e.v, age: e.age });
  }
  return { filter, samples };
}

// Accelerate from 0 at `accel` m/s^2 for `accelFor` s, then lift off.
// liftFor: seconds the acceleration takes to fade to 0 (0 = a sudden lift).
function launch(accel, accelFor, liftFor) {
  const vPeak = accel * accelFor + 0.5 * accel * liftFor;
  return function (t) {
    if (t <= accelFor) return accel * t;
    const s = t - accelFor;
    if (s < liftFor) return accel * accelFor + accel * (s - (s * s) / (2 * liftFor));
    return vPeak;
  };
}

// How far the estimate climbs above the true top speed after the lift (m/s).
function overshoot(samples, liftAt) {
  let peak = 0;
  for (const s of samples) if (s.t >= liftAt && s.est > peak) peak = s.est;
  let vTop = 0;
  for (const s of samples) if (s.v > vTop) vTop = s.v;
  return Math.max(0, peak - vTop);
}

module.exports = { drive, launch, overshoot, MPH, M_PER_DEG_LAT };
