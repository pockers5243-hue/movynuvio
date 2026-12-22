# Movy (movy.sc) scraper for Nuvio

Adds [movy.sc](https://www.movy.sc/) as a stream source to Nuvio (the "bring
your own sources" media app), as a local scraper plugin in the
[All-in-One-Nuvio](https://github.com/NuvioPlugin/All-in-One-Nuvio) plugin
repository format.

- **Movies and TV shows**, up to 4K, with embedded subtitle tracks (up to 6
  languages)
- Multi-server support (Miami, Boise, Seattle, Atlanta, Phoenix, Portland, ...)
- Self-healing playback: stale playlist signatures are re-signed automatically
- Clean, readable provider code (no obfuscation), GPL-3.0 like the parent repo

## Why a relay is needed

While reverse-engineering the site, three protection layers turned up:

| Layer | Effect on Nuvio |
|---|---|
| `api.wecollege.net` rejects non-browser TLS fingerprints (`403 {"error":"forbidden"}`) | Nuvio's OkHttp stack is blocked, so it cannot call the API itself |
| Seeds are bound to the egress IP that requested them (`401 STREAMCRYPTO_SEED_INVALID`) | Seed and sources calls must come from the same IP |
| `.m3u8` playlists are signed for the IP that fetched the sources | Playing on a device with a different IP fails with 403 |

`movy-relay.py` (included) solves all three: it talks to the API with
curl_cffi's Chrome TLS impersonation over one pinned session, and it proxies
HLS playlists so the signature always matches. Segments themselves stream
directly from the CDN to your device - no video bytes flow through the relay.

**Self-healing playback.** The provider tags every proxied playlist URL with a
`ctx` token describing the content. If a playlist fetch ever returns 403 (the
device waited too long, or your network rotates egress IPs - mobile data,
CGNAT, some cloud sandboxes), the relay silently re-runs the whole
seed -> sources -> decrypt -> fetch chain in one same-connection burst and
serves the freshly signed playlist. Verified against a rotating-IP network,
including a forced-stale-signature test.

Everything here was verified end-to-end: API calls, payload decryption
(base64 + custom keystream, "mvm1" magic), playlist rewriting, self-heal,
and direct segment fetches with the `Referer: https://www.vidy.st/` header the
CDN needs.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Nuvio repository manifest (registers the scraper) |
| `providers/movy.js` | The Nuvio scraper plugin |
| `movy-relay.py` | Companion relay (run on a machine on your network) |

## Setup

### 1. Publish this folder as a GitHub repository

This folder is a complete, standalone Nuvio repository. Create a new GitHub
repo (public) - e.g. `movy-nuvio` - and push **the contents of this folder**
to its `main` branch (web UI: *uploading an existing file* works fine; keep
the `providers/movy.js` path intact).

If you prefer, you can instead fork
[`NuvioPlugin/All-in-One-Nuvio`](https://github.com/NuvioPlugin/All-in-One-Nuvio),
copy `providers/movy.js` into its `providers/` folder, and merge the scraper
entry from `manifest.json` into the fork's own `manifest.json` `scrapers`
array:

```json
{
  "id": "movy",
  "name": "Movy",
  "description": "Movy.sc movies & TV up to 4K with subtitles (requires movy-relay.py - see settings)",
  "version": "1.1.0",
  "author": "you",
  "supportedTypes": ["movie", "tv"],
  "filename": "providers/movy.js",
  "enabled": true,
  "hasSettings": true,
  "formats": ["m3u8", "mp4", "mkv"],
  "logo": "https://www.google.com/s2/favicons?domain=movy.sc&sz=128",
  "contentLanguage": ["en"]
}
```

Commit and push.

### 2. Add the repository in Nuvio

Nuvio -> **Settings -> Local Scrapers -> Add repository URL**:

```
https://raw.githubusercontent.com/<your-username>/movy-nuvio/refs/heads/main/manifest.json
```

(for the fork route: `.../<your-username>/All-in-One-Nuvio/refs/heads/main/manifest.json`)

Refresh, then enable the **Movy** scraper. (The gear icon opens the settings
below.)

### 3. Run the relay

On any always-on machine on your network (PC, Mac, NAS, Raspberry Pi):

```bash
pip install curl_cffi
python movy-relay.py        # listens on port 8787
```

Find that machine's LAN IP (e.g. `192.168.1.10`) and make sure the port is
allowed through its firewall. Keep it on a trusted LAN - the relay is a
personal tool and will happily proxy any https URL it is given.

### 4. Point the scraper at the relay

Nuvio -> **Settings -> Local Scrapers -> Movy (gear icon)**:

- **Relay URL**: `http://192.168.1.10:8787` (your relay's address)
- **Proxy HLS playlists**: leave ON (recommended - playlists are signed for
  the relay's IP; segments still stream directly to the device)
- **Cities**: optionally trim the server list, e.g. `miami,boise,seattle`

Open any movie or show, and Movy streams appear in the source picker
(2160p/1080p/720p/480p plus an "Auto" master-playlist option).

## How it works

```
getStreams(tmdbId, type, season, episode)
  1. TMDB details via movy's open mirror db.wecollege.net/3
     (title, year, imdbId, totalSeasons - no API key needed)
  2. GET <relay>/seed?mediaId=<tmdbId>          (relay -> api.wecollege.net)
  3. GET <relay>/<city>/sources?...&seed=...    (encrypted payload)
  4. decrypt: base64url -> keystream(seed, tmdbId) -> XOR -> "mvm1" check
  5. map sources + subtitles to Nuvio streams:
     - playlist URLs -> <relay>/hls?u=<enc>&ctx=<self-heal context>
     - headers: Referer https://www.vidy.st/    (set by the provider)
  6. on playback, if a playlist 403s, the relay re-runs 2-4 in one burst
     and serves the fresh URL (cached 5 min; variants carry ctx too)
```

The decrypt is a custom stream cipher derived from the site's own client code:
a state machine seeded with `(seed, tmdbId)` built from FNV-1a + murmur3-style
mixing, golden-ratio constants, and a 61-slot permutation table.

## Troubleshooting

- **No streams at all** - the Relay URL is wrong, or the relay is not running.
  Check `http://<relay>:8787/health` from the device.
- **Streams found but playback fails** - make sure "Proxy HLS playlists" is
  ON, and that the device can reach both the relay (playlists) and the CDN
  (segments). Playback on a network that is NOT the relay's LAN is exactly
  what the HLS proxy + self-heal are for; it should just work.
- **`pip install curl_cffi` fails** - on Linux prefer `pip install --user` or
  a venv; on Windows just use a normal terminal.
- **Relay on a VPS** - works (this is the whole point of the HLS proxy), but
  keep in mind it is open by default: bind it with `HOST=127.0.0.1` behind an
  authenticated reverse proxy, or restrict the port to your own IP.

## Notes

- movy.sc changes its CDN hosts and endpoints from time to time; the provider
  isolates everything in the constants at the top of `movy.js`.
- Test locally with Node 18+ before pushing to your fork:

  ```bash
  RELAY_URL=http://127.0.0.1:8787 node -e "
  global.SCRAPER_SETTINGS={relayUrl:'http://127.0.0.1:8787',cities:'miami,boise'};
  require('./providers/movy.js').getStreams('296244','tv',1,1)
    .then(s=>console.log(s.map(x=>x.name)))"
  ```

- License: GPL-3.0, matching All-in-One-Nuvio.
- This project is for educational purposes. Only stream content you are
  legally entitled to access in your jurisdiction.
