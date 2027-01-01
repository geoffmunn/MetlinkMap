#!/usr/bin/env node
'use strict';

/*
 * Metlink live map server. No dependencies: run with `node server.js`.
 *
 *   /               the web page (everything in ./public)
 *   /api/static     routes and route shapes, from Metlink's GTFS zip
 *   /api/vehicles   where every vehicle is right now
 *
 * Every browser tab talks to this server rather than to Metlink, so the API
 * key stays private and Metlink sees one caller however many people watch.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { createStore } = require('./lib/gtfs');

if (typeof fetch !== 'function' || typeof process.loadEnvFile !== 'function') {
  console.error(`Node 20.12 or newer is required (this is ${process.version}).`);
  process.exit(1);
}

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err; // no .env file is fine: use the environment
}

const config = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '127.0.0.1',
  apiKey: (process.env.METLINK_API_KEY || '').trim(),
  apiBase: (process.env.METLINK_API_BASE || 'https://api.opendata.metlink.org.nz/v1').replace(/\/+$/, ''),
  gtfsUrl: process.env.METLINK_GTFS_URL || 'https://static.opendata.metlink.org.nz/v1/gtfs/full.zip',
};

const log = (message) => console.log(`${new Date().toLocaleTimeString()}  ${message}`);

const timetable = createStore({ url: config.gtfsUrl, cacheDir: path.join(ROOT, '.cache'), log });

/* ---------------------------------------------------------------- live data */

// Metlink refreshes vehicle positions about every five seconds. Asking at most
// this often keeps the map fresh while using a small fraction of the API's
// limit of ten requests a second.
const MIN_FETCH_GAP_MS = 1500;

const live = { snapshot: null, fetchedAt: 0, pending: null, error: null, failures: 0, retryAt: 0 };

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

