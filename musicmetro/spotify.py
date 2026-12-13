"""Spotify Web API access with the Authorization Code + PKCE flow.

PKCE needs only the app's client ID (no client secret), which suits an app
that runs on your own machine. Tokens are kept in a local file so you stay
signed in across restarts.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import threading
import time
from urllib.parse import urlencode

import requests

AUTH_URL = "https://accounts.spotify.com/authorize"
TOKEN_URL = "https://accounts.spotify.com/api/token"
API = "https://api.spotify.com/v1"
PROFILE_TTL = 1800.0   # seconds before your name and picture are fetched again

SCOPES = " ".join([
    "user-read-currently-playing",
    "user-read-playback-state",
    "user-read-recently-played",
    "user-top-read",     # older favourites, shown on the map's bare track
    "user-modify-playback-state",   # clicking a song plays it
])


class SpotifyError(Exception):
    pass


def make_pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)[:96]
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


class SpotifyClient:
    def __init__(self, client_id: str, token_file: str) -> None:
        self.client_id = client_id
        self.token_file = token_file
        self._lock = threading.Lock()
        self._token = self._load()
        self._blocked_until = 0.0  # set when Spotify rate-limits us
        self.http = requests.Session()
        self._profile = None   # (your name and picture, fetched at)

    # ---------- token storage ----------

    def _load(self):
        try:
            with open(self.token_file, encoding="utf-8") as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return None

    def _save(self) -> None:
        if self._token is None:
            try:
                os.remove(self.token_file)
            except OSError:
                pass
            return
        tmp = self.token_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self._token, fh)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.token_file)

    @property
    def authed(self) -> bool:
        return self._token is not None

    def logout(self) -> None:
        with self._lock:
            self._token = None
            self._profile = None
            self._save()

    def profile(self) -> dict | None:
        """Your Spotify name and profile picture (kept PROFILE_TTL), or None.
        The picture is the smallest one at least 64px wide, else the largest."""
        if not self.authed:
            return None
        now = time.time()
        if self._profile and now - self._profile[1] < PROFILE_TTL:
            return self._profile[0]
        try:
            data = self.get("/me")
        except SpotifyError:
            data = None
        if not data:
            return self._profile[0] if self._profile else None   # the last we had, a while longer
        images = sorted(data.get("images") or [], key=lambda i: i.get("width") or 0)
        image = next((i.get("url") for i in images if (i.get("width") or 0) >= 64), None)
        if not image and images:
            image = images[-1].get("url")
        me = {"name": data.get("display_name") or data.get("id") or "", "image": image}
        self._profile = (me, now)
        return me

    # ---------- OAuth ----------

    def authorize_url(self, state: str, challenge: str, redirect_uri: str) -> str:
        return AUTH_URL + "?" + urlencode({
            "client_id": self.client_id,
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "code_challenge_method": "S256",
            "code_challenge": challenge,
            "scope": SCOPES,
            "state": state,
        })

    def _store(self, payload: dict) -> None:
        token = {
            "access_token": payload["access_token"],
            "expires_at": time.time() + int(payload.get("expires_in", 3600)) - 60,
            "refresh_token": payload.get("refresh_token")
                             or (self._token or {}).get("refresh_token"),
            "scope": payload.get("scope", ""),
        }
        self._token = token
        self._save()

    def exchange_code(self, code: str, verifier: str, redirect_uri: str) -> None:
        """redirect_uri must be the one the sign-in started with."""
        resp = self.http.post(TOKEN_URL, data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "client_id": self.client_id,
            "code_verifier": verifier,
        }, timeout=15)
        if resp.status_code != 200:
            raise SpotifyError(f"Token exchange failed ({resp.status_code}): {resp.text[:200]}")
        with self._lock:
            self._store(resp.json())

    def _refresh(self) -> None:
        refresh_token = (self._token or {}).get("refresh_token")
        if not refresh_token:
            self._token = None
            self._save()
            raise SpotifyError("Signed out: no refresh token")
        resp = self.http.post(TOKEN_URL, data={
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
            "client_id": self.client_id,
        }, timeout=15)
        if resp.status_code != 200:
            if resp.status_code in (400, 401):
                self._token = None
                self._save()
            raise SpotifyError(f"Token refresh failed ({resp.status_code})")
        self._store(resp.json())

    def _access_token(self) -> str:
        with self._lock:
            if self._token is None:
                raise SpotifyError("Not signed in")
            if time.time() >= self._token["expires_at"]:
                self._refresh()
            return self._token["access_token"]

    # ---------- API ----------

    def play(self, uri: str, contexts: list = (), then: list = (), device_id: str | None = None) -> None:
        """Start playing a track or episode now, inside something Spotify can
        carry on from, so a queue follows it: the first of `contexts` (playlist
        or album URIs containing it) that works, starting at the song; failing
        those (the song isn't in them any more, say), the song and then the
        URIs in `then`. `device_id`: the device to play on (else the active
        one, or the first Spotify knows about)."""
        params = {"device_id": device_id} if device_id else None
        for ctx in dict.fromkeys(c for c in contexts if c):
            try:
                self._control("PUT", "/me/player/play", body={"context_uri": ctx, "offset": {"uri": uri}}, params=params)
                return
            except PlaybackError as exc:
                if exc.reason in ("premium", "scope", "no_device"):
                    raise   # no use trying another context
        rest = [u for u in dict.fromkeys(then) if u and u != uri][:50]
        self._control("PUT", "/me/player/play", body={"uris": [uri] + rest}, params=params)

    def device(self) -> str | None:
        """The device to play on: the active one, else the first Spotify
        knows about that takes commands (an open app, say). None if there's none."""
        try:
            devices = (self.get("/me/player/devices") or {}).get("devices") or []
        except SpotifyError:
            return None
        usable = [d for d in devices if not d.get("is_restricted") and d.get("id")]
        usable.sort(key=lambda d: not d.get("is_active"))
        return usable[0]["id"] if usable else None

    def play_list(self, uris: list, position_ms: int = 0) -> None:
        """Play these tracks in this order from the first, at position_ms into
        it (how the queue is reordered: Spotify can't reorder its queue)."""
        uris = [u for u in uris if u][:100]
        if uris:
            self._control("PUT", "/me/player/play", body={"uris": uris, "position_ms": max(0, int(position_ms))})

    def pause(self) -> None:
        """Pause playback."""
        self._control("PUT", "/me/player/pause")

    def resume(self) -> None:
        """Carry on playing where playback was paused."""
        self._control("PUT", "/me/player/play")

    def seek(self, position_ms: int) -> None:
        """Move playback to a point in the current song."""
        self._control("PUT", "/me/player/seek", params={"position_ms": max(0, int(position_ms))})

    def add_to_queue(self, uri: str) -> None:
        """Put a track or episode at the end of your queue."""
        self._control("POST", "/me/player/queue", params={"uri": uri})

    @staticmethod
    def _why(resp) -> tuple[str, str]:
        """Spotify's reason and message for a refused command ("" if it gave none)."""
        try:
            err = resp.json().get("error") or {}
        except ValueError:
            return "", ""
        if not isinstance(err, dict):
            return "", str(err)
        return str(err.get("reason") or ""), str(err.get("message") or "")

    def _no_device(self, resp) -> bool:
        """A 404 that means no device is active (not that a playlist or song
        in the command wasn't found)."""
        if resp.status_code != 404:
            return False
        reason, message = self._why(resp)
        return reason == "NO_ACTIVE_DEVICE" or "device" in message.lower() or not (reason or message)

    def _control(self, method: str, path: str, body: dict | None = None, params: dict | None = None) -> None:
        """A playback command. With no active device, use the first one Spotify
        knows about (an open app, say) and try again; if it's still asleep,
        wake it (hand playback over to it) and try once more. Raises PlaybackError."""
        resp = self._send(method, path, body, params)
        if self._no_device(resp):
            device = (params or {}).get("device_id") or self.device()
            if not device:
                raise PlaybackError("no_device", "Open Spotify on a phone or computer, then try again.")
            there = dict(params or {}, device_id=device)
            resp = self._send(method, path, body, there)
            if self._no_device(resp):
                self._send("PUT", "/me/player", {"device_ids": [device], "play": False})
                time.sleep(0.7)
                resp = self._send(method, path, body, there)
        if resp.status_code in (200, 202, 204):
            return
        reason, message = self._why(resp)
        if resp.status_code == 403 and "PREMIUM" in (reason + message).upper():
            raise PlaybackError("premium", "Controlling playback from here needs Spotify Premium.")
        if resp.status_code in (401, 403) and "scope" in (reason + message).lower():
            raise PlaybackError("scope", "Disconnect and connect Spotify again to let Music Metro control playback.")
        if self._no_device(resp):
            raise PlaybackError("no_device", "Open Spotify on a phone or computer, then try again.")
        if resp.status_code == 429:
            raise PlaybackError("busy", "Spotify is busy. Try again in a moment.")
        if resp.status_code == 403:
            raise PlaybackError("restricted", "Spotify won't allow that right now.")
        if resp.status_code == 404:
            raise PlaybackError("not_found", "Spotify couldn't find that.")
        raise PlaybackError("failed", f"Spotify said no ({resp.status_code}).")

    def _send(self, method: str, path: str, body: dict | None = None, params: dict | None = None):
        """Send a command. A passing problem (the network, a busy or failing
        server) is tried again, twice at most. Raises PlaybackError if Spotify
        can't be reached at all."""
        refreshed = False
        resp = None
        for attempt in range(3):
            try:
                resp = self.http.request(method, API + path, json=body, params=params, timeout=15,
                                         headers={"Authorization": f"Bearer {self._access_token()}"})
            except requests.RequestException:
                if attempt == 2:
                    raise PlaybackError("failed", "Couldn't reach Spotify. Try again.") from None
                time.sleep(0.4)
                continue
            if resp.status_code == 401 and not refreshed and "scope" not in resp.text.lower():
                refreshed = True
                with self._lock:
                    self._refresh()
                continue
            if attempt < 2 and resp.status_code in (500, 502, 503, 504):
                time.sleep(0.5)
                continue
            if attempt < 2 and resp.status_code == 429:
                try:
                    wait = float(resp.headers.get("Retry-After", "1"))
                except ValueError:
                    wait = 1.0
                if wait <= 2:
                    time.sleep(wait)
                    continue
            return resp
        return resp

    def get(self, path: str, params: dict | None = None):
        """GET an API path. Returns parsed JSON, or None for 204 / rate limiting."""
        if time.time() < self._blocked_until:
            return None
        for attempt in range(2):
            resp = self.http.get(API + path, params=params, timeout=15,
                                 headers={"Authorization": f"Bearer {self._access_token()}"})
            if resp.status_code == 401 and attempt == 0:
                with self._lock:
                    self._refresh()
                continue
            break
        if resp.status_code == 204 or not resp.content:
            return None
        if resp.status_code == 429:
            self._blocked_until = time.time() + int(resp.headers.get("Retry-After", "5"))
            return None
        if resp.status_code >= 400:
            raise SpotifyError(f"GET {path} failed ({resp.status_code}): {resp.text[:200]}")
        return resp.json()


class PlaybackError(SpotifyError):
    """Spotify wouldn't start playback; `reason` says why, for the page to explain."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def normalize_item(item: dict | None) -> dict | None:
    """A track or podcast episode, reduced to what the map and card use."""
    if not item:
        return None
    kind = item.get("type", "track")
    album_uri = album_url = None
    artist_urls: list = []
    if kind == "episode":
        show = item.get("show") or {}
        album_url = (show.get("external_urls") or {}).get("spotify")
        artist_urls = [album_url]
        artists = [show.get("name") or "Podcast"]
        album = show.get("name") or ""
        images = item.get("images") or show.get("images") or []
    else:
        artists = [a.get("name") for a in item.get("artists") or [] if a.get("name")] or ["Unknown artist"]
        album = (item.get("album") or {}).get("name", "")
        album_uri = (item.get("album") or {}).get("uri")
        album_url = ((item.get("album") or {}).get("external_urls") or {}).get("spotify")
        artist_urls = [(a.get("external_urls") or {}).get("spotify") for a in item.get("artists") or [] if a.get("name")]
        images = (item.get("album") or {}).get("images") or []
    image = None
    if images:
        # smallest image that is still at least 64px, else the first one
        ok = [im for im in images if (im.get("width") or 0) >= 64]
        image = (min(ok, key=lambda im: im.get("width") or 0) if ok else images[0]).get("url")
    tid = item.get("id") or item.get("uri") or f"{item.get('name')}|{artists[0]}"
    return {
        "id": tid,
        "name": item.get("name") or "Untitled",
        "artists": artists,
        "artist": artists[0],
        "album": album,
        "image": image,
        "duration_ms": item.get("duration_ms") or 0,
        "uri": item.get("uri"),
        "url": (item.get("external_urls") or {}).get("spotify"),
        "album_uri": album_uri if kind != "episode" else None,
        "album_url": album_url,       # the album's (or show's) Spotify page
        "artist_urls": artist_urls,   # each artist's Spotify page, in order
        # Spotify may play another version of a song you picked (relinking)
        "linked_from": (item.get("linked_from") or {}).get("id"),
        "kind": kind,
    }
