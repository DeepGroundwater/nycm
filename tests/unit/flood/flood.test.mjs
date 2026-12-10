import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeGrid, isWet, classify, paintWindow, singleTile, tilesFor, reachedFromTable, regionAt, gridWindow, seaTint,
         countReached, toCm, ftToM, mToFt,
         deviceLimits, tilesToEvict, tilesWithinFeatureCap, retryDelay, isOpaque, firstDifference, LIMITS_PHONE, LIMITS_DESKTOP,
         SEA, DRY, NEAR_1, NEAR_2, NEAR_3, WET, WATER } from "../../../js/flood.js";

const DEM = { offset_m: 20, scale: 100, sill_step_m: 0.02 };

// Mirror of encode_grid() in pipelines/flood_elevation.py, for one cell.
function encode(elev, fill, sea = false) {
  if (sea) return [0, 0, 0, 255];
  const q = Math.min(65535, Math.max(1, Math.round((elev + 20) * 100)));
  const sill = Math.min(255, Math.max(0, Math.round((fill - elev) / 0.02)));
  return [q >> 8, q & 255, sill, 255];
}
const grid = cells => decodeGrid(Uint8ClampedArray.from(cells.flat()), DEM);
// A whole-grid window over a single row of cells, held as one tile.
const rowWindow = n => ({ c0: 0, r0: 0, ow: n, oh: 1, stride: 1, width: n, height: 1 });
const one = (g, n) => singleTile(g, n);

test("decode recovers ground exactly, in centimetres", () => {
  for (const e of [-19.99, -0.62, 0, 0.5, 1.23, 2.38, 9.99, 41.83, 300]) {
    const { elev } = grid([encode(e, e)]);
    assert.equal(elev[0], Math.round(e * 100), `${e}`);
  }
});

test("sea decodes to the SEA marker and is never wet", () => {
  const { elev, reach } = grid([encode(0, 0, true)]);
  assert.equal(elev[0], SEA); assert.equal(reach[0], SEA);
  assert.equal(isWet(reach[0], 10000), false);
  assert.equal(classify(reach[0], 10000), WATER);
});

test("reach is never below ground", () => {
  for (const [e, f] of [[1, 1], [1, 1.37], [2.5, 7.6], [0.5, 40]]) {
    const { elev, reach } = grid([encode(e, f)]);
    assert.ok(reach[0] >= elev[0]);
  }
});

test("open ground floods as soon as the water tops it; a hollow waits for its sill", () => {
  // beach at 1 m (open), hollow at 1 m behind a 3 m wall
  const { elev, reach } = grid([encode(1, 1), encode(1, 3)]);
  assert.equal(isWet(reach[0], toCm(1.5)), true);
  assert.equal(isWet(reach[1], toCm(1.5)), false);
  assert.equal(isWet(reach[1], toCm(3.1)), true);
  assert.equal(elev[1], 100);
});

test("wet is strict: water exactly at the threshold is dry", () => {
  const { reach } = grid([encode(2, 2)]);
  assert.equal(isWet(reach[0], reach[0]), false);
  assert.equal(isWet(reach[0], reach[0] + 1), true);
});

test("nearly-under bands are a half, one and one-and-a-half feet of margin", () => {
  const level = toCm(1.0);
  const kind = marginFt => classify(level + Math.round(marginFt * 30.48), level);
  assert.equal(classify(level - 1, level), WET);
  assert.equal(kind(0), NEAR_1);          // water exactly at the edge: not yet wet, but closest band
  assert.equal(kind(0.25), NEAR_1);
  assert.equal(kind(0.75), NEAR_2);
  assert.equal(kind(1.25), NEAR_3);
  assert.equal(kind(1.75), DRY);
});

test("a low yard behind a bulkhead is flagged by the bulkhead, not by its own height", () => {
  // yard at 0.5 m, protected until the water reaches 2.0 m
  const { reach } = grid([encode(0.5, 2.0)]);
  assert.equal(classify(reach[0], toCm(0.6)), DRY);      // 1.4 m (4.6 ft) of protection left
  assert.equal(classify(reach[0], toCm(1.65)), NEAR_3);  // 0.35 m (1.1 ft) left
  assert.equal(classify(reach[0], toCm(1.9)), NEAR_1);   // 0.1 m (4 in) left
  assert.equal(classify(reach[0], toCm(2.1)), WET);
});

