# VidSrc (vidsrc.mov) scraper for Nuvio

Adds **vidsrc.mov** as a stream source to Nuvio (the "bring your own sources"
media app), as a local scraper plugin in the
[All-in-One-Nuvio](https://github.com/NuvioPlugin/All-in-One-Nuvio) plugin
repository format.

- Movies and TV shows, up to 4K, with embedded subtitle tracks when available
- Multi-server: queries all the servers vidsrc.mov's own player offers for
  its Vidnest server (Beta, Delta, Gama, Catflix, Primesrc, Vidlink, ...)
- **Zero setup** - no relay, no extra services, nothing to run. Install the
  repository, enable the scraper, play
- Clean, readable provider code (no obfuscation), GPL-3.0 like the parent repo

## How it works (and why no relay is needed)

vidsrc.mov plays through a multi-server player whose "Vidnest" server
(vidnest.fun) resolves streams through a single JSON API
(`promox.vidnest.fun`). Each request must carry a short-lived nonce, and the
answer arrives encrypted:

```
GET https://promox.vidnest.fun/<server>/movie/<tmdbId>?_n=<nonce>
GET https://promox.vidnest.fun/<server>/tv/<tmdbId>/<season>/<episode>?_n=<nonce>

    ->  { "v": 2, "d": "<base64url>", "n": "<nonce>" }

key        = SHA-256("<n>|<site secret>")     (secret recovered from the
                                               site's own player bundle)
plaintext  = AES-256-GCM(key, iv = d[0..12], ciphertext = d[12..-16])
```

The plaintext lists stream URLs, the headers each CDN requires, and subtitle
tracks. Several answers hand out `.../hls/<base64>/master.m3u8` proxy URLs -
complete, player-ready HLS surfaces (with quality variants and upstream
authentication built in) - which the provider passes to Nuvio untouched.
Direct `.m3u8` playlists get their CDN headers attached, direct `.mp4`/`.mkv`
files are wrapped in `behaviorHints.proxyHeaders` - the same conventions the
parent repository's other scrapers already use, so Nuvio's ExoPlayer plays
everything natively.

The AES-256-GCM and SHA-256 implementations are written in plain JavaScript
inside the provider (QuickJS cannot call the platform crypto APIs), verified
against Node's own AES/SHA implementations on live data.

Every hop was verified with Nuvio's actual HTTP stack (OkHttp +
Conscrypt/BoringSSL on Android): the JSON API, the HLS masters, media
segments and subtitle files all answer 200 directly from the device. That
is what makes the relay obsolete - the device itself can do every step.

This replaces an earlier relay-based version: the previous approach tunneled
another of vidsrc.mov's servers (vidy.st) through a Python companion because
its backend rejects non-browser TLS fingerprints - including Nuvio's own,
which made a relay unavoidable *there*. The Vidnest route used now has no
such gate, so the companion program is gone entirely.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Nuvio repository manifest (registers the scraper) |
| `providers/vidsrc.js` | The VidSrc scraper plugin |
| `LICENSE` | GPL-3.0 (same as All-in-One-Nuvio) |

## Setup

### 1. Publish this folder as a GitHub repository

This folder is a complete, standalone Nuvio repository. Create a new GitHub
repo (public) - e.g. `vidsrc-nuvio` - and push **the contents of this folder**
to its `main` branch (web UI: *uploading an existing file* works fine; keep
the `providers/vidsrc.js` path intact).

If you prefer, you can instead fork
[`NuvioPlugin/All-in-One-Nuvio`](https://github.com/NuvioPlugin/All-in-One-Nuvio),
copy `providers/vidsrc.js` into its `providers/` folder, and merge the
scraper entry from `manifest.json` into the fork's own `manifest.json`
`scrapers` array:

```json
{
  "id": "vidsrc",
  "name": "VidSrc",
  "description": "vidsrc.mov movies & TV up to 4K with subtitles - direct multi-server, no extra setup needed",
  "version": "2.0.0",
  "author": "you",
  "supportedTypes": ["movie", "tv"],
  "filename": "providers/vidsrc.js",
  "enabled": true,
  "hasSettings": true,
  "formats": ["m3u8", "mp4", "mkv"],
  "logo": "https://www.google.com/s2/favicons?domain=vidsrc.mov&sz=128",
  "contentLanguage": ["en", "hi", "bn", "ta", "te"]
}
```

Commit and push.

### 2. Add the repository in Nuvio

Nuvio -> **Settings -> Local Scrapers -> Add repository URL**:

```
https://raw.githubusercontent.com/<your-username>/vidsrc-nuvio/refs/heads/main/manifest.json
```

(for the fork route: `.../<your-username>/All-in-One-Nuvio/refs/heads/main/manifest.json`)

Refresh, enable the **VidSrc** scraper - done. No further configuration
required; the gear icon only offers optional server tweaks.

### 3. Play

Open any movie or show and pick a VidSrc entry in the source picker. The
entries are named after the server they came from, e.g.
`VidSrc Beta | Auto up to 2160p` or `VidSrc Delta | auto | Hindi`, and show
the site's own server names so you can cross-check against the player on
vidsrc.mov itself.

## Settings (all optional)

- **Servers** - comma-separated server keys to query
  (default `beta,delta,gama,catflix,alfa`). Any subset, e.g. just `beta`.
- **Also try the extra servers** - additionally queries
  `hexa,prime,ophim,filxer,lamda,sigma,zeta` ( Vidlink, Prime, Ophim, Filxer,
  Lamda, Sigma, Zeta). These are occasionally offline; failures are skipped
  silently.

## Troubleshooting

- **A stream does not start** - some servers of the pool rotate offline from
  time to time; just pick another VidSrc entry (each is an independent
  server). The Catflix entry in particular occasionally plays only if the
  app sniffs content; the rest are standard `.m3u8`/`.mkv` URLs.
- **No streams at all for a title** - the servers genuinely do not have it
  yet (common for brand-new theatrical releases - check back later), or
  every server is briefly offline. A single diagnostic entry appears only
  when the API itself is unreachable from the device.
- **Streams gone after sitting in the picker for a long time** - stream URLs
  are signed and expire (~1 hour); reopen the title to mint fresh ones.
- **Only "Auto up to ..." qualities shown** - that entry is a multi-variant
  master: the player picks the best quality automatically and lets you
  switch tracks during playback, same as the site's own player.
- **vidsrc.mov itself changes** - hosts and the site secret are isolated in
  the constants at the top of `providers/vidsrc.js`.

## Test locally (Node 18+) before pushing

```bash
cd vidsrc-nuvio
node -e "
const p = require('./providers/vidsrc.js');
p.getStreams('550', 'movie').then(s => console.log(s.map(x => x.name)))
"
```

`550` = Fight Club; try `p.getStreams('1396','tv',1,1)` for Breaking Bad.

## Notes

- License: GPL-3.0, matching All-in-One-Nuvio.
- This project is for educational purposes. Only stream content you are
  legally entitled to access in your jurisdiction.
