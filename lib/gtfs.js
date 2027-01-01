'use strict';

/*
 * Static timetable data (routes, trips and route shapes) from Metlink's GTFS
 * zip. The zip is kept in a local cache folder and re-checked periodically, so
 * a restart is instant and a new timetable is picked up without intervention.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const REQUIRED_FILES = ['routes.txt', 'trips.txt', 'shapes.txt'];

/** Pull the named files out of a zip archive held in memory. */
function unzip(buf, names) {
  // The directory of a zip sits at the end of the file; find its footer.
  let footer = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { footer = i; break; }
  }
  if (footer < 0) throw new Error('not a zip archive');

  const count = buf.readUInt16LE(footer + 10);
  let p = buf.readUInt32LE(footer + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const header = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;
    if (!names.includes(name)) continue;

    const start = header + 30 + buf.readUInt16LE(header + 26) + buf.readUInt16LE(header + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, zlib.inflateRawSync(data));
    else throw new Error(`unsupported zip compression (method ${method}) for ${name}`);
  }
  return files;
}

/** The rows of CSV text that has no quoting, split one line at a time. */
function* plainRows(text) {
  for (let start = 0; start < text.length;) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
    start = end + 1;
    if (line) yield line.split(',');
  }
}

/** The rows of CSV text that may quote its fields. */
function quotedRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.values();
}

/**
 * Parse CSV text. Returns the rows after the header, to be read through once
 * (the big files are never held in memory as rows), and a column-lookup helper.
 */
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // No quoting anywhere is true of the large files, and plain splitting is then safe.
  const rows = text.includes('"') ? quotedRows(text) : plainRows(text);
  const header = rows.next().value || [];
  const column = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`missing column "${name}"`);
    return i;
  };
  return { rows, column, has: (name) => header.includes(name) };
}

// Metlink's shapes leave the road for the kerb and come straight back at
// nearly every stop. A vehicle following that faithfully would twitch sideways
// at each stop, so out-and-back detours up to this long are cut off. Longer
// ones are real: a turnaround down a side street, or a ferry crossing.
const MAX_SPUR_METRES = 25;
const METRES_PER_UNIT = 0.11132; // one millionth of a degree of latitude

/** Remove stop detours from a shape. Points are [lon, lat] in millionths of a degree. */
function removeSpurs(points) {
  const out = [];
  let cut = 0; // metres trimmed at the current spot, so a long retrace is not eaten bit by bit
  for (const p of points) {
    const top = out[out.length - 1];
    if (top && top[0] === p[0] && top[1] === p[1]) continue;
    out.push(p);
    let trimmed = false;
    while (out.length >= 3) {
      const a = out[out.length - 3];
      const b = out[out.length - 2];
      const c = out[out.length - 1];
      const shrink = Math.cos((b[1] * 1e-6 * Math.PI) / 180); // longitude degrees are narrower
      const ux = (b[0] - a[0]) * shrink;
      const uy = b[1] - a[1];
      const vx = (c[0] - b[0]) * shrink;
      const vy = c[1] - b[1];
      const inLength = Math.hypot(ux, uy);
      const outLength = Math.hypot(vx, vy);
      const spur = Math.min(inLength, outLength) * METRES_PER_UNIT;
      // Only a turn of more than about 170 degrees counts as doubling back.
      const doublesBack = (ux * vx + uy * vy) / (inLength * outLength) < -0.985;
      if (!doublesBack || cut + spur > MAX_SPUR_METRES) break;
      out.splice(out.length - 2, 1); // drop the tip
      cut += spur;
      trimmed = true;
      if (Math.hypot((c[0] - a[0]) * shrink, c[1] - a[1]) * METRES_PER_UNIT < 1) {
        out.pop(); // came back to where it left the road
        break;
      }
    }
    if (!trimmed) cut = 0;
  }
  return out;
}

