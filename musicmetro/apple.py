"""Apple Music developer tokens, for MusicKit on the page.

Apple Music plays in the page itself (MusicKit JS): Apple's web API can't see
what's playing on your other devices. All the server does for it is sign the
developer token MusicKit needs, with the MusicKit private key (.p8) from your
Apple Developer account. The key stays on the server; the token it signs is
handed to the page and expires on its own.
"""
from __future__ import annotations

import base64
import json
import os
import threading
import time

TOKEN_LIFE = 7 * 24 * 3600   # seconds a developer token lasts (Apple allows up to six months)
TOKEN_RENEW = 24 * 3600      # sign a new one this long before the old one runs out


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


class AppleMusic:
    def __init__(self, team_id: str, key_id: str, key_path: str) -> None:
        self.team_id = team_id.strip()
        self.key_id = key_id.strip()
        self.key_path = key_path
        self._key = None
        self._token = None   # (token, expires at)
        self._lock = threading.Lock()

    @property
    def configured(self) -> bool:
        return bool(self.team_id and self.key_id and self.key_path and os.path.exists(self.key_path))

    def _private_key(self):
        if self._key is None:
            from cryptography.hazmat.primitives.serialization import load_pem_private_key
            with open(self.key_path, "rb") as fh:
                self._key = load_pem_private_key(fh.read(), password=None)
        return self._key

    def developer_token(self) -> tuple[str, float]:
        """A signed developer token (ES256 JWT) and when it expires (epoch
        seconds). Kept until a day before it runs out."""
        with self._lock:
            now = time.time()
            if self._token and self._token[1] - now > TOKEN_RENEW:
                return self._token
            from cryptography.hazmat.primitives import hashes
            from cryptography.hazmat.primitives.asymmetric import ec
            from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

            header = {"alg": "ES256", "kid": self.key_id, "typ": "JWT"}
            iat = int(now) - 60   # a little slack for clocks that run behind
            exp = iat + TOKEN_LIFE
            claims = {"iss": self.team_id, "iat": iat, "exp": exp}
            signing = (_b64(json.dumps(header, separators=(",", ":")).encode())
                       + "." + _b64(json.dumps(claims, separators=(",", ":")).encode()))
            der = self._private_key().sign(signing.encode("ascii"), ec.ECDSA(hashes.SHA256()))
            r, s = decode_dss_signature(der)   # a JWT wants r and s side by side, not DER
            token = signing + "." + _b64(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
            self._token = (token, float(exp))
            return self._token
