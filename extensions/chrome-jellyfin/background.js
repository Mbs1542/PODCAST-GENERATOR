// Watches each tab's network for video streams (HLS .m3u8, DASH .mpd, plain .mp4/.webm), so the
// popup can offer the real stream when the page itself is not a link yt-dlp understands.
// Kept in storage.session: a Manifest V3 worker is stopped when idle and loses its variables.

const STREAM_RE = /\.(m3u8|mpd|mp4|webm|m4v)(?:[?#]|$)/i;
const SKIP_RE = /(\/ads?\/|doubleclick|googlesyndication|\/segment|\.ts(?:[?#]|$)|init\.mp4|\/frag|chunk-)/i;
const MAX_PER_TAB = 15;

async function remember(tabId, url, type) {
  if (tabId < 0) return;
  const key = `tab:${tabId}`;
  const stored = (await chrome.storage.session.get(key))[key] || [];
  if (stored.some((s) => s.url === url)) return;
  // A master playlist is worth more than its variants; keep the first ones the page asked for
  stored.push({ url, type, at: Date.now() });
  await chrome.storage.session.set({ [key]: stored.slice(-MAX_PER_TAB) });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#7c3aed" });
  chrome.action.setBadgeText({ tabId, text: String(Math.min(stored.length, 99)) });
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const url = details.url;
    if (!STREAM_RE.test(url) || SKIP_RE.test(url) || url.startsWith("blob:")) return;
    remember(details.tabId, url, (url.match(STREAM_RE)[1] || "").toLowerCase());
  },
  { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "object"] },
);

// A new page in the tab: forget the old page's streams
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" && change.url) {
    chrome.storage.session.remove(`tab:${tabId}`);
    chrome.action.setBadgeText({ tabId, text: "" });
  }
});
chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(`tab:${tabId}`));

// Right click on a page, a link or a video: open the popup with that address chosen
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: "send", title: "שלח לג'ליפין", contexts: ["page", "link", "video"] });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = info.srcUrl && !info.srcUrl.startsWith("blob:") ? info.srcUrl : info.linkUrl || info.pageUrl;
  await chrome.storage.session.set({ picked: { url, tabId: tab ? tab.id : -1, pageUrl: info.pageUrl, at: Date.now() } });
  try {
    await chrome.action.openPopup();
  } catch (_) {
    // Older Chrome: the popup cannot be opened from here; it shows the choice the next time it opens
    if (tab) chrome.action.setBadgeText({ tabId: tab.id, text: "!" });
  }
});