async function fetchVehicles() {
  if (!config.apiKey) throw fail(500, 'No Metlink API key: set METLINK_API_KEY on the server');
  let res;
  try {
    res = await fetch(`${config.apiBase}/gtfs-rt/vehiclepositions`, {
      headers: { 'x-api-key': config.apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw fail(502, `Could not reach Metlink (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
  if (res.status === 401 || res.status === 403) throw fail(502, 'Metlink rejected the API key');
  if (res.status === 429) throw Object.assign(fail(502, 'Metlink rate limit reached'), { slowDown: true });
  if (!res.ok) throw fail(502, `Metlink returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw fail(502, 'Metlink sent a response that could not be read');
  }
}

/** Reduce Metlink's feed to what the page needs, joined with the timetable. */
function buildSnapshot(feed) {
  const gtfs = timetable.feed;
  const vehicles = [];
  let unknownTrips = 0;
  for (const entity of feed.entity || []) {
    const v = entity.vehicle;
    if (!v) continue;
    const id = (v.vehicle && v.vehicle.id) || entity.id;
    if (!id) continue;
    const position = v.position || {};
    const trip = v.trip || {};
    const known = gtfs && trip.trip_id ? gtfs.trips.get(trip.trip_id) : undefined;
    if (gtfs && trip.trip_id && !known) unknownTrips++;

    // Vehicles without a GPS fix report 0,0. Pass them on without a position
    // so the page knows they are still in service.
    const lat = Number(position.latitude);
    const lon = Number(position.longitude);
    const located = Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);

    vehicles.push({
      id: String(id),
      lat: located ? lat : null,
      lon: located ? lon : null,
      bearing: Number.isFinite(position.bearing) ? position.bearing : null,
      time: Number(v.timestamp) || 0,
      route: known ? known.route : trip.route_id != null ? String(trip.route_id) : '',
      trip: trip.trip_id || '',
      shape: known ? known.shape : -1,
      headsign: known ? known.headsign : '',
      occupancy: Number.isFinite(v.occupancy_status) ? v.occupancy_status : null,
    });
  }
  // Trips the timetable has never heard of usually mean a new timetable is out.
  if (unknownTrips > 0) timetable.checkSoon();

  const body = Buffer.from(JSON.stringify({
    time: Number(feed.header && feed.header.timestamp) || 0,
    static: gtfs ? gtfs.version : '',
    vehicles,
  }));
  return { json: body, gzip: zlib.gzipSync(body), count: vehicles.length };
}

/** The latest positions, shared by every caller and refreshed on demand. */
function currentVehicles() {
  const now = Date.now();
  if (live.snapshot && now - live.fetchedAt < MIN_FETCH_GAP_MS) return Promise.resolve(live.snapshot);
  if (live.error && now < live.retryAt) return Promise.reject(live.error);
  if (!live.pending) {
    live.pending = fetchVehicles()
      .then((feed) => {
        if (live.failures > 0) log('Live data restored');
        live.snapshot = buildSnapshot(feed);
        live.fetchedAt = Date.now();
        live.error = null;
        live.failures = 0;
        return live.snapshot;
      }, (err) => {
        // Ease off while Metlink is unhappy, but keep trying often enough to
        // notice promptly when it is back: after 2s, 4s, then every 5s. If
        // Metlink says we are asking too often, wait a good deal longer.
        if (live.failures === 0) log(`Live data unavailable: ${err.message}`);
        live.failures++;
        live.error = err;
        live.retryAt = Date.now() + (err.slowDown ? 20000 : Math.min(5000, 1000 * 2 ** live.failures));
        throw err;
      })
      .finally(() => { live.pending = null; });
  }
  return live.pending;
}

/* ------------------------------------------------------------------ serving */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const acceptsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');

function send(req, res, status, headers, body) {
  res.writeHead(status, { 'x-content-type-options': 'nosniff', ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Send JSON that is available both plain and gzipped. */
function sendJson(req, res, payload, headers) {
  const gzip = acceptsGzip(req);
  const body = gzip ? payload.gzip : payload.json;
  send(req, res, 200, {
    'content-type': MIME['.json'],
    'content-length': body.length,
    vary: 'accept-encoding',
    ...(gzip ? { 'content-encoding': 'gzip' } : {}),
    ...headers,
  }, body);
}

function sendError(req, res, status, message) {
  const body = Buffer.from(JSON.stringify({ error: message }));
  send(req, res, status, {
    'content-type': MIME['.json'],
    'content-length': body.length,
    'cache-control': 'no-store',
  }, body);
}

const gzipped = new Map(); // file path -> { tag, body }

function serveFile(req, res, urlPath) {
  let relative;
  try {
    relative = decodeURIComponent(urlPath);
  } catch {
    return sendError(req, res, 400, 'Bad request');
  }
  if (relative.includes('\0')) return sendError(req, res, 400, 'Bad request');
  if (relative.endsWith('/')) relative += 'index.html';
  const file = path.join(PUBLIC, relative);
  if (!file.startsWith(PUBLIC + path.sep)) return sendError(req, res, 404, 'Not found');

  fs.stat(file, (statError, stat) => {
    if (statError || !stat.isFile()) return sendError(req, res, 404, 'Not found');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const tag = `"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`;
    // Always revalidate, so edits show up on a plain reload.
    const headers = { 'content-type': type, etag: tag, 'cache-control': 'no-cache' };
    if (req.headers['if-none-match'] === tag) return send(req, res, 304, headers);

    fs.readFile(file, (readError, data) => {
      if (readError) return sendError(req, res, 500, 'Could not read file');
      if (acceptsGzip(req) && /^(text\/|application\/json|image\/svg)/.test(type)) {
        let entry = gzipped.get(file);
        if (!entry || entry.tag !== tag) {
          entry = { tag, body: zlib.gzipSync(data) };
          gzipped.set(file, entry);
        }
        data = entry.body;
        headers['content-encoding'] = 'gzip';
        headers.vary = 'accept-encoding';
      }
      headers['content-length'] = data.length;
      send(req, res, 200, headers, data);
    });
  });
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(req, res, 405, { allow: 'GET, HEAD' });
  }
  let pathname;
  try {
    ({ pathname } = new URL(req.url, 'http://localhost'));
  } catch {
    return sendError(req, res, 400, 'Bad request');
  }

  if (pathname === '/api/vehicles') {
    try {
      sendJson(req, res, await currentVehicles(), { 'cache-control': 'no-store' });
    } catch (err) {
      sendError(req, res, err.status || 502, err.message);
    }
    return;
  }

  if (pathname === '/api/static') {
    const feed = timetable.feed;
    if (!feed) return sendError(req, res, 503, 'Timetable is still loading');
    const tag = `"${feed.version}"`;
    const headers = { etag: tag, 'cache-control': 'no-cache' };
    if (req.headers['if-none-match'] === tag) return send(req, res, 304, headers);
    return sendJson(req, res, feed, headers);
  }

  if (pathname.startsWith('/api/')) return sendError(req, res, 404, 'Not found');
  serveFile(req, res, pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendError(req, res, 500, 'Server error');
    else res.destroy();
  });
});

function listen(port, attemptsLeft) {
  const failed = (err) => {
    // If the default port is taken, try the next few. A port that was asked
    // for explicitly is not second-guessed.
    if (err.code === 'EADDRINUSE' && !process.env.PORT && attemptsLeft > 0) {
      return listen(port + 1, attemptsLeft - 1);
    }
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : err.message);
    process.exit(1);
  };
  server.once('error', failed);
  server.listen(port, config.host, () => {
    server.off('error', failed);
    server.on('error', (err) => console.error(err.message));
    const shown = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
    console.log(`\n  Metlink live map:  http://${shown}:${server.address().port}\n`);
    if (!config.apiKey) {
      console.log('  No API key found. Put METLINK_API_KEY=your-key in a file named .env,\n' +
                  '  or set it as a secret if this is running on a hosting service.\n');
    }
  });
}

timetable.start().then(() => listen(config.port, 20));
