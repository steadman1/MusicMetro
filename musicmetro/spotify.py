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

SCOPES = " ".join([
    "user-read-currently-playing",
    "user-read-playback-state",
    "user-read-recently-played",
    "user-top-read",     # older favourites, shown on the map's bare track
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
            self._save()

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


def normalize_item(item: dict | None) -> dict | None:
    """A track or podcast episode, reduced to what the map and card use."""
    if not item:
        return None
    kind = item.get("type", "track")
    if kind == "episode":
        show = item.get("show") or {}
        artists = [show.get("name") or "Podcast"]
        album = show.get("name") or ""
        images = item.get("images") or show.get("images") or []
    else:
        artists = [a.get("name") for a in item.get("artists") or [] if a.get("name")] or ["Unknown artist"]
        album = (item.get("album") or {}).get("name", "")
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
        "kind": kind,
    }
