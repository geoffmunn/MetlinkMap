/*
 * The fleet: every vehicle currently on the map.
 *
 * Takes the snapshots the server hands out, snaps each new position onto the
 * vehicle's route shape, and feeds it to that vehicle's Track (motion.js),
 * which produces the smooth movement. Has no knowledge of the map or the page.
 */
(function (ML) {
  'use strict';

  const geo = ML.geo;
  const TUNING = ML.TUNING;

  const SNAP_TOLERANCE = 50;  // m. Further from its route than this, a vehicle is drawn where its GPS says
  const STALE_MS = 150000;    // forget a vehicle whose last position is older than this
  const MISSING_MS = 30000;   // ...or that has been absent from the feed for this long
  const FADE_MS = 400;        // how long a departing vehicle takes to fade out
  const RESYNC_MS = 20000;    // after hearing nothing for this long, begin again from scratch
  const CLOCK_SLIP_MS = 15000; // our clock falling this far behind Metlink's means it stopped for a while

  // Positions outside the Wellington region are GPS errors.
  const inRegion = (lat, lon) => lat > -42.6 && lat < -39.8 && lon > 173.6 && lon < 177.2;

  /** Which kind of vehicle runs a route, from its GTFS route type. */
  function modeOf(type) {
    if (type === 2 || type === 0 || type === 1 || type === 12 || (type >= 100 && type < 200) ||
        (type >= 400 && type < 500) || (type >= 900 && type < 1000)) return 'train';
    if (type === 4 || type === 1200 || (type >= 1000 && type < 1100)) return 'ferry';
    if (type === 5 || type === 6 || type === 7 || (type >= 1300 && type < 1500)) return 'cable';
    return 'bus'; // 3, 700-799 (712 is a school bus) and anything unrecognised
  }

  class Fleet {
    constructor() {
      this.vehicles = new Map(); // vehicle id -> vehicle
      this.routes = {};
      this.shapes = [];
      this.staticVersion = null; // which timetable the shapes belong to
      this.skew = Infinity;      // how far our clock runs ahead of Metlink's (ms)
      this.feedTime = 0;         // Metlink's timestamp on the newest snapshot (ms)
      this.heardAt = 0;          // when the newest snapshot reached us
      this.revision = 0;         // goes up whenever vehicles come, go or change route
      this.counts = { bus: 0, train: 0, ferry: 0, cable: 0 };
    }

    /** Load routes and route shapes (the /api/static payload). */
    setStatic(data) {
      this.routes = data.routes || {};
      this.shapes = (data.shapes || []).map((packed, index) => {
        // Unpack: whole millionths of a degree, each point relative to the last.
        const n = packed.length >> 1;
        const lngLat = new Float64Array(n * 2);
        let lon = 0;
        let lat = 0;
        for (let k = 0; k < n; k++) {
          lon += packed[2 * k];
          lat += packed[2 * k + 1];
          lngLat[2 * k] = lon / 1e6;
          lngLat[2 * k + 1] = lat / 1e6;
        }
        return geo.buildShape(index, lngLat);
      });
      this.staticVersion = data.version;
      for (const v of this.vehicles.values()) this._describe(v, v.routeId);
    }

    /**
     * Take in a snapshot from /api/vehicles.
     * `arrival` is when it reached us, on the clock later passed to advance().
     */
    ingest(snapshot, arrival) {
      const feedTime = snapshot.time * 1000;
      // After a long silence (the page was in the background, the computer was
      // asleep, the connection dropped) what we knew is out of date, and
      // replaying the gap at speed would only mislead: begin again from where
      // everything is now. The same goes if our clock stopped for a while,
      // which shows up as Metlink's clock suddenly running ahead of it.
      const clockSlipped = feedTime > 0 && Number.isFinite(this.skew) &&
        arrival - feedTime < this.skew - CLOCK_SLIP_MS;
      if (arrival - this.heardAt > RESYNC_MS || clockSlipped) {
        if (this.vehicles.size) this.revision++;
        this.vehicles.clear();
        this.skew = Infinity;
      }
      this.heardAt = arrival;
      if (feedTime > 0) {
        this.feedTime = feedTime;
        this.skew = Math.min(this.skew, arrival - feedTime);
      }
      const skew = Number.isFinite(this.skew) ? this.skew : 0;
      // Shape numbers only mean something alongside the timetable they came from.
      const shapesMatch = snapshot.static === this.staticVersion;

      for (const rec of snapshot.vehicles) {
        let v = this.vehicles.get(rec.id);
        const time = rec.time * 1000;
        if (rec.lat === null || !inRegion(rec.lat, rec.lon)) {
          // In service but without a GPS fix: leave it where it was.
          if (v) v.seenAt = arrival;
          continue;
        }
        if (feedTime > 0 && feedTime - time > STALE_MS) continue;

        if (!v) {
          v = {
            id: rec.id, track: new ML.Track(), time: 0, seenAt: arrival, goneAt: 0,
            routeId: null, route: null, mode: 'bus', school: false, label: '',
            color: '', textColor: '', trip: '', headsign: '', occupancy: null, shape: null,
            art: null, // whatever the page keeps for drawing it; cleared when its route changes
          };
          this._describe(v, rec.route);
          this.vehicles.set(rec.id, v);
        } else if (rec.route !== v.routeId) {
          this._describe(v, rec.route);
        }
        v.trip = rec.trip;
        v.headsign = rec.headsign;
        v.occupancy = rec.occupancy;
        v.seenAt = arrival;
        v.goneAt = 0;
        v.shape = shapesMatch && rec.shape >= 0 ? this.shapes[rec.shape] || null : null;

        if (time > v.time) {
          v.track.push(this._report(v, rec, time), arrival, skew);
          v.time = time;
        }
      }

      const counts = { bus: 0, train: 0, ferry: 0, cable: 0 };
      for (const v of this.vehicles.values()) {
        if (!v.goneAt && (arrival - v.seenAt > MISSING_MS || (feedTime > 0 && feedTime - v.time > STALE_MS))) {
          v.goneAt = arrival;
        }
        if (!v.goneAt) counts[v.mode]++;
      }
      this.counts = counts;
    }

    /** Move every vehicle on to `now`. `dt` is the time since the last call (ms). */
    advance(now, dt) {
      for (const v of this.vehicles.values()) {
        if (v.goneAt && now - v.goneAt > FADE_MS) {
          this.vehicles.delete(v.id);
          this.revision++;
          continue;
        }
        v.track.advance(now, dt);
      }
    }

    /** How visible a vehicle should be (0-1): fades in on arrival and out on departure. */
    opacity(v, now) {
      const fadeIn = Math.min(1, Math.max(0, (now - v.track.jumpedAt) / 300));
      return v.goneAt ? fadeIn * Math.max(0, 1 - (now - v.goneAt) / FADE_MS) : fadeIn;
    }

    /** Build a position report for a vehicle's Track, snapped to its route if it is on it. */
    _report(v, rec, time) {
      const x = geo.lngToX(rec.lon);
      const y = geo.latToY(rec.lat);
      const mpu = geo.metresPerUnit(rec.lat);
      // A reported bearing of exactly 0 nearly always means "unknown".
      const bearing = rec.bearing > 0 ? rec.bearing : NaN;
      const report = { t: time, x, y, rawX: x, rawY: y, mpu, shape: null, d: NaN, bearing };
      const shape = v.shape;
      if (!shape) return report;

      // Routes loop and double back, so say which way the vehicle is heading
      // (from how it has just moved, or failing that its reported bearing) and
      // roughly where along the route it should be by now.
      const prev = v.track.last;
      let heading = NaN;
      let near = NaN;
      let range = 0;
      if (prev) {
        const elapsed = time - prev.t;
        if (elapsed <= 20000 && Math.hypot(x - prev.rawX, y - prev.rawY) * mpu >= 8) {
          heading = geo.bearingOf(x - prev.rawX, y - prev.rawY);
        }
        if (prev.shape === shape) {
          near = prev.d;
          range = (TUNING.maxSpeed * elapsed) / 1000 + TUNING.slack;
        }
      }
      if (heading !== heading) heading = bearing;

      const hit = geo.snapToShape(shape, x, y, mpu, near, range, heading, SNAP_TOLERANCE);
      if (hit) {
        report.shape = shape;
        report.d = hit.d;
        report.x = hit.x;
        report.y = hit.y;
      }
      return report;
    }

    /** Work out how a vehicle should be labelled and coloured from its route. */
    _describe(v, routeId) {
      const route = this.routes[routeId] || null;
      v.routeId = routeId;
      v.route = route;
      v.mode = modeOf(route ? route.type : 3);
      v.school = !!route && route.type === 712;
      v.label = route ? route.name : '';
      v.color = '#' + ((route && route.color) || '5b6573');
      v.textColor = '#' + ((route && route.textColor) || 'ffffff');
      v.art = null;
      this.revision++;
    }
  }

  ML.Fleet = Fleet;
  ML.modeOf = modeOf;
})(globalThis.MetlinkLive = globalThis.MetlinkLive || {});
