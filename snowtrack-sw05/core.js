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
function buildQuery(trunk, bbox = NEIGHBOURHOOD_BBOX) {
  const b = bbox;
  let around = "";
  if (trunk.length) {
    const pts = [];
    for (let i = 0; i < trunk.length; i += Math.max(1, Math.floor(trunk.length / 60)))
      pts.push(`${trunk[i][1].toFixed(5)},${trunk[i][0].toFixed(5)}`);
    const last = trunk[trunk.length - 1];
    pts.push(`${last[1].toFixed(5)},${last[0].toFixed(5)}`);
    around = `way["highway"~"^(${HIGHWAYS})$"](around:60,${pts.join(",")});`;
  }
  return `[out:json][timeout:120];(way["highway"~"^(${HIGHWAYS})$"](${b.s},${b.w},${b.n},${b.e});${around});out body geom qt;`;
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
var cumCache = /* @__PURE__ */ new WeakMap();
var cumOf = (c) => {
  let v = cumCache.get(c);
  if (!v) cumCache.set(c, v = cumulative(c));
  return v;
};
function splitByStatus(route, p) {
  const done = [];
  const todo = [];
  for (const seg of route.segments) {
    const bins = p.get(seg.id);
    const cum = cumOf(seg.coords);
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
var NODE_SNAP_M = 10;
var WINDOW_MS = 45e3;
var MAX_GAP_MS = 18e4;
var JUMP_SPEED = 20;
var STOP_KEEPALIVE_M = 12;
var brgXY = (a, b) => (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360;
var Matcher = class {
  constructor(route) {
    this.route = route;
    this.geoms = route.segments.map((seg) => {
      const cum = cumOf(seg.coords);
      return { seg, xy: seg.coords.map((c) => PROJ.xy(c)), cum, len: cum[cum.length - 1], n0: -1, n1: -1 };
    });
    const nodes = [];
    const nodeIdx = new GridIndex(20);
    const nodeFor = (p) => {
      for (const k of nodeIdx.query(p[0], p[1], NODE_SNAP_M))
        if (Math.hypot(nodes[k][0] - p[0], nodes[k][1] - p[1]) <= NODE_SNAP_M) return k;
      nodes.push(p);
      nodeIdx.insert(p[0], p[1], p[0], p[1], nodes.length - 1);
      return nodes.length - 1;
    };
    this.geoms.forEach((g, gi) => {
      g.n0 = nodeFor(g.xy[0]);
      g.n1 = nodeFor(g.xy[g.xy.length - 1]);
      for (let i = 1; i < g.xy.length; i++) {
        const a = g.xy[i - 1];
        const b = g.xy[i];
        this.index.insert(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), { g: gi, i });
      }
    });
    this.adj = nodes.map(() => []);
    this.geoms.forEach((g, gi) => {
      this.adj[g.n0].push({ g: gi, to: g.n1, len: g.len });
      this.adj[g.n1].push({ g: gi, to: g.n0, len: g.len });
    });
  }
  geoms;
  index = new GridIndex(40);
  adj = [];
  win = [];
  anchor = null;
  lastGood = null;
  pendingJump = [];
  switchVotes = { g: -1, n: 0 };
  lastDirection = null;
  stats = { fixes: 0, marked: 0, jumps: 0 };
  reset() {
    this.anchor = null;
    this.win = [];
    this.lastGood = null;
    this.pendingJump = [];
    this.switchVotes = { g: -1, n: 0 };
    this.lastDirection = null;
  }
  connected(a, b) {
    const A = this.geoms[a], B = this.geoms[b];
    return A.n0 === B.n0 || A.n0 === B.n1 || A.n1 === B.n0 || A.n1 === B.n1;
  }
  /** Robust direction of travel. Uses the most recent earlier fix far enough back for the GPS error
   *  (>= 8 m and >= 1.2 x accuracy), and, when available, a longer baseline (>= 16 m) to confirm it.
   *  If the two disagree by more than 30 degrees (turning, or noise), the direction is "unknown". */
  direction(xy, fix) {
    let short = null;
    let long = null;
    for (let i = this.win.length - 1; i >= 0; i--) {
      const w = this.win[i];
      if (fix.timestamp - w.t > WINDOW_MS) break;
      const need = Math.max(8, 1.2 * Math.max(fix.accuracy, w.acc));
      const d = Math.hypot(xy[0] - w.xy[0], xy[1] - w.xy[1]);
      if (short == null && d >= need) short = brgXY(w.xy, xy);
      if (d >= 2 * need) {
        long = brgXY(w.xy, xy);
        break;
      }
      if (short != null && fix.timestamp - w.t > 2e4) break;
    }
    if (short != null && long != null) {
      const diff = Math.abs((short - long + 540) % 360 - 180);
      if (diff > 30) return null;
      const r = Math.PI / 180;
      return (Math.atan2(Math.sin(short * r) + Math.sin(long * r), Math.cos(short * r) + Math.cos(long * r)) / r + 360) % 360;
    }
    if (short != null) return short;
    if (fix.speed != null && fix.speed >= 1 && fix.heading != null && fix.heading >= 0 && fix.accuracy <= 15) return fix.heading;
    return null;
  }
  /** Shortest route-graph path from (ga, sa) to (gb, sb), as spans on each piece. */
  path(ga, sa, gb, sb, limit) {
    if (ga === gb) return Math.abs(sb - sa) <= limit ? [{ g: ga, s0: sa, s1: sb }] : null;
    const A = this.geoms[ga], B = this.geoms[gb];
    const best = /* @__PURE__ */ new Map();
    const prev = /* @__PURE__ */ new Map();
    const open = [];
    const push = (n2, d, p2) => {
      if (d > limit || (best.get(n2) ?? Infinity) <= d) return;
      best.set(n2, d);
      prev.set(n2, p2);
      open.push([d, n2]);
    };
    push(A.n0, sa, null);
    push(A.n1, A.len - sa, null);
    const target = /* @__PURE__ */ new Map([[B.n0, sb], [B.n1, B.len - sb]]);
    let found = null;
    while (open.length) {
      let k = 0;
      for (let i = 1; i < open.length; i++) if (open[i][0] < open[k][0]) k = i;
      const [d, n2] = open.splice(k, 1)[0];
      if (d > (best.get(n2) ?? Infinity)) continue;
      if (found && d >= found.total) break;
      if (target.has(n2)) {
        const tot = d + target.get(n2);
        if (!found || tot < found.total) found = { node: n2, total: tot };
      }
      for (const e of this.adj[n2]) if (e.g !== ga && e.g !== gb) push(e.to, d + e.len, { node: n2, g: e.g });
    }
    if (!found || found.total > limit) return null;
    const out = [found.node === B.n0 ? { g: gb, s0: 0, s1: sb } : { g: gb, s0: sb, s1: B.len }];
    let n = found.node;
    let p = prev.get(n);
    while (p) {
      out.push({ g: p.g, s0: 0, s1: this.geoms[p.g].len });
      n = p.node;
      p = prev.get(n);
    }
    out.push(n === A.n0 ? { g: ga, s0: 0, s1: sa } : { g: ga, s0: sa, s1: A.len });
    return out;
  }
  mark(progress, spans, at) {
    const byId = /* @__PURE__ */ new Map();
    for (const sp of spans) {
      const G = this.geoms[sp.g];
      let a = Math.max(0, Math.min(sp.s0, sp.s1));
      let b = Math.min(G.len, Math.max(sp.s0, sp.s1));
      if (a < 6) a = 0;
      if (G.len - b < 6) b = G.len;
      const bins = progress.get(G.seg.id);
      if (!bins) continue;
      const i0 = Math.max(0, Math.floor(a / BIN_M));
      const i1 = Math.min(bins.length - 1, Math.floor(Math.max(0, b - 0.01) / BIN_M));
      for (let i = i0; i <= i1; i++)
        if (!bins[i]) {
          bins[i] = 1;
          const grp = byId.get(G.seg.id) ?? { at, segId: G.seg.id, bins: [], manual: false };
          grp.bins.push(i);
          byId.set(G.seg.id, grp);
          this.stats.marked++;
        }
    }
    return [...byId.values()];
  }
  /** Feed one GPS fix. Marks bins in `progress` and returns what changed. */
  process(fix, settings, progress) {
    this.stats.fixes++;
    const none = (status, segId2) => ({ status, groups: [], segId: segId2, direction: this.lastDirection });
    if (!(fix.accuracy <= settings.maxAccuracyM)) return none("ignored-accuracy");
    const xy = PROJ.xy([fix.lon, fix.lat]);
    if (this.lastGood && fix.timestamp <= this.lastGood.t) return none("ignored-duplicate");
    if (this.lastGood) {
      const d = Math.hypot(xy[0] - this.lastGood.xy[0], xy[1] - this.lastGood.xy[1]);
      const dt = Math.max(1, (fix.timestamp - this.lastGood.t) / 1e3);
      if (d > 30 && d / dt > JUMP_SPEED) {
        const pj = this.pendingJump;
        const last = pj[pj.length - 1];
        const consistent = last && Math.hypot(xy[0] - last.xy[0], xy[1] - last.xy[1]) < 25;
        this.pendingJump = consistent ? [...pj, { xy, t: fix.timestamp }] : [{ xy, t: fix.timestamp }];
        if (this.pendingJump.length < 3) {
          this.stats.jumps++;
          return none("ignored-jump");
        }
        this.win = this.pendingJump.slice(0, -1).map((p) => ({ xy: p.xy, t: p.t, acc: fix.accuracy }));
        this.anchor = null;
      }
    }
    this.pendingJump = [];
    this.lastGood = { xy, t: fix.timestamp };
    const dir = settings.headingCheck ? this.direction(xy, fix) : null;
    this.win.push({ xy, t: fix.timestamp, acc: fix.accuracy });
    while (this.win.length && fix.timestamp - this.win[0].t > WINDOW_MS) this.win.shift();
    if (this.win.length > 120) this.win.splice(0, this.win.length - 120);
    if (dir != null) this.lastDirection = dir;
    const tol = Math.max(6, Math.min(30, settings.toleranceM + 0.3 * fix.accuracy));
    const anchor = this.anchor && fix.timestamp - this.anchor.t <= MAX_GAP_MS ? this.anchor : null;
    const cands = /* @__PURE__ */ new Map();
    for (const { g: g2, i } of this.index.query(xy[0], xy[1], tol)) {
      const G = this.geoms[g2];
      const pr = projectXY(xy, G.xy[i - 1], G.xy[i]);
      if (pr.d > tol) continue;
      if (settings.headingCheck && dir != null) {
        const sb = brgXY(G.xy[i - 1], G.xy[i]);
        if (axialDiff(dir, sb) > settings.headingToleranceDeg) continue;
      }
      const s = G.cum[i - 1] + pr.t * (G.cum[i] - G.cum[i - 1]);
      const bonus = anchor ? anchor.g === g2 ? 4 : this.connected(anchor.g, g2) ? 3 : 0 : 0;
      const prev = cands.get(g2);
      if (!prev || pr.d - bonus < prev.score) cands.set(g2, { d: pr.d, s, score: pr.d - bonus });
    }
    if (!cands.size) return none("off-route");
    const ranked = [...cands.entries()].sort((a, b) => a[1].score - b[1].score);
    let [g, best] = ranked[0];
    if (anchor && anchor.confirmed && g !== anchor.g && !this.connected(anchor.g, g)) {
      const stay = ranked.find(([h]) => h === anchor.g || this.connected(anchor.g, h));
      if (stay) {
        this.switchVotes = this.switchVotes.g === g ? { g, n: this.switchVotes.n + 1 } : { g, n: 1 };
        if (this.switchVotes.n < 3) [g, best] = stay;
      }
    } else this.switchVotes = { g: -1, n: 0 };
    const segId = this.geoms[g].seg.id;
    const rival = ranked.find(([h, c]) => h !== g && !this.connected(g, h) && c.d - best.d < 2.5);
    const continuing = !!anchor && (anchor.g === g || this.connected(anchor.g, g));
    if (settings.headingCheck && dir == null) {
      if (anchor && anchor.g === g && Math.abs(anchor.s - best.s) < STOP_KEEPALIVE_M) anchor.t = fix.timestamp;
      else if (!rival) this.anchor = { g, s: best.s, t: fix.timestamp, xy, confirmed: false };
      return none("no-direction", segId);
    }
    if (rival && !continuing) return none("ambiguous", segId);
    let spans = [{ g, s0: best.s - 4, s1: best.s + 4 }];
    if (anchor) {
      const travelled = Math.hypot(xy[0] - anchor.xy[0], xy[1] - anchor.xy[1]);
      const dt = (fix.timestamp - anchor.t) / 1e3;
      const limit = Math.min(400, travelled * 1.4 + 30);
      const p = travelled / Math.max(1, dt) <= JUMP_SPEED ? this.path(anchor.g, anchor.s, g, best.s, limit) : null;
      if (p) {
        if (!anchor.confirmed && p.length > 1) {
          const first = p[p.length - 1];
          if (Math.abs(first.s1 - first.s0) > 10) p.pop();
        }
        spans = spans.concat(p);
      }
    }
    const groups = this.mark(progress, spans, fix.timestamp);
    this.anchor = { g, s: best.s, t: fix.timestamp, xy, confirmed: true };
    return { status: "matched", groups, group: groups[0], segId, direction: dir };
  }
  centres = null;
  binCentres() {
    if (!this.centres)
      this.centres = this.geoms.map((G) => {
        const out = [];
        const n = binsFor(G.seg.lengthM);
        for (let i = 0; i < n; i++) out.push(PROJ.xy(pointAt(G.seg.coords, G.cum, Math.min(G.len, i * BIN_M + BIN_M / 2))));
        return out;
      });
    return this.centres;
  }
  /** Closest unfinished bin to a position. */
  nearestUnfinished(p, progress) {
    let best = null;
    const xy = PROJ.xy(p);
    const C = this.binCentres();
    this.geoms.forEach((G, gi) => {
      const bins = progress.get(G.seg.id);
      if (!bins) return;
      const c = C[gi];
      for (let i = 0; i < bins.length && i < c.length; i++) {
        if (bins[i]) continue;
        const d = Math.hypot(c[i][0] - xy[0], c[i][1] - xy[1]);
        if (!best || d < best.distanceM) best = { segId: G.seg.id, name: G.seg.name, point: PROJ.ll(c[i][0], c[i][1]), distanceM: d };
      }
    });
    return best;
  }
  /** Distance to the nearest route line (any status), or null if further than maxM. */
  distanceToRoute(p, maxM = 60) {
    const xy = PROJ.xy(p);
    let best = null;
    for (const { g, i } of this.index.query(xy[0], xy[1], maxM)) {
      const G = this.geoms[g];
      const d = projectXY(xy, G.xy[i - 1], G.xy[i]).d;
      if (d <= maxM && (best == null || d < best)) best = d;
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

// src/core/sides.ts
var SIDEWALK_OFFSET_M = 7;
function offsetLine(c, d) {
  return c.map((p, i) => {
    const a = PROJ.xy(c[Math.max(0, i - 1)]);
    const b = PROJ.xy(c[Math.min(c.length - 1, i + 1)]);
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    const [x, y] = PROJ.xy(p);
    return PROJ.ll(x - dy / L * d, y + dx / L * d);
  });
}
function compassSide(c, sign) {
  const a = PROJ.xy(c[0]), b = PROJ.xy(c[c.length - 1]);
  const nx = -(b[1] - a[1]) * sign, ny = (b[0] - a[0]) * sign;
  const brg = (Math.atan2(nx, ny) * 180 / Math.PI + 360) % 360;
  return ["north", "east", "south", "west"][Math.round(brg / 90) % 4];
}
function snapToSidewalks(line, net) {
  if (!net) return line;
  const walks = net.edges.filter((e) => e.kind === "sidewalk");
  if (!walks.length) return line;
  const idx = new GridIndex(30);
  const xy = walks.map((w) => w.coords.map((c) => PROJ.xy(c)));
  xy.forEach((pts, e) => {
    for (let i = 1; i < pts.length; i++)
      idx.insert(Math.min(pts[i - 1][0], pts[i][0]), Math.min(pts[i - 1][1], pts[i][1]), Math.max(pts[i - 1][0], pts[i][0]), Math.max(pts[i - 1][1], pts[i][1]), { e, i });
  });
  return line.map((p, k) => {
    const q = PROJ.xy(p);
    const dir = bearing(line[Math.max(0, k - 1)], line[Math.min(line.length - 1, k + 1)]);
    let best = null;
    for (const { e, i } of idx.query(q[0], q[1], 6)) {
      const a = xy[e][i - 1], b = xy[e][i];
      const pr = projectXY(q, a, b);
      if (pr.d > 6) continue;
      if (axialDiff(dir, bearing(walks[e].coords[i - 1], walks[e].coords[i])) > 30) continue;
      if (!best || pr.d < best.d) best = { d: pr.d, x: pr.x, y: pr.y };
    }
    return best ? PROJ.ll(best.x, best.y) : p;
  });
}
function sideSegments(base, side, net) {
  const baseRef = base.baseId ? base : { ...base, baseId: base.id, baseCoords: base.coords };
  const centre = baseRef.baseCoords ?? base.coords;
  const baseName = base.name.replace(/ – (north|south|east|west) side$/, "");
  if (side === "unknown") {
    return [{ ...base, id: baseRef.baseId, coords: centre, lengthM: lineLength(centre), side: "unknown", name: baseName, baseId: void 0, baseCoords: void 0 }];
  }
  const make = (sign) => {
    const coords = snapToSidewalks(offsetLine(centre, sign * SIDEWALK_OFFSET_M), net);
    const cs = compassSide(centre, sign);
    return { ...base, id: `${baseRef.baseId}|${cs}`, name: `${baseName} \u2013 ${cs} side`, coords, lengthM: lineLength(coords), side: cs, baseId: baseRef.baseId, baseCoords: centre };
  };
  if (side === "both") return [make(1), make(-1)];
  const left = compassSide(centre, 1);
  return [make(left === side ? 1 : compassSide(centre, -1) === side ? -1 : 1)];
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
  SIDEWALK_OFFSET_M,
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
  sideSegments,
  slice,
  splitByStatus,
  totalLengthM,
  totals
};
