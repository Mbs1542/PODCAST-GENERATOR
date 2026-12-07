// The popup. Main way: pick the video (the page, a player embedded in it, or a stream the page loaded) and
// send it to the home media bot in Telegram, which asks series or movie and has M.B.S Studio download it.
// Second way ("direct"): ask the studio itself, through Cloudflare Access in this browser.

const DEFAULT_SERVER = "https://studio.mbs-home.org";
const DEFAULT_BOT = "MBSMediaBot";
const $ = (id) => document.getElementById(id);
let server = DEFAULT_SERVER;
let bot = DEFAULT_BOT;
let token = "";
let pageUrl = "";
let series = [];
let directReady = false;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function say(id, text, kind = "") {
  $(id).textContent = text;
  $(id).className = `small ${kind}`;
}

// Runs inside the page and inside each frame of it (same rules as the iPhone Shortcut's find_video.js):
// players embedded from video sites, the page's declared video, <video> sources, the streams the frame
// fetched, and every <video> element's length, size and whether it plays (to tell the film from the ads).
function findVideosInPage() {
  const links = [];
  const tagged = (u, tag) => {
    try {
      u = new URL(u, location.href).href;
      if (u.startsWith("http") && !links.some((o) => o.url === u)) links.push({ url: u, tag });
    } catch (_) { /* not an address */ }
  };
  document.querySelectorAll("iframe[src]").forEach((f) => {
    const yt = f.src.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,})/);
    if (yt) tagged(`https://www.youtube.com/watch?v=${yt[1]}`, "יוטיוב מוטמע");
    else if (/player\.vimeo\.com|dailymotion\.com\/(embed|player)|kaltura|brightcove|jwplayer|streamable\.com|facebook\.com\/plugins\/video|rumble\.com\/embed/.test(f.src)) tagged(f.src, "נגן מוטמע");
  });
  ["og:video:secure_url", "og:video:url", "og:video", "twitter:player:stream"].forEach((p) => {
    document.querySelectorAll(`meta[property="${p}"],meta[name="${p}"]`).forEach((m) => tagged(m.content, "הסרטון של הדף"));
  });
  const videos = [];
  document.querySelectorAll("video").forEach((v) => {
    if (v.currentSrc && !v.currentSrc.startsWith("blob:")) tagged(v.currentSrc, "נגן בדף");
    v.querySelectorAll("source[src]").forEach((s) => tagged(s.src, "נגן בדף"));
    const box = v.getBoundingClientRect();
    videos.push({
      src: v.currentSrc && !v.currentSrc.startsWith("blob:") ? v.currentSrc : "",
      seconds: Number.isFinite(v.duration) ? v.duration : 0,
      playing: !v.paused && v.currentTime > 0,
      area: Math.round(box.width * box.height),
    });
  });
  try {
    performance.getEntriesByType("resource").forEach((e) => {
      if (/\.(m3u8|mpd)(\?|#|$)/i.test(e.name)) tagged(e.name, "זרם");
      else if (/\.(mp4|webm|m4v)(\?|#|$)/i.test(e.name) && !/(segment|frag|chunk|init\.mp4|\/seg-|\/range\/)/i.test(e.name)) tagged(e.name, "קובץ וידאו");
    });
  } catch (_) { /* no timing data */ }
  return { href: location.href, links, videos };
}

// ------------------------------------------------------------------ which of them is the film

const VIDEO_SITE = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com|twitch\.tv|rumble\.com|streamable\.com|kan\.org\.il|mako\.co\.il|reshet\.tv|13tv\.co\.il)$/i;
const AD_SECONDS = 75;
// Advert requests that say so in the address. Not Dailymotion's "apo=monetization"/VMAP: sites play the film
// itself in such a monetized player (a 29-minute episode came that way), so only the length tells there.
const AD_URL = /\/vast|doubleclick|googleads|imasdk|adserver|\/ads?\//i;  // shorter than this, and not the one playing: most likely an advert

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (_) { return ""; } };

// The video site's own page for a player or a stream it serves: yt-dlp knows those pages best, and their
// addresses do not expire like a signed stream address does.
function sitePage(url) {
  const dm = url.match(/dailymotion\.com\/(?:cdn\/manifest\/video\/|embed\/video\/|video\/|player\/[^#]*?[?&]video=)(x[0-9a-z]+)/i);
  if (dm) return { url: `https://www.dailymotion.com/video/${dm[1]}`, tag: "הסרטון בדיילימושן" };
  const yt = url.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,})/);
  if (yt) return { url: `https://www.youtube.com/watch?v=${yt[1]}`, tag: "יוטיוב מוטמע" };
  const vm = url.match(/player\.vimeo\.com\/video\/(\d+)/);
  if (vm) return { url: `https://vimeo.com/${vm[1]}`, tag: "הסרטון בווימאו" };
  return null;
}

function clock(seconds) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
}

