/*
 * Tests for the GPS speed filter (js/gps-filter.js).
 * Run with: npm test   (or: node --test)
 *
 * Each test "drives" the filter with simulated GPS fixes (see drive-sim.js)
 * and checks what the engine sound would follow.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const GPS = require('../js/gps-filter.js');
const { drive, launch, overshoot, MPH } = require('./drive-sim.js');

// 0-60 mph in `s` seconds, as an acceleration in m/s^2
const zeroToSixty = (s) => (60 * MPH) / s;
const HARD = zeroToSixty(4.5); // the README's "hard" launch
const BRISK = zeroToSixty(9); // the README's "brisk" launch

// Small deterministic random numbers, so a failing test fails the same way every run.
function rng(seed) {
  return function () {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The worst overshoot over a few lift-off moments, because the result depends on
// where the lift lands between two once-a-second fixes.
function worstOvershoot(accel, accelFor, liftFor, maxLead) {
  let worst = 0;
  for (const phase of [0, 0.25, 0.5, 0.75]) {
    const speedAt = launch(accel, accelFor + phase, liftFor);
    const { samples } = drive(speedAt, accelFor + phase + liftFor + 5, { maxLead });
    worst = Math.max(worst, overshoot(samples, accelFor + phase));
  }
  return worst;
}

// Average of (true speed - estimate) while still accelerating: how far the sound runs behind.
function lagWhileAccelerating(maxLead) {
  const speedAt = launch(HARD, 4, 0);
  const { samples } = drive(speedAt, 6, { maxLead });
  const during = samples.filter((s) => s.t > 2 && s.t < 4);
  return during.reduce((sum, s) => sum + (s.v - s.est), 0) / during.length;
}

test('before the first fix the estimate is zero', () => {
  const f = GPS.create(() => 100);
  assert.deepEqual(f.estimate(100), { v: 0, a: 0, age: Infinity });
});

test('haversine: one degree of latitude is about 111.2 km', () => {
  const d = GPS.haversine(41, -87, 42, -87);
  assert.ok(Math.abs(d - 111195) < 50, `got ${d} m`);
});

test('steady cruise with Doppler speed settles on the true speed', () => {
  const { filter, samples } = drive(() => 20, 10);
  assert.equal(filter.source, 'doppler');
  for (const s of samples.filter((x) => x.t > 3)) {
    assert.ok(Math.abs(s.est - 20) < 0.2, `at ${s.t.toFixed(2)}s estimate was ${s.est.toFixed(2)} m/s`);
  }
});

test('steady cruise without Doppler uses distance between fixes', () => {
  const r = rng(7);
  const jitter = () => [(r() - 0.5) * 2, (r() - 0.5) * 2]; // +/- 1 m of position noise
  const { filter, samples } = drive(() => 20, 15, { doppler: 'null', jitter });
  assert.equal(filter.source, 'position');
  const late = samples.filter((x) => x.t > 6);
  const mean = late.reduce((m, s) => m + s.est, 0) / late.length;
  assert.ok(Math.abs(mean - 20) < 0.5, `mean estimate ${mean.toFixed(2)} m/s`);
});

// Position noise for a parked phone: either a fresh random offset every fix
// (independent, the harsh case) or a slow drift (random walk, the usual case).
function independentJitter(seed, metres) {
  const r = rng(seed);
  return () => [(r() - 0.5) * 2 * metres, (r() - 0.5) * 2 * metres];
}
function driftingJitter(seed, metres) {
  const r = rng(seed);
  let n = 0, e = 0;
  return () => {
    n += (r() - 0.5) * 2 * metres - 0.1 * n;
    e += (r() - 0.5) * 2 * metres - 0.1 * e;
    return [n, e];
  };
}
function parkedMax(opts) {
  const { samples } = drive(() => 0, 300, opts); // five minutes at a red light / in a car park
  return Math.max(...samples.map((s) => s.est));
}

test('a parked phone without Doppler reads 0 through small GPS jitter', () => {
  for (const seed of [1, 2, 3]) {
    const a = parkedMax({ doppler: 'null', accuracy: 5, jitter: independentJitter(seed, 1) });
    assert.equal(a, 0, `+/-1 m independent jitter: estimate reached ${(a / MPH).toFixed(1)} mph`);
    const b = parkedMax({ doppler: 'null', accuracy: 8, jitter: driftingJitter(seed, 1) });
    assert.equal(b, 0, `+/-1 m drifting jitter: estimate reached ${(b / MPH).toFixed(1)} mph`);
  }
});

test('a parked phone without Doppler reads 0 through +/-2 m jitter',
  { todo: 'known gap: jumps of 4+ m between fixes pass the parked check and read as speed (up to ~16 mph). Needs real parked recordings to tune.' },
  () => {
    const a = parkedMax({ doppler: 'null', accuracy: 5, jitter: independentJitter(1, 2) });
    assert.equal(a, 0, `estimate reached ${(a / MPH).toFixed(1)} mph`);
  });

test('a parked phone that really reports Doppler 0 keeps trusting it through GPS jitter', () => {
  // Regression test: the "stuck at zero" fallback used to count jitter jumps
  // over the whole drive instead of in a row, so three stray jumps in five
  // minutes switched Doppler off for good and the jitter then read as 10+ mph.
  for (const seed of [1, 2, 3, 4, 5]) {
    const { filter, samples } = drive(() => 0, 300, { accuracy: 5, jitter: independentJitter(seed, 2) });
    assert.equal(filter.useDerived, false, `seed ${seed}: stopped trusting Doppler`);
    const maxEst = Math.max(...samples.map((s) => s.est));
    assert.equal(maxEst, 0, `seed ${seed}: estimate reached ${(maxEst / MPH).toFixed(1)} mph while parked`);
  }
});

test('a browser stuck reporting Doppler speed 0 falls back to position speed', () => {
  const { filter, samples } = drive(() => 15, 12, { doppler: 'zero' });
  assert.equal(filter.useDerived, true);
  assert.equal(filter.source, 'position');
  const last = samples[samples.length - 1];
  assert.ok(Math.abs(last.est - 15) < 1, `estimate ${last.est.toFixed(2)} m/s, expected about 15`);
});

test('overshoot after lift-off stays within the measured bounds (0.8 s lead)', () => {
  // Bounds are the simulated values at the time of writing plus ~10-15% headroom.
  // Simulated: hard + quick lift ~10.7 mph, hard + normal lift ~7.6 mph, brisk + normal lift ~3.8 mph.
  // If a change to the filter pushes one over, it made the overshoot worse.
  const cases = [
    ['hard launch, quick lift', HARD, 4, 0, 12 * MPH],
    ['hard launch, normal lift', HARD, 4, 1, 8.5 * MPH],
    ['brisk launch, normal lift', BRISK, 7, 1, 4.5 * MPH]
  ];
  for (const [name, accel, accelFor, liftFor, limit] of cases) {
    const o = worstOvershoot(accel, accelFor, liftFor, GPS.MAX_LEAD);
    assert.ok(o < limit, `${name}: overshoot ${(o / MPH).toFixed(1)} mph, limit ${(limit / MPH).toFixed(1)} mph`);
  }
});

test('README finding: a 0.8 s lead overshoots less than 1.2 s, and lags less than 0.6 s', () => {
  assert.equal(GPS.MAX_LEAD, 0.8);
  const o12 = worstOvershoot(HARD, 4, 0, 1.2);
  const o08 = worstOvershoot(HARD, 4, 0, 0.8);
  const o06 = worstOvershoot(HARD, 4, 0, 0.6);
  assert.ok(o08 < o12, `0.8 s overshoot ${(o08 / MPH).toFixed(1)} mph should be below 1.2 s ${(o12 / MPH).toFixed(1)} mph`);
  assert.ok(o06 < o08, 'a shorter lead should overshoot even less');
  // ...but a shorter lead makes the sound run further behind while accelerating.
  const lag08 = lagWhileAccelerating(0.8);
  const lag06 = lagWhileAccelerating(0.6);
  assert.ok(lag06 > lag08, `0.6 s lag ${(lag06 / MPH).toFixed(2)} mph should exceed 0.8 s lag ${(lag08 / MPH).toFixed(2)} mph`);
  assert.ok(lag08 < 0.5 * MPH, `0.8 s lag ${(lag08 / MPH).toFixed(2)} mph`);
});

test('when the GPS signal drops the prediction stops climbing', () => {
  // Accelerate briskly; fixes stop at 4 s (a tunnel) and come back at 12 s.
  const speedAt = (t) => Math.min(BRISK * t, 30);
  const { samples } = drive(speedAt, 12, { gaps: [[4.5, 12]] });
  const atLastFix = samples.find((s) => s.t >= 4 && s.age === 0);
  const inGap = samples.filter((s) => s.t > 4 && s.t < 12);
  const highest = Math.max(...inGap.map((s) => s.est));
  // at most one lead's worth of prediction past the last fix
  assert.ok(highest <= atLastFix.est + BRISK * GPS.MAX_LEAD + 0.3, `estimate climbed to ${highest.toFixed(2)} m/s`);
  // and once the fix is old (> 2.5 s) it holds a flat speed
  const old = inGap.filter((s) => s.age > 2.5);
  assert.ok(old.length > 0);
  for (const s of old) assert.equal(s.est, old[0].est);
});

test('after a long gap (> 8 s) the next fix restarts the filter at the new speed', () => {
  let clock = 100;
  const f = GPS.create(() => clock);
  const fix = (speed) => f.onFix({ timestamp: clock * 1000, coords: { latitude: 41.9, longitude: -87.63, accuracy: 5, speed } });
  fix(10); clock += 1; fix(11); clock += 1; fix(12); // accelerating, so the filter holds some acceleration
  assert.ok(f.a > 0);
  clock += 10; // out of signal for 10 s
  fix(25);
  assert.equal(f.v, 25); // jumps straight to the new reading instead of blending with stale state
  assert.equal(f.a, 0);
});

test('reset() clears everything start() relies on', () => {
  const { filter } = drive(() => 20, 5);
  filter.reset();
  assert.equal(filter.fixes, 0);
  assert.equal(filter.lastFixT, 0);
  assert.equal(filter.prev, null);
  assert.deepEqual(filter.trail, []);
  assert.equal(filter.useDerived, false);
  assert.deepEqual(filter.estimate(200), { v: 0, a: 0, age: Infinity });
});
