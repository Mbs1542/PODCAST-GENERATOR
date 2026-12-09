# Changelog

Every release passes the release gate first (`python -m scripts.gate`); the version lives in `src/version.py`.

## [3.9.2] - 2026-12-09

- Add: "download to this computer" on the in-browser download page — saves the stream as a file on the
  user's machine instead of sending it to Jellyfin, and works without a studio login. Plain files and
  single-track HLS save as one file; an embed-locked stream whose audio is a separate rendition saves
  as two files (the browser cannot mux). Client-only; no server change. Chrome extension 1.6.0.

## [3.9.1] - 2026-12-07

- Fix: in-browser downloads had no sound. HLS usually carries audio as a separate rendition, and the
  downloader fetched only the video segments (which hold no audio). The extension now downloads the
  audio track too and uploads it as a second stream; the studio muxes video + audio into the mp4
  (`/api/media/stream/{start,chunk}` take an `audio_container` / `track`). Chrome extension 1.5.0.
- Fix: downloads preferred AV1 ("best"), which many TVs and cast devices cannot decode — playback
  froze minutes in. yt-dlp now ranks H.264 above resolution (`format_sort`), falling back to AV1/VP9
  only when a source offers no H.264. Covers the direct download and the Telegram userbot.

## [3.9.0] - 2026-12-07

- Add: download inside your own browser, for videos a site locks to its player. The studio could not
  fetch an embed-locked Dailymotion stream (403); the Chrome extension now downloads the HLS/MP4 in the
  browser that is allowed to play it and uploads the bytes to the studio, which remuxes to mp4 (ffmpeg
  `-c copy`) and files it in Jellyfin. New routes `/api/media/stream/{start,chunk,finish,abort}` (behind
  the normal Access + token guard); supports clear-key AES-128 HLS and refuses DRM. yt-dlp now carries
  `curl_cffi` and a Dailymotion-CDN profile for public streams.

## [3.8.1] - 2026-12-07

- Fix: before the first API key was saved the settings did not load, and the web app wrote projects,
  downloads and exams into `outputs/` inside the app folder (in a container: the image, lost on every
  rebuild) instead of `OUTPUT_BASE_DIR` (`/data/outputs` on the volume).

## [3.8.0] - 2026-12-07

- Downloads can go to Jellyfin instead of staying in the studio: "Destination" on the download form
  (an episode of a series, existing or new, with season and episode; or a movie). The studio names each
  video for the home media pipeline and drops it in that pipeline's incoming folder; the pipeline moves it
  into the library and rescans Jellyfin. The next free episode number is read from the library. Configured
  with `MBS_JELLYFIN_INCOMING` (and `MBS_JELLYFIN_TV` for series names); without them the choice is hidden.
  New: `GET /api/media/jellyfin`, `GET /api/media/jellyfin/next`.
- An intake API for the home Telegram bot: `GET /api/intake/jellyfin`, `POST /api/intake/download`,
  `GET /api/intake/items/<id>`. Opened only by `Authorization: Bearer $MBS_INTAKE_TOKEN` (32+ characters),
  which opens nothing else; the browser's login and API token do not open it. Jellyfin destination only.
- A Chrome extension (`extensions/chrome-jellyfin`): sends the page, or a video stream the page loaded
  (HLS, DASH, MP4), to the studio with a Jellyfin destination, from its button or the right-click menu.

## [3.7.1] - 2026-11-13

- Phone app: themes (auto, dark, black, light) and six accents, a color per podcast, an equalizer while playing; iOS 26 home-screen bottom gap fixed

## [3.7.0] - 2026-11-15

- Projects can be renamed (the folder stays; a link project is named after its video). After the transcript, one clear choice: summary only (no voice cost) or summary and podcast in one go, also choosable when creating. Sleep: the Mac is kept awake during jobs (caffeinate), Gemini calls time out after 5 minutes and retry, ElevenLabs parts retry after a dropped connection, and the work log says when the computer slept.
- The choice after the transcript shows what each option still costs: summary only adds nothing (the analysis is paid); summary + podcast shows the script's share of the Google balance and the ElevenLabs credits, with a warning when the balance or credits are not enough.
- A phone app at `/m/`, installable to the home screen (PWA), on the same server and API as the desktop page:
  - Podcasts: a player with play and skip from the lock screen (Media Session), speed (0.8×–2×), chapters,
    the line being spoken, and a resume point per episode. Opening another episode does not interrupt the one
    playing until its own play button is pressed.
  - Offline: "Save" keeps the episode's audio, summary and transcript on the phone (Cache API). A service
    worker serves them with Range requests, so a saved episode plays and seeks with no connection, and the
    app opens to what is saved.
  - Reading: the summary drawn for a small screen (`/api/projects/<id>/summary?format=json`, new), the
    podcast script that follows the audio, and the lecture transcript with in-text search and a text size.
  - New: a file from the phone, a recording made in the app, or a link, either as a transcription only (the
    Tools queue) or as a full podcast. Files over 100 MB are refused up front (Cloudflare's per-request cap).
  - Downloads: MP3, summary as PDF or Word, transcript, script.


## [3.6.0] - 2026-11-12

- Transcription on a Mac's GPU from the container: `src/transcribe/gpu_worker.py` runs natively on Apple
  Silicon (mlx-whisper, the same ivrit.ai weights converted to MLX) and the app sends it the audio when
  `MBS_GPU_URL` and `MBS_GPU_TOKEN` are set. Measured on an M1 Ultra, 10 minutes of Hebrew: 12-14 s against
  about 90 s on 6 CPU threads, same word error rate. If the worker does not answer, the CPU path runs as before.
- `MBS_EXTERNAL_AUTH=cloudflare-access`: behind a reverse proxy that verifies a Cloudflare Access login, the
  app needs no password of its own and refuses any request that did not come through that gate.

## [3.5.2] - 2026-11-12

- Release gate: a live check that real links still download the way the app downloads them (saved cookies, retry from the embedding site), without downloading.

## [3.5.1] - 2026-11-12

- New project from a link downloads like the Tools downloader: the site's saved cookies are used, and a Vimeo video that plays only inside a course site (embed-only) is fetched as embedded there. Errors are shown in Hebrew.

## [3.5.0] - 2026-11-10

- Exam mode: exams from one or more analysed lessons, multiple-choice and open questions, difficulty and language
  choices, a blind solver check with automatic repair, and answer positions balanced by the app.
- Practice one question at a time with instant feedback and keyboard shortcuts; scores by topic and level.
- Spaced repetition (FSRS-5): practised questions come back exactly when recall is expected to fall to 90%.
- "Practice again" never repeats an earlier question and aims the difficulty at 70-85% expected success.
- Study summary across lessons; exports to PDF (print), Word, Markdown, Anki, Moodle XML, GIFT and QTI.
- A fixed exam-quality evaluation set with a history (`python -m scripts.exam_eval`).
- The release gate with a version number shown in the app.

## [3.4.6]

- Lecture-to-podcast chain, lesson summaries, output folders, Google Drive upload, macOS support, credits ledger.