async function fetchText(url, ms = 4000) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  try {
    const res = await fetch(url, { signal: stop.signal, credentials: "omit", cache: "no-store" });
    return res.ok ? await res.text() : "";
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// Length (and height) of a stream: an HLS master is followed to its first variant, the segments summed
async function probe(url, type) {
  if (type === "m3u8") {
    let text = await fetchText(url);
    if (!text.includes("#EXTM3U")) return null;
    let height = 0;
    if (text.includes("#EXT-X-STREAM-INF")) {
      const lines = text.split(/\r?\n/);
      let variant = "";
      lines.forEach((line, i) => {
        if (!line.startsWith("#EXT-X-STREAM-INF")) return;
        const res = line.match(/RESOLUTION=\d+x(\d+)/);
        if (res) height = Math.max(height, Number(res[1]));
        const next = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"));
        if (!variant && next) variant = new URL(next.trim(), url).href;
      });
      text = variant ? await fetchText(variant) : "";
      if (!text.includes("#EXTM3U")) return { height, master: true };
      return { ...readPlaylist(text), height, master: true };
    }
    return readPlaylist(text);
  }
  if (type === "mpd") {
    const text = await fetchText(url);
    const d = text.match(/mediaPresentationDuration="[^"]*?T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?"/);
    const heights = [...text.matchAll(/\sheight="(\d+)"/g)].map((m) => Number(m[1]));
    if (!d) return heights.length ? { height: Math.max(...heights), live: /type="dynamic"/.test(text) } : null;
    return { seconds: (Number(d[1] || 0) * 3600) + (Number(d[2] || 0) * 60) + Number(d[3] || 0), height: heights.length ? Math.max(...heights) : 0, master: true };
  }
  return null;
}

function readPlaylist(text) {
  let seconds = 0;
  for (const m of text.matchAll(/#EXTINF:\s*([\d.]+)/g)) seconds += Number(m[1]);
  return { seconds, live: !text.includes("#EXT-X-ENDLIST") };
}

// The length of the film the user is watching: the biggest <video> that is not an advert, playing first
function filmSeconds(videos) {
  const known = videos.filter((v) => v.seconds > 0);
  const long = known.filter((v) => v.seconds >= AD_SECONDS);
  const pool = (long.length ? long : known).sort((a, b) => (b.playing - a.playing) || (b.area - a.area));
  return pool.length ? pool[0].seconds : 0;
}

const near = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= 2;

function details(item) {
  const bits = [];
  if (item.live) bits.push("שידור חי");
  else if (item.seconds) bits.push(clock(item.seconds));
  if (item.height) bits.push(`${item.height}p`);
  return bits.join(" · ");
}

function sourceRow(item, checked) {
  const url = item.url.length > 120 ? `${item.url.slice(0, 117)}…` : item.url;
  const info = details(item);
  return `<label class="source${item.best ? " best" : ""}${item.ad ? " ad" : ""}"><input type="radio" name="source" value="${esc(item.url)}" ${checked ? "checked" : ""}>
    <span>${item.best ? `<span class="star">⭐ הסרטון שלך</span> ` : item.ad ? `<span class="adtag">פרסומת?</span> ` : ""}<span class="tag">${esc(item.tag)}</span>${info ? ` <span class="info">${esc(info)}</span>` : ""}
    <div class="url">${esc(url)}</div></span></label>`;
}

let userChose = false;

function render(items, extra, chosenUrl) {
  const keep = userChose ? chosen() : "";
  const checkedUrl = items.concat(extra).some((i) => i.url === keep) ? keep : chosenUrl;
  let html = items.map((i) => sourceRow(i, i.url === checkedUrl)).join("");
  if (extra.length) {
    html += `<details class="more"${extra.some((i) => i.url === checkedUrl) ? " open" : ""}><summary class="small muted">עוד ${extra.length}: פרסומות וכתובות כפולות</summary>${extra.map((i) => sourceRow(i, i.url === checkedUrl)).join("")}</details>`;
  }
  $("sources").innerHTML = html || `<p class="muted">אין כאן כתובת שאפשר לשלוח.</p>`;
  $("to-bot").disabled = !html;
}

async function showSources(tab) {
  pageUrl = tab && /^https?:/.test(tab.url || "") ? tab.url : "";
  const tabId = tab ? tab.id : -1;
  const session = await chrome.storage.session.get([`tab:${tabId}`, "picked"]);
  const captured = session[`tab:${tabId}`] || [];
  const picked = session.picked && Date.now() - session.picked.at < 120000 ? session.picked : null;
  if (session.picked) chrome.storage.session.remove("picked");
  if (tab) chrome.action.setBadgeText({ tabId, text: captured.length ? String(captured.length) : "" });

  let frames = [];
  if (pageUrl) {
    try {
      const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: findVideosInPage });
      frames = results.map((r) => r && r.result).filter(Boolean);
    } catch (_) { /* a page Chrome does not let extensions read (the store, settings) */ }
  }
  const film = filmSeconds(frames.flatMap((f) => f.videos));

  // Everything found, once each: the page, the video sites' own pages, what the page declares, the streams
  const all = new Map();
  const add = (url, tag, extra = {}) => {
    if (!url) return null;
    if (!all.has(url)) all.set(url, { url, tag, ...extra });
    return all.get(url);
  };
  if (picked && picked.url !== pageUrl) add(picked.url, "מהתפריט", { picked: true });
  add(pageUrl, "הדף הזה", { page: true });
  for (const f of frames) {
    const site = sitePage(f.href);
    if (site) add(site.url, site.tag, { site: true, seconds: filmSeconds(f.videos) });
  }
  const streams = [];
  const ordered = [...captured].sort((a, b) => a.at - b.at);
  for (const f of frames) for (const l of f.links) {
    const site = sitePage(l.url);
    if (l.tag === "זרם") ordered.push({ url: l.url, type: l.url.match(/\.(m3u8|mpd)/i)[1].toLowerCase(), at: Infinity });
    else if (site) add(site.url, site.tag, { site: true });
    else add(l.url, l.tag);
  }
  // A <video> playing a plain file: its length is known already
  for (const v of frames.flatMap((f) => f.videos)) {
    const item = v.src && all.get(v.src);
    if (item && v.seconds) Object.assign(item, { seconds: v.seconds, ad: v.seconds < AD_SECONDS && !near(v.seconds, film) });
  }
  for (const s of ordered) {
    if (all.has(s.url)) continue;
    const item = add(s.url, `זרם וידאו · ${hostOf(s.url)}`, { stream: true, type: s.type });
    streams.push(item);
    const site = sitePage(s.url);
    if (site) add(site.url, site.tag, { site: true, from: item });
  }

  const pick = () => {
    for (const item of all.values()) if (item.from) Object.assign(item, { seconds: item.from.seconds, height: item.from.height });
    const items = [...all.values()];
    for (const item of items) item.best = false;
    // A probable advert: short, and not the length of the film that plays
    for (const s of streams) s.ad = AD_URL.test(s.url) || (!s.live && s.seconds > 0 && s.seconds < AD_SECONDS && !near(s.seconds, film));
    for (const item of items) if (item.from) item.ad = item.from.ad;
    // Copies: the same film reached through several stream addresses (CDNs, quality levels). Keep the best one
    const shown = [];
    for (const s of [...streams].sort((a, b) => (b.master || 0) - (a.master || 0) || (b.height || 0) - (a.height || 0))) {
      s.copy = !s.ad && shown.some((o) => near(o.seconds, s.seconds) || (o.live && s.live));
      if (!s.ad && !s.copy) shown.push(s);
    }
    for (const s of streams) if (s.keep) s.copy = false;
    {
    }
    const longest = shown.filter((s) => !s.live).sort((a, b) => (b.seconds || 0) - (a.seconds || 0))[0];
    const target = film || (longest && longest.seconds >= 120 ? longest.seconds : 0);
    // The direct stream of the film: it downloads even when the video site locks the page to its own player
    // (embed-only videos give 403 on the site page). Keep the best one in the main list, labelled "זרם ישיר".
    const direct = shown.find((s) => !s.live && (near(s.seconds, target) || (!target && s.seconds >= 120)))
      || (!target && shown.find((s) => s.live));
    if (direct) { direct.keep = true; direct.tag = direct.live ? `זרם ישיר · ${hostOf(direct.url)}` : "זרם ישיר"; }
    const sites = items.filter((i) => i.site && !i.ad);
    let best = null;
    if (VIDEO_SITE.test(hostOf(pageUrl))) best = all.get(pageUrl);
    else best = sites.find((i) => near(i.seconds, target))
      || (sites.length === 1 && !sites[0].seconds ? sites[0] : null)
      || shown.find((s) => near(s.seconds, target))
      || (target ? null : (sites.length === 1 ? sites[0] : null));
    // A video embedded from a video site into some other article (not a page on the video site itself) is
    // often locked to that player: its page 403s, but the direct stream the browser loaded downloads. Star
    // the stream in that case, so the user sends what works; the site page stays as a fallback below it.
    const embedded = best && best.site && !best.page && !VIDEO_SITE.test(hostOf(pageUrl));
    if (embedded && direct && direct !== best) best = direct;
    if (best) best.best = true;
    const main = items.filter((i) => (!i.ad && !i.copy) || i.keep);
    main.sort((a, b) => (b.picked || 0) - (a.picked || 0) || b.best - a.best || (b.page || 0) - (a.page || 0) || (b.site || 0) - (a.site || 0) || (b.keep || 0) - (a.keep || 0));
    const extra = items.filter((i) => i.ad || i.copy);
    const checked = picked ? picked.url : (best || all.get(pageUrl) || main[0] || {}).url;
    render(main, extra, checked);
    const help = !best ? (streams.length ? "לא ברור איזה סרטון: הפעל את הסרטון עצמו (אחרי הפרסומות) ופתח שוב." : "")
      : best.stream ? "⭐ זרם ישיר — שלח מהר, הכתובת פגה אחרי כמה דקות. לא ירד? נסה \u201Cהסרטון בדיילימושן\u201D."
      : direct && best.site ? "⭐ = הסרטון שמתנגן בדף. נכשל (סרטון נעול)? בחר \u201Cזרם ישיר\u201D ושלח מהר (פג אחרי כמה דקות)."
      : "⭐ = הסרטון הארוך שמתנגן בדף. פרסומות וכתובות כפולות מקופלות למטה.";
    $("streams-help").textContent = all.size > 1
      ? help || "הדף עצמו מתאים לרוב האתרים (יוטיוב וכו'). אם הוא לא יורד, נסה נגן מוטמע או זרם."
      : "הפעל את הסרטון בדף ופתח שוב, כדי לראות גם את הזרם עצמו.";
  };

  pick();
  if (!streams.length) return;
  $("streams-help").textContent = "בודק את אורך כל זרם…";
  await Promise.all(streams.map(async (s) => Object.assign(s, (await probe(s.url, s.type)) || {})));
  pick();
}

function chosen() {
  const source = document.querySelector("input[name=source]:checked");
  return source ? source.value : "";
}

// ------------------------------------------------------------------ main way: the Telegram bot

let lastText = "";

// Telegram on this computer: the app (a tg:// link, handed to the system without leaving a tab behind) or
// Telegram Web in a tab, where the link is pasted from the clipboard. The choice is remembered.
function openApp(text) {
  const a = document.createElement("a");
  a.href = `tg://resolve?domain=${encodeURIComponent(bot)}&text=${encodeURIComponent(text)}`;
  a.click();
}

// Telegram Web A opens a tg:// address passed as "tgaddr", text included: the chat opens with the link typed in
async function openWeb() {
  await chrome.storage.sync.set({ telegram: "web" });
  const address = `tg://resolve?domain=${encodeURIComponent(bot)}&text=${encodeURIComponent(lastText)}`;
  await chrome.tabs.create({ url: `https://web.telegram.org/a/#?tgaddr=${encodeURIComponent(address)}` });
}

async function sendToBot() {
  const url = chosen();
  if (!url) return say("bot-result", "בחר סרטון", "bad");
  // A video that is not the page goes with its page: the bot sends the page to the studio as the Referer
  lastText = url !== pageUrl && pageUrl ? `${url}\n${pageUrl}` : url;
  let copied = true;
  try { await navigator.clipboard.writeText(lastText); } catch (_) { copied = false; }
  const { telegram } = await chrome.storage.sync.get("telegram");
  if (telegram === "web" && copied) return openWeb();
  openApp(lastText);
  $("bot-result").className = "small ok";
  $("bot-result").innerHTML = "נפתחת אפליקציית טלגרם בצ'אט עם הבוט, והקישור כבר כתוב: לחץ שלח."
    + (copied ? " הקישור גם הועתק." : "")
    + `<br>לא נפתח כלום? <button id="use-web" class="link">פתח בטלגרם בדפדפן</button>.`;
  $("use-web").addEventListener("click", openWeb);
}

// --------------------------------------------- download inside this browser (for embed-locked videos)

// Hands the chosen stream to a full extension page that downloads it here, in the session that is allowed
// to play it, and uploads the bytes to the studio. A page (not the popup) so it survives the popup closing.
async function openBrowserDownload() {
  const url = chosen();
  if (!url) return say("bot-result", "בחר סרטון", "bad");
  await chrome.storage.session.set({ job: { url, page: pageUrl, at: Date.now() } });
  await chrome.tabs.create({ url: chrome.runtime.getURL("download.html") });
  window.close();
}

// ------------------------------------------------------------------ second way: straight to the studio

async function readToken() {
  const res = await fetch(`${server}/m/`, { credentials: "include", cache: "no-store" });
  const html = res.ok && new URL(res.url).origin === new URL(server).origin ? await res.text() : "";
  const match = html.match(/<meta name="mbs-token" content="([^"]+)"/);
  if (!match || match[1].startsWith("__")) throw new Error("login");
  token = match[1];
}

