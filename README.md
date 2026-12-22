# Movy + VidSrc scrapers for Nuvio

Adds two stream sources to Nuvio (the "bring your own sources" media app), as
local scraper plugins in the
[All-in-One-Nuvio](https://github.com/NuvioPlugin/All-in-One-Nuvio) plugin
repository format:

- **Movy** (movy.sc) and **VidSrc** (vidsrc.mov) - movies and TV shows, up to
  4K, with embedded subtitle tracks (up to 6 languages)
- Multi-server support (Miami, Boise, Seattle, Atlanta, Phoenix, Portland, ...)
- Self-healing playback: stale playlist signatures are re-signed automatically
- Setup diagnostics: if the relay is missing or unreachable, the scraper shows
  an explanatory entry in the source picker instead of failing silently
- Clean, readable provider code (no obfuscation), GPL-3.0 like the parent repo

About vidsrc.mov: its own "primary" player is protected by a Cloudflare
Turnstile captcha gate (unsolvable headlessly), so the VidSrc scraper plays
through the site's **Premium server** (vidy.st) instead - the same media pool
vidsrc.mov itself embeds - and uses vidsrc.mov's open metadata API for
quality info and CAM warnings. The Movy scraper works the same way through
movy.sc's backend.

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
The same relay serves both scrapers: requests carry `ref=movy` or `ref=vidy`
so the correct site Referer is used upstream.

**Self-healing playback.** Each scraper tags every proxied playlist URL with a
`ctx` token describing the content. If a playlist fetch ever returns 403 (the
device waited too long, or your network rotates egress IPs - mobile data,
CGNAT, some cloud sandboxes), the relay silently re-runs the whole
seed -> sources -> decrypt -> fetch chain in one same-connection burst and
serves the freshly signed playlist. Verified against a rotating-IP network,
including forced-stale-signature tests (3/3 healed).

**No more silent failures.** If the relay is not configured or unreachable,
the scrapers return one explanatory entry ("relay required" /
"relay unreachable") in Nuvio's source picker, so an empty result is never a
mystery.

Everything here was verified end-to-end: API calls, payload decryption
(base64 + custom keystream, "mvm1" magic), playlist rewriting, self-heal,
and direct segment fetches with the `Referer: https://www.vidy.st/` header the
CDN needs.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Nuvio repository manifest (registers both scrapers) |
| `providers/movy.js` | Movy scraper plugin |
| `providers/vidsrc.js` | VidSrc (vidsrc.mov) scraper plugin |
| `movy-relay.py` | Companion relay for both scrapers (run on your network) |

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

Refresh, then enable the **Movy** and **VidSrc** scrapers. (The gear icons open
the settings below.)

### 3. Run the relay

On any always-on machine on your network (PC, Mac, NAS, Raspberry Pi):

```bash
pip install curl_cffi
python movy-relay.py        # listens on port 8787
```

Find that machine's LAN IP (e.g. `192.168.1.10`) and make sure the port is
allowed through its firewall. Keep it on a trusted LAN - the relay is a
personal tool and will happily proxy any https URL it is given.

### 4. Point the scrapers at the relay

Nuvio -> **Settings -> Local Scrapers -> Movy / VidSrc (gear icon)**, for each
scraper:

- **Relay URL**: `http://192.168.1.10:8787` (your relay's address)
- **Proxy HLS playlists**: leave ON (recommended - playlists are signed for
  the relay's IP; segments still stream directly to the device)
- **Cities**: optionally trim the server list, e.g. `miami,boise,seattle`

Open any movie or show, and Movy / VidSrc streams appear in the source picker
(2160p/1080p/720p/480p plus an "Auto" master-playlist option; VidSrc entries
also show a CAM warning when vidsrc.mov's own metadata says the copy is a
cam rip - e.g. brand-new theatrical releases).

If either scraper ever shows a "relay required" / "relay unreachable" entry,
that entry tells you exactly what to fix - no more silent empty results.

## How it works

```
getStreams(tmdbId, type, season, episode)                 (movy.js / vidsrc.js)
  1. TMDB details via the open mirror db.wecollege.net/3
     (title, year, imdbId, totalSeasons - no API key needed)
  1b. [vidsrc.js only] vidsrc.mov metadata (data.vidsrc.sh/api.php, open):
     file_name -> quality hint + CAM warning
  2. GET <relay>/seed?mediaId=<tmdbId>&ref=movy|vidy
     (relay -> api.wecollege.net with the matching site Referer)
  3. GET <relay>/<city>/sources?...&seed=...&ref=...    (encrypted payload)
  4. decrypt in the plugin: base64url -> keystream(seed, tmdbId) -> XOR
     -> "mvm1" check
  5. map sources + subtitles to Nuvio streams:
     - playlist URLs -> <relay>/hls?u=<enc>&ctx=<self-heal context>
     - headers: Referer https://www.vidy.st/    (set by the provider)
  6. on playback, if a playlist 403s, the relay re-runs 2-4 in one burst
     and serves the fresh URL (cached 5 min; variants carry ctx too)

vidsrc.mov primary vs Premium:
  - primary CDN chain (vidsrc.sh gate -> rotating host -> api.php):
    Cloudflare Turnstile captcha + single-use tokens -> NOT scrapable
    headlessly; only its open metadata endpoint is used
  - Premium server = vidy.st -> api.wecollege.net (same pool) -> scraped
```

The decrypt is a custom stream cipher derived from the site's own client code:
a state machine seeded with `(seed, tmdbId)` built from FNV-1a + murmur3-style
mixing, golden-ratio constants, and a 61-slot permutation table.

## Troubleshooting

- **No streams at all** - check the source picker for a diagnostic entry
  ("relay required" / "relay unreachable") - it names the exact problem.
  The VidSrc scraper also shows nothing for a title when neither vidsrc.mov
  nor its servers have it (e.g. very new releases); that is a real
  "not available", not an error.
- **"CAM" in a VidSrc entry** - vidsrc.mov's own metadata lists the only
  copy as a cam rip (typical for movies still in theaters). Better sources
  usually appear days-to-weeks after release; the Movy scraper often has
  different copies - try both.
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

- movy.sc / vidsrc.mov change their CDN hosts and endpoints from time to
  time; the scrapers isolate everything in the constants at the top of
  `movy.js` / `vidsrc.js`.
- Test locally with Node 18+ before pushing to your fork:

  ```bash
  RELAY_URL=http://127.0.0.1:8787 node -e "
  global.SCRAPER_SETTINGS={relayUrl:'http://127.0.0.1:8787',cities:'miami,boise'};
  require('./providers/vidsrc.js').getStreams('1396','tv',1,1)
    .then(s=>console.log(s.map(x=>x.name)))"
  ```

- License: GPL-3.0, matching All-in-One-Nuvio.
- This project is for educational purposes. Only stream content you are
  legally entitled to access in your jurisdiction.
