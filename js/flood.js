// Still-water flood view: USGS 3DEP lidar ground elevation joined to building
// footprints, plus the terrain grid itself, so a chosen water level can be
// drawn against the 3D city. Data comes from pipelines/flood_elevation.py.
//
// What it is: a connected "bathtub". A cell floods when the water level is
// above its ground AND a path to the sea exists at that level (the pipeline
// precomputes that threshold per cell, so each slider move is one linear pass).
// What it is not: a hydrodynamic model — no waves, flow, drainage or timing.

const M_PER_FT = 0.3048;
export const ftToM = ft => ft * M_PER_FT;
export const mToFt = m => m / M_PER_FT;

// Wet: blue by depth. Nearly under: amber, strongest closest to the water.
export const NEAR_COLORS = ["#e26e1c", "#eea034", "#f4c868"];
const DRY_COLOR = "#e9e3d7";
export const DEPTH_RAMP = [[0, "#8ec1ee"], [1.0, "#3f7fcf"], [2.5, "#1b3f8f"]];
const WATER_SHALLOW = [122, 182, 236], WATER_DEEP = [28, 84, 170];

const SRC_WATER = "flood-water", SRC_BLDG = "flood-buildings";

// ---- Pure maths (unit-tested in tests/unit/flood) ----------------------------
// The grid is held as integer centimetres (Int16): half the memory of floats,
// which matters once the area grows, and exact comparisons.

/** Marker for cells that are permanent water (sea, bay, channel). */
export const SEA = -32768;

/**
 * Unpack the terrain PNG's RGBA bytes (see pipelines/flood_elevation.py).
 * @returns {{elev: Int16Array, reach: Int16Array}} centimetres NAVD88
 *   elev  — ground; SEA for permanent water
 *   reach — the lowest water level at which the sea gets to this cell (>= elev)
 */
export function decodeGrid(px, { offset_m, scale, sill_step_m }) {
  const n = px.length / 4, toCm = 100 / scale, offsetCm = Math.round(offset_m * 100), sillCm = Math.round(sill_step_m * 100);
  const elev = new Int16Array(n), reach = new Int16Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const q = (px[p] << 8) | px[p + 1];
    if (q === 0) { elev[i] = SEA; reach[i] = SEA; continue; }
    elev[i] = Math.round(q * toCm) - offsetCm;
    reach[i] = elev[i] + px[p + 2] * sillCm;
  }
  return { elev, reach };
}

export const toCm = m => Math.round(m * 100);

/** A land cell is wet when the water is above the level at which the sea reaches it. */
export const isWet = (reachCm, levelCm) => reachCm !== SEA && reachCm < levelCm;

/**
 * Land within this many feet above the water is flagged as "nearly under".
 * Kept tight on purpose: at the benchmark gauge an ordinary high tide and a
 * major flood are only about 2.5 ft apart, so wider bands would cry wolf daily.
 */
export const NEAR_FT = [0.5, 1, 1.5];
const NEAR_CM = NEAR_FT.map(ft => Math.round(ft * 30.48));

export const DRY = 0, NEAR_1 = 1, NEAR_2 = 2, NEAR_3 = 3, WET = 4, WATER = 5;
/**
 * What a cell is at a given water level:
 *   WATER  permanent water          WET     land the sea has reached
 *   NEAR_n dry, but the sea would reach it with n more feet of water
 *   DRY    everything else
 * "Near" uses the reach level, not bare ground height, so a low yard behind a
 * bulkhead is not flagged until the bulkhead itself is close to being topped.
 */
export function classify(reachCm, levelCm) {
  if (reachCm === SEA) return WATER;
  const margin = reachCm - levelCm;
  if (margin < 0) return WET;
  if (margin < NEAR_CM[0]) return NEAR_1;
  if (margin < NEAR_CM[1]) return NEAR_2;
  if (margin < NEAR_CM[2]) return NEAR_3;
  return DRY;
}

// Amber for "nearly under": the closer to the water, the stronger.
const NEAR_RGBA = [null, [226, 110, 28, 170], [238, 160, 52, 120], [244, 200, 104, 80]];