async function api(path, options = {}) {
  const call = () => fetch(`${server}/api${path}`, {
    method: options.method || "GET",
    credentials: "include",
    cache: "no-store",
    headers: { "X-MBS-Token": token, ...(options.body ? { "Content-Type": "application/json" } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let res = await call();
  if (res.status === 401) { await readToken(); res = await call(); }  // the studio restarted: new token
  const type = res.headers.get("content-type") || "";
  if (!type.includes("json")) throw new Error("login");
  const body = await res.json();
  if (!res.ok) throw new Error(body.detail || `שגיאה ${res.status}`);
  return body;
}

function chosenKind() { return document.querySelector("input[name=kind]:checked").value; }

function showKind() {
  $("episode").hidden = chosenKind() !== "episode";
  $("movie").hidden = chosenKind() !== "movie";
}

async function nextHint() {
  const name = $("series").value.trim();
  if (!name) { $("episode-no").placeholder = "הבא בתור"; return; }
  try {
    const season = $("season").value || (series.find((s) => s.name === name) || {}).season || 1;
    const { next } = await api(`/media/jellyfin/next?series=${encodeURIComponent(name)}&season=${encodeURIComponent(season)}`);
    $("episode-no").placeholder = `הבא בתור: ${next}`;
  } catch (_) { /* the hint is optional */ }
}

async function openDirect() {
  if (directReady) return;
  directReady = true;
  try {
    await readToken();
  } catch (_) {
    $("login").hidden = false;
    return;
  }
  let media;
  try {
    media = await api("/media");
  } catch (err) {
    $("login").hidden = false;
    say("result", err.message === "login" ? "" : err.message, "bad");
    return;
  }
  if (!media.jellyfin) {
    say("result", "היעד ג'ליפין כבוי בשרת", "bad");
    return;
  }
  $("form").hidden = false;
  $("cookies").innerHTML += media.cookies.map((c) => `<option value="${esc(c.id)}">${esc(c.id)}${c.expired ? " (פג תוקף)" : ""}</option>`).join("");
  const host = (() => { try { return new URL(pageUrl).hostname; } catch (_) { return ""; } })();
  const match = media.cookies.find((c) => !c.expired && (c.domains || []).some((d) => host === d || host.endsWith(`.${d}`)));
  if (match) $("cookies").value = match.id;
  const { last } = await chrome.storage.local.get("last");
  if (last) {
    document.querySelector(`input[name=kind][value=${last.kind === "movie" ? "movie" : "episode"}]`).checked = true;
    $("series").value = last.series || "";
    $("quality").value = last.quality || "best";
  }
  showKind();
  try {
    series = (await api("/media/jellyfin")).series || [];
    $("series-list").innerHTML = series.map((s) => `<option value="${esc(s.name)}">`).join("");
  } catch (_) { /* typing a name still works */ }
  nextHint();
}

async function sendDirect() {
  const url = chosen();
  if (!url) return say("result", "בחר סרטון", "bad");
  const kind = chosenKind();
  const body = {
    urls: url, destination: "jellyfin", jf_kind: kind, quality: $("quality").value,
    cookies: $("cookies").value, playlist: $("playlist").checked, subtitles: true,
    referer: url !== pageUrl && pageUrl ? pageUrl : "",
  };
  if (kind === "episode") Object.assign(body, { jf_series: $("series").value.trim(), jf_season: $("season").value, jf_episode: $("episode-no").value });
  else Object.assign(body, { jf_title: $("title").value.trim(), jf_year: $("year").value });
  $("send").disabled = true;
  say("result", "שולח…");
  try {
    await api("/media/download", { method: "POST", body });
    await chrome.storage.local.set({ last: { kind, series: body.jf_series || "", quality: body.quality } });
    say("result", "ההורדה התחילה באולפן. תופיע בג'ליפין כמה דקות אחרי שתסתיים.", "ok");
    $("episode-no").value = "";
    nextHint();
  } catch (err) {
    say("result", err.message === "login" ? "החיבור לאולפן פג. פתח את האולפן והתחבר מחדש." : err.message, "bad");
  } finally {
    $("send").disabled = false;
  }
}

// ------------------------------------------------------------------ start

async function start() {
  const saved = await chrome.storage.sync.get(["server", "bot"]);
  server = (saved.server || DEFAULT_SERVER).replace(/\/+$/, "");
  bot = (saved.bot || DEFAULT_BOT).replace(/^@/, "");
  $("server").value = server;
  $("bot").value = bot;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await showSources(tab);
}

document.querySelectorAll("input[name=kind]").forEach((r) => r.addEventListener("change", showKind));
$("series").addEventListener("change", () => {
  const known = series.find((s) => s.name === $("series").value.trim());
  if (known) $("season").value = known.season;
  nextHint();
});
$("season").addEventListener("change", nextHint);
$("to-bot").addEventListener("click", sendToBot);
$("to-browser").addEventListener("click", openBrowserDownload);
$("send").addEventListener("click", sendDirect);
$("sources").addEventListener("change", () => { userChose = true; });
$("direct").addEventListener("toggle", () => $("direct").open && openDirect());
$("open-studio").addEventListener("click", () => chrome.tabs.create({ url: `${server}/` }));
$("use-app").addEventListener("click", async () => {
  await chrome.storage.sync.set({ telegram: "app" });
  say("bot-result", "מעכשיו נפתחת אפליקציית טלגרם.", "ok");
});
$("save-settings").addEventListener("click", async () => {
  const value = $("server").value.trim().replace(/\/+$/, "") || DEFAULT_SERVER;
  if (!/^https?:\/\//.test(value)) return say("result", "כתובת צריכה להתחיל ב-https://", "bad");
  const name = $("bot").value.trim().replace(/^@/, "") || DEFAULT_BOT;
  if (!/^\w{5,32}$/.test(name)) return say("result", "שם בוט לא תקין", "bad");
  await chrome.storage.sync.set({ server: value, bot: name });
  location.reload();
});
start();
