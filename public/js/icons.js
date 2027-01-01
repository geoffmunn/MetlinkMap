/*
 * Vehicle icons.
 *
 * Each kind of vehicle has a pictogram drawn on a 24x24 grid. Markers are
 * painted once into small off-screen canvases ("sprites") and then stamped
 * onto the map every frame, which is far cheaper than redrawing the shapes.
 */
(function (ML) {
  'use strict';

  // Pictograms as SVG path data. Filled with the even-odd rule, so shapes
  // drawn inside the body (windows, lights) come out as holes.
  const GLYPHS = {
    // Front of a bus: body, windscreen, headlights, wheels and wing mirrors.
    bus:
      'M8 3h8a3 3 0 0 1 3 3v9.5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 5 15.5V6a3 3 0 0 1 3-3z' +
      'M8.2 5.6h7.6a1.2 1.2 0 0 1 1.2 1.2v3.6a1.2 1.2 0 0 1-1.2 1.2H8.2A1.2 1.2 0 0 1 7 10.4V6.8a1.2 1.2 0 0 1 1.2-1.2z' +
      'M7.3 14.7a1.3 1.3 0 1 0 2.6 0a1.3 1.3 0 1 0-2.6 0z' +
      'M14.1 14.7a1.3 1.3 0 1 0 2.6 0a1.3 1.3 0 1 0-2.6 0z' +
      'M6.4 18.6h3.2v1.3a1.1 1.1 0 0 1-1.1 1.1h-1a1.1 1.1 0 0 1-1.1-1.1z' +
      'M14.4 18.6h3.2v1.3a1.1 1.1 0 0 1-1.1 1.1h-1a1.1 1.1 0 0 1-1.1-1.1z' +
      'M2.9 7.4h1.3v3.2H2.9z' +
      'M19.8 7.4h1.3v3.2h-1.3z',
    // Front of a train: rounded cab, window, lights, and the track splaying out below.
    train:
      'M10.5 2.4h3A4.5 4.5 0 0 1 18 6.9v7.9a2.7 2.7 0 0 1-2.7 2.7H8.7A2.7 2.7 0 0 1 6 14.8V6.9a4.5 4.5 0 0 1 4.5-4.5z' +
      'M9.3 5.8h5.4A1.3 1.3 0 0 1 16 7.1v2.7a1.3 1.3 0 0 1-1.3 1.3H9.3A1.3 1.3 0 0 1 8 9.8V7.1a1.3 1.3 0 0 1 1.3-1.3z' +
      'M8.1 14.2a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0z' +
      'M13.4 14.2a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0z' +
      'M8.3 18.2h1.9l-2.3 3.5H6z' +
      'M13.8 18.2h1.9l2.3 3.5h-1.9z',
    // A ferry side-on: funnel, cabin with windows, hull, and waves.
    ferry:
      'M10.6 4.6h2.8v3.8h-2.8z' +
      'M7.6 9h8.8a1.3 1.3 0 0 1 1.3 1.3v3.1H6.3v-3.1A1.3 1.3 0 0 1 7.6 9z' +
      'M8 10.6h1.9v1.7H8z' +
      'M11.05 10.6h1.9v1.7h-1.9z' +
      'M14.1 10.6H16v1.7h-1.9z' +
      'M2.6 14h18.8l-2.3 4.3a1.8 1.8 0 0 1-1.6.9H6.5a1.8 1.8 0 0 1-1.6-.9z' +
      'M2.5 21.1c1.6 0 1.6-1 3.2-1s1.6 1 3.2 1 1.6-1 3.1-1 1.6 1 3.2 1 1.6-1 3.2-1 1.6 1 3.1 1v1.4c-1.5 0-1.5-1-3.1-1s-1.6 1-3.2 1-1.6-1-3.2-1-1.5 1-3.1 1-1.6-1-3.2-1-1.6 1-3.2 1z',
    // A cable car: the cable, the hanger, and a cabin with two windows.
    cable:
      'M2.5 5.9l19-3.3v1.5l-19 3.3z' +
      'M11.2 5.9h1.6V9h-1.6z' +
      'M8.2 9h7.6a2.4 2.4 0 0 1 2.4 2.4v6.2a2.4 2.4 0 0 1-2.4 2.4H8.2a2.4 2.4 0 0 1-2.4-2.4v-6.2A2.4 2.4 0 0 1 8.2 9z' +
      'M7.8 11.3h3.2v3.6H7.8z' +
      'M13 11.3h3.2v3.6H13z',
  };

  // Marker geometry in CSS pixels, at full size.
  const RADIUS = { bus: 11, train: 12.5, ferry: 12.5, cable: 12 };
  const RING = 2;        // white outline around a badge
  const PAD = 6;         // room around a badge for its outline and shadow
  const POINTER = 7.5;   // how far the direction pointer sticks out
  const LABEL_HEIGHT = 18;
  const LABEL_PAD = 4;   // room around a label for its shadow
  const SQUARE = { train: true, cable: true }; // rail runs in rounded squares, road and sea in circles

  /** How far a badge's edge is from its centre, including the white outline. */
  const extent = (mode) => (RADIUS[mode] || RADIUS.bus) * (SQUARE[mode] ? 1.2 : 1) + RING;
  const LABEL_FONT = '700 11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

  const paths = {};
  const glyph = (mode) => paths[mode] || (paths[mode] = new Path2D(GLYPHS[mode] || GLYPHS.bus));

  const cache = new Map();
  let cacheScale = 0;

  /**
   * A cached off-screen drawing at least `width` x `height` CSS pixels.
   * `scale` is the screen's pixel density. Returns {canvas, w, h}, where w and
   * h are the size to draw it at, in CSS pixels.
   */
  function sprite(key, scale, width, height, paint) {
    if (scale !== cacheScale) {
      cache.clear(); // the screen's pixel density changed: redraw everything
      cacheScale = scale;
    }
    let s = cache.get(key);
    if (!s) {
      const canvas = document.createElement('canvas');
      // A whole, even number of screen pixels each way, so that the middle of
      // the sprite sits on a pixel boundary and it can be stamped down sharp.
      canvas.width = Math.ceil((width * scale) / 2) * 2;
      canvas.height = Math.ceil((height * scale) / 2) * 2;
      const w = canvas.width / scale;
      const h = canvas.height / scale;
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      paint(ctx, w, h);
      s = { canvas, w, h };
      cache.set(key, s);
    }
    return s;
  }

  /** The outline of a badge: a circle, or a rounded square for rail. */
  function outline(ctx, mode, r) {
    ctx.beginPath();
    if (SQUARE[mode]) ctx.roundRect(-r, -r, r * 2, r * 2, r * 0.42);
    else ctx.arc(0, 0, r, 0, Math.PI * 2);
  }

  /**
   * The body of a marker: a badge in the route's colour carrying the vehicle
   * pictogram. With `plain`, a bare badge for when the map is zoomed far out.
   * The sprite is square with the vehicle's position at its centre.
   */
  function badge(mode, color, textColor, plain, scale) {
    const r = RADIUS[mode] || RADIUS.bus;
    const size = (r + PAD) * 2;
    return sprite(`b|${mode}|${color}|${textColor}|${plain}`, scale, size, size, (ctx, w, h) => {
      ctx.translate(w / 2, h / 2);
      // White base with a soft shadow, then the coloured face inside it.
      ctx.save();
      ctx.shadowColor = 'rgba(15, 23, 42, 0.45)';
      ctx.shadowBlur = 4 * scale;
      ctx.shadowOffsetY = 1 * scale;
      ctx.fillStyle = '#ffffff';
      outline(ctx, mode, r + RING);
      ctx.fill();
      ctx.restore();
      ctx.fillStyle = color;
      outline(ctx, mode, r);
      ctx.fill();
      if (plain) return;
      const g = (r * 1.5) / 24; // pictogram size relative to the badge
      ctx.scale(g, g);
      ctx.translate(-12, -12);
      ctx.fillStyle = textColor;
      ctx.fill(glyph(mode), 'evenodd');
    });
  }

  /**
   * The direction pointer: a small arrowhead in the route's colour. Drawn
   * pointing up, to be rotated about the sprite's centre (the vehicle's
   * position) and painted beneath the badge.
   */
  function pointer(mode, color, scale) {
    const r = RADIUS[mode] || RADIUS.bus;
    const reach = extent(mode) + POINTER; // squares reach further, to clear their corners
    const size = (reach + 3) * 2;
    return sprite(`p|${mode}|${color}`, scale, size, size, (ctx, w, h) => {
      ctx.translate(w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(0, -reach);
      ctx.lineTo(r * 0.8, -r * 0.55);
      ctx.lineTo(-r * 0.8, -r * 0.55);
      ctx.closePath();
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(15, 23, 42, 0.35)';
      ctx.shadowBlur = 3 * scale;
      ctx.lineWidth = RING * 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = color;
      ctx.fill();
    });
  }

  let measurer = null;

  /**
   * The route-number tag that sits to the right of a badge. Its left end is
   * tucked under the badge and the text starts clear of the direction pointer.
   * Draw it with its left edge LABEL_PAD left of the vehicle's position and
   * centred on it vertically.
   */
  function label(text, mode, dark, scale) {
    if (!measurer) measurer = document.createElement('canvas').getContext('2d');
    measurer.font = LABEL_FONT;
    const textStart = Math.round(extent(mode) + POINTER + 1.5);
    const width = textStart + Math.ceil(measurer.measureText(text).width) + 7;
    const height = LABEL_HEIGHT;
    const pad = LABEL_PAD;
    return sprite(`l|${text}|${textStart}|${dark}`, scale, width + pad * 2, height + pad * 2, (ctx, w, h) => {
      ctx.translate(pad, (h - height) / 2);
      ctx.save();
      ctx.shadowColor = 'rgba(15, 23, 42, 0.35)';
      ctx.shadowBlur = 3 * scale;
      ctx.shadowOffsetY = 1 * scale;
      ctx.fillStyle = dark ? '#1b2230' : '#ffffff';
      ctx.beginPath();
      ctx.roundRect(0, 0, width, height, height / 2);
      ctx.fill();
      ctx.restore();
      ctx.font = LABEL_FONT;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = dark ? '#f1f5f9' : '#0f172a';
      ctx.fillText(text, textStart, height / 2 + 0.5);
    });
  }

  /** The same pictogram as inline SVG, for buttons and the details card. */
  function svg(mode) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      `<path fill="currentColor" fill-rule="evenodd" d="${GLYPHS[mode] || GLYPHS.bus}"/></svg>`;
  }

  ML.icons = { badge, pointer, label, svg, extent, LABEL_HEIGHT, LABEL_PAD };
})(globalThis.MetlinkLive = globalThis.MetlinkLive || {});
