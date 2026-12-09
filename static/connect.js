// The Connect music page: Spotify signs in on the server (and is followed
// on any device); Apple Music signs in here, in the browser, and then plays
// in the map's page (see the Apple Music part of app.js).
(() => {
  "use strict";

  const APPLE_SDK = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
  const SOURCE_KEY = "musicmetro.source";   // "apple": this browser plays Apple Music
  const $ = (id) => document.getElementById(id);
  const appleOn = () => localStorage.getItem(SOURCE_KEY) === "apple";
  let services = null;
  let kit = null;   // MusicKit, loading as soon as the page opens so its sign-in window opens straight from the click

  function say(which, text) {
    const p = $(`${which}-error`);
    p.textContent = text || "";
    p.hidden = !text;
  }

  function show() {
    const sp = services.spotify, am = services.apple;
    // Spotify
    $("spotify").classList.toggle("off", !sp.configured);
    $("spotify-btn").disabled = !sp.configured;
    $("spotify-btn").textContent = !sp.configured ? "Not set up on this server"
      : sp.connected && !appleOn() ? "Connected: back to the map"
      : sp.connected ? "Use Spotify" : "Connect Spotify";
    $("spotify-state").hidden = !sp.connected;
    $("spotify-state").textContent = sp.name ? `Connected as ${sp.name}` : "Connected";
    if (!sp.configured) say("spotify", "Set SPOTIFY_CLIENT_ID in .env and restart Music Metro.");
    // Apple Music
    $("apple").classList.toggle("off", !am.configured);
    $("apple-btn").disabled = !am.configured;
    $("apple-btn").textContent = !am.configured ? "Not set up on this server"
      : appleOn() ? "Connected: back to the map" : "Connect Apple Music";
    $("apple-state").hidden = !appleOn();
    $("apple-state").textContent = "Playing in this browser";
    if (!am.configured) say("apple", "Add a MusicKit key to .env and restart Music Metro (see the README).");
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
    say("apple", "");
    btn.disabled = true;
    btn.textContent = "Connecting…";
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
      say("apple", code.includes("UNAUTHORIZED") || /401/.test(String(err && err.message))
        ? "Apple didn't accept this server's MusicKit key (check its Team ID and key ID, and that Media Services is ticked)."
        : (err && err.message) || "Couldn't connect Apple Music.");
    }
    btn.disabled = false;
    show();
  });

  addEventListener("keydown", (e) => { if (e.key === "Escape") location.href = "/"; });

  (async () => {
    try {
      const res = await fetch("/api/services", { cache: "no-store" });
      services = await res.json();
    } catch (err) {
      services = { spotify: { configured: false }, apple: { configured: false } };
      say("spotify", "Couldn't reach Music Metro.");
    }
    show();
    if (services.apple.configured) appleKit().catch(() => {});
  })();
})();
