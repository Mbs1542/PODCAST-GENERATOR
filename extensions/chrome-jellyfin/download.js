// Downloads the chosen stream inside this browser — the session that is allowed to play it — and uploads
// the bytes to the studio, which remuxes to mp4 and files it in Jellyfin. For embed-locked videos the
// studio itself gets 403; this browser does not. Runs in a full extension page so it survives, unlike the
// popup, while a long download runs.

const DEFAULT_SERVER = "https://studio.mbs-home.org";
const $ = (id) => document.getElementById(id);
const FLUSH = 12 * 1024 * 1024; // upload in blocks this big: few requests, and under Cloudflare's 100 MB
let server = DEFAULT_SERVER;
let token = "";
let job = null;
let series = [];
let cancelled = false;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const say = (id, text, kind = "") => { $(id).textContent = text; $(id).className = `small ${kind}`; };

// ------------------------------------------------------------------ studio API (Cloudflare Access + token)

async function readToken() {
  const res = await fetch(`${server}/m/`, { credentials: "include", cache: "no-store" });
  const html = res.ok && new URL(res.url).origin === new URL(server).origin ? await res.text() : "";
  const match = html.match(/<meta name="mbs-token" content="([^"]+)"/);
  if (!match || match[1].startsWith("__")) throw new Error("login");
  token = match[1];
}