/**
 * The part of the grid a map view needs, at a resolution the screen can use.
 * The grid is Web-Mercator aligned between meta.bbox. Returns null when the
 * view misses the grid entirely.
 * @param bounds  {west, south, east, north} of the view, degrees
 * @param maxSide cap on output pixels per side; beyond it cells are skipped (stride > 1)
 */
export function gridWindow(meta, bounds, maxSide = 2048) {
  const [w, s, e, n] = meta.bbox, { width, height } = meta.dem;
  const Y = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const lat = y => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
  const yn = Y(n), ys = Y(s);
  const col = lon => (lon - w) / (e - w) * width;
  const row = la => (yn - Y(Math.max(-85, Math.min(85, la)))) / (yn - ys) * height;
  const c0 = Math.max(0, Math.floor(col(bounds.west))), c1 = Math.min(width, Math.ceil(col(bounds.east)));
  const r0 = Math.max(0, Math.floor(row(bounds.north))), r1 = Math.min(height, Math.ceil(row(bounds.south)));
  if (c1 <= c0 || r1 <= r0) return null;
  const stride = Math.max(1, Math.ceil(Math.max(c1 - c0, r1 - r0) / maxSide));
  const ow = Math.ceil((c1 - c0) / stride), oh = Math.ceil((r1 - r0) / stride);
  const lon = c => w + c / width * (e - w), la = r => lat(yn - r / height * (yn - ys));
  const west = lon(c0), east = lon(c0 + ow * stride), north = la(r0), south = la(r0 + oh * stride);
  return { c0, r0, ow, oh, stride, width, height, corners: [[west, north], [east, north], [east, south], [west, south]] };
}

/**
 * Paint one window of the grid into RGBA bytes (ow x oh):
 *   wet land      blue, deeper = darker
 *   nearly under  amber bands
 *   water         an optional tint that strengthens as the tide rises (seaAlpha 0-255)
 * The grid arrives as square tiles: `source.get(tx, ty)` returns {elev, reach}
 * for a loaded tile and null for one that is absent or still loading (left clear).
 * Returns the number of wet cells painted.
 */
export function paintWindow(source, levelCm, win, rgba, seaAlpha = 0) {
  const { c0, r0, ow, oh, stride, width, height } = win, T = source.tile;
  let wet = 0, p = 0, tx = -1, ty = -1, tile = null;
  for (let oy = 0; oy < oh; oy++) {
    const row = Math.min(height - 1, r0 + oy * stride), rty = Math.floor(row / T), base = (row - rty * T) * T;
    for (let ox = 0; ox < ow; ox++, p += 4) {
      const col = Math.min(width - 1, c0 + ox * stride), ctx_ = Math.floor(col / T);
      if (ctx_ !== tx || rty !== ty) { tx = ctx_; ty = rty; tile = source.get(tx, ty); }
      if (!tile) { rgba[p + 3] = 0; continue; }
      const i = base + col - tx * T;
      const kind = classify(tile.reach[i], levelCm);
      if (kind === DRY) { rgba[p + 3] = 0; continue; }
      if (kind === WATER) {
        rgba[p] = 30; rgba[p + 1] = 92; rgba[p + 2] = 168; rgba[p + 3] = seaAlpha;
      } else if (kind === WET) {
        const t = Math.min(1, (levelCm - tile.elev[i]) / 250);
        rgba[p] = WATER_SHALLOW[0] + (WATER_DEEP[0] - WATER_SHALLOW[0]) * t;
        rgba[p + 1] = WATER_SHALLOW[1] + (WATER_DEEP[1] - WATER_SHALLOW[1]) * t;
        rgba[p + 2] = WATER_SHALLOW[2] + (WATER_DEEP[2] - WATER_SHALLOW[2]) * t;
        rgba[p + 3] = 150 + 70 * t;
        wet++;
      } else {
        const c = NEAR_RGBA[kind];
        rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2]; rgba[p + 3] = c[3];
      }
    }
  }
  return wet;
}

/** A single in-memory grid presented as one tile, for tests and small areas. */
export const singleTile = (grid, size) => ({ tile: size, get: (tx, ty) => (tx === 0 && ty === 0 ? grid : null) });

