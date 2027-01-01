/*
 * Smooth playback of one vehicle's movement.
 *
 * A vehicle reports its position only every few seconds (buses about every 5,
 * trains about every 30), and each report reaches us a few seconds late. To
 * draw continuous movement from that, a Track works like a video player:
 *
 *  1. Buffering. The vehicle is drawn slightly in the past, just far enough
 *     back that the next report has normally arrived before it is needed. The
 *     icon is therefore always travelling between two positions the vehicle
 *     really reported; it never guesses ahead and has to jump back. The delay
 *     suits each vehicle: it is learnt from how long that vehicle's reports
 *     have been taking to turn up. If a report is late anyway, the icon waits
 *     at the last known position, then sets off again and makes up the lost
 *     time by running a little fast for a while.
 *
 *  2. Following the route. When two consecutive reports sit on the trip's
 *     route shape, the icon travels along that shape between them, so it
 *     follows the road or rail line instead of cutting corners. Otherwise it
 *     moves in a straight line.
 *
 *  3. Smoothing. The vehicle's progress is tracked as metres travelled along
 *     its own path, and that one number is low-pass filtered. Speed changes
 *     between reports are eased rather than abrupt, and because the smoothing
 *     acts along the path, the icon never drifts off the line.
 */
(function (ML) {
  'use strict';

  const geo = ML.geo;

  const TUNING = {
    margin: 3500,         // ms of spare buffer beyond what reports have needed: most of one
                          // bus report, because now and then Metlink's feed skips an update
    allowance: 2500,      // ms of extra buffer for a vehicle we have only just met
    lateStep: 1500,       // ms. One late report raises the buffer by no more than this
    lateEase: 0.01,       // how quickly the buffer relaxes while reports arrive promptly
    maxDelay: 60000,      // ms. Never aim to play further behind real time than this
    // The delay is eased towards its target by playing a little slow or fast:
    settle: 8000,         // ms, time constant when the delay has to grow...
    maxSlow: 0.3,         // ...playing no slower than 1 - this times real speed
    catchUp: 12000,       // ms, time constant when it has to shrink (the icon is behind)...
    maxCatchUp: 1.5,      // ...playing no faster than 1 + this times real speed
    minSlew: 0.05,        // and never adjusting by less than this, so that it gets there
    smoothing: 380,       // ms, time constant of each of the two smoothing stages
    deadband: 2.5,        // m. Movement smaller than this is treated as standing still
    backJitter: 12,       // m. Movement against the direction of travel below this is GPS noise
    maxSpeed: 45,         // m/s. Anything faster is a bad match or a bad fix
    slack: 80,            // m allowed on top of maxSpeed * time
    teleport: 500,        // m. A straight-line hop this far beyond plausible is a jump
    straightGap: 60000,   // ms. Off its route, a silence longer than this is a jump
    routeGap: 30 * 60000, // ms. On its route, a silence longer than this is a jump
    glideWithin: 150,     // m. Jumps shorter than this are eased rather than snapped
    offsetDecay: 180,     // ms, how quickly an eased jump closes
    headingSmoothing: 220 // ms, how quickly the direction pointer turns
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  class Track {
    constructor() {
      this.legs = [];       // movements between consecutive reports, oldest first
      this.last = null;     // the newest report
      this.pathEnd = 0;     // metres along the path at the newest report
      this.delay = NaN;     // ms behind the clock we are currently playing
      this.target = NaN;    // ms behind the clock we want to be playing
      this.need = NaN;      // ms behind the clock that recent reports have called for
      this.reversed = false; // travelling against the direction of its route shape
      this.f1 = 0;          // smoothing stages, in metres along the path
      this.f2 = 0;
      this.x = 0;           // position on the path (mercator units)
      this.y = 0;
      this.offX = 0;        // a decaying visual offset used to ease small jumps
      this.offY = 0;
      this.px = 0;          // position to draw: x/y plus the offset
      this.py = 0;
      this.course = NaN;    // direction of travel at the current position (degrees)
      this.heading = NaN;   // the same, smoothed for display
      this.speed = 0;       // m/s, how fast the icon is moving along its path
      this.vehicleSpeed = 0; // m/s, how fast the vehicle itself was going at the moment being drawn
      this.jumpedAt = 0;    // when the icon last appeared somewhere new
    }

    /**
     * Add a position report.
     *
     * report   {t, x, y, mpu, shape, d, bearing}
     *            t        when the vehicle was there (ms)
     *            x, y     where (mercator units), already snapped to the route if it is on it
     *            mpu      metres per mercator unit at that spot
     *            shape/d  the route shape it is on and how far along, or null/NaN
     *            bearing  reported direction of travel in degrees, or NaN
     * arrival  when the report reached us, on the same clock later passed to advance()
     * skew     how far that clock runs ahead of the clock behind `t` (ms)
     */
    push(report, arrival, skew) {
      const T = TUNING;
      const prev = this.last;
      if (!prev) {
        this._restart(report, arrival);
        return;
      }
      const dt = report.t - prev.t;
      if (!(dt > 0)) return; // a repeat of what we already have

      const reach = (T.maxSpeed * dt) / 1000; // furthest it could have gone
      let along = report.shape !== null && report.shape === prev.shape ? report.d - prev.d : NaN;
      // Both reports on the same shape, a believable distance apart. (A bigger
      // step means a lap of a circular route was completed, or a bad match.)
      const followsRoute = Math.abs(along) <= reach + T.slack;

      if (followsRoute) {
        // A vehicle normally runs forwards along its shape, but it can run the
        // other way: heading back down the same road while still signed on to
        // the trip it has just finished. A small move against its direction of
        // travel is GPS wobble from a stopped vehicle, so hold it still.
        const progress = this.reversed ? -along : along;
        if (progress <= -T.backJitter) {
          this.reversed = !this.reversed;
        } else if (progress < T.deadband) {
          report.d = prev.d;
          report.x = prev.x;
          report.y = prev.y;
          along = 0;
        }
      } else {
        this.reversed = false;
        if (report.shape === null && prev.shape === null &&
            Math.hypot(report.x - prev.x, report.y - prev.y) * report.mpu < T.deadband) {
          report.x = prev.x;
          report.y = prev.y;
        }
      }
      const hop = Math.hypot(report.x - prev.x, report.y - prev.y) * report.mpu;

      // A long silence or an impossible hop: unless the vehicle is simply
      // further along the same route, start afresh at the new position.
      if (followsRoute ? dt > T.routeGap : (dt > T.straightGap || hop > reach + T.teleport)) {
        this._restart(report, arrival);
        return;
      }
      const length = followsRoute ? Math.abs(along) : hop;

      // How far behind the clock to play, so that the next report is normally
      // in hand before the icon gets there. For this report to have been in
      // hand when the icon reached the previous one, the icon had to be
      // playing at least `needed` behind: the time between the two reports
      // plus however long this one took to reach us. Follow the larger values
      // of that: up promptly (though a single freak report counts for
      // little), down slowly.
      const needed = arrival - prev.t;
      if (!(this.need === this.need)) this.need = needed + T.allowance;
      else if (needed > this.need) this.need = Math.min(needed, this.need + T.lateStep);
      else this.need -= (this.need - needed) * T.lateEase;
      this.target = Math.min(this.need + T.margin, T.maxDelay + skew);

      // Normally the icon has yet to reach the previous report when the next
      // one arrives. If it got there first and has been waiting (or this is
      // the first movement we know of), set the playback clock so that it
      // sets off from there right now. That leaves it further behind than it
      // should be; advance() makes the time up gradually.
      const at = arrival - this.delay; // the moment currently being drawn
      if (!(at <= prev.t)) this.delay = arrival - prev.t;

      this.legs.push({
        t0: prev.t,
        t1: report.t,
        s0: this.pathEnd,
        s1: this.pathEnd + length,
        route: followsRoute ? report.shape : null,
        reversed: this.reversed,
        d0: prev.d,
        d1: report.d,
        x0: prev.x,
        y0: prev.y,
        x1: report.x,
        y1: report.y,
      });
      this.pathEnd += length;
      this.last = report;
    }

    /** Move the playback position on to `now`. `dt` is the time since the last call (ms). */
    advance(now, dt) {
      const T = TUNING;
      const last = this.last;
      if (!last) return;
      const legs = this.legs;

      if (legs.length) {
        // Ease the playback delay towards where it should be, by playing a
        // little slow (more buffer is wanted) or a little fast (the icon is
        // further behind than it need be, usually because it had to wait for
        // a late report). The adjustment is barely there when the delay is
        // nearly right and firmer when it is a long way out, and it eases off
        // as the gap closes.
        const gap = this.target - this.delay;
        if (gap > 0) {
          this.delay += Math.min(gap, dt * clamp(gap / T.settle, T.minSlew, T.maxSlow));
        } else if (gap < 0) {
          this.delay -= Math.min(-gap, dt * clamp(-gap / T.catchUp, T.minSlew, T.maxCatchUp));
        }
        const at = now - this.delay;

        // Where was the vehicle at that moment, in metres along its path?
        let i = 0;
        while (i < legs.length && legs[i].t1 <= at) i++;
        let goal = this.pathEnd;
        let pace = 0; // the vehicle's own speed just then (m/s)
        if (i < legs.length) {
          const leg = legs[i];
          if (at <= leg.t0) {
            goal = leg.s0;
          } else {
            goal = leg.s0 + ((leg.s1 - leg.s0) * (at - leg.t0)) / (leg.t1 - leg.t0);
            pace = ((leg.s1 - leg.s0) / (leg.t1 - leg.t0)) * 1000;
          }
        }

        // Smooth it. Two gentle stages in a row give a soft start and stop
        // and can never overshoot.
        const k = 1 - Math.exp(-dt / T.smoothing);
        const before = this.f2;
        this.f1 += (goal - this.f1) * k;
        this.f2 += (this.f1 - this.f2) * k;
        if (dt > 0) this.speed = ((this.f2 - before) / dt) * 1000;
        // The icon's speed is not always the vehicle's: it runs fast while
        // catching up. This is the figure to quote.
        this.vehicleSpeed += (pace - this.vehicleSpeed) * k;

        // Turn metres along the path back into a position.
        let j = 0;
        while (j < legs.length - 1 && legs[j].s1 <= this.f2) j++;
        this._place(legs[j], this.f2);

        // Forget legs that both the clock and the icon have passed.
        const done = Math.min(i, j);
        if (done > 0) legs.splice(0, done);
      } else {
        this.x = last.x;
        this.y = last.y;
        this.speed = 0;
        this.vehicleSpeed = 0;
      }

      // Turn the direction pointer smoothly, the short way round.
      if (this.course === this.course) {
        if (this.heading === this.heading) {
          const turn = ((this.course - this.heading + 540) % 360) - 180;
          this.heading = (this.heading + turn * (1 - Math.exp(-dt / T.headingSmoothing)) + 360) % 360;
        } else {
          this.heading = this.course;
        }
      }

      if (this.offX !== 0 || this.offY !== 0) {
        const keep = Math.exp(-dt / T.offsetDecay);
        this.offX *= keep;
        this.offY *= keep;
        if (Math.abs(this.offX) + Math.abs(this.offY) < 1e-12) this.offX = this.offY = 0;
      }
      this.px = this.x + this.offX;
      this.py = this.y + this.offY;
    }

    _place(leg, s) {
      const span = leg.s1 - leg.s0;
      const f = span > 0 ? clamp((s - leg.s0) / span, 0, 1) : 1;
      if (leg.route) {
        const d = leg.d0 + (leg.d1 - leg.d0) * f;
        geo.pointAt(leg.route, d, this);
        const course = geo.headingAt(leg.route, d);
        if (course === course) this.course = leg.reversed ? (course + 180) % 360 : course;
      } else {
        this.x = leg.x0 + (leg.x1 - leg.x0) * f;
        this.y = leg.y0 + (leg.y1 - leg.y0) * f;
        if (span >= 4) this.course = geo.bearingOf(leg.x1 - leg.x0, leg.y1 - leg.y0);
      }
    }

    /** Begin again from a single report, forgetting earlier movement. */
    _restart(report, arrival) {
      const T = TUNING;
      const wasAtX = this.x + this.offX;
      const wasAtY = this.y + this.offY;
      const near = this.last !== null &&
        Math.hypot(wasAtX - report.x, wasAtY - report.y) * report.mpu <= T.glideWithin;

      this.legs.length = 0;
      this.last = report;
      this.pathEnd = 0;
      this.f1 = 0;
      this.f2 = 0;
      this.delay = NaN;
      this.target = NaN;
      this.speed = 0;
      this.vehicleSpeed = 0;
      this.reversed = false;
      this.x = report.x;
      this.y = report.y;
      if (near) {
        // A short hop: keep drawing where the icon was and let it ease across.
        this.offX = wasAtX - report.x;
        this.offY = wasAtY - report.y;
      } else {
        this.offX = 0;
        this.offY = 0;
        this.jumpedAt = arrival;
      }
      this.px = this.x + this.offX;
      this.py = this.y + this.offY;

      // Which way is it facing? Along its route if it is on one, unless it
      // reports pointing the opposite way, in which case it is running the
      // route in reverse.
      let course = report.bearing;
      if (report.shape) {
        course = geo.headingAt(report.shape, report.d);
        if (report.bearing === report.bearing && geo.angleBetween(report.bearing, course) > 120) {
          this.reversed = true;
          course = (course + 180) % 360;
        }
      }
      if (course === course) {
        this.course = course;
        if (!near) this.heading = course;
      }
    }
  }

  ML.Track = Track;
  ML.TUNING = TUNING;
})(globalThis.MetlinkLive = globalThis.MetlinkLive || {});
