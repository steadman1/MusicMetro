# Music Metro

Your Spotify listening, drawn as a live metro map.

Every song you play becomes a **station**. Songs by the same artist share a **line**, and the lines are routed, bundled and joined by [MetroKit](https://github.com/steadman1/MetroKit.py), the metro-map layout engine this project is built on. The map keeps moving: trains run every line, your own train rides the line of the song that's playing, and old stations fade out as new ones open.

A **Now Playing** card at the bottom of the page shows the current song, its station code, a progress bar with a train car moving along it, and what's arriving next from your queue.

## How the map works

| Metro | Music |
| --- | --- |
| Station | A song: one of your recent plays, the one playing now, or one queued up |
| Line | An artist. Once all eight lines are in use, a new artist joins the line whose artist name is alphabetically closest |
| Station code (e.g. `V3`) | Line letter (artist initial) and the station's number along that line |
| Interchange capsule | Where one line's track runs through another line's station |
| Your train (large, glowing) | Leaves the now-playing station when the song starts and reaches the next stop when it ends |
| Grey station | A queued song: a station that hasn't opened yet |
| Faded station | An older play. After 22 songs a station closes to make room for new ones |

Each line slot owns a straight corridor across the grid (horizontal, vertical or 45°). A new song is placed a few cells further along its line's corridor, so lines grow in the order you listened and cross each other like a real network. Stations keep their place while they're on the map, so only the parts that change are re-routed.

### Things to try

- **Hover** a station for the song, its status and transfers; **click** it to open the song in Spotify.
- **Click a line** in the legend to highlight it on the map.
- **Click the circle** at the end of a legend line to change that line's colour (saved in your browser).

## Setup

You need Python 3.10+ and a Spotify account.

1. **Create a Spotify app** at the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) (or use an existing one). In its settings:
   - add the Redirect URI `http://127.0.0.1:5000/callback`
   - tick **Web API**
   - if you'll sign in with a Spotify account other than the one that owns the app, add it under **User Management** (required while the app is in development mode).

2. **Install:**

   ```bash
   git clone https://github.com/steadman1/MusicMetro.git
   cd MusicMetro
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```

3. **Configure:** copy `.env.example` to `.env` and set your app's client ID.

   ```bash
   cp .env.example .env
   ```

   Music Metro signs in with the Authorization Code flow with PKCE, so it only needs the **client ID**: no client secret.

4. **Run:**

   ```bash
   python app.py
   ```

   Open <http://127.0.0.1:5000> and press **Connect Spotify**. Use `127.0.0.1`, not `localhost`: Spotify only accepts the redirect on the exact address you registered.

### Reaching it from another address

To open Music Metro through a tunnel or your own domain as well (say `https://music.example.com`), list every callback URL in `.env`, separated by commas, and register each one as a Redirect URI in your Spotify app:

```
SPOTIFY_REDIRECT_URIS=http://127.0.0.1:5000/callback,https://music.example.com/callback
```

Sign-in uses the callback on the address you opened the page on; on any other address it sends you to the first one. The proxy must pass the original `Host` header through (Cloudflare Tunnel does unless you set `httpHostHeader`). Spotify accepts `http` only for loopback addresses like `127.0.0.1`, so other callbacks must use `https`.

Anyone who can open that address sees your listening and can press **Disconnect**, so keep it somewhere only you use.

Until you connect, the page runs a **demo**: an endless invented playlist with short songs, so you can watch the map change. Add `?demo=1` to the URL to see the demo while signed in.

### Troubleshooting

- **Port 5000 is in use (macOS):** the AirPlay Receiver listens on port 5000. Turn it off in System Settings → General → AirDrop & Handoff, or run on another port (`PORT=5001 python app.py`) and register `http://127.0.0.1:5001/callback` as the Redirect URI and in `.env`.
- **Sign-in fails with `INVALID_CLIENT` or a redirect error:** the Redirect URI in your Spotify app must match the callback in `SPOTIFY_REDIRECT_URIS` character for character.
- **403 errors after signing in:** in development mode, an account that doesn't own the app must be listed under the app's User Management.

## Spotify scopes

| Scope | Used for |
| --- | --- |
| `user-read-currently-playing` | The song playing now, and its progress |
| `user-read-playback-state` | Your queue (Next Up) |
| `user-read-recently-played` | Your last 50 plays, which become the map |

Your access token is stored on your machine in `.spotify_token.json` (ignored by git) so you stay signed in across restarts. **Disconnect** deletes it.

## Project layout

```
app.py                  Flask server: OAuth routes and /api/state
musicmetro/
  spotify.py            PKCE sign-in, token refresh, Web API calls
  listening.py          Builds the window of songs (history + now + queue) and the page state
  layout.py             Groups songs into artist lines, places stations, runs MetroKit
  demo.py               The invented demo session
metrokit/               MetroKit layout engine (vendored, see below)
static/                 The page: map renderer, trains, legend and Now Playing card
```

The server polls Spotify (the queue and recent plays are cached for a few seconds) and returns the map as data: an SVG path per line and an outline per station, already lane-offset and bevelled by MetroKit. The page draws that, animates trains along the paths, and fades between maps when stations change.

### MetroKit

`metrokit/` is a copy of `Classes/` from [steadman1/MetroKit.py](https://github.com/steadman1/MetroKit.py) at commit `c3f280f`, including changes not yet committed there (lane-based rendering in `Renderer.py`, 8-direction routing in `MagnetismPathfinder.py`). Music Metro uses it unmodified:

- `MetroCoordinator` routes the lines; Music Metro subclasses it to replace k-means clustering with artist groups.
- `Renderer` assigns lanes and draws turns and interchange capsules; Music Metro subclasses it to return path data instead of writing an SVG file.

## Ideas for later

- Friends' trains on the map (Spotify's Web API has no friend-activity endpoint, so this needs another data source).
- Genre-based lines and colours (needs genre data from another API).
- Mixing listening order with some randomness when connecting stations, so lines are less linear.