/** The tiles a window touches, nearest the window's centre first: [[tx, ty], ...]. */
export function tilesFor(win, T) {
  const x0 = Math.floor(win.c0 / T), x1 = Math.floor(Math.min(win.width - 1, win.c0 + win.ow * win.stride - 1) / T);
  const y0 = Math.floor(win.r0 / T), y1 = Math.floor(Math.min(win.height - 1, win.r0 + win.oh * win.stride - 1) / T);
  const cx = (win.c0 + win.ow * win.stride / 2) / T - 0.5, cy = (win.r0 + win.oh * win.stride / 2) / T - 0.5;
  const out = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push([x, y]);
  return out.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
}

/**
 * Buildings the sea has reached, from a region's table (sorted centimetres and
 * the running count at each): the number whose threshold is strictly below the level.
 */
export function reachedFromTable(cm, count, levelCm) {
  let lo = 0, hi = cm.length;                 // first index with cm[i] >= levelCm
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cm[mid] < levelCm) lo = mid + 1; else hi = mid; }
  return lo ? count[lo - 1] : 0;
}

/**
 * The region a point belongs to: the stretch of coast that answers to the
 * nearest benchmark gauge. Null outside the dataset.
 */
export function regionAt(meta, lng, lat) {
  const [w, s, e, n] = meta.bbox;
  if (!(lng >= w && lng <= e && lat >= s && lat <= n) || !meta.regions?.length) return null;
  const kx = Math.cos((s + n) / 2 * Math.PI / 180);
  let best = null, bestD = Infinity;
  for (const r of meta.regions) {
    const d = ((lng - r.at[0]) * kx) ** 2 + (lat - r.at[1]) ** 2;
    if (d < bestD) { bestD = d; best = r; }
  }
  return best;
}

/** How strongly to tint open water: faint at the lowest tide, strong at the highest and beyond. */
export function seaTint(levelM, lowM, highM) {
  const f = Math.max(0, Math.min(1.6, (levelM - lowM) / (highM - lowM)));
  return Math.round(8 + 62 * f);
}

/** Buildings the sea has reached: strictly above each one's threshold `w`. */
export function countReached(thresholds, level) {
  let n = 0;
  for (let i = 0; i < thresholds.length; i++) if (level > thresholds[i]) n++;
  return n;
}

// ---- Device limits, cache rules and decode checks (pure, unit-tested) ---------

// Desktop budget vs. phone budget. A terrain tile costs about 8 MB while held
// (4 MB of decoded pixels, 4 MB of grid) and the painted window is a canvas the
// GPU also keeps a copy of, so a phone, which gets killed by the OS long before
// a laptop notices, holds fewer tiles, paints a smaller window and keeps fewer buildings.
export const LIMITS_DESKTOP = { maxTiles: 30, maxSide: 2048, maxBldTiles: 40, maxBldFeatures: 150000, maxFetches: 6 };
export const LIMITS_PHONE = { maxTiles: 12, maxSide: 1024, maxBldTiles: 8, maxBldFeatures: 12000, maxFetches: 2 };

/**
 * Pick the limits for this device. Constrained = a touch screen with a small
 * display (phones; tablets keep the desktop budget), or a device that says it
 * has 2 GB of memory or less (navigator.deviceMemory, Chromium only, so it is
 * only ever used to make the budget smaller, never to trust a large number).
 */
export function deviceLimits({ coarse = false, memoryGB = null, shortSide = Infinity } = {}) {
  const constrained = (coarse && shortSide < 768) || (memoryGB != null && memoryGB <= 2);
  return { constrained, ...(constrained ? LIMITS_PHONE : LIMITS_DESKTOP) };
}

/**
 * Which cached tiles to drop so that at most `cap` remain. `keys` run from
 * least to most recently used. A tile still loading cannot be dropped (there
 * is nothing to free) and neither can one in `keep`, the tiles the current view
 * needs: the cache may exceed `cap` rather than lose a tile that is on screen.
 */
export function tilesToEvict(keys, isLoaded, cap, keep = new Set()) {
  const out = [];
  let size = keys.length;
  for (const k of keys) {
    if (size <= cap) break;
    if (keep.has(k) || !isLoaded(k)) continue;
    out.push(k); size--;
  }
  return out;
}

