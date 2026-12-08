# ChannelMe

A fast, modern web player for the public [iptv-org](https://github.com/iptv-org/iptv) channel playlist
(`https://iptv-org.github.io/iptv/index.m3u`). Plain HTML, CSS and JavaScript with no build step;
HLS playback uses [hls.js](https://github.com/video-dev/hls.js).

## Features

- **Fast channel switching**: one reusable player, `↑`/`↓` zapping with a short debounce so only the channel
  you settle on loads, number entry (type `125`), `Backspace` for the last channel, and the neighbouring
  channels' playlists are pre-fetched so the next zap starts sooner.
- **Dead stream handling**: streams that fail or do not start within 15 s are marked and hidden for the
  session; while zapping it skips ahead automatically.
- **VLC-style controls**: audio track / language menu (remembers your preferred language across channels),
  subtitles, quality levels (Auto or fixed), aspect ratio (fit, fill, stretch, 16:9, 4:3), volume, mute,
  fullscreen, picture in picture, stream info, copy URL or download an `.m3u` to open in VLC.
- **Browse**: search across 10k+ channels, filter by category, country and language (from the iptv-org API),
  favorites and recently watched. The last channel resumes when you come back.

## Keyboard

| Key | Action |
| --- | --- |
| `↑` `↓` / `PgUp` `PgDn` | Previous / next channel |
| `0`–`9` | Jump to channel number |
| `Backspace` | Last channel |
| `Space` / `K` | Play / pause |
| `M`, `←` `→` | Mute, volume |
| `A` / `V` / `Q` / `R` | Cycle audio, subtitles, quality, aspect |
| `F` / `P` | Fullscreen / picture in picture |
| `S` | Favorite |
| `I` | Stream info |
| `L` | Toggle channel list |
| `/` | Search |
| `?` | Help |

## Limits of playing IPTV in a browser

Many streams in the playlist will not play in any browser, and this is not something a web page can fix:

- **http:// streams** are blocked on https pages (mixed content). They are hidden by default.
- **CORS**: many servers do not allow web pages to read their streams.
- **Geo-blocking** and streams that need special headers (referrer / user agent) only desktop players can send.

For the first two and for header-protected streams, deploy the free [stream proxy](proxy/README.md)
(a Cloudflare Worker); the player then retries blocked channels through it automatically.
Otherwise use *Copy URL for VLC* or *Download .m3u* in the player.

## Run locally

```sh
python3 -m http.server 8080
# open http://localhost:8080
```
Running on `http://localhost` also lets the http:// streams play.