async function api(path, { method = "GET", json, body } = {}) {
  const call = () => fetch(`${server}/api${path}`, {
    method, credentials: "include", cache: "no-store",
    headers: { "X-MBS-Token": token, ...(json ? { "Content-Type": "application/json" } : {}) },
    body: json ? JSON.stringify(json) : body,
  });
  let res = await call();
  if (res.status === 401) { await readToken(); res = await call(); }
  const type = res.headers.get("content-type") || "";
  const data = type.includes("json") ? await res.json() : {};
  if (!res.ok) throw new Error(data.detail || `שגיאה ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ fetching bytes from the source

async function fetchText(url) {
  const res = await fetch(url, { credentials: "include", cache: "no-store" });
  if (!res.ok) throw new Error(`הזרם סירב (${res.status}). אולי פג — נגן שוב בדף ופתח מחדש.`);
  return res.text();
}

async function fetchBytes(url, byterange) {
  const headers = {};
  if (byterange) {
    const [len, off = "0"] = byterange.split("@");
    headers.Range = `bytes=${+off}-${+off + +len - 1}`;
  }
  const res = await fetch(url, { credentials: "include", cache: "no-store", headers });
  if (!res.ok && res.status !== 206) throw new Error(`קטע נכשל (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

// ------------------------------------------------------------------ HLS playlist

async function resolveStream(url) {
  let text;
  try { text = await fetchText(url); } catch (e) { if (/\.m3u8|\.mpd/i.test(url)) throw e; text = ""; }
  if (!text.includes("#EXTM3U")) {
    // Not a playlist: a plain file (mp4/webm). Streamed straight through.
    const ext = (url.split("?")[0].match(/\.(mp4|webm|m4v|mov|mkv|ts)$/i) || [, "mp4"])[1].toLowerCase();
    return { kind: "file", url, container: ext };
  }
  if (text.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    const audios = []; // separate audio renditions (EXT-X-MEDIA:TYPE=AUDIO), each a media playlist of its own
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/.test(line)) {
        const uri = (line.match(/URI="([^"]+)"/) || [])[1];
        if (uri) audios.push({
          group: (line.match(/GROUP-ID="([^"]+)"/) || [])[1] || "",
          def: /DEFAULT=YES/.test(line),
          url: new URL(uri, url).href,
        });
      } else if (line.startsWith("#EXT-X-STREAM-INF")) {
        const height = +((line.match(/RESOLUTION=\d+x(\d+)/) || [])[1] || 0);
        const bw = +((line.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
        const group = (line.match(/AUDIO="([^"]+)"/) || [])[1] || "";
        const uri = (lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#")) || "").trim();
        if (uri) variants.push({ height, bw, group, url: new URL(uri, url).href });
      }
    }
    if (!variants.length) throw new Error("לא נמצאה איכות בזרם");
    variants.sort((a, b) => b.height - a.height || b.bw - a.bw);
    const pick = variants[0];
    const video = parseMedia(await fetchText(pick.url), pick.url);
    // On Dailymotion (and most HLS) the audio is a separate rendition; the chosen variant's segments
    // carry no sound. Grab the audio track for this variant's group so the server can mux it back in.
    const inGroup = audios.filter((a) => !pick.group || a.group === pick.group);
    const chosen = inGroup.find((a) => a.def) || inGroup[0] || null;
    if (chosen) video.audio = parseMedia(await fetchText(chosen.url), chosen.url);
    return video;
  }
  return parseMedia(text, url);
}

function parseMedia(text, base) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let init = null;
  let key = null;
  let byterange = null;
  let seq = +((text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || 0);
  for (const raw of lines) {
    const l = raw.trim();
    if (l.startsWith("#EXT-X-MAP:")) {
      const u = (l.match(/URI="([^"]+)"/) || [])[1];
      if (u) init = new URL(u, base).href;
    } else if (l.startsWith("#EXT-X-KEY:")) {
      const method = (l.match(/METHOD=([A-Z0-9-]+)/) || [])[1];
      if (method === "NONE") key = null;
      else {
        const uri = (l.match(/URI="([^"]+)"/) || [])[1];
        const iv = (l.match(/IV=0x([0-9A-Fa-f]+)/) || [])[1] || "";
        const fmt = (l.match(/KEYFORMAT="([^"]+)"/) || [])[1] || "identity";
        key = { method, url: uri ? new URL(uri, base).href : "", iv, fmt };
      }
    } else if (l.startsWith("#EXT-X-BYTERANGE:")) {
      byterange = l.slice("#EXT-X-BYTERANGE:".length);
    } else if (l && !l.startsWith("#")) {
      segments.push({ url: new URL(l, base).href, seq: seq++, key, byterange });
      byterange = null;
    }
  }
  if (!segments.length) throw new Error("לא נמצאו קטעי וידאו בזרם");
  // DRM (SAMPLE-AES, or a vendor key format) cannot be downloaded this way
  const enc = segments.find((s) => s.key);
  if (enc && (enc.key.method !== "AES-128" || enc.key.fmt !== "identity")) {
    throw new Error("הסרטון מוגן (DRM) ואי אפשר להוריד אותו כך");
  }
  const container = init || /\.(mp4|m4s|m4v|cmf)/i.test(segments[0].url) ? "mp4" : "ts";
  return { kind: "hls", segments, init, container, encrypted: !!enc };
}

// AES-128 (clear-key) HLS: decrypt each segment with the playlist key and its IV (explicit, or the
// segment sequence number as a 16-byte big-endian counter).
const keyCache = {};
async function cryptoKey(url) {
  if (!keyCache[url]) {
    const bytes = await fetchBytes(url);
    keyCache[url] = await crypto.subtle.importKey("raw", bytes, "AES-CBC", false, ["decrypt"]);
  }
  return keyCache[url];
}
function ivFor(seg) {
  if (seg.key.iv) {
    const hex = seg.key.iv.padStart(32, "0");
    return Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
  }
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seg.seq >>> 0);
  return iv;
}
async function decrypt(bytes, seg) {
  const k = await cryptoKey(seg.key.url);
  const out = await crypto.subtle.decrypt({ name: "AES-CBC", iv: ivFor(seg) }, k, bytes);
  return new Uint8Array(out);
}

// ------------------------------------------------------------------ the run

function jellyfinFields() {
  const kind = document.querySelector("input[name=kind]:checked").value;
  const f = { jf_kind: kind };
  if (kind === "episode") Object.assign(f, { jf_series: $("series").value.trim(), jf_season: $("season").value, jf_episode: $("episode-no").value });
  else Object.assign(f, { jf_title: $("title").value.trim(), jf_year: $("year").value });
  return f;
}

function setBar(fraction, text) {
  $("bar-fill").style.width = `${Math.round(fraction * 100)}%`;
  $("prog-text").textContent = text;
}

async function run() {
  if (document.querySelector("input[name=kind]:checked").value === "episode" && !$("series").value.trim()) {
    return say("result", "מלא שם סדרה", "bad");
  }
  $("form").hidden = true;
  $("progress").hidden = false;
  say("result", "");
  let stream;
  try {
    setBar(0, "קורא את הזרם…");
    stream = await resolveStream(job.url);
  } catch (err) {
    $("progress").hidden = true; $("form").hidden = false;
    return say("result", err.message, "bad");
  }
  let start;
  try {
    start = await api("/media/stream/start", { method: "POST", json: {
      ...jellyfinFields(), container: stream.container,
      audio_container: stream.audio ? stream.audio.container : undefined,
      source: job.page || job.url, name: job.page || job.url,
    } });
  } catch (err) {
    $("progress").hidden = true; $("form").hidden = false;
    return say("result", err.message === "login" ? "התחבר לאולפן ורענן" : err.message, "bad");
  }

  // Send one track (video or audio) to the studio: a plain file streamed through, or an HLS track's
  // init + segments (decrypted if the playlist is clear-key AES-128). onProgress maps 0..1 to the bar.
  const pump = async (track, src, onProgress) => {
    let buf = [];
    let bufLen = 0;
    const flush = async () => {
      if (!bufLen) return;
      const blob = new Blob(buf);
      buf = []; bufLen = 0;
      await api(`/media/stream/chunk?id=${start.id}&track=${track}`, { method: "POST", body: blob });
    };
    const push = (bytes) => { buf.push(bytes); bufLen += bytes.byteLength; };
    if (src.kind === "file") {
      const res = await fetch(src.url, { credentials: "include", cache: "no-store" });
      if (!res.ok) throw new Error(`הזרם סירב (${res.status})`);
      const total = +(res.headers.get("content-length") || 0);
      const reader = res.body.getReader();
      let got = 0;
      for (;;) {
        if (cancelled) throw new Error("בוטל");
        const { done, value } = await reader.read();
        if (done) break;
        push(value); got += value.byteLength;
        if (bufLen >= FLUSH) await flush();
        onProgress(total ? got / total : 0, total ? `מוריד… ${(got / 1048576).toFixed(0)}MB מתוך ${(total / 1048576).toFixed(0)}MB` : `מוריד… ${(got / 1048576).toFixed(0)}MB`);
      }
    } else {
      if (src.init) push(await fetchBytes(src.init));
      const n = src.segments.length;
      for (let i = 0; i < n; i++) {
        if (cancelled) throw new Error("בוטל");
        const seg = src.segments[i];
        let bytes = await fetchBytes(seg.url, seg.byterange);
        if (seg.key) bytes = await decrypt(bytes, seg);
        push(bytes);
        if (bufLen >= FLUSH) await flush();
        onProgress((i + 1) / n, `${track === "audio" ? "אודיו" : "וידאו"}… קטע ${i + 1} מתוך ${n}`);
      }
    }
    await flush();
  };

  try {
    if (stream.audio) {
      // Two renditions: video takes the bulk of the bar, audio the last tenth.
      await pump("video", stream, (f, t) => setBar(f * 0.9, t));
      await pump("audio", stream.audio, (f) => setBar(0.9 + f * 0.1, `מוריד אודיו… ${Math.round(f * 100)}%`));
    } else {
      await pump("video", stream, (f, t) => setBar(f, t));
    }
  } catch (err) {
    try { await api(`/media/stream/abort?id=${start.id}`, { method: "POST" }); } catch (_) { /* best effort */ }
    $("progress").hidden = true;
    if (err.message !== "בוטל") { $("form").hidden = false; return say("result", `ההורדה נכשלה: ${err.message}`, "bad"); }
    return say("result", "בוטל.", "");
  }

  try {
    setBar(1, "ממזג ושולח לג'ליפין…");
    const fin = await api(`/media/stream/finish?id=${start.id}`, { method: "POST", json: {} });
    $("cancel").hidden = true;
    say("result", `✅ נשלח לג'ליפין: ${fin.name || "הקובץ"}. יופיע תוך דקה-שתיים. אפשר לסגור את הטאב.`, "ok");
  } catch (err) {
    $("progress").hidden = true;
    say("result", `המיזוג/השליחה נכשלו: ${err.message}`, "bad");
  }
}

// ------------------------------------------------------------------ download to this computer (no studio)

// Gather a stream (plain file, or HLS init + segments, decrypted if clear-key) into an array of byte
// chunks. Same fetching as the upload path, but kept in memory to hand to the browser's downloader.
async function collect(src, onProgress) {
  const parts = [];
  if (src.kind === "file") {
    const res = await fetch(src.url, { credentials: "include", cache: "no-store" });
    if (!res.ok) throw new Error(`הזרם סירב (${res.status})`);
    const total = +(res.headers.get("content-length") || 0);
    const reader = res.body.getReader();
    let got = 0;
    for (;;) {
      if (cancelled) throw new Error("בוטל");
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.byteLength;
      onProgress(total ? got / total : 0, total ? `מוריד… ${(got / 1048576).toFixed(0)}MB מתוך ${(total / 1048576).toFixed(0)}MB` : `מוריד… ${(got / 1048576).toFixed(0)}MB`);
    }
  } else {
    if (src.init) parts.push(await fetchBytes(src.init));
    const n = src.segments.length;
    for (let i = 0; i < n; i++) {
      if (cancelled) throw new Error("בוטל");
      const seg = src.segments[i];
      let bytes = await fetchBytes(seg.url, seg.byterange);
      if (seg.key) bytes = await decrypt(bytes, seg);
      parts.push(bytes);
      onProgress((i + 1) / n, `${src.label || "וידאו"}… קטע ${i + 1} מתוך ${n}`);
    }
  }
  return parts;
}

function saveToDisk(parts, filename) {
  const url = URL.createObjectURL(new Blob(parts));
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// A filename for the saved file: the series/episode the user typed, else the page/stream's own name.
function diskName() {
  const kind = document.querySelector("input[name=kind]:checked").value;
  let base = "";
  if (kind === "episode" && $("series").value.trim()) {
    const s = $("season").value, e = $("episode-no").value;
    base = $("series").value.trim() + (s ? ` S${String(s).padStart(2, "0")}` : "") + (e ? `E${String(e).padStart(2, "0")}` : "");
  } else if (kind === "movie" && $("title").value.trim()) {
    base = $("title").value.trim() + ($("year").value ? ` (${$("year").value})` : "");
  }
  if (!base) {
    const src = (job.page || job.url).split("?")[0].split("/").pop() || "video";
    base = decodeURIComponent(src).replace(/\.(m3u8|mpd)$/i, "") || "video";
  }
  return base.replace(/[\/\\:*?"<>|]+/g, "_").replace(/\.(mp4|mkv|webm|m4v|ts|mov)$/i, "").slice(0, 120) || "video";
}

async function runToDisk() {
  $("form").hidden = true; $("progress").hidden = false; $("cancel").hidden = false;
  cancelled = false; say("result", "");
  let stream;
  try { setBar(0, "קורא את הזרם…"); stream = await resolveStream(job.url); }
  catch (err) { $("progress").hidden = true; $("form").hidden = false; return say("result", err.message, "bad"); }
  const name = diskName();
  const ext = stream.container || "mp4";
  try {
    if (stream.audio) {
      // The browser can't mux two renditions, so video and audio are saved as two files.
      const v = await collect({ ...stream, label: "וידאו" }, (f, t) => setBar(f * 0.9, t));
      saveToDisk(v, `${name}.video.${ext}`);
      const a = await collect({ ...stream.audio, label: "אודיו" }, (f) => setBar(0.9 + f * 0.1, `מוריד אודיו… ${Math.round(f * 100)}%`));
      saveToDisk(a, `${name}.audio.${stream.audio.container || "m4a"}`);
      $("cancel").hidden = true;
      return say("result", `✅ נשמרו 2 קבצים (וידאו + אודיו בנפרד — הדפדפן לא ממזג; לאיחוד השתמש בכפתור לג'ליפין או ב-ffmpeg).`, "ok");
    }
    const parts = await collect(stream, (f, t) => setBar(f, t));
    saveToDisk(parts, `${name}.${ext}`);
    $("cancel").hidden = true;
    return say("result", `✅ נשמר למחשב: ${name}.${ext}`, "ok");
  } catch (err) {
    $("progress").hidden = true;
    if (err.message !== "בוטל") { $("form").hidden = false; return say("result", `ההורדה נכשלה: ${err.message}`, "bad"); }
    return say("result", "בוטל.", "");
  }
}

// ------------------------------------------------------------------ form helpers (series + next episode)

function showKind() {
  const kind = document.querySelector("input[name=kind]:checked").value;
  $("episode").hidden = kind !== "episode";
  $("movie").hidden = kind !== "movie";
}

async function nextHint() {
  const name = $("series").value.trim();
  if (!name) { $("episode-no").placeholder = "הבא בתור"; return; }
  try {
    const season = $("season").value || (series.find((s) => s.name === name) || {}).season || 1;
    const { next } = await api(`/media/jellyfin/next?series=${encodeURIComponent(name)}&season=${encodeURIComponent(season)}`);
    $("episode-no").placeholder = `הבא בתור: ${next}`;
  } catch (_) { /* optional */ }
}

async function loadForm() {
  $("form").hidden = false; // the form is always shown — saving to this computer needs no studio login
  let token_ok = true;
  try { await readToken(); } catch (_) { token_ok = false; }
  if (!token_ok) {
    $("login").hidden = false; $("start").hidden = true;
    return say("result", "להורדה למחשב אין צורך להתחבר. לשליחה לג'ליפין — התחבר לאולפן ורענן.", "");
  }
  let media;
  try { media = await api("/media"); } catch (err) {
    if (err.message === "login") { $("login").hidden = false; $("start").hidden = true; return say("result", "להורדה למחשב אין צורך להתחבר. לג'ליפין — התחבר ורענן.", ""); }
    return say("result", err.message, "bad");
  }
  if (!media.jellyfin) { $("start").hidden = true; return say("result", "היעד ג'ליפין כבוי — אפשר רק להוריד למחשב", ""); }
  try {
    series = (await api("/media/jellyfin")).series || [];
    $("series-list").innerHTML = series.map((s) => `<option value="${esc(s.name)}">`).join("");
  } catch (_) { /* typing a name still works */ }
  nextHint();
}

// ------------------------------------------------------------------ start

async function init() {
  const saved = await chrome.storage.sync.get("server");
  server = (saved.server || DEFAULT_SERVER).replace(/\/+$/, "");
  const got = await chrome.storage.session.get("job");
  job = got.job && Date.now() - got.job.at < 300000 ? got.job : null;
  if (!job) { say("result", "לא נמצא סרטון. חזור לדף, פתח את התוסף ובחר זרם.", "bad"); $("source").hidden = true; return; }
  chrome.storage.session.remove("job");
  $("src-url").textContent = job.url;
  document.querySelectorAll("input[name=kind]").forEach((r) => r.addEventListener("change", showKind));
  $("series").addEventListener("change", () => {
    const known = series.find((s) => s.name === $("series").value.trim());
    if (known) $("season").value = known.season;
    nextHint();
  });
  $("season").addEventListener("change", nextHint);
  $("start").addEventListener("click", run);
  $("to-disk").addEventListener("click", runToDisk);
  $("cancel").addEventListener("click", () => { cancelled = true; say("result", "מבטל…"); });
  $("open-studio").addEventListener("click", () => chrome.tabs.create({ url: `${server}/` }));
  showKind();
  await loadForm();
}

init();
