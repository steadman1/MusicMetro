/* Music Metro — draws the server's MetroKit layout and keeps it moving. */
(() => {
  "use strict";

  const SVGNS = "http://www.w3.org/2000/svg";
  // The lines' colours, their text colours and the car's shading: the light
  // mode's or the dark mode's (theme.js, which also keeps the choice)
  let COLORS, TEXT_ON, CAR_ON;
  function usePalette() {
    const p = window.MMTheme.palette();
    COLORS = p.colors;
    TEXT_ON = p.textOn;
    CAR_ON = p.carOn;
  }
  usePalette();
  // the grey of a song circle with no line (yet)
  const noLineGrey = () => (window.MMTheme.dark ? "#3a3a3a" : "#d0d0d0");
  const POLL_MS = 3000;
  // The car on the map: the design's tag (an 8-unit-tall outline, corners of
  // radius 1 at the back and 3 at the front shoulders), 4.5px in from each
  // edge of its 28px line, so 19px tall and about 56px long.
  const CAR_INSET = 4.5;
  const CAR_D = "M0 1C0 0.447715 0.447715 0 1 0H17.1509C17.7061 0 18.2503 0.154057 18.7232 0.445025L23.1161 3.14834C23.7506 3.53883 23.7506 4.46117 23.1161 4.85166L18.7232 7.55498C18.2503 7.84594 17.7061 8 17.1509 8H1C0.447716 8 0 7.55228 0 7V1Z";
  const ZOOM_MIN_W = 240;   // narrowest view, in map px (most zoomed in)
  const ZOOM_MAX_W = 9000;  // widest view, in map px (most zoomed out), at most
  const ZOOM_MARGIN = 600;  // ... or the whole network and this much around it, if that's less
                            // (also how far past the network the camera may go; VIEW_MARGIN_PX in layout.py)

  // The part of the map the camera may show: the network and a margin. The
  // view never goes past its edges (when it's wider than that, it centres on it).
  let boundsFor = null, boundsMemo = null;   // worked out once per map
  function mapBounds() {
    if (!layout || !layout.stations.length) return null;
    if (boundsFor === layout) return boundsMemo;
    boundsFor = layout;
    boundsMemo = measureBounds();
    return boundsMemo;
  }
  function measureBounds() {
    const xs = layout.stations.map((s) => s.center[0]);
    const ys = layout.stations.map((s) => s.center[1]);
    const x0 = Math.min(...xs) - ZOOM_MARGIN, y0 = Math.min(...ys) - ZOOM_MARGIN;
    return { x: x0, y: y0, w: Math.max(...xs) + ZOOM_MARGIN - x0, h: Math.max(...ys) + ZOOM_MARGIN - y0 };
  }

  // The header and the Now Playing card float over the top and bottom of the
  // map, so the camera may go that much further up and down: every station
  // can be brought out from under them. Zoomed out past the map, it centres
  // in the clear area between them.
  // `from` is the view now: a move may always head back toward the map, and is
  // never pulled further than where it already is. So when the map changes
  // under a view that's past its new edges, nothing jumps; it just can't go
  // any further out.
  function clampView(box, from = cam) {
    const b = mapBounds();
    if (!b || !box) return box;
    let [x, y, w, h] = box;
    const { r, top, bottom, fy } = clearArea();
    const k = r.height ? h / r.height : 1;   // map px per screen px
    let x0 = b.x, x1 = b.x + b.w;
    let y0 = b.y - top * k, y1 = b.y + b.h + bottom * k;
    if (from) {   // wherever the view already is counts as inside
      x0 = Math.min(x0, from[0]); x1 = Math.max(x1, from[0] + from[2]);
      y0 = Math.min(y0, from[1]); y1 = Math.max(y1, from[1] + from[3]);
    }
    x = w >= x1 - x0 ? (from ? from[0] + (from[2] - w) / 2 : b.x + (b.w - w) / 2) : Math.min(Math.max(x, x0), x1 - w);
    y = h >= y1 - y0 ? (from ? from[1] + (from[3] - h) / 2 : b.y + b.h / 2 - h * fy) : Math.min(Math.max(y, y0), y1 - h);
    return [x, y, w, h];
  }

  // How far out the view may go: the network and a margin, or ZOOM_MAX_W.
  function maxViewWidth() {
    if (!layout || !layout.stations.length) return ZOOM_MAX_W;
    const xs = layout.stations.map((s) => s.center[0]);
    const ys = layout.stations.map((s) => s.center[1]);
    const r = clearArea().r;   // the map's box (measured once a frame)
    const aspect = r.width && r.height ? r.width / r.height : 1.6;
    const w = Math.max(Math.max(...xs) - Math.min(...xs), (Math.max(...ys) - Math.min(...ys)) * aspect) + 2 * ZOOM_MARGIN;
    return Math.max(ZOOM_MIN_W * 4, Math.min(ZOOM_MAX_W, w));
  }
  const FRAME_QUEUE = 5;    // queued songs kept in view (the queue can run to 20)
  const FRAME_HISTORY = 6;  // recent songs kept in view along with the current one and the queue

  const $ = (id) => document.getElementById(id);
  const els = {
    map: $("map"), tip: $("tip"), empty: $("empty"),
    pill: $("mode-pill"), connect: $("connect-btn"), spotifySideBtn: $("spotify-side-btn"), logout: $("logout-btn"), toast: $("toast"),
    np: $("np"), bar: $("np-bar"), elapsed: $("np-elapsed"), track: $("np-track"),
    hatch: $("np-hatch"), carEdge: $("np-car-edge"), car: $("np-car"), title: $("np-title"), badge: $("np-badge"),
    play: $("play-btn"), paused: $("np-paused"), length: $("np-length"),
    sideBtn: $("side-btn"), side: $("side"), sideBackdrop: $("side-backdrop"), sideNote: $("side-note"),
    follow: $("follow-btn"), resetStations: $("reset-stations"), meTag: $("me-tag"), meTagPic: $("me-tag-pic"), carHit: $("np-car-hit"), tipBackdrop: $("tip-backdrop"),
    artist: $("np-artist"), album: $("np-album"), nextBadge: $("next-badge"), nextTitle: $("next-title"),
    nextArtist: $("next-artist"), arr: $("np-arr"), later: $("np-later"),
    npQueue: $("np-queue"), sheetBackdrop: $("sheet-backdrop"), nextHandle: $("next-handle"), nextRow: document.querySelector(".np-next"),
    appleSideBtn: $("apple-side-btn"), appleLabel: $("apple-label"), appleNote: $("apple-note"),
    emptyText: $("empty-text"),
  };

  const params = new URLSearchParams(location.search);
  const forceDemo = params.get("demo") === "1";

  let snap = null;          // latest /api/state
  let received = 0;         // performance.now() when snap arrived
  let layout = null;        // current map layout
  let byTrack = {};         // track id -> {code, slot, line}
  let view = null;          // the drawn map (see ensureScene)
  let firstRender = true;
  let cam = null;           // current viewBox [x, y, w, h], eased toward camTarget
  let camTarget = null;
  let lastFrame = 0;
  let userView = false;     // the user has zoomed or moved the map: stop auto-fitting
  let camAnim = null;       // {from, to, t0}: a double tap's zoom (see zoomGlide)
  let fling = null;         // {vx, vy}: the map gliding on after a flick (px/ms on screen; see startFling)
  let flingTrail = [];      // [t, x, y] of the dragging finger's latest moves
  let dragged = false;      // the last pointer press moved the map (so it isn't a click)
  let arrivedUntil = 0;     // performance.now() until which the card says "Departed"
  let songSeenAt = 0;       // performance.now() when the page first saw the song playing
  let scrub = null;         // {f}: the progress bar's car being dragged to f (0..1)
  let following = false;    // the camera stays on the train car (zooming allowed; moving the map stops it)
  let carPoint = null;      // where the car is, in map px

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
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function textOn(hex) {
    if (TEXT_ON[hex]) return TEXT_ON[hex];
    // the light lines' text is the subway's: white but where TEXT_ON says
    if (COLORS.includes(hex) && !window.MMTheme.dark) return "#fff";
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
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }

  const byArtist = (t) => `& ${t.artists.join(", ")}`;
  // where the songs' pages are (the card's links and its S button)
  const serviceName = () => (snap && snap.mode === "apple" ? "Apple Music" : "Spotify");

  // A message at the top of the page for 6 seconds ("ok": good news; "info":
  // neutral; otherwise an error). With `stay`, it stays until hideToast is
  // called with the same message (or another message replaces it).
  let toastTimer = 0;
  function toast(msg, kind, stay = false) {
    els.toast.textContent = msg;
    els.toast.classList.toggle("ok", kind === "ok");
    els.toast.classList.toggle("info", kind === "info");
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    if (!stay) toastTimer = setTimeout(() => { els.toast.hidden = true; }, 6000);
  }
  function hideToast(msg) {
    if (els.toast.textContent !== msg) return;   // something else is showing now
    clearTimeout(toastTimer);
    els.toast.hidden = true;
  }

  function badge(node, tid) {
    const st = byTrack[tid];
    const c = st ? lineColor(st.slot) : noLineGrey();
    node.textContent = st ? st.code : "—";
    node.dataset.tid = st ? tid : "";
    node.style.setProperty("--c", c);
    node.style.setProperty("--t", textOn(c));
  }

  // ---------- polling ----------

  let pollTimer = 0;
  let polling = false;
  let lastEndPoll = null;   // the song whose end already triggered an early poll

  // Ask now rather than at the next tick (the song just ended).
  function pollNow() {
    if (polling) return;
    clearTimeout(pollTimer);
    poll();
  }

  // A new state from the server. When the song changes, the car first runs
  // on into the station at the end of its line and stops under it, and the
  // new map and card follow once it's there; the new song's car then pulls
  // out of the station (see PULL_OUT_MS). At a song's end the car starts in
  // as the song runs out, so it's usually most of the way in by the time the
  // next song is reported; after a skip (the car still mid-way along its
  // line) it speeds to the station and in.
  const ENTER_MS = 900;   // from its nose at the station to its middle under the station's middle
  const RUSH_MS = 1100;   // a skip: the rest of its line, then in
  let rush = null;      // {t0, from, ends}: the car heading into the station at the end of its line
  let pending = null;   // the state to show once it gets there

  // After you move playback, the player takes a moment to report the new
  // spot (and a check already on its way reports the old one): until a report
  // agrees with where you put it (or a few seconds pass), the car stays there
  // and runs on from it, instead of jumping back and racing forward again.
  const SEEK_HOLD_MS = 5000;
  const SEEK_AGREE_MS = 1500;
  let seekHold = null;   // {track, until}

  const SEEN_TRACKS_MAX = 1500;
  const seenTracks = new Map();   // id -> the song, as last seen on the map
  // A song by id: as it is on the map now, else as it was when last there
  // (then as an older song: it's not playing or queued any more).
  function trackOf(tid) {
    if (snap && snap.tracks[tid]) return snap.tracks[tid];
    const seen = seenTracks.get(tid);
    return seen ? Object.assign({}, seen, { status: "past" }) : null;
  }

  function receive(data) {
    if (rush) { pending = data; return; }
    const prevId = snap && snap.now ? snap.now.track : null;
    const nowId = data.now ? data.now.track : null;
    // the car was dropped on this song's line: it's already waiting at its start
    if (carPark && nowId !== prevId && nowId !== carPark.tid) releasePark();
    if (prevId && nowId !== prevId && view && view.car && view.car.leg && !(carPark && nowId === carPark.tid)) {
      const p = progressNow();
      enteredNow();   // (notes when the song ran out, if no frame has yet)
      // the song ran out: the car is already going in, and finishes as it was
      // (otherwise it speeds there from where it is)
      const ends = !!(enterAt && enterAt.track === prevId);
      const wait = ends ? ENTER_MS - (performance.now() - enterAt.t) : RUSH_MS;
      if (wait > 30 && !scrub && !flight) {
        rush = { t0: performance.now(), from: Math.min(1, p), ends };
        pending = data;
        setTimeout(() => {
          const d = pending;
          pending = null;
          rush = null;
          apply(d);
        }, wait);
        return;
      }
    }
    apply(data);
  }

  function apply(data) {
    const prevId = snap && snap.now ? snap.now.track : null;
    const shown = prevId ? elapsedMs() : 0;
    snap = data;
    // every song seen, so a card left open can still play or queue its song
    // after the song has left the map
    for (const id in data.tracks) { seenTracks.delete(id); seenTracks.set(id, data.tracks[id]); }
    while (seenTracks.size > SEEN_TRACKS_MAX) seenTracks.delete(seenTracks.keys().next().value);
    received = performance.now();
    const nowId = data.now ? data.now.track : null;
    drift = 0;
    if (seekHold && (nowId !== seekHold.track || received > seekHold.until)) seekHold = null;
    if (nowId && nowId === prevId) {
      const d = shown - rawElapsed();
      if (seekHold && Math.abs(d) > SEEK_AGREE_MS) {
        // you just moved playback, and this report is from before it took:
        // the car stays where you put it and carries on from there
        data.now.progress_ms += d;
      } else {
        if (seekHold) seekHold = null;   // the player has caught up
        if (Math.abs(d) < 2500) { drift = d; driftAt = received; }
      }
    }
    // the train left for the next song: "Departed" for 10 seconds
    if (nowId && prevId && nowId !== prevId) arrivedUntil = received + 10000;
    if (nowId !== prevId) songSeenAt = received;   // the car pulls out of the station from now
    // where the train is (the end of the last song's line), before the map changes
    const leftFrom = prevId && nowId !== prevId ? lineOf(prevId) : null;
    if (!data.layout.unchanged) {
      if (layout && data.layout.network !== layout.network) startOver();
      baseLayout = data.layout;
      layout = withMoves(baseLayout);
      byTrack = layout.songs || {};
    }
    // a new song whose line starts somewhere else (Play now, a queued song
    // whose line is elsewhere, a skip): the plane flies the train there
    let hop = null;
    const landed = carPark && nowId && nowId === carPark.tid && nowId !== prevId;
    if (landed) {
      if (carPark.wasFollowing) setFollow(true);
      carPark = null;
      carEaseUntil = performance.now() + 900;
    } else if (leftFrom && nowId) {
      const next = lineOf(nowId);
      if (next && next.from && leftFrom.to && Math.hypot(next.from[0] - leftFrom.to[0], next.from[1] - leftFrom.to[1]) > 1) {
        hop = flightArc(leftFrom.to, next.from);
      }
    }
    // the map's new lines (the new queue) wait until the plane has landed
    springDelay = hop ? flightDuration(hop) : 0;
    if (!data.layout.unchanged) renderMap();
    springDelay = 0;
    if (hop) startFlight(hop);
    updateHeader();
    updatePulse();
    updateCard();
    placeFollowDock();
    refreshTip();
  }

  // An open song card (hovered, pinned or open on a touch screen) is redrawn
  // with each update, so its queue position and times are always current.
  function refreshTip() {
    if (els.tip.hidden || !tipTrack) return;
    if (!snap.tracks[tipTrack]) { closeSheet(); hideTip(); return; }
    const open = sheetOpen;
    sheetOpen = false;
    showTip(tipTrack, null);
    sheetOpen = open;
    if (open && els.tip.classList.contains("pinned")) placeTip();
  }

  // After a skip, the car's run to the station and into it: 0..1 along its
  // line, then 1..2 into the station.
  function rushAt() {
    const k = Math.min(1, (performance.now() - rush.t0) / RUSH_MS);
    return rush.from + (2 - rush.from) * easeInOut(k);
  }

  // How far through the current song the train is (0..1); while rushing to
  // the station, it races there instead.
  function progressNow() {
    if (scrub) return scrub.f;   // the progress bar's car is being dragged
    const t = currentTrack();
    const real = t ? Math.min(1, elapsedMs() / (t.duration_ms || 1)) : 0;
    if (!rush || rush.ends) return real;
    return Math.min(1, rushAt());
  }

  // How far the car has gone into the station at the end of its line (0..1):
  // it starts in as the song runs out, easing in and out, and stops with its
  // middle under the station's middle
  // It goes in once, from when the song first reaches its end: a later report
  // of the same song a little short of the end (the player catching up, or
  // one sent before you moved to the end) doesn't send it back out to start
  // again. Moving playback, or a report well short of the end, does.
  let enterAt = null;   // {track, t}: when the car started into the station
  function enteredNow() {
    if (scrub || !snap || !snap.now) return 0;
    if (rush && !rush.ends) return Math.max(0, rushAt() - 1);
    const t = currentTrack();
    if (!t) return 0;
    const dur = t.duration_ms || 0, e = elapsedMs(), now = performance.now();
    if (enterAt && (enterAt.track !== snap.now.track || e < dur - 2000)) enterAt = null;
    if (!enterAt && dur && e >= dur) enterAt = { track: snap.now.track, t: now };
    return enterAt ? easeInOut(Math.min(1, (now - enterAt.t) / ENTER_MS)) : 0;
  }

  // ---------- playing a song ----------
  // Clicking a song on the map (or its colour circle on the card) plays it;
  // the server then builds a fresh map around it and the new queue.

  const playing = new Set();      // songs being started: a second click waits for the first

  async function playSong(tid) {
    const t = snap && trackOf(tid);
    if (!t) { toast("That song isn't on the map any more."); return false; }
    if (t.status === "now" || playing.has(tid)) return false;
    hideTip();
    playing.add(tid);
    try {
      if (snap.mode === "apple") return await applePlay(tid);
      let res, out = {};
      for (let attempt = 0; attempt < 2; attempt++) {   // once more if the server couldn't be reached
        try {
          res = await fetch("/api/play", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: tid, uri: t.uri, demo: snap.mode === "demo" }),
          });
          break;
        } catch (err) {
          if (attempt) { toast("Couldn't reach Music Metro to play that song."); return false; }
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) { toast(out.error || "Couldn't play that song."); return false; }
      setTimeout(pollNow, 600);
      setTimeout(pollNow, 2000);
      setTimeout(pollNow, 4500);   // (a device that was slow to start it)
      return true;
    } finally {
      playing.delete(tid);
    }
  }

  els.play.addEventListener("click", async () => {
    els.play.disabled = true;
    try {
      if (snap.mode === "apple") {
        await (await appleKit()).play();
        snap.now.is_playing = true;
        received = performance.now();
        updateCard();
        return;
      }
      const res = await fetch("/api/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ demo: snap.mode === "demo" }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) toast(out.error || "Couldn't start playback.");
      else {
        // playing again: show it straight away, then hear back from Spotify
        snap.now.is_playing = true;
        received = performance.now();
        updateCard();
      }
    } catch (err) {
      toast(snap.mode === "apple" ? appleMessage(err, "Couldn't start playback.") : "Couldn't reach Music Metro to start playback.");
    } finally {
      els.play.disabled = false;
      setTimeout(pollNow, 600);
    }
  });

  async function queueSong(tid) {
    const t = snap && trackOf(tid);
    if (!t) return;
    if (snap.mode === "apple") return appleQueue(tid);
    try {
      const res = await fetch("/api/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: tid, uri: t.uri, demo: snap.mode === "demo" }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) { toast(out.error || "Couldn't queue that song."); return; }
      toast(`Queued: ${t.name}`, "ok");
      pollNow();                    // its line, straight away
      setTimeout(pollNow, 2500);    // and again once Spotify's own queue has it
    } catch (err) {
      toast("Couldn't reach Music Metro to queue that song.");
    }
  }

  // A new network from the server (a song was picked). The map isn't wiped:
  // whatever is on both maps (the song you clicked, its stations) stays exactly
  // where it is, the old network fades out around it, and the new one floods
  // in from the train's station like the first map did.
  function startOver() {
    if (scene) endFlight();
    setFocus(null);
    firstRender = true;
  }

  // ---------- Apple Music (plays in the page) ----------
  // Apple's web API can't see what's playing on your phone or in the Music
  // app, so with Apple Music connected this page is the player (MusicKit):
  // it tells the server what it has (the song, where it is, the queue and
  // what you've played) and gets the map back. Connecting is per browser;
  // Spotify stays connected on the server meanwhile.

  const APPLE_SDK = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
  const APPLE_RECENT_MS = 60000;       // between fetches of your recently played songs (sooner when the song changes)
  const APPLE_LIBRARY_MS = 3600000;    // between fetches of your library (songs from a while ago, for the spare lines)
  const APPLE_PLAYED_MAX = 60;         // songs played here that are remembered, with when
  const APPLE_OLDER_MAX = 1500;        // songs from a while ago sent for the spare lines (the server keeps as many)
  const APPLE_LIBRARY_PAGES = 10;      // pages of 100 of your library's songs, newest added first
  const APPLE_COLLECTIONS = 24;        // albums and playlists you play most or played lately, whose songs join them
  const APPLE_SOURCE_KEY = "musicmetro.source";
  const APPLE_PLAYED_KEY = "musicmetro.applePlayed";
  const apple = {
    on: !forceDemo && localStorage.getItem(APPLE_SOURCE_KEY) === "apple",
    mk: null,          // the MusicKit player, once it's loaded
    loading: null,     // ...while it loads
    token: "",         // the developer token it was set up with
    authorizing: false,
    failed: "",        // why it couldn't load (said once)
    page: sessionStorage.getItem("musicmetro.applePage") || "",
    played: [],        // songs played here, newest first, each with played_at
    recent: { items: [], at: 0 },     // Apple's recently played (any device; no times)
    library: { items: [], at: 0 },
    sent: { history: "", older: "" }, // what the server has already
    last: null,        // the song playing at the last update
    picked: null,      // a song just picked on the map: {id, until}
    kick: 0,
  };
  if (!apple.page) {
    apple.page = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
    sessionStorage.setItem("musicmetro.applePage", apple.page);
  }
  try { apple.played = JSON.parse(localStorage.getItem(APPLE_PLAYED_KEY) || "[]") || []; } catch (err) { apple.played = []; }

  // Load MusicKit and set it up with a developer token from the server.
  function appleKit() {
    if (apple.mk) return Promise.resolve(apple.mk);
    if (!apple.loading) {
      apple.loading = (async () => {
        const res = await fetch("/api/apple/token", { cache: "no-store" });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) throw new Error(out.error || "Apple Music isn't set up on this server.");
        apple.token = out.token;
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
        const mk = await MusicKit.configure({ developerToken: out.token, app: { name: "Music Metro", build: "1.0" } });
        // the player changed: update the map now rather than at the next tick
        const kick = () => { clearTimeout(apple.kick); apple.kick = setTimeout(() => { if (apple.on) pollNow(); }, 150); };
        for (const ev of ["nowPlayingItemDidChange", "playbackStateDidChange", "queueItemsDidChange", "queuePositionDidChange"]) {
          mk.addEventListener(ev, kick);
        }
        mk.addEventListener("authorizationStatusDidChange", () => {
          if (apple.on && !mk.isAuthorized) appleOff("Apple Music signed out.");
        });
        apple.mk = mk;
        return mk;
      })().catch((err) => { apple.loading = null; throw err; });
    }
    return apple.loading;
  }

  // A page left open (or brought back by the back button) keeps the token it
  // was set up with, which stops working once the server signs with a new
  // key: so each time the page comes back into view, set MusicKit up again
  // if the server's token has changed (not while Apple Music is playing here).
  let appleChecking = false;
  async function appleFresh() {
    if (appleChecking || apple.on || apple.authorizing || !apple.mk || !(snap && snap.apple)) return;
    appleChecking = true;
    try {
      const res = await fetch("/api/apple/token", { cache: "no-store" });
      const out = await res.json().catch(() => ({}));
      if (res.ok && out.ok && out.token !== apple.token && !apple.on && !apple.authorizing) {
        apple.mk = null;
        apple.loading = null;
        appleKit().catch(() => {});
      }
    } catch (err) { /* offline: try again next time */ }
    appleChecking = false;
  }
  addEventListener("pageshow", (e) => { if (e.persisted) appleFresh(); });
  addEventListener("focus", appleFresh);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) appleFresh(); });

  // Apple's sign-in window, opened by MusicKit. A blocked window would
  // leave its promise waiting forever, so a blocked one fails at once.
  const APPLE_POPUP_BLOCKED = "Your browser blocked Apple's sign-in window. Click again, or allow pop-ups for this site.";
  function appleAuthorize(mk) {
    return new Promise((resolve, reject) => {
      const open = window.open;
      const restore = () => { if (window.open === watch) window.open = open; };
      const watch = function (...args) {
        const win = open.apply(window, args);
        if (!win) { restore(); reject(Object.assign(new Error(APPLE_POPUP_BLOCKED), { popupBlocked: true })); }
        return win;
      };
      window.open = watch;
      setTimeout(restore, 3000);
      apple.authorizing = true;
      mk.authorize().then(resolve, reject).finally(() => { apple.authorizing = false; restore(); });
    });
  }

  // Why MusicKit said no, in words.
  function appleMessage(err, fallback) {
    const code = String((err && (err.errorCode || err.reason || err.name)) || "").toUpperCase();
    if (code.includes("SUBSCRIPTION")) return "Playing songs needs an Apple Music subscription.";
    if (code.includes("UNAVAILABLE") || code.includes("NOT_FOUND")) return "That song isn't available on Apple Music here.";
    if (code.includes("RESTRICTED")) return "That song is restricted on this Apple Music account.";
    if (code.includes("AUTHORIZATION") || code.includes("ACCESS_DENIED")) return "Connect Apple Music again to play from here.";
    return (err && err.message) || fallback;
  }

  // A song from MusicKit (a queue item or an API resource), as the server takes it.
  function appleSong(x, playedAt) {
    if (!x) return null;
    const a = x.attributes || {};
    const pp = a.playParams || x.playParams || {};
    if (pp.kind && !/song/i.test(pp.kind)) return null;   // songs only (not music videos, stations...)
    const id = pp.catalogId || pp.id || x.id;
    if (!id) return null;
    const art = a.artwork && a.artwork.url;
    const url = a.url || null;
    return {
      id: String(id),
      name: a.name || x.title || "",
      artists: [a.artistName || x.artistName || ""].filter(Boolean),
      album: a.albumName || x.albumName || "",
      image: art ? art.replace("{w}", "128").replace("{h}", "128").replace("{f}", "jpg") : null,
      duration_ms: a.durationInMillis || x.playbackDuration || 0,
      url,
      album_url: url ? url.split("?")[0] : null,   // a song's link is its album's, with ?i=song
      played_at: playedAt || null,
    };
  }

  async function appleList(mk, path, params, pages, size, raw) {
    const out = [];
    for (let i = 0; i < pages; i++) {
      const r = await mk.api.music(path, Object.assign({ limit: size, offset: i * size }, params));
      const data = (r && r.data && r.data.data) || [];
      out.push(...data);
      if (data.length < size) break;
    }
    return raw ? out : out.map((x) => appleSong(x)).filter(Boolean);
  }

  // Songs from the albums and playlists you play most (heavy rotation) and
  // played lately: Apple Music's nearest thing to Spotify's top tracks.
  async function appleCollectionSongs(mk) {
    const lists = await Promise.all([
      appleList(mk, "/v1/me/history/heavy-rotation", {}, 1, 10, true),
      appleList(mk, "/v1/me/recent/played", {}, 3, 10, true),
    ].map((p) => p.catch(() => [])));
    const paths = [];
    const seen = new Set();
    for (const x of lists.flat()) {
      const id = x && x.id && encodeURIComponent(x.id);
      if (!id || seen.has(x.type + id)) continue;
      seen.add(x.type + id);
      const path = {
        "albums": `/v1/catalog/{{storefrontId}}/albums/${id}/tracks`,
        "playlists": `/v1/catalog/{{storefrontId}}/playlists/${id}/tracks`,
        "library-albums": `/v1/me/library/albums/${id}/tracks`,
        "library-playlists": `/v1/me/library/playlists/${id}/tracks`,
      }[x.type];   // (stations have no fixed songs)
      if (path) paths.push(path);
      if (paths.length >= APPLE_COLLECTIONS) break;
    }
    const songs = [];
    for (let i = 0; i < paths.length; i += 4) {   // a few at a time
      const got = await Promise.all(paths.slice(i, i + 4).map((path) =>
        appleList(mk, path, {}, path.includes("playlists") ? 2 : 1, 100).catch(() => [])));
      for (const list of got) songs.push(...list);
    }
    return songs;
  }

  // Songs from a while ago, for the spare lines: those from the albums and
  // playlists you play most, then your library's, newest added first.
  async function appleOlderSongs(mk) {
    const [collections, library] = await Promise.all([
      appleCollectionSongs(mk).catch(() => []),
      appleList(mk, "/v1/me/library/songs", { sort: "-dateAdded" }, APPLE_LIBRARY_PAGES, 100)
        .catch(() => appleList(mk, "/v1/me/library/songs", {}, APPLE_LIBRARY_PAGES, 100))
        .catch(() => []),
    ]);
    const seen = new Set();
    return collections.concat(library).filter((t) => !seen.has(t.id) && seen.add(t.id)).slice(0, APPLE_OLDER_MAX);
  }

  // Refresh Apple's lists in the background (they're used from the next update).
  function appleFetchLists(mk, songChanged) {
    const now = Date.now();
    if (songChanged || now - apple.recent.at > APPLE_RECENT_MS) {
      apple.recent.at = now;
      appleList(mk, "/v1/me/recent/played/tracks", { types: "songs,library-songs" }, 5, 10)
        .then((items) => { apple.recent.items = items; })
        .catch(() => {});
    }
    if (now - apple.library.at > APPLE_LIBRARY_MS) {
      apple.library.at = now;
      appleOlderSongs(mk)
        .then((items) => { if (items.length || !apple.library.items.length) apple.library.items = items; })
        .catch(() => {});
    }
  }

  // What the player has, sent to the server, which answers with the map.
  async function appleState() {
    let mk;
    try {
      mk = await appleKit();
    } catch (err) {
      appleOff(`Apple Music couldn't start: ${err.message || err}`, true);
      return null;
    }
    if (!mk.isAuthorized) { appleOff("Connect Apple Music again to play from here."); return null; }
    const cur = appleSong(mk.nowPlayingItem);
    const changed = (cur && cur.id) !== (apple.last && apple.last.id);
    if (changed && apple.last) {
      // the song before this one has been played: remember it, and when
      apple.played = [Object.assign({}, apple.last, { played_at: Date.now() / 1000 })]
        .concat(apple.played.filter((t) => t.id !== apple.last.id)).slice(0, APPLE_PLAYED_MAX);
      try { localStorage.setItem(APPLE_PLAYED_KEY, JSON.stringify(apple.played)); } catch (err) { /* full */ }
    }
    if (changed) apple.last = cur;
    appleFetchLists(mk, changed);

    const q = mk.queue;
    const pos = q ? q.position : -1;
    const queue = q ? q.items.slice(pos + 1, pos + 41).map((i) => appleSong(i)).filter(Boolean) : [];
    const seen = new Set(apple.played.map((t) => t.id));
    const history = apple.played.concat(apple.recent.items.filter((t) => !seen.has(t.id))).slice(0, 80);
    const body = {
      page: apple.page,
      have: layout ? layout.version : null,
      current: cur,
      progress_ms: Math.round((mk.currentPlaybackTime || 0) * 1000),
      is_playing: !!mk.isPlaying,
      queue,
    };
    const hk = history.map((t) => `${t.id}@${t.played_at || ""}`).join(",");
    const ok = apple.library.items.map((t) => t.id).join(",");
    if (hk !== apple.sent.history) body.history = history;
    if (ok !== apple.sent.older) body.older = apple.library.items;
    if (apple.picked && Date.now() < apple.picked.until) body.picked = apple.picked.id;
    apple.picked = null;
    const res = await fetch("/api/apple/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (body.history) apple.sent.history = hk;
    if (body.older) apple.sent.older = ok;
    if (data.resend) {   // the server lost them (it restarted): send them again
      apple.sent = { history: "", older: "" };
      setTimeout(pollNow, 50);
    }
    if (data.now) {   // the player's own time, not the time it took to hear back
      data.now.progress_ms = Math.round((mk.currentPlaybackTime || 0) * 1000);
      data.now.is_playing = !!mk.isPlaying;
    }
    return data;
  }

  async function connectApple() {
    let mk;
    try {
      mk = await appleKit();
      if (!mk.isAuthorized) await appleAuthorize(mk);
    } catch (err) {
      apple.authorizing = false;
      toast(appleMessage(err, "Couldn't connect Apple Music."));
      return;
    }
    if (!mk.isAuthorized) return;   // the sign-in window was closed
    mk.autoplayEnabled = true;      // when the queue runs out, Apple carries on with similar songs
    apple.on = true;
    apple.failed = "";
    localStorage.setItem(APPLE_SOURCE_KEY, "apple");
    apple.sent = { history: "", older: "" };
    apple.recent.at = apple.library.at = 0;
    layout = null;
    setSide(false);
    toast("Apple Music connected: pick a song on the map to play it here.", "ok");
    pollNow();
  }

  // Back to Spotify (or the demo). `keep`: a passing problem, so connect
  // again on the next visit; otherwise forget it, and what was played here.
  function appleOff(why, keep) {
    if (!apple.on) return;
    apple.on = false;
    if (!keep) {
      localStorage.removeItem(APPLE_SOURCE_KEY);
      localStorage.removeItem(APPLE_PLAYED_KEY);
      apple.played = [];
      apple.last = null;
    }
    if (why && why !== apple.failed) toast(why);
    apple.failed = why || "";
    layout = null;
    pollNow();
  }

  async function disconnectApple() {
    const mk = apple.mk;
    appleOff("");
    setSide(false);
    if (mk) {
      try { await mk.stop(); } catch (err) { /* nothing playing */ }
      try { await mk.unauthorize(); } catch (err) { /* already signed out */ }
    }
  }

  els.appleSideBtn.addEventListener("click", () => (apple.on ? disconnectApple() : connectApple()));

  // Play a song from the map: it, then the rest of the queue as it was. If
  // Apple Music won't take the queue with it (a song in it that can't be
  // played here), the song plays on its own and the queue is added after.
  async function applePlay(tid) {
    const t = trackOf(tid);
    let mk;
    try {
      mk = await appleKit();
    } catch (err) {
      toast(appleMessage(err, "Couldn't play that song."));
      return false;
    }
    const rest = snap.queue.filter((q) => q !== tid).map((q) => snap.tracks[q] && snap.tracks[q].uri)
      .filter((u, i, all) => u && u !== t.uri && all.indexOf(u) === i);
    mk.autoplayEnabled = true;
    const ways = [
      () => mk.setQueue({ songs: [t.uri].concat(rest), startPlaying: true }),
      () => mk.setQueue({ song: t.uri, startPlaying: true })
        .then(() => (rest.length ? mk.playLater({ songs: rest }).catch(() => {}) : null)),
    ];
    let problem = null;
    for (const way of rest.length ? ways : ways.slice(1)) {
      try {
        await way();
        // the queue is set: make sure it's playing (not left paused or stopped)
        const S = (window.MusicKit && MusicKit.PlaybackStates) || {};
        if ([S.none, S.paused, S.stopped, S.ended, S.completed].includes(mk.playbackState)) {
          await mk.play().catch(() => {});
        }
        apple.picked = { id: t.uri, until: Date.now() + 8000 };
        pollNow();
        setTimeout(pollNow, 1500);
        return true;
      } catch (err) {
        problem = err;
      }
    }
    toast(appleMessage(problem, "Couldn't play that song."));
    return false;
  }

  async function appleQueue(tid) {
    const t = trackOf(tid);
    try {
      await (await appleKit()).playLater({ song: t.uri });
      toast(`Queued: ${t.name}`, "ok");
      pollNow();
    } catch (err) {
      toast(appleMessage(err, "Couldn't queue that song."));
    }
  }

  // Put the queue in a new order without touching the song playing: the
  // songs after it are swapped for the same songs in the new order.
  async function appleReorder(ids) {
    try {
      const mk = await appleKit();
      const q = mk.queue;
      const pos = q.position;
      const upcoming = q.items.slice(pos + 1);
      const idOf = (i) => { const s = appleSong(i); return s ? "am:" + s.id : ""; };
      const first = [];
      for (const id of ids) {
        const item = upcoming.find((i) => idOf(i) === id && !first.includes(i));
        if (item) first.push(item);
      }
      const order = first.concat(upcoming.filter((i) => !first.includes(i)));
      if (typeof q.splice === "function") {
        q.splice(pos + 1, upcoming.length, order);
      } else {
        // an older MusicKit: start the queue again, from where the song is
        const cur = appleSong(mk.nowPlayingItem);
        await mk.setQueue({
          songs: [cur.id].concat(order.map((i) => appleSong(i)).filter(Boolean).map((s) => s.id)),
          startTime: mk.currentPlaybackTime, startPlaying: mk.isPlaying,
        });
      }
    } catch (err) {
      toast(appleMessage(err, "Couldn't reorder the queue."));
    }
    setTimeout(pollNow, 300);
  }

  // The server makes a map afresh (new settings, Redraw metro, a large map)
  // while it answers a check, so a check that takes a while is a map still
  // being made: after REDRAW_TOAST_MS, say so until it's there.
  const REDRAW_TOAST_MS = 3000;
  const REDRAW_MSG = "Still redrawing the map…";
  async function poll() {
    polling = true;
    const slow = setTimeout(() => toast(REDRAW_MSG, "info", true), REDRAW_TOAST_MS);
    try {
      let data = apple.on ? await appleState() : null;
      if (!data) {
        const q = new URLSearchParams();
        if (layout) q.set("have", layout.version);
        if (forceDemo) q.set("demo", "1");
        const res = await fetch("/api/state?" + q.toString(), { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
      }
      receive(data);
    } catch (err) {
      els.pill.className = "pill warn";
      els.pill.textContent = "Offline";
      els.pill.hidden = false;
    } finally {
      clearTimeout(slow);
      hideToast(REDRAW_MSG);
      polling = false;
      pollTimer = setTimeout(poll, document.hidden ? 10000 : POLL_MS);
    }
  }

  // ---------- header ----------

  function updateHeader() {
    syncSettings();
    if (snap.mode !== "demo") {
      // live: no chip, unless something's wrong
      els.pill.className = "pill warn";
      els.pill.textContent = snap.mode === "apple" ? "Apple Music error" : "Spotify error";
      els.pill.title = snap.error || "";
      els.pill.hidden = !snap.error;
    } else {
      els.pill.className = "pill demo";
      els.pill.textContent = "Demo";
      els.pill.title = "An invented listening session. Connect your music to see yours.";
      els.pill.hidden = false;
    }
    // Apple Music: offered when the server has a key (MusicKit loads early,
    // so its sign-in window opens straight from the click)
    const appleOn = snap.mode === "apple";
    els.appleLabel.hidden = els.appleNote.hidden = els.appleSideBtn.hidden = !snap.apple || forceDemo;
    els.appleNote.textContent = appleOn ? "Connected: playing in this tab" : "Not connected";
    els.appleSideBtn.textContent = appleOn ? "Disconnect Apple Music" : "Connect Apple Music";
    if (snap.apple && !forceDemo && !apple.mk && !apple.loading && !apple.failed) appleKit().catch(() => {});
    els.emptyText.textContent = appleOn ? "Nothing played yet — songs you play on Apple Music show up here."
      : "Play something on Spotify — stations appear as you listen.";
    // above the Now Playing card: Connect music (a page to pick Spotify or Apple Music)
    els.connect.hidden = snap.authed || appleOn;
    // Spotify connected with nothing playing: Play music on Spotify (its home page)
    $("open-spotify-btn").hidden = !(snap.mode === "spotify" && snap.authed && !snap.now && !snap.error);
    // the side bar: each service's own button
    els.spotifySideBtn.hidden = snap.authed || !snap.configured;
    els.logout.hidden = !snap.authed;
    els.sideNote.textContent = !snap.authed ? (appleOn ? "Not connected" : "Not connected: showing the demo")
      : snap.me && snap.me.name ? `Connected as ${snap.me.name}` : "Connected";
  }

  // connecting Spotify from the side bar: this browser stops playing Apple Music
  els.spotifySideBtn.addEventListener("click", () => localStorage.removeItem(APPLE_SOURCE_KEY));

  els.logout.addEventListener("click", async () => {
    await fetch("/logout", { method: "POST" });
    layout = null;
    setSide(false);
  });

  // ---------- side bar (the logo opens it) ----------

  let sideTimer = 0;
  function setSide(open) {
    if (open === document.body.classList.contains("side-open")) return;
    clearTimeout(sideTimer);
    els.sideBtn.setAttribute("aria-expanded", String(open));
    els.side.inert = !open;
    if (open) {
      els.sideBackdrop.hidden = false;
      els.sideBackdrop.getBoundingClientRect();   // so it fades in
      document.body.classList.add("side-open");
      const first = els.side.querySelector("button:not([hidden]), a:not([hidden])");
      if (first) first.focus({ preventScroll: true });
    } else {
      document.body.classList.remove("side-open");
      sideTimer = setTimeout(() => { els.sideBackdrop.hidden = true; }, 300);
    }
  }
  els.sideBtn.addEventListener("click", () => setSide(!document.body.classList.contains("side-open")));
  els.sideBackdrop.addEventListener("click", () => setSide(false));
  addEventListener("keydown", (e) => { if (e.key === "Escape") setSide(false); });

  // Host your own (in the side bar) slides open and shut: its body's height
  // eases from where it is to where it's going (a click mid-way turns it
  // round), fading in as it opens. Closing, it stays open until it's shut.
  (() => {
    const host = document.querySelector(".side-host");
    if (!host) return;
    const toggle = host.querySelector(".side-host-toggle");
    const body = host.querySelector(".side-host-body");
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    let anim = null;
    toggle.addEventListener("click", (e) => {
      if (still.matches) return;   // the plain open and shut
      e.preventDefault();
      const opening = !host.open || host.classList.contains("closing");
      const from = host.open ? body.getBoundingClientRect().height : 0;
      const now = getComputedStyle(body);
      const fromOpacity = host.open ? Number(now.opacity) : 0;
      const fromPad = host.open ? now.paddingBottom : "0px";   // the padding goes too, or it'd stop short
      if (anim) anim.cancel();
      host.classList.toggle("closing", !opening);
      if (opening) host.open = true;
      const pad = getComputedStyle(body).paddingBottom;   // its own, now no animation holds it
      const to = opening ? body.scrollHeight : 0;
      const dist = Math.abs(to - from);
      anim = body.animate(
        [{ height: `${from}px`, paddingBottom: fromPad, opacity: fromOpacity },
         { height: `${to}px`, paddingBottom: opening ? pad : "0px", opacity: opening ? 1 : 0 }],
        { duration: Math.max(160, Math.min(380, 160 + dist * 0.6)), easing: "cubic-bezier(.2, .8, .2, 1)" });
      const mine = anim;
      mine.finished.then(() => {
        if (anim !== mine) return;
        anim = null;
        if (!opening) { host.open = false; host.classList.remove("closing"); }
        // opened past the bottom of the side bar: bring it into view
        else if (body.getBoundingClientRect().bottom > innerHeight) host.scrollIntoView({ block: "end", behavior: "smooth" });
      }, () => {});   // cancelled: a click turned it round
    });
  })();

  // ---------- map ----------

  // A dot at every grid point: one dot drawn as a repeating pattern over the
  // whole grid (rather than thousands of separate dots, which made every
  // redraw of the map slow on older devices).
  function drawGrid() {
    const [w, h] = layout.grid;
    const have = els.map.querySelector("#grid");
    if (have && have.dataset.size === `${w}x${h}`) return;
    const grid = el("g", { id: "grid" });
    grid.dataset.size = `${w}x${h}`;
    if (have) have.replaceWith(grid);   // the grid changed size: in its place, under the lines
    else els.map.appendChild(grid);
    const c = layout.cell, x0 = layout.padding - c / 2, y0 = layout.padding - c / 2;
    const tile = el("pattern", { id: "grid-dots", patternUnits: "userSpaceOnUse", x: x0, y: y0, width: c, height: c }, grid);
    el("circle", { class: "grid-dot", cx: c / 2, cy: c / 2, r: 1.6 }, tile);
    el("rect", { x: x0, y: y0, width: w * c, height: h * c, fill: "url(#grid-dots)" }, grid);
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

  // ---------- tweening between maps ----------
  // Edges and stations are keyed by where they are on the grid. When a new
  // map arrives, the ones in both maps move from their old shape to the new
  // one (like hero elements); new ones fade or pop in, gone ones fade out.

  const TWEEN_MS = 900;
  const tweens = new Map();   // "attr@element id" -> tween
  let tweenSeq = 0;
  const NUM = /[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g;
  const tokens = (str) => String(str).match(NUM) || [];
  const isCmd = (t) => /^[a-zA-Z]$/.test(t);
  const ease = (t) => 1 - Math.pow(1 - t, 3);

  // Same commands in the same order, and the same arc flags: the numbers can be blended.
  function morphable(a, b) {
    if (a.length !== b.length) return false;
    let cmd = "", n = 0;
    for (let i = 0; i < a.length; i++) {
      if (isCmd(a[i]) || isCmd(b[i])) {
        if (a[i] !== b[i]) return false;
        cmd = a[i]; n = 0;
        continue;
      }
      if ((cmd === "A" || cmd === "a") && (n % 7 === 3 || n % 7 === 4) && a[i] !== b[i]) return false;
      n++;
    }
    return true;
  }

  // Move an attribute to `to`; false when its old and new values can't be blended.
  function tweenAttr(node, attr, to) {
    if (!node.dataset.tw) node.dataset.tw = String(++tweenSeq);
    const id = `${attr}@${node.dataset.tw}`;
    const from = node.getAttribute(attr);
    tweens.delete(id);
    if (from === String(to)) return true;
    const a = tokens(from), b = tokens(to);
    if (!morphable(a, b)) { node.setAttribute(attr, to); return false; }
    tweens.set(id, { node, attr, a, b, to: String(to), t0: performance.now() });
    return true;
  }

  function stepTweens(now) {
    for (const [id, tw] of tweens) {
      const k = Math.min(1, (now - tw.t0) / TWEEN_MS);
      if (k >= 1) {
        tw.node.setAttribute(tw.attr, tw.to);
        tweens.delete(id);
        continue;
      }
      const e = ease(k);
      // numbers that don't change (arc flags among them, which must stay 0 or 1) pass through as written
      const out = tw.a.map((x, i) => (isCmd(x) || x === tw.b[i] ? x : (+x + (+tw.b[i] - +x) * e).toFixed(2)));
      tw.node.setAttribute(tw.attr, out.join(" "));
    }
  }

  function fadeIn(node) {
    node.classList.add("fresh");
    setTimeout(() => node.classList.remove("fresh"), 30);
  }

  function fadeOut(node, done) {
    node.classList.add("gone");
    const token = (node._gone = (node._gone || 0) + 1);
    setTimeout(() => { if (node._gone === token && node.classList.contains("gone")) done(); }, 700);
  }

  // A measuring path, to find where stations sit along an edge's final shape
  // while the drawn edge may still be morphing.
  let ruler = null;
  function measure(d) {
    if (!ruler) ruler = el("path", { visibility: "hidden", fill: "none" }, els.map);
    ruler.setAttribute("d", d);
    return ruler;
  }

  // ---------- hover focus ----------
  // Hovering a station, an edge or a song's colour circle on the card greys
  // out the rest of the map: a station keeps its lines, an edge or a song
  // keeps its stretch of track and the stations at either end.

  let focus = null;   // {edges, stations: Sets of keys shown in full; kinEdges, kinStations: same colour, dimmed}

  function setFocus(f) {
    focus = f;
    applyFocus();
  }

  function applyFocus() {
    if (!scene) return;
    els.map.classList.toggle("focus", !!focus);
    if ((focus && focus.flights) !== scene.flightsShown) {
      scene.flightsShown = focus && focus.flights;
      drawFlights(scene.flightsShown || []);
    }
    const lit = (set, key) => !!focus && !!focus[set] && focus[set].has(key);
    for (const [key, ed] of scene.edges) {
      ed.path.classList.toggle("lit", lit("edges", key));
      ed.path.classList.toggle("kin", !lit("edges", key) && lit("kinEdges", key));
    }
    for (const [key, st] of scene.stations) {
      st.g.classList.toggle("lit", lit("stations", key));
      st.g.classList.toggle("kin", !lit("stations", key) && lit("kinStations", key));
    }
    const carLeg = scene.car.leg;
    scene.car.g.classList.toggle("lit", !!carLeg && (lit("edges", carLeg.ln.key) || lit("kinEdges", carLeg.ln.key)));
    if (scene.signal) {
      const nowSong = snap && snap.now && byTrack[snap.now.track];
      const ln = nowSong && layout.lines[nowSong.line];
      scene.signal.classList.toggle("lit", !!ln && lit("edges", ln.key));
      scene.signal.classList.toggle("kin", !!ln && !lit("edges", ln.key) && lit("kinEdges", ln.key));
    }
  }

  const ends = (edgeKey) => edgeKey.split("-");   // "x,y-x,y" -> station keys

  // A line: it in full, the rest of its colour dimmed, everything else grey.
  function focusEdge(edgeKey) {
    if (!edgeKey) return setFocus(null);
    const mine = layout.lines.find((l) => l.key === edgeKey);
    const kinEdges = new Set(), kinStations = new Set();
    if (mine) {
      for (const l of layout.lines) {
        if (l.slot !== mine.slot || l.key === edgeKey) continue;
        kinEdges.add(l.key);
        for (const st of ends(l.key)) kinStations.add(st);
      }
    }
    setFocus({ edges: new Set([edgeKey]), stations: new Set(ends(edgeKey)), kinEdges, kinStations });
  }

  function focusStation(stationKey) {
    const edges = new Set();
    for (const key of scene.edges.keys()) if (ends(key).includes(stationKey)) edges.add(key);
    setFocus({ edges, stations: new Set([stationKey]) });
  }

  // Every queued song's line in full, and the stations at their ends; the rest grey.
  function focusQueue() {
    const edges = new Set(), stations = new Set();
    for (const tid of (snap && snap.queue) || []) {
      const song = byTrack[tid];
      const ln = song && song.line != null && layout && layout.lines[song.line];
      if (!ln || !ln.key) continue;
      edges.add(ln.key);
      for (const st of ends(ln.key)) stations.add(st);
    }
    setFocus(edges.size ? { edges, stations, flights: queueFlights() } : null);
  }

  // The queue's flight paths: wherever a queued song's line doesn't start where
  // the line before it (the song playing's, first) ends, the arc the plane will
  // fly between them, drawn as a grey dashed line while the queue is hovered.
  function queueFlights() {
    const out = [];
    if (!snap || !layout) return out;
    const lineOf = (t) => { const so = layout.songs && layout.songs[t]; return so && so.line != null ? layout.lines[so.line] : null; };
    let at = snap.now ? lineOf(snap.now.track) : null;
    for (const t of snap.queue || []) {
      const ln = lineOf(t);
      if (!ln) continue;
      if (at && at.to && ln.from && Math.hypot(ln.from[0] - at.to[0], ln.from[1] - at.to[1]) > 1) out.push(flightArc(at.to, ln.from));
      at = ln;
    }
    return out;
  }

  function drawFlights(arcs) {
    const g = scene.gFlights;
    for (const old of [...g.children]) fadeOut(old, () => old.remove());
    for (const P of arcs) {
      const d = `M ${P[0].join(",")} C ${P.slice(1).map((p) => p.map((v) => v.toFixed(1)).join(",")).join(" ")}`;
      fadeIn(el("path", { class: "link", d, "stroke-width": (layout.stroke * 0.42).toFixed(1) }, g));
    }
  }

  // the colour circles on the card (the queue's are rebuilt on every update,
  // so the focus follows the pointer rather than any one element)
  let badgeFocus = null;
  function focusBadge(b) {
    // the black +N circle stands for the whole queue
    const tid = b && (b.classList.contains("more") ? "@queue" : b.dataset.tid);
    if (tid === badgeFocus) return;
    badgeFocus = tid || null;
    if (tid === "@queue") return focusQueue();
    const song = tid && byTrack[tid];
    const ln = song && layout && layout.lines[song.line];
    if (ln) focusEdge(ln.key);
    else setFocus(null);
  }
  els.np.addEventListener("mouseover", (e) => { if (!noHover()) focusBadge(e.target.closest(".badge")); });
  els.np.addEventListener("click", (e) => {
    if (e.target.closest(".np-later")) { openQueue(); return; }   // the overlapping circles open the queue sheet
    // on touch, a tap anywhere on the next-up row opens the sheet too (open,
    // its circles and names work as usual)
    if (!qsheet.open && noHover() && e.target.closest(".np-next")) { openQueue(); return; }
    const link = e.target.closest("[data-href]");
    if (link) { window.open(link.dataset.href, "_blank", "noopener"); return; }   // a name: its Spotify page
    const b = e.target.closest(".badge");
    if (!b || !b.dataset.tid || b === els.badge) return;
    playSong(b.dataset.tid);   // a song's circle plays it straight away
  });
  els.later.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openQueue(); }
  });
  els.np.addEventListener("mouseleave", () => focusBadge(null));

  // ---------- lines springing from the train's station ----------
  // New lines draw on outward from the station the train is at (on the first
  // map, the station it just left): a flood along the network, every line out
  // of a station starting together as the flood reaches it. New stations pop
  // up as it arrives.

  const INTRO = { pxPerMs: 1.4, maxMs: 4500 };
  const UPDATE = { pxPerMs: 2.2, maxMs: 2200 };

  function trainStation() {
    const song = snap && snap.now && byTrack[snap.now.track];
    const ln = song && layout.lines[song.line];
    if (!ln || !ln.from) return null;
    const [a, b] = ends(ln.key);
    const ca = stationCentre(a), cb = stationCentre(b);
    if (!ca || !cb) return a;
    return Math.hypot(ca[0] - ln.from[0], ca[1] - ln.from[1]) <= Math.hypot(cb[0] - ln.from[0], cb[1] - ln.from[1]) ? a : b;
  }

  let centres = {};
  const stationCentre = (key) => centres[key];

  let springDelay = 0;   // ms to hold new lines back (while the plane is in the air)

  function spring(fresh, intro) {
    if (!fresh.edges.length && !fresh.stations.length) return;
    centres = Object.fromEntries(layout.stations.map((st) => [st.key.join(","), st.center]));
    // shortest flood distance (px along the track) from the train's station
    const adj = {};
    for (const [key, ed] of scene.edges) {
      if (ed.path.classList.contains("gone")) continue;
      const len = ed.path.getTotalLength();
      ed.len = len;
      for (const [x, y] of [ends(key), ends(key).reverse()]) (adj[x] = adj[x] || []).push([y, len]);
    }
    const start = trainStation() || Object.keys(adj)[0];
    const dist = {};
    if (start) {
      dist[start] = 0;
      const open = new Set([start]);
      while (open.size) {
        let u = null;
        for (const k of open) if (u === null || dist[k] < dist[u]) u = k;
        open.delete(u);
        for (const [v, len] of adj[u] || []) {
          if (dist[v] === undefined || dist[u] + len < dist[v]) { dist[v] = dist[u] + len; open.add(v); }
        }
      }
    }
    const reach = Object.values(dist);
    const far = reach.length ? Math.max(...reach) : 0;
    const pace = intro ? INTRO : UPDATE;
    const msPerPx = Math.min(1 / pace.pxPerMs, far ? pace.maxMs / far : 1);
    const late = far * 0.6;   // anything the flood can't reach comes in part-way through

    for (const key of fresh.edges) {
      const ed = scene.edges.get(key);
      if (!ed) continue;
      const [a, b] = ends(key);
      const da = dist[a] ?? late, db = dist[b] ?? late;
      const near = da <= db ? a : b;
      const len = ed.len || ed.path.getTotalLength();
      const p0 = ed.path.getPointAtLength(0), c = stationCentre(near);
      const fromStart = !c || Math.hypot(p0.x - c[0], p0.y - c[1]) < len / 2;
      // drawn on from its nearer station (its casing, if any, with it)
      for (const node of [ed.path, ed.casing]) {
        const anim = node.animate(
          [{ strokeDasharray: `${len} ${len}`, strokeDashoffset: fromStart ? len : -len },
           { strokeDasharray: `${len} ${len}`, strokeDashoffset: 0 }],
          { duration: Math.max(180, len * msPerPx), delay: springDelay + Math.min(da, db) * msPerPx,
            easing: intro ? "linear" : "cubic-bezier(.3, 0, .2, 1)", fill: "backwards" });
        anim.onfinish = () => anim.cancel();
      }
    }
    for (const key of fresh.stations) {
      const st = scene.stations.get(key);
      if (!st) continue;
      const at = (dist[key] ?? late) * msPerPx;
      st.g.animate(
        [{ transform: "scale(0)" }, { transform: "scale(1.15)", offset: 0.7 }, { transform: "scale(1)" }],
        { duration: 450, delay: springDelay + Math.max(0, at - 120), easing: "ease-out", fill: "backwards" });
    }
  }

  // Lines are easier to hover than they look: their hover area reaches past
  // each side by at least HIT_PAD screen px (or HIT_PAD map px, zoomed in).
  const HIT_PAD = 8;
  const GRAB_PAD = 8;
  let hitWidth = 0, grabWidth = 0;
  function updateHitWidth() {
    if (!layout || !cam) return;
    const { r } = clearArea();   // (measured at the start of the frame)
    const mapPerPx = r.width ? cam[2] / r.width : 1;
    // the car's grab area reaches GRAB_PAD screen px past its outline, at any zoom
    const g = 2 * GRAB_PAD * mapPerPx;
    if (Math.abs(g - grabWidth) > 0.05 * grabWidth) {
      grabWidth = g;
      els.map.style.setProperty("--grab", `${g.toFixed(2)}px`);
    }
    const w = layout.stroke + 2 * HIT_PAD * Math.max(1, mapPerPx);
    if (Math.abs(w - hitWidth) < 0.5) return;
    hitWidth = w;
    els.map.style.setProperty("--hit", `${w.toFixed(1)}px`);
  }

  let scene = null;
  function ensureScene() {
    if (scene) return scene;
    const root = el("g", { class: "scene" }, els.map);
    scene = {
      root,
      gLines: el("g", {}, root),
      gHits: el("g", {}, root),     // wider, invisible copies of the lines, for hovering
      gFlights: el("g", { class: "flights" }, root),   // the queue's flight paths, while it's hovered
      gCar: el("g", { class: "car" }, root),
      gStations: el("g", {}, root),
      gSignal: el("g", {}, root),   // the light in the next station, above the stations
      gPlane: el("g", { class: "plane" }, root),   // flies the train between lines that don't meet
      edges: new Map(),      // key -> {path, ln}
      stations: new Map(),   // key -> {g, shape, tag}
      legs: {},
      signal: null,
    };
    // two layers of the same shape: black at 10%, and black at 50% blended as an
    // overlay, so the car reads as a deeper shade of whatever line it's on
    const body = el("polygon", { class: "car-body" }, scene.gCar);
    const tint = el("polygon", { class: "car-tint" }, scene.gCar);
    scene.gCar.style.opacity = 0;
    scene.car = { g: scene.gCar, body, tint, leg: null };
    scene.plane = el("path", { d: PLANE_D }, scene.gPlane);
    scene.gPlane.style.display = "none";
    // what you grab the car by: its outline, a little wider, over everything
    scene.carGrab = el("polygon", { class: "car-grab" }, root);
    scene.carGrab.style.display = "none";
    scene.carGrab.addEventListener("pointerdown", grabCar);
    scene.carGrab.addEventListener("pointermove", dragCar);
    scene.carGrab.addEventListener("pointerup", (e) => dropCar(e, true));
    scene.carGrab.addEventListener("pointercancel", (e) => dropCar(e, false));
    return scene;
  }

  function edgeEl(ln) {
    // with spacing on, each line sits on a casing in the paper's colour, a gap
    // wide on each side, so the gaps between lines carry on where they cross
    const casing = el("path", { class: "casing", d: ln.draw }, scene.gLines);
    const path = el("path", { class: "line", d: ln.draw, "stroke-width": layout.stroke }, scene.gLines);
    // the hover target: the same line, wider and invisible (see updateHitWidth)
    const hit = el("path", { class: "line-hit", d: ln.draw }, scene.gHits);
    const ed = { path, hit, casing, ln };
    const hover = (e) => {
      if (!hoverAllowed(e)) return;
      if (ed.ln.track) showTip(ed.ln.track, e);
      focusEdge(ed.ln.key);
    };
    hit.addEventListener("mouseenter", hover);
    hit.addEventListener("mousemove", (e) => {
      if (els.tip.hidden || tipTrack !== ed.ln.track) hover(e);   // after the camera stops, a nudge brings it back
      else moveTip(e);
    });
    hit.addEventListener("mouseleave", () => { if (sheetOpen) return; hideTip(); setFocus(null); });
    hit.addEventListener("click", () => {
      if (dragged || !ed.ln.track) return;
      const at = lastClick;
      // the card, with buttons, where it was clicked or tapped (a tap waits
      // in case it's the first of a double tap, which zooms instead)
      if (!recentTouch()) { openSheet(ed.ln.track, ed.ln.key, at); return; }
      if (pendingTap) clearTimeout(pendingTap);
      pendingTap = setTimeout(() => { pendingTap = null; openSheet(ed.ln.track, ed.ln.key, at); }, DOUBLE_TAP_MS);
    });
    return ed;
  }

  // Water and parks behind everything, made with the network (the server
  // sends them with each map; they only change when the network does).
  function drawTerrain() {
    const current = els.map.querySelector(".terrain:not(.gone)");
    if (current && current.dataset.network === layout.network) return;
    const g = el("g", { class: "terrain" });
    g.dataset.network = layout.network;
    for (const t of layout.terrain || []) {
      if (t.kind === "river") el("path", { class: "terrain-river", d: t.d, "stroke-width": t.width }, g);
      else el("path", { class: `terrain-${t.kind}`, d: t.d }, g);
    }
    els.map.insertBefore(g, els.map.firstChild);   // under the grid, the lines and all
    fadeIn(g);
    if (current) fadeOut(current, () => current.remove());
  }

  function renderMap() {
    if (!cam) els.map.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
    els.map.style.setProperty("--station-stroke", layout.stationStroke);
    drawTerrain();
    drawGrid();
    els.empty.hidden = layout.lines.length > 0;
    ensureScene();

    const legs = {};
    const fresh = { edges: [], stations: [] };   // new on this map
    const trail = [];   // edges around the train, for framing the camera
    // the camera follows the train: the last few songs, this one and the queue
    const nearTrain = trainStretch();
    const seen = new Set();
    layout.lines.forEach((ln, i) => {
      if (!ln.draw) return;
      seen.add(ln.key);
      const c = lineColor(ln.slot);
      let ed = scene.edges.get(ln.key);
      if (!ed) {
        ed = edgeEl(ln);
        scene.edges.set(ln.key, ed);
        fresh.edges.push(ln.key);   // drawn on below, spreading from the train's station
      } else {
        ed.path.classList.remove("gone");
        ed.casing.classList.remove("gone");
        tweenAttr(ed.casing, "d", ln.draw);
        if (!tweenAttr(ed.path, "d", ln.draw)) {
          // can't blend these two shapes: fade the new one in over the old
          const ghost = ed.path.cloneNode();
          ghost.removeAttribute("data-tw");
          ghost.classList.add("ghost");
          ghost.setAttribute("d", ed.prevDraw || ln.draw);
          scene.gLines.insertBefore(ghost, ed.path);
          fadeIn(ed.path);
          fadeOut(ghost, () => ghost.remove());
        }
      }
      ed.prevDraw = ln.draw;
      if (layout.casing) ed.casing.setAttribute("stroke-width", layout.casing);
      ed.casing.style.display = layout.casing ? "" : "none";
      ed.hit.setAttribute("d", ln.draw);
      ed.hit.classList.toggle("song", !!ln.track);
      ed.hit.classList.remove("gone");
      ed.ln = ln;
      ed.path.setAttribute("stroke", c);
      ed.path.classList.toggle("song", !!ln.track);
      if (ln.track && nearTrain.has(ln.track)) trail.push(ln);

      const leg = { ln, path: ed.path, color: c, fA: 0, fB: 1 };
      if (ln.track && snap && snap.now && ln.track === snap.now.track && ln.from && ln.to) {
        const r = measure(ln.draw);
        const len = r.getTotalLength();
        const samples = [];
        for (let s = 0; s <= len; s += 2) samples.push([s, r.getPointAtLength(s)]);
        leg.fA = nearestLength(samples, ln.from[0], ln.from[1]) / (len || 1);
        leg.fB = nearestLength(samples, ln.to[0], ln.to[1]) / (len || 1);
      }
      legs[ln.id] = leg;
    });
    for (const [key, ed] of scene.edges) {
      if (seen.has(key) || ed.path.classList.contains("gone")) continue;
      ed.hit.classList.add("gone");
      fadeOut(ed.casing, () => ed.casing.remove());
      fadeOut(ed.path, () => { ed.path.remove(); ed.hit.remove(); if (scene.edges.get(key) === ed) scene.edges.delete(key); });
    }

    // dashed links: the queue running on to a queued song's own line
    const seenSt = new Set();
    layout.stations.forEach((st, i) => {
      const key = st.key.join(",");
      seenSt.add(key);
      let s = scene.stations.get(key);
      if (!s) {
        const g = el("g", { class: "station" }, scene.gStations);
        const shape = el(st.tag, Object.assign({ class: "shape" }, st.attrs), g);
        s = { g, shape, tag: st.tag };
        scene.stations.set(key, s);
        drawDots(s, st);
        g.addEventListener("mouseenter", (e) => { if (hoverAllowed(e)) focusStation(key); });
        g.addEventListener("mouseleave", () => { if (!sheetOpen && !stationDrag) setFocus(null); });
        g.addEventListener("pointerdown", (e) => grabStation(e, key));
        g.addEventListener("pointermove", dragStation);
        g.addEventListener("pointerup", (e) => dropStation(e));
        g.addEventListener("pointercancel", (e) => dropStation(e));
        fresh.stations.push(key);
        return;
      }
      s.g.classList.remove("gone");
      if (s.tag === st.tag) {
        // same shape: slide and stretch it to its new place
        for (const [k, v] of Object.entries(st.attrs)) {
          if (!tweenAttr(s.shape, k, v)) s.shape.setAttribute(k, v);
        }
      } else {
        // a circle becoming a capsule (or back): cross-fade the two
        const old = s.shape;
        s.shape = el(st.tag, Object.assign({ class: "shape" }, st.attrs), s.g);
        s.tag = st.tag;
        fadeIn(s.shape);
        fadeOut(old, () => old.remove());
      }
      drawDots(s, st);
    });
    for (const [key, s] of scene.stations) {
      if (seenSt.has(key) || s.g.classList.contains("gone")) continue;
      fadeOut(s.g, () => { s.g.remove(); if (scene.stations.get(key) === s) scene.stations.delete(key); });
    }

    scene.legs = legs;
    view = scene;
    updateHitWidth();
    spring(fresh, firstRender);
    applyFocus();
    frameContent(trail);
    firstRender = false;
  }

  // A station's route dots (when they're on): a dot for each line stopping
  // there in that line's colour, or one dot split in stripes in a round
  // station several lines share. Over the station's outline; moved with it.
  function drawDots(s, st) {
    const dots = st.dots || [];
    if (!s.dots) {
      if (!dots.length) return;
      s.dots = el("g", { class: "dots" }, s.g);
    }
    const sig = JSON.stringify(dots) + COLORS.join();   // (redrawn in the other mode's colours)
    if (s.dots.dataset.sig !== sig) {
      s.dots.dataset.sig = sig;
      s.dots.replaceChildren();
      for (const dot of dots) el(dot.tag, Object.assign({ fill: lineColor(dot.slot), "data-slot": dot.slot }, dot.attrs), s.dots);
    }
    const o = st.dotShift;
    s.dots.setAttribute("transform", o ? `translate(${o[0]} ${o[1]})` : "");
    if (s.dots !== s.g.lastChild) s.g.appendChild(s.dots);   // over the outline, even a new one
  }

  // Fit the camera to the stretch of trail around the train, so it fills the
  // screen; the rest of the map runs off around it.
  // frame() eases the viewBox toward it.
  // The songs the camera frames: the one playing, and the track joined to it
  // without a break: back through your recent plays (up to FRAME_HISTORY) and
  // on through the queue, each only as far as the line runs on unbroken (a
  // flight or a jump ends it), so a scattered trail never zooms the view out
  // to the whole map.
  function trainStretch() {
    const out = new Set();
    if (!snap || !snap.now || !layout) return out;
    const lineOf = (t) => { const so = layout.songs && layout.songs[t]; return so && so.line != null ? layout.lines[so.line] : null; };
    const same = (p, q) => p && q && Math.hypot(p[0] - q[0], p[1] - q[1]) < 1;
    const now = lineOf(snap.now.track);
    out.add(snap.now.track);
    if (!now) return out;
    let at = now;
    for (const t of snap.history.slice(0, FRAME_HISTORY)) {
      const ln = lineOf(t);
      if (!ln || !same(ln.to, at.from)) break;
      out.add(t);
      at = ln;
    }
    at = now;
    for (const t of snap.queue.slice(0, FRAME_QUEUE)) {
      const ln = lineOf(t);
      if (!ln || !same(ln.from, at.to)) break;
      out.add(t);
      at = ln;
    }
    return out;
  }

  function frameContent(trail) {
    const pts = [];
    for (const ln of trail) {
      if (ln.start) pts.push(ln.start);
      if (ln.end) pts.push(ln.end);
    }
    // the view a double-click would show (worked out here, never applied here except
    // on the very first map: the camera itself is left alone)
    if (!pts.length) {
      fitBox = [0, 0, layout.width, layout.height];
    } else {
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs);
      const y0 = Math.min(...ys), y1 = Math.max(...ys);
      const m = 110;
      const w = Math.max(x1 - x0 + 2 * m, 900);
      const h = Math.max(y1 - y0 + 2 * m, 500);
      fitBox = [(x0 + x1) / 2 - w / 2, (y0 + y1) / 2 - h / 2, w, h];
    }
    fitTarget = fitView(fitBox);
    // only the first map places the camera; after that a redrawn map leaves
    // the view where it is and how far it's zoomed (a double-click or
    // Follow move it; following carries on at its zoom)
    if (cam) return;
    camTarget = firstView(fitTarget);
    if (!cam) {
      cam = camTarget.slice();
      els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
    }
  }

  // The first view, on load, is closer in than that: at most FIRST_SHARE of
  // the network's width and height (and FIRST_W map px across), so there's
  // always more map than fits, centred on the song playing (or where the view
  // was). Zooming out, a double-click or Follow show the rest.
  const FIRST_SHARE = 0.5;
  const FIRST_W = 1800;
  const FIRST_MIN_W = 700;   // ... but never closer than this
  function firstView(view) {
    if (!layout.stations.length) return view.slice();
    const xs = layout.stations.map((st) => st.center[0]), ys = layout.stations.map((st) => st.center[1]);
    const netW = Math.max(...xs) - Math.min(...xs), netH = Math.max(...ys) - Math.min(...ys);
    let k = Math.min(1, FIRST_W / view[2], (FIRST_SHARE * netW) / view[2], (FIRST_SHARE * netH) / view[3]);
    k = Math.max(k, Math.min(1, FIRST_MIN_W / view[2]));
    if (k >= 1) return view.slice();
    const fy = clearArea().fy;
    let cx = view[0] + view[2] / 2, cy = view[1] + view[3] * fy;
    const so = snap && snap.now && layout.songs && layout.songs[snap.now.track];
    const ln = so && so.line != null ? layout.lines[so.line] : null;
    if (ln && ln.start && ln.end) { cx = (ln.start[0] + ln.end[0]) / 2; cy = (ln.start[1] + ln.end[1]) / 2; }
    return clampView(centreOn(cx, cy, view[2] * k, view[3] * k));
  }

  // ---------- zoom and pan ----------

  let fitTarget = null;
  let fitBox = null;        // the stretch of map to fit, before fitting it to the screen

  // The map fills the window; the header and the card float over it. This is
  // the part left clear between them, in px from the map's top and bottom.
  let clearMemo = null;   // cleared at the start of every frame, and on resize
  function clearArea() {
    if (clearMemo) return clearMemo;
    clearMemo = measureClearArea();
    return clearMemo;
  }
  // (The map's box is measured here once a frame, or after a resize, and read
  // from here by the camera and the gestures: measuring it again after the
  // page has changed would make the browser lay it out again there and then.)
  function measureClearArea() {
    const r = els.map.getBoundingClientRect();
    // (in quiet mode the header is hidden: the map has the top of the screen)
    const top = document.body.classList.contains("quiet") ? 0
      : Math.max(0, document.querySelector(".topbar").getBoundingClientRect().bottom - r.top);
    const bottom = Math.max(0, r.bottom - els.np.getBoundingClientRect().top);
    const h = Math.max(120, r.height - top - bottom);
    return { r, top, bottom, h, fy: (top + h / 2) / (r.height || 1) };   // fy: where its middle is, down the map
  }

  // A view box showing `box` whole in the clear area, at the map's shape.
  function fitView(box) {
    const { r, h: clearH, fy } = clearArea();
    if (!r.width || !r.height) return box.slice();
    let k = Math.max(box[2] / r.width, box[3] / clearH);   // map px per screen px
    k = Math.min(k, maxViewWidth() / r.width);              // never wider than the zoom-out limit
    const w = r.width * k, h = r.height * k;
    const cx = box[0] + box[2] / 2, cy = box[1] + box[3] / 2;
    return [cx - w / 2, cy - h * fy, w, h];
  }

  // A view box of size w x h with (x, y) in the middle of the clear area.
  function centreOn(x, y, w, h) {
    return [x - w / 2, y - h * clearArea().fy, w, h];
  }

  // Grow a view box to the map element's shape, so map px scale evenly.
  function fitAspect(box) {
    const r = clearArea().r;   // the map's box (measured once a frame)
    if (!r.width || !r.height) return box.slice();
    let [x, y, w, h] = box;
    const aspect = r.width / r.height;
    if (w / h < aspect) { const nw = h * aspect; x -= (nw - w) / 2; w = nw; }
    else { const nh = w / aspect; y -= (nh - h) / 2; h = nh; }
    return [x, y, w, h];
  }

  function toMap(clientX, clientY) {
    const r = clearArea().r;   // the map's box (measured once a frame)
    return [cam[0] + ((clientX - r.left) / r.width) * cam[2], cam[1] + ((clientY - r.top) / r.height) * cam[3]];
  }

  function setView(box) {
    camAnim = null;
    box = clampView(box);
    cam = box.slice();
    camTarget = box.slice();
    els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
    if (!userView) userView = true;
  }

  // How far out the one-handed zoom goes: until the network (and its
  // margin) fills the clear area top to bottom, or across if that comes
  // first, so on a phone held upright it never shrinks to a strip with empty
  // map above and below it (a pinch can still go out to the whole network).
  function gestureMaxWidth() {
    const b = mapBounds();
    const { r, h } = clearArea();
    const full = maxViewWidth();
    if (!b || !r.width || !h) return full;
    return Math.max(ZOOM_MIN_W * 4, Math.min(full, (b.h * r.width) / h));
  }

  // Zoom by `factor` (> 1 zooms in) keeping the map point under (clientX, clientY)
  // still, or, while following the train, keeping the train in the middle.
  // `limit`: a nearer zoom-out limit than the usual (it never zooms in to
  // meet it, if the view is already wider).
  function zoomAt(clientX, clientY, factor, limit) {
    if (!cam) return;
    if (!pointers.size) fling = null;   // a zoom (not the pinch that just let go) stops a glide
    cameraMoved();
    const capped = (wide) => {
      const full = maxViewWidth();
      return limit ? Math.min(full, Math.max(limit, Math.min(wide, full))) : full;
    };
    if (following) {
      // zoom the view the camera is gliding to, around the train
      const base = camTarget || cam;
      const maxW = capped(base[2]);
      const w = Math.min(maxW, Math.max(ZOOM_MIN_W, base[2] / factor));
      const h = base[3] * (w / base[2]);
      const c = carPoint || { x: base[0] + base[2] / 2, y: base[1] + base[3] / 2 };
      camTarget = centreOn(c.x, c.y, w, h);
      const cx = cam[0] + cam[2] / 2, cy = cam[1] + cam[3] / 2;
      const cw = Math.min(capped(cam[2]), Math.max(ZOOM_MIN_W, cam[2] / factor));
      const ch = cam[3] * (cw / cam[2]);
      cam = [cx - cw / 2, cy - ch / 2, cw, ch];
      els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
      return;
    }
    const w = Math.min(capped(cam[2]), Math.max(ZOOM_MIN_W, cam[2] / factor));
    const f = cam[2] / w;
    const [mx, my] = toMap(clientX, clientY);
    const h = cam[3] / f;
    setView([mx - (mx - cam[0]) / f, my - (my - cam[1]) / f, w, h]);
  }

  function panBy(dxPx, dyPx) {
    setFollow(false);   // moving the map ends following
    cameraMoved();
    const r = clearArea().r;   // the map's box (measured once a frame)
    setView([cam[0] - (dxPx / r.width) * cam[2], cam[1] - (dyPx / r.height) * cam[3], cam[2], cam[3]]);
  }

  // ---------- follow the train ----------

  const FOLLOW_W = 1500;    // view width (map px) following starts at, if zoomed further out

  function setFollow(on) {
    if (on === following) return;
    following = on;
    if (on) fling = camAnim = null;
    updateFollowBtn();
    if (!on || !cam) return;
    userView = true;
    let [, , w, h] = cam;
    if (w > FOLLOW_W) { h *= FOLLOW_W / w; w = FOLLOW_W; }
    const c = carPoint || { x: cam[0] + cam[2] / 2, y: cam[1] + cam[3] / 2 };
    camTarget = centreOn(c.x, c.y, w, h);   // frame() glides there
  }

  els.follow.addEventListener("click", () => setFollow(true));

  // The Follow button sits above the Now Playing card while there's a train to
  // follow and you aren't; otherwise it's tucked away under the card.
  let trainShown = false;
  function updateFollowBtn() {
    const tucked = following || !trainShown;
    els.follow.style.setProperty("--follow-w", `${els.follow.offsetWidth}px`);   // the place it gives up when tucked
    if (els.follow.classList.contains("tucked") === tucked) return;
    els.follow.classList.toggle("tucked", tucked);
    els.follow.setAttribute("aria-hidden", String(tucked));
    els.follow.tabIndex = tucked ? -1 : 0;
  }
  updateFollowBtn();   // measured from the start, so a tucked Follow takes no room
  // the dock sits on the card's top edge, wherever the card's scale puts it
  function placeFollowDock() {
    const top = els.np.getBoundingClientRect().top;
    document.documentElement.style.setProperty("--card-top", `${Math.max(0, innerHeight - top)}px`);
  }
  // the car on the progress bar: click it to follow the train on the map
  // Dragging it moves playback to that point in the song; a click (no drag)
  // follows the train on the map.
  // While a car (this one or the map's) is held, the cursor is a closed hand
  // everywhere on the page, from the press until it's let go: the cursor
  // comes from whatever is under the pointer, so without this it would change
  // as the hand slid off the car onto the card, a station or the header.
  // (Over a car that isn't held, it's an open hand: see .np-car-hit and .car-grab.)
  const holdCursor = (on) => document.documentElement.classList.toggle("holding", on);

  let scrubStart = null;
  els.carHit.addEventListener("pointerdown", (e) => {
    if (!currentTrack()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    scrubStart = { x: e.clientX, moved: false };
    holdCursor(true);
    try { els.carHit.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
  });
  els.carHit.addEventListener("pointermove", (e) => {
    if (!scrubStart) return;
    if (!scrubStart.moved && Math.abs(e.clientX - scrubStart.x) < 4) return;
    scrubStart.moved = true;
    const r = els.track.getBoundingClientRect();
    const carW = els.car.getBoundingClientRect().width;
    const f = (e.clientX - r.left - carW / 2) / Math.max(1, r.width - carW);
    scrub = { f: Math.max(0, Math.min(1, f)) };
  });
  const endScrub = () => {
    holdCursor(false);
    if (!scrubStart) return;
    const moved = scrubStart.moved;
    scrubStart = null;
    if (moved && scrub) {
      const t = currentTrack();
      const f = scrub.f;
      scrub = null;
      if (t) seekTo(f * (t.duration_ms || 0));
    }
    if (moved) suppressCarClick = true;
  };
  let suppressCarClick = false;
  els.carHit.addEventListener("pointerup", endScrub);
  els.carHit.addEventListener("pointercancel", () => { holdCursor(false); scrubStart = null; scrub = null; });
  els.carHit.addEventListener("lostpointercapture", () => { if (!scrubStart) holdCursor(false); });
  els.carHit.addEventListener("click", () => {
    if (suppressCarClick) { suppressCarClick = false; return; }
    if (carPoint) setFollow(true);
  });

  async function seekTo(ms) {
    if (!snap || !snap.now) return;
    const backup = { progress: snap.now.progress_ms, at: received };
    snap.now.progress_ms = Math.round(ms);   // show it there straight away
    received = performance.now();
    drift = 0;
    seekHold = { track: snap.now.track, until: received + SEEK_HOLD_MS };
    enterAt = null;   // into the station afresh if this is the end
    if (snap.mode === "apple") {
      try {
        await (await appleKit()).seekToTime(ms / 1000);
      } catch (err) {
        snap.now.progress_ms = backup.progress;
        received = backup.at;
        seekHold = null;
        toast(appleMessage(err, "Couldn't move playback."));
      }
      return;
    }
    try {
      const res = await fetch("/api/seek", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position_ms: Math.round(ms), demo: snap.mode === "demo" }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) {
        snap.now.progress_ms = backup.progress;
        received = backup.at;
        seekHold = null;
        toast(out.error || "Couldn't move playback.");
        return;
      }
      setTimeout(pollNow, 700);
    } catch (err) {
      toast("Couldn't reach Music Metro to move playback.");
    }
  }

  function resetView() {
    setFollow(false);
    userView = false;
    if (fitBox) camTarget = fitTarget = fitView(fitBox);
  }

  // Trackpad: a two-finger scroll moves the camera (as dragging does, so it
  // stops following the train), and a pinch zooms around the pointer (while
  // following, around the train). Browsers send a pinch as a wheel event with
  // ctrl held (Safari as gesture events, below). A mouse's scroll wheel,
  // which steps in whole notches, still zooms.
  // (A trackpad's stream can hit a notch-sized step by chance: once it's been
  // seen scrolling finely, the rest of that scroll counts as a trackpad too.)
  let fineWheelAt = -1e9;
  const wheelNotch = (e) => {
    const notch = e.deltaMode !== 0 || (e.deltaX === 0 && e.wheelDeltaY && Math.abs(e.wheelDeltaY) % 120 === 0);
    if (!notch) fineWheelAt = e.timeStamp;
    return notch && e.timeStamp - fineWheelAt > 400;
  };
  function onMapWheel(e) {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const pinching = e.ctrlKey && !e.metaKey;
    if (!pinching && !wheelNotch(e)) {
      panBy(-e.deltaX * unit, -e.deltaY * unit);
      return;
    }
    const dy = (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) * unit;
    zoomAt(e.clientX, e.clientY, Math.exp(-dy * (pinching ? 0.012 : 0.0022)));
  }
  els.map.addEventListener("wheel", onMapWheel, { passive: false });

  // Safari's trackpad pinch
  let gestureScale = 1;
  const onGestureStart = (e) => { e.preventDefault(); gestureScale = 1; };
  const onGestureChange = (e) => {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, e.scale / gestureScale);
    gestureScale = e.scale;
  };
  els.map.addEventListener("gesturestart", onGestureStart);
  els.map.addEventListener("gesturechange", onGestureChange);

  // Drag (left or middle mouse button, or one finger) moves the map; two
  // fingers pinch-zoom it.
  const pointers = new Map();
  let pinch = null;

  // A finger flicked off the map lets it glide on and slow to a stop, as an
  // iPhone's scrolling and Apple Maps do: it carries on at the speed the
  // finger was moving as it lifted (over its last few moves), the speed
  // falling by the same share every millisecond (0.996, quicker than
  // iOS's 0.998), so it covers about a quarter of a second's worth of that
  // speed in all. A finger that stopped, or was only creeping, before
  // lifting doesn't fling it. Touching the map again,
  // zooming or following the train stops it.
  const FLING_DECAY = 0.996;      // speed kept per millisecond
  const FLING_WINDOW_MS = 100;    // the finger's speed as it lifts: over its moves in this long
  const FLING_MIN = 0.35;         // px/ms: slower than this, no fling (counts as stopped)
  const FLING_MAX = 8;            // px/ms
  function startFling(e) {
    const now = e.timeStamp;
    const recent = flingTrail.filter(([t]) => now - t <= FLING_WINDOW_MS);
    flingTrail = [];
    if (recent.length < 2) return;
    const [t0, x0, y0] = recent[0], [t1, x1, y1] = recent[recent.length - 1];
    if (now - t1 > 40 || t1 - t0 < 8) return;   // held still before lifting
    let vx = (x1 - x0) / (t1 - t0), vy = (y1 - y0) / (t1 - t0);
    const v = Math.hypot(vx, vy);
    if (v < FLING_MIN) return;
    if (v > FLING_MAX) { vx *= FLING_MAX / v; vy *= FLING_MAX / v; }
    fling = { vx, vy };
  }
  function stepFling(dt) {
    if (!fling || !cam || following) { fling = null; return; }
    const keep = Math.pow(FLING_DECAY, dt);
    // the distance covered over this frame, as the speed falls
    const k = (1 - keep) / -Math.log(FLING_DECAY);
    const before = cam.slice();
    const dx = fling.vx * k, dy = fling.vy * k;
    panBy(dx, dy);
    // at the edge of the map: stop going that way
    const r = clearArea().r;   // the map's box (measured once a frame)
    if (Math.abs(dx) > 0.01 && Math.abs((before[0] - cam[0]) * r.width / cam[2] - dx) > Math.abs(dx) * 0.5) fling.vx = 0;
    if (Math.abs(dy) > 0.01 && Math.abs((before[1] - cam[1]) * r.height / cam[3] - dy) > Math.abs(dy) * 0.5) fling.vy = 0;
    fling.vx *= keep;
    fling.vy *= keep;
    if (Math.hypot(fling.vx, fling.vy) < 0.01) fling = null;
  }
  // the middle button would otherwise start the browser's autoscroll
  els.map.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); });
  // One-handed zoom, as on iOS: double-tap the map with a finger to zoom in
  // on that spot; double-tap and keep the finger down, then slide it down to
  // zoom in or up to zoom out, around where it tapped. On a touch screen a
  // tap on a song's line waits a moment before opening its card, in case it's
  // the first of a double tap.
  const DOUBLE_TAP_MS = 300;    // the second tap's press within this long of the first lifting
  const DOUBLE_TAP_PX = 40;     // and this near it
  const TAP_ZOOM_PER_PX = 0.007;   // one-finger zoom: the scale changes by e^(this) per px slid (100px about 2x)
  const DOUBLE_TAP_ZOOM_MS = 350;  // a double tap's zoom in, easing out
  let lastTap = null;   // {t, x, y}: a touch that lifted without moving the map
  let tapZoom = null;   // {id, x, y, lastY, moved}: a double tap's second press
  let pendingTap = null;   // a line's card, waiting to see if a second tap follows

  // Zoom by `factor` around (clientX, clientY), the camera gliding there.
  function zoomGlide(clientX, clientY, factor) {
    if (!cam) return;
    fling = null;
    cameraMoved();
    const maxW = maxViewWidth();
    const base = camTarget || cam;
    const w = Math.min(maxW, Math.max(ZOOM_MIN_W, base[2] / factor));
    const h = base[3] * (w / base[2]);
    if (following) {
      const c = carPoint || { x: base[0] + base[2] / 2, y: base[1] + base[3] / 2 };
      camTarget = centreOn(c.x, c.y, w, h);
      return;
    }
    // the map point under the finger stays under it
    const [mx, my] = toMap(clientX, clientY);
    const fx = (mx - cam[0]) / cam[2], fy = (my - cam[1]) / cam[3];
    camAnim = { from: cam.slice(), to: clampView([mx - fx * w, my - fy * h, w, h]), t0: performance.now() };
    camTarget = camAnim.to.slice();
    userView = true;
  }

  function onMapPointerDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return false;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    fling = null;   // a touch catches the gliding map
    camAnim = null;
    flingTrail = [];
    if (pointers.size === 1) dragged = false;
    tapZoom = null;
    if (e.pointerType === "touch" && pointers.size === 1 && lastTap && e.timeStamp - lastTap.t < DOUBLE_TAP_MS
        && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DOUBLE_TAP_PX) {
      tapZoom = { id: e.pointerId, x: e.clientX, y: e.clientY, lastY: e.clientY, moved: false };
      dragged = true;   // not a tap on whatever is under it
      if (pendingTap) { clearTimeout(pendingTap); pendingTap = null; }
    }
    lastTap = null;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    return true;
  }
  els.map.addEventListener("pointerdown", onMapPointerDown);
  // The second tap of a double tap is the zoom's, not the browser's: without
  // this, iOS takes a double tap (and the slide after it) as selecting text.
  // (Cancelling the touch also stops it counting as a tap on what's under it.)
  const isSecondTap = (t) => {
    const p = t.changedTouches && t.changedTouches[0];
    return !!(lastTap && p && t.timeStamp - lastTap.t < DOUBLE_TAP_MS
      && Math.hypot(p.clientX - lastTap.x, p.clientY - lastTap.y) < DOUBLE_TAP_PX);
  };
  const holdTouch = (t) => { if (t.touches.length === 1 && (tapZoom || isSecondTap(t))) t.preventDefault(); };
  for (const target of [els.map, els.meTag]) {
    target.addEventListener("touchstart", holdTouch, { passive: false });
    target.addEventListener("touchmove", (t) => { if (tapZoom) t.preventDefault(); }, { passive: false });
  }
  els.map.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (tapZoom && tapZoom.id === e.pointerId && pointers.size === 1) {
      if (!tapZoom.moved && Math.abs(cur.y - tapZoom.y) < 4) return;
      if (!tapZoom.moved) {
        tapZoom.moved = true;
        try { els.map.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
        hideTip();
        setFocus(null);
      }
      zoomAt(tapZoom.x, tapZoom.y, Math.exp((cur.y - tapZoom.lastY) * TAP_ZOOM_PER_PX), gestureMaxWidth());   // down zooms in
      tapZoom.lastY = cur.y;
      pointers.set(e.pointerId, cur);
      return;
    }
    if (pointers.size > 1) tapZoom = null;
    if (pointers.size === 1) {
      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      if (!dragged && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 3) return;
      if (!dragged) {
        dragged = true;
        try { els.map.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
        els.map.classList.add("dragging");
        hideTip();
        setFocus(null);
      }
      panBy(dx, dy);
      pointers.set(e.pointerId, cur);
      if (e.pointerType === "touch") {
        flingTrail.push([e.timeStamp, cur.x, cur.y]);
        if (flingTrail.length > 20) flingTrail.shift();
      }
    } else if (pointers.size === 2 && pinch) {
      flingTrail = [];
      pointers.set(e.pointerId, cur);
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      dragged = true;
      if (!following) panBy(mid.x - pinch.x, mid.y - pinch.y);   // a pinch only zooms while following
      if (pinch.d > 0) zoomAt(mid.x, mid.y, d / pinch.d);
      pinch = { d, x: mid.x, y: mid.y };
    }
  });
  function endPointer(e) {
    // a press on your picture that didn't move the map: follow your train
    if (tagPress === e.pointerId) {
      tagPress = null;
      if (e.type === "pointerup" && !dragged) setFollow(true);
    }
    const wasPinch = !!pinch || pointers.size > 1;
    if (tapZoom && tapZoom.id === e.pointerId) {
      // a double tap that didn't slide: zoom in on it
      if (e.type === "pointerup" && !tapZoom.moved && !wasPinch) zoomGlide(tapZoom.x, tapZoom.y, 2);
      tapZoom = null;
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (!pointers.size) els.map.classList.remove("dragging");
      return;
    }
    // a touch that lifted without moving the map: maybe the first of a double tap
    if (e.type === "pointerup" && e.pointerType === "touch" && !dragged && !wasPinch && pointers.has(e.pointerId)) {
      lastTap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    }
    // the last finger off a drag (not a pinch, not cancelled): the map glides on
    if (e.type === "pointerup" && e.pointerType === "touch" && dragged && !wasPinch && pointers.has(e.pointerId)) startFling(e);
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (wasPinch) flingTrail = [];
    if (!pointers.size) els.map.classList.remove("dragging");
  }
  els.map.addEventListener("pointerup", endPointer);
  els.map.addEventListener("pointercancel", endPointer);
  els.map.addEventListener("dblclick", () => { if (!recentTouch()) resetView(); });   // (a double tap zooms in instead)

  // Your picture by the train floats over the map, but the map's gestures go
  // through it: the wheel and trackpad pinch zoom and pan, and a drag (or a
  // pinch with a finger on it) moves the map, the map taking the pointer from
  // there. A press that doesn't move follows your train.
  let tagPress = null;   // the pointer pressing your picture
  els.meTag.addEventListener("wheel", onMapWheel, { passive: false });
  els.meTag.addEventListener("gesturestart", onGestureStart);
  els.meTag.addEventListener("gesturechange", onGestureChange);
  els.meTag.addEventListener("pointerdown", (e) => {
    if (!onMapPointerDown(e)) return;
    e.preventDefault();   // no focus ring or text selection from the press
    tagPress = e.pointerId;
    try { els.map.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
  });
  window.addEventListener("resize", () => {
    clearMemo = null;
    scaleCard();
    sizeQueue();
    moveTip();
    if (cam) setViewQuiet(fitAspect(cam));
    if (!userView && fitBox) camTarget = fitTarget = fitView(fitBox);
  });

  function setViewQuiet(box) {
    box = clampView(box);
    cam = box.slice();
    if (userView) camTarget = box.slice();
    els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
  }

  // The card spans the window, 18px in from each side, up to CARD_MAX: on
  // wider screens it stays that wide, centred. Below the mockup's 686px it
  // keeps that layout and is scaled down instead.
  const CARD_MIN = 686;
  const CARD_MAX = 760;
  let barScale = 1;
  // The card is laid out at the mockup's sizes and drawn at CARD_SCALE of
  // them, every part in proportion. Where even that is too wide (phones), it's
  // scaled down further to fit.
  const CARD_SCALE = 0.7;
  function scaleCard() {
    // body width, not innerWidth: on phones the unscaled card can widen the
    // layout viewport and make innerWidth report more than the screen
    const avail = document.body.clientWidth - 36;
    els.np.style.width = `${Math.min(CARD_MAX, Math.max(CARD_MIN, avail / CARD_SCALE))}px`;
    const k = Math.min(CARD_SCALE, avail / CARD_MIN);
    els.np.style.zoom = String(k);
    document.documentElement.style.setProperty("--card-scale", String(CARD_SCALE));
    // squeezed below the usual scale (phones): grow the progress bar back up
    // (by up to 1.8x) so it stays readable
    barScale = k < CARD_SCALE ? Math.min(1.8, CARD_SCALE / k) : 1;
    els.bar.style.setProperty("--bs", String(barScale));
    marqueeBoxes().forEach(fitMarquee);
    placeFollowDock();
  }

  // ---------- sliding text ----------

  const marqueeBoxes = () => [els.title, els.artist, els.album, els.nextTitle, els.nextArtist];

  // href: a Spotify page for this text; clicking it opens the page
  function setMarquee(box, text, tid = "", href = "") {
    const span = box.querySelector(".mq");
    span.dataset.tid = tid || "";
    if (span.dataset.text === text && (box.dataset.href || "") === (href || "")) return;
    span.dataset.text = text;
    span.textContent = text;
    if (href) {
      box.dataset.href = href;
      box.classList.add("linked");
      box.title = `Open in ${serviceName()}`;
    } else {
      delete box.dataset.href;
      box.classList.remove("linked");
      box.removeAttribute("title");
    }
    fitMarquee(box);
  }

  // Hovered, a name on the card (the song playing's, Next Up's, the queue
  // sheet's) is drawn a little toward the pointer: up to MAGNET_MAX px, more
  // the further the pointer is from its middle. Clicked, it opens its Spotify
  // page. One set of listeners for the whole card, as the sheet's rows are
  // redrawn with each update.
  const MAGNET_MAX = 4, MAGNET_PULL = 0.12;
  const MAGNETIC = ".linked, .np-next-title, .np-next-artist";
  let magnetBox = null;
  els.np.addEventListener("mousemove", (e) => {
    const box = qsheet.drag ? null : e.target.closest(MAGNETIC);
    if (magnetBox && magnetBox !== box) magnetBox.style.translate = "";
    magnetBox = box;
    const span = box && box.querySelector(".mq");
    if (!span || !span.dataset.text) return;
    const text = span.getBoundingClientRect();
    const k = parseFloat(els.np.style.zoom) || 1;
    const clamp = (v) => Math.max(-MAGNET_MAX, Math.min(MAGNET_MAX, v));
    const dx = clamp(((e.clientX - (text.left + text.width / 2)) * MAGNET_PULL) / k);
    const dy = clamp(((e.clientY - (text.top + text.height / 2)) * MAGNET_PULL) / k);
    box.style.translate = `${dx.toFixed(2)}px ${dy.toFixed(2)}px`;
  });
  els.np.addEventListener("mouseleave", () => {
    if (magnetBox) magnetBox.style.translate = "";
    magnetBox = null;
  });

  // Text wider than its box slides across to its end and back, pausing at each
  // end, at a reading pace. The box reaches out to the card's edge; the text
  // slides within the space it would have had, and fades out beyond it.
  function fitMarquee(box) {
    const span = box.querySelector(".mq");
    span.classList.remove("slide");
    box.classList.remove("sliding");   // both restart together, so the fade keeps time with the slide
    const cs = getComputedStyle(box);
    const room = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const over = span.offsetWidth - room;
    if (over <= 1) return;
    const travel = over / 60;                       // seconds, at 60px a second
    const dur = Math.max(5, (2 * travel) / 0.64);   // the slides take 64% of a cycle
    span.style.setProperty("--mq-shift", `${-over}px`);
    span.style.setProperty("--mq-dur", `${dur.toFixed(2)}s`);
    box.style.setProperty("--mq-dur", `${dur.toFixed(2)}s`);
    void span.offsetWidth;                          // restart from the beginning
    span.classList.add("slide");
    box.classList.add("sliding");
  }

  // A signal light in the station the train is heading for: a dot in the
  // colour of the line coming in, blinking, centred where that line meets the
  // station (on its own lane, which in a capsule isn't the capsule's middle).
  const SIGNAL = { r: 12 };

  // Where the light sits: in a round station, its middle; in a capsule or a
  // square one, on the side the incoming line comes in from, with the same
  // padding all round as the light has in a round station: in the middle of
  // that side if the line comes in near its middle, else in the corner the
  // line comes in nearest (as far in from both sides).
  function signalSpot(ln) {
    const st = layout.stations.find((t) => Math.hypot(t.center[0] - ln.to[0], t.center[1] - ln.to[1]) < 1);
    if (!st || st.tag !== "rect") return ln.end;
    const a = st.attrs, half = layout.stationStroke / 2;
    const cx = a.x + a.width / 2, cy = a.y + a.height / 2;
    const hw = a.width / 2 - half, hh = a.height / 2 - half, rr = Math.max(0, (a.rx || 0) - half);
    const pad = Math.max(2, layout.stationRadius - half - SIGNAL.r);
    // where the light's middle may go: the inside, less the light and its padding
    const inset = SIGNAL.r + pad;
    const bx = Math.max(0, hw - inset), by = Math.max(0, hh - inset);
    // where the line comes in: walk back along it from its end until it leaves
    // the station (signed distance from the inside edge, negative inside)
    const sd = (x, y) => {
      const qx = Math.abs(x - cx) - (hw - rr), qy = Math.abs(y - cy) - (hh - rr);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rr;
    };
    const path = measure(ln.d);
    const len = path.getTotalLength();
    let e = path.getPointAtLength(len);
    for (let t = len - 1; t >= 0; t -= 1) {
      const q = path.getPointAtLength(t);
      if (sd(q.x, q.y) > 0) break;
      e = q;
    }
    const dx = e.x - cx, dy = e.y - cy;
    // across the side it comes in on: the middle, or the nearer corner
    const along = (d, b) => (!b ? 0 : Math.abs(d) > b / 2 ? Math.sign(d) * b : 0);
    if (Math.abs(dx) / (hw || 1) >= Math.abs(dy) / (hh || 1)) {
      return [cx + Math.sign(dx) * bx, cy + along(dy, by)];   // from the left or right
    }
    return [cx + along(dx, bx), cy + Math.sign(dy) * by];     // from the top or bottom
  }

  // Light or dark mode switched (theme.js): the lines, the route dots, the
  // car, the signal and the card's circles take the new mode's colours, in
  // place (the map isn't redrawn, so nothing moves)
  window.addEventListener("themechange", () => {
    usePalette();
    if (scene) {
      for (const ed of scene.edges.values()) ed.path.setAttribute("stroke", lineColor(ed.ln.slot));
      for (const leg of Object.values(scene.legs || {})) leg.color = lineColor(leg.ln.slot);
      if (layout) {
        for (const st of layout.stations) {
          const s = scene.stations.get(st.key.join(","));
          if (s) drawDots(s, st);
        }
      }
    }
    if (snap) { updateCard(); updatePulse(); }
  });

  // The route dot (or striped dot's stripe) in line ln's colour in the station it's heading for, if dots are on.
  function routeDot(ln) {
    const st = layout.stations.find((t) => Math.hypot(t.center[0] - ln.to[0], t.center[1] - ln.to[1]) < 1);
    const s = st && scene.stations.get(st.key.join(","));
    return (s && s.dots && s.dots.querySelector(`[data-slot="${ln.slot}"]`)) || null;
  }

  function updatePulse() {
    if (!view || !snap) return;
    const nowSong = snap.now && byTrack[snap.now.track];
    const ln = nowSong && layout.lines[nowSong.line];
    // with route dots on, the incoming line's own dot in that station is the
    // light: it blinks, in place of the separate one
    for (const d of els.map.querySelectorAll(".dots .blink")) d.classList.remove("blink");
    const dot = ln && ln.end && routeDot(ln);
    if (dot) {
      dot.classList.add("blink");
      if (view.signal) { const old = view.signal; view.signal = null; fadeOut(old, () => old.remove()); }
      return;
    }
    if (!ln || !ln.end) {
      if (view.signal) { const old = view.signal; view.signal = null; fadeOut(old, () => old.remove()); }
      return;
    }
    const spot = signalSpot(ln);
    const cx = spot[0].toFixed(2), cy = spot[1].toFixed(2);
    const colour = lineColor(ln.slot);
    if (view.signal && view.signal.isConnected) {
      view.signal.classList.remove("gone");
      // straight to the new station: no gliding across the map
      tweens.delete(`cx@${view.signal.dataset.tw}`);
      tweens.delete(`cy@${view.signal.dataset.tw}`);
      view.signal.setAttribute("cx", cx);
      view.signal.setAttribute("cy", cy);
      view.signal.style.setProperty("--c", colour);
      return;
    }
    view.signal = el("circle", { class: "signal", cx, cy, r: SIGNAL.r }, view.gSignal);
    view.signal.style.setProperty("--c", colour);
    fadeIn(view.signal);
  }

  // ---------- the car ----------

  // The car rides the now-playing song's edge, from the station where the
  // song before it ended to the next one, as the song plays.
  function carPosition() {
    const nowId = snap && snap.now && snap.now.track;
    const song = nowId && byTrack[nowId];
    const leg = song && view && view.legs[song.line];
    if (!leg) return null;
    return { leg, p: progressNow() };
  }

  const carHalfLength = () => (carUnits().length * (layout.stroke - 2 * CAR_INSET)) / 2;

  // The design's outline, sampled once, in units of the car's height: x runs
  // 0..length from tail to tip, y -0.5..0.5 across.
  let carShapeUnits = null;
  function carUnits() {
    if (carShapeUnits) return carShapeUnits;
    const p = measure(CAR_D);
    const box = p.getBBox();
    const len = p.getTotalLength();
    const pts = [];
    for (let i = 0; i < 96; i++) {
      const q = p.getPointAtLength((len * i) / 96);
      pts.push([(q.x - box.x) / box.height, (q.y - box.y) / box.height - 0.5]);
    }
    carShapeUnits = { pts, length: box.width / box.height };
    return carShapeUnits;
  }

  // The car's outline bent along its line: each point of the design's outline
  // is carried to its place along the track and out along the track's normal.
  // `way` is +1 when the car runs toward the path's end, -1 toward its start.
  // ---------- reading points off a path, quickly ----------
  // The car is laid along its line every frame, at about 30 points, and asking
  // the browser for each one (getPointAtLength) is slow on older devices. So
  // once a path's shape has held still (it isn't mid-change, as when the map
  // morphs), points along it are sampled every PATH_STEP px, a stretch at a
  // time as they're needed, and read off those samples, straight between
  // them: on a curve that's within a hundredth of a pixel of the browser's own.
  const PATH_STEP = 0.5;
  const PATH_CHUNK = 128;   // samples measured at a time
  const pathCache = new WeakMap();   // path -> {d, seen, len, n, xs, ys, done}
  function pathInfo(path) {
    const d = path.getAttribute("d");
    let c = pathCache.get(path);
    if (!c || c.d !== d) {
      c = { d, seen: 0, len: path.getTotalLength(), n: 0, xs: null, ys: null, done: null };
      pathCache.set(path, c);
    } else if (!c.xs && ++c.seen >= 2) {
      c.n = Math.max(1, Math.ceil(c.len / PATH_STEP));
      c.xs = new Float64Array(c.n + 1);
      c.ys = new Float64Array(c.n + 1);
      c.done = new Uint8Array(Math.floor(c.n / PATH_CHUNK) + 1);
    }
    return c;
  }
  function sampleChunk(path, c, k) {
    if (c.done[k]) return;
    c.done[k] = 1;
    for (let i = k * PATH_CHUNK, end = Math.min(c.n, (k + 1) * PATH_CHUNK); i <= end; i++) {
      const p = path.getPointAtLength(Math.min(c.len, i * PATH_STEP));
      c.xs[i] = p.x;
      c.ys[i] = p.y;
    }
  }
  // the point at distance t along `path` (0..its length), as {x, y}
  function pointOn(path, c, t) {
    if (!c.xs) return path.getPointAtLength(t);
    t = Math.max(0, Math.min(c.len, t));
    const i = Math.min(c.n - 1, Math.floor(t / PATH_STEP));
    sampleChunk(path, c, Math.floor(i / PATH_CHUNK));
    sampleChunk(path, c, Math.floor((i + 1) / PATH_CHUNK));
    const seg = Math.min(c.len, (i + 1) * PATH_STEP) - i * PATH_STEP;   // the last one may be short
    const r = seg > 0 ? Math.min(1, (t - i * PATH_STEP) / seg) : 0;
    return { x: c.xs[i] + (c.xs[i + 1] - c.xs[i]) * r, y: c.ys[i] + (c.ys[i + 1] - c.ys[i]) * r };
  }

  function carOutline(path, len, s, way) {
    const shape = carUnits();
    const H = layout.stroke - 2 * CAR_INSET;
    const L = shape.length * H;
    const info = pathInfo(path);
    // a point at distance t along the path; beyond its ends, carry straight on
    const ends = {};
    const at = (t) => {
      if (t >= 0 && t <= len) return pointOn(path, info, t);
      const end = t < 0 ? 0 : len;
      if (!ends[end]) {
        const a = pointOn(path, info, end);
        const b = pointOn(path, info, end === 0 ? Math.min(len, 1) : Math.max(0, len - 1));
        const n = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        ends[end] = { a, ux: (a.x - b.x) / n, uy: (a.y - b.y) / n };
      }
      const e = ends[end], d = Math.abs(t - end);
      return { x: e.a.x + e.ux * d, y: e.a.y + e.uy * d };
    };
    // the centreline under the car, every ~2px, with its normals
    const n = Math.max(8, Math.ceil(L / 2));
    const line = [];
    for (let i = 0; i <= n; i++) line.push(at(s + way * (-L / 2 + (L * i) / n)));
    const norms = line.map((_, i) => {
      const a = line[Math.max(0, i - 1)], b = line[Math.min(n, i + 1)];
      const tx = b.x - a.x, ty = b.y - a.y;
      const k = Math.hypot(tx, ty) || 1;
      return [-ty / k, tx / k];
    });
    return shape.pts.map(([x, y]) => {
      const f = Math.max(0, Math.min(n, (x / shape.length) * n));
      const i = Math.min(n - 1, Math.floor(f)), r = f - i;
      const px = line[i].x + (line[i + 1].x - line[i].x) * r;
      const py = line[i].y + (line[i + 1].y - line[i].y) * r;
      const nx = norms[i][0] + (norms[i + 1][0] - norms[i][0]) * r;
      const ny = norms[i][1] + (norms[i + 1][1] - norms[i][1]) * r;
      return [px + nx * y * H, py + ny * y * H];
    });
  }

  // A new song's car pulls out of the station like a train: from under the
  // station's middle, away from rest, speeding up and settling into its pace
  // (ease in and out) over this long
  const PULL_OUT_MS = 1500;

  // ---------- the plane ----------
  // When the train has to cross between two stations that aren't connected (a
  // queued song whose line is elsewhere starts), a plane flies it there along
  // the flight route, and the car pulls out of the far station once it lands.
  const PLANE_D = "M11.7531 0.446557L18.8631 11.1465C19.5123 12.1236 20.6684 12.6307 21.8372 12.5312C25.0041 12.2616 31 12.1884 31 15.5C31 18.8116 25.0041 18.7384 21.8372 18.4688C20.6684 18.3693 19.5123 18.8764 18.8631 19.8535L11.7531 30.5534C11.5677 30.8324 11.2551 31 10.9202 31H8.57614C7.91404 31 7.43473 30.3682 7.61313 29.7305L10.4613 19.5512C10.6424 18.9041 10.1464 18.2661 9.47461 18.282L6.09328 18.3622C5.75536 18.3702 5.44436 18.5483 5.26654 18.8358L3.1384 22.2761C2.95615 22.5707 2.6344 22.75 2.28797 22.75H1C0.447715 22.75 0 22.3023 0 21.75V9.5C0 8.94771 0.447715 8.5 1 8.5H2.28797C2.6344 8.5 2.95615 8.6793 3.1384 8.97392L5.2502 12.3878C5.43689 12.6896 5.76955 12.8698 6.12433 12.8614L9.53949 12.7805C10.1916 12.765 10.6546 12.1395 10.4788 11.5113L7.61313 1.26945C7.43473 0.631839 7.91404 0 8.57614 0H10.9202C11.2551 0 11.5677 0.167633 11.7531 0.446557Z";
  const PLANE_SIZE = 31;
  let flight = null;   // {P, t0, dur, point}

  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  // The point at t along the cubic P, and its heading there.
  function splitCubic(P, t) {
    const p01 = lerp(P[0], P[1], t), p12 = lerp(P[1], P[2], t), p23 = lerp(P[2], P[3], t);
    const p012 = lerp(p01, p12, t), p123 = lerp(p12, p23, t);
    const at = lerp(p012, p123, t);
    let tx = p123[0] - p012[0], ty = p123[1] - p012[1];
    if (Math.hypot(tx, ty) < 1e-6) { tx = P[3][0] - P[0][0]; ty = P[3][1] - P[0][1]; }
    return { at, angle: Math.atan2(ty, tx) };
  }

  function lineOf(tid) {
    const so = layout && byTrack[tid];
    return so && so.line != null ? layout.lines[so.line] : null;
  }

  // The flight from p to q: a circular arc (as a cubic Bezier) covering 110
  // degrees, bowed upward where it can be.
  const FLIGHT_SWEEP = (110 * Math.PI) / 180;
  function flightArc(p, q) {
    const dx = q[0] - p[0], dy = q[1] - p[1], n = Math.hypot(dx, dy) || 1;
    const ux = dx / n, uy = dy / n;
    let nx = -uy, ny = ux;
    if (ny > 0 || (ny === 0 && nx > 0)) { nx = -nx; ny = -ny; }
    const r = n / (2 * Math.sin(FLIGHT_SWEEP / 2));
    const k = (4 / 3) * Math.tan(FLIGHT_SWEEP / 4) * r;
    const ca = Math.cos(FLIGHT_SWEEP / 2), sa = Math.sin(FLIGHT_SWEEP / 2);
    return [p, [p[0] + k * (ca * ux + sa * nx), p[1] + k * (ca * uy + sa * ny)],
            [q[0] - k * (ca * ux - sa * nx), q[1] - k * (ca * uy - sa * ny)], q];
  }

  function cubicLength(P) {
    let len = 0, prev = P[0];
    for (let i = 1; i <= 32; i++) {
      const { at } = splitCubic(P, i / 32);
      len += Math.hypot(at[0] - prev[0], at[1] - prev[1]);
      prev = at;
    }
    return len;
  }

  function endFlight() {
    if (!flight) return;
    scene.gPlane.style.display = "none";
    flight = null;
  }

  // quick, but long enough to follow: longer for a longer hop
  const flightDuration = (P) => Math.max(1050, Math.min(2000, 800 + cubicLength(P) * 0.5));

  function startFlight(P) {
    endFlight();
    const dur = flightDuration(P);
    flight = { P, t0: performance.now(), dur, point: { x: P[0][0], y: P[0][1] } };
    songSeenAt = flight.t0 + dur;   // the car pulls out once the plane has landed
    scene.gPlane.style.display = "";
    tickFlight(flight.t0);
  }

  function tickFlight(now) {
    if (!flight) return;
    const f = Math.min(1, Math.max(0, (now - flight.t0) / flight.dur));
    if (f >= 1) { endFlight(); return; }
    const t = easeInOut(f);
    const { at, angle } = splitCubic(flight.P, t);
    // it climbs a little as it goes (drawn larger mid-flight), and fades in and out at the ends
    const size = layout.stroke * 2.6 * (0.8 + 0.2 * Math.sin(Math.PI * t));
    const k = size / PLANE_SIZE;
    scene.plane.setAttribute("transform",
      `translate(${at[0].toFixed(2)} ${at[1].toFixed(2)}) rotate(${((angle * 180) / Math.PI).toFixed(2)}) scale(${k.toFixed(4)}) translate(-15.5 -15.5)`);
    scene.gPlane.style.opacity = Math.min(1, f * 10, (1 - f) * 10).toFixed(3);
    flight.point = { x: at[0], y: at[1] };
  }

  const ptsAttr = (pts) => pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");


  function hideCar(car) {
    car.g.style.opacity = 0;
    scene.carGrab.style.display = "none";
    carDrawn = null;
  }

  // Draw the car at `pose` ({pts, point, path, color}). While it's being
  // dragged, waiting on a line it was dropped on, or just let go, the drawn
  // car eases toward the pose instead of jumping to it: hopping from line to
  // line, it slides and turns into place.
  let carTickAt = 0;
  function showCar(car, pose, now) {
    const dt = Math.min(100, now - (carTickAt || now));
    carTickAt = now;
    car.g.style.setProperty("--k", CAR_ON[pose.color] || textOn(pose.color));   // a deeper shade of its line (see CAR_ON)
    // drawn just above its own line, so lines drawn over that one cover it
    // too; off the tracks, over everything
    if (!pose.path) {
      if (car.g.nextSibling !== scene.carGrab) scene.root.insertBefore(car.g, scene.carGrab);
    } else if (car.g.previousSibling !== pose.path && pose.path.parentNode) {
      pose.path.parentNode.insertBefore(car.g, pose.path.nextSibling);
    }
    car.g.classList.toggle("floating", !pose.path);
    const easing = (carDrag && carDrag.moved) || carPark || now < carEaseUntil;
    // under a station, the ends that would peek out either side fade away
    car.g.style.setProperty("--fade", pose.fade == null ? 1 : pose.fade.toFixed(3));
    if (easing && carDrawn && carDrawn.length === pose.pts.length) {
      const k = 1 - Math.exp(-dt / (carDrag ? 60 : 90));
      carDrawn = carDrawn.map(([x, y], i) => [x + (pose.pts[i][0] - x) * k, y + (pose.pts[i][1] - y) * k]);
    } else {
      carDrawn = pose.pts;
    }
    const attr = ptsAttr(carDrawn);
    car.body.setAttribute("points", attr);
    car.tint.setAttribute("points", attr);
    scene.carGrab.setAttribute("points", attr);
    scene.carGrab.style.display = "";
    car.pts = carDrawn;
    car.point = pose.point;
    carPoint = pose.point;   // the camera follows the eased car
    car.g.style.opacity = 1;
  }

  function tickCar() {
    if (!view) return;
    const now = performance.now();
    tickFlight(now);
    const car = view.car;
    if (carPark && now > carPark.until) releasePark();   // the song never started
    const held = carDrag && carDrag.moved ? carDrag : carPark;
    if (held && (!held.ed || held.ed.path.isConnected)) {
      showCar(car, heldPose(held, now), now);
      return;
    }
    const pos = carPosition();
    if (!pos) {
      hideCar(car);
      carPoint = null;
      if (trainShown) { trainShown = false; updateFollowBtn(); }
      return;
    }
    if (!trainShown) { trainShown = true; updateFollowBtn(); }
    const { leg, p } = pos;
    car.key = leg.ln.key;
    car.leg = leg;
    const len = pathInfo(leg.path).len;
    // the car runs from clear of the station it left (tail just past it) to its
    // nose meeting the next one, never half under a station
    const way = leg.fB < leg.fA ? -1 : 1;
    const clear = layout.stationRadius + layout.stationStroke / 2 + carHalfLength() - 2;   // its tail right at the station
    let s0 = len * leg.fA + way * clear, s1 = len * leg.fB - way * clear;
    if ((s1 - s0) * way < 0) s0 = s1 = (len * (leg.fA + leg.fB)) / 2;   // a short stretch: sit in the middle
    // where the song says it is: steadily from just clear of the station it
    // left to its nose at the next one
    let s = s0 + (s1 - s0) * p;
    // the song running out (or skipped): on into the station, stopping under its middle
    const inside = enteredNow();
    if (inside > 0) s = s1 + (len * leg.fB - s1) * inside;
    // A new song: the car starts under the middle of the station and pulls
    // out of it to where it should be.
    const since = performance.now() - songSeenAt;
    if (flight && since < 0) {
      // still in the air: no car yet, and the camera follows the plane
      hideCar(car);
      carPoint = flight.point;
      return;
    }
    const pulling = !rush && !scrub && since < PULL_OUT_MS;
    if (pulling) {
      const start = len * leg.fA;
      s = start + (s - start) * easeInOut(since / PULL_OUT_MS);
    }
    // going into or out of a station: near its middle, faded by how close
    // (it's all but hidden there)
    let fade = 1;
    if (inside > 0 || pulling) {
      const off = Math.abs(s - len * (inside > 0 ? leg.fB : leg.fA));
      fade = Math.min(1, off / (carHalfLength() * 0.6));
    }
    car.s = s;
    car.way = way;
    const at = pointOn(leg.path, pathInfo(leg.path), Math.max(0, Math.min(len, s)));
    showCar(car, { pts: carOutline(leg.path, len, s, way), point: { x: at.x, y: at.y }, path: leg.path, color: leg.color,
                   fade: fade * fade * (3 - 2 * fade) }, now);
  }

  // ---------- dragging the car to another line ----------
  // Grab the car on the map and drag it: it runs along the track under the
  // pointer, and hops onto any song's line the pointer comes near, turned the
  // way that song runs. Let go on another song's line and the car glides back
  // to the start of it and waits there while that song starts from the
  // beginning, then pulls out as usual. Let go on its own line (or if the song
  // can't be played) and it glides back to where it belongs. A tap on the car
  // follows it.
  const SNAP_ON_PX = 22;    // how near a line (on screen) the car comes before it snaps onto it
  const SNAP_OFF_PX = 46;   // and how far from it before it comes off again
  const PARK_MS = 650;        // the glide to the start of the line it was dropped on
  let carDrag = null;   // {pid, x0, y0, moved, ed, s, dx, dy, wasFollowing}
  let carPark = null;   // {tid, ed, from, t0, until, wasFollowing}: dropped, waiting for the song to start
  let carDrawn = null;  // the car's outline as drawn (see showCar)
  let carEaseUntil = 0; // after a drag, the drawn car eases back until then

  // A line's shape, sampled, and which way its song runs along it.
  function edgeTrack(ed) {
    const d = ed.path.getAttribute("d");
    if (ed.track && ed.track.d === d) return ed.track;
    const len = ed.path.getTotalLength();
    const pts = [];
    for (let s = 0; s <= len; s += 4) { const p = ed.path.getPointAtLength(s); pts.push([s, p.x, p.y]); }
    const near = (q) => {
      let best = [0, Infinity];
      for (const [s, x, y] of pts) { const k = Math.hypot(x - q[0], y - q[1]); if (k < best[1]) best = [s, k]; }
      return best[0];
    };
    const ln = ed.ln;
    const a = ln.from ? near(ln.from) : 0, b = ln.to ? near(ln.to) : len;
    ed.track = { d, len, pts, a, b, way: b < a ? -1 : 1 };
    return ed.track;
  }

  function nearestOn(ed, x, y) {
    const tr = edgeTrack(ed);
    let best = { s: 0, d: Infinity };
    for (const [s, px, py] of tr.pts) { const k = Math.hypot(px - x, py - y); if (k < best.d) best = { s, d: k }; }
    return best;
  }

  // the car's middle at s, kept clear of the line's ends
  function clampS(tr, s) {
    const half = carHalfLength();
    return tr.len < 2 * half ? tr.len / 2 : Math.max(half, Math.min(tr.len - half, s));
  }

  function heldPose(h, now) {
    if (!h.ed) {
      // off the tracks: under the hand, straight, still facing the way it last ran
      return { pts: straightCar(h.fx, h.fy, h.angle), point: { x: h.fx, y: h.fy }, path: null, color: "#ffffff" };
    }
    const tr = edgeTrack(h.ed);
    let s = h.s;
    if (h === carPark) {
      // gliding back to the start: the tail at the middle of the station the song leaves from
      const start = tr.a + tr.way * carHalfLength();
      s = h.from + (start - h.from) * easeInOut(Math.min(1, (now - h.t0) / PARK_MS));
    }
    const at = pointOn(h.ed.path, pathInfo(h.ed.path), Math.max(0, Math.min(tr.len, s)));
    return { pts: carOutline(h.ed.path, tr.len, s, tr.way), point: { x: at.x, y: at.y },
             path: h.ed.path, color: lineColor(h.ed.ln.slot) };
  }

  // The car's outline laid straight, its middle at (x, y), its nose toward `angle`.
  function straightCar(x, y, angle) {
    const shape = carUnits();
    const H = layout.stroke - 2 * CAR_INSET;
    const L = shape.length * H;
    const ux = Math.cos(angle), uy = Math.sin(angle);
    return shape.pts.map(([px, py]) => {
      const along = px * H - L / 2, across = py * H;
      return [x + ux * along - uy * across, y + uy * along + ux * across];
    });
  }

  // which way the car points at s on a path, running `way`
  function headingAt(path, len, s, way) {
    const a = path.getPointAtLength(Math.max(0, Math.min(len, s - way)));
    const b = path.getPointAtLength(Math.max(0, Math.min(len, s + way)));
    return Math.atan2(b.y - a.y, b.x - a.x);
  }

  // the song lines the car can be dragged onto
  const songEdges = () => [...scene.edges.values()].filter((ed) =>
    ed.ln.track && byTrack[ed.ln.track] && !ed.path.classList.contains("gone"));

  function grabCar(e) {
    const car = view && view.car;
    if (!car || !car.leg || flight || rush || carPark || carDrag || qsheet.open) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();   // not a drag of the map
    e.preventDefault();
    const ed = scene.edges.get(car.leg.ln.key);
    if (!ed) return;
    const [mx, my] = toMap(e.clientX, e.clientY);
    // held where it was grabbed, not by its middle
    holdCursor(true);
    carDrag = { pid: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, ed, s: car.s,
                dx: car.point.x - mx, dy: car.point.y - my, fx: car.point.x, fy: car.point.y,
                angle: headingAt(car.leg.path, car.leg.path.getTotalLength(), car.s, car.way),
                wasFollowing: following };
    try { scene.carGrab.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
  }

  function dragCar(e) {
    const d = carDrag;
    if (!d || e.pointerId !== d.pid) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 5) return;
      d.moved = true;
      setFollow(false);   // the camera holds still under the drag
      closeSheet();
      hideTip();
      els.map.classList.add("car-dragging");
      view.car.g.classList.add("lifted");
      focusEdge(d.ed.ln.key);
    }
    const [mx, my] = toMap(e.clientX, e.clientY);
    const x = mx + d.dx, y = my + d.dy;   // where the car's middle is, held where it was grabbed
    const r = clearArea().r;   // the map's box (measured once a frame)
    const px = r.width ? cam[2] / r.width : 1;
    // On a line, it stays on it until the hand moves well away; it snaps onto
    // a line only once the hand is close to it (and clearly closer than to the
    // line it's on). Near no line, it hangs under the hand.
    let to = null, at = null;
    if (d.ed) {
      const n = nearestOn(d.ed, x, y);
      if (n.d < SNAP_OFF_PX * px) { to = d.ed; at = n; }
    }
    for (const ed of songEdges()) {
      if (ed === d.ed) continue;
      const n = nearestOn(ed, x, y);
      if (n.d < SNAP_ON_PX * px && (!at || n.d < at.d * 0.75)) { to = ed; at = n; }
    }
    if (to !== d.ed) {
      d.ed = to;
      if (to) focusEdge(to.ln.key);
      else setFocus(null);
    }
    if (!to) {
      d.fx = x;
      d.fy = y;
      hideTip();
      return;
    }
    const tr = edgeTrack(to);
    d.s = clampS(tr, at.s);
    d.angle = headingAt(to.path, tr.len, d.s, tr.way);   // floating off again, it keeps this heading
    // the song it would start, beside the pointer
    const tid = d.ed.ln.track;
    if (tid && snap.now && tid !== snap.now.track) {
      if (tipTrack !== tid) showTip(tid, e);
      else moveTip(e);
    } else {
      hideTip();
    }
  }

  function dropCar(e, commit) {
    const d = carDrag;
    if (!d || e.pointerId !== d.pid) return;
    carDrag = null;
    holdCursor(false);
    els.map.classList.remove("car-dragging");
    view.car.g.classList.remove("lifted");
    setFocus(null);
    hideTip();
    const now = performance.now();
    carEaseUntil = now + 900;
    if (!d.moved) { if (commit) setFollow(true); return; }   // a tap on the car follows it
    const tid = d.ed && d.ed.ln.track;
    if (!commit || !tid || !snap.now || tid === snap.now.track) {
      if (d.wasFollowing) setFollow(true);
      return;   // back to where it belongs
    }
    carPark = { tid, ed: d.ed, from: d.s, t0: now, until: now + 9000, wasFollowing: d.wasFollowing };
    playSong(tid).then((ok) => { if (!ok && carPark && carPark.tid === tid) releasePark(); });
  }

  // ---------- moving stations ----------
  // Drag a station to move it: every line that meets it follows, its first
  // (or last) run sliding along with the station so the lines stay straight
  // and square; a line that was one straight run steps across halfway. Let
  // go and the station settles onto the nearest half-grid spot, the lines
  // easing after it. The server's map never changes: your moves are kept in
  // this browser (per network) and laid over every map it sends.
  // "Put stations back" in the side bar undoes them all.
  const MOVES_KEY = "musicmetro.stationMoves";
  let baseLayout = null;    // the map as the server sent it
  let moves = {};           // station key "x,y" -> [dx, dy] (map px), for movesFor's network
  let movesFor = null;
  let stationDrag = null;   // {key, pid, x0, y0, m0, off0, moved}

  function loadMoves(network) {
    movesFor = network;
    try { moves = (JSON.parse(localStorage.getItem(MOVES_KEY) || "{}") || {})[network] || {}; }
    catch (_) { moves = {}; }
  }
  function saveMoves() {
    try {
      const all = JSON.parse(localStorage.getItem(MOVES_KEY) || "{}") || {};
      if (Object.keys(moves).length) all[movesFor] = moves;
      else delete all[movesFor];
      localStorage.setItem(MOVES_KEY, JSON.stringify(all));
    } catch (_) { /* private browsing: kept for this visit only */ }
    els.resetStations.hidden = !Object.keys(moves).length;
  }

  // An SVG path moved by (dx, dy): every absolute point shifted (an arc's
  // radii, rotation and flags left as they are); relative steps move with it,
  // all but a leading relative move.
  function shiftPath(d, dx, dy) {
    const t = tokens(d);
    const per = { M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7 };
    const out = [];
    let cmd = "", n = 0, first = true;
    for (const x of t) {
      if (isCmd(x)) { cmd = x; n = 0; out.push(x); continue; }
      let v = +x;
      const up = cmd.toUpperCase();
      const k = per[up] ? n % per[up] : 0;
      const abs = cmd === up || (cmd === "m" && first && n < 2);
      if (abs && up !== "Z") {
        if (up === "H") v += dx;
        else if (up === "V") v += dy;
        else if (up === "A") { if (k === 5) v += dx; else if (k === 6) v += dy; }
        else v += k % 2 === 0 ? dx : dy;
      }
      out.push(String(Math.round(v * 1000) / 1000));
      n++;
      if (cmd === "m" && n >= 2) first = false;
    }
    return out.join(" ");
  }

  // The server's map with the stations moved, and the lines that meet them reshaped.
  function withMoves(base) {
    if (movesFor !== base.network) loadMoves(base.network);
    els.resetStations.hidden = !Object.keys(moves).length;
    if (!Object.keys(moves).length) return base;
    const centre = Object.fromEntries(base.stations.map((st) => [st.key.join(","), st.center]));
    const shift = (p, o) => (o ? [p[0] + o[0], p[1] + o[1]] : p);
    const near = (p, q) => p && q && Math.hypot(p[0] - q[0], p[1] - q[1]) < 1;
    const stations = base.stations.map((st) => {
      const o = moves[st.key.join(",")];
      if (!o) return st;
      const a = Object.assign({}, st.attrs);
      if (st.tag === "circle") { a.cx += o[0]; a.cy += o[1]; }
      else if (st.tag === "path") a.d = shiftPath(a.d, o[0], o[1]);   // a slanted capsule, drawn as an outline
      else { a.x += o[0]; a.y += o[1]; }
      return Object.assign({}, st, { attrs: a, center: shift(st.center, o), dotShift: o });
    });
    const lines = base.lines.map((ln) => {
      if (!ln.key) return ln;
      const [a, b] = ends(ln.key);
      const oa = moves[a], ob = moves[b];
      if (!oa && !ob) return ln;
      const out = Object.assign({}, ln);
      // which station each end of the line (and of the song's run) is at
      const at = (p) => (near(p, centre[a]) ? oa : near(p, centre[b]) ? ob : null);
      if (ln.from) out.from = shift(ln.from, at(ln.from));
      if (ln.to) out.to = shift(ln.to, at(ln.to));
      if (ln.d) {
        const pts = cornersOf(ln.d);
        if (pts.length >= 2) {
          // the path's ends sit in their stations (off the middle in a capsule): the nearer station's move
          const nearer = (p) => {
            const ca = centre[a], cb = centre[b];
            if (!ca || !cb) return null;
            return Math.hypot(p[0] - ca[0], p[1] - ca[1]) <= Math.hypot(p[0] - cb[0], p[1] - cb[1]) ? oa : ob;
          };
          const moved = reshape(pts, nearer(pts[0]) || [0, 0], nearer(pts[pts.length - 1]) || [0, 0]);
          const R = arcRadius(ln.d, base.cell);
          const d = roundedPath(moved, R), rev = roundedPath(moved.slice().reverse(), R);
          out.draw = ln.draw === ln.d_rev && ln.d_rev !== ln.d ? rev : d;
          out.d = d;
          out.d_rev = rev;
          out.start = moved[0].slice();
          out.end = moved[moved.length - 1].slice();
        }
      }
      return out;
    });
    return Object.assign({}, base, { stations, lines });
  }

  // A line's path (M, L and corner arcs) as the corners of its square-cornered
  // run, each corner [x, y, radius].
  function cornersOf(d) {
    const toks = d.match(/[MLA]|-?[\d.]+(?:e-?\d+)?/g) || [];
    const pts = [];
    let i = 0, cmd = "", cur = null, last = "";
    const num = () => parseFloat(toks[i++]);
    while (i < toks.length) {
      if (/[MLA]/.test(toks[i])) cmd = toks[i++];
      if (cmd === "M" || cmd === "L") {
        cur = [num(), num()];
        pts.push(cur);
        last = cmd;
      } else if (cmd === "A") {
        const r = num();
        num(); num(); num();
        const sweep = num();
        const q = [num(), num()];
        // the run coming into the corner: from the corner (or start) before it to the pen
        const before = last === "A" ? pts[pts.length - 1] : pts.length >= 2 ? pts[pts.length - 2] : null;
        let c;
        if (before) {
          // the corner is as far on along the run coming in as the curve's end is from it
          // (the curve leaves the corner as far as it reached it)
          const lin = Math.hypot(cur[0] - before[0], cur[1] - before[1]) || 1;
          const u = [(cur[0] - before[0]) / lin, (cur[1] - before[1]) / lin];
          const v = [q[0] - cur[0], q[1] - cur[1]];
          const along = v[0] * u[0] + v[1] * u[1];
          const t = along > 1e-9 ? (v[0] * v[0] + v[1] * v[1]) / (2 * along) : 0;
          c = [cur[0] + u[0] * t, cur[1] + u[1] * t];
        } else {   // the path starts on the curve: the arc's turn says which corner it rounds
          const c1 = [cur[0], q[1]];
          const z = (c1[0] - cur[0]) * (q[1] - c1[1]) - (c1[1] - cur[1]) * (q[0] - c1[0]);
          c = (z > 0) === (sweep === 1) ? c1 : [q[0], cur[1]];
        }
        c.push(r);   // how round this corner is drawn
        // the point the L stopped at was only where the curve begins: the corner replaces it
        if (last === "L") pts[pts.length - 1] = c;
        else pts.push(c);
        cur = q;
        last = "A";
      } else {
        i++;
      }
    }
    if (last === "A") pts.push(cur);   // it ended on a curve
    return pts;
  }

  // how round the line's corners are drawn (the map's usual, for a line without any)
  const arcRadius = (d, cell) => { const m = d.match(/A\s*([\d.]+)/); return m ? parseFloat(m[1]) : cell * 0.6; };

  // Where the line through p (heading u) crosses the line through q (heading v).
  function meet(p, u, q, v) {
    const den = u[0] * v[1] - u[1] * v[0];
    if (Math.abs(den) < 1e-9) return null;
    const s = ((q[0] - p[0]) * v[1] - (q[1] - p[1]) * v[0]) / den;
    return [p[0] + u[0] * s, p[1] + u[1] * s];
  }

  // The corners moved: the start by os, the end by oe. The run out of each
  // end keeps its direction, square or 45 degrees (the corner after it slides
  // along the run beyond); a single straight run that's no longer straight
  // steps across halfway.
  function reshape(pts, os, oe) {
    const P = pts.map((p) => p.slice());
    const n = P.length - 1;
    const vert = (p, q) => Math.abs(p[0] - q[0]) < 0.5;
    if (n === 1) {
      const a = [P[0][0] + os[0], P[0][1] + os[1]], b = [P[1][0] + oe[0], P[1][1] + oe[1]];
      if (vert(P[0], P[1])) {
        if (Math.abs(a[0] - b[0]) < 0.5) return [a, b];
        const ym = (a[1] + b[1]) / 2;
        return [a, [a[0], ym], [b[0], ym], b];
      }
      if (Math.abs(a[1] - b[1]) < 0.5) return [a, b];
      const xm = (a[0] + b[0]) / 2;
      return [a, [xm, a[1]], [xm, b[1]], b];
    }
    const dir = (a, b) => [b[0] - a[0], b[1] - a[1]];
    const first = dir(P[0], P[1]), second = dir(P[1], P[2]);
    const last = dir(P[n - 1], P[n]), before = dir(P[n - 2], P[n - 1]);
    P[0] = [P[0][0] + os[0], P[0][1] + os[1]];
    const c1 = meet(P[0], first, P[1], second);
    if (c1) P[1] = [c1[0], c1[1], P[1][2]];
    P[n] = [P[n][0] + oe[0], P[n][1] + oe[1]];
    const cn = meet(P[n], last, P[n - 1], before);
    if (cn) P[n - 1] = [cn[0], cn[1], P[n - 1][2]];
    return P;
  }

  // Square corners as the map draws them: rounded (as each was, a new one by R),
  // each only as round as its runs allow.
  function roundedPath(pts, R) {
    // drop repeated points, and corners that don't turn
    const P = [];
    for (const p of pts) {
      const last = P[P.length - 1];
      if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.5) continue;
      P.push(p);
      while (P.length >= 3) {
        const [a, c, b] = P.slice(-3);
        const cross = (c[0] - a[0]) * (b[1] - c[1]) - (c[1] - a[1]) * (b[0] - c[0]);
        if (Math.abs(cross) > 1e-6) break;
        P.splice(P.length - 2, 1);
      }
    }
    const f = (p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
    let d = `M ${f(P[0])}`;
    for (let i = 1; i < P.length - 1; i++) {
      const a = P[i - 1], c = P[i], b = P[i + 1];
      const lin = Math.hypot(c[0] - a[0], c[1] - a[1]), lout = Math.hypot(b[0] - c[0], b[1] - c[1]);
      const ui = [(c[0] - a[0]) / lin, (c[1] - a[1]) / lin], uo = [(b[0] - c[0]) / lout, (b[1] - c[1]) / lout];
      // the curve meets the runs this far from the corner: radius x tan(half the turn)
      const half = Math.tan(Math.acos(Math.max(-1, Math.min(1, ui[0] * uo[0] + ui[1] * uo[1]))) / 2);
      const t = Math.min((c[2] || R) * half, lin * (i === 1 ? 1 : 0.5), lout * (i === P.length - 2 ? 1 : 0.5));
      const r = half > 1e-6 ? t / half : 0;
      if (t < 0.5) { d += ` L ${f(c)}`; continue; }
      const p = [c[0] - ui[0] * t, c[1] - ui[1] * t], q = [c[0] + uo[0] * t, c[1] + uo[1] * t];
      const cross = ui[0] * uo[1] - ui[1] * uo[0];
      d += ` L ${f(p)} A ${r.toFixed(3)},${r.toFixed(3)} 0 0 ${cross > 0 ? 1 : 0} ${f(q)}`;
    }
    return d + ` L ${f(P[P.length - 1])}`;
  }

  // Show the moved map at once (while dragging: no easing, it's under the pointer).
  function showMoves(instant) {
    layout = withMoves(baseLayout);
    if (instant) {
      for (const ln of layout.lines) {
        const ed = ln.key && scene.edges.get(ln.key);
        if (ed && ln.draw && ed.path.getAttribute("d") !== ln.draw) {
          ed.path.setAttribute("d", ln.draw);
          ed.casing.setAttribute("d", ln.draw);
          ed.hit.setAttribute("d", ln.draw);
          ed.prevDraw = ln.draw;
        }
      }
      for (const st of layout.stations) {
        const s = scene.stations.get(st.key.join(","));
        if (s && s.tag === st.tag) for (const [k, v] of Object.entries(st.attrs)) s.shape.setAttribute(k, v);
        if (s) drawDots(s, st);
      }
    }
    centres = Object.fromEntries(layout.stations.map((st) => [st.key.join(","), st.center]));
    renderMap();
    updatePulse();
  }

  function grabStation(e, key) {
    if (!baseLayout || carDrag || qsheet.open) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();   // not a drag of the map
    const [mx, my] = toMap(e.clientX, e.clientY);
    stationDrag = { key, pid: e.pointerId, x0: e.clientX, y0: e.clientY, m0: [mx, my],
                    off0: (moves[key] || [0, 0]).slice(), moved: false, g: e.currentTarget };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
  }

  function dragStation(e) {
    const d = stationDrag;
    if (!d || e.pointerId !== d.pid) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
      d.moved = true;
      dragged = true;   // so the press doesn't also count as a click on a line
      holdCursor(true);
      closeSheet();
      hideTip();
      focusStation(d.key);
    }
    const [mx, my] = toMap(e.clientX, e.clientY);
    moves[d.key] = [d.off0[0] + mx - d.m0[0], d.off0[1] + my - d.m0[1]];
    showMoves(true);
  }

  function dropStation(e) {
    const d = stationDrag;
    if (!d || e.pointerId !== d.pid) return;
    stationDrag = null;
    if (!d.moved) return;
    holdCursor(false);
    setFocus(null);
    // onto the nearest half-grid spot, easing there
    const step = layout.cell / 2;
    const o = moves[d.key].map((v) => Math.round(v / step) * step);
    if (o[0] || o[1]) moves[d.key] = o;
    else delete moves[d.key];
    saveMoves();
    showMoves(false);
  }

  els.resetStations.addEventListener("click", () => {
    moves = {};
    saveMoves();
    if (baseLayout) showMoves(false);   // every station eases back
  });

  // ---------- map settings (side bar) ----------
  // Magnetism (how strongly MetroKit's lines run together on shared track),
  // how much lines prefer 45 degree cuts to square corners, and density.
  // They're the server's: letting go of a slider has it make every map
  // afresh, and every page picks up the new one with its next state.
  // (a var, not a const: updateHeader may run before this part of the file has)
  // (the switches, for drawing choices, send 1 for on and 0 for off)
  var mapSettings = [...document.querySelectorAll("input[data-setting]")].map((input) => ({
    input, name: input.dataset.setting, out: $(`${input.id}-value`), held: false, toggle: input.type === "checkbox",
  }));
  const settingValue = (s) => (s.toggle ? (s.input.checked ? 1 : 0) : Number(s.input.value));
  let settingsSending = false;
  const settingText = (name, v) => {
    if (name === "density") return `${Number(v).toFixed(2)}×`;
    if (name === "songs") return Number(v) >= Number($("songs").max) ? "All" : String(Math.round(v));
    if (name === "spacing") return Number(v) > 0 ? `${Math.round(v)} px` : "None";
    return Number(v).toFixed(2);
  };
  function showSetting(s, v) { if (s.out) s.out.value = s.out.textContent = settingText(s.name, v); }
  function syncSettings() {
    if (!mapSettings || !snap || !snap.settings || settingsSending) return;
    // Reset to defaults: only when something's been changed
    const def = snap.settings_default || {};
    $("reset-settings").disabled = Object.keys(def).every((k) => snap.settings[k] === def[k]);
    for (const s of mapSettings) {
      const v = snap.settings[s.name];
      if (typeof v !== "number" || s.held) continue;
      if (s.toggle) s.input.checked = v >= 0.5;
      else s.input.value = v;
      showSetting(s, v);
    }
  }
  for (const s of mapSettings) {
    s.input.addEventListener("input", () => { s.held = true; showSetting(s, s.input.value); });
    s.input.addEventListener("change", () => {
      s.held = false;
      const value = settingValue(s);
      if (snap && snap.settings && snap.settings[s.name] === value) return;
      sendSettings({ [s.name]: value });
    });
  }
  $("reset-settings").addEventListener("click", () => sendSettings({ reset: true }));

  // Redraw metro: the same settings on a new random network, for every page
  $("redraw-metro").addEventListener("click", async () => {
    const btn = $("redraw-metro");
    btn.disabled = true;
    try {
      const res = await fetch("/api/redraw", { method: "POST" });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) throw new Error(out.error || "Couldn't redraw the metro.");
      pollNow();   // the new map
    } catch (err) {
      toast(err.message || "Couldn't redraw the metro.");
    }
    btn.disabled = false;
  });

  async function sendSettings(body) {
    settingsSending = true;
    for (const o of mapSettings) o.input.disabled = true;
    $("reset-settings").disabled = true;
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) throw new Error(out.error || "Couldn't change the map.");
      if (snap) snap.settings = out.settings;
      pollNow();   // the new map
    } catch (err) {
      toast(err.message || "Couldn't change the map.");
    }
    settingsSending = false;
    for (const o of mapSettings) o.input.disabled = false;
    syncSettings();
  }

  // the dropped-on song didn't start: the car goes back to where it belongs
  function releasePark() {
    if (!carPark) return;
    if (carPark.wasFollowing) setFollow(true);
    carPark = null;
    carEaseUntil = performance.now() + 900;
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

  // ---------- hero moves on the card ----------
  // A song's badge and title that move to another spot on the card (Next Up
  // becoming Now Playing, the queue shuffling along) glide there from where
  // they were, instead of jumping.

  function heroParts() {
    const parts = [];
    for (const b of [els.badge, els.nextBadge, ...els.later.children]) {
      if (b && b.dataset.tid && b.offsetParent) parts.push([`b:${b.dataset.tid}`, b]);
    }
    for (const box of [els.title, els.nextTitle]) {
      const span = box && box.querySelector(".mq");
      if (span && span.dataset.tid && box.offsetParent) parts.push([`t:${span.dataset.tid}`, span]);
    }
    return parts;
  }

  // Where a part sits, ignoring any transform on it (a title may be mid-slide):
  // a title is measured by its box, at the start of its text.
  function heroRect(node) {
    if (!node.classList.contains("mq")) return node.getBoundingClientRect();
    const box = node.parentElement;
    const r = box.getBoundingClientRect();
    const cs = getComputedStyle(box);
    const k = r.width / (box.offsetWidth || 1);   // the card's zoom
    return { left: r.left + parseFloat(cs.paddingLeft) * k, top: r.top, height: r.height, width: r.width };
  }

  // How the browser's measurements of the card's parts (getBoundingClientRect)
  // compare with the card's own px: the card's zoom where they're on-screen
  // sizes (Chrome), 1 where they're the card's own (Safari, which reports a
  // zoomed element's box before its zoom). Distances between two of its
  // parts' boxes divided by this are in the card's px either way.
  function cardScale() {
    const w = els.np.offsetWidth;
    return w ? els.np.getBoundingClientRect().width / w : 1;
  }

  function heroBefore() {
    return new Map(heroParts().map(([k, node]) => [k, heroRect(node)]));
  }

  // (not while the card itself changes shape: then its parts just move with it)
  let heroHold = false;
  function heroAfter(before) {
    if (!before.size || heroHold) return;
    const zoom = cardScale();   // on-screen measurements per px of the card
    for (const [k, node] of heroParts()) {
      const a = before.get(k);
      if (!a) continue;
      const b = heroRect(node);
      if (!b.width || (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.height - b.height) < 1)) continue;
      const sc = a.height / b.height;
      const dx = (a.left - b.left) / zoom;
      const dy = (a.top - b.top) / zoom;
      node.animate(
        [{ transform: `translate(${dx}px, ${dy}px) scale(${sc})`, transformOrigin: "0 0" },
         { transform: "translate(0, 0) scale(1)", transformOrigin: "0 0" }],
        { duration: 750, easing: "cubic-bezier(.2, .8, .2, 1)" });
    }
  }

  function updateCard() {
    if (qsheet.drag) { qsheet.stale = true; return; }   // after the drop
    const before = heroBefore();
    const rowsBefore = qsheet.rowsBefore || rowTops();
    qsheet.rowsBefore = null;
    const t = currentTrack();
    els.np.classList.toggle("idle", !t);
    if (t) {
      setMarquee(els.title, t.name, t.id, t.url);
      badge(els.badge, t.id);
      // artist, and "& album" under it
      setMarquee(els.artist, t.artists.join(", "), "", (t.artist_urls || [])[0]);
      setMarquee(els.album, t.album ? `& ${t.album}` : "", "", t.album ? t.album_url : "");
      const st = byTrack[t.id];
      els.bar.style.setProperty("--c", st ? lineColor(st.slot) : COLORS[0]);
      els.length.textContent = t.duration_ms ? fmt(t.duration_ms) : "";
    } else {
      setMarquee(els.title, "No train in service");
      els.length.textContent = "";
      els.badge.textContent = "—";
      els.badge.dataset.tid = "";
      els.badge.style.setProperty("--c", noLineGrey());
      const last = snap && snap.history.length ? snap.tracks[snap.history[0]] : null;
      setMarquee(els.artist, last ? `Last stop: ${last.name}` : snap && snap.mode === "apple" ? "Pick a song on the map to play it" : "Start playing on Spotify");
      setMarquee(els.album, last ? last.artists.join(", ") : "");
    }

    const nextId = snap && snap.queue[0];
    const next = nextId && snap.tracks[nextId];
    if (next) {
      badge(els.nextBadge, nextId);
      setMarquee(els.nextTitle, next.name, nextId, next.url);
      setMarquee(els.nextArtist, next.artists.join(", "), "", (next.artist_urls || [])[0]);
    } else {
      els.nextBadge.textContent = "—";
      els.nextBadge.dataset.tid = "";
      els.nextBadge.style.setProperty("--c", noLineGrey());
      setMarquee(els.nextTitle, "End of the line");
      setMarquee(els.nextArtist, t ? "Nothing queued" : "");
    }

    // the overlapping circles: redrawn only when they change (redrawing them
    // on every update made them flicker). Three after Next Up; on the small
    // card (quiet mode) three in all with Next Up's: the next song, the one
    // after it, and a circle saying how many more (or the third song, if
    // that's the last)
    const small = els.np.classList.contains("small");
    const qlen = snap ? snap.queue.length : 0;
    const shown = small ? (qlen <= 3 ? 2 : 1) : 3;
    const laterIds = snap ? snap.queue.slice(1, 1 + shown) : [];
    const more = snap ? qlen - 1 - shown : 0;
    const laterKey = laterIds.map((tid) => { const st = byTrack[tid]; return `${tid}:${st ? st.code + st.slot : ""}`; }).join(",") + `|${more}|${COLORS[0]}`;
    if (els.later.dataset.key !== laterKey) {
      els.later.dataset.key = laterKey;
      els.later.replaceChildren();
      for (const tid of laterIds) {
        const b = html("span", "badge", null, els.later);
        badge(b, tid);
        const lt = snap.tracks[tid];
        b.title = `${lt.name} ${byArtist(lt)}`;
      }
      // more in the queue than fits here: a black circle saying how many (in the sheet)
      if (more > 0) {
        const b = html("span", "badge more", `+${more}`, els.later);
        b.title = `${more} more in the queue`;
      }
    }
    els.later.hidden = !els.later.children.length;
    if (next) els.nextHandle.setAttribute("aria-label", `Move ${next.name} in the queue`);
    els.nextRow.dataset.tid = nextId || "";
    if (qsheet.open) {
      if (!snap || !snap.queue.length) closeQueue();
      else renderQueueRows();
    }
    // paused: say so by the time, and offer Play beside Follow
    const paused = !!(t && snap.now && !snap.now.is_playing);
    els.paused.hidden = !paused;
    els.play.hidden = !paused || snap.mode === "demo";
    tickCard();
    heroAfter(before);
    slideRows(rowsBefore);
  }

  const BAR_IN_MS = 700;   // how long the progress bar's car takes to slide in at a new song
  // The bar's track width, measured when it changes size rather than every
  // frame (reading it after the frame's other changes would make the browser
  // lay the page out again then and there).
  let barCarAt = "";
  let trackW = -1;
  const trackWidth = () => (trackW >= 0 ? trackW : els.track.clientWidth);
  if (window.ResizeObserver) {
    new ResizeObserver(() => { trackW = els.track.clientWidth; }).observe(els.track);
  }
  function tickCard() {
    const t = currentTrack();
    const dur = t ? t.duration_ms || 1 : 1;
    const e = elapsedMs();
    const p = t ? Math.max(0, Math.min(1, progressNow())) : 0;
    const shown = fmt(e);
    if (els.elapsed.textContent !== shown) els.elapsed.textContent = shown;
    // sub-pixel moves on the compositor, so the car glides instead of stepping
    let x = (trackWidth() - 47 * barScale) * p;   // the car is 47px long (at bar scale 1)
    // a new song: the car slides in from off the left of the bar
    const sinceSong = performance.now() - songSeenAt;
    if (t && !scrub && sinceSong < BAR_IN_MS) {
      const from = -51 * barScale;   // its whole outline, out of sight
      x = from + (x - from) * (1 - Math.pow(1 - sinceSong / BAR_IN_MS, 3));
    }
    const tf = `translate3d(${x.toFixed(2)}px, 0, 0)`;
    if (tf !== barCarAt) {
      barCarAt = tf;
      els.car.style.transform = tf;
      els.carEdge.style.transform = tf;
      els.carHit.style.transform = tf;
      // the stretch still to play starts just behind the car's nose (moved on
      // the compositor too, rather than cut to size and repainted)
      els.hatch.style.transform = `translate3d(${(x + 42 * barScale).toFixed(2)}px, 0, 0)`;
    }

    const left = dur - e;
    const queued = !!(snap && snap.queue && snap.queue.length);
    if (t && left <= 0 && snap.now.is_playing && lastEndPoll !== t.id) {
      lastEndPoll = t.id;
      setTimeout(pollNow, 400);
    }
    const arrived = performance.now() < arrivedUntil;
    // the next train's departure; nothing to show with nothing queued
    const text = arrived ? "Departed" : t && queued ? `Dep ${fmt(left)}` : "";
    if (els.arr.textContent !== text) els.arr.textContent = text;
    els.arr.hidden = !text;   // no countdown, no cell
    els.arr.classList.toggle("departed", arrived);
    els.arr.classList.toggle("blink", arrived || (!!t && queued && left <= 5000));
    if (qsheet.open) {
      [...els.npQueue.children].forEach((row, k) => {
        const ms = arrivesIn({ queue_pos: k + 1 });
        const tx = ms == null ? "" : fmt(ms);
        const cell = row.querySelector(".np-qtime");
        if (cell && cell.textContent !== tx) cell.textContent = tx;
      });
    }
    if (qsheet.open || qsheet.moving) placeFollowDock();   // the card's top moves as the sheet opens and closes
  }

  // ---------- the queue sheet ----------
  // A click on the overlapping circles opens the card upward into the whole
  // queue: Next Up, then a row for each song after it, each with a handle to
  // drag it to another place. Spotify can't reorder its queue, so the server
  // restarts the song playing where it is with the new order after it (in the
  // demo, the invented playlist itself is reordered).
  const HANDLE_SVG = '<svg viewBox="0 0 40 16" aria-hidden="true"><path d="M0 1h40M0 8h40M0 15h40" stroke="currentColor" stroke-width="2"/></svg>';
  const ORDINALS = ["Next up", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th"];
  const qsheet = { open: false, drag: null, stale: false, moving: false, rowsBefore: null, flights: [] };

  function renderQueueRows(force) {
    // redrawn only when the queue (or a song's code or colour) changes
    const key = snap.queue.slice(1).map((tid) => { const st = byTrack[tid]; const t = snap.tracks[tid]; return `${tid}:${st ? st.code + st.slot : ""}:${t ? t.url || "" : ""}`; }).join(",");
    if (!force && els.npQueue.dataset.key === key && els.npQueue.children.length) return;
    els.npQueue.dataset.key = key;
    els.npQueue.replaceChildren();
    snap.queue.slice(1).forEach((tid, k) => {
      const t = snap.tracks[tid];
      if (!t) return;
      const row = html("div", "np-qrow", null, els.npQueue);
      row.dataset.tid = tid;
      html("div", "np-vert np-vert-up", ORDINALS[k + 1] || `${k + 2}th`, row);
      const song = html("div", "np-qsong", null, row);
      badge(html("span", "badge", null, song), tid);
      const text = html("div", "np-next-text", null, song);
      const title = html("div", "np-next-title", null, text);
      html("span", "mq", null, title);
      const artist = html("div", "np-next-artist", null, text);
      html("span", "mq", null, artist);
      const handle = html("button", "np-handle", null, song);
      handle.type = "button";
      handle.innerHTML = HANDLE_SVG;
      handle.setAttribute("aria-label", `Move ${t.name} in the queue`);
      html("div", "np-vert np-qtime", "", row);
      setMarquee(title, t.name, tid, t.url);
      setMarquee(artist, t.artists.join(", "), "", (t.artist_urls || [])[0]);
    });
  }

  // The sheet is as tall as the queue, up to what fits under the top bar; past
  // that it scrolls.
  function sizeQueue() {
    if (!qsheet.open) return;
    const zoom = parseFloat(els.np.style.zoom) || 1;
    const top = document.querySelector(".topbar").getBoundingClientRect().bottom + 12;
    const card = els.np.getBoundingClientRect(), q = els.npQueue.getBoundingClientRect();
    const rest = card.height - q.height;   // the card without the sheet
    const room = Math.max(84, (innerHeight - top - rest) / zoom);   // open, the card runs to the bottom edge
    els.npQueue.style.maxHeight = `${Math.floor(room)}px`;
  }

  function openQueue() {
    if (qsheet.open || !snap || !snap.queue.length) return;
    const zoom = cardScale();   // on-screen measurements per px of the card
    const card0 = els.np.getBoundingClientRect();
    // where the overlapping circles are now, to fly them down into their rows
    let circles = null;
    qsheet.open = true;
    els.sheetBackdrop.hidden = false;   // the map behind can't be hovered or tapped
    setFocus(null);
    // the small card (quiet mode) opens as the full one
    if (els.np.classList.contains("small")) {
      clearTimeout(swapTimer);
      els.np.classList.remove("small", "swap");
      heroHold = true;
      updateCard();
      heroHold = false;
      scaleCard();
    }
    // where the overlapping circles are now, to fly them down into their rows
    circles = [...els.later.children].map((b) => [b.dataset.tid, b.getBoundingClientRect()]);
    qsheet.flights = [];
    els.np.classList.remove("closing");   // reopened while it was closing
    els.np.classList.add("open", "opening", "reach");
    els.npQueue.hidden = false;
    renderQueueRows(true);
    sizeQueue();
    [...els.npQueue.querySelectorAll(".np-next-title, .np-next-artist")].forEach(fitMarquee);
    const h = Math.min(els.npQueue.scrollHeight, parseFloat(els.npQueue.style.maxHeight) || Infinity);
    qsheet.moving = true;
    const ease = "cubic-bezier(.2, .8, .2, 1)";
    const a = els.npQueue.animate([{ height: "0px" }, { height: `${h}px` }], { duration: 380, easing: ease });
    a.onfinish = () => { qsheet.moving = false; els.np.classList.remove("opening"); placeFollowDock(); };
    // each circle flies from its place in the overlap to its row (in the card's
    // own coordinates, so it rides along as the card grows)
    const card = els.np.getBoundingClientRect();
    circles.forEach(([tid, r], k) => {
      const row = [...els.npQueue.children].find((x) => x.dataset.tid === tid);
      const target = row && row.querySelector(".badge");
      if (!target) return;
      const tr = target.getBoundingClientRect();
      const ghost = target.cloneNode(true);
      ghost.classList.add("badge-flight");
      ghost.removeAttribute("data-tid");
      ghost.style.left = `${(tr.left - card.left) / zoom - 2}px`;
      ghost.style.top = `${(tr.top - card.top) / zoom - 2}px`;
      els.np.appendChild(ghost);
      target.style.visibility = "hidden";
      const dx = (r.left - card0.left - (tr.left - card.left)) / zoom;
      const dy = (r.top - card0.top - (tr.top - card.top)) / zoom;
      const fly = ghost.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: 460, delay: k * 40, easing: ease, fill: "backwards" });
      const land = () => { ghost.remove(); target.style.visibility = ""; };
      fly.onfinish = fly.oncancel = land;
      qsheet.flights.push({ fly, land });
    });
    tickCard();
    hideTip();
  }

  // As the sheet closes, the circles of the songs that go back into the
  // overlap (2nd to 4th) fly up from their rows into it: floating copies, in
  // the card's own coordinates so they ride along as it shrinks. Each real
  // circle shows again the moment its copy lands.
  function circlesInRows() {
    const from = new Map();
    const rowsList = [...els.npQueue.children];
    const list = els.npQueue.getBoundingClientRect();
    for (const tid of snap.queue.slice(1, 4)) {
      const row = rowsList.find((r) => r.dataset.tid === tid);
      const b = row && row.querySelector(".badge");
      if (!b) continue;
      const r = b.getBoundingClientRect();
      // a row scrolled out of sight sets off from the list's edge
      const top = Math.max(list.top - r.height / 2, Math.min(list.bottom - r.height / 2, r.top));
      from.set(tid, { left: r.left, top, el: b });
    }
    return from;
  }

  function flyCirclesHome(from) {
    if (!from.size) return;
    const zoom = cardScale();   // on-screen measurements per px of the card
    const card = els.np.getBoundingClientRect();
    const ease = "cubic-bezier(.2, .8, .2, 1)";
    [...els.later.children].filter((b) => from.has(b.dataset.tid)).forEach((target, k) => {
      const f = from.get(target.dataset.tid);
      const tr = target.getBoundingClientRect();
      const ghost = target.cloneNode(true);
      ghost.classList.add("badge-flight");
      ghost.removeAttribute("data-tid");
      ghost.style.left = `${(tr.left - card.left) / zoom - 2}px`;
      ghost.style.top = `${(tr.top - card.top) / zoom - 2}px`;
      ghost.style.zIndex = String(10 - k);   // the leftmost on top, as in the overlap
      els.np.appendChild(ghost);
      f.el.style.visibility = "hidden";
      target.style.visibility = "hidden";
      const dx = (f.left - tr.left) / zoom, dy = (f.top - tr.top) / zoom;
      const fly = ghost.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: 400, delay: k * 30, easing: ease, fill: "backwards" });
      fly.onfinish = fly.oncancel = () => { ghost.remove(); target.style.visibility = ""; };
    });
  }

  function closeQueue() {
    if (!qsheet.open) return;
    qsheet.open = false;
    endDrag(false);
    // circles still flying down from opening land at once (now, not a frame later)
    qsheet.flights.forEach(({ fly, land }) => { fly.cancel(); land(); });
    qsheet.flights = [];
    if (quietOn) { closeQueueToSmall(swipeLift); swipeLift = 0; return; }
    const from = circlesInRows();
    // the Next Up row goes back to how it is closed (its circles, no handle)
    // now, so the circles fly to where they'll really be; the sheet's rows
    // keep their handles while they fold away
    els.np.classList.replace("open", "closing");
    fitMarquee(els.nextTitle);
    fitMarquee(els.nextArtist);
    flyCirclesHome(from);
    qsheet.moving = true;
    els.np.classList.add("opening");   // clipped while it closes
    els.np.classList.remove("reach");   // and the card rises back off the bottom edge
    const a = els.npQueue.animate([{ height: `${els.npQueue.offsetHeight}px` }, { height: "0px" }],
      { duration: 300, easing: "cubic-bezier(.2, .8, .2, 1)" });
    a.onfinish = () => {
      if (qsheet.open) return;   // opened again meanwhile
      els.npQueue.hidden = true;
      els.npQueue.replaceChildren();
      els.sheetBackdrop.hidden = true;
      els.np.classList.remove("closing", "opening");
      qsheet.moving = false;
      placeFollowDock();
    };
  }

  // In quiet mode the sheet closes into the small card in one movement: the
  // card's top edge comes down from where it is (the sheet's height, or as far
  // down as a swipe has pulled it) to the small card's, while what's on the
  // card fades out, changes to the small card's contents (already in their
  // places at the foot of the card: they don't ride down with the top edge)
  // and fades back in as it settles. After a swipe it carries straight on
  // from the finger, easing out; otherwise it eases in and out.
  const MORPH_OUT_MS = 140;
  const MORPH_MS = 380;
  const SMALL_ROW = 82;   // the small card's row under the bar (style.css .np.small .np-main)
  function closeQueueToSmall(lift = 0) {
    const np = els.np;
    // the swipe's pull becomes the card's height, without moving its top edge
    np.style.transition = "none";
    np.style.transform = "";
    // heights in the card's own px (offsetHeight: the same in every browser;
    // a zoomed element's on-screen size is reported differently in Safari)
    const h0 = Math.max(1, np.offsetHeight - lift);
    np.style.transition = "";
    const border = parseFloat(getComputedStyle(np).borderTopWidth) || 2;
    const h1 = els.bar.offsetHeight + SMALL_ROW + 2 * border;   // the small card, top to bottom
    const dur = lift ? Math.max(240, Math.min(MORPH_MS, MORPH_MS * Math.sqrt(Math.max(0, h0 - h1) / 500))) : MORPH_MS;
    const easing = lift ? "cubic-bezier(.2, .8, .2, 1)" : "cubic-bezier(.4, 0, .2, 1)";
    qsheet.moving = true;
    np.classList.add("morphing", "morph-out");
    // it rises back off the bottom edge in the same movement (not after it)
    np.style.transition = `bottom ${dur}ms ${easing}, opacity 0.2s ease`;
    np.classList.remove("reach");
    const a = np.animate([{ height: `${h0}px` }, { height: `${h1}px` }], { duration: dur, easing, fill: "forwards" });
    const done = () => {
      np.classList.remove("morphing");
      np.style.transition = "";
      a.cancel();   // its own height again (the same)
      qsheet.moving = false;
      placeFollowDock();
    };
    a.onfinish = () => { if (!qsheet.open) done(); };
    setTimeout(() => {
      if (qsheet.open) { a.cancel(); np.classList.remove("morphing", "morph-out"); return; }   // opened again meanwhile
      els.npQueue.hidden = true;
      els.npQueue.replaceChildren();
      els.sheetBackdrop.hidden = true;
      clearTimeout(swapTimer);
      np.classList.remove("open", "closing", "opening", "reach", "swap");
      np.classList.add("small");
      heroHold = true;
      updateCard();
      heroHold = false;
      scaleCard();
      // the small card fades in as it settles
      setTimeout(() => np.classList.remove("morph-out"), Math.max(0, dur * 0.55 - MORPH_OUT_MS));
    }, MORPH_OUT_MS);
  }

  // a click outside the card, or Esc, closes it; on the cover over the map,
  // that's all the click does
  addEventListener("pointerdown", (e) => {
    if (qsheet.open && !els.np.contains(e.target) && !els.tip.contains(e.target)) closeQueue();
  }, true);
  els.sheetBackdrop.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); });
  els.sheetBackdrop.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
  addEventListener("keydown", (e) => { if (e.key === "Escape") closeQueue(); });

  // Swiping down on the open sheet sends it away: from the list only once it's
  // scrolled to the top (before that the swipe scrolls it), from the rest of
  // the card any time. The card follows the finger; let go far or fast enough
  // and the sheet closes, else it springs back.
  const SWIPE_CLOSE = 90;   // screen px
  let swipe = null;
  let swipeLift = 0;   // how far a swipe that's closing the sheet had pulled the card down (its px)
  els.np.addEventListener("touchstart", (e) => {
    if (!qsheet.open || qsheet.drag || e.touches.length !== 1 || e.target.closest(".np-handle")) return;
    const inList = els.npQueue.contains(e.target);
    swipe = { y0: e.touches[0].clientY, t0: performance.now(), inList, active: false, dy: 0, last: [] };
  }, { passive: true });
  els.np.addEventListener("touchmove", (e) => {
    if (!swipe || qsheet.drag) return;
    const y = e.touches[0].clientY, dy = y - swipe.y0;
    if (!swipe.active) {
      if (swipe.inList && els.npQueue.scrollTop > 0) { swipe = null; return; }   // it's scrolling the list
      if (dy < 6) { if (dy < -6) swipe = null; return; }                         // up: a scroll, not a swipe
      swipe.active = true;
      swipe.y0 = y;   // start following from here, without a jump
      els.np.style.transition = "none";
    }
    e.preventDefault();   // the list doesn't scroll while the card follows the finger
    swipe.dy = Math.max(0, y - swipe.y0);
    swipe.last.push([performance.now(), swipe.dy]);
    if (swipe.last.length > 5) swipe.last.shift();
    const zoom = parseFloat(els.np.style.zoom) || 1;
    els.np.style.transform = `translateY(${(swipe.dy / zoom).toFixed(1)}px)`;
  }, { passive: false });
  const endSwipe = () => {
    const s = swipe;
    swipe = null;
    if (!s || !s.active) return;
    const [ta, ya] = s.last[0] || [0, 0], [tb, yb] = s.last[s.last.length - 1] || [1, 0];
    const speed = (yb - ya) / Math.max(1, tb - ta);   // px per ms, down
    const closing = s.dy > SWIPE_CLOSE || speed > 0.6;
    // quiet mode: the card closes into the small one from where the finger left it
    if (closing && quietOn) {
      swipeLift = s.dy / (parseFloat(els.np.style.zoom) || 1);   // the pull, in the card's px (as its transform)
      closeQueue();
      return;
    }
    els.np.style.transition = "transform 0.3s cubic-bezier(.2, .8, .2, 1), bottom 0.38s cubic-bezier(.2, .8, .2, 1)";
    els.np.style.transform = "";
    if (closing) closeQueue();
    setTimeout(() => { if (!swipe) els.np.style.transition = ""; }, 320);
  };
  els.np.addEventListener("touchend", endSwipe);
  els.np.addEventListener("touchcancel", endSwipe);

  const queueRows = () => [els.nextRow, ...els.npQueue.querySelectorAll(".np-qrow")];
  // The part of a row that is its song: circle, names and handle. The Next Up
  // row's "Next up" label, arrow and departure time are its own and stay put:
  // a song moves into and out of it, so there only the song's cell moves.
  const songPart = (r) => r.querySelector(r === els.nextRow ? ".np-next-song" : ".np-qsong");
  const mover = (r) => (r === els.nextRow ? songPart(r) : r);
  const spot = (node, dy = 0) => { const b = node.getBoundingClientRect(); return { top: b.top + dy, left: b.left }; };

  // Where each song is on screen (as it looks, shifts and all), so that after
  // the sheet is redrawn every song can slide from there.
  function rowTops() {
    const m = new Map();
    if (!qsheet.open) return m;
    for (const r of queueRows()) if (r.dataset.tid && songPart(r)) m.set(r.dataset.tid, spot(songPart(r)));
    return m;
  }
  // A row in the list slides as one piece: circle, names, handle and time
  // together. A song moving into or out of the Next Up row slides on its own,
  // across into its new place, over the rows it passes.
  function slideRows(before) {
    if (!qsheet.open || !before.size) return;
    const zoom = cardScale();   // on-screen measurements per px of the card
    for (const r of queueRows()) {
      const was = before.get(r.dataset.tid);
      const part = songPart(r);
      if (!was || !part) continue;
      const now = part.getBoundingClientRect();
      const dx = (was.left - now.left) / zoom, dy = (was.top - now.top) / zoom;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      const node = r === els.nextRow || Math.abs(dx) >= 1 ? part : r;
      if (node === part) part.classList.add("lift");
      const anim = node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: 420, easing: "cubic-bezier(.2, .8, .2, 1)" });
      anim.onfinish = anim.oncancel = () => part.classList.remove("lift");
    }
  }

  // Dragging a row by its handle: a floating copy of the row follows the
  // pointer (over everything, so the scrolling list doesn't cut it off),
  // its place stays open, and the other rows slide out of its way.
  const rowShift = (d, k) => {
    if (k === d.from) return 0;
    if (d.from < d.to && k > d.from && k <= d.to) return d.tops[k - 1] - d.tops[k];
    if (d.from > d.to && k >= d.to && k < d.from) return d.tops[k + 1] - d.tops[k];
    return 0;
  };
  els.np.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest(".np-handle");
    if (!handle || !qsheet.open || qsheet.drag) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rows = queueRows();
    const from = rows.findIndex((r) => r.contains(handle));
    if (from < 0 || rows.length < 2) return;
    e.preventDefault();
    const zoom = parseFloat(els.np.style.zoom) || 1;
    const card = els.np.getBoundingClientRect();
    const rr = rows[from].getBoundingClientRect();
    // the row lifts off; from Next Up, only the song lifts (the label stays)
    const ghost = mover(rows[from]).cloneNode(true);
    ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    ghost.className = "np-drag-ghost " + (from === 0 ? "np-next-song" : "np-qrow");
    ghost.style.top = `${(rr.top - card.top) / zoom - 2}px`;
    ghost.style.height = `${rr.height / zoom}px`;
    if (from === 0) {
      const sr = songPart(rows[0]).getBoundingClientRect();
      ghost.style.left = `${(sr.left - card.left) / zoom - 2}px`;
      ghost.style.width = `${sr.width / zoom}px`;
      ghost.style.right = "auto";
    }
    els.np.appendChild(ghost);
    mover(rows[from]).style.visibility = "hidden";
    qsheet.drag = {
      from, to: from, rows, ghost, pid: e.pointerId, y0: e.clientY, zoom, start: rr.top,
      tops: rows.map((r) => r.offsetTop),
    };
    rows.forEach((r, k) => mover(r).classList.toggle("shift", k !== from));
    try { handle.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
  });
  // where row k's slot is on screen now (without the shift it's been given)
  // (the Next Up row itself never moves: only its song does)
  const slotTop = (d, k) => d.rows[k].getBoundingClientRect().top - (k ? rowShift(d, k) * d.zoom : 0);
  els.np.addEventListener("pointermove", (e) => {
    const d = qsheet.drag;
    if (!d || e.pointerId !== d.pid) return;
    const last = d.rows.length - 1;
    const lo = slotTop(d, 0), hi = slotTop(d, last);
    const y = Math.max(lo, Math.min(hi, d.start + (e.clientY - d.y0)));
    d.ghost.style.transform = `translateY(${((y - d.start) / d.zoom).toFixed(1)}px)`;
    // the slot nearest the dragged row
    let to = 0;
    for (let k = 1; k <= last; k++) if (Math.abs(slotTop(d, k) - y) < Math.abs(slotTop(d, to) - y)) to = k;
    if (to === d.to) return;
    d.to = to;
    d.rows.forEach((r, k) => {
      const shift = rowShift(d, k);
      mover(r).style.transform = shift ? `translateY(${shift}px)` : "";
      mover(r).classList.toggle("displaced", !!shift);
    });
  });
  const dropDrag = (e) => { if (qsheet.drag && e.pointerId === qsheet.drag.pid) endDrag(true); };
  els.np.addEventListener("pointerup", dropDrag);
  els.np.addEventListener("pointercancel", (e) => { if (qsheet.drag && e.pointerId === qsheet.drag.pid) endDrag(false); });

  function endDrag(commit) {
    const d = qsheet.drag;
    if (!d) return;
    const finish = () => {
      // where every song looks to be now (the moved one: where its copy settled)
      const tops = new Map();
      d.rows.forEach((r, k) => {
        const tid = r.dataset.tid;
        if (!tid) return;
        if (k !== d.from) tops.set(tid, spot(songPart(r)));
        else if (d.from === 0) tops.set(tid, spot(d.ghost, 2 * d.zoom));   // the copy's top rule is its own
        else tops.set(tid, spot(d.ghost.querySelector(".np-qsong")));
      });
      d.ghost.remove();
      d.rows.forEach((r) => {
        const m = mover(r);
        m.classList.remove("shift", "displaced");
        m.style.transform = "";
        m.style.visibility = "";
      });
      qsheet.rowsBefore = tops;
      qsheet.drag = null;
      const ids = snap.queue.slice(0, d.rows.length);
      if (commit && d.to !== d.from) {
        const [moved] = ids.splice(d.from, 1);
        ids.splice(d.to, 0, moved);
        reorderQueue(ids);
      } else if (qsheet.stale) {
        qsheet.stale = false;
        updateCard();
      }
    };
    if (!commit) { finish(); return; }
    // the copy settles into its new place, then the card is redrawn in the new order
    const target = (slotTop(d, d.to) - d.start) / d.zoom;
    d.ghost.style.transition = "transform 0.18s cubic-bezier(.2, .8, .2, 1)";
    d.ghost.style.transform = `translateY(${target.toFixed(1)}px)`;
    setTimeout(finish, 190);
  }

  // keyboard: a handle's arrow keys move its song up or down one place
  els.np.addEventListener("keydown", (e) => {
    const handle = e.target.closest(".np-handle");
    if (!handle || !qsheet.open || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const rows = queueRows();
    const from = rows.findIndex((r) => r.contains(handle));
    const to = from + (e.key === "ArrowUp" ? -1 : 1);
    if (from < 0 || to < 0 || to >= rows.length) return;
    const ids = snap.queue.slice(0, rows.length);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    qsheet.rowsBefore = rowTops();
    reorderQueue(ids);
    const again = queueRows()[to];
    const h = again && again.querySelector(".np-handle");
    if (h) h.focus();
  });

  async function reorderQueue(ids) {
    // straight away on the card (and the map's queue on the next update)
    snap.queue = ids.concat(snap.queue.filter((t) => !ids.includes(t)));
    snap.queue.forEach((tid, i) => { if (snap.tracks[tid]) snap.tracks[tid].queue_pos = i; });
    qsheet.stale = false;
    updateCard();
    if (snap.mode === "apple") return appleReorder(snap.queue);
    try {
      const res = await fetch("/api/queue/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: snap.queue, demo: snap.mode === "demo" }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) toast(out.error || "Couldn't reorder the queue.");
    } catch (err) {
      toast("Couldn't reach Music Metro to reorder the queue.");
    }
    setTimeout(pollNow, 500);
  }

  // ---------- tooltip ----------

  // The song card that opens over a line, in the style of the Now Playing
  // card's Next Up row: a status bar, then cells for where the song is
  // (label, arrow), the song itself, and when it arrives.
  const ARROW_SVG = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M32 32H24.4706H7.52941L0 23.5294H16L0 7.52941V0H7.52941L23.5294 16V0L32 7.52941V24.4706V32Z"/></svg>';
  let tipTrack = null;

  // How long until a queued song starts: the rest of this one, then the songs before it.
  function arrivesIn(t) {
    const now = currentTrack();
    if (!now) return null;
    let ms = (now.duration_ms || 0) - elapsedMs();
    for (const id of snap.queue.slice(0, t.queue_pos)) ms += (snap.tracks[id] && snap.tracks[id].duration_ms) || 0;
    return ms;
  }

  function tipArr(t) {
    if (t.status === "now") return `Arr ${fmt((t.duration_ms || 0) - elapsedMs())}`;
    if (t.status === "queued") { const ms = arrivesIn(t); return ms == null ? "Dep —" : `Dep ${fmt(ms)}`; }
    return null;
  }

  function showTip(tid, e) {
    const t = snap && snap.tracks[tid];
    const st = byTrack[tid];
    if (!t || !st) return;
    tipTrack = tid;
    els.tip.replaceChildren();
    const card = html("div", "hc-card", null, els.tip);
    let status, label = null, arrow = "back";
    if (t.status === "now") { status = "Now Playing"; arrow = "up"; }
    else if (t.status === "queued") { status = `#${t.queue_pos + 1} in Queue`; label = t.queue_pos === 0 ? "Next up" : "Up soon"; arrow = "next"; }
    else status = t.played_at ? `Departed ${ago(t.played_at)}` : "Departed a while ago";
    html("div", "hc-bar", status, card);
    const row = html("div", "hc-row", null, card);
    if (label) html("div", "hc-vert hc-label", label, row);
    const a = html("div", `hc-arrow ${arrow}`, null, row);
    a.innerHTML = ARROW_SVG;
    const song = html("div", "hc-song", null, row);
    const b = html("span", "badge", null, song);
    badge(b, tid);
    const text = html("div", "hc-text", null, song);
    for (const [cls, value] of [["hc-title", t.name], ["hc-artist", byArtist(t)]]) {
      const box = html("div", cls, null, text);
      html("span", "mq", value, box);
    }
    const arr = tipArr(t);
    if (arr) html("div", "hc-vert hc-arr", arr, row);
    songButtons(tid, els.tip);
    els.tip.hidden = false;
    for (const box of els.tip.querySelectorAll(".hc-title, .hc-artist")) fitMarquee(box);
    moveTip(e);
  }

  // keep a hovered card's arrival time ticking
  function tickTip() {
    if (els.tip.hidden || !tipTrack || !snap) return;
    const t = snap.tracks[tipTrack];
    const cell = els.tip.querySelector(".hc-arr");
    if (!t || !cell) return;
    const text = tipArr(t);
    if (text && cell.textContent !== text) {
      cell.textContent = text;
      moveTip();   // its width may have changed
    }
  }

  // Hover cards stay in the map's clear area: inside the window, below the
  // header and above the Now Playing card. A card opens below and right of the
  // pointer, flips to the other side where there's no room, then is clamped in.
  const TIP_GAP = 16, TIP_MARGIN = 8;
  let tipAt = null;   // the pointer, so the card can be re-placed as it changes size

  function tipBounds() {
    const top = document.querySelector(".topbar").getBoundingClientRect().bottom + TIP_MARGIN;
    const bottom = els.np.getBoundingClientRect().top - TIP_MARGIN;
    return { left: TIP_MARGIN, right: innerWidth - TIP_MARGIN, top, bottom };
  }

  function moveTip(e) {
    if (sheetOpen) return;   // an open card stays put
    if (e) tipAt = { x: e.clientX, y: e.clientY };
    placeTip();
  }

  function placeTip() {
    if (!tipAt || els.tip.hidden) return;
    const r = els.tip.getBoundingClientRect();
    const b = tipBounds();
    let x = tipAt.x + TIP_GAP;
    let y = tipAt.y + TIP_GAP;
    if (x + r.width > b.right) x = tipAt.x - r.width - TIP_GAP;
    if (y + r.height > b.bottom) y = tipAt.y - r.height - TIP_GAP;
    // clamp; if the card is taller than the clear area, keep its top in view
    x = Math.max(b.left, Math.min(x, b.right - r.width));
    y = Math.max(b.top, Math.min(y, b.bottom - r.height));
    els.tip.style.left = `${Math.round(x)}px`;
    els.tip.style.top = `${Math.round(y)}px`;
  }

  function hideTip() {
    if (sheetOpen) return;   // only closed on purpose
    els.tip.hidden = true;
    tipTrack = null;
  }

  // ---------- hover only when the pointer moves ----------
  // When the camera moves (scrolling, dragging, following), lines slide under
  // a still pointer and the browser reports entering them. Cards and focus
  // only follow the pointer actually moving onto something.
  let lastMouse = { x: -1, y: -1 };
  let lastClick = null;
  let cameraMovedAt = 0;
  document.addEventListener("mousemove", (e) => { lastMouse = { x: e.clientX, y: e.clientY }; }, true);
  document.addEventListener("click", (e) => { lastClick = { x: e.clientX, y: e.clientY }; }, true);

  // A tap on a touch screen also sends imitation mouse events. If those showed
  // a hover card, iOS would take the tap as a hover and drop its click, so the
  // tappable card (with working buttons) would never open: on touch, no hover.
  let touchedAt = -1e9;
  document.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") touchedAt = performance.now(); }, true);
  document.addEventListener("touchstart", () => { touchedAt = performance.now(); }, { capture: true, passive: true });
  const recentTouch = () => performance.now() - touchedAt < 1200;
  const noHover = () => recentTouch() || matchMedia("(hover: none)").matches;

  function hoverAllowed(e) {
    if (sheetOpen || pointers.size || carDrag || noHover()) return false;
    if (performance.now() - cameraMovedAt < 250) return false;
    // the same spot as the last real move: the map moved, not the pointer
    return !(e && e.clientX === lastMouse.x && e.clientY === lastMouse.y && e.type === "mouseenter");
  }

  // the user moved the camera: drop any hover card and focus
  function cameraMoved() {
    cameraMovedAt = performance.now();
    if (!sheetOpen) { hideTip(); setFocus(null); }
  }

  // ---------- a song's card, opened ----------
  let sheetOpen = false;

  // The card's buttons, always there: Play now (P), Queue (Q), Spotify or Apple Music (S).
  // A card following the pointer can't be clicked, but the keys work on it;
  // a clicked (pinned) card takes clicks too.
  const SONG_ACTIONS = [
    { key: "p", label: (t) => (t.status === "now" ? "Playing" : "Play now"), off: (t) => t.status === "now",
      run: (tid) => playSong(tid), primary: true },
    { key: "q", label: (t) => (t.status === "queued" ? "Queued" : "Queue"), off: (t) => t.status === "now" || t.status === "queued",
      run: (tid) => queueSong(tid) },
    { key: "s", label: () => (snap && snap.mode === "apple" ? "Music" : "Spotify"), off: (t) => !t.url,   // "Apple Music" won't fit
      run: (tid) => { const t = trackOf(tid); if (t && t.url) window.open(t.url, "_blank", "noopener"); } },
  ];

  function songButtons(tid, parent) {
    const t = snap && snap.tracks[tid];
    if (!t) return;
    const row = html("div", "hc-actions", null, parent);
    for (const a of SONG_ACTIONS) {
      const b = html("button", "hc-btn" + (a.primary ? " primary" : ""), null, row);
      b.type = "button";
      b.disabled = a.off(t);
      html("span", "hc-key", a.key.toUpperCase(), b);
      html("span", null, a.label(t), b);
      b.title = `${a.label(t)} (${a.key.toUpperCase()})`;
      b.addEventListener("click", () => songAction(a, tid));
    }
  }

  function songAction(a, tid) {
    const t = snap && trackOf(tid);
    if (!t || a.off(t)) return;
    closeSheet();
    hideTip();
    setFocus(null);
    a.run(tid);
  }

  // P, Q, S act on the song whose card is showing (hovered, pinned or open)
  addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (/^(input|textarea|select)$/i.test((e.target && e.target.tagName) || "") || (e.target && e.target.isContentEditable)) return;
    const a = SONG_ACTIONS.find((x) => x.key === e.key.toLowerCase());
    if (!a || els.tip.hidden || !tipTrack) return;
    e.preventDefault();
    songAction(a, tipTrack);
  });

  // Clicking or tapping a song opens its card where it was clicked, pinned,
  // with the buttons under it (kept inside the map's clear area); a click or
  // tap anywhere else closes it.
  function openSheet(tid, key, at) {
    const t = snap && snap.tracks[tid];
    if (!t) return;
    const spot = at || { x: innerWidth / 2, y: innerHeight / 3 };
    sheetOpen = false;
    showTip(tid, { clientX: spot.x, clientY: spot.y });
    sheetOpen = true;
    els.tip.classList.add("pinned");
    els.tipBackdrop.hidden = false;
    if (key) focusEdge(key);
    for (const box of els.tip.querySelectorAll(".hc-title, .hc-artist")) fitMarquee(box);
    placeTip();   // it grew (the buttons): keep it in the clear area
  }

  function closeSheet() {
    if (!sheetOpen) return;
    sheetOpen = false;
    els.tip.classList.remove("pinned");
    els.tipBackdrop.hidden = true;
    hideTip();
    setFocus(null);
  }

  document.getElementById("tip-backdrop").addEventListener("click", closeSheet);
  addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

  // ---------- frame loop ----------

  const HANDOFF = 0.45;   // the part of a flight over which Follow hands over from the car to the plane

  function frame(now) {
    const dt = Math.min(100, now - (lastFrame || now));
    lastFrame = now;
    clearMemo = null;   // measured afresh this frame, before anything on the page moves
    clearArea();
    stepTweens(now);
    if (snap) {
      tickCard();
      tickCar();
    }
    // following: keep the target on the car (or the plane), this frame
    if (following && carPoint && camTarget) {
      const [, , w, h] = camTarget;
      camTarget = centreOn(carPoint.x, carPoint.y, w, h);
    }
    stepFling(dt);
    if (camAnim) {
      // a double tap's zoom: straight there, easing out (the point tapped stays put)
      const t = Math.min(1, (now - camAnim.t0) / DOUBLE_TAP_ZOOM_MS);
      const w = 1 - Math.pow(1 - t, 3);
      cam = camAnim.from.map((v, i) => v + (camAnim.to[i] - v) * w);
      camTarget = t < 1 ? cam.slice() : camAnim.to.slice();
      els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
      updateHitWidth();
      if (t >= 1) camAnim = null;
    }
    if (cam && camTarget) {
      if (following) camTarget = clampView(camTarget, null);   // following stays inside the map
      // following trails the car a little more softly than other camera moves
      const k = 1 - Math.exp(-dt / (following ? 650 : 450));
      // ...but a flight is tracked exactly. The hand-off from the car is
      // gradual: the camera's lag shrinks smoothly to nothing over the first
      // part of the flight, while the plane is still slow, so it catches up
      // without a lurch (even if the car had been racing into the station).
      let kPos = k;
      if (following && flight) {
        const f = Math.min(1, (now - flight.t0) / (flight.dur * HANDOFF));
        const lock = f * f * (3 - 2 * f);   // smoothstep
        kPos = lock >= 0.999 ? 1 : 1 - Math.exp(-dt / (650 * (1 - lock)));
      }
      // (centred for the zoom the camera is at right now, in case that's still easing)
      const pos = kPos !== k && carPoint ? clampView(centreOn(carPoint.x, carPoint.y, cam[2], cam[3]), null) : camTarget;
      let moving = false;
      for (let i = 0; i < 4; i++) {
        const d = (i < 2 ? pos[i] : camTarget[i]) - cam[i];
        if (Math.abs(d) > 0.05) moving = true;
        cam[i] += d * (i < 2 ? kPos : k);
      }
      if (moving || !els.map.dataset.cam) {
        els.map.setAttribute("viewBox", cam.map((v) => v.toFixed(2)).join(" "));
        els.map.dataset.cam = "1";
        updateHitWidth();
      }
    }
    if (snap) tickTip();
    tickMeTag(dt);
    requestAnimationFrame(frame);
  }

  // ---------- your picture beside your train ----------
  // While you aren't following the train, a pointer (with a small triangle in
  // the playing song's line colour) with your Spotify
  // picture in its round end (Music Metro's icon in the demo, or with no
  // picture) sits beside it, its tip pointing at it: to its left, or its
  // right where there's no room. When the train is off screen the pointer
  // stays at the edge of the clear map area, turned toward the train. Click
  // it to follow.
  const ME_SCALE = 1.2;              // the design (42x32) is drawn this much larger
  const ME_R = 16 * ME_SCALE;        // the round end's radius, px (where the picture sits)
  const ME_TIP = 24 * ME_SCALE;      // from the round end's middle to the tip
  const ME_GAP = 6;     // between the tip and the train
  const ME_EDGE = 4;    // the whole tag is kept this far inside the window and above the Now Playing card
  let meSide = -1;      // -1 to the left of the train, +1 to its right (eased between)
  let meSideTo = -1;

  function tickMeTag(dt) {
    const tag = els.meTag;
    const on = !!(snap && snap.now && carPoint && view && !following && !(carDrag && carDrag.moved) && !qsheet.open);
    tag.classList.toggle("off", !on);
    if (!on) return;
    const pic = (snap.me && snap.me.image) || "/static/icons/icon-128.png";
    if (tag.dataset.pic !== pic) {
      tag.dataset.pic = pic;
      els.meTagPic.src = pic;
    }
    const name = snap.me && snap.me.name;
    const label = name ? `${name}: follow your train` : "Follow your train";
    if (tag.title !== label) tag.title = label;
    // the triangle by the tip: the playing song's line colour
    const song = byTrack[snap.now.track];
    const fill = song ? lineColor(song.slot) : COLORS[0];
    if (tag.dataset.fill !== fill) {
      tag.dataset.fill = fill;
      tag.style.setProperty("--c", fill);
    }
    // the train on screen, and how far it reaches either side of its middle
    // (worked out from the camera and the map's box as measured at the start
    // of the frame, as the map draws it: the view box fitted in, centred)
    const area = clearArea(), mr = area.r;
    if (!cam || !mr.width || !mr.height) return;
    const k = Math.min(mr.width / cam[2], mr.height / cam[3]);
    const ox = mr.left + (mr.width - cam[2] * k) / 2 - cam[0] * k;
    const oy = mr.top + (mr.height - cam[3] * k) / 2 - cam[1] * k;
    const scr = (x, y) => [ox + x * k, oy + y * k];
    const [px, py] = scr(carPoint.x, carPoint.y);
    let half = 0;
    if (!flight && view.car.pts) {
      for (const [x, y] of view.car.pts) half = Math.max(half, Math.abs(scr(x, y)[0] - px));
    }
    // where it may go: the window above the Now Playing card (it floats over the header)
    const b = { left: 0, right: innerWidth, top: 0, bottom: mr.bottom - area.bottom };   // the card's top
    const reach = half + ME_GAP + ME_TIP;
    const fitsLeft = px - reach - ME_R - ME_EDGE >= b.left, fitsRight = px + reach + ME_R + ME_EDGE <= b.right;
    if (fitsLeft) meSideTo = -1;
    else if (fitsRight) meSideTo = 1;
    meSide += (meSideTo - meSide) * (1 - Math.exp(-(dt || 16) / 120));
    // All of it kept ME_EDGE inside: the round end and the tip (outline and all).
    // The tip turns with where the round end ends up, so settle the two together.
    const ring = ME_R + 1.5, tipOut = ME_TIP + 2;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    let cx = px + meSide * reach, cy = py, a = 0;
    for (let i = 0; i < 4; i++) {
      cx = clamp(cx, b.left + ring + ME_EDGE, b.right - ring - ME_EDGE);
      cy = clamp(cy, b.top + ring + ME_EDGE, b.bottom - ring - ME_EDGE);
      a = Math.atan2(py - cy, px - cx);
      const tx = cx + Math.cos(a) * tipOut, ty = cy + Math.sin(a) * tipOut;
      const dx = clamp(tx, b.left + ME_EDGE, b.right - ME_EDGE) - tx;
      const dy = clamp(ty, b.top + ME_EDGE, b.bottom - ME_EDGE) - ty;
      if (Math.abs(dx) < 0.1 && Math.abs(dy) < 0.1) break;
      cx += dx;
      cy += dy;
    }
    tag.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px)`;
    // the pointer (drawn pointing right) turned toward the train; the picture stays upright
    tag.firstElementChild.style.transform = `rotate(${((a * 180) / Math.PI).toFixed(1)}deg)`;
  }

  // (a press is handled with the map's gestures, above; this is Enter or Space)
  els.meTag.addEventListener("click", (e) => { if (e.detail === 0) setFollow(true); });

  // ---------- keep the screen on ----------
  // So a screen left showing the map (a smart display, a tablet on a stand)
  // doesn't dim or time out: the Screen Wake Lock where the browser has it
  // (it needs https or this computer's own address, and is dropped whenever
  // the page is hidden, so it's asked for again when it's back), and where it
  // doesn't, a tiny silent video playing out of sight, as devices generally
  // stay awake while something plays.
  let wakeLock = null, awakeVideo = null;
  async function keepAwake() {
    if (document.visibilityState !== "visible") return;
    if (wakeLock) return;
    if ("wakeLock" in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => { wakeLock = null; });
        return;
      } catch (_) { /* not allowed here: play the video instead */ }
    }
    keepAwakeWithVideo();
  }
  function keepAwakeWithVideo() {
    if (awakeVideo) { awakeVideo.play().catch(() => {}); return; }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    if (!canvas.captureStream) return;
    const ctx = canvas.getContext("2d");
    let n = 0;
    const paint = () => { ctx.fillStyle = n++ % 2 ? "#ffffff" : "#fefefe"; ctx.fillRect(0, 0, 2, 2); };
    paint();
    setInterval(paint, 1000);   // a picture that changes, so the stream keeps running
    awakeVideo = document.createElement("video");
    awakeVideo.muted = true;
    awakeVideo.playsInline = true;
    awakeVideo.setAttribute("playsinline", "");
    awakeVideo.setAttribute("aria-hidden", "true");
    awakeVideo.className = "keep-awake";
    awakeVideo.srcObject = canvas.captureStream(1);
    document.body.appendChild(awakeVideo);
    awakeVideo.play().catch(() => {});
  }
  document.addEventListener("visibilitychange", keepAwake);
  // some browsers only allow it after a tap or click on the page
  addEventListener("pointerdown", keepAwake, { passive: true });
  keepAwake();

  // ---------- quiet mode ----------
  // The square button beside the dark mode one. While it's on, the Now
  // Playing card keeps its small layout (style.css, .np.small; the full one
  // while the queue sheet is open), and after QUIET_MS with no mouse
  // movement, tap or key, everything over the map but the card fades away
  // (the pointer too, and the header's room goes to the map). Any move, tap
  // or key brings it all back; a tap that wakes it does only that. Moving
  // over, pressing or dragging on the progress bar doesn't count. It waits
  // while the side bar, the queue sheet or a song's card is open, or the map
  // or something on it is being dragged. The choice is kept in the browser.
  const QUIET_KEY = "musicmetro-quiet";
  const QUIET_MS = 3000;
  const CARD_SWAP_MS = 200;   // the card's fade out (and back in) as it changes shape
  const quietBtn = $("quiet-btn");
  let quietOn = false;
  try { quietOn = localStorage.getItem(QUIET_KEY) === "on"; } catch (_) { /* private browsing */ }
  let quietTimer = 0;
  let swapTimer = 0;
  let wokeByTouch = false;
  const isQuiet = () => document.body.classList.contains("quiet");

  function cardSmall(small) {
    if (els.np.classList.contains("small") === small && !els.np.classList.contains("swap")) return;
    clearTimeout(swapTimer);
    els.np.classList.add("swap");
    swapTimer = setTimeout(() => {
      els.np.classList.toggle("small", small);
      heroHold = true;
      if (snap) updateCard();   // the queue's circles: fewer on the small card
      heroHold = false;
      scaleCard();   // its text boxes and the Follow button's place, for the new shape
      clearMemo = null;
      els.np.classList.remove("swap");
    }, CARD_SWAP_MS);
  }

  function goQuiet() {
    if (!quietOn) return;
    const busy = document.body.classList.contains("side-open") || qsheet.open || sheetOpen
      || pointers.size || carDrag || stationDrag || qsheet.drag;
    if (busy) { quietTimer = setTimeout(goQuiet, QUIET_MS); return; }
    hideTip();
    setFocus(null);
    document.body.classList.add("quiet");
    clearMemo = null;   // the map gets the header's room
  }

  function wake() {
    clearTimeout(quietTimer);
    if (isQuiet()) {
      document.body.classList.remove("quiet");
      clearMemo = null;
    }
    if (quietOn) quietTimer = setTimeout(goQuiet, QUIET_MS);
  }

  function setQuiet(on) {
    quietOn = on;
    try { localStorage.setItem(QUIET_KEY, on ? "on" : "off"); } catch (_) { /* this visit only */ }
    quietBtn.setAttribute("aria-pressed", String(on));
    quietBtn.title = on ? "Quiet mode is on: when idle, show only the Now Playing card" : "Quiet mode: when idle, show only the Now Playing card";
    if (!qsheet.open) cardSmall(on);
    wake();
  }
  quietBtn.addEventListener("click", () => setQuiet(!quietOn));

  // the progress bar's own gestures (moving over it, pressing, dragging its car)
  const onBar = (e) => !!(e.target && e.target.closest && e.target.closest(".np-bar"));
  // a tap (not a mouse) that wakes the page does only that
  document.addEventListener("pointerdown", (e) => {
    wokeByTouch = false;
    if (onBar(e)) return;
    wokeByTouch = isQuiet() && e.pointerType !== "mouse";
    wake();
  }, true);
  document.addEventListener("click", (e) => {
    if (!wokeByTouch) return;
    wokeByTouch = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  // (a move only if the pointer really moved: browsers send moves of their
  // own as the page changes under a still mouse)
  let lastMove = null;
  document.addEventListener("pointermove", (e) => {
    const moved = !lastMove || Math.abs(e.screenX - lastMove[0]) + Math.abs(e.screenY - lastMove[1]) > 1;
    lastMove = [e.screenX, e.screenY];
    if (moved && !onBar(e) && !scrubStart) wake();   // (a drag of the bar's car may stray off the bar)
  }, { capture: true, passive: true });
  for (const type of ["keydown", "wheel"]) document.addEventListener(type, () => wake(), { capture: true, passive: true });
  setQuiet(quietOn);

  // ---------- start ----------

  if (params.get("connected") === "apple" && apple.on) {   // back from the Connect music page
    toast("Apple Music connected: pick a song on the map to play it here.", "ok");
    history.replaceState(null, "", location.pathname);
  }
  const authError = params.get("auth_error");
  if (authError) {
    toast(`Spotify sign-in failed (${authError}). Try again.`);
    history.replaceState(null, "", location.pathname + (forceDemo ? "?demo=1" : ""));
  }
  scaleCard();
  poll();
  requestAnimationFrame(frame);
})();