/** Turn the raw zip into the lookup tables the server needs. */
function parseFeed(zip) {
  const files = unzip(zip, [...REQUIRED_FILES, 'feed_info.txt']);
  for (const name of REQUIRED_FILES) {
    if (!files.has(name)) throw new Error(`GTFS zip has no ${name}`);
  }
  // Each file is let go of as soon as it has been read: the server has to fit
  // in a small machine, and shapes.txt alone is some 17 MB.
  const csv = (name) => {
    const text = files.get(name).toString('utf8');
    files.delete(name);
    return parseCsv(text);
  };

  // Routes: the line number, name, colours and vehicle type.
  const routes = {};
  {
    const t = csv('routes.txt');
    const id = t.column('route_id');
    const short = t.column('route_short_name');
    const long = t.column('route_long_name');
    const type = t.column('route_type');
    const color = t.has('route_color') ? t.column('route_color') : -1;
    const text = t.has('route_text_color') ? t.column('route_text_color') : -1;
    const hex = (v) => (/^[0-9a-f]{6}$/i.test(v || '') ? v.toLowerCase() : '');
    for (const r of t.rows) {
      routes[r[id]] = {
        name: r[short] || '',
        longName: r[long] || '',
        type: Number(r[type]),
        color: color < 0 ? '' : hex(r[color]),
        textColor: text < 0 ? '' : hex(r[text]),
      };
    }
  }

  // Shapes: the path each trip follows, as points in order.
  const shapeIndex = new Map(); // shape_id -> position in `shapes`
  const shapes = [];
  {
    const t = csv('shapes.txt');
    const id = t.column('shape_id');
    const lat = t.column('shape_pt_lat');
    const lon = t.column('shape_pt_lon');
    const seq = t.column('shape_pt_sequence');
    const flat = []; // per shape: lon, lat, sequence, lon, lat, sequence...
    for (const r of t.rows) {
      let i = shapeIndex.get(r[id]);
      if (i === undefined) {
        i = flat.length;
        shapeIndex.set(r[id], i);
        flat.push([]);
      }
      flat[i].push(Math.round(Number(r[lon]) * 1e6), Math.round(Number(r[lat]) * 1e6), Number(r[seq]));
    }
    for (let i = 0; i < flat.length; i++) {
      const raw = [];
      for (let k = 0; k < flat[i].length; k += 3) raw.push([flat[i][k], flat[i][k + 1], flat[i][k + 2]]);
      flat[i] = null;
      const pts = removeSpurs(raw.sort((a, b) => a[2] - b[2]));
      // Sent to the browser as whole millionths of a degree, each point stored
      // as its difference from the one before. Small numbers compress well.
      const packed = new Array(pts.length * 2);
      let prevLon = 0;
      let prevLat = 0;
      for (let k = 0; k < pts.length; k++) {
        packed[2 * k] = pts[k][0] - prevLon;
        packed[2 * k + 1] = pts[k][1] - prevLat;
        prevLon = pts[k][0];
        prevLat = pts[k][1];
      }
      shapes.push(packed);
    }
  }

  // Trips: which route and shape each trip uses, and where it is headed.
  const trips = new Map();
  {
    const t = csv('trips.txt');
    const id = t.column('trip_id');
    const route = t.column('route_id');
    const shape = t.has('shape_id') ? t.column('shape_id') : -1;
    const headsign = t.has('trip_headsign') ? t.column('trip_headsign') : -1;
    for (const r of t.rows) {
      const s = shape < 0 ? undefined : shapeIndex.get(r[shape]);
      trips.set(r[id], {
        route: r[route],
        shape: s === undefined ? -1 : s,
        headsign: headsign < 0 ? '' : r[headsign],
      });
    }
  }

  let label = '';
  if (files.has('feed_info.txt')) {
    const t = csv('feed_info.txt');
    const first = t.rows.next().value;
    if (first && t.has('feed_version')) label = first[t.column('feed_version')];
  }

  const version = crypto.createHash('sha1').update(zip).digest('hex').slice(0, 12);
  const body = Buffer.from(JSON.stringify({ version, label, routes, shapes }));
  return {
    version,
    label,
    routes,
    trips,
    shapeCount: shapes.length,
    // What the browser downloads once: routes and every shape.
    json: body,
    gzip: zlib.gzipSync(body, { level: 9 }),
  };
}

/**
 * Keeps the timetable data loaded and up to date.
 *
 *   const store = createStore({ url, cacheDir, log });
 *   await store.start();
 *   store.feed   // the parsed data, or null while the first download is pending
 */
function createStore({ url, cacheDir, log = () => {}, checkEveryMs = 30 * 60 * 1000 }) {
  const zipFile = path.join(cacheDir, 'gtfs.zip');
  const metaFile = path.join(cacheDir, 'gtfs.json');
  const store = { feed: null, start, checkSoon };
  let etag = '';
  let checking = null;
  let lastCheck = 0;

  function loadFromCache() {
    try {
      const feed = parseFeed(fs.readFileSync(zipFile));
      etag = JSON.parse(fs.readFileSync(metaFile, 'utf8')).etag || '';
      store.feed = feed;
      return true;
    } catch (err) {
      if (err.code !== 'ENOENT') log(`Ignoring cached timetable (${err.message})`);
      etag = '';
      return false;
    }
  }

  /** Download the zip if it has changed since we last fetched it. */
  function check() {
    if (checking) return checking;
    lastCheck = Date.now();
    checking = (async () => {
      const headers = etag && store.feed ? { 'if-none-match': etag } : {};
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(120000) });
      if (res.status === 304) return false;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const zip = Buffer.from(await res.arrayBuffer());
      const feed = parseFeed(zip); // throws on a bad download, keeping the old data
      const changed = !store.feed || store.feed.version !== feed.version;
      store.feed = feed;
      etag = res.headers.get('etag') || '';
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(zipFile, zip);
        fs.writeFileSync(metaFile, JSON.stringify({ etag, fetched: new Date().toISOString() }));
      } catch (err) {
        log(`Could not save the timetable cache (${err.message})`);
      }
      if (changed) log(`Timetable loaded: ${describe(feed)}`);
      return changed;
    })().finally(() => { checking = null; });
    return checking;
  }

  function describe(feed) {
    return `${feed.label || feed.version}, ${feed.trips.size} trips, ${feed.shapeCount} route shapes`;
  }

  async function start() {
    if (loadFromCache()) {
      log(`Timetable loaded from cache: ${describe(store.feed)}`);
      check().catch((err) => log(`Timetable update check failed (${err.message})`));
    } else {
      log('Downloading timetable…');
      try {
        await check();
      } catch (err) {
        log(`Timetable download failed (${err.message}). Vehicles will still show, ` +
            'but will not follow their routes until this succeeds. Retrying shortly.');
      }
    }
    const timer = setInterval(() => {
      // Retry every minute until there is something to work with.
      if (store.feed && Date.now() - lastCheck < checkEveryMs) return;
      check().catch((err) => log(`Timetable update check failed (${err.message})`));
    }, 60 * 1000);
    timer.unref();
  }

  /** Ask for an early re-check (used when live data mentions unknown trips). */
  function checkSoon() {
    if (Date.now() - lastCheck < 5 * 60 * 1000) return;
    check().catch((err) => log(`Timetable update check failed (${err.message})`));
  }

  return store;
}

module.exports = { createStore, parseFeed, parseCsv, unzip, removeSpurs };
