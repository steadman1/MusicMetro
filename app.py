"""Music Metro: your Spotify or Apple Music listening, drawn as a live metro map.

Run:  python app.py   then open http://127.0.0.1:5000
"""
from __future__ import annotations

import json
import os
import secrets
import time
from urllib.parse import urlsplit

from flask import Flask, jsonify, redirect, request, send_from_directory, session

from musicmetro.apple import AppleMusic
from musicmetro.layout import SETTING_RANGES, settings, update_settings
from musicmetro.listening import Listening
from musicmetro.scenery import scenery
from musicmetro.spotify import PlaybackError, SpotifyClient, SpotifyError, make_pkce_pair

ROOT = os.path.dirname(os.path.abspath(__file__))


def load_env(path: str) -> None:
    """Minimal .env reader: KEY=value lines; real environment variables win."""
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env(os.path.join(ROOT, ".env"))

CLIENT_ID = os.environ.get("SPOTIFY_CLIENT_ID", "")
# Every callback URL the app can sign in through, each also registered in the
# Spotify app. Sign-in uses the one on the host the page was opened on.
REDIRECT_URIS = [u.strip() for u in (
    os.environ.get("SPOTIFY_REDIRECT_URIS")
    or os.environ.get("SPOTIFY_REDIRECT_URI")
    or "http://127.0.0.1:5000/callback"
).split(",") if u.strip()]
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "5000"))

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.secret_key = os.environ.get("FLASK_SECRET_KEY") or secrets.token_hex(32)

client = SpotifyClient(CLIENT_ID, os.path.join(ROOT, ".spotify_token.json"))
listening = Listening(client)

# Map settings changed from the side bar, kept across restarts (not in git)
SETTINGS_PATH = os.path.join(ROOT, ".musicmetro_settings.json")


def load_settings() -> None:
    try:
        with open(SETTINGS_PATH, encoding="utf-8") as f:
            saved = json.load(f)
        update_settings({k: v for k, v in saved.items()
                         if k in SETTING_RANGES and isinstance(v, (int, float)) and not isinstance(v, bool)})
    except (OSError, ValueError, AttributeError):
        pass


def save_settings() -> None:
    tmp = SETTINGS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(settings(), f)
    os.replace(tmp, SETTINGS_PATH)


load_settings()
_settings_changed = 0.0   # when the map was last made afresh from the side bar
# Apple Music: a MusicKit key from your Apple Developer account (the .p8 file)
apple = AppleMusic(
    os.environ.get("APPLE_TEAM_ID", ""),
    os.environ.get("APPLE_KEY_ID", ""),
    os.path.join(ROOT, os.environ.get("APPLE_PRIVATE_KEY_PATH", "")) if os.environ.get("APPLE_PRIVATE_KEY_PATH") else "",
)


def redirect_uri_for(host: str, secure: bool = False) -> str:
    """The callback URL on this host (host as the browser sent it): a listed
    one, else, over https (a tunnel or your own domain), this host's own
    /callback, so sign-in never sends you off to another address (Spotify
    only accepts it once it's registered in your Spotify app). Plain http on
    an unlisted host falls back to the first listed callback: Spotify takes
    http only on loopback addresses."""
    host = (host or "").lower()
    for uri in REDIRECT_URIS:
        if urlsplit(uri).netloc.lower() == host:
            return uri
    if secure and host:
        return f"https://{host}/callback"
    return REDIRECT_URIS[0]


def request_is_https() -> bool:
    """https as the browser sees it (behind a tunnel, from X-Forwarded-Proto)."""
    proto = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower()
    return request.scheme == "https" or proto == "https"


@app.after_request
def no_stale_pages(resp):
    """Have the browser check for a newer page, script or stylesheet every
    time, so changes show up on a plain reload."""
    if request.path in ("/", "/connect") or request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/")
def index():
    return send_from_directory(os.path.join(ROOT, "static"), "index.html")


@app.get("/connect")
def connect():
    """Pick a music service: Spotify or Apple Music."""
    return send_from_directory(os.path.join(ROOT, "static"), "connect.html")


@app.get("/api/services")
def api_services():
    """Which services this server is set up for, and whether Spotify is
    connected (Apple Music is connected per browser, so the page knows)."""
    me = client.profile() if client.authed else None
    return jsonify(
        spotify={"configured": bool(CLIENT_ID), "connected": client.authed, "name": (me or {}).get("name") or ""},
        apple={"configured": apple.configured},
    )


