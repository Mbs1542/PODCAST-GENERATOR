# Chrome extension: send a video to Jellyfin

Captures the address of the video you are watching and asks M.B.S Studio to download it straight
into the home Jellyfin library (a series episode or a movie).

## Install (once)

1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this folder (`extensions/chrome-jellyfin`).
3. Pin the extension (puzzle icon → pin).
4. Open https://studio.mbs-home.org once in the same Chrome and sign in through Cloudflare Access.

## Use

- On the video's page, click the extension: choose **this page** or a **stream** the page loaded
  (the badge counts the streams; play the video first so the page loads it), series + season
  (the episode number fills itself), and **Send to Jellyfin**.
- Or right-click the page, a link or a video → **שלח לג'ליפין**.
- Progress is on the studio's Tools → Download screen. The episode shows up in Jellyfin a minute or
  two after the download ends.

## How it works

- `background.js` watches each tab's requests for `.m3u8`, `.mpd`, `.mp4`, `.webm` and keeps them
  per tab in `chrome.storage.session` (forgotten when the tab navigates or closes).
- `popup.js` reads the studio's per-launch API token from `/m/` (the Access cookie goes with the
  request), then `POST /api/media/download` with `destination=jellyfin`. A captured stream is sent with
  the page as its Referer.
- The server address is in the popup's settings (default `https://studio.mbs-home.org`).