/** How many of the leading tiles (nearest first) fit under a feature cap; at least one. */
export function tilesWithinFeatureCap(counts, cap) {
  let total = 0, n = 0;
  for (const c of counts) { if (n > 0 && total + c > cap) break; total += c; n++; }
  return n;
}

/**
 * Wait before trying again after failure number `attempt` (1, 2, ...), or null
 * once `max` attempts have failed and the tile should be left alone.
 */
export function retryDelay(attempt, { max = 3, base = 1500 } = {}) {
  return attempt >= max ? null : base * 2 ** (attempt - 1);
}

/** Terrain PNGs are fully opaque; any other alpha means the decoder altered the pixels. */
export function isOpaque(px) {
  for (let i = 3; i < px.length; i += 4) if (px[i] !== 255) return false;
  return true;
}

/** Index of the first byte that differs, or -1 when the arrays are identical. */
export function firstDifference(a, b) {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

// ---- Pixel decoding, with fallbacks for browsers that lack newer APIs ---------

/** A drawing surface: OffscreenCanvas where it exists (iOS Safari 16.4+), else a detached <canvas>. */
function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === "function") {
    try { return new OffscreenCanvas(w, h); } catch { /* fall through to a DOM canvas */ }
  }
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}

/** Decode a PNG blob to something drawImage accepts. Exact pixels are required, so ask for no colour conversion. */
async function decodeImage(blob) {
  try {
    const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    return { source: bmp, width: bmp.width, height: bmp.height, release: () => bmp.close?.() };
  } catch { /* no createImageBitmap, or no options object: use an <img> */ }
  const url = URL.createObjectURL(blob), img = new Image();
  try {
    img.src = url;
    if (img.decode) await img.decode();
    else await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error("image failed to load")); });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
  } catch (err) { URL.revokeObjectURL(url); throw err; }
}

/** RGBA bytes of a PNG blob, `w` x `h` (a smaller image leaves the rest transparent). */
async function blobPixels(blob, w, h, canvas = makeCanvas(w, h)) {
  const img = await decodeImage(blob);
  try {
    const c = canvas.getContext("2d", { willReadFrequently: true });
    c.clearRect(0, 0, w, h);
    c.drawImage(img.source, 0, 0);
    return c.getImageData(0, 0, w, h).data;
  } finally { img.release(); }
}

/**
 * Round-trip a known PNG through the same decode path the tiles use. It catches
 * a browser that colour-converts, premultiplies or dithers what it decodes. It
 * cannot see a problem that only a real tile has (for example an embedded
 * colour profile), which is why every tile is also checked for full opacity.
 * @returns {Promise<boolean|null>} true exact, false altered, null if a PNG could not be made here
 */
export async function selfCheckDecoder() {
  const n = 16, want = new Uint8ClampedArray(n * n * 4);
  const edge = [0, 1, 2, 127, 128, 253, 254, 255];
  for (let i = 0; i < n * n; i++) {
    want[i * 4] = edge[i % 8]; want[i * 4 + 1] = (i * 37 + 11) & 255; want[i * 4 + 2] = edge[(i >> 3) % 8]; want[i * 4 + 3] = 255;
  }
  let blob;
  try {
    const cv = makeCanvas(n, n);
    cv.getContext("2d").putImageData(new ImageData(want, n, n), 0, 0);
    blob = cv.convertToBlob ? await cv.convertToBlob({ type: "image/png" }) : await new Promise(ok => cv.toBlob(ok, "image/png"));
  } catch { return null; }
  if (!blob) return null;
  return firstDifference(await blobPixels(blob, n, n), want) === -1;
}