@app.post("/api/settings")
def api_settings():
    """Change the map's settings (from the side bar): any of those in
    layout.SETTING_RANGES, or {"reset": true} for all of them as they start.
    Every map is made afresh with them (or, for the drawing settings, redrawn)."""
    global _settings_changed
    body = request.get_json(silent=True) or {}
    values = {}
    if body.get("reset") is True:   # every setting back to how it starts
        body = {k: v[2] for k, v in SETTING_RANGES.items()}
    for name, (lo, hi, _) in SETTING_RANGES.items():
        if name not in body:
            continue
        v = body[name]
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return jsonify(ok=False, error=f"{name} must be a number from {lo:g} to {hi:g}"), 400
        values[name] = v
    if not values:
        return jsonify(ok=False, error="Nothing to change."), 400
    if time.time() - _settings_changed < 1.0:
        return jsonify(ok=False, error="One change a second, please.", settings=settings()), 429
    _settings_changed = time.time()
    before = settings()
    listening.set_settings(values)
    if settings() != before:
        try:
            save_settings()
        except OSError:
            pass   # still changed until the next restart
    return jsonify(ok=True, settings=settings())


@app.get("/api/scenery")
def api_scenery():
    """A made-up MetroKit map for the Connect music page's edges: w and h are
    the window in cells, keep the boxes (in cells) to leave clear, as
    x0,y0,x1,y1;x0,y0,x1,y1."""
    def num(name, lo, hi, default):
        try:
            return min(hi, max(lo, float(request.args.get(name, default))))
        except ValueError:
            return default
    keep = []
    for part in request.args.get("keep", "").split(";")[:4]:
        try:
            box = [float(v) for v in part.split(",")]
        except ValueError:
            continue
        if len(box) == 4 and all(abs(v) < 1000 for v in box):
            keep.append(tuple(box))
    out = scenery(num("w", 4, 120, 12), num("h", 4, 120, 20), keep)
    res = jsonify(out)
    res.headers["Cache-Control"] = "no-store"
    return res


@app.get("/login")
def login():
    if not CLIENT_ID:
        return ("Set SPOTIFY_CLIENT_ID in .env (see .env.example) and restart.", 500)
    redirect_uri = redirect_uri_for(request.host, request_is_https())
    if urlsplit(redirect_uri).netloc.lower() != request.host.lower():
        # Sign-in must start on the callback's host so the session cookie
        # holding the PKCE verifier is there when Spotify sends you back.
        return redirect(redirect_uri.rsplit("/", 1)[0] + "/login")
    verifier, challenge = make_pkce_pair()
    state = secrets.token_urlsafe(16)
    session["pkce_verifier"] = verifier
    session["oauth_state"] = state
    session["redirect_uri"] = redirect_uri
    return redirect(client.authorize_url(state, challenge, redirect_uri))


@app.get("/callback")
def callback():
    if request.args.get("error"):
        return redirect("/?auth_error=" + request.args["error"])
    state = request.args.get("state")
    if not state or state != session.pop("oauth_state", None):
        return redirect("/?auth_error=state_mismatch")
    verifier = session.pop("pkce_verifier", None)
    redirect_uri = session.pop("redirect_uri", None) or redirect_uri_for(request.host, request_is_https())
    try:
        client.exchange_code(request.args.get("code", ""), verifier or "", redirect_uri)
    except SpotifyError:
        return redirect("/?auth_error=token_exchange_failed")
    return redirect("/")


@app.post("/logout")
def logout():
    client.logout()
    return jsonify(ok=True)


