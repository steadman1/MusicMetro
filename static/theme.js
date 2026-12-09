/* Music Metro's light and dark modes, shared by every page. Loaded in each
   page's <head>, so the page is in the right mode before it's drawn. It keeps
   the choice (in localStorage), holds the lines' colours for each mode, and
   wires up the square mode button (#theme-btn) where a page has one. A page
   reads the colours from MMTheme.palette() and redraws them on "themechange". */
(() => {
  "use strict";
  const KEY = "musicmetro-theme";
  const root = document.documentElement;
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch (_) { /* private browsing: light */ }
  root.classList.toggle("dark", saved === "dark");

  // The New York subway's colours (MTA), the mockup's yellow, red and blue
  // first: N Q R W yellow, 1 2 3 red, A C E blue, 4 5 6 green, 7 purple,
  // B D F M orange, J Z brown, G lime (a little lighter), L silver, T light blue.
  const LIGHT = {
    colors: ["#fccc0a", "#ee352e", "#0039a6", "#00933c", "#b933ad", "#ff6319", "#996633", "#7dcb55", "#a7a9ac", "#00add0"],
    // as on the subway's signs, white text, but black on the yellow and the lime
    textOn: { "#fccc0a": "#000", "#7dcb55": "#000" },
    // the train car is shaded with its line's text colour, except on the silver
    // and light blue lines, whose white text would make the car paler than its
    // track: there it's darker
    carOn: { "#a7a9ac": "#000", "#00add0": "#000" },
  };
  // On black, the same ten lines lifted so each reads clearly (the blue, the
  // green and the brown most), then softened just a touch so none glares; text
  // black or white by how light the colour is (black on the yellow, lime,
  // silver and light blue), and the car shaded the same.
  const DARK = {
    colors: ["#f5ca40", "#f6594e", "#4c89f6", "#29b362", "#d05fc6", "#f5773e", "#bc8e59", "#90d66b", "#bdbfc2", "#31c7e4"],
    textOn: {},
    carOn: {},
  };

  function set(dark) {
    root.classList.toggle("dark", dark);
    try { localStorage.setItem(KEY, dark ? "dark" : "light"); } catch (_) { /* kept for this visit only */ }
    syncButton();
    window.dispatchEvent(new CustomEvent("themechange", { detail: { dark } }));
  }

  function syncButton() {
    const btn = document.getElementById("theme-btn");
    if (!btn) return;
    const dark = root.classList.contains("dark");
    btn.setAttribute("aria-pressed", String(dark));
    btn.title = dark ? "Light mode" : "Dark mode";
  }

  window.MMTheme = {
    get dark() { return root.classList.contains("dark"); },
    palette() { return root.classList.contains("dark") ? DARK : LIGHT; },
    set,
  };

  document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("theme-btn");
    if (!btn) return;
    syncButton();
    btn.addEventListener("click", () => set(!root.classList.contains("dark")));
  });
})();
