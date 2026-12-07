// The popup: pick the address (the page, or a stream the page loaded), say where it goes in Jellyfin,
// and ask the studio to download it. The studio is behind Cloudflare Access: the browser's Access
// cookie goes with these requests, and the studio's per-launch API token is read from its phone page.

const DEFAULT_SERVER = "https://studio.mbs-home.org";
const $ = (id) => document.getElementById(id);
let server = DEFAULT_SERVER;
let token = "";
let pageUrl = "";
let series = [];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function say(text, kind = "") {
  $("result").textContent = text;
  $("result").className = `small ${kind}`;
}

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

function sourceRow(url, tag, checked) {
  return `<label class="source"><input type="radio" name="source" value="${esc(url)}" ${checked ? "checked" : ""}>
    <span><span class="tag">${esc(tag)}</span><div class="url">${esc(url.length > 160 ? `${url.slice(0, 157)}…` : url)}</div></span></label>`;
}

async function showSources(tab) {
  pageUrl = tab && /^https?:/.test(tab.url || "") ? tab.url : "";
  const session = await chrome.storage.session.get([`tab:${tab ? tab.id : -1}`, "picked"]);
  const streams = session[`tab:${tab ? tab.id : -1}`] || [];
  const picked = session.picked && Date.now() - session.picked.at < 120000 ? session.picked : null;
  if (session.picked) chrome.storage.session.remove("picked");
  if (tab) chrome.action.setBadgeText({ tabId: tab.id, text: streams.length ? String(streams.length) : "" });

  const rows = [];
  const seen = new Set();
  const add = (url, tag, checked) => { if (url && !seen.has(url)) { seen.add(url); rows.push(sourceRow(url, tag, checked)); } };
  if (picked && picked.url !== pageUrl) add(picked.url, "מהתפריט", true);
  add(pageUrl, "הדף הזה", !picked || picked.url === pageUrl);
  // Master playlists first: they hold every quality
  const ordered = [...streams].sort((a, b) => (b.url.includes("master") - a.url.includes("master")) || a.at - b.at);
  for (const s of ordered) add(s.url, `זרם ${s.type}`, false);
  $("sources").innerHTML = rows.join("") || `<p class="muted">אין כאן כתובת שאפשר לשלוח.</p>`;
  $("streams-help").textContent = streams.length
    ? "אם הדף עצמו לא יורד, נסה זרם שהדף טען (נשלח עם הדף כמפנה)."
    : "הפעל את הסרטון בדף כדי שהתוסף יראה גם את הזרם עצמו.";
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
    const { next } = await api(`/media/jellyfin/next?series=${encodeURIComponent(name)}&season=${encodeURIComponent($("season").value || 1)}`);
    $("episode-no").placeholder = `הבא בתור: ${next}`;
  } catch (_) { /* the hint is optional */ }
}

async function send() {
  const source = document.querySelector("input[name=source]:checked");
  if (!source) return say("בחר מה לשלוח", "bad");
  const url = source.value;
  const kind = chosenKind();
  const body = {
    urls: url, destination: "jellyfin", jf_kind: kind, quality: $("quality").value,
    cookies: $("cookies").value, playlist: $("playlist").checked, subtitles: true,
    // A captured stream often plays only when asked for from its page
    referer: url !== pageUrl && pageUrl ? pageUrl : "",
  };
  if (kind === "episode") Object.assign(body, { jf_series: $("series").value.trim(), jf_season: $("season").value, jf_episode: $("episode-no").value });
  else Object.assign(body, { jf_title: $("title").value.trim(), jf_year: $("year").value });
  $("send").disabled = true;
  say("שולח…");
  try {
    await api("/media/download", { method: "POST", body });
    await chrome.storage.local.set({ last: { kind, series: body.jf_series || "", season: body.jf_season || "1", quality: body.quality } });
    say("ההורדה התחילה באולפן. הפרק יופיע בג'ליפין כמה דקות אחרי שתסתיים.", "ok");
    $("episode-no").value = "";
    nextHint();
  } catch (err) {
    say(err.message === "login" ? "החיבור לאולפן פג. פתח את האולפן והתחבר מחדש." : err.message, "bad");
  } finally {
    $("send").disabled = false;
  }
}

async function start() {
  const saved = await chrome.storage.sync.get("server");
  server = (saved.server || DEFAULT_SERVER).replace(/\/+$/, "");
  $("server").value = server;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await showSources(tab);

  try {
    await readToken();
  } catch (_) {
    $("login").hidden = false;
    $("state").textContent = "לא מחובר";
    return;
  }
  let media;
  try {
    media = await api("/media");
  } catch (err) {
    $("login").hidden = false;
    $("state").textContent = err.message === "login" ? "לא מחובר" : err.message;
    return;
  }
  if (!media.jellyfin) {
    $("state").textContent = "היעד ג'ליפין כבוי בשרת";
    return;
  }
  $("state").textContent = "מחובר";
  $("form").hidden = false;

  $("cookies").innerHTML += media.cookies.map((c) => `<option value="${esc(c.id)}">${esc(c.id)}${c.expired ? " (פג תוקף)" : ""}</option>`).join("");
  const host = (() => { try { return new URL(pageUrl).hostname; } catch (_) { return ""; } })();
  const match = media.cookies.find((c) => !c.expired && (c.domains || []).some((d) => host === d || host.endsWith(`.${d}`)));
  if (match) $("cookies").value = match.id;

  const { last } = await chrome.storage.local.get("last");
  if (last) {
    document.querySelector(`input[name=kind][value=${last.kind === "movie" ? "movie" : "episode"}]`).checked = true;
    $("series").value = last.series || "";
    $("season").value = last.season || "1";
    $("quality").value = last.quality || "best";
  }
  showKind();
  try {
    series = (await api("/media/jellyfin")).series || [];
    $("series-list").innerHTML = series.map((s) => `<option value="${esc(s.name)}">`).join("");
  } catch (_) { /* typing a name still works */ }
  nextHint();
}

document.querySelectorAll("input[name=kind]").forEach((r) => r.addEventListener("change", showKind));
$("series").addEventListener("change", () => {
  const known = series.find((s) => s.name === $("series").value.trim());
  if (known) $("season").value = known.season;
  nextHint();
});
$("season").addEventListener("change", nextHint);
$("send").addEventListener("click", send);
$("open-studio").addEventListener("click", () => chrome.tabs.create({ url: `${server}/` }));
$("save-server").addEventListener("click", async () => {
  const value = $("server").value.trim().replace(/\/+$/, "") || DEFAULT_SERVER;
  if (!/^https?:\/\//.test(value)) return say("כתובת צריכה להתחיל ב-https://", "bad");
  await chrome.storage.sync.set({ server: value });
  location.reload();
});
start();
