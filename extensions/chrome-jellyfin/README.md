# Chrome extension: send a video to Jellyfin

Finds the videos on the page you are on and sends the one you pick to the home media bot in Telegram
(@MBSMediaBot). The bot asks series or movie, M.B.S Studio downloads it, and it shows up in Jellyfin.
The same thing as the iPhone Shortcut "שלח לג'ליפין", for Chrome on a computer.

## Install (once)

1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this folder (`extensions/chrome-jellyfin`).
3. Pin the extension (puzzle icon → pin).

## Use

1. On the video's page (play it for a moment, so the page loads the stream), click the extension.
2. Pick what to send: **this page** (right for YouTube and most sites), a **player embedded** in the page
   (YouTube/Vimeo inside a news article), the page's own video, or a **stream** (HLS/DASH/MP4).
3. **📨 Send to the bot in Telegram**: Telegram opens on the bot's chat with the link typed in; press
   send. The link is also on the clipboard; without the Telegram app, "open through the browser".
   A video that is not the page is sent with its page on a second line (the studio uses it as the Referer).
- **⭐ your video**: the popup measures every stream (an HLS playlist's segments, a DASH manifest's length)
  and the `<video>` elements in the page and its frames. The one as long as the biggest video playing is
  starred; short ones (under 75 s) and advert requests (VAST, doubleclick, IMA; not Dailymotion's monetized player, which also plays films) are
  folded under "פרסומות וכתובות כפולות", as are other addresses of the same film. A stream served by a
  video site (Dailymotion, an embedded YouTube/Vimeo) is offered as the site's own page, which does not expire.
- Telegram: the app by default (`tg://`, no tab left behind). "Open in Telegram in the browser" switches to
  Telegram Web A (`web.telegram.org/a/#?tgaddr=tg://resolve?…&text=…`, the link typed in; also on the clipboard), and is remembered; "back to the app" is in settings.
- Right-click a page, link or video → **שלח לג'ליפין** opens the same popup with that address chosen.
- **Direct to the studio, without Telegram** (folded section): needs this Chrome signed in to
  studio.mbs-home.org (Cloudflare Access); series/season/episode or movie are chosen in the popup.

## How it works

- `background.js` watches each tab's requests for `.m3u8`, `.mpd`, `.mp4`, `.webm` (also those made by
  players inside frames) and keeps them per tab in `chrome.storage.session`.
- `popup.js` also reads the page itself (`chrome.scripting`): embedded players, `og:video`, `<video>`
  sources and the page's resource timing. Same rules as the Shortcut's `find_video.js` in homelab
  (`services/israeli-pipeline/userbot/shortcut/`).
- Settings (folded section): the studio's address and the bot's name.
