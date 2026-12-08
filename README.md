# Music Metro

Your Spotify listening, drawn as a live metro map.

Each session starts from a **random metro network** built in clusters, one per artist you're listening to. Your listening runs through it as a single trail: **every song is an edge**, a stretch of track from the station where the song before it ended to the next one. [MetroKit](https://github.com/steadman1/MetroKit.py), the metro-map layout engine this project is built on, routes the track and draws the stations.

A single **car**, the mockup's pointed tag, rides the edge of the song that's playing, reaching the next station as the song ends. The rest of the network carries songs you played a while ago, one per edge, picked at random.

A **Now Playing** card spans the bottom of the page: the current song and its code, a progress bar with a train car gliding along it, what's arriving next from your queue, and an "Arr" countdown that blinks for the last 5 seconds and says **Arrived** for 10 seconds once the next song starts. Text too long for the card slides across and back.

## How the map works

| Metro | Music |
| --- | --- |
| Cluster | An artist: a few short lines in the artist's colour, laid out at random when the artist first turns up, and joined to a nearby cluster. Up to eight artists get their own; after that a new artist joins the cluster of the artist whose name is alphabetically closest |
| Edge on your trail | A song: one of your last 22 plays, the one playing now, or one of the next 5 in your queue. Each runs on track in its artist's colour, from the station where the previous song ended |
| Any other edge | An older song: from your plays before those 22, or from your long- and medium-term top tracks (in the demo, invented older albums). Assigned at random, the edge's own artist first |
| Code (e.g. `V3`) | The artist's initial and that artist's song number on your trail, in listening order |
| The car | Sets off along the now-playing song's edge as it starts and reaches the next station as it ends |

The trail keeps to existing track where it can and lays new track where it must, heading for the song's artist's cluster, keeping its heading where it can and steering clear of other lines. Where it's boxed in, it may cross another line (without a station), squeeze an extra line into a station, or ride a little bare track to somewhere with room. A song keeps its edge while it's in the window, so the map only changes where songs arrive or leave; track laid for songs that have left is taken up again. If you play a song again, its old edge goes back to being bare track and it gets a new one at the end of the trail.

### Things to try

- **Hover** any edge for its song card: the song, its artist and album, and when you played it, or where it is in your queue.
- **Click** an edge to open its song in Spotify.
- **Zoom** with the scroll wheel, a trackpad pinch or two fingers on a touch screen. The view follows the train: the last few songs, the current one and the queue.
- **Move around** by dragging the map (hold the mouse button, or one finger).
- **Fit map** (top right, once you've moved) or a double-click brings the view back to the train.

Edges, stations, the car and the Now Playing card follow the Figma mockup's measurements at 100% zoom: 28px lines, stations 57px across with a 9px ring, and a card 246px tall (scaled down below 686px wide).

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
| `user-read-recently-played` | Your last 50 plays: your trail, and older songs for the rest of the map |
| `user-top-read` | Your long- and medium-term top tracks, for the rest of the map |

If you signed in before `user-top-read` was added, press **Disconnect** and connect again to grant it; until then the bare track only gets songs from your last 50 plays.

Your access token is stored on your machine in `.spotify_token.json` (ignored by git) so you stay signed in across restarts. **Disconnect** deletes it.

## Project layout

```
app.py                  Flask server: OAuth routes and /api/state
musicmetro/
  spotify.py            PKCE sign-in, token refresh, Web API calls
  listening.py          Builds the window of songs (history + now + queue) and the page state
  layout.py             The random network, the song trail through it, and MetroKit
  demo.py               The invented demo session
metrokit/               MetroKit layout engine (vendored, see below)
static/                 The page: map renderer, the car and the Now Playing card
```

The server polls Spotify (the queue and recent plays are cached for a few seconds, top tracks for an hour) and returns the map as data: an SVG path per edge, the song on it, and an outline per station. The page draws that, moves the car along the now-playing song's edge, and fades between maps when edges change.

### MetroKit

`metrokit/` is a copy of `Classes/` from [steadman1/MetroKit.py](https://github.com/steadman1/MetroKit.py) at commit `c3f280f`, including changes not yet committed there (lane-based rendering in `Renderer.py`, 8-direction routing in `MagnetismPathfinder.py`). Music Metro doesn't edit its files. It subclasses two classes and sets some drawing constants (thicker lines, bigger stations):

- `MetroCoordinator` routes the lines; Music Metro subclasses it to replace k-means clustering with one two-station line per edge of its own network, and to skip joining up separate lines (the planner does that).
- `Renderer` assigns lanes and draws turns and stations; Music Metro subclasses it to return path data (both ways round, so the car can run either way) instead of writing an SVG file, to give lanes only to lines that actually share track, and to cap the lane-order search on big bundles.

## Ideas for later

- Friends' trains on the map (Spotify's Web API has no friend-activity endpoint, so this needs another data source).
- Genre-based colours (needs genre data from another API).