@app.post("/api/play")
def api_play():
    """Play a song now (it was clicked on the map or card). JSON only, so
    another site can't trigger it from your browser without a CORS preflight."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True) or {}
    uri, track_id = body.get("uri") or "", body.get("id") or ""
    demo = bool(body.get("demo"))
    if not demo and not (uri.startswith("spotify:track:") or uri.startswith("spotify:episode:")):
        return jsonify(ok=False, error="That song can't be played from here."), 400
    try:
        listening.play(uri, track_id, demo)
    except PlaybackError as exc:
        return jsonify(ok=False, reason=exc.reason, error=str(exc)), 409
    except SpotifyError as exc:
        return jsonify(ok=False, reason="failed", error=str(exc)), 502
    return jsonify(ok=True)


@app.post("/api/seek")
def api_seek():
    """Move playback in the current song (the progress bar's car was dragged)."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True) or {}
    try:
        position = int(body.get("position_ms"))
    except (TypeError, ValueError):
        return jsonify(ok=False, error="Say where to go."), 400
    try:
        listening.seek(position, bool(body.get("demo")))
    except PlaybackError as exc:
        return jsonify(ok=False, reason=exc.reason, error=str(exc)), 409
    except SpotifyError as exc:
        return jsonify(ok=False, reason="failed", error=str(exc)), 502
    return jsonify(ok=True)


@app.post("/api/resume")
def api_resume():
    """Carry on playing where Spotify was paused (the Play button). JSON only, as /api/play."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True) or {}
    try:
        listening.resume(bool(body.get("demo")))
    except PlaybackError as exc:
        return jsonify(ok=False, reason=exc.reason, error=str(exc)), 409
    return jsonify(ok=True)


@app.post("/api/queue/order")
def api_queue_order():
    """Put the queue in a new order (dragged in the queue sheet). JSON only, as /api/play."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True) or {}
    ids = body.get("ids")
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids) or len(ids) > 50:
        return jsonify(ok=False, error="Send the queue's song ids in their new order."), 400
    try:
        listening.reorder(ids, bool(body.get("demo")))
    except PlaybackError as exc:
        return jsonify(ok=False, reason=exc.reason, error=str(exc)), 409
    return jsonify(ok=True)


@app.post("/api/queue")
def api_queue():
    """Add a song to the end of your Spotify queue (JSON only, as /api/play)."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True) or {}
    uri, track_id, demo = body.get("uri") or "", body.get("id") or "", bool(body.get("demo"))
    if not demo and not (uri.startswith("spotify:track:") or uri.startswith("spotify:episode:")):
        return jsonify(ok=False, error="That song can't be queued from here."), 400
    try:
        listening.enqueue(uri, track_id, demo)
    except PlaybackError as exc:
        return jsonify(ok=False, reason=exc.reason, error=str(exc)), 409
    except SpotifyError as exc:
        return jsonify(ok=False, reason="failed", error=str(exc)), 502
    return jsonify(ok=True)


@app.get("/api/state")
def api_state():
    snap = listening.snapshot(force_demo=request.args.get("demo") == "1")
    snap["authed"] = client.authed
    snap["configured"] = bool(CLIENT_ID)
    snap["me"] = client.profile() if snap["mode"] == "spotify" else None   # name and picture
    return jsonify(_finish(snap, request.args.get("have")))


def _finish(snap: dict, have: str | None) -> dict:
    snap["apple"] = apple.configured
    snap["settings"] = settings()
    snap["settings_default"] = {k: v[2] for k, v in SETTING_RANGES.items()}
    # the map only changes when stations do; skip it if the page already has it
    if have and have == snap["layout"]["version"]:
        snap["layout"] = {"version": snap["layout"]["version"], "unchanged": True}
    return snap


@app.get("/api/apple/token")
def api_apple_token():
    """The developer token MusicKit needs on the page (signed here, so the
    private key never leaves the server)."""
    if not apple.configured:
        return jsonify(ok=False, error="Apple Music isn't set up on this server."), 404
    try:
        token, expires = apple.developer_token()
    except (OSError, ValueError) as exc:
        return jsonify(ok=False, error=f"Couldn't sign an Apple Music token: {exc}"), 500
    resp = jsonify(ok=True, token=token, expires=expires)
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/api/apple/state")
def api_apple_state():
    """The map for a page playing Apple Music: the page says what its player
    has (song, place, queue, history) and gets the map back. JSON only."""
    if not request.is_json:
        return jsonify(ok=False, error="Send JSON."), 415
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(ok=False, error="Send the player's state."), 400
    snap = listening.snapshot_apple(str(body.get("page") or ""), body)
    snap["authed"] = client.authed
    snap["configured"] = bool(CLIENT_ID)
    snap["me"] = None
    return jsonify(_finish(snap, body.get("have")))


if __name__ == "__main__":
    print(f"Music Metro running at http://{HOST}:{PORT}")
    print("Spotify callbacks: " + ", ".join(REDIRECT_URIS))
    print("Apple Music: " + ("ready" if apple.configured else "not set up (see .env.example)"))
    app.run(host=HOST, port=PORT, debug=os.environ.get("FLASK_DEBUG") == "1")