test("as the water rises a cell only moves toward wet, never back", () => {
  const order = { [DRY]: 0, [NEAR_3]: 1, [NEAR_2]: 2, [NEAR_1]: 3, [WET]: 4 };
  const { reach } = grid([encode(1.2, 1.2), encode(0.8, 2.6), encode(3.9, 3.9)]);
  for (let i = 0; i < reach.length; i++) {
    let prev = -1;
    for (let cm = -300; cm <= 600; cm += 3) {
      const k = order[classify(reach[i], cm)];
      assert.ok(k >= prev, `cell ${i} went backwards at ${cm} cm`);
      prev = k;
    }
    assert.equal(prev, 4);
  }
});

test("paintWindow: wet count is monotone, painted depth is positive, dry cells are cleared", () => {
  const cells = [];
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 400; i++) { const e = 0.5 + rnd() * 5; cells.push(encode(e, e + (rnd() < 0.3 ? rnd() * 3 : 0))); }
  const g = grid(cells), out = new Uint8ClampedArray(cells.length * 4);
  let prev = -1;
  for (let level = 0; level <= 9; level += 0.25) {
    const wet = paintWindow(one(g, cells.length), toCm(level), rowWindow(cells.length), out);
    assert.ok(wet >= prev, `count fell at ${level}`);
    prev = wet;
    for (let i = 0; i < cells.length; i++) {
      const k = classify(g.reach[i], toCm(level));
      assert.equal(out[i * 4 + 3] > 0, k !== DRY);
      if (k === WET) assert.ok(toCm(level) - g.elev[i] > 0);
    }
  }
  assert.equal(prev, cells.length);   // everything is under water by 9 m
});

test("paintWindow tints open water only when asked, and more at a higher tide", () => {
  const g = grid([encode(0, 0, true)]), out = new Uint8ClampedArray(4);
  paintWindow(one(g, 1), 0, rowWindow(1), out);
  assert.equal(out[3], 0);
  paintWindow(one(g, 1), 0, rowWindow(1), out, 40);
  assert.equal(out[3], 40);
  assert.ok(seaTint(1.0, -1, 1) > seaTint(-1.0, -1, 1));
  assert.ok(seaTint(3.0, -1, 1) > seaTint(1.0, -1, 1));       // surge reads stronger than any tide
});

test("paintWindow with a stride samples every nth cell", () => {
  const g = grid([encode(1, 1), encode(9, 9), encode(1, 1), encode(9, 9)]), out = new Uint8ClampedArray(2 * 4);
  const wet = paintWindow(one(g, 4), toCm(2), { c0: 0, r0: 0, ow: 2, oh: 1, stride: 2, width: 4, height: 1 }, out);
  assert.equal(wet, 2);                 // cells 0 and 2; the 9 m cells are skipped
});

test("paintWindow stitches tiles together and leaves a missing tile clear", () => {
  // A 4 x 2 grid cut into two 2 x 2 tiles; the right-hand tile has not loaded.
  const left = grid([encode(1, 1), encode(1, 1), encode(1, 1), encode(9, 9)]);
  const right = grid([encode(1, 1), encode(1, 1), encode(1, 1), encode(1, 1)]);
  const w = { c0: 0, r0: 0, ow: 4, oh: 2, stride: 1, width: 4, height: 2 }, out = new Uint8ClampedArray(8 * 4);
  const both = { tile: 2, get: (tx, ty) => (ty === 0 ? [left, right][tx] ?? null : null) };
  assert.equal(paintWindow(both, toCm(2), w, out), 7);
  assert.equal(out[(1 * 4 + 1) * 4 + 3], 0);                 // the 9 m cell, bottom-right of the left tile
  const leftOnly = { tile: 2, get: (tx, ty) => (tx === 0 && ty === 0 ? left : null) };
  assert.equal(paintWindow(leftOnly, toCm(2), w, out), 3);
  for (const ox of [2, 3]) for (const oy of [0, 1]) assert.equal(out[(oy * 4 + ox) * 4 + 3], 0);
});

test("tilesFor lists every tile a window touches, nearest the middle first", () => {
  const w = { c0: 900, r0: 100, ow: 1300, oh: 400, stride: 1, width: 7600, height: 9500 };
  const tiles = tilesFor(w, 1024);
  assert.deepEqual(tiles.map(t => t.join(",")).sort(), ["0,0", "1,0", "2,0"]);
  assert.deepEqual(tiles[0], [1, 0]);
  // a stride widens what the window covers
  assert.equal(tilesFor({ ...w, stride: 4 }, 1024).length, 12);
});

