// src/core/geo.ts
var R = 63710088e-1;
var toRad = (d) => d * Math.PI / 180;
var toDeg = (r) => r * 180 / Math.PI;
function dist(a, b) {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function bearing(a, b) {
  const \u03C61 = toRad(a[1]);
  const \u03C62 = toRad(b[1]);
  const \u0394\u03BB = toRad(b[0] - a[0]);
  const y = Math.sin(\u0394\u03BB) * Math.cos(\u03C62);
  const x = Math.cos(\u03C61) * Math.sin(\u03C62) - Math.sin(\u03C61) * Math.cos(\u03C62) * Math.cos(\u0394\u03BB);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
function angleDiff(a, b) {
  const d = Math.abs((a - b) % 360 + 360) % 360;
  return d > 180 ? 360 - d : d;
}
function axialDiff(a, b) {
  const d = angleDiff(a, b);
  return d > 90 ? 180 - d : d;
}
var LocalProjection = class {
  constructor(refLat, refLon) {
    this.refLat = refLat;
    this.refLon = refLon;
    this.kx = 111319.49 * Math.cos(toRad(refLat));
  }
  kx;
  ky = 111132.92;
  xy(p) {
    return [(p[0] - this.refLon) * this.kx, (p[1] - this.refLat) * this.ky];
  }
  ll(x, y) {
    return [this.refLon + x / this.kx, this.refLat + y / this.ky];
  }
};
var PROJ = new LocalProjection(45.3, -75.68);
function lineLength(coords) {
  let s = 0;
  for (let i = 1; i < coords.length; i++) s += dist(coords[i - 1], coords[i]);
  return s;
}
function cumulative(coords) {
  const c = [0];
  for (let i = 1; i < coords.length; i++) c.push(c[i - 1] + dist(coords[i - 1], coords[i]));
  return c;
}
function projectXY(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy;
  let t = L2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  const x = a[0] + t * dx;
  const y = a[1] + t * dy;
  return { t, d: Math.hypot(p[0] - x, p[1] - y), x, y };
}
function pointAt(coords, cum, s) {
  if (s <= 0) return coords[0];
  const total = cum[cum.length - 1];
  if (s >= total) return coords[coords.length - 1];
  let i = 1;
  while (i < cum.length && cum[i] < s) i++;
  const seg = cum[i] - cum[i - 1] || 1;
  const t = (s - cum[i - 1]) / seg;
  const a = coords[i - 1];
  const b = coords[i];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
function slice(coords, cum, s0, s1) {
  const out = [pointAt(coords, cum, s0)];
  for (let i = 0; i < coords.length; i++) if (cum[i] > s0 && cum[i] < s1) out.push(coords[i]);
  out.push(pointAt(coords, cum, s1));
  return out;
}
function bearingAt(coords, cum, s) {
  let i = 1;
  while (i < cum.length - 1 && cum[i] < s) i++;
  return bearing(coords[i - 1], coords[i]);
}
var GridIndex = class {
  constructor(size = 40) {
    this.size = size;
  }
  cells = /* @__PURE__ */ new Map();
  key(ix, iy) {
    return ix + ":" + iy;
  }
  insert(minX, minY, maxX, maxY, item) {
    const s = this.size;
    for (let ix = Math.floor(minX / s); ix <= Math.floor(maxX / s); ix++)
      for (let iy = Math.floor(minY / s); iy <= Math.floor(maxY / s); iy++) {
        const k = this.key(ix, iy);
        const arr = this.cells.get(k);
        if (arr) arr.push(item);
        else this.cells.set(k, [item]);
      }
  }
  query(x, y, r) {
    const s = this.size;
    const seen = /* @__PURE__ */ new Set();
    for (let ix = Math.floor((x - r) / s); ix <= Math.floor((x + r) / s); ix++)
      for (let iy = Math.floor((y - r) / s); iy <= Math.floor((y + r) / s); iy++) {
        const arr = this.cells.get(this.key(ix, iy));
        if (arr) for (const it of arr) seen.add(it);
      }
    return [...seen];
  }
};

// src/core/types.ts
var DEFAULT_SETTINGS = {
  toleranceM: 14,
  maxAccuracyM: 25,
  headingCheck: true,
  headingToleranceDeg: 40,
  paceKmh: 5,
  theme: "system",
  mapType: "standard",
  headingUp: false,
  keepAwake: true
};
var BIN_M = 5;
var binsFor = (lengthM) => Math.max(1, Math.ceil(lengthM / BIN_M));

// src/core/osm.ts
var NEIGHBOURHOOD_BBOX = { s: 45.2675, w: -75.7035, n: 45.2925, e: -75.659 };
var HIGHWAYS = "primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service|pedestrian|footway|path|cycleway|steps|track";
var OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
function buildQuery(trunk) {
  const b = NEIGHBOURHOOD_BBOX;
  const pts = [];
  for (let i = 0; i < trunk.length; i += Math.max(1, Math.floor(trunk.length / 60)))
    pts.push(`${trunk[i][1].toFixed(5)},${trunk[i][0].toFixed(5)}`);
  const last = trunk[trunk.length - 1];
  pts.push(`${last[1].toFixed(5)},${last[0].toFixed(5)}`);
  return `[out:json][timeout:120];(way["highway"~"^(${HIGHWAYS})$"](${b.s},${b.w},${b.n},${b.e});way["highway"~"^(${HIGHWAYS})$"](around:60,${pts.join(",")}););out body geom qt;`;
}
function parseNetwork(json, source) {
  const ways = json.elements.filter(
    (e) => e.type === "way" && e.geometry && e.nodes && e.geometry.length === e.nodes.length && e.tags?.footway !== "crossing" && e.tags?.service !== "driveway" && e.tags?.service !== "parking_aisle"
  );
  const use = /* @__PURE__ */ new Map();
  for (const w of ways)
    w.nodes.forEach((n, i) => {
      const inc = i === 0 || i === w.nodes.length - 1 ? 2 : 1;
      use.set(n, (use.get(n) ?? 0) + inc);
    });
  const edges = [];
  for (const w of ways) {
    const tags = w.tags ?? {};
    const hw = tags.highway ?? "road";
    const name = tags.name ?? (hw === "footway" && tags.footway === "sidewalk" ? "Sidewalk" : hw === "footway" || hw === "path" || hw === "cycleway" || hw === "pedestrian" ? "Pathway" : hw === "service" ? "Service road" : "Unnamed");
    let start = 0;
    for (let i = 1; i < w.nodes.length; i++) {
      const isJunction = (use.get(w.nodes[i]) ?? 0) > 1 || i === w.nodes.length - 1;
      if (!isJunction) continue;
      const coords = w.geometry.slice(start, i + 1).map((g) => [g.lon, g.lat]);
      const kind = tags.footway === "sidewalk" ? "sidewalk" : ["footway", "path", "cycleway", "pedestrian", "steps", "track"].includes(hw) ? "path" : "road";
      edges.push({
        id: `${w.id}:${start}-${i}`,
        wayId: w.id,
        name: tags.footway === "sidewalk" && tags.name ? `${tags.name} (sidewalk)` : name,
        highway: hw,
        coords,
        nodeA: w.nodes[start],
        nodeB: w.nodes[i],
        kind
      });
      start = i;
    }
  }
  nameSidewalks(edges);
  return { fetchedAt: (/* @__PURE__ */ new Date()).toISOString(), source, edges };
}
function nameSidewalks(edges) {
  const roads = edges.filter((e) => e.kind === "road" && !/^(Unnamed|Service road)$/.test(e.name));
  const idx = new GridIndex(40);
  roads.forEach((r, k) => {
    for (const c of r.coords) {
      const [x, y] = PROJ.xy(c);
      idx.insert(x, y, x, y, k);
    }
  });
  for (const e of edges) {
    if (e.kind !== "sidewalk" || e.name !== "Sidewalk") continue;
    const mid = e.coords[Math.floor(e.coords.length / 2)];
    const mxy = PROJ.xy(mid);
    let best = null;
    for (const k of idx.query(mxy[0], mxy[1], 35)) {
      const r = roads[k];
      for (let i = 1; i < r.coords.length; i++) {
        const pr = projectXY(mxy, PROJ.xy(r.coords[i - 1]), PROJ.xy(r.coords[i]));
        if (pr.d < 35 && (!best || pr.d < best.d)) {
          const brg = Math.atan2(mxy[0] - pr.x, mxy[1] - pr.y) * 180 / Math.PI;
          best = { d: pr.d, name: r.name, brg: (brg + 360) % 360 };
        }
      }
    }
    if (best) {
      const side = ["north", "east", "south", "west"][Math.round(best.brg / 90) % 4];
      e.name = `${best.name} sidewalk (${side} side)`;
    }
  }
}

// src/core/route.ts
var SAMPLE_M = 4;
var MAX_SNAP_M = 30;
var MAX_ANGLE = 40;
var END_SNAP_M = 12;
var MIN_PIECE_M = 8;
function buildEdgeIndex(net) {
  const geoms = net.edges.map((e) => {
    const cum = cumulative(e.coords);
    return { e, xy: e.coords.map((c) => PROJ.xy(c)), cum, len: cum[cum.length - 1] };
  });
  const index = new GridIndex(40);
  geoms.forEach((g, gi) => {
    for (let i = 1; i < g.xy.length; i++) {
      const a = g.xy[i - 1];
      const b = g.xy[i];
      index.insert(
        Math.min(a[0], b[0]),
        Math.min(a[1], b[1]),
        Math.max(a[0], b[0]),
        Math.max(a[1], b[1]),
        { g: gi, i }
      );
    }
  });
  return { geoms, index };
}
function sampleGuide(coords) {
  const cum = cumulative(coords);
  const total = cum[cum.length - 1];
  const out = [];
  for (let s = 0; s <= total; s += SAMPLE_M) {
    const p = pointAt(coords, cum, s);
    const a = pointAt(coords, cum, Math.max(0, s - 6));
    const b = pointAt(coords, cum, Math.min(total, s + 6));
    out.push({ p, brg: bearing(a, b) });
  }
  return out;
}
function resolveRoute(guides, net) {
  if (!net) return guideOnlyRoute(guides);
  const { geoms, index } = buildEdgeIndex(net);
  const adjacent = (a, b) => {
    const A = geoms[a].e;
    const B = geoms[b].e;
    return A.nodeA === B.nodeA || A.nodeA === B.nodeB || A.nodeB === B.nodeA || A.nodeB === B.nodeB;
  };
  const pieces = /* @__PURE__ */ new Map();
  const unmatched = [];
  for (const g of guides) {
    const samples = sampleGuide(g.coords);
    const hits = samples.map(({ p, brg }) => {
      const xy = PROJ.xy(p);
      const best = /* @__PURE__ */ new Map();
      for (const { g: gi2, i: i2 } of index.query(xy[0], xy[1], MAX_SNAP_M)) {
        const G = geoms[gi2];
        const pr = projectXY(xy, G.xy[i2 - 1], G.xy[i2]);
        if (pr.d > MAX_SNAP_M) continue;
        const eb = bearing(G.e.coords[i2 - 1], G.e.coords[i2]);
        const ax = axialDiff(brg, eb);
        if (ax > MAX_ANGLE) continue;
        const score = pr.d + 0.25 * ax + (G.e.kind === "sidewalk" ? 12 : 0);
        const s = G.cum[i2 - 1] + pr.t * (G.cum[i2] - G.cum[i2 - 1]);
        const prev = best.get(gi2);
        if (!prev || score < prev.score) best.set(gi2, { score, s, d: pr.d });
      }
      const ranked = [...best.entries()].sort((a, b) => a[1].score - b[1].score);
      if (!ranked.length) return null;
      const [gi, h] = ranked[0];
      const second = ranked.find(
        ([gj]) => gj !== gi && !adjacent(gi, gj) && geoms[gj].e.kind !== "sidewalk" && geoms[gj].e.name !== geoms[gi].e.name
      );
      const ambiguous = !!second && second[1].score - h.score < 5;
      return { edge: gi, s: h.s, d: h.d, ambiguous };
    });
    let i = 0;
    while (i < hits.length) {
      const h = hits[i];
      let j = i;
      if (h === null) {
        while (j + 1 < hits.length && hits[j + 1] === null) j++;
        const lenM = (j - i + 1) * SAMPLE_M;
        if (lenM >= 15) {
          const coords = samples.slice(Math.max(0, i - 1), Math.min(samples.length, j + 2)).map((x) => x.p);
          unmatched.push({
            id: `${g.id}-u${i}`,
            name: "Unconfirmed marking",
            kind: "guide",
            coords,
            lengthM: lineLength(coords),
            confidence: "confirm",
            reason: "Red line on the paper map has no matching street or path in OpenStreetMap here",
            side: "unknown"
          });
        }
      } else {
        while (j + 1 < hits.length && hits[j + 1]?.edge === h.edge) j++;
        const run = hits.slice(i, j + 1);
        const G = geoms[h.edge];
        let s0 = Math.min(...run.map((r) => r.s));
        let s1 = Math.max(...run.map((r) => r.s));
        const spanOk = run.length >= 3 || G.len < 15 || s1 - s0 >= MIN_PIECE_M;
        if (spanOk) {
          if (s0 < END_SNAP_M) s0 = 0;
          if (G.len - s1 < END_SNAP_M) s1 = G.len;
          const amb = run.filter((r) => r.ambiguous).length / run.length;
          const list = pieces.get(h.edge) ?? [];
          list.push({ s0, s1, amb, conf: g.confidence });
          pieces.set(h.edge, list);
        }
      }
      i = j + 1;
    }
  }
  const segments = [];
  for (const [gi, list] of pieces) {
    const G = geoms[gi];
    list.sort((a, b) => a.s0 - b.s0);
    const merged = [];
    for (const p of list) {
      const last = merged[merged.length - 1];
      if (last && p.s0 <= last.s1 + 10) {
        last.s1 = Math.max(last.s1, p.s1);
        last.amb = Math.max(last.amb, p.amb);
        if (p.conf === "confirm") last.conf = "confirm";
      } else merged.push({ ...p });
    }
    merged.forEach((m, k) => {
      if (m.s1 - m.s0 < MIN_PIECE_M) return;
      const coords = slice(G.e.coords, G.cum, m.s0, m.s1);
      const partial = m.s0 > 0.5 || G.len - m.s1 > 0.5;
      const reasons = [];
      if (m.conf === "confirm") reasons.push("Small or unclear marking on the paper map");
      if (m.amb > 0.3) reasons.push("A parallel street or sidewalk is close by; check the right one is assigned");
      segments.push({
        id: `${G.e.id}#${k}`,
        name: G.e.name + (partial ? " (part)" : ""),
        kind: "osm",
        edgeId: G.e.id,
        highway: G.e.highway,
        coords,
        lengthM: lineLength(coords),
        confidence: reasons.length ? "confirm" : "traced",
        reason: reasons.join(". ") || void 0,
        side: "unknown"
      });
    });
  }
  return {
    version: 1,
    builtAt: (/* @__PURE__ */ new Date()).toISOString(),
    networkSource: net.source,
    segments: [...segments, ...unmatched]
  };
}
function guideOnlyRoute(guides) {
  return {
    version: 1,
    builtAt: (/* @__PURE__ */ new Date()).toISOString(),
    networkSource: "photo-trace",
    segments: guides.map((g) => ({
      id: g.id,
      name: "Traced route",
      kind: "guide",
      coords: g.coords,
      lengthM: lineLength(g.coords),
      confidence: g.confidence === "confirm" ? "confirm" : "traced",
      reason: g.confidence === "confirm" ? "Small or unclear marking on the paper map" : "Not yet snapped to OpenStreetMap streets (download street data to snap)",
      side: "unknown"
    }))
  };
}
var totalLengthM = (r) => r.segments.reduce((s, x) => s + x.lengthM, 0);

// src/core/matcher.ts
function emptyProgress(route) {
  const m = /* @__PURE__ */ new Map();
  for (const s of route.segments) m.set(s.id, new Uint8Array(binsFor(s.lengthM)));
  return m;
}
function serializeProgress(p) {
  const o = {};
  for (const [k, v] of p) o[k] = Array.from(v).join("");
  return o;
}
function deserializeProgress(route, o) {
  const p = emptyProgress(route);
  if (!o) return p;
  for (const [k, arr] of p) {
    const s = o[k];
    if (!s) continue;
    for (let i = 0; i < arr.length && i < s.length; i++) arr[i] = s.charCodeAt(i) === 49 ? 1 : 0;
  }
  return p;
}
function segmentDoneM(seg, bins) {
  if (!bins) return 0;
  let n = 0;
  for (let i = 0; i < bins.length; i++) n += bins[i];
  return Math.min(seg.lengthM, n / bins.length * seg.lengthM);
}
function totals(route, p) {
  let total = 0;
  let done = 0;
  for (const s of route.segments) {
    total += s.lengthM;
    done += segmentDoneM(s, p.get(s.id));
  }
  return { totalM: total, doneM: done, remainingM: Math.max(0, total - done) };
}
function splitByStatus(route, p) {
  const done = [];
  const todo = [];
  for (const seg of route.segments) {
    const bins = p.get(seg.id);
    const cum = cumulative(seg.coords);
    const L = cum[cum.length - 1];
    if (!bins) {
      todo.push({ seg, coords: seg.coords });
      continue;
    }
    let start = 0;
    for (let i = 1; i <= bins.length; i++) {
      if (i === bins.length || bins[i] !== bins[start]) {
        const s0 = Math.min(L, start * BIN_M);
        const s1 = Math.min(L, i * BIN_M);
        if (s1 - s0 > 0.2) (bins[start] ? done : todo).push({ seg, coords: slice(seg.coords, cum, s0, s1) });
        start = i;
      }
    }
  }
  return { done, todo };
}
var Matcher = class {
  constructor(route) {
    this.route = route;
    this.geoms = route.segments.map((seg) => {
      const cum = cumulative(seg.coords);
      return { seg, xy: seg.coords.map((c) => PROJ.xy(c)), cum, len: cum[cum.length - 1] };
    });
    this.geoms.forEach((g, gi) => {
      for (let i = 1; i < g.xy.length; i++) {
        const a = g.xy[i - 1];
        const b = g.xy[i];
        this.index.insert(
          Math.min(a[0], b[0]),
          Math.min(a[1], b[1]),
          Math.max(a[0], b[0]),
          Math.max(a[1], b[1]),
          { g: gi, i }
        );
      }
    });
  }
  geoms;
  index = new GridIndex(40);
  last = null;
  lastPos = null;
  reset() {
    this.last = null;
    this.lastPos = null;
  }
  connected(a, b) {
    const A = this.geoms[a].seg.coords;
    const B = this.geoms[b].seg.coords;
    const ends = [A[0], A[A.length - 1]];
    const ends2 = [B[0], B[B.length - 1]];
    return ends.some((x) => ends2.some((y) => dist(x, y) < 8));
  }
  /** Feed one GPS fix. Marks bins in `progress` and returns what changed. */
  process(fix, settings, progress) {
    if (!(fix.accuracy <= settings.maxAccuracyM)) return { status: "ignored-accuracy" };
    const p = [fix.lon, fix.lat];
    let moveBrg = null;
    if (this.lastPos && dist(this.lastPos.p, p) >= 4 && fix.timestamp - this.lastPos.t < 6e4) {
      moveBrg = bearing(this.lastPos.p, p);
    } else if (fix.speed != null && fix.speed > 0.7 && fix.heading != null && fix.heading >= 0) {
      moveBrg = fix.heading;
    }
    if (!this.lastPos || dist(this.lastPos.p, p) >= 4 || fix.timestamp - this.lastPos.t > 6e4)
      this.lastPos = { p, t: fix.timestamp };
    if (settings.headingCheck && moveBrg == null) return { status: "no-direction" };
    const tol = Math.max(6, Math.min(30, settings.toleranceM + 0.3 * fix.accuracy));
    const xy = PROJ.xy(p);
    const cands = /* @__PURE__ */ new Map();
    for (const { g: g2, i } of this.index.query(xy[0], xy[1], tol)) {
      const G2 = this.geoms[g2];
      const pr = projectXY(xy, G2.xy[i - 1], G2.xy[i]);
      if (pr.d > tol) continue;
      if (settings.headingCheck && moveBrg != null) {
        const sb = bearing(G2.seg.coords[i - 1], G2.seg.coords[i]);
        if (axialDiff(moveBrg, sb) > settings.headingToleranceDeg) continue;
      }
      const s = G2.cum[i - 1] + pr.t * (G2.cum[i] - G2.cum[i - 1]);
      const continuity = this.last && this.last.g === g2 ? 4 : 0;
      const score = pr.d - continuity;
      const prev = cands.get(g2);
      if (!prev || score < prev.score) cands.set(g2, { d: pr.d, s, score });
    }
    if (!cands.size) {
      if (this.last && fix.timestamp - this.last.t > 2e4) this.last = null;
      return { status: "off-route" };
    }
    const ranked = [...cands.entries()].sort((a2, b2) => a2[1].score - b2[1].score);
    const [g, best] = ranked[0];
    const rival = ranked.find(([h, c]) => h !== g && !this.connected(g, h) && c.d - best.d < 2.5);
    const continuing = this.last && this.last.g === g;
    if (rival && !continuing) return { status: "ambiguous" };
    const G = this.geoms[g];
    let a = best.s - 4;
    let b = best.s + 4;
    if (this.last && this.last.g === g && Math.abs(best.s - this.last.s) < 80 && fix.timestamp - this.last.t < 9e4) {
      a = Math.min(a, this.last.s);
      b = Math.max(b, this.last.s);
    }
    if (a < 6) a = 0;
    if (G.len - b < 6) b = G.len;
    this.last = { g, s: best.s, t: fix.timestamp };
    const bins = progress.get(G.seg.id);
    if (!bins) return { status: "matched", segId: G.seg.id };
    const changed = [];
    const i0 = Math.max(0, Math.floor(a / BIN_M));
    const i1 = Math.min(bins.length - 1, Math.floor(Math.max(0, b - 0.01) / BIN_M));
    for (let i = i0; i <= i1; i++)
      if (!bins[i]) {
        bins[i] = 1;
        changed.push(i);
      }
    return {
      status: "matched",
      segId: G.seg.id,
      group: changed.length ? { at: fix.timestamp, segId: G.seg.id, bins: changed, manual: false } : void 0
    };
  }
  /** Closest unfinished bin to a position. */
  nearestUnfinished(p, progress) {
    let best = null;
    const xy = PROJ.xy(p);
    for (const G of this.geoms) {
      const bins = progress.get(G.seg.id);
      if (!bins) continue;
      for (let i = 0; i < bins.length; i++) {
        if (bins[i]) continue;
        const s = Math.min(G.len, i * BIN_M + BIN_M / 2);
        const q = pointAt(G.seg.coords, G.cum, s);
        const qx = PROJ.xy(q);
        const d = Math.hypot(qx[0] - xy[0], qx[1] - xy[1]);
        if (!best || d < best.distanceM) best = { segId: G.seg.id, name: G.seg.name, point: q, distanceM: d };
        i += 3;
      }
    }
    return best;
  }
  /** Distance along a segment of a point (for manual "mark near here"). */
  locateOn(segId, p) {
    const G = this.geoms.find((g) => g.seg.id === segId);
    if (!G) return null;
    const xy = PROJ.xy(p);
    let best = { d: Infinity, s: 0 };
    for (let i = 1; i < G.xy.length; i++) {
      const pr = projectXY(xy, G.xy[i - 1], G.xy[i]);
      if (pr.d < best.d) best = { d: pr.d, s: G.cum[i - 1] + pr.t * (G.cum[i] - G.cum[i - 1]) };
    }
    return best.s;
  }
};
function manualMark(progress, seg, value, s0 = 0, s1 = seg.lengthM) {
  const bins = progress.get(seg.id);
  if (!bins) return;
  const changed = [];
  const i0 = Math.max(0, Math.floor(s0 / BIN_M));
  const i1 = Math.min(bins.length - 1, Math.floor(Math.max(0, s1 - 0.01) / BIN_M));
  for (let i = i0; i <= i1; i++)
    if (bins[i] !== value) {
      bins[i] = value;
      changed.push(i);
    }
  return changed.length ? { at: Date.now(), segId: seg.id, bins: changed, manual: true, undo: value === 0 } : void 0;
}
function revertGroup(progress, g) {
  const bins = progress.get(g.segId);
  if (!bins) return;
  for (const i of g.bins) bins[i] = g.undo ? 1 : 0;
}

// src/core/remap.ts
function remapProgress(oldRoute, oldP, newRoute, radiusM = 7) {
  const idx = new GridIndex(20);
  for (const seg of oldRoute.segments) {
    const bins = oldP.get(seg.id);
    if (!bins) continue;
    const cum = cumulative(seg.coords);
    for (let i = 0; i < bins.length; i++) {
      if (!bins[i]) continue;
      const xy = PROJ.xy(pointAt(seg.coords, cum, Math.min(cum[cum.length - 1], i * BIN_M + BIN_M / 2)));
      idx.insert(xy[0], xy[1], xy[0], xy[1], xy);
    }
  }
  const out = emptyProgress(newRoute);
  for (const seg of newRoute.segments) {
    const bins = out.get(seg.id);
    const cum = cumulative(seg.coords);
    for (let i = 0; i < bins.length; i++) {
      const [x, y] = PROJ.xy(pointAt(seg.coords, cum, Math.min(cum[cum.length - 1], i * BIN_M + BIN_M / 2)));
      if (idx.query(x, y, radiusM).some(([a, b]) => Math.hypot(a - x, b - y) <= radiusM)) bins[i] = 1;
    }
  }
  return out;
}
export {
  BIN_M,
  DEFAULT_SETTINGS,
  GridIndex,
  LocalProjection,
  Matcher,
  NEIGHBOURHOOD_BBOX,
  OVERPASS_ENDPOINTS,
  PROJ,
  angleDiff,
  axialDiff,
  bearing,
  bearingAt,
  binsFor,
  buildQuery,
  cumulative,
  deserializeProgress,
  dist,
  emptyProgress,
  guideOnlyRoute,
  lineLength,
  manualMark,
  parseNetwork,
  pointAt,
  projectXY,
  remapProgress,
  resolveRoute,
  revertGroup,
  segmentDoneM,
  serializeProgress,
  slice,
  splitByStatus,
  totalLengthM,
  totals
};
