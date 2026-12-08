"""Music Metro: your Spotify listening, drawn as a live metro map.

Run:  python app.py   then open http://127.0.0.1:5000
"""
from __future__ import annotations

import os
import secrets
from urllib.parse import urlsplit

from flask import Flask, jsonify, redirect, request, send_from_directory, session

from musicmetro.listening import Listening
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


def redirect_uri_for(host: str) -> str:
    """The callback URL on this host (host as the browser sent it), else the first one."""
    host = (host or "").lower()
    for uri in REDIRECT_URIS:
        if urlsplit(uri).netloc.lower() == host:
            return uri
    return REDIRECT_URIS[0]


@app.after_request
def no_stale_pages(resp):
    """Have the browser check for a newer page, script or stylesheet every
    time, so changes show up on a plain reload."""
    if request.path == "/" or request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/")
def index():
    return send_from_directory(os.path.join(ROOT, "static"), "index.html")


@app.get("/login")
def login():
    if not CLIENT_ID:
        return ("Set SPOTIFY_CLIENT_ID in .env (see .env.example) and restart.", 500)
    redirect_uri = redirect_uri_for(request.host)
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
    redirect_uri = session.pop("redirect_uri", None) or redirect_uri_for(request.host)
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
    # the map only changes when stations do; skip it if the page already has it
    if request.args.get("have") == snap["layout"]["version"]:
        snap["layout"] = {"version": snap["layout"]["version"], "unchanged": True}
    return jsonify(snap)


if __name__ == "__main__":
    print(f"Music Metro running at http://{HOST}:{PORT}")
    print("Spotify callbacks: " + ", ".join(REDIRECT_URIS))
    app.run(host=HOST, port=PORT, debug=os.environ.get("FLASK_DEBUG") == "1")