test("reachedFromTable counts thresholds strictly below the level", () => {
  const cm = [120, 150, 151, 300], count = [2, 5, 9, 10];
  assert.equal(reachedFromTable(cm, count, 100), 0);
  assert.equal(reachedFromTable(cm, count, 120), 0);         // water exactly at the threshold: not reached
  assert.equal(reachedFromTable(cm, count, 121), 2);
  assert.equal(reachedFromTable(cm, count, 151), 5);
  assert.equal(reachedFromTable(cm, count, 9999), 10);
  assert.equal(reachedFromTable([], [], 500), 0);
});

test("regionAt gives the region of the nearest gauge, and nothing outside the dataset", () => {
  const meta = { bbox: [-74.27, 40.49, -73.42, 40.92], regions: [
    { id: "HOGN6", at: [-73.6561, 40.6089] }, { id: "KPTN6", at: [-73.7657, 40.8113] }, { id: "BATN6", at: [-74.0142, 40.7006] } ] };
  assert.equal(regionAt(meta, -73.63, 40.63).id, "HOGN6");       // Oceanside
  assert.equal(regionAt(meta, -73.70, 40.83).id, "KPTN6");       // Port Washington
  assert.equal(regionAt(meta, -74.00, 40.71).id, "BATN6");       // Lower Manhattan
  assert.equal(regionAt(meta, -75.0, 40.7), null);
  assert.equal(regionAt({ bbox: meta.bbox, regions: [] }, -74.0, 40.7), null);
});

const META = { bbox: [-73.745, 40.573, -73.572, 40.66], dem: { width: 3655, height: 2421 } };

test("gridWindow: a view over the whole grid covers it, with a stride that respects the cap", () => {
  const w = gridWindow(META, { west: -74, south: 40.5, east: -73.4, north: 40.7 }, 2048);
  assert.deepEqual([w.c0, w.r0, w.stride], [0, 0, 2]);
  assert.ok(w.ow <= 2048 && w.oh <= 2048);
  assert.ok(w.ow * w.stride >= 3655 && w.oh * w.stride >= 2421);
});

test("gridWindow: a close view gets full resolution and corners that enclose it", () => {
  const view = { west: -73.645, south: 40.622, east: -73.63, north: 40.632 };
  const w = gridWindow(META, view, 2048);
  assert.equal(w.stride, 1);
  const [[west, north], [east], [, south]] = [w.corners[0], w.corners[1], w.corners[2]];
  assert.ok(west <= view.west && east >= view.east && north >= view.north && south <= view.south);
  // one cell is ~4 m: the window should not overshoot the view by more than a cell or two
  assert.ok(view.west - west < 0.0001 && north - view.north < 0.0001);
});

test("gridWindow: corners land on the grid's own cell boundaries", () => {
  const w = gridWindow(META, { west: -73.7, south: 40.6, east: -73.6, north: 40.65 });
  const [bw, , be] = META.bbox;
  assert.ok(Math.abs(w.corners[0][0] - (bw + w.c0 / 3655 * (be - bw))) < 1e-12);
});

test("gridWindow: a view that misses the grid returns null", () => {
  assert.equal(gridWindow(META, { west: -74.2, south: 40.7, east: -74.0, north: 40.8 }), null);
});

test("countReached uses each building's threshold, strictly", () => {
  const w = Float32Array.from([1.5, 2.0, 2.0, 6.2]);
  assert.equal(countReached(w, 1.5), 0);
  assert.equal(countReached(w, 2.0), 1);
  assert.equal(countReached(w, 2.01), 3);
  assert.equal(countReached(w, 10), 4);
});

test("feet/metre conversion round-trips", () => {
  assert.ok(Math.abs(ftToM(1) - 0.3048) < 1e-12);
  for (const ft of [0, 0.25, 6.5, 14]) assert.ok(Math.abs(mToFt(ftToM(ft)) - ft) < 1e-9);
});

// ---- Device limits, cache rules, retry, decode checks ----