export function createFlood(map, maplibregl, { metaUrl = "data/flood/metro/index.json", onChange = () => {}, limits = null } = {}) {
  const LIM = limits ?? deviceLimits({
    coarse: typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches,
    memoryGB: navigator.deviceMemory ?? null,
    shortSide: Math.min(screen.width, screen.height),
  });
  const MAX_TILES = LIM.maxTiles;    // terrain tiles kept in memory (about 8 MB each with their pixels)
  const MIN_ZOOM = 10.5;             // below this a view always spans too many tiles
  let tooFar = false;                // the view needs more tiles than MAX_TILES: nothing is painted
  const BUILDING_ZOOM = 13;
  let meta = null, base = null, canvas = null, ctx = null, image = null, win = null;
  let broken = null;                 // why flooding was switched off for good (decoder not exact), or null
  let moving = false;                // the map is being dragged or zoomed (phones paint a coarser window meanwhile)
  let tideLow = -1.14, tideHigh = 1.02;      // m NAVD88; refined by setTideRange()
  let level = 2.0, on = false, loading = null, popup = null, lastActive = -1, regionId = null;
  const demHave = new Set(), bldHave = new Map();          // which tiles exist on the server
  const dem = new Map();                                   // "x,y" -> {elev, reach} | Promise
  const bld = new Map();                                   // "x,y" -> features[] | Promise
  let shownBuildings = "";

  async function load() {
    loading ??= (async () => {
      base = new URL(metaUrl, location.href);
      meta = await fetch(base).then(r => r.json());
      for (const [x, y] of meta.dem.tiles) demHave.add(`${x},${y}`);
      for (const [x, y, n] of meta.buildings.tiles) bldHave.set(`${x},${y}`, n);
      canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      ctx = canvas.getContext("2d");
    })();
    return loading;
  }
  const tileUrl = (pattern, x, y) => new URL(pattern.replace("{x}", x).replace("{y}", y), base);

  // Is this browser's PNG decoding exact? Checked once; if not, no water is better than wrong water.
  function breakFlood(why) {
    if (broken) return;
    broken = why;
    console.warn(`[flood] switched off: ${why}`);
    removeLayers();
  }
  let checked = null;
  function checkDecoder() {
    checked ??= selfCheckDecoder().then(ok => {
      if (ok === false) breakFlood("this browser alters PNG pixels when decoding, so elevations would be wrong");
      else if (ok === null) console.info("[flood] decoder self-check skipped: cannot encode a test PNG here");
    }, err => breakFlood(`cannot decode PNG images (${err?.message ?? err})`));
    return checked;
  }

  // A failed download is retried on a later paint, a few times with growing
  // gaps, then left alone so a dead tile cannot loop forever.
  const fails = new Map();       // "d:x,y" | "b:x,y" -> { n, until }
  const mayTry = id => { const f = fails.get(id); return !f || Date.now() >= f.until; };
  function failed(id, what, err) {
    const n = (fails.get(id)?.n ?? 0) + 1, wait = retryDelay(n);
    fails.set(id, { n, until: Date.now() + (wait ?? Infinity) });
    console.warn(`[flood] ${what}`, id, wait === null ? "gave up" : `retry in ${wait} ms`, err);
    if (wait !== null) setTimeout(schedule, wait + 20);
  }

  // At most LIM.maxFetches tiles download and decode at once: each holds a few MB mid-decode.
  const queue = []; let running = 0;
  function pooled(job) {
    return new Promise((ok, no) => { queue.push({ job, ok, no }); pump(); });
  }
  function pump() {
    while (running < LIM.maxFetches && queue.length) {
      const { job, ok, no } = queue.shift();
      running++;
      job().then(ok, no).finally(() => { running--; pump(); });
    }
  }

  let wanted = new Set();        // terrain tiles the current view needs: never evicted, and queued ones no longer needed are skipped
  const scratch = {};            // one decode canvas reused by every tile (a canvas per tile is slow to free on iOS)
  async function fetchGrid(tx, ty) {
    const T = meta.dem.tile, r = await fetch(tileUrl(meta.dem.url, tx, ty));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    scratch.canvas ??= makeCanvas(T, T);
    const px = await blobPixels(await r.blob(), T, T, scratch.canvas);
    if (!isOpaque(px)) { breakFlood("a terrain tile came back with transparency, so its pixels were altered"); return null; }
    return decodeGrid(px, meta.dem);
  }

  // Terrain tiles load on demand and repaint when they land.
  const source = {
    get tile() { return meta.dem.tile; },
    get(tx, ty) {
      const key = `${tx},${ty}`, hit = dem.get(key);
      if (hit && !(hit instanceof Promise)) { dem.delete(key); dem.set(key, hit); return hit; }   // refresh LRU order
      return null;
    },
  };
  function wantTile(tx, ty) {
    const key = `${tx},${ty}`, id = `d:${key}`;
    if (broken || !demHave.has(key) || dem.has(key) || !mayTry(id)) return;
    dem.set(key, pooled(async () => {
      if (!wanted.has(key)) { dem.delete(key); return; }          // the view moved on while this waited its turn
      const grid = await fetchGrid(tx, ty);
      if (!grid) { dem.delete(key); return; }
      dem.set(key, grid); fails.delete(id);
      for (const k of tilesToEvict([...dem.keys()], k => !(dem.get(k) instanceof Promise), MAX_TILES, wanted)) dem.delete(k);
      schedule();
    }).catch(err => { dem.delete(key); failed(id, "terrain tile", err); }));
  }

  // Buildings by the same tiles; the map source holds whatever the view needs.
  function wantBuildings(keys) {
    keys = keys.slice(0, LIM.maxBldTiles);       // nearest first: the rest of a wide view stays unbuilt on a phone
    for (const key of keys) {
      const id = `b:${key}`;
      if (!bldHave.has(key) || bld.has(key) || !mayTry(id)) continue;
      const [x, y] = key.split(",");
      bld.set(key, fetch(tileUrl(meta.buildings.url, x, y)).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then(fc => { bld.set(key, fc.features); fails.delete(id); showBuildings(keys); })
        .catch(err => { bld.delete(key); failed(id, "building tile", err); }));
    }
    showBuildings(keys);
  }
  function showBuildings(keys) {
    const src = map.getSource(SRC_BLDG);
    if (!src) return;
    const ready = keys.filter(k => Array.isArray(bld.get(k)));
    const use = ready.slice(0, tilesWithinFeatureCap(ready.map(k => bldHave.get(k) ?? bld.get(k).length), LIM.maxBldFeatures));
    const sig = use.join(" ");
    if (sig === shownBuildings) return;
    shownBuildings = sig;
    src.setData({ type: "FeatureCollection", features: use.flatMap(k => bld.get(k)) });
    for (const k of tilesToEvict([...bld.keys()], k => Array.isArray(bld.get(k)), LIM.maxBldTiles, new Set(keys))) bld.delete(k);
  }

  // Paint only what the current view needs: the cost follows the screen, not
  // the size of the dataset. Called when the level changes, the map moves, or a tile arrives.
  function paintWater() {
    if (broken) return;
    const b = map.getBounds();
    // While a phone is mid-gesture, paint every other cell: a quarter of the
    // work, and the full window follows when the gesture ends.
    const side = moving && LIM.constrained ? LIM.maxSide >> 1 : LIM.maxSide;
    let next = map.getZoom() < MIN_ZOOM ? null
      : gridWindow(meta, { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }, side);
    if (next && !(next.ow >= 1 && next.oh >= 1 && next.ow <= LIM.maxSide && next.oh <= LIM.maxSide)) next = null;   // never size the canvas to 0 or past the cap
    // A view wider than the tile budget is left blank rather than painted in
    // patches: half a picture of a flood is worse than none.
    tooFar = map.getZoom() < MIN_ZOOM || (next !== null && tilesFor(next, meta.dem.tile).length > MAX_TILES);
    if (tooFar) next = null;
    if (!next) {
      if (canvas.width !== 2) { canvas.width = canvas.height = 2; push(false); }     // clear
      win = null;
      return;
    }
    const moved = !win || next.c0 !== win.c0 || next.r0 !== win.r0 || next.ow !== win.ow || next.oh !== win.oh || next.stride !== win.stride;
    win = next;
    const needed = tilesFor(win, meta.dem.tile);
    wanted = new Set(needed.map(t => t.join(",")));
    for (const [tx, ty] of needed) wantTile(tx, ty);
    if (canvas.width !== win.ow || canvas.height !== win.oh) {
      canvas.width = win.ow; canvas.height = win.oh;
      image = ctx.createImageData(win.ow, win.oh);
    }
    paintWindow(source, toCm(level), win, image.data, seaTint(level, tideLow, tideHigh));
    ctx.putImageData(image, 0, 0);
    push(moved);
    if (map.getZoom() >= BUILDING_ZOOM - 0.5) wantBuildings(needed.map(t => t.join(",")).filter(k => bldHave.has(k)));
  }
  function addWater(corners) {
    map.addSource(SRC_WATER, { type: "canvas", canvas, animate: false, coordinates: corners });
    map.addLayer({
      id: SRC_WATER, type: "raster", source: SRC_WATER,
      paint: { "raster-fade-duration": 0, "raster-resampling": "linear" },
    }, map.getLayer("city-building-shadow") ? "city-building-shadow" : undefined);
    return map.getSource(SRC_WATER);
  }
  function push(moved) {
    let src = map.getSource(SRC_WATER);
    if (!src) return;
    if (moved && win) {
      const was = src.tileID?.key;
      src.setCoordinates(win.corners);
      // MapLibre files an image/canvas source under the map tile that centres
      // it, and when new corners change that tile it keeps drawing the old
      // tile with the new geometry: a screen-filling black quad (first seen
      // after enabling at zoom 9 and flying in). A fresh source has no old tiles.
      if (was !== undefined && src.tileID?.key !== was) {
        map.removeLayer(SRC_WATER); map.removeSource(SRC_WATER);
        src = addWater(win.corners);
      }
    }
    // A paused canvas source only re-uploads its texture while "playing".
    src.play();
    map.once("render", () => src.pause());
    map.triggerRepaint();
  }
  let timer = 0;
  function schedule() {
    if (!on || !meta || timer) return;
    timer = setTimeout(() => {
      timer = 0;
      if (!on || !map.getSource(SRC_WATER)) return;
      paintWater();
      if (currentRegion()?.id !== regionId) report();        // crossed into another gauge's stretch of coast
    }, 120);
  }

  // Buildings speak the same language as the ground: blue once the sea has
  // reached them, amber when it is close to doing so, plain otherwise.
  function buildingColor() {
    const margin = ["-", ["get", "w"], level];
    return ["case",
      ["<", margin, 0], ["interpolate", ["linear"], ["-", level, ["get", "lo"]], ...DEPTH_RAMP.flat()],
      ["<", margin, NEAR_FT[0] * M_PER_FT], NEAR_COLORS[0],
      ["<", margin, NEAR_FT[1] * M_PER_FT], NEAR_COLORS[1],
      ["<", margin, NEAR_FT[2] * M_PER_FT], NEAR_COLORS[2],
      DRY_COLOR];
  }

  function currentRegion() {
    const c = map.getCenter();
    return regionAt(meta, c.lng, c.lat);
  }
  // Counts come from the region's table, so they cover the whole stretch of
  // coast, not just the buildings that happen to be loaded.
  function stats() {
    const region = currentRegion();
    const reached = cm => (region ? reachedFromTable(region.reach_cm, region.reach_count, cm) : 0);
    return { level, region, wet: reached(toCm(level)), active: reached(toCm(level + NEAR_FT[2] * M_PER_FT)),
             total: region?.buildings_total ?? meta.buildings.count_total, tooFar, meta };
  }
  function report() {
    const st = stats();
    regionId = st.region?.id ?? null;
    onChange(st);
    return st;
  }

  // Layers live in the style, so every setStyle() wipes them: re-add on demand.
  function ensureLayers() {
    if (!on || !meta) return;
    // isStyleLoaded() is also false while tiles are still arriving, and no
    // further "styledata" follows that — so retry once the map settles.
    if (!map.isStyleLoaded()) { map.once("idle", ensureLayers); return; }
    if (!map.getSource(SRC_BLDG)) {
      shownBuildings = "";
      map.addSource(SRC_BLDG, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({
        id: SRC_BLDG, type: "fill-extrusion", source: SRC_BLDG, minzoom: BUILDING_ZOOM,
        paint: {
          // Slightly taller and wider than the basemap's own copy, so this one wins.
          "fill-extrusion-height": ["+", ["coalesce", ["get", "h"], 9], 0.4],
          "fill-extrusion-color": buildingColor(),
          "fill-extrusion-vertical-gradient": false,
        },
      }, map.getLayer("city-trees") ? "city-trees" : undefined);
    }
    if (!map.getSource(SRC_WATER)) {
      const [w, s, e, n] = meta.bbox;
      addWater(win?.corners ?? [[w, n], [e, n], [e, s], [w, s]]);
      win = null;                // force the new source to take the window's corners
      paintWater();
    }
  }

  function removeLayers() {
    for (const id of [SRC_BLDG, SRC_WATER]) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
    if (popup) popup.remove();
  }

  function refresh() {
    if (!on || !meta) return;
    if (map.getSource(SRC_WATER)) paintWater();
    // Recolouring thousands of extrusions is the costly part. At ordinary tide
    // levels no building is reached or close before or after the change, so skip it.
    const st = report();
    if (map.getLayer(SRC_BLDG) && (st.active > 0 || lastActive !== 0)) {
      map.setPaintProperty(SRC_BLDG, "fill-extrusion-color", buildingColor());
    }
    lastActive = st.active;
  }

  const fmt = m => `${mToFt(m).toFixed(1)} ft (${m.toFixed(2)} m)`;
  map.on("click", SRC_BLDG, e => {
    const p = e.features[0]?.properties; if (!p) return;
    const wet = level > p.w, depth = level - p.lo;
    const sheltered = p.w > p.lo + 0.1;
    popup = popup || new maplibregl.Popup({ closeButton: false, maxWidth: "240px" });
    popup.setLngLat(e.lngLat).setHTML(`
      <div style="font:12px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#222">
        <div style="font-weight:600;margin-bottom:2px">Ground ${fmt(p.lo)} NAVD88</div>
        <div style="color:${wet ? "#1b4f9c" : "#666"}">${wet
          ? `Water ${fmt(depth)} above ground`
          : `Dry — the water needs to rise ${fmt(p.w - level)} to reach it`}</div>
        ${sheltered ? `<div style="color:#888">Sheltered: sea reaches it at ${fmt(p.w)}</div>` : ""}
      </div>`).addTo(map);
  });
  map.on("mouseenter", SRC_BLDG, () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", SRC_BLDG, () => { map.getCanvas().style.cursor = ""; });
  map.on("styledata", ensureLayers);
  map.on("move", schedule);
  map.on("movestart", () => { moving = true; });
  map.on("moveend", () => { moving = false; schedule(); });
  // MapLibre 4.7.1 re-creates its painter after a lost WebGL context but keeps
  // the old GPU buffers and textures, so this module's layers (and the basemap)
  // draw nothing until they are rebuilt. Rebuild ours; the page rebuilds the style.
  map.on("webglcontextrestored", () => {
    if (!on || !meta || broken) return;
    removeLayers(); shownBuildings = ""; win = null;
    ensureLayers();
  });

  return {
    get on() { return on; },
    get level() { return level; },
    get meta() { return meta; },
    get broken() { return broken; },
    async enable() {
      if (broken) throw new Error(`Flood view unavailable: ${broken}`);
      on = true; fails.clear();
      await load();
      await checkDecoder();
      if (broken) { on = false; throw new Error(`Flood view unavailable: ${broken}`); }
      if (!on) return;
      ensureLayers();
      refresh();
    },
    disable() { on = false; lastActive = -1; regionId = null; removeLayers(); },
    setLevel(m) { level = m; refresh(); },
    /** Lowest and highest astronomical tide (m NAVD88), to scale the open-water tint. */
    setTideRange(lowM, highM) { tideLow = lowM; tideHigh = highM; },
    /** The stretch of coast (and its gauge) under the middle of the view, or null. */
    region() { return meta ? currentRegion() : null; },
    /** The same for any point: { lng, lat }. */
    regionFor(p) { return meta ? regionAt(meta, p.lng, p.lat) : null; },
    /** Camera that shows the dataset, for a "take me there" on enable. */
    view() {
      return meta.view ?? { center: [(meta.bbox[0] + meta.bbox[2]) / 2, (meta.bbox[1] + meta.bbox[3]) / 2], zoom: 13.5 };
    },
    contains(lngLat) {
      if (!meta) return false;
      const [w, s, e, n] = meta.bbox;
      return lngLat.lng > w && lngLat.lng < e && lngLat.lat > s && lngLat.lat < n;
    },
  };
}
