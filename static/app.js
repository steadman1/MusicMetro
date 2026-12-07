/* Music Metro — draws the server's MetroKit layout and keeps it moving. */
(() => {
  "use strict";

  const SVGNS = "http://www.w3.org/2000/svg";
  const DEFAULT_COLORS = ["#FDE95B", "#E5443A", "#4A93F3", "#2DBE6C", "#B05CE0", "#F58A2A", "#F27FB2", "#2EC4C4"];
  const POLL_MS = 3000;
  const HISTORY_MAX = 22;
  const TRAIN_SPEED = 55;   // layout px per second
  const DWELL_MS = 1100;

  const $ = (id) => document.getElementById(id);
  const els = {
    map: $("map"), legend: $("legend"), tip: $("tip"), empty: $("empty"),
    pill: $("mode-pill"), auth: $("auth-btn"), logout: $("logout-btn"), toast: $("toast"),
    np: $("np"), elapsed: $("np-elapsed"), total: $("np-total"), track: $("np-track"),
    done: $("np-done"), car: $("np-car"), title: $("np-title"), badge: $("np-badge"),
    artist: $("np-artist"), nextBadge: $("next-badge"), nextTitle: $("next-title"),
    nextArtist: $("next-artist"), arr: $("np-arr"), later: $("np-later"), picker: $("color-picker"),
  };

  const params = new URLSearchParams(location.search);
  const forceDemo = params.get("demo") === "1";

  let colors = loadColors();
  let snap = null;          // latest /api/state
  let received = 0;         // performance.now() when snap arrived
  let layout = null;        // current map layout
  let byTrack = {};         // track id -> layout station
  let view = null;          // drawn layer: {root, lines, stations, pulse, labels, trains}
  let trains = [];
  let you = null;           // the now-playing train
  let lineStops = {};       // line id -> {path, len, stops: [s], byTrack: {track: s}}
  let focusLine = null;
  let firstRender = true;
  let legendKey = "";
  let legendItems = [];
  let cam = null;           // current viewBox [x, y, w, h], eased toward camTarget
  let camTarget = null;
  let lastFrame = 0;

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

  function loadColors() {
    try {
      const saved = JSON.parse(localStorage.getItem("mm-colors") || "null");
      if (Array.isArray(saved) && saved.length === DEFAULT_COLORS.length) return saved;
    } catch (_) { /* ignore */ }
    return DEFAULT_COLORS.slice();
  }

  const lineColor = (id) => colors[id % colors.length];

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

  const ease = (t) => 0.5 - Math.cos(Math.PI * t) / 2;

  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    setTimeout(() => { els.toast.hidden = true; }, 6000);
  }

  function lineById(id) {
    return layout && layout.lines.find((l) => l.id === id);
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
      snap = data;
      received = performance.now();
      if (!data.layout.unchanged) {
        layout = data.layout;
        byTrack = Object.fromEntries(layout.stations.map((s) => [s.track, s]));
        renderMap();
      }
      refresh();
    } catch (err) {
      els.pill.className = "pill warn";
      els.pill.textContent = "Offline";
    } finally {
      setTimeout(poll, document.hidden ? 10000 : POLL_MS);
    }
  }

  function refresh() {
    updateHeader();
    updateStations();
    updateCard();
    renderLegend();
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
    legendKey = "";
  });

  // ---------- map ----------

  function drawGrid() {
    let grid = els.map.querySelector("#grid");
    if (grid) return;
    grid = el("g", { id: "grid" }, els.map);
    const [w, h] = layout.grid;
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        el("circle", { class: "grid-dot", cx: layout.padding + x * layout.cell, cy: layout.padding + y * layout.cell, r: 1.1 }, grid);
      }
    }
  }

  function renderMap(quiet) {
    if (!cam) els.map.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
    drawGrid();
    els.empty.hidden = layout.stations.length > 0;

    const before = view ? new Set(Object.keys(view.stations)) : new Set();
    const old = view && view.root;
    const root = el("g", { class: quiet ? "layer" : "layer entering" }, els.map);
    const gLines = el("g", {}, root);
    const gFlow = el("g", {}, root);
    const gTrains = el("g", {}, root);
    const gPulse = el("g", {}, root);
    const gStations = el("g", {}, root);
    const gLabels = el("g", {}, root);

    const lines = {};
    layout.lines.forEach((ln, i) => {
      if (!ln.d) return;
      const p = el("path", { class: "line", d: ln.d, stroke: lineColor(ln.id), "stroke-width": layout.stroke }, gLines);
      lines[ln.id] = p;
      if (firstRender) {
        const len = p.getTotalLength();
        p.style.setProperty("--len", len);
        p.style.strokeDasharray = `${len} ${len}`;
        p.style.animationDelay = `${i * 0.12}s`;
        p.classList.add("draw");
      }
    });

    const stations = {};
    layout.stations.forEach((st, i) => {
      const g = el("g", { class: "station" }, gStations);
      el(st.tag, Object.assign({ class: "shape" }, st.attrs), g);
      el("circle", { class: "hit", cx: st.center[0], cy: st.center[1], r: 13 }, g);
      if (firstRender) {
        g.classList.add("pop");
        g.style.animationDelay = `${0.5 + i * 0.03}s`;
      } else if (!quiet && !before.has(st.track)) {
        g.classList.add("pop");
        g.style.animationDelay = "0.4s";
      }
      const c = lineColor(st.line);
      g.style.setProperty("--flash", c);
      g.style.setProperty("--hover", c);
      g.addEventListener("mouseenter", (e) => showTip(st.track, e));
      g.addEventListener("mousemove", moveTip);
      g.addEventListener("mouseleave", hideTip);
      g.addEventListener("click", () => {
        const t = snap && snap.tracks[st.track];
        if (t && t.url) window.open(t.url, "_blank", "noopener");
      });
      stations[st.track] = { g, st };
    });

    view = { root, lines, stations, gFlow, gTrains, gPulse, gLabels };
    buildTrains();
    frameContent(gLines, gStations);

    if (!quiet) {
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("entering")));
    }
    if (old) {
      if (quiet) old.remove();
      else {
        old.classList.add("leaving");
        setTimeout(() => old.remove(), 1000);
      }
    }
    firstRender = false;
    applyFocus();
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
      const m = 48;
      let w = Math.max(x1 - x0 + 2 * m, 360);
      let h = Math.max(y1 - y0 + 2 * m, 200);
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      camTarget = [cx - w / 2, cy - h / 2, w, h];
    }
    if (!cam) cam = camTarget.slice();
  }

  function updateStations() {
    if (!view || !snap) return;
    for (const [tid, s] of Object.entries(view.stations)) {
      const t = snap.tracks[tid];
      const status = t ? t.status : "played";
      s.g.classList.toggle("now", status === "now");
      s.g.classList.toggle("queued", status === "queued");
      let opacity = 1;
      if (status === "played" && t && t.age != null) opacity = 1 - 0.62 * Math.min(1, t.age / (HISTORY_MAX - 1));
      s.g.style.opacity = opacity;
    }

    // pulse rings + flowing highlight on the now-playing station and line
    view.gPulse.replaceChildren();
    view.gFlow.replaceChildren();
    const nowId = snap.now && snap.now.track;
    const nowSt = nowId && byTrack[nowId];
    if (nowSt) {
      const c = lineColor(nowSt.line);
      for (const cls of ["pulse", "pulse b"]) {
        el("circle", { class: cls, cx: nowSt.center[0], cy: nowSt.center[1], r: layout.stationRadius + 1, stroke: c }, view.gPulse);
      }
      const ln = lineById(nowSt.line);
      if (ln && ln.d) el("path", { class: "line-flow", d: ln.d, "stroke-width": 2 }, view.gFlow);
    }

    drawLabels();
    updateYou();
  }

  // ---------- labels ----------

  function drawLabels() {
    view.gLabels.replaceChildren();
    const want = [];
    if (snap.now && byTrack[snap.now.track]) want.push(["NOW", snap.now.track]);
    if (snap.queue.length && byTrack[snap.queue[0]]) want.push(["NEXT", snap.queue[0]]);
    const placed = [];
    for (const [tag, tid] of want) {
      const st = byTrack[tid];
      const t = snap.tracks[tid];
      const c = lineColor(st.line);
      const g = el("g", { class: "map-label" }, view.gLabels);
      const h = 18;
      const tagText = el("text", { fill: c }, g);
      tagText.textContent = tag;
      const name = el("text", { fill: textOn(c) }, g);
      name.textContent = t.name.length > 34 ? t.name.slice(0, 33) + "…" : t.name;
      const tagW = tagText.getComputedTextLength() + 10;
      const nameW = name.getComputedTextLength() + 12;
      const total = 8 + tagW + nameW;
      const [cx, cy] = st.center;
      let left = cx + 13 + total < layout.width - 2;
      let y = cy - h / 2;
      for (const p of placed) {
        if (Math.abs(p.y - y) < h + 2 && p.left === left) y = p.y + (y >= p.y ? h + 4 : -(h + 4));
      }
      placed.push({ y, left });
      const x0 = left ? cx + 12 : cx - 12 - total;
      // arrow-tag outline pointing at the station
      const pts = left
        ? [[x0, cy], [x0 + 8, y], [x0 + total, y], [x0 + total, y + h], [x0 + 8, y + h]]
        : [[x0, y], [x0 + total - 8, y], [x0 + total, cy], [x0 + total - 8, y + h], [x0, y + h]];
      const poly = el("polygon", { points: pts.map((p) => p.join(",")).join(" "), fill: c, stroke: "#000", "stroke-width": 1.5 }, g);
      g.insertBefore(poly, tagText);
      const tagX = left ? x0 + 8 : x0;
      const box = el("rect", { x: tagX, y: y, width: tagW, height: h, fill: "#000" }, g);
      g.insertBefore(box, tagText);
      tagText.setAttribute("x", tagX + 5);
      tagText.setAttribute("y", y + 12.5);
      name.setAttribute("x", tagX + tagW + 6);
      name.setAttribute("y", y + 12.5);
    }
  }

  // ---------- trains ----------

  function buildTrains() {
    trains = [];
    lineStops = {};
    for (const ln of layout.lines) {
      const path = view.lines[ln.id];
      if (!path) continue;
      const len = path.getTotalLength();
      if (len < 10) continue;
      const samples = [];
      for (let s = 0; s <= len; s += 2) samples.push([s, path.getPointAtLength(s)]);
      const stopsByTrack = {};
      const stops = [];
      for (const st of layout.stations) {
        if (!st.served.includes(ln.id)) continue;
        let best = null;
        for (const [s, p] of samples) {
          const d = Math.hypot(p.x - st.center[0], p.y - st.center[1]);
          if (!best || d < best[1]) best = [s, d];
        }
        if (best && best[1] < layout.stationRadius + 10) {
          stopsByTrack[st.track] = best[0];
          stops.push(best[0]);
        }
      }
      stops.sort((a, b) => a - b);
      const uniq = stops.filter((s, i) => i === 0 || s - stops[i - 1] > 4);
      if (uniq.length < 2) uniq.splice(0, uniq.length, 0, len);
      lineStops[ln.id] = { path, len, stops: uniq, byTrack: stopsByTrack };

      const count = len > 520 ? 2 : 1;
      for (let k = 0; k < count; k++) {
        const g = makeTrain(lineColor(ln.id), false);
        view.gTrains.appendChild(g);
        const idx = Math.floor((k * uniq.length) / count) % uniq.length;
        trains.push({
          line: ln.id, g, path, len, stops: uniq, idx, dir: k % 2 ? -1 : 1,
          state: "dwell", until: performance.now() + 600 + Math.random() * 2400,
          from: uniq[idx], to: uniq[idx], t0: 0, dur: 1, s: uniq[idx],
        });
      }
    }
    you = { g: makeTrain("#fff", true), line: null };
    you.g.style.opacity = 0;
    view.gTrains.appendChild(you.g);
  }

  function makeTrain(color, isYou) {
    const g = el("g", { class: isYou ? "train you" : "train" });
    if (isYou) {
      el("rect", { class: "halo", x: -15, y: -9, width: 30, height: 18, rx: 9, fill: "#fff", opacity: 0.35 }, g);
      el("rect", { class: "body", x: -11, y: -5.5, width: 22, height: 11, rx: 3.5, fill: color }, g);
      el("rect", { class: "win", x: -7, y: -2, width: 11, height: 4, rx: 1.2 }, g);
      el("path", { d: "M6 -2 L9 0 L6 2 Z", fill: "#000" }, g);
    } else {
      el("rect", { class: "body", x: -8, y: -4, width: 16, height: 8, rx: 2.5, fill: "#fff" }, g);
      el("rect", { x: -8, y: -1, width: 16, height: 2, fill: color }, g);
    }
    return g;
  }

  function placeTrain(g, path, len, s) {
    s = Math.max(0, Math.min(len, s));
    const p = path.getPointAtLength(s);
    const a = path.getPointAtLength(Math.max(0, s - 1));
    const b = path.getPointAtLength(Math.min(len, s + 1));
    const deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    g.setAttribute("transform", `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)}) rotate(${deg.toFixed(1)})`);
  }

  function blinkAt(lineId, s) {
    const info = lineStops[lineId];
    if (!info) return;
    for (const [tid, ss] of Object.entries(info.byTrack)) {
      if (Math.abs(ss - s) < 3 && view.stations[tid]) {
        const g = view.stations[tid].g;
        g.style.setProperty("--flash", lineColor(lineId));
        g.classList.add("blink");
        setTimeout(() => g.classList.remove("blink"), 650);
      }
    }
  }

  function stepTrain(tr, now) {
    if (tr.state === "dwell") {
      if (now >= tr.until) {
        let next = tr.idx + tr.dir;
        if (next < 0 || next >= tr.stops.length) {
          tr.dir = -tr.dir;
          next = tr.idx + tr.dir;
        }
        if (next < 0 || next >= tr.stops.length) return;
        tr.from = tr.stops[tr.idx];
        tr.to = tr.stops[next];
        tr.next = next;
        tr.t0 = now;
        tr.dur = Math.max(500, (Math.abs(tr.to - tr.from) / TRAIN_SPEED) * 1000);
        tr.state = "move";
      }
    } else {
      const t = (now - tr.t0) / tr.dur;
      if (t >= 1) {
        tr.idx = tr.next;
        tr.s = tr.to;
        tr.state = "dwell";
        tr.until = now + DWELL_MS;
        blinkAt(tr.line, tr.s);
      } else {
        tr.s = tr.from + (tr.to - tr.from) * ease(t);
      }
    }
    placeTrain(tr.g, tr.path, tr.len, tr.s);
  }

  function updateYou() {
    if (!you) return;
    const nowId = snap && snap.now && snap.now.track;
    const st = nowId && byTrack[nowId];
    const info = st && lineStops[st.line];
    if (!info || info.byTrack[nowId] == null) {
      you.line = null;
      you.g.style.opacity = 0;
    } else {
      you.line = st.line;
      you.info = info;
      const s0 = info.byTrack[nowId];
      const ahead = info.stops.filter((s) => s > s0 + 2);
      const behind = info.stops.filter((s) => s < s0 - 2);
      you.s0 = s0;
      you.s1 = ahead.length ? ahead[0] : behind.length ? behind[behind.length - 1] : s0;
      you.g.querySelector(".body").setAttribute("fill", lineColor(st.line));
      you.g.style.opacity = 1;
    }
    // ambient trains give the now-playing line to your train
    for (const tr of trains) tr.g.style.display = tr.line === you.line ? "none" : "";
    applyFocus();
  }

  // ---------- now playing card ----------

  function currentTrack() {
    return snap && snap.now ? snap.tracks[snap.now.track] : null;
  }

  function elapsedMs() {
    const t = currentTrack();
    if (!t) return 0;
    let e = snap.now.progress_ms;
    if (snap.now.is_playing) e += performance.now() - received;
    return Math.min(e, t.duration_ms || e);
  }

  function updateCard() {
    const t = currentTrack();
    els.np.classList.toggle("idle", !t);
    if (t) {
      els.title.textContent = t.name;
      if (t.url) els.title.href = t.url; else els.title.removeAttribute("href");
      badge(els.badge, t.id);
      els.artist.textContent = t.artists.join(", ") + (t.album ? ` — ${t.album}` : "");
      els.total.textContent = fmt(t.duration_ms);
      const st = byTrack[t.id];
      els.np.querySelector(".np-bar").style.setProperty("--c", st ? lineColor(st.line) : "#FDE95B");
    } else {
      els.title.textContent = "No train in service";
      els.title.removeAttribute("href");
      els.badge.textContent = "—";
      els.badge.style.setProperty("--c", "#d0d0d0");
      const last = snap && snap.history.length ? snap.tracks[snap.history[0]] : null;
      els.artist.textContent = last ? `Last stop: ${last.name} — ${last.artist}` : "Start playing on Spotify";
      els.total.textContent = "0:00";
    }

    const nextId = snap && snap.queue[0];
    const next = nextId && snap.tracks[nextId];
    if (next) {
      badge(els.nextBadge, nextId);
      els.nextTitle.textContent = next.name;
      els.nextArtist.textContent = next.artists.join(", ");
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
      b.title = `${lt.name} — ${lt.artists.join(", ")}`;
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
    const w = els.track.clientWidth;
    const x = (w - 34) * p;
    els.car.style.left = `${x}px`;
    els.done.style.width = `${x + 2}px`;
    els.arr.textContent = t ? `Arr ${fmt(dur - e)}` : "Arr —";

    if (you && you.line != null && t) {
      placeTrain(you.g, you.info.path, you.info.len, you.s0 + (you.s1 - you.s0) * p);
    }
  }

  // ---------- legend ----------

  function renderLegend() {
    if (!layout) return;
    const key = layout.version + colors.join() + layout.lines.map((l) => l.name).join();
    if (key === legendKey) return;
    legendKey = key;
    const shown = new Set(legendItems.map((it) => it.id));
    els.legend.replaceChildren();
    legendItems = [];
    layout.lines.forEach((ln, i) => {
      const c = lineColor(ln.id);
      const item = html("div", "leg", null, els.legend);
      item.setAttribute("role", "button");
      item.tabIndex = 0;
      item.style.setProperty("--c", c);
      item.style.setProperty("--t", textOn(c));
      if (!shown.has(ln.id)) {
        item.classList.add("new");
        item.style.animationDelay = `${(shown.size ? 0.4 : 0) + i * 0.05}s`;
      }
      const label = ln.name + (ln.artists.length > 1 ? ` +${ln.artists.length - 1}` : "");
      item.title = `${ln.artists.join(", ")} · ${ln.stations.length} station${ln.stations.length === 1 ? "" : "s"}. Click to focus this line.`;
      const bar = html("div", "leg-bar", null, item);
      html("div", "leg-text", label, bar);
      const inv = html("div", "leg-inv", label, bar);
      html("span", "leg-count", `${ln.letter}·${ln.stations.length}`, bar);
      const stop = html("button", "leg-stop", null, item);
      stop.type = "button";
      stop.title = "Change line colour";
      stop.setAttribute("aria-label", `Change colour of the ${ln.name} line`);
      stop.addEventListener("click", (e) => {
        e.stopPropagation();
        els.picker.value = c;
        els.picker.dataset.slot = ln.id;
        els.picker.click();
      });
      item.addEventListener("click", () => {
        focusLine = focusLine === ln.id ? null : ln.id;
        applyFocus();
      });
      item.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); item.click(); } });
      if (focusLine === ln.id) item.classList.add("focus");
      legendItems.push({ id: ln.id, item, inv, bar });
    });
    if (focusLine != null && !lineById(focusLine)) focusLine = null;
    applyFocus();
  }

  els.picker.addEventListener("input", () => {
    const slot = Number(els.picker.dataset.slot);
    colors[slot] = els.picker.value;
    localStorage.setItem("mm-colors", JSON.stringify(colors));
    if (layout) renderMap(true);
    refresh();
  });

  function tickLegend() {
    for (const it of legendItems) {
      let frac = null;
      if (you && you.line === it.id && currentTrack()) {
        frac = elapsedMs() / (currentTrack().duration_ms || 1);
      } else {
        const tr = trains.find((t) => t.line === it.id);
        if (tr) frac = tr.s / tr.len;
      }
      const w = it.bar.clientWidth - 54;
      it.inv.style.setProperty("--x", `${Math.max(0, w * (frac == null ? 0 : frac))}px`);
    }
  }

  function applyFocus() {
    if (!view) return;
    els.map.classList.toggle("dim", focusLine != null);
    els.legend.classList.toggle("has-focus", focusLine != null);
    for (const [id, p] of Object.entries(view.lines)) p.classList.toggle("focus", Number(id) === focusLine);
    for (const s of Object.values(view.stations)) s.g.classList.toggle("focus", s.st.served.includes(focusLine));
    for (const tr of trains) tr.g.classList.toggle("focus", tr.line === focusLine);
    if (you) you.g.classList.toggle("focus", you.line === focusLine);
    for (const it of legendItems) it.item.classList.toggle("focus", it.id === focusLine);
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
    const b = html("span", "badge", null, top);
    b.style.cssText = "width:34px;height:34px;font-size:13px";
    badge(b, tid);
    html("div", "tip-title", t.name, top);
    html("div", "tip-meta", t.artists.join(", ") + (t.album ? ` — ${t.album}` : ""), els.tip);
    let foot;
    if (t.status === "now") foot = "Now playing";
    else if (t.status === "queued") foot = `Arriving · #${t.queue_pos + 1} in queue`;
    else foot = t.played_at ? `Departed ${ago(t.played_at)}` : "Departed";
    const transfers = st.served.filter((id) => id !== st.line).map((id) => lineById(id)).filter(Boolean);
    if (transfers.length) foot += ` · Change for ${transfers.map((l) => l.name).join(", ")}`;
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
    for (const tr of trains) if (tr.g.style.display !== "none") stepTrain(tr, now);
    if (snap) tickCard();
    tickLegend();
    requestAnimationFrame(frame);
  }

  // ---------- start ----------

  const authError = params.get("auth_error");
  if (authError) {
    toast(`Spotify sign-in failed (${authError}). Try again.`);
    history.replaceState(null, "", location.pathname + (forceDemo ? "?demo=1" : ""));
  }
  poll();
  requestAnimationFrame(frame);
})();
