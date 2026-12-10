# Ad-free browser with stream downloads

```sh
npm install
npx playwright install chromium
npm start "https://myflixerfree.cc/player?id=19995&type=movie&title=Avatar"
```

## Ad blocking

Ads and trackers are blocked with EasyList, EasyPrivacy and the uBlock Origin
lists (including badware and annoyances). The lists are cached in
`.adblock-cache.bin` and refreshed every three days. Add your own filters, in
uBlock/AdBlock syntax, to `filters.txt` next to `adfree.js`.

Popups and redirects are stopped in each frame before the site's scripts run,
and again at the network level:

- `window.open` popups and popunders, including ones opened from fresh iframes
- off-site `target=_blank` links, synthetic link clicks and form popups
- player iframes redirecting the whole tab (`top.location = …`)
- invisible full-screen click-catcher overlays
- in-page ad widgets drawn in `<iframe srcdoc>`, including inside closed shadow roots
- push-notification prompts and ad service workers

The main tab only navigates within the site you opened, plus any site that URL
redirects to. A link that still lands on another site is undone with Back. To
allow more sites, such as a mirror domain:

```sh
ADFREE_ALLOW=othermirror.to,example.net npm start -- "https://example.com/watch"
```

## Downloading

Play a video, click **↓ Videos** at the top right, and check the videos you want
in the list. Choose a quality or leave **Best quality (automatic)** selected,
then click **Download selected**. Multiple selections download in order. Each
row represents a video: a master playlist, its quality playlists, and its media
segments are grouped together rather than counted as separate videos.

The list shows the title, player host, duration, segment count, and available
qualities. Detection works across embedded players and blob/MSE playback by
observing the underlying playlists. It also reads playlists served through
opaque URLs or as plain text. If an embedded server fails to load, try another
server on the page. Refresh scans the current players; it does not fetch all
of the site's server alternatives.

Downloads are assembled by the bundled FFmpeg into MP4 files in `downloads/`
next to `adfree.js`. The downloader fetches every required segment, carries the
player's request headers and current browser cookies, handles cross-host CDN
requests, and combines video and separately streamed audio. It recognizes PNG
wrappers around MPEG-TS/fMP4 segments used by some players. The panel shows
progress, supports cancellation, and displays each completed file's path.
Failed and canceled downloads have their partial files removed. Keep the
browser open until downloads finish.

Large MP4 transfers have an inactivity timeout, rather than a 30-second limit
on the entire download. A network disconnect is reported as a failure. Before
showing **Saved**, the downloader checks the finished MP4's video duration
against the source/player duration. A long subtitle track cannot make a short
video pass this check. Incomplete or unverifiable downloads are not marked
complete.

HLS segments are downloaded completely and checked for truncated transport
packets before FFmpeg reads them. Interrupted or incomplete segments are retried
up to three times. A temporary disk cache keeps completed segments for the job
and is removed on completion, failure, or cancellation. Allow disk space for
both the cached stream and the output MP4 during a download.

If copying AAC audio fails with a damaged ADTS packet, the downloader retries
from its cached segments and rebuilds only the audio as AAC. Video is copied
without re-encoding and English CC is retained. The panel reports this recovery
and warns that missing source data can still leave brief audio gaps or video
glitches. Severe corruption can still fail; try another server in that case.

English CC is included automatically when provided by the player: the downloader
reads HTML/player tracks and subtitle metadata APIs, fetches the English track
using the browser session, and embeds it as selectable MP4 timed text. Existing
English subtitle streams are preserved too. Other subtitle languages are
skipped. The video row shows when English CC has been detected. For healthy
streams, video and audio are copied without re-encoding; only subtitle text is
converted for MP4. Damaged audio uses the recovery process described above.

Supported: direct video files and completed HLS playlists, including ordinary
AES-128 transport encryption, byte ranges, fragmented MP4, and separate audio.
DRM-protected video, DASH, and live recording are not supported. DRM/live HLS
sources show their reason in the list. A new host may use another wrapper or
player protocol; detection alone does not guarantee that host is supported.

`npm install` installs the matching FFmpeg executable. To use an existing
executable instead, set `FFMPEG_PATH` before starting the app. Node.js 22 or
newer is required.

```sh
npm test
npm run inspect -- "https://example.com/watch"
```

Tests generate real video/audio fixtures and decode the downloaded MP4s to
verify playback, including the browser checklist flow. They also exercise
wrapped segments, quality selection, audio merging, encryption, byte ranges,
failed segments, cancellation, and grouping when responses arrive out of order.
The inspection command opens a separate headless browser, tries available
player buttons, and saves its report and screenshot locally in `.diagnostics/`.
It does not download the full video.
