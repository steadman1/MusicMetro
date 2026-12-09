// The Connect music page: Spotify signs in on the server (and is followed
// on any device); Apple Music signs in here, in the browser, and then plays
// in the map's page (see the Apple Music part of app.js). Round the edges,
// a few made-up lines with their trains, a river and parks.
(() => {
  "use strict";

  const APPLE_SDK = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
  const SOURCE_KEY = "musicmetro.source";   // "apple": this browser plays Apple Music
  const $ = (id) => document.getElementById(id);
  const appleOn = () => localStorage.getItem(SOURCE_KEY) === "apple";
  let services = null;
  let kit = null;   // MusicKit, loading as soon as the page opens so its sign-in window opens straight from the click

  // ---------- the two services ----------

  function say(text) {
    $("error").textContent = text || "";
    $("error").hidden = !text;
  }

  function row(which, { title, sub, off = false, enabled = true, hint = "" }) {
    $(`${which}-title`).textContent = title;
    $(`${which}-sub`).textContent = sub;
    const btn = $(`${which}-btn`);
    btn.classList.toggle("off", off);
    btn.disabled = !enabled;
    btn.title = hint;
  }

  function show() {
    const sp = services.spotify, am = services.apple, apple = appleOn();
    if (!sp.configured) row("spotify", { title: "Spotify", sub: "Not set up on this server.", off: true, enabled: false, hint: "Set SPOTIFY_CLIENT_ID in .env and restart Music Metro." });
    else if (sp.connected && !apple) row("spotify", { title: "Spotify connected", sub: sp.name ? `As ${sp.name}. Back to the map.` : "Back to the map." });
    else row("spotify", { title: sp.connected ? "Use Spotify" : "Connect Spotify", sub: "Watch songs play from any device." });

    if (!am.configured) row("apple", { title: "Apple Music", sub: "Not set up on this server.", off: true, enabled: false, hint: "Add a MusicKit key to .env and restart Music Metro (see the README)." });
    else if (apple) row("apple", { title: "Apple Music connected", sub: "Back to the map." });
    else row("apple", { title: "Connect Apple Music", sub: "Music plays from this tab only." });

    $("back").textContent = apple || sp.connected ? "Return to map" : "Return to demo";
  }

  function appleKit() {
    if (!kit) {
      kit = (async () => {
        const res = await fetch("/api/apple/token", { cache: "no-store" });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) throw new Error(out.error || "Apple Music isn't set up on this server.");
        if (!window.MusicKit) {
          await new Promise((ok, no) => {
            const s = document.createElement("script");
            s.src = APPLE_SDK;
            s.async = true;
            s.onload = () => (window.MusicKit ? ok() : document.addEventListener("musickitloaded", ok, { once: true }));
            s.onerror = () => no(new Error("Couldn't load Apple Music (MusicKit)."));
            document.head.appendChild(s);
          });
        }
        return MusicKit.configure({ developerToken: out.token, app: { name: "Music Metro", build: "1.0" } });
      })();
      kit.catch(() => { kit = null; });
    }
    return kit;
  }

  $("spotify-btn").addEventListener("click", () => {
    // Spotify it is: this browser stops playing Apple Music (still signed in to it)
    localStorage.removeItem(SOURCE_KEY);
    location.href = services.spotify.connected ? "/" : "/login";
  });

  $("apple-btn").addEventListener("click", async () => {
    if (appleOn()) { location.href = "/"; return; }
    const btn = $("apple-btn");
    say("");
    btn.disabled = true;
    btn.classList.add("waiting");
    $("apple-title").textContent = "Connecting…";
    try {
      const mk = await appleKit();
      if (!mk.isAuthorized) await mk.authorize();
      if (mk.isAuthorized) {
        localStorage.setItem(SOURCE_KEY, "apple");
        location.href = "/?connected=apple";
        return;
      }
    } catch (err) {
      const code = String((err && (err.errorCode || err.reason || err.name)) || "").toUpperCase();
      say(code.includes("UNAUTHORIZED") || /401/.test(String(err && err.message))
        ? "Apple didn't accept this server's MusicKit key (check its Team ID and key ID, and that Media Services is ticked)."
        : (err && err.message) || "Couldn't connect Apple Music.");
    }
    btn.classList.remove("waiting");
    show();
  });

  addEventListener("keydown", (e) => { if (e.key === "Escape") location.href = "/"; });

  (async () => {
    try {
      const res = await fetch("/api/services", { cache: "no-store" });
      services = await res.json();
    } catch (err) {
      services = { spotify: { configured: false }, apple: { configured: false } };
      say("Couldn't reach Music Metro.");
    }
    show();
    if (services.apple.configured) appleKit().catch(() => {});
  })();

  // ---------- the scenery ----------
  // Five or six lines come in from the edges, bend at their stations at
  // 45 or 90 degrees and run off again, kept clear of the logo and the
  // choices; a train runs each, stopping at its stations. Under them, a
  // river cuts across a corner and a park or two reach in from the sides.

  const SVGNS = "http://www.w3.org/2000/svg";
  const svg = $("scenery");
  // the lines' colours, and their trains' (a deeper shade, as on the map)
  const PALETTE = [
    { line: "#fbea55", car: "#c7b13c" },
    { line: "#4793f7", car: "#1e43c4" },
    { line: "#5eb452", car: "#2f7d27" },
    { line: "#e03d33", car: "#97211a" },
    { line: "#f47d06", car: "#a65200" },
    { line: "#b05fd6", car: "#6c2a93" },
  ];
  // the map's car: an 8-unit-tall tag, nose to the right
  const CAR_D = "M0 1C0 0.447715 0.447715 0 1 0H17.1509C17.7061 0 18.2503 0.154057 18.7232 0.445025L23.1161 3.14834C23.7506 3.53883 23.7506 4.46117 23.1161 4.85166L18.7232 7.55498C18.2503 7.84594 17.7061 8 17.1509 8H1C0.447716 8 0 7.55228 0 7V1Z";
  const R2 = Math.SQRT1_2;
  const DIRS = [[1, 0], [R2, R2], [0, 1], [-R2, R2], [-1, 0], [-R2, -R2], [0, -1], [R2, -R2]];   // E, SE, S, ... (y runs down)
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
  const shuffle = (xs) => { for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [xs[i], xs[j]] = [xs[j], xs[i]]; } return xs; };
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };

  // points near one another, found quickly
  class Grid {
    constructor(cell) { this.cell = cell; this.cells = new Map(); }
    key(i, j) { return i * 100003 + j; }
    add(o) {
      const k = this.key(Math.floor(o.x / this.cell), Math.floor(o.y / this.cell));
      if (!this.cells.has(k)) this.cells.set(k, []);
      this.cells.get(k).push(o);
    }
    near(x, y, r) {
      const out = [], c = this.cell;
      for (let i = Math.floor((x - r) / c); i <= Math.floor((x + r) / c); i++) {
        for (let j = Math.floor((y - r) / c); j <= Math.floor((y + r) / c); j++) {
          for (const o of this.cells.get(this.key(i, j)) || []) if (Math.hypot(o.x - x, o.y - y) < r) out.push(o);
        }
      }
      return out;
    }
  }

  // a polyline with its corners rounded off
  function roundedPath(pts, radius) {
    let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]];
      const la = Math.hypot(b[0] - a[0], b[1] - a[1]), lb = Math.hypot(c[0] - b[0], c[1] - b[1]);
      const t = Math.min(radius, la / 2, lb / 2);
      const p1 = [b[0] - ((b[0] - a[0]) / la) * t, b[1] - ((b[1] - a[1]) / la) * t];
      const p2 = [b[0] + ((c[0] - b[0]) / lb) * t, b[1] + ((c[1] - b[1]) / lb) * t];
      d += `L${p1[0].toFixed(1)} ${p1[1].toFixed(1)}Q${b[0].toFixed(1)} ${b[1].toFixed(1)} ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
    }
    const z = pts[pts.length - 1];
    return d + `L${z[0].toFixed(1)} ${z[1].toFixed(1)}`;
  }

  // points every `step` px along a polyline, each with its direction
  function samples(pts, step) {
    const out = [];
    let along = 0;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
      for (let t = 0; t < len; t += step) out.push({ x: a[0] + ux * t, y: a[1] + uy * t, ux, uy, s: along + t });
      along += len;
    }
    return out;
  }

  const rectGap = (x, y, r) => Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.y0 - y, 0, y - r.y1));
  const rectsMeet = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

  // A route in from one edge and off again: a first run in, a few bends of
  // 45 (now and then 90) degrees, then straight on off the screen.
  function route(W, H, out, bends, seg) {
    const edge = pick([0, 0, 1, 2, 2, 3]);   // top, right, bottom, left (more often top and bottom: there's more room)
    let p, dir;
    if (edge === 0) { p = [rand(0.02, 0.98) * W, -out]; dir = 2; }
    else if (edge === 1) { p = [W + out, rand(0.02, 0.98) * H]; dir = 4; }
    else if (edge === 2) { p = [rand(0.02, 0.98) * W, H + out]; dir = 6; }
    else { p = [-out, rand(0.02, 0.98) * H]; dir = 0; }
    dir = (dir + pick([-1, 0, 1]) + 8) % 8;
    const pts = [p];
    const n = bends[0] + Math.floor(Math.random() * (bends[1] - bends[0] + 1));
    for (let i = 0; i < n; i++) {
      const len = rand(seg[0], seg[1]) + (i === 0 ? out : 0);
      p = [p[0] + DIRS[dir][0] * len, p[1] + DIRS[dir][1] * len];
      pts.push(p);
      dir = (dir + pick([-1, 1, -1, 1, -1, 1, -2, 2]) + 8) % 8;
    }
    // straight on until it's off the screen
    const [dx, dy] = DIRS[dir];
    let t = Infinity;
    if (dx > 0) t = Math.min(t, (W + out - p[0]) / dx);
    if (dx < 0) t = Math.min(t, (-out - p[0]) / dx);
    if (dy > 0) t = Math.min(t, (H + out - p[1]) / dy);
    if (dy < 0) t = Math.min(t, (-out - p[1]) / dy);
    pts.push([p[0] + dx * t, p[1] + dy * t]);
    return pts;
  }

  const inside = (W, H, m) => ([x, y]) => x >= m && x <= W - m && y >= m && y <= H - m;
  const onScreenLength = (smp, W, H, step) => smp.filter((q) => q.x >= 0 && q.x <= W && q.y >= 0 && q.y <= H).length * step;

  let scene = null;   // {W, H, trains, g}

  function build() {
    const W = innerWidth, H = innerHeight;
    const k = Math.max(1, Math.min(1.6, Math.min(W, H) / 560));   // a little bigger on big screens
    const S = 9 * k;                         // line width
    const R = 10 * k, RS = 3 * k;            // station radius (to the middle of its ring), ring width
    const OUT = 40 + 30 * k;                 // how far past the edge lines start and end
    const step = 4;

    // keep clear of the logo and the choices (and room under them for an error)
    const keep = [];
    const box = (e, pad, extraBottom = 0) => {
      const b = e.getBoundingClientRect();
      keep.push({ x0: b.left - pad, y0: b.top - pad, x1: b.right + pad, y1: b.bottom + pad + extraBottom });
    };
    box($("brand"), 14);
    box($("connect"), Math.max(30, Math.min(W, H) * 0.06), 34);
    const clearOf = (smp, gap) => smp.every((q) => keep.every((r) => rectGap(q.x, q.y, r) >= gap));

    const g = el("g", { class: "fresh" });
    const gParks = el("g", {}, g), gRivers = el("g", {}, g), gLines = el("g", {}, g), gCars = el("g", {}, g), gStations = el("g", {}, g);
    const taken = new Grid(32);   // the lines so far: their points and stations

    // a river across a corner or a side
    const rivers = [];
    if (Math.random() < 0.85) {
      for (let tries = 0; tries < 300; tries++) {
        const w = rand(44, 66) * k;
        const pts = route(W, H, OUT + w, [1, 2], [120 * k, 320 * k]);
        const smp = samples(pts, step);
        if (!pts.slice(1, -1).every(inside(W, H, -w / 2))) continue;
        if (!clearOf(smp, w / 2 + 10)) continue;
        if (onScreenLength(smp, W, H, step) < 220 * k) continue;
        el("path", { class: "sc-river", d: roundedPath(pts, w * 1.6), "stroke-width": w.toFixed(1) }, gRivers);
        rivers.push({ smp, w });
        break;
      }
    }

    // parks reaching in from an edge, with their corners cut
    const parks = Math.random() < 0.4 ? 2 : 1;
    let placed = 0;
    const parkBoxes = [];
    for (let tries = 0; tries < 300 && placed < parks; tries++) {
      const w = rand(120, 250) * k, h = rand(90, 200) * k, out = 30;
      const side = pick([0, 1, 2, 3]);
      let x0, y0;
      if (side === 0) { x0 = rand(-out, W - w + out); y0 = -out; }
      else if (side === 1) { x0 = W - w + out; y0 = rand(-out, H - h + out); }
      else if (side === 2) { x0 = rand(-out, W - w + out); y0 = H - h + out; }
      else { x0 = -out; y0 = rand(-out, H - h + out); }
      const r = { x0, y0, x1: x0 + w, y1: y0 + h };
      const pad = { x0: r.x0 - 16, y0: r.y0 - 16, x1: r.x1 + 16, y1: r.y1 + 16 };
      if (keep.some((q) => rectsMeet(pad, q)) || parkBoxes.some((q) => rectsMeet(pad, q))) continue;
      if (rivers.some((rv) => rv.smp.some((q) => rectGap(q.x, q.y, r) < rv.w / 2 + 6))) continue;
      const c = Math.min(w, h) * rand(0.22, 0.36);
      const oct = [[x0 + c, y0], [x0 + w - c, y0], [x0 + w, y0 + c], [x0 + w, y0 + h - c], [x0 + w - c, y0 + h], [x0 + c, y0 + h], [x0, y0 + h - c], [x0, y0 + c]];
      el("path", { class: "sc-park", d: roundedPath([...oct, oct[0], oct[1]], 10 * k) + "Z" }, gParks);
      parkBoxes.push(pad);
      placed++;
    }

    // the lines
    const colours = shuffle(PALETTE.slice());
    const want = Math.random() < 0.5 ? 5 : 6;
    const lines = [];
    for (let tries = 0; tries < 900 && lines.length < want; tries++) {
      const pts = route(W, H, OUT, [1, 3], [70 * k, 230 * k]);
      const bendsAt = pts.slice(1, -1);
      if (!bendsAt.every(inside(W, H, 22 * k))) continue;
      const smp = samples(pts, step);
      if (!clearOf(smp, S / 2 + 8)) continue;
      const shown = onScreenLength(smp, W, H, step);
      if (shown < 130 * k || shown > 0.75 * (W + H)) continue;

      // its stations: at each bend, and now and then halfway along a long run
      const stations = bendsAt.map(([x, y]) => ({ x, y }));
      for (let i = 1; i < pts.length - 2; i++) {
        const [a, b] = [pts[i], pts[i + 1]];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 190 * k && Math.random() < 0.6) {
          const f = rand(0.4, 0.6);
          stations.push({ x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f });
        }
      }
      // a run that comes in or goes off past the screen's corner, long enough, gets a station of its own
      for (const [a, b] of [[pts[0], pts[1]], [pts[pts.length - 1], pts[pts.length - 2]]]) {
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (Math.random() < 0.35 && len > 160 * k) {
          const f = 1 - rand(70, 110) * k / len;
          const s = { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f };
          if (inside(W, H, 26 * k)([s.x, s.y])) stations.push(s);
        }
      }
      if (!stations.every((s) => keep.every((r) => rectGap(s.x, s.y, r) >= R + 8))) continue;

      // no running alongside another line, no stations on another line, and not looping back on itself
      let ok = true;
      for (const q of smp) {
        for (const o of taken.near(q.x, q.y, Math.max(2.6 * S, 3 * R))) {
          if (o.station) { ok = false; break; }   // not through (or right by) another line's station
          if (Math.hypot(o.x - q.x, o.y - q.y) < 2.6 * S && Math.abs(q.ux * o.uy - q.uy * o.ux) < 0.6) { ok = false; break; }
        }
        if (!ok) break;
      }
      if (!ok) continue;
      for (const s of stations) {
        if (taken.near(s.x, s.y, R * 3.4).length) { ok = false; break; }
      }
      if (!ok) continue;
      const mine = new Grid(32);
      for (const q of smp) {
        if (mine.near(q.x, q.y, 2.2 * S).some((o) => q.s - o.s > 4 * S)) { ok = false; break; }
        mine.add(q);
      }
      if (!ok) continue;

      for (const q of smp) taken.add(q);
      for (const s of stations) taken.add({ x: s.x, y: s.y, station: true });
      lines.push({ pts, stations, colour: colours[lines.length % colours.length] });
    }

    // draw them: lines, then the trains, then the stations over both
    const trains = [];
    lines.forEach((ln, i) => {
      const path = el("path", { class: "sc-line", d: roundedPath(ln.pts, 16 * k), stroke: ln.colour.line, "stroke-width": S.toFixed(1) }, gLines);
      const len = path.getTotalLength();
      const delay = i * 0.12;
      if (!scene && !still) {
        path.style.setProperty("--len", len.toFixed(1));
        path.style.strokeDasharray = `${len.toFixed(1)} ${len.toFixed(1)}`;
        path.style.animationDelay = `${delay}s`;
        path.classList.add("draw");
        path.addEventListener("animationend", () => { path.style.strokeDasharray = ""; path.classList.remove("draw"); }, { once: true });
      }
      // the path, sampled every px, for the train
      const n = Math.ceil(len);
      const xy = new Float32Array((n + 1) * 2);
      for (let j = 0; j <= n; j++) {
        const p = path.getPointAtLength(Math.min(len, j));
        xy[2 * j] = p.x; xy[2 * j + 1] = p.y;
      }
      // where along it each station is
      const stops = ln.stations.map((s) => {
        let best = 0, bd = Infinity;
        for (let j = 0; j <= n; j += 2) {
          const d = Math.hypot(xy[2 * j] - s.x, xy[2 * j + 1] - s.y);
          if (d < bd) { bd = d; best = j; }
        }
        return best;
      }).sort((a, b) => a - b);
      for (const s of ln.stations) {
        const c = el("circle", { class: "sc-station", cx: s.x.toFixed(1), cy: s.y.toFixed(1), r: R.toFixed(1), "stroke-width": RS.toFixed(1) }, gStations);
        if (!scene && !still) { c.classList.add("pop"); c.style.animationDelay = `${0.9 + delay}s`; }
      }
      const car = el("polygon", { class: "sc-car", fill: ln.colour.car }, gCars);
      trains.push({ xy, len: n, stops, car, H: S * (19 / 28), trip: null });
    });

    svg.appendChild(g);
    requestAnimationFrame(() => g.classList.remove("fresh"));
    if (scene) {
      const old = scene.g;
      old.classList.add("fresh");
      setTimeout(() => old.remove(), 600);
    }
    scene = { W, H, g, trains, R: R + RS / 2, t0: performance.now() + (scene || still ? 0 : 1600 + lines.length * 120) };
    for (const tr of trains) planTrip(tr, scene.t0, true);
  }

  // ---------- the trains ----------
  // A train runs the whole line, edge to edge, easing into each station,
  // waiting there, then easing away; after a while off screen it comes back
  // the other way.
  const SPEED = 95;     // px a second, at full speed
  const DWELL = 1400;   // ms at each station

  let carShape = null;   // the car's outline in units of its height: x 0..length, y -0.5..0.5
  function carUnits() {
    if (carShape) return carShape;
    const p = el("path", { d: CAR_D }, svg);
    const b = p.getBBox(), L = p.getTotalLength();
    const pts = [];
    for (let i = 0; i < 64; i++) {
      const q = p.getPointAtLength((L * i) / 64);
      pts.push([(q.x - b.x) / b.height, (q.y - b.y) / b.height - 0.5]);
    }
    p.remove();
    return (carShape = { pts, length: b.width / b.height });
  }

  function planTrip(tr, start, midway) {
    const way = tr.trip ? -tr.trip.way : pick([1, -1]);
    const half = (carUnits().length * tr.H) / 2;
    const from = way > 0 ? half : tr.len - half, to = way > 0 ? tr.len - half : half;
    // stop with the nose just short of each station's ring
    const gap = scene.R + 2 + half;
    const stops = (way > 0 ? tr.stops : tr.stops.slice().reverse()).map((s) => s - way * gap)
      .filter((s) => (s - from) * way > 4 && (to - s) * way > 4);
    const marks = [from, ...stops, to];
    const legs = [];
    let t = start;
    for (let i = 1; i < marks.length; i++) {
      const a = marks[i - 1], b = marks[i], dist = Math.abs(b - a);
      const ease = marks.length === 2 ? "none" : i === 1 ? "out" : i === marks.length - 1 ? "in" : "inout";
      const dur = (dist / SPEED) * 1000 * (ease === "none" ? 1 : ease === "inout" ? 1.5 : 2);
      legs.push({ a, b, t0: t, t1: t + dur, ease });
      t += dur + (i < marks.length - 1 ? DWELL : 0);
    }
    tr.trip = { way, legs, end: t, next: t + rand(1500, 5000) };
    // on the page's first frame, trains are already somewhere along their lines
    if (midway) {
      const shift = rand(0, t - start);
      for (const l of tr.trip.legs) { l.t0 -= shift; l.t1 -= shift; }
      tr.trip.end -= shift;
      tr.trip.next -= shift;
    }
  }

  const EASE = {
    none: (u) => u,
    out: (u) => 1 - (1 - u) * (1 - u),
    in: (u) => u * u,
    inout: (u) => u * u * (3 - 2 * u),
  };

  function where(tr, now) {
    const legs = tr.trip.legs;
    for (const l of legs) {
      if (now < l.t0) return l.a;   // waiting at a station (or not yet set off)
      if (now <= l.t1) return l.a + (l.b - l.a) * EASE[l.ease]((now - l.t0) / (l.t1 - l.t0));
    }
    return legs[legs.length - 1].b;
  }

  // the car's outline bent along its line, its middle at s, nose toward `way`
  function carOutline(tr, s, way) {
    const shape = carUnits(), H = tr.H, L = shape.length * H, xy = tr.xy, n = tr.len;
    const at = (t) => {
      const c = Math.max(0, Math.min(n, t));
      const j = Math.min(n - 1, Math.floor(c)), r = c - j;
      return [xy[2 * j] + (xy[2 * j + 2] - xy[2 * j]) * r, xy[2 * j + 1] + (xy[2 * j + 3] - xy[2 * j + 1]) * r];
    };
    const m = Math.max(8, Math.ceil(L / 2));
    const line = [];
    for (let i = 0; i <= m; i++) line.push(at(s + way * (-L / 2 + (L * i) / m)));
    const norms = line.map((_, i) => {
      const a = line[Math.max(0, i - 1)], b = line[Math.min(m, i + 1)];
      const tx = b[0] - a[0], ty = b[1] - a[1], q = Math.hypot(tx, ty) || 1;
      return [-ty / q, tx / q];
    });
    return shape.pts.map(([x, y]) => {
      const f = Math.max(0, Math.min(m, (x / shape.length) * m));
      const i = Math.min(m - 1, Math.floor(f)), r = f - i;
      const px = line[i][0] + (line[i + 1][0] - line[i][0]) * r, py = line[i][1] + (line[i + 1][1] - line[i][1]) * r;
      const nx = norms[i][0] + (norms[i + 1][0] - norms[i][0]) * r, ny = norms[i][1] + (norms[i + 1][1] - norms[i][1]) * r;
      return `${(px + nx * y * H).toFixed(1)},${(py + ny * y * H).toFixed(1)}`;
    }).join(" ");
  }

  function frame(now) {
    if (scene) {
      for (const tr of scene.trains) {
        while (now >= tr.trip.next) planTrip(tr, tr.trip.next, false);
        tr.car.style.opacity = now < scene.t0 || now > tr.trip.end ? 0 : 1;
        tr.car.setAttribute("points", carOutline(tr, where(tr, now), tr.trip.way));
      }
    }
    if (!still) requestAnimationFrame(frame);
  }

  build();
  requestAnimationFrame(frame);

  // a new map when the window changes size by much (not for a phone's address bar coming and going)
  let resizing = 0;
  addEventListener("resize", () => {
    clearTimeout(resizing);
    resizing = setTimeout(() => {
      if (Math.abs(innerWidth - scene.W) > 40 || Math.abs(innerHeight - scene.H) > 140) {
        build();
        if (still) frame(performance.now());
      }
    }, 250);
  });
})();
