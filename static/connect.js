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
  let kitToken = "";       // the developer token MusicKit was set up with
  let authorizing = false;
  const POPUP_BLOCKED = "Your browser blocked Apple's sign-in window. Click again, or allow pop-ups for this site.";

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
        kitToken = out.token;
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

  // A page left open (or brought back by the back button) keeps the token it
  // was set up with, which stops working once the server signs with a new
  // key: so each time the page comes back into view, set MusicKit up again
  // if the server's token has changed.
  let checking = false;
  async function freshKit() {
    if (checking || authorizing || !kit || !services || !services.apple.configured) return;
    checking = true;
    try {
      const res = await fetch("/api/apple/token", { cache: "no-store" });
      const out = await res.json().catch(() => ({}));
      if (res.ok && out.ok && out.token !== kitToken && !authorizing) {
        kit = null;
        appleKit().catch(() => {});
      }
    } catch (err) { /* offline: try again next time */ }
    checking = false;
  }
  addEventListener("pageshow", (e) => { if (e.persisted) freshKit(); });
  addEventListener("focus", freshKit);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) freshKit(); });

  // Apple's sign-in window, opened by MusicKit. A blocked window would
  // leave its promise waiting forever, so a blocked one fails at once.
  function authorizeApple(mk) {
    return new Promise((resolve, reject) => {
      const open = window.open;
      const restore = () => { if (window.open === watch) window.open = open; };
      const watch = function (...args) {
        const win = open.apply(window, args);
        if (!win) { restore(); reject(Object.assign(new Error(POPUP_BLOCKED), { popupBlocked: true })); }
        return win;
      };
      window.open = watch;
      setTimeout(restore, 3000);
      authorizing = true;
      mk.authorize().then(resolve, reject).finally(() => { authorizing = false; restore(); });
    });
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
      if (!mk.isAuthorized) await authorizeApple(mk);
      if (mk.isAuthorized) {
        localStorage.setItem(SOURCE_KEY, "apple");
        location.href = "/?connected=apple";
        return;
      }
    } catch (err) {
      authorizing = false;
      const code = String((err && (err.errorCode || err.reason || err.name)) || "").toUpperCase();
      say(err && err.popupBlocked ? POPUP_BLOCKED : code.includes("UNAUTHORIZED") || /401/.test(String(err && err.message))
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
  // A small MetroKit map made up for this visit (/api/scenery): lines in
  // from the edges, bending at their stations and running off again, clear
  // of the logo and the choices, with a river and a park or two under them.
  // Drawn exactly as the main map draws its own (the same sizes, colours,
  // stations, ground and dotted grid), with a train on every line that stops
  // at each station.

  const SVGNS = "http://www.w3.org/2000/svg";
  const svg = $("scenery");
  // the map's colours, the light mode's or the dark mode's (theme.js)
  const palette = () => window.MMTheme.palette();
  // the car's shade on a line: a deeper one (as on the map, app.js)
  function carShade(colour) {
    const p = palette();
    if (p.carOn[colour] || p.textOn[colour]) return p.carOn[colour] || p.textOn[colour];
    if (!window.MMTheme.dark) return "#fff";   // the subway's white text
    const n = parseInt(colour.slice(1), 16);
    const lum = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    return lum > 0.4 ? "#000" : "#fff";
  }
  // the map's car: the design's tag, 4.5px in from each edge of its line
  const CAR_INSET = 4.5;
  const CAR_D = "M0 1C0 0.447715 0.447715 0 1 0H17.1509C17.7061 0 18.2503 0.154057 18.7232 0.445025L23.1161 3.14834C23.7506 3.53883 23.7506 4.46117 23.1161 4.85166L18.7232 7.55498C18.2503 7.84594 17.7061 8 17.1509 8H1C0.447716 8 0 7.55228 0 7V1Z";
  const SPEED = 280;    // map px a second, at full speed
  const DWELL = 1400;   // ms at each station
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const rand = (a, b) => a + Math.random() * (b - a);
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };

  // how big the map is drawn: css px per map px (the map's 28px lines come out 9.5 to 14px)
  const zoom = (W, H) => Math.max(0.34, Math.min(0.5, Math.min(W, H) / 1300));

  let scene = null;   // {W, H, g, trains, map}
  let asked = 0;      // the latest request (a resize may overtake an earlier one)

  async function build() {
    const W = innerWidth, H = innerHeight, s = zoom(W, H);
    const cellPx = 96 * s;
    // keep clear of the logo and the choices (and room under them for an error)
    const boxes = [];
    const box = (e, pad, extraBottom = 0) => {
      const b = e.getBoundingClientRect();
      boxes.push([b.left - pad, b.top - pad, b.right + pad, b.bottom + pad + extraBottom].map((v) => (v / cellPx).toFixed(2)).join(","));
    };
    box($("brand"), 10);
    box($("connect"), Math.max(24, Math.min(W, H) * 0.05), 34);
    const id = ++asked;
    let map;
    try {
      const q = new URLSearchParams({ w: (W / cellPx).toFixed(2), h: (H / cellPx).toFixed(2), keep: boxes.join(";") });
      const res = await fetch(`/api/scenery?${q}`, { cache: "no-store" });
      if (!res.ok) return;
      map = await res.json();
    } catch (err) {
      return;   // just the white page
    }
    if (id !== asked) return;
    draw(map, W, H, s);
  }

  // light or dark mode switched (theme.js): the lines and their trains in its colours
  window.addEventListener("themechange", () => {
    const colours = palette().colors;
    for (const node of svg.querySelectorAll("[data-slot]")) {
      const colour = colours[Number(node.dataset.slot) % colours.length];
      if (node.classList.contains("car")) node.style.setProperty("--k", carShade(colour));
      else node.setAttribute("stroke", colour);
    }
  });

  function draw(map, W, H, s) {
    const first = !scene;
    svg.setAttribute("viewBox", [map.origin[0], map.origin[1], W / s, H / s].map((v) => v.toFixed(1)).join(" "));
    svg.style.setProperty("--station-stroke", map.stationStroke);
    const g = el("g", { class: "fresh" });
    const terrain = el("g", { class: "terrain" }, g);
    for (const t of map.terrain) {
      if (t.kind === "river") el("path", { class: "terrain-river", d: t.d, "stroke-width": t.width }, terrain);
      else el("path", { class: `terrain-${t.kind}`, d: t.d }, terrain);
    }
    // the map's dotted grid, a dot every cell
    const grid = el("g", { class: "grid" }, g);
    for (let x = 0; x * map.cell <= W / s + map.cell; x++) {
      for (let y = 0; y * map.cell <= H / s + map.cell; y++) {
        el("circle", { class: "grid-dot", cx: map.origin[0] + x * map.cell, cy: map.origin[1] + y * map.cell, r: 1.6 }, grid);
      }
    }
    const gLines = el("g", {}, g), gStations = el("g", {}, g);
    const trains = [];
    map.lines.forEach((ln, i) => {
      const colours = palette().colors;
      const colour = colours[ln.slot % colours.length];
      const path = el("path", { class: "line", d: ln.d, stroke: colour, "stroke-width": map.stroke, "data-slot": ln.slot }, gLines);
      // its train, just over its line (as on the map)
      const car = el("g", { class: "car", "data-slot": ln.slot }, gLines);
      car.style.setProperty("--k", carShade(colour));
      const body = el("polygon", { class: "car-body" }, car);
      const tint = el("polygon", { class: "car-tint" }, car);
      const len = path.getTotalLength();
      if (first && !still) {
        path.style.setProperty("--len", len.toFixed(1));
        path.style.strokeDasharray = `${len.toFixed(1)} ${len.toFixed(1)}`;
        path.style.animationDelay = `${i * 0.12}s`;
        path.classList.add("draw");
        path.addEventListener("animationend", () => { path.style.strokeDasharray = ""; path.classList.remove("draw"); }, { once: true });
      }
      // the path, sampled every map px, for the train
      const n = Math.ceil(len);
      const xy = new Float32Array((n + 1) * 2);
      for (let j = 0; j <= n; j++) {
        const p = path.getPointAtLength(Math.min(len, j));
        xy[2 * j] = p.x; xy[2 * j + 1] = p.y;
      }
      // where along it each of its stations is
      const stops = ln.stops.map(([x, y]) => {
        let best = 0, bd = Infinity;
        for (let j = 0; j <= n; j += 2) {
          const d = Math.hypot(xy[2 * j] - x, xy[2 * j + 1] - y);
          if (d < bd) { bd = d; best = j; }
        }
        return best;
      }).sort((a, b) => a - b);
      trains.push({ xy, len: n, stops, car, body, tint, trip: null });
    });
    map.stations.forEach((st, i) => {
      const sg = el("g", { class: "station" }, gStations);
      el(st.tag, Object.assign({ class: "shape" }, st.attrs), sg);
      if (first && !still) { sg.classList.add("pop"); sg.style.animationDelay = `${0.9 + (i % 6) * 0.08}s`; }
    });

    svg.appendChild(g);
    requestAnimationFrame(() => requestAnimationFrame(() => g.classList.remove("fresh")));
    if (scene) {
      const old = scene.g;
      old.classList.add("fresh");
      setTimeout(() => old.remove(), 600);
    }
    scene = { W, H, g, trains, map, t0: performance.now() + (first && !still ? 1600 + map.lines.length * 120 : 0) };
    for (const tr of trains) planTrip(tr, scene.t0, true);
    if (still) frame(performance.now());
  }

  // ---------- the trains ----------
  // A train runs its whole line, edge to edge, easing into each station,
  // waiting there, then easing away; after a while out of sight it comes
  // back the other way.

  let carShape = null;   // the car's outline in units of its height: x 0..length, y -0.5..0.5
  function carUnits() {
    if (carShape) return carShape;
    const p = el("path", { d: CAR_D }, svg);
    const b = p.getBBox(), L = p.getTotalLength();
    const pts = [];
    for (let i = 0; i < 96; i++) {
      const q = p.getPointAtLength((L * i) / 96);
      pts.push([(q.x - b.x) / b.height, (q.y - b.y) / b.height - 0.5]);
    }
    p.remove();
    return (carShape = { pts, length: b.width / b.height });
  }
  const carHeight = () => scene.map.stroke - 2 * CAR_INSET;

  function planTrip(tr, start, midway) {
    const way = tr.trip ? -tr.trip.way : (Math.random() < 0.5 ? 1 : -1);
    const half = (carUnits().length * carHeight()) / 2;
    const from = way > 0 ? half : tr.len - half, to = way > 0 ? tr.len - half : half;
    // stop with the nose just short of each station's ring
    const gap = scene.map.stationRadius + scene.map.stationStroke / 2 + 4 + half;
    const stops = (way > 0 ? tr.stops : tr.stops.slice().reverse()).map((s) => s - way * gap)
      .filter((s) => (s - from) * way > 8 && (to - s) * way > 8);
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
      for (const l of legs) { l.t0 -= shift; l.t1 -= shift; }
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

  // The car's outline bent along its line (as on the map): each point of the
  // design's outline carried to its place along the track and out along its normal.
  function carOutline(tr, s, way) {
    const shape = carUnits(), H = carHeight(), L = shape.length * H, xy = tr.xy, n = tr.len;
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
        const pts = carOutline(tr, where(tr, now), tr.trip.way);
        tr.body.setAttribute("points", pts);
        tr.tint.setAttribute("points", pts);
      }
    }
    if (!still) requestAnimationFrame(frame);
  }

  build();
  if (!still) requestAnimationFrame(frame);

  // a new map when the window changes size by much (not for a phone's address bar coming and going)
  let resizing = 0;
  addEventListener("resize", () => {
    clearTimeout(resizing);
    resizing = setTimeout(() => {
      if (!scene || Math.abs(innerWidth - scene.W) > 40 || Math.abs(innerHeight - scene.H) > 140) build();
    }, 250);
  });
})();