test("phones get the small budget, desktops and tablets the large one", () => {
  const phone = deviceLimits({ coarse: true, shortSide: 390 });
  assert.equal(phone.constrained, true);
  assert.equal(phone.maxTiles, 12); assert.equal(phone.maxSide, 1024);
  assert.ok(phone.maxBldTiles < LIMITS_DESKTOP.maxBldTiles && phone.maxBldFeatures < LIMITS_DESKTOP.maxBldFeatures);
  assert.equal(deviceLimits({ coarse: false, shortSide: 800 }).maxTiles, 30);       // laptop
  assert.equal(deviceLimits({ coarse: true, shortSide: 820 }).constrained, false);  // tablet
  assert.equal(deviceLimits().constrained, false);                                  // nothing known: desktop
});

test("low device memory alone constrains, high memory alone does not", () => {
  assert.equal(deviceLimits({ memoryGB: 2, shortSide: 1080 }).constrained, true);
  assert.equal(deviceLimits({ memoryGB: 8, coarse: true, shortSide: 390 }).constrained, true);   // still a phone
  assert.equal(deviceLimits({ memoryGB: 8, shortSide: 1080 }).constrained, false);
});

test("the phone window is capped and the tile budget follows it", () => {
  const meta = { bbox: [-74.27, 40.49, -73.42, 40.92], dem: { width: 17933, height: 11967, tile: 1024 } };
  const view = { west: -73.75, south: 40.55, east: -73.5, north: 40.75 };       // a wide view
  const wide = gridWindow(meta, view, LIMITS_PHONE.maxSide);
  assert.ok(wide.ow <= 1024 && wide.oh <= 1024);
  const tiles = tilesFor(wide, 1024).length;
  assert.ok(tiles > LIMITS_PHONE.maxTiles, "too far for a phone");               // would be painted on a laptop
  assert.ok(tilesFor(gridWindow(meta, view, 2048), 1024).length > LIMITS_PHONE.maxTiles);
});

test("eviction keeps the cap, oldest first, and spares tiles the view needs", () => {
  const keys = ["a", "b", "c", "d", "e"];                    // a is least recently used
  const all = () => true;
  assert.deepEqual(tilesToEvict(keys, all, 3), ["a", "b"]);
  assert.deepEqual(tilesToEvict(keys, all, 5), []);
  assert.deepEqual(tilesToEvict(keys, all, 3, new Set(["a", "b"])), ["c", "d"]);      // a and b are on screen
  assert.deepEqual(tilesToEvict(keys, all, 0, new Set(keys)), []);                    // never drops what the view needs
});

test("eviction cannot drop a tile that is still loading", () => {
  const loading = new Set(["a", "c"]);
  assert.deepEqual(tilesToEvict(["a", "b", "c", "d"], k => !loading.has(k), 2), ["b", "d"]);
  assert.deepEqual(tilesToEvict(["a", "b"], k => false, 0), []);
});

test("building tiles are taken nearest first until the feature cap, at least one", () => {
  assert.equal(tilesWithinFeatureCap([100, 100, 100], 250), 2);
  assert.equal(tilesWithinFeatureCap([100, 100, 100], 1000), 3);
  assert.equal(tilesWithinFeatureCap([5000, 10], 100), 1);   // one oversized tile still shows
  assert.equal(tilesWithinFeatureCap([], 100), 0);
});

test("retries back off and then stop", () => {
  assert.equal(retryDelay(1), 1500);
  assert.equal(retryDelay(2), 3000);
  assert.equal(retryDelay(3), null);
  assert.equal(retryDelay(1, { max: 1 }), null);
});

test("an opaque RGBA buffer passes and any transparency fails", () => {
  assert.equal(isOpaque(Uint8ClampedArray.from([1, 2, 3, 255, 4, 5, 6, 255])), true);
  assert.equal(isOpaque(Uint8ClampedArray.from([1, 2, 3, 255, 4, 5, 6, 254])), false);
  assert.equal(isOpaque(new Uint8ClampedArray(0)), true);
});

test("firstDifference locates a changed byte and notices a length mismatch", () => {
  const a = Uint8ClampedArray.from([1, 2, 3, 4]);
  assert.equal(firstDifference(a, Uint8ClampedArray.from([1, 2, 3, 4])), -1);
  assert.equal(firstDifference(a, Uint8ClampedArray.from([1, 2, 4, 4])), 2);
  assert.notEqual(firstDifference(a, Uint8ClampedArray.from([1, 2, 3])), -1);
});
