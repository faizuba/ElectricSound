/*
 * ElectricSound GPS speed filter.
 *
 * A two-state (speed, acceleration) Kalman filter fed by GPS fixes. It reads
 * the receiver's own Doppler speed when the browser reports it and falls back
 * to distance between fixes when it does not.
 *
 * It lives in its own file so it can be tested without a browser: in the page
 * it is window.ElectricSoundGPS, in Node it is require('./js/gps-filter.js').
 */
(function (root) {
  'use strict';

  var clamp = function (x, a, b) { return x < a ? a : x > b ? b : x; };

  // How far (seconds) the estimate is predicted forward from the last fix.
  // Chosen from the overshoot tests in the README: 0.8 s cuts the overshoot
  // without the speed wobbling during hard acceleration.
  var MAX_LEAD = 0.8;

  function haversine(la1, lo1, la2, lo2) {
    var R = 6371000, rad = Math.PI / 180;
    var dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
    var h = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // now: function returning the current time in seconds (performance.now() / 1000 in the page).
  // opts.maxLead: override MAX_LEAD, used by the tests to compare settings.
  function create(now, opts) {
    var maxLead = opts && typeof opts.maxLead === 'number' ? opts.maxLead : MAX_LEAD;
    var geo = function () { return typeof navigator !== 'undefined' ? navigator.geolocation : undefined; };

    return {
      watchId: null, v: 0, a: 0, p00: 25, p01: 0, p11: 4,
      lastFixT: 0, fixes: 0, prev: null, accuracy: null, source: '', error: '',
      zeroStreak: 0, useDerived: false, trail: [], maxLead: maxLead,

      reset: function () {
        this.v = 0; this.a = 0; this.p00 = 25; this.p01 = 0; this.p11 = 4;
        this.lastFixT = 0; this.fixes = 0; this.prev = null; this.accuracy = null; this.source = '';
        this.error = ''; this.zeroStreak = 0; this.useDerived = false; this.trail = [];
      },

      start: function () {
        this.stop();
        this.reset();
        if (!geo()) { this.error = 'unsupported'; return; }
        if (typeof window !== 'undefined' && window.isSecureContext === false) { this.error = 'insecure'; return; }
        var self = this;
        this.watchId = geo().watchPosition(
          function (pos) { self.onFix(pos); },
          function (err) { self.error = err.code === 1 ? 'denied' : (self.fixes ? '' : 'unavailable'); },
          { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }
        );
      },
      stop: function () {
        if (this.watchId !== null && geo()) geo().clearWatch(this.watchId);
        this.watchId = null;
      },

      onFix: function (pos) {
        var c = pos.coords, t = now();
        this.error = '';
        this.accuracy = c.accuracy;

        // speed from distance between this fix and the last one
        var derived = null, sigmaD = 3, stepX, stepY;
        if (this.prev) {
          var dtp = (pos.timestamp - this.prev.ts) / 1000;
          if (dtp > 0.2 && dtp < 6) {
            var d = haversine(this.prev.lat, this.prev.lon, c.latitude, c.longitude);
            var worst = Math.max(c.accuracy || 10, this.prev.acc || 10);
            // A parked receiver jitters in random directions; a moving car keeps going one way.
            // So also look at the net distance covered over the last few fixes.
            var old = this.trail.length ? this.trail[0] : this.prev;
            var net = haversine(old.lat, old.lon, c.latitude, c.longitude);
            var rad = Math.PI / 180;
            stepY = (c.latitude - this.prev.lat) * 111320;
            stepX = (c.longitude - this.prev.lon) * 111320 * Math.cos(c.latitude * rad);
            var cos = this.prev.sx === undefined ? 0 :
              (stepX * this.prev.sx + stepY * this.prev.sy) / (Math.sqrt(stepX * stepX + stepY * stepY) * Math.sqrt(this.prev.sx * this.prev.sx + this.prev.sy * this.prev.sy) + 1e-6);
            var parked = (d < 0.6 * worst && net < 0.5 * worst) || (d / dtp < 4 && cos < 0.3);
            derived = parked ? 0 : d / dtp;
            sigmaD = clamp(0.35 * worst / dtp, 0.6, 6);
          }
        }
        if (this.prev) { this.trail.push(this.prev); if (this.trail.length > 3) this.trail.shift(); }
        this.prev = { lat: c.latitude, lon: c.longitude, ts: pos.timestamp, acc: c.accuracy, sx: stepX, sy: stepY };

        var doppler = (typeof c.speed === 'number' && isFinite(c.speed) && c.speed >= 0) ? c.speed : null;
        // some browsers report a constant zero instead of null: trust distance if they disagree
        // three fixes in a row (any real Doppler reading, including an agreeing 0, resets the count)
        if (doppler === 0 && derived !== null && derived > 3) this.zeroStreak++; else if (doppler !== null) this.zeroStreak = 0;
        if (this.zeroStreak >= 3) this.useDerived = true;

        var z, r;
        if (doppler !== null && !this.useDerived) {
          z = doppler; var s = 0.3 + (c.accuracy || 5) / 40; r = s * s; this.source = 'doppler';
        } else if (derived !== null && (c.accuracy || 0) <= 100) {
          z = derived; r = sigmaD * sigmaD; this.source = 'position';
        } else {
          if (derived === null && doppler === null) this.fixes++;
          return;
        }
        if (z < 0.35) z = 0;

        if (!this.fixes || !this.lastFixT || t - this.lastFixT > 8) {
          this.v = z; this.a = 0; this.p00 = r; this.p01 = 0; this.p11 = 4;
        } else {
          var dt = clamp(t - this.lastFixT, 0.05, 5);
          // predict
          this.v += this.a * dt;
          var q = 6, dt2 = dt * dt;
          var p00 = this.p00 + dt * (2 * this.p01 + dt * this.p11) + q * dt2 * dt / 3;
          var p01 = this.p01 + dt * this.p11 + q * dt2 / 2;
          var p11 = this.p11 + q * dt;
          // update
          var sInv = 1 / (p00 + r), k0 = p00 * sInv, k1 = p01 * sInv, y = z - this.v;
          this.v += k0 * y; this.a += k1 * y;
          this.p00 = (1 - k0) * p00; this.p01 = (1 - k0) * p01; this.p11 = p11 - k1 * p01;
          if (z === 0) { this.a *= 0.4; if (this.v < 0.4) this.v = 0; }
          this.v = Math.max(0, this.v);
          this.a = clamp(this.a, -12, 12);
        }
        this.lastFixT = t;
        this.fixes++;
      },

      // best estimate right now, predicted forward from the last fix
      estimate: function (t) {
        if (!this.lastFixT) return { v: 0, a: 0, age: Infinity };
        var age = t - this.lastFixT;
        var lead = Math.min(age, this.maxLead);
        var a = age > 2.5 ? 0 : this.a;
        return { v: Math.max(0, this.v + a * lead), a: a, age: age };
      }
    };
  }

  var api = { create: create, haversine: haversine, MAX_LEAD: MAX_LEAD };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ElectricSoundGPS = api;
})(typeof window !== 'undefined' ? window : this);
