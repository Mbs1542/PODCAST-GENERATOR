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

// Runs inside the page (same rules as the iPhone Shortcut's find_video.js): players embedded from video
// sites, the page's declared video, <video> sources, and the streams the page itself fetched.
function findVideosInPage() {
  const out = [];
  const tagged = (u, tag) => {
    try {
      u = new URL(u, location.href).href;
      if (u.startsWith("http") && !out.some((o) => o.url === u)) out.push({ url: u, tag });
    } catch (_) { /* not an address */ }
  };
  document.querySelectorAll("iframe[src]").forEach((f) => {
    const yt = f.src.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,})/);
    if (yt) tagged(`https://www.youtube.com/watch?v=${yt[1]}`, "יוטיוב מוטמע");
    else if (/player\.vimeo\.com|dailymotion\.com\/embed|kaltura|brightcove|jwplayer|streamable\.com|facebook\.com\/plugins\/video|rumble\.com\/embed/.test(f.src)) tagged(f.src, "נגן מוטמע");
  });
  ["og:video:secure_url", "og:video:url", "og:video", "twitter:player:stream"].forEach((p) => {
    document.querySelectorAll(`meta[property="${p}"],meta[name="${p}"]`).forEach((m) => tagged(m.content, "הסרטון של הדף"));
  });
  document.querySelectorAll("video").forEach((v) => {
    if (v.currentSrc && !v.currentSrc.startsWith("blob:")) tagged(v.currentSrc, "נגן בדף");
    v.querySelectorAll("source[src]").forEach((s) => tagged(s.src, "נגן בדף"));
  });
  try {
    performance.getEntriesByType("resource").forEach((e) => {
      if (/\.(m3u8|mpd)(\?|#|$)/i.test(e.name)) tagged(e.name, "זרם");
      else if (/\.(mp4|webm|m4v)(\?|#|$)/i.test(e.name) && !/(segment|frag|chunk|init\.mp4|\/seg-|\/range\/)/i.test(e.name)) tagged(e.name, "קובץ וידאו");
    });
  } catch (_) { /* no timing data */ }
  return out;
}

function sourceRow(url, tag, checked) {
  return `<label class="source"><input type="radio" name="source" value="${esc(url)}" ${checked ? "checked" : ""}>
    <span><span class="tag">${esc(tag)}</span><div class="url">${esc(url.length > 160 ? `${url.slice(0, 157)}…` : url)}</div></span></label>`;
}

async function showSources(tab) {
  pageUrl = tab && /^https?:/.test(tab.url || "") ? tab.url : "";
  const tabId = tab ? tab.id : -1;
  const session = await chrome.storage.session.get([`tab:${tabId}`, "picked"]);
  const captured = session[`tab:${tabId}`] || [];
  const picked = session.picked && Date.now() - session.picked.at < 120000 ? session.picked : null;
  if (session.picked) chrome.storage.session.remove("picked");
  if (tab) chrome.action.setBadgeText({ tabId, text: captured.length ? String(captured.length) : "" });

  let inPage = [];
  if (pageUrl) {
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: findVideosInPage });
      inPage = (result && result.result) || [];
    } catch (_) { /* a page Chrome does not let extensions read (the store, settings) */ }
  }

  const rows = [];
  const seen = new Set();
  const add = (url, tag, checked) => { if (url && !seen.has(url)) { seen.add(url); rows.push(sourceRow(url, tag, checked)); } };
  if (picked && picked.url !== pageUrl) add(picked.url, "מהתפריט", true);
  add(pageUrl, "הדף הזה", !picked || picked.url === pageUrl);
  for (const v of inPage) add(v.url, v.tag, false);
  // Streams the network watcher saw, also those requested by players inside frames; master playlists first
  const ordered = [...captured].sort((a, b) => (b.url.includes("master") - a.url.includes("master")) || a.at - b.at);
  for (const s of ordered) add(s.url, `זרם ${s.type}`, false);
  $("sources").innerHTML = rows.join("") || `<p class="muted">אין כאן כתובת שאפשר לשלוח.</p>`;
  $("streams-help").textContent = rows.length > 1
    ? "הדף עצמו מתאים לרוב האתרים (יוטיוב וכו'). אם הוא לא יורד, נסה נגן מוטמע או זרם."
    : "הפעל את הסרטון בדף ופתח שוב, כדי לראות גם את הזרם עצמו.";
  $("to-bot").disabled = rows.length === 0;
}

function chosen() {
  const source = document.querySelector("input[name=source]:checked");
  return source ? source.value : "";
}

// ------------------------------------------------------------------ main way: the Telegram bot

async function sendToBot() {
  const url = chosen();
  if (!url) return say("bot-result", "בחר סרטון", "bad");
  // A video that is not the page goes with its page: the bot sends the page to the studio as the Referer
  const text = url !== pageUrl && pageUrl ? `${url}\n${pageUrl}` : url;
  try { await navigator.clipboard.writeText(text); } catch (_) { /* clipboard blocked */ }
  await chrome.tabs.create({ url: `tg://resolve?domain=${encodeURIComponent(bot)}&text=${encodeURIComponent(text)}` });
  // Without the Telegram app on this computer: Telegram's web page for the bot (the link is on the clipboard)
  const web = `https://t.me/${encodeURIComponent(bot)}?text=${encodeURIComponent(text)}`;
  $("bot-result").className = "small ok";
  $("bot-result").innerHTML = "נפתח הצ'אט עם הבוט והקישור כבר כתוב: לחץ שלח. הקישור גם הועתק.<br>"
    + `טלגרם לא נפתח? <a href="${esc(web)}" target="_blank" rel="noopener">פתח דרך הדפדפן</a> והדבק בצ'אט.`;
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
$("send").addEventListener("click", sendDirect);
$("direct").addEventListener("toggle", () => $("direct").open && openDirect());
$("open-studio").addEventListener("click", () => chrome.tabs.create({ url: `${server}/` }));
$("save-settings").addEventListener("click", async () => {
  const value = $("server").value.trim().replace(/\/+$/, "") || DEFAULT_SERVER;
  if (!/^https?:\/\//.test(value)) return say("result", "כתובת צריכה להתחיל ב-https://", "bad");
  const name = $("bot").value.trim().replace(/^@/, "") || DEFAULT_BOT;
  if (!/^\w{5,32}$/.test(name)) return say("result", "שם בוט לא תקין", "bad");
  await chrome.storage.sync.set({ server: value, bot: name });
  location.reload();
});
start();
