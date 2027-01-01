/*
 * The page itself: sets up the map, keeps the fleet supplied with live
 * positions, draws the vehicles on a canvas laid over the map, and looks
 * after the controls around it.
 */
(function (ML) {
  'use strict';

  const { geo, icons } = ML;

  const MAPLIBRE = 'https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.1/dist/maplibre-gl.mjs';
  const POLL_MS = 2000;   // how often to ask our server where everything is
  const STALE_MS = 20000; // with nothing new for this long, show that the map is out of date
  // Where the map opens: Wellington city and its harbour, or on a narrow
  // screen just the city.
  const HOME = window.innerWidth >= 700
    ? { center: [174.82, -41.275], zoom: 11.5 }
    : { center: [174.79, -41.29], zoom: 11.2 };
  const REGION = [[172.5, -43.2], [178.5, -39.0]];        // as far as the map can be dragged

  const MODES = [
    { id: 'bus', one: 'Bus', many: 'Buses' },
    { id: 'train', one: 'Train', many: 'Trains' },
    { id: 'ferry', one: 'Ferry', many: 'Ferries' },
    { id: 'cable', one: 'Cable car', many: 'Cable car' },
  ];
  const MODE = Object.fromEntries(MODES.map((m) => [m.id, m]));
  const DRAW_RANK = { bus: 0, ferry: 1, cable: 2, train: 3 }; // later kinds are drawn on top

  // Background maps. All are drawn from OpenStreetMap data.
  const OSM_TILES = {
    version: 8,
    sources: {
      osm: {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#e8ecef' } },
      { id: 'osm', type: 'raster', source: 'osm' },
    ],
  };
  const BASEMAPS = [
    { id: 'light', name: 'Light', url: 'https://tiles.openfreemap.org/styles/positron' },
    { id: 'streets', name: 'Streets', url: 'https://tiles.openfreemap.org/styles/liberty' },
    { id: 'dark', name: 'Dark', url: 'https://tiles.openfreemap.org/styles/fiord', dark: true },
    { id: 'osm', name: 'OpenStreetMap', style: OSM_TILES },
  ];
  const CREDIT = 'Live positions: <a href="https://opendata.metlink.org.nz/" target="_blank" rel="noopener">Metlink</a>';

  // GTFS-realtime occupancy levels, in the order Metlink numbers them.
  const OCCUPANCY = ['Empty', 'Plenty of seats', 'A few seats left', 'Standing room only',
    'Very full', 'Full', 'Not taking passengers'];

  const RAD = Math.PI / 180;
  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const $ = (id) => document.getElementById(id);

  // One steady clock for everything. Unlike Date.now() it never jumps when the
  // computer's clock is corrected.
  const clock = () => performance.timeOrigin + performance.now();

  // Choices remembered between visits.
  const memory = {
    get(key, fallback) {
      try {
        const value = localStorage.getItem('metlink-live.' + key);
        return value === null ? fallback : JSON.parse(value);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem('metlink-live.' + key, JSON.stringify(value));
      } catch {
        // Storage is unavailable (private browsing): the choice lasts for this visit only.
      }
    },
  };

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const coarsePointer = matchMedia('(pointer: coarse)');

  const fleet = (ML.fleet = new ML.Fleet());
  const shown = { bus: true, train: true, ferry: true, cable: true, ...memory.get('shown', null) };

  let map = null;
  let dark = false;        // whether the background map is a dark one
  let selectedId = null;   // id of the vehicle whose details are showing
  let hovered = null;      // the vehicle under the mouse
  let following = false;   // whether the map is keeping the selected vehicle centred

  /* ------------------------------------------------------------ small notices */

  let noticeTimer = 0;

  function notify(message) {
    const box = $('notice');
    box.textContent = message;
    box.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { box.hidden = true; }, 8000);
  }

  function fatal(message) {
    const box = document.createElement('p');
    box.className = 'fatal panel';
    box.setAttribute('role', 'alert');
    box.textContent = message;
    document.body.append(box);
  }

  /* ---------------------------------------------------------------- live data */

  let lastDataAt = 0;  // when positions last arrived
  let failures = 0;    // failed requests in a row
  let problem = '';    // what went wrong with the latest request, in words
  let polling = false;
  let pollTimer = 0;
  let timetableRequest = null;
  let timetableTriedAt = -Infinity;

  /** Fetch routes and route shapes. Never rejects: resolves to whether it worked. */
  function loadTimetable() {
    if (!timetableRequest) {
      timetableTriedAt = performance.now();
      timetableRequest = fetch('api/static', { signal: AbortSignal.timeout(30000) })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((data) => {
          fleet.setStatic(data);
          refreshFilters();
          return true;
        })
        .catch(() => false)
        .finally(() => { timetableRequest = null; });
    }
    return timetableRequest;
  }

  async function poll() {
    if (polling || document.hidden) return; // a hidden page stops asking; see below
    polling = true;
    clearTimeout(pollTimer);
    const started = performance.now();
    let wait = POLL_MS;
    try {
      // Longer than the server itself waits for Metlink, so that when Metlink
      // is the one not answering, the server's explanation still reaches us.
      const res = await fetch('api/vehicles', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        const detail = await res.json().catch(() => null);
        throw new Error((detail && detail.error) || `The map server reported an error (${res.status})`);
      }
      const snapshot = await res.json();
      // A timetable we do not have yet (the first time, or when Metlink publishes a new one).
      if (snapshot.static && snapshot.static !== fleet.staticVersion &&
          performance.now() - timetableTriedAt > 5000) {
        loadTimetable();
      }
      fleet.ingest(snapshot, clock());
      lastDataAt = clock();
      failures = 0;
      problem = '';
      afterIngest();
    } catch (err) {
      failures++;
      problem = err.name === 'TimeoutError' || err instanceof TypeError
        ? 'Cannot reach the map server'
        : err.message;
      wait = Math.min(5000, POLL_MS * failures); // ease off, but notice promptly when things recover
    }
    polling = false;
    refreshStatus();
    pollTimer = setTimeout(poll, Math.max(250, wait - (performance.now() - started)));
  }

  // Nothing is asked for while the page is in the background. When it comes
  // back, the fleet notices the gap and starts afresh from current positions.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });

  function afterIngest() {
    refreshFilters();
    const v = selected();
    if (selectedId !== null && (!v || !shown[v.mode])) select(null);
    else if (v && v.shape !== routeShape) showRoute();
  }

  function refreshStatus() {
    const box = $('status');
    const now = clock();
    let state = 'connecting';
    let text = 'Connecting…';
    if (problem && (!lastDataAt || failures > 1 || now - lastDataAt > STALE_MS)) {
      state = 'problem';
      text = problem;
    } else if (lastDataAt) {
      const c = fleet.counts;
      const total = c.bus + c.train + c.ferry + c.cable;
      state = 'live';
      text = total === 0 ? 'Live · nothing is running right now'
        : `Live · ${total} ${total === 1 ? 'vehicle' : 'vehicles'}`;
    }
    if (box.dataset.state !== state) box.dataset.state = state;
    if ($('status-text').textContent !== text) $('status-text').textContent = text;
  }

  /* ------------------------------------------------------------------ filters */

  const chips = {};

  function buildFilters() {
    for (const mode of MODES) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.mode = mode.id;
      chip.innerHTML = `<span class="chip-icon">${icons.svg(mode.id)}</span>` +
        '<span class="chip-name"></span><span class="chip-count"></span>';
      chip.querySelector('.chip-name').textContent = mode.many;
      chip.addEventListener('click', () => {
        shown[mode.id] = !shown[mode.id];
        memory.set('shown', shown);
        afterIngest();
      });
      chips[mode.id] = chip;
      $('filters').append(chip);
    }
    refreshFilters();
  }

  function refreshFilters() {
    for (const mode of MODES) {
      const chip = chips[mode.id];
      const count = fleet.counts[mode.id];
      const on = shown[mode.id];
      const text = lastDataAt ? String(count) : '';
      const label = chip.querySelector('.chip-count');
      if (label.textContent !== text) label.textContent = text;
      if (chip.getAttribute('aria-pressed') !== String(on)) {
        chip.setAttribute('aria-pressed', String(on));
        chip.title = `${on ? 'Hide' : 'Show'} ${mode.many.toLowerCase()}`;
      }
      // The cable car is only listed when it is reporting its position.
      if (mode.id === 'cable') chip.hidden = count === 0;
    }
  }

  /* --------------------------------------------------------- naming a vehicle */

  /** What a vehicle is tagged with on the map: its route number or line code. */
  const tagOf = (v) => (v.mode === 'ferry' ? 'Ferry' : v.mode === 'cable' ? 'Cable Car' : v.label);

  /** Where it is going, in a few words. */
  function destinationOf(v) {
    if (v.headsign) return `to ${v.headsign}`;
    if (v.route && v.route.longName) return v.route.longName;
    return v.route ? MODE[v.mode].one : 'Route not known';
  }

  /* ---------------------------------------------------------- background map */

  let basemapChoice = 'light';
  let basemapRequest = 0;
  let basemapMenu = null;

  /** Resolve a background map to {basemap, style}, falling back to plain OpenStreetMap tiles. */
  async function resolveBasemap(id) {
    const basemap = BASEMAPS.find((b) => b.id === id) || BASEMAPS[0];
    if (basemap.style) return { basemap, style: basemap.style };
    try {
      const res = await fetch(basemap.url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { basemap, style: await res.json() };
    } catch {
      notify(`The “${basemap.name}” map could not be loaded, so standard OpenStreetMap is showing instead.`);
      const fallback = BASEMAPS.find((b) => b.style);
      return { basemap: fallback, style: fallback.style };
    }
  }

  function applyTheme(basemap) {
    dark = !!basemap.dark;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    spriteEpoch++; // route tags are drawn differently over a dark map
    cardKey = '';
    if (basemapMenu) basemapMenu.mark(basemap.id);
  }

  async function chooseBasemap(id) {
    const request = ++basemapRequest;
    basemapChoice = id;
    memory.set('basemap', id);
    const { basemap, style } = await resolveBasemap(id);
    if (request !== basemapRequest) return; // overtaken by a later choice
    applyTheme(basemap);
    map.setStyle(style, { diff: false });
  }

  /** The button under the zoom controls that switches the background map. */
  function createBasemapMenu() {
    const box = document.createElement('div');
    box.className = 'maplibregl-ctrl maplibregl-ctrl-group basemaps';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'basemaps-button';
    button.title = 'Map style';
    button.setAttribute('aria-label', 'Map style');
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M12 3.6l8.6 4.6-8.6 4.6-8.6-4.6z"/><path d="M3.4 12.3l8.6 4.6 8.6-4.6"/>' +
      '<path d="M3.4 16.2l8.6 4.6 8.6-4.6"/></svg>';

    const menu = document.createElement('div');
    menu.className = 'basemaps-menu panel';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;

    const open = (yes) => {
      menu.hidden = !yes;
      button.setAttribute('aria-expanded', String(yes));
    };
    for (const basemap of BASEMAPS) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.dataset.id = basemap.id;
      item.textContent = basemap.name;
      item.addEventListener('click', () => {
        open(false);
        chooseBasemap(basemap.id);
      });
      menu.append(item);
    }
    button.addEventListener('click', () => open(menu.hidden));
    document.addEventListener('pointerdown', (e) => {
      if (!menu.hidden && !box.contains(e.target)) open(false);
    });
    box.append(button, menu);

    return {
      onAdd: () => box,
      onRemove: () => box.remove(),
      close: () => open(false),
      isOpen: () => !menu.hidden,
      mark(id) {
        for (const item of menu.children) item.setAttribute('aria-checked', String(item.dataset.id === id));
      },
    };
  }

  /* ------------------------------------------------ the selected vehicle's route */

  let routeShape = null; // the shape currently drawn on the map

  function routeData() {
    const v = selected();
    const shape = (v && v.shape) || null;
    routeShape = shape;
    if (!shape) return { type: 'FeatureCollection', features: [] };
    const line = new Array(shape.n);
    for (let i = 0; i < shape.n; i++) line[i] = [geo.xToLng(shape.x[i]), geo.yToLat(shape.y[i])];
    return {
      type: 'Feature',
      properties: { color: v.color },
      geometry: { type: 'LineString', coordinates: line },
    };
  }

  function showRoute() {
    const data = routeData();
    const source = map && map.getSource('route');
    if (source) source.setData(data);
  }

  /** Add the route line to the map. Needed again whenever the background map changes. */
  function addRouteLayers() {
    if (map.getSource('route')) return;
    map.addSource('route', { type: 'geojson', data: routeData() });
    // Beneath the map's own labels, so street names stay readable.
    const before = map.getLayersOrder().find((id) => map.getLayer(id).type === 'symbol');
    const layout = { 'line-join': 'round', 'line-cap': 'round' };
    const width = (w) => ['interpolate', ['linear'], ['zoom'], 9, w * 0.45, 13, w, 17, w * 1.6];
    map.addLayer({
      id: 'route-edge',
      type: 'line',
      source: 'route',
      layout,
      paint: {
        'line-color': dark ? '#ffffff' : '#0f172a',
        'line-opacity': dark ? 0.6 : 0.45,
        'line-width': width(7.5),
      },
    }, before);
    map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      layout,
      paint: { 'line-color': ['coalesce', ['get', 'color'], '#2563eb'], 'line-width': width(4.5) },
    }, before);
  }

  /* ------------------------------------------------------- selecting a vehicle */

  const selected = () => (selectedId === null ? null : fleet.vehicles.get(selectedId) || null);

  function select(v) {
    selectedId = v ? v.id : null;
    setFollowing(false);
    cardKey = '';
    refreshCard();
    showRoute();
  }

  function setFollowing(on) {
    const v = selected();
    following = on && !!v;
    $('card-follow').setAttribute('aria-pressed', String(following));
    if (following && map && map.getZoom() < 14.5) {
      // Come in close enough to watch it move.
      const t = v.track;
      map.easeTo({ center: [geo.xToLng(t.px), geo.yToLat(t.py)], zoom: 15.5, duration: 900 });
    }
  }

  /** Keep the selected vehicle in the middle of the map, gliding rather than snapping. */
  function follow(dt) {
    if (!following) return;
    const v = selected();
    if (!v || !v.track.last || map.isMoving()) return; // never fight the person's own zooming
    const centre = map.getCenter();
    const cx = geo.lngToX(centre.lng);
    const cy = geo.latToY(centre.lat);
    const dx = v.track.px - cx;
    const dy = v.track.py - cy;
    if (Math.hypot(dx, dy) * 512 * 2 ** map.getZoom() < 0.2) return; // already there
    const k = 1 - Math.exp(-dt / 250);
    map.jumpTo({ center: [geo.xToLng(cx + dx * k), geo.yToLat(cy + dy * k)] });
  }

  let cardKey = '';   // what the card's unchanging parts currently describe
  let cardAt = 0;     // when its changing parts were last refreshed

  function refreshCard() {
    const v = selected();
    const card = $('card');
    if (!v) {
      if (!card.hidden) {
        card.hidden = true;
        document.body.classList.remove('card-open');
      }
      return;
    }
    const key = [v.id, v.routeId, v.headsign, v.color, dark].join('|');
    if (key !== cardKey) {
      cardKey = key;
      const badge = $('card-badge');
      badge.innerHTML = icons.svg(v.mode);
      const tag = tagOf(v);
      if (tag) badge.append(tag);
      badge.style.background = v.color;
      badge.style.color = v.textColor;
      $('card-heading').textContent = destinationOf(v);
      const longName = (v.headsign && v.route && v.route.longName) || '';
      $('card-sub').textContent = v.school && longName ? `School bus · ${longName}` : v.school ? 'School bus' : longName;
      $('card-sub').hidden = !$('card-sub').textContent;
      $('fact-vehicle').textContent = `${MODE[v.mode].one} ${v.id}`;
      card.hidden = false;
      document.body.classList.add('card-open');
    }

    // Speed takes two position reports to work out.
    const kmh = v.track.vehicleSpeed * 3.6;
    setText('fact-speed', !v.track.legs.length ? 'Not known yet'
      : kmh < 3 ? 'Stopped' : `about ${Math.max(5, Math.round(kmh / 5) * 5)} km/h`);
    const seats = OCCUPANCY[v.occupancy] || '';
    $('fact-seats-row').hidden = !seats;
    setText('fact-seats', seats);
    // How far in the past this vehicle is being drawn.
    const behind = Math.round((v.track.delay - fleet.skew) / 1000);
    setText('card-lag', !(behind >= 1 && behind < 600) ? ''
      : behind < 90 ? `Shown ${behind} s behind live`
        : `Shown about ${Math.round(behind / 60)} min behind live`);
  }

  function setText(id, text) {
    const el = $(id);
    if (el.textContent !== text) el.textContent = text;
  }

  /* ---------------------------------------------------- drawing the vehicles */

  const overlay = document.createElement('canvas');
  overlay.className = 'vehicles';
  const ctx = overlay.getContext('2d');

  const view = { w: 0, h: 0, dpr: 1 };                       // size of the overlay
  const drawn = { lng: NaN, lat: NaN, zoom: NaN, bearing: NaN }; // where the map was when last drawn
  const visible = [];   // vehicles on screen in the latest frame, in drawing order
  let order = [];       // every vehicle, in drawing order
  let orderRevision = -1;
  let spriteEpoch = 0;  // goes up when every vehicle's sprites need remaking
  let markerSize = 1;   // how big markers are at the current zoom (1 = full size)
  let dim = 1;          // vehicles are faded while the data is out of date
  let lastTick = 0;

  function fitOverlay() {
    const box = map.getContainer();
    const w = box.clientWidth;
    const h = box.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (w === view.w && h === view.h && dpr === view.dpr) return false;
    if (dpr !== view.dpr) spriteEpoch++;
    view.w = w;
    view.h = h;
    view.dpr = dpr;
    overlay.width = Math.round(w * dpr);
    overlay.height = Math.round(h * dpr);
    overlay.style.width = `${w}px`;
    overlay.style.height = `${h}px`;
    return true;
  }

  /** Markers shrink as the map zooms out, so a whole city of them stays readable. */
  function sizeAtZoom(zoom) {
    if (zoom >= 12.5) return 1;
    if (zoom >= 11) return 0.75 + ((zoom - 11) / 1.5) * 0.25;
    if (zoom >= 9.5) return 0.42 + ((zoom - 9.5) / 1.5) * 0.33;
    return 0.42;
  }

  function reorder() {
    order = Array.from(fleet.vehicles.values());
    order.sort((a, b) => DRAW_RANK[a.mode] - DRAW_RANK[b.mode] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    orderRevision = fleet.revision;
  }

  /** Get a vehicle's sprites ready: its badge, its direction pointer and its route tag. */
  function dress(v) {
    const dpr = view.dpr;
    const tag = tagOf(v);
    v.art = {
      epoch: spriteEpoch,
      badge: icons.badge(v.mode, v.color, v.textColor, false, dpr),
      dot: icons.badge(v.mode, v.color, v.textColor, true, dpr),
      pointer: icons.pointer(v.mode, v.color, dpr),
      label: tag ? icons.label(tag, v.mode, dark, dpr) : null,
      reach: icons.extent(v.mode),
    };
  }

  function draw(now) {
    const { w, h, dpr } = view;
    if (!w || !h) return;
    if (orderRevision !== fleet.revision) reorder();

    // Work out where things are on screen with the same arithmetic the map
    // uses (Web Mercator, 512-pixel tiles), which is much cheaper than asking
    // it about each vehicle.
    const zoom = map.getZoom();
    const centre = map.getCenter();
    const bearing = map.getBearing();
    drawn.lng = centre.lng;
    drawn.lat = centre.lat;
    drawn.zoom = zoom;
    drawn.bearing = bearing;
    const world = 512 * 2 ** zoom;
    const cx = geo.lngToX(centre.lng);
    const cy = geo.latToY(centre.lat);
    const cos = Math.cos(-bearing * RAD);
    const sin = Math.sin(-bearing * RAD);
    const halfW = w / 2;
    const halfH = h / 2;

    markerSize = sizeAtZoom(zoom);
    const size = markerSize;
    const plain = size < 0.7; // too small for a pictogram: a bare dot in the route's colour
    const labelAlpha = clamp((zoom - 12.6) / 0.4, 0, 1);
    // A vehicle that is standing still is nudged onto whole screen pixels so
    // it stays sharp. One that is moving is not, so that it glides rather
    // than stepping from pixel to pixel.
    const crisp = size === 1 && !map.isMoving();
    const pxPerMetre = world / geo.metresPerUnit(centre.lat);

    visible.length = 0;
    for (let i = 0; i < order.length; i++) {
      const v = order[i];
      const t = v.track;
      if (!shown[v.mode] || !t.last) continue;
      const dx = (t.px - cx) * world;
      const dy = (t.py - cy) * world;
      let x = halfW + dx * cos - dy * sin;
      let y = halfH + dx * sin + dy * cos;
      if (x < -130 || x > w + 40 || y < -40 || y > h + 40) continue; // off screen (tags reach right)
      const alpha = fleet.opacity(v, now) * dim;
      if (alpha < 0.01) continue;
      if (crisp) {
        const still = 1 - (t.speed * pxPerMetre) / 6;
        if (still > 0) {
          x += (Math.round(x * dpr) / dpr - x) * still;
          y += (Math.round(y * dpr) / dpr - y) * still;
        }
      }
      v.sx = x;
      v.sy = y;
      v.alpha = alpha;
      if (!v.art || v.art.epoch !== spriteEpoch) dress(v);
      visible.push(v);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingQuality = size < 1 ? 'high' : 'low';
    const count = visible.length;

    // Route tags go underneath, so a tag never hides a neighbouring vehicle.
    if (labelAlpha > 0) {
      for (let i = 0; i < count; i++) {
        const v = visible[i];
        const label = v.art.label;
        if (!label) continue;
        ctx.globalAlpha = v.alpha * labelAlpha;
        ctx.drawImage(label.canvas, v.sx - icons.LABEL_PAD, v.sy - label.h / 2, label.w, label.h);
      }
    }

    // Direction pointers, each turned to face the way its vehicle is heading.
    if (!plain) {
      for (let i = 0; i < count; i++) {
        const v = visible[i];
        const heading = v.track.heading;
        if (heading !== heading) continue; // not known yet
        drawPointer(v, heading - bearing, size);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    for (let i = 0; i < count; i++) {
      const v = visible[i];
      const badge = plain ? v.art.dot : v.art.badge;
      const bw = badge.w * size;
      const bh = badge.h * size;
      ctx.globalAlpha = v.alpha;
      ctx.drawImage(badge.canvas, v.sx - bw / 2, v.sy - bh / 2, bw, bh);
    }

    // The vehicle under the mouse and the selected one are drawn again on
    // top, full size and tagged, whatever the zoom.
    const chosen = selected();
    if (hovered && hovered !== chosen && visible.includes(hovered)) drawFocus(hovered, bearing, now, false);
    if (chosen && visible.includes(chosen)) drawFocus(chosen, bearing, now, true);
    ctx.globalAlpha = 1;
  }

  function drawPointer(v, angle, size) {
    const pointer = v.art.pointer;
    const k = view.dpr * size;
    const c = Math.cos(angle * RAD) * k;
    const s = Math.sin(angle * RAD) * k;
    ctx.setTransform(c, s, -s, c, v.sx * view.dpr, v.sy * view.dpr);
    ctx.globalAlpha = v.alpha;
    ctx.drawImage(pointer.canvas, -pointer.w / 2, -pointer.h / 2, pointer.w, pointer.h);
  }

  function drawFocus(v, bearing, now, isSelected) {
    const { art, sx: x, sy: y } = v;
    const size = Math.max(markerSize, 1);
    const r = art.reach * size + 4;

    ctx.strokeStyle = dark ? '#ffffff' : '#0f172a';
    if (isSelected && !reducedMotion.matches) {
      // A ring that ripples outwards, to keep the eye on a moving target.
      const phase = (now % 2200) / 2200;
      ctx.globalAlpha = v.alpha * 0.55 * (1 - phase);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, r + phase * 20, 0, TAU);
      ctx.stroke();
    }
    ctx.globalAlpha = v.alpha * (isSelected ? 0.9 : 0.5);
    ctx.lineWidth = isSelected ? 2.5 : 2;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.stroke();

    ctx.globalAlpha = v.alpha;
    if (art.label) {
      ctx.drawImage(art.label.canvas, x - icons.LABEL_PAD, y - art.label.h / 2, art.label.w, art.label.h);
    }
    const heading = v.track.heading;
    if (heading === heading) {
      drawPointer(v, heading - bearing, size);
      ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    }
    const bw = art.badge.w * size;
    const bh = art.badge.h * size;
    ctx.drawImage(art.badge.canvas, x - bw / 2, y - bh / 2, bw, bh);
  }

  /** Has the map moved since the vehicles were last drawn? */
  function viewChanged() {
    const centre = map.getCenter();
    return centre.lng !== drawn.lng || centre.lat !== drawn.lat ||
      map.getZoom() !== drawn.zoom || map.getBearing() !== drawn.bearing;
  }

  /** One frame: move everything on, then draw it. */
  function tick() {
    const now = clock();
    const dt = lastTick ? Math.max(0, now - lastTick) : 0;
    lastTick = now;
    if ((window.devicePixelRatio || 1) !== view.dpr) fitOverlay();

    fleet.advance(now, dt);
    const fresh = !lastDataAt || now - lastDataAt < STALE_MS;
    dim += ((fresh ? 1 : 0.4) - dim) * (1 - Math.exp(-dt / 250));
    follow(dt);
    draw(now);
    updateHover();
    if (now - cardAt > 400) {
      cardAt = now;
      refreshCard();
      if (!fresh) refreshStatus();
    }
  }

  function frame() {
    requestAnimationFrame(frame);
    tick();
  }

  /* -------------------------------------------------- pointing at a vehicle */

  const mouse = { x: 0, y: 0, inside: false, down: false };
  const tooltip = { key: '', width: 0, height: 0 };

  /** The vehicle drawn at a point on the map, if any. */
  function pick(x, y, slop) {
    let best = null;
    let bestDistance = Infinity;
    for (let i = visible.length - 1; i >= 0; i--) { // topmost first
      const v = visible[i];
      const distance = Math.hypot(v.sx - x, v.sy - y);
      if (distance < bestDistance && distance <= Math.max(9, v.art.reach * markerSize) + slop) {
        best = v;
        bestDistance = distance;
      }
    }
    return best;
  }

  function updateHover() {
    const v = mouse.inside && !mouse.down ? pick(mouse.x, mouse.y, 3) : null;
    if (v !== hovered) {
      hovered = v;
      map.getCanvas().style.cursor = v ? 'pointer' : '';
    }
    const tip = $('tooltip');
    if (!v || v.id === selectedId) {
      if (!tip.hidden) tip.hidden = true;
      tooltip.key = '';
      return;
    }
    const key = [v.id, v.routeId, v.headsign].join('|');
    if (key !== tooltip.key) {
      tooltip.key = key;
      const tag = document.createElement('span');
      tag.className = 'tooltip-tag';
      tag.textContent = tagOf(v) || MODE[v.mode].one;
      tag.style.background = v.color;
      tag.style.color = v.textColor;
      const text = document.createElement('span');
      text.className = 'tooltip-text';
      text.textContent = destinationOf(v);
      tip.replaceChildren(tag, text);
      tip.hidden = false;
      tooltip.width = tip.offsetWidth;
      tooltip.height = tip.offsetHeight;
    }
    // Above the vehicle, or below it near the top of the screen.
    const reach = v.art.reach * Math.max(markerSize, 1) + 11;
    const x = clamp(v.sx - tooltip.width / 2, 6, Math.max(6, view.w - tooltip.width - 6));
    const above = v.sy - reach - tooltip.height;
    const y = above < 6 ? v.sy + reach : above;
    tip.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
  }

  function watchPointer() {
    const surface = map.getCanvasContainer();
    surface.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return; // fingers tap; they do not hover
      const box = map.getContainer().getBoundingClientRect();
      mouse.x = e.clientX - box.left;
      mouse.y = e.clientY - box.top;
      mouse.inside = true;
    });
    surface.addEventListener('pointerleave', () => { mouse.inside = false; });
    surface.addEventListener('pointerdown', () => { mouse.down = true; });
    window.addEventListener('pointerup', () => { mouse.down = false; });
    window.addEventListener('pointercancel', () => { mouse.down = false; });

    map.on('click', (e) => {
      select(pick(e.point.x, e.point.y, coarsePointer.matches ? 12 : 4));
    });
    // Dragging the map away means the person wants to look elsewhere.
    map.on('dragstart', (e) => {
      const touches = e.originalEvent && e.originalEvent.touches;
      if (!touches || touches.length < 2) setFollowing(false); // but a pinch is only zooming
    });
  }

  /* ------------------------------------------------------------------ start up */

  async function start() {
    buildFilters();
    // The page's styles need the card's height, to keep the map credits clear of it.
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--card-height', `${$('card').offsetHeight}px`);
    }).observe($('card'));
    $('card-close').addEventListener('click', () => select(null));
    $('card-follow').addEventListener('click', () => setFollowing(!following));
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (basemapMenu && basemapMenu.isOpen()) basemapMenu.close();
      else if (selectedId !== null) select(null);
    });

    // Positions start flowing straight away, whatever happens with the map.
    loadTimetable().then(poll);

    let maplibre;
    try {
      maplibre = await import(MAPLIBRE);
    } catch {
      fatal('The map could not be loaded. Check the internet connection, then reload this page.');
      return;
    }

    basemapChoice = memory.get('basemap', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const { basemap, style } = await resolveBasemap(basemapChoice);
    applyTheme(basemap);

    try {
      map = new maplibre.Map({
        container: 'map',
        style,
        center: HOME.center,
        zoom: HOME.zoom,
        hash: true, // the address keeps the current view, so a reload or a bookmark returns to it
        minZoom: 7,
        maxZoom: 19,
        maxBounds: REGION,
        renderWorldCopies: false,
        // The map stays flat and north-up: the vehicles are drawn to match.
        maxPitch: 0,
        dragRotate: false,
        touchPitch: false,
        pitchWithRotate: false,
        attributionControl: { customAttribution: CREDIT },
      });
    } catch (err) {
      console.error(err);
      fatal('This browser could not draw the map. It needs WebGL 2, which current versions of ' +
        'Chrome, Edge, Firefox and Safari all have switched on.');
      return;
    }
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibre.NavigationControl({ showCompass: false }), 'top-right');
    basemapMenu = createBasemapMenu();
    basemapMenu.mark(basemap.id);
    map.addControl(basemapMenu, 'top-right');
    map.on('style.load', addRouteLayers);

    map.getCanvasContainer().append(overlay);
    fitOverlay();
    map.on('resize', () => {
      if (fitOverlay()) draw(lastTick || clock());
    });
    // While the map itself is moving, redraw in step with it so the vehicles
    // never lag a frame behind the streets.
    map.on('render', () => {
      if (viewChanged()) draw(lastTick || clock());
    });
    watchPointer();
    requestAnimationFrame(frame);
    ML.map = map; // handy when poking around in the browser console, alongside ML.fleet
  }

  start();
})(globalThis.MetlinkLive);
