/* Music Metro — draws the server's MetroKit layout and keeps it moving. */
(() => {
  "use strict";

  const SVGNS = "http://www.w3.org/2000/svg";
  // The mockup's yellow, red and blue first, then five more in the same key.
  const COLORS = ["#fbea55", "#e03d33", "#4793f7", "#2fbf71", "#9b5de5", "#f7882f", "#f06fb0", "#2ec4c4"];
  const POLL_MS = 3000;
  // The car is the mockup's tag: 24px tall inside a 28px line, a 41px body
  // and a 12px point, so 53px long.
  const CAR = { body: 41, point: 12, inset: 2 };
  const LABEL_PAD = 7;      // space between a line's start and its song name
  const ZOOM_MIN_W = 240;   // narrowest view, in map px (most zoomed in)

  const $ = (id) => document.getElementById(id);
  const els = {
    map: $("map"), tip: $("tip"), empty: $("empty"),
    pill: $("mode-pill"), auth: $("auth-btn"), logout: $("logout-btn"), toast: $("toast"),
    np: $("np"), bar: $("np-bar"), elapsed: $("np-elapsed"), track: $("np-track"),
    hatch: $("np-hatch"), carEdge: $("np-car-edge"), car: $("np-car"), title: $("np-title"), badge: $("np-badge"), fit: $("fit-btn"),
    artist: $("np-artist"), nextBadge: $("next-badge"), nextTitle: $("next-title"),
    nextArtist: $("next-artist"), arr: $("np-arr"), later: $("np-later"),
  };

  const params = new URLSearchParams(location.search);
  const forceDemo = params.get("demo") === "1";

  let snap = null;          // latest /api/state
  let received = 0;         // performance.now() when snap arrived
  let layout = null;        // current map layout
  let byTrack = {};         // track id -> layout station
  let view = null;          // the drawn layer
  let layerCount = 0;       // keeps element ids unique while layers cross-fade
  let firstRender = true;
  let cam = null;           // current viewBox [x, y, w, h], eased toward camTarget
  let camTarget = null;
  let lastFrame = 0;
  let userView = false;     // the user has zoomed or moved the map: stop auto-fitting
  let dragged = false;      // the last pointer press moved the map (so it isn't a click)
  let arrivedUntil = 0;     // performance.now() until which the card says "Arrived"

  // ---------- helpers ----------

  function el(tag, attrs, parent) {
    const node = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) node.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(node);
    return node;
  }

  function html(tag, cls, text, parent) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }

  const lineColor = (slot) => COLORS[slot % COLORS.length];

  function textOn(hex) {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    const lum = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    return lum > 0.4 ? "#000" : "#fff";
  }

  function fmt(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 90) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  }

  const byArtist = (t) => `& ${t.artists.join(", ")}`;

  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    setTimeout(() => { els.toast.hidden = true; }, 6000);
  }

  function badge(node, tid) {
    const st = byTrack[tid];
    const c = st ? lineColor(st.line) : "#d0d0d0";
    node.textContent = st ? st.code : "—";
    node.style.setProperty("--c", c);
    node.style.setProperty("--t", textOn(c));
  }

  // ---------- polling ----------

  async function poll() {
    try {
      const q = new URLSearchParams();
      if (layout) q.set("have", layout.version);
      if (forceDemo) q.set("demo", "1");
      const res = await fetch("/api/state?" + q.toString(), { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const prevId = snap && snap.now ? snap.now.track : null;
      const shown = prevId ? elapsedMs() : 0;
      snap = data;
      received = performance.now();
      const nowId = data.now ? data.now.track : null;
      drift = 0;
      if (nowId && nowId === prevId) {
        const d = shown - rawElapsed();
        if (Math.abs(d) < 2500) { drift = d; driftAt = received; }
      }
      // the train reached the next station: "Arrived" for 10 seconds
      if (nowId && prevId && nowId !== prevId) arrivedUntil = received + 10000;
      if (!data.layout.unchanged) {
        layout = data.layout;
        byTrack = Object.fromEntries(layout.stations.map((s) => [s.track, s]));
        renderMap();
      }
      updateHeader();
      updateStations();
      updateCard();
    } catch (err) {
      els.pill.className = "pill warn";
      els.pill.textContent = "Offline";
    } finally {
      setTimeout(poll, document.hidden ? 10000 : POLL_MS);
    }
  }

  // ---------- header ----------

  function updateHeader() {
    if (snap.mode === "spotify") {
      els.pill.className = snap.error ? "pill warn" : "pill live";
      els.pill.textContent = snap.error ? "Spotify error" : "Live";
      els.pill.title = snap.error || "Live from your Spotify account";
    } else {
      els.pill.className = "pill demo";
      els.pill.textContent = "Demo";
      els.pill.title = "An invented listening session. Connect Spotify to see yours.";
    }
    els.auth.hidden = snap.authed;
    els.logout.hidden = !snap.authed;
    if (!snap.configured) {
      els.auth.setAttribute("aria-disabled", "true");
      els.auth.title = "Set SPOTIFY_CLIENT_ID in .env and restart the server";
    }
  }

  els.logout.addEventListener("click", async () => {
    await fetch("/logout", { method: "POST" });
    layout = null;
  });

  // ---------- map ----------

  function drawGrid() {
    if (els.map.querySelector("#grid")) return;
    const grid = el("g", { id: "grid" }, els.map);
    const [w, h] = layout.grid;
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        el("circle", { class: "grid-dot", cx: layout.padding + x * layout.cell, cy: layout.padding + y * layout.cell, r: 1.6 }, grid);
      }
    }
  }

  // Path length at the point of a sampled path nearest to (x, y).
  function nearestLength(samples, x, y) {
    let best = null;
    for (const [s, p] of samples) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (!best || d < best[1]) best = [s, d];
    }
    return best ? best[0] : 0;
  }

  // Shorten a label with an ellipsis until it fits `avail` px of its line.
  function fitLabel(text, tp, avail) {
    const full = tp.textContent;
    if (avail < 24) { tp.textContent = ""; return; }
    let n = full.length;
    while (n > 1 && text.getComputedTextLength() > avail) {
      n -= 1;
      tp.textContent = full.slice(0, n).trimEnd() + "…";
    }
  }

  function renderMap() {
    const uid = ++layerCount;
    if (!cam) els.map.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
    els.map.style.setProperty("--station-stroke", layout.stationStroke);
    drawGrid();
    els.empty.hidden = layout.stations.length > 0;

    const before = view ? new Set(Object.keys(view.stations)) : new Set();
    const old = view && view.root;
    const root = el("g", { class: "layer entering" }, els.map);
    const defs = el("defs", {}, root);
    const gLines = el("g", {}, root);
    const gLabels = el("g", {}, root);
    const gCar = el("g", { class: "car" }, root);
    const gPulse = el("g", {}, root);
    const gStations = el("g", {}, root);

    const R = layout.stationRadius;
    const legs = {};
    layout.lines.forEach((ln, i) => {
      if (!ln.d) return;
      const c = lineColor(ln.slot);
      const path = el("path", { class: "line", d: ln.d, stroke: c, "stroke-width": layout.stroke }, gLines);
      const len = path.getTotalLength();
      if (firstRender) {
        path.style.setProperty("--len", len);
        path.style.strokeDasharray = `${len} ${len}`;
        path.style.animationDelay = `${i * 0.06}s`;
        path.classList.add("draw");
      }

      // the song's name along its line, always reading left to right
      const dx = ln.end[0] - ln.start[0];
      const dy = ln.end[1] - ln.start[1];
      const flip = dx < -1 || (Math.abs(dx) <= 1 && dy < 0);
      const pid = `mm-lp-${uid}-${ln.id}`;
      el("path", { id: pid, d: flip ? ln.d_rev : ln.d }, defs);
      const text = el("text", { class: "leg-label", fill: textOn(c), dy: "0.357em" }, gLabels);
      const stationEdge = R + layout.stationStroke / 2;
      // the name starts beside the song's own station, as in the mockup, so the
      // car sweeps through it as the song plays
      const from = stationEdge + LABEL_PAD;
      const tp = el("textPath", flip
        ? { href: `#${pid}`, startOffset: len - from, "text-anchor": "end" }
        : { href: `#${pid}`, startOffset: from }, text);
      const t = snap.tracks[ln.track];
      tp.textContent = t ? t.name : "";
      fitLabel(text, tp, len - 2 * (stationEdge + LABEL_PAD));
      if (firstRender) {
        text.classList.add("label-in");
        text.style.animationDelay = `${1.2 + i * 0.06}s`;
      }

      const samples = [];
      for (let s = 0; s <= len; s += 2) samples.push([s, path.getPointAtLength(s)]);
      const a = byTrack[ln.track];
      const b = byTrack[ln.to];
      legs[ln.id] = {
        ln, path, len, text, color: c,
        sA: a ? nearestLength(samples, a.center[0], a.center[1]) : 0,
        sB: b ? nearestLength(samples, b.center[0], b.center[1]) : len,
      };
    });

    const stations = {};
    layout.stations.forEach((st, i) => {
      const g = el("g", { class: "station" }, gStations);
      el(st.tag, Object.assign({ class: "shape" }, st.attrs), g);
      el("circle", { class: "hit", cx: st.center[0], cy: st.center[1], r: R + 6 }, g);
      if (firstRender) {
        g.classList.add("pop");
        g.style.animationDelay = `${0.5 + i * 0.03}s`;
      } else if (!before.has(st.track)) {
        g.classList.add("pop");
        g.style.animationDelay = "0.4s";
      }
      g.style.setProperty("--hover", lineColor(st.line));
      g.addEventListener("mouseenter", (e) => showTip(st.track, e));
      g.addEventListener("mousemove", moveTip);
      g.addEventListener("mouseleave", hideTip);
      g.addEventListener("click", () => {
        if (dragged) return;
        const t = snap && snap.tracks[st.track];
        if (t && t.url) window.open(t.url, "_blank", "noopener");
      });
      stations[st.track] = { g, st };
    });

    // the car: an arrow tag riding a line, showing its name in reverse colours
    const clipId = `mm-car-${uid}`;
    const clip = el("clipPath", { id: clipId }, defs);
    const shape = carShape();
    const clipShape = el("polygon", { points: shape }, clip);
    const carBody = el("polygon", { class: "car-body", points: shape }, gCar);
    gCar.style.opacity = 0;
    const car = { g: gCar, body: carBody, clipShape, clipId, inv: null, leg: null };

    view = { root, legs, stations, gPulse, car };
    frameContent(gLines, gStations);

    // a timer, not an animation frame: frames pause in background tabs
    setTimeout(() => root.classList.remove("entering"), 30);
    if (old) {
      old.classList.add("leaving");
      setTimeout(() => old.remove(), 1200);
    }
    firstRender = false;
  }

  function carShape() {
    const h = layout.stroke / 2 - CAR.inset;
    const l = (CAR.body + CAR.point) / 2;
    const k = l - CAR.point;
    return [[-l, -h], [k, -h], [l, 0], [k, h], [-l, h]].map((p) => p.join(",")).join(" ");
  }

  // Fit the camera to the stations in use, so the network fills the screen
  // however small it is; frame() eases the viewBox toward it.
  function frameContent(gLines, gStations) {
    const boxes = [gLines, gStations].map((g) => g.getBBox()).filter((b) => b.width || b.height);
    if (!boxes.length) {
      camTarget = [0, 0, layout.width, layout.height];
    } else {
      const x0 = Math.min(...boxes.map((b) => b.x));
      const y0 = Math.min(...boxes.map((b) => b.y));
      const x1 = Math.max(...boxes.map((b) => b.x + b.width));
      const y1 = Math.max(...boxes.map((b) => b.y + b.height));
      const m = 80;
      const w = Math.max(x1 - x0 + 2 * m, 900);
      const h = Math.max(y1 - y0 + 2 * m, 500);
      camTarget = [(x0 + x1) / 2 - w / 2, (y0 + y1) / 2 - h / 2, w, h];
    }
    fitTarget = fitAspect(camTarget);
    if (userView) camTarget = cam.slice();
    else camTarget = fitTarget.slice();
    if (!cam) {
      cam = camTarget.slice();
      els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
    }
  }

  // ---------- zoom and pan ----------

  let fitTarget = null;

  // Grow a view box to the map element's shape, so map px scale evenly.
  function fitAspect(box) {
    const r = els.map.getBoundingClientRect();
    if (!r.width || !r.height) return box.slice();
    let [x, y, w, h] = box;
    const aspect = r.width / r.height;
    if (w / h < aspect) { const nw = h * aspect; x -= (nw - w) / 2; w = nw; }
    else { const nh = w / aspect; y -= (nh - h) / 2; h = nh; }
    return [x, y, w, h];
  }

  function toMap(clientX, clientY) {
    const r = els.map.getBoundingClientRect();
    return [cam[0] + ((clientX - r.left) / r.width) * cam[2], cam[1] + ((clientY - r.top) / r.height) * cam[3]];
  }

  function setView(box) {
    cam = box.slice();
    camTarget = box.slice();
    els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
    if (!userView) { userView = true; els.fit.hidden = false; }
  }

  // Zoom by `factor` (> 1 zooms in) keeping the map point under (clientX, clientY) still.
  function zoomAt(clientX, clientY, factor) {
    if (!cam) return;
    const maxW = layout ? layout.width * 1.6 : 4000;
    const w = Math.min(maxW, Math.max(ZOOM_MIN_W, cam[2] / factor));
    const f = cam[2] / w;
    const [mx, my] = toMap(clientX, clientY);
    const h = cam[3] / f;
    setView([mx - (mx - cam[0]) / f, my - (my - cam[1]) / f, w, h]);
  }

  function panBy(dxPx, dyPx) {
    const r = els.map.getBoundingClientRect();
    setView([cam[0] - (dxPx / r.width) * cam[2], cam[1] - (dyPx / r.height) * cam[3], cam[2], cam[3]]);
  }

  function resetView() {
    userView = false;
    els.fit.hidden = true;
    if (fitTarget) camTarget = fitAspect(fitTarget);
  }

  // Scroll wheel or trackpad: scrolling and pinching (which browsers send as a
  // ctrl + wheel) both zoom.
  els.map.addEventListener("wheel", (e) => {
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    const speed = e.ctrlKey ? 0.012 : 0.0022;
    zoomAt(e.clientX, e.clientY, Math.exp(-dy * speed));
  }, { passive: false });

  // Safari's trackpad pinch
  let gestureScale = 1;
  els.map.addEventListener("gesturestart", (e) => { e.preventDefault(); gestureScale = 1; });
  els.map.addEventListener("gesturechange", (e) => {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, e.scale / gestureScale);
    gestureScale = e.scale;
  });

  // Drag (mouse or one finger) moves the map; two fingers pinch-zoom it.
  const pointers = new Map();
  let pinch = null;
  els.map.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) dragged = false;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  });
  els.map.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (pointers.size === 1) {
      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      if (!dragged && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 3) return;
      if (!dragged) {
        dragged = true;
        els.map.setPointerCapture(e.pointerId);
        els.map.classList.add("dragging");
        hideTip();
      }
      panBy(dx, dy);
      pointers.set(e.pointerId, cur);
    } else if (pointers.size === 2 && pinch) {
      pointers.set(e.pointerId, cur);
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      dragged = true;
      panBy(mid.x - pinch.x, mid.y - pinch.y);
      if (pinch.d > 0) zoomAt(mid.x, mid.y, d / pinch.d);
      pinch = { d, x: mid.x, y: mid.y };
    }
  });
  function endPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!pointers.size) els.map.classList.remove("dragging");
  }
  els.map.addEventListener("pointerup", endPointer);
  els.map.addEventListener("pointercancel", endPointer);
  els.map.addEventListener("dblclick", resetView);
  els.fit.addEventListener("click", resetView);
  window.addEventListener("resize", () => {
    scaleCard();
    if (cam) setViewQuiet(fitAspect(cam));
    if (!userView && fitTarget) camTarget = fitAspect(fitTarget);
  });

  function setViewQuiet(box) {
    cam = box.slice();
    if (userView) camTarget = box.slice();
    els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
  }

  // The card keeps the mockup's 686px layout; on narrow screens it is scaled down.
  function scaleCard() {
    // body width, not innerWidth: on phones the unscaled card can widen the
    // layout viewport and make innerWidth report more than the screen
    const k = Math.min(1, (document.body.clientWidth - 24) / 690);
    els.np.style.zoom = k < 1 ? String(k) : "";
  }

  function updateStations() {
    if (!view || !snap) return;
    for (const [tid, s] of Object.entries(view.stations)) {
      const t = snap.tracks[tid];
      s.g.classList.toggle("now", !!t && t.status === "now");
    }
    // pulse rings on the now-playing station
    view.gPulse.replaceChildren();
    const nowSt = snap.now && byTrack[snap.now.track];
    if (nowSt) {
      for (const cls of ["pulse", "pulse b"]) {
        el("circle", { class: cls, cx: nowSt.center[0], cy: nowSt.center[1], r: layout.stationRadius + 1, stroke: lineColor(nowSt.line) }, view.gPulse);
      }
    }
  }

  // ---------- the car ----------

  // Where the car is: on the now-playing song's own line (which runs to the
  // next song's station) while it plays, or parked at the end of the line into
  // the now-playing station when nothing is queued after it.
  function carPosition() {
    const nowId = snap && snap.now && snap.now.track;
    if (!nowId || !view) return null;
    const legs = Object.values(view.legs);
    const out = legs.find((l) => l.ln.track === nowId);
    if (out) {
      const t = currentTrack();
      return { leg: out, p: t ? Math.min(1, elapsedMs() / (t.duration_ms || 1)) : 0 };
    }
    const into = legs.find((l) => l.ln.to === nowId);
    return into ? { leg: into, p: 1 } : null;
  }

  function placeAt(path, len, s, flip) {
    s = Math.max(0, Math.min(len, s));
    const p = path.getPointAtLength(s);
    const a = path.getPointAtLength(Math.max(0, s - 1));
    const b = path.getPointAtLength(Math.min(len, s + 1));
    let deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    if (flip) deg += 180;
    return `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)}) rotate(${deg.toFixed(1)})`;
  }

  function tickCar() {
    if (!view) return;
    const car = view.car;
    const pos = carPosition();
    if (!pos) {
      car.g.style.opacity = 0;
      return;
    }
    const { leg, p } = pos;
    if (car.leg !== leg) {
      // a new line: take on its colours and a reversed-colour copy of its name
      car.leg = leg;
      car.body.setAttribute("fill", textOn(leg.color));
      if (car.inv) car.inv.remove();
      car.inv = leg.text.cloneNode(true);
      car.inv.removeAttribute("style");
      car.inv.removeAttribute("class");
      car.inv.setAttribute("class", "leg-label");
      car.inv.setAttribute("fill", leg.color);
      car.inv.setAttribute("clip-path", `url(#${car.clipId})`);
      car.g.appendChild(car.inv);
    }
    const s = leg.sA + (leg.sB - leg.sA) * p;
    const tf = placeAt(leg.path, leg.len, s, leg.sB < leg.sA);
    car.body.setAttribute("transform", tf);
    car.clipShape.setAttribute("transform", tf);
    car.g.style.opacity = 1;
  }

  // ---------- now playing card ----------

  function currentTrack() {
    return snap && snap.now ? snap.tracks[snap.now.track] : null;
  }

  // Playback position as the latest poll reports it, run forward on the local clock.
  function rawElapsed() {
    let e = snap.now.progress_ms;
    if (snap.now.is_playing) e += performance.now() - received;
    return e;
  }

  // Each poll's position is a little off from the local clock (network delay),
  // so instead of jumping, the difference is eased out over about a second.
  let drift = 0;
  let driftAt = 0;
  function elapsedMs() {
    const t = currentTrack();
    if (!t) return 0;
    const e = rawElapsed() + drift * Math.exp(-(performance.now() - driftAt) / 400);
    return Math.max(0, Math.min(e, t.duration_ms || e));
  }

  function updateCard() {
    const t = currentTrack();
    els.np.classList.toggle("idle", !t);
    if (t) {
      els.title.textContent = t.name;
      if (t.url) els.title.href = t.url; else els.title.removeAttribute("href");
      badge(els.badge, t.id);
      els.artist.textContent = byArtist(t) + (t.album ? `—${t.album}` : "");
      const st = byTrack[t.id];
      els.bar.style.setProperty("--c", st ? lineColor(st.line) : COLORS[0]);
    } else {
      els.title.textContent = "No train in service";
      els.title.removeAttribute("href");
      els.badge.textContent = "—";
      els.badge.style.setProperty("--c", "#d0d0d0");
      const last = snap && snap.history.length ? snap.tracks[snap.history[0]] : null;
      els.artist.textContent = last ? `Last stop: ${last.name} ${byArtist(last)}` : "Start playing on Spotify";
    }

    const nextId = snap && snap.queue[0];
    const next = nextId && snap.tracks[nextId];
    if (next) {
      badge(els.nextBadge, nextId);
      els.nextTitle.textContent = next.name;
      els.nextArtist.textContent = byArtist(next);
    } else {
      els.nextBadge.textContent = "—";
      els.nextBadge.style.setProperty("--c", "#d0d0d0");
      els.nextTitle.textContent = "End of the line";
      els.nextArtist.textContent = t ? "Nothing queued" : "";
    }

    els.later.replaceChildren();
    for (const tid of (snap ? snap.queue.slice(1, 4) : [])) {
      const b = html("span", "badge", null, els.later);
      badge(b, tid);
      const lt = snap.tracks[tid];
      b.title = `${lt.name} ${byArtist(lt)}`;
    }
    els.later.hidden = !els.later.children.length;
    tickCard();
  }

  function tickCard() {
    const t = currentTrack();
    const dur = t ? t.duration_ms || 1 : 1;
    const e = elapsedMs();
    const p = t ? Math.max(0, Math.min(1, e / dur)) : 0;
    els.elapsed.textContent = fmt(e);
    // sub-pixel moves on the compositor, so the car glides instead of stepping
    const x = (els.track.clientWidth - 35) * p;
    const tf = `translate3d(${x.toFixed(2)}px, 0, 0)`;
    els.car.style.transform = tf;
    els.carEdge.style.transform = tf;
    // the stripes stay put; only the part the car has passed is cut away
    els.hatch.style.clipPath = `inset(0 0 0 ${(x + 31).toFixed(2)}px)`;

    const left = dur - e;
    const arrived = performance.now() < arrivedUntil;
    const text = arrived ? "Arrived" : t ? `Arr ${fmt(left)}` : "Arr —";
    if (els.arr.textContent !== text) els.arr.textContent = text;
    els.arr.classList.toggle("blink", arrived || (!!t && left <= 5000));
  }

  // ---------- tooltip ----------

  function showTip(tid, e) {
    const t = snap && snap.tracks[tid];
    const st = byTrack[tid];
    if (!t || !st) return;
    const c = lineColor(st.line);
    els.tip.replaceChildren();
    els.tip.style.setProperty("--c", c);
    els.tip.style.setProperty("--t", textOn(c));
    const top = html("div", "tip-top", null, els.tip);
    const b = html("span", "badge tip-badge", null, top);
    badge(b, tid);
    html("div", "tip-title", t.name, top);
    html("div", "tip-meta", byArtist(t) + (t.album ? `—${t.album}` : ""), els.tip);
    let foot;
    if (t.status === "now") foot = "Now playing";
    else if (t.status === "queued") foot = `Arriving · #${t.queue_pos + 1} in queue`;
    else foot = t.played_at ? `Departed ${ago(t.played_at)}` : "Departed";
    html("div", "tip-foot", foot, els.tip);
    els.tip.hidden = false;
    moveTip(e);
  }

  function moveTip(e) {
    const r = els.tip.getBoundingClientRect();
    let x = e.clientX + 16;
    let y = e.clientY + 16;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 16;
    if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 16;
    els.tip.style.left = `${x}px`;
    els.tip.style.top = `${y}px`;
  }

  function hideTip() { els.tip.hidden = true; }

  // ---------- frame loop ----------

  function frame(now) {
    const dt = Math.min(100, now - (lastFrame || now));
    lastFrame = now;
    if (cam && camTarget) {
      const k = 1 - Math.exp(-dt / 450);
      let moving = false;
      for (let i = 0; i < 4; i++) {
        const d = camTarget[i] - cam[i];
        if (Math.abs(d) > 0.05) moving = true;
        cam[i] += d * k;
      }
      if (moving || !els.map.dataset.cam) {
        els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
        els.map.dataset.cam = "1";
      }
    }
    if (snap) {
      tickCard();
      tickCar();
    }
    requestAnimationFrame(frame);
  }

  // ---------- start ----------

  const authError = params.get("auth_error");
  if (authError) {
    toast(`Spotify sign-in failed (${authError}). Try again.`);
    history.replaceState(null, "", location.pathname + (forceDemo ? "?demo=1" : ""));
  }
  scaleCard();
  poll();
  requestAnimationFrame(frame);
})();
