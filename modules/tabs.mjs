// Zen Tab Wand — tab enumeration + DOM helpers.

import { closestFolderGroup, isUnsetLabel } from "./config.mjs";

export const getTabTitle = (tab) => {
  if (!tab?.isConnected) return "";
  const labelAttr = tab.getAttribute("label");
  if (labelAttr && labelAttr.trim()) return labelAttr.trim();
  const labelEl = tab.querySelector(".tab-label, .tab-text");
  return (labelEl?.textContent || "").trim();
};

// Resolve a tab's URL through whatever linked-browser handle is currently populated.
// Each fallback covers a different lifecycle moment:
//   tab.linkedBrowser      — normal steady-state (set after the browser binding loads)
//   tab._linkedBrowser     — Zen's pre-binding cache during early init
//   gBrowser.getBrowserForTab — API-style lookup; covers exotic tab types
export const getTabUrl = (tab) => {
  const browser =
    tab.linkedBrowser ||
    tab._linkedBrowser ||
    gBrowser?.getBrowserForTab?.(tab);
  return browser?.currentURI?.spec || "";
};

export const getHostname = (url) => {
  if (!url || url.startsWith("about:")) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

// ─── Page snippet for AI classification context ──────────────────────────────
//
// Fetches a tab's URL and extracts a structured signal block for the AI
// classifier: page type (article/video/product/profile/...), site brand,
// headings, description, keywords, and visible page text. This gives the LLM
// enough context to infer what each tab is for before sorting it.
//
// Fetches happen from chrome-privileged code with the user's cookie jar
// (credentials: "include"), so authed pages return the real content rather
// than a login wall. CORS doesn't apply at chrome scope.

const SNIPPET_MAX_CHARS = 1800;
const SNIPPET_FETCH_TIMEOUT_MS = 5000;
const SNIPPET_HTML_MAX_CHARS = 300000;
const SNIPPET_BODY_TEXT_MAX_CHARS = 1100;
const SNIPPET_CONCURRENCY = 6;
const SNIPPET_HOST_INTERVAL_MS = 500;
const SNIPPET_QUEUE_TIMEOUT_MS = 15000;
const SNIPPET_CACHE_TTL_MS = 5 * 60 * 1000;
const snippetCache = new Map();
const snippetPending = new Map();
const snippetHostCooldown = new Map();
const snippetHostNextStart = new Map();
const snippetActiveHosts = new Set();
const snippetQueue = [];
let snippetActiveCount = 0;
let snippetWakeTimer = null;

// Optional context must not flood a site or hold sorting up indefinitely.
// Schedule independent hosts fairly, serialize each host, and abandon queued
// reads after 15s so the classifier can still use the original title and URL.
const pumpSnippetQueue = () => {
  clearTimeout(snippetWakeTimer);
  snippetWakeTimer = null;
  const now = Date.now();
  for (let i = 0; i < snippetQueue.length;) {
    const job = snippetQueue[i];
    if (job.deadline <= now || (snippetHostCooldown.get(job.host) || 0) > now) {
      snippetQueue.splice(i, 1);
      job.resolve("");
      continue;
    }
    if (snippetActiveCount >= SNIPPET_CONCURRENCY || snippetActiveHosts.has(job.host) ||
        (snippetHostNextStart.get(job.host) || 0) > now) {
      i++;
      continue;
    }
    snippetQueue.splice(i, 1);
    snippetActiveCount++;
    snippetActiveHosts.add(job.host);
    snippetHostNextStart.set(job.host, now + SNIPPET_HOST_INTERVAL_MS);
    fetchSnippetNow(job.url, job.maxChars, job.host).then(job.resolve, () => job.resolve("")).finally(() => {
      snippetActiveCount--;
      snippetActiveHosts.delete(job.host);
      pumpSnippetQueue();
    });
  }
  if (snippetQueue.length) {
    let wakeAt = Math.min(...snippetQueue.map(job => job.deadline));
    if (snippetActiveCount < SNIPPET_CONCURRENCY) {
      for (const job of snippetQueue) {
        if (!snippetActiveHosts.has(job.host)) {
          wakeAt = Math.min(wakeAt, snippetHostNextStart.get(job.host) || now);
        }
      }
    }
    snippetWakeTimer = setTimeout(pumpSnippetQueue, Math.max(1, wakeAt - Date.now()));
  }
};

// Minimal HTML entity decoder — covers the entities that appear in meta tags.
const decodeHtmlEntities = (s) => s
  .replace(/&amp;/g, "&")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&apos;/g, "'")
  .replace(/&#x27;/g, "'")
  .replace(/&nbsp;/g, " ");

const cleanText = (s) =>
  decodeHtmlEntities(String(s || ""))
    .replace(/\s+/g, " ")
    .trim();

const truncate = (s, n) => {
  const text = cleanText(s);
  return text.length > n ? `${text.slice(0, n - 1).trim()}…` : text;
};

const extractMetaContent = (html, name) => {
  // Match either name="..." or property="..." with content before OR after,
  // so we work for both `<meta name="x" content="y">` and the reversed order.
  const patterns = [
    new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return decodeHtmlEntities(m[1]).trim();
  }
  return "";
};

// First <h1> — usually the page's main topic. Strip any nested tags from the
// captured content. Returns "" if no h1 present (e.g. SPAs that hydrate later,
// or sites that use h1 for the site logo / navigation only).
const extractFirstH1 = (html) => {
  const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (!m?.[1]) return "";
  return decodeHtmlEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
};

const firstMeta = (doc, selectors) => {
  for (const selector of selectors) {
    const value = doc.querySelector(selector)?.getAttribute("content");
    if (value && value.trim()) return cleanText(value);
  }
  return "";
};

const parseJsonLdItems = (doc) => {
  const out = [];
  const visit = (value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== "object") return;
    if (value["@graph"]) visit(value["@graph"]);
    out.push(value);
  };

  for (const node of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      visit(JSON.parse(node.textContent || ""));
    } catch {}
    if (out.length >= 8) break;
  }
  return out;
};

const jsonLdValue = (items, keys) => {
  for (const item of items) {
    for (const key of keys) {
      const value = item?.[key];
      if (Array.isArray(value)) {
        const joined = value
          .map((v) => typeof v === "string" ? v : v?.name)
          .filter(Boolean)
          .join(", ");
        if (joined) return cleanText(joined);
      } else if (typeof value === "string" && value.trim()) {
        return cleanText(value);
      } else if (value && typeof value === "object" && typeof value.name === "string") {
        return cleanText(value.name);
      }
    }
  }
  return "";
};

const collectHeadings = (doc) => {
  const seen = new Set();
  const headings = [];
  for (const node of doc.querySelectorAll("h1, h2, h3")) {
    const text = cleanText(node.textContent);
    const lower = text.toLowerCase();
    if (text.length < 3 || seen.has(lower)) continue;
    seen.add(lower);
    headings.push(text);
    if (headings.length >= 7) break;
  }
  return headings;
};

const collectVisibleText = (doc, maxChars = SNIPPET_BODY_TEXT_MAX_CHARS) => {
  const seen = new Set();
  const blocks = [];
  const selectors = [
    "article p",
    "main p",
    '[role="main"] p',
    "article li",
    "main li",
    '[role="main"] li',
    "p",
  ];

  for (const selector of selectors) {
    for (const node of doc.querySelectorAll(selector)) {
      const text = cleanText(node.textContent);
      const lower = text.toLowerCase();
      if (text.length < 35 || seen.has(lower)) continue;
      if (/^(cookie|privacy|subscribe|sign in|log in|accept all|advertisement)\b/i.test(text)) {
        continue;
      }
      seen.add(lower);
      blocks.push(text);
      if (blocks.join(" ").length >= maxChars || blocks.length >= 10) {
        return truncate(blocks.join(" "), maxChars);
      }
    }
  }
  return truncate(blocks.join(" "), maxChars);
};

// Pull a structured signal block instead of just the meta description. Each
// element is tagged ([type: ...], [site: ...], [topic: ...]) so the LLM can
// see them as distinct features rather than one blurry sentence. Empty
// strings drop out — small sites with no OG metadata still get whatever's
// available.
const extractSnippetFromHtml = (html, maxChars = SNIPPET_MAX_CHARS) => {
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(
        html.slice(0, SNIPPET_HTML_MAX_CHARS),
        "text/html"
      );
      doc.querySelectorAll("script:not([type='application/ld+json']), style, noscript, svg")
        .forEach((node) => node.remove());

      const jsonLd = parseJsonLdItems(doc);
      const desc =
        firstMeta(doc, [
          'meta[name="description"]',
          'meta[property="og:description"]',
          'meta[name="twitter:description"]',
        ]) ||
        jsonLdValue(jsonLd, ["description", "abstract"]);
      const type =
        firstMeta(doc, ['meta[property="og:type"]']) ||
        jsonLdValue(jsonLd, ["@type"]);
      const site =
        firstMeta(doc, [
          'meta[property="og:site_name"]',
          'meta[name="application-name"]',
        ]) ||
        jsonLdValue(jsonLd, ["publisher", "provider", "sourceOrganization"]);
      const title =
        firstMeta(doc, [
          'meta[property="og:title"]',
          'meta[name="twitter:title"]',
        ]) ||
        jsonLdValue(jsonLd, ["headline", "name"]) ||
        cleanText(doc.querySelector("title")?.textContent || "");
      const keywords =
        firstMeta(doc, ['meta[name="keywords"]']) ||
        jsonLdValue(jsonLd, ["keywords", "articleSection", "genre"]);
      const headings = collectHeadings(doc);
      const bodyMaxChars = Math.max(SNIPPET_BODY_TEXT_MAX_CHARS, Math.min(5200, maxChars - 700));
      const context = collectVisibleText(doc, bodyMaxChars);

      const parts = [];
      if (type) parts.push(`[type: ${truncate(type, 70)}]`);
      if (site) parts.push(`[site: ${truncate(site, 90)}]`);
      if (title) parts.push(`[title: ${truncate(title, 160)}]`);
      if (headings.length > 0) parts.push(`[headings: ${truncate(headings.join(" | "), 320)}]`);
      if (keywords) parts.push(`[keywords: ${truncate(keywords, 220)}]`);
      if (desc) parts.push(`[description: ${truncate(desc, 420)}]`);
      if (context) parts.push(`[context: ${context}]`);

      if (parts.length > 0) {
        return parts.join(" ").replace(/\s+/g, " ").slice(0, maxChars).trim();
      }
    } catch {}
  }

  const desc =
    extractMetaContent(html, "description") ||
    extractMetaContent(html, "og:description") ||
    extractMetaContent(html, "twitter:description");
  const ogType = extractMetaContent(html, "og:type");
  const ogSiteName = extractMetaContent(html, "og:site_name");
  const h1 = extractFirstH1(html);

  const parts = [];
  if (ogType) parts.push(`[type: ${ogType.slice(0, 30)}]`);
  if (ogSiteName) parts.push(`[site: ${ogSiteName.slice(0, 40)}]`);
  if (h1 && h1.toLowerCase() !== desc.toLowerCase()) {
    parts.push(`[topic: ${h1.slice(0, 100)}]`);
  }
  if (desc) parts.push(desc.slice(0, 250));

  if (parts.length === 0) return "";
  return parts.join(" ").replace(/\s+/g, " ").slice(0, maxChars).trim();
};

// Returns "" on any failure (404, timeout, network error, non-HTML response,
// no usable meta tag). Caller treats empty as "no snippet, fall back to title".
const fetchSnippetNow = async (url, maxChars, host) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SNIPPET_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: "include", // send the user's cookies so authed pages return real content
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    if (res.status === 429 || res.status === 403) {
      const retryAfter = (res.headers.get("retry-after") || "").trim();
      const retryAt = /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000
        : Date.parse(retryAfter);
      const minimumDelay = res.status === 403 ? SNIPPET_CACHE_TTL_MS : 60000;
      snippetHostCooldown.set(host, Math.max(Date.now() + minimumDelay, Number.isFinite(retryAt) ? retryAt : 0));
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return "";
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("html")) return "";
    const html = (await res.text()).slice(0, SNIPPET_HTML_MAX_CHARS);
    return extractSnippetFromHtml(html, maxChars);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
};

export const fetchPageSnippet = async (url, { maxChars = SNIPPET_MAX_CHARS } = {}) => {
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { return ""; }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) return "";
  parsedUrl.hash = "";
  const requestUrl = parsedUrl.href;
  const host = parsedUrl.hostname.toLowerCase();
  const key = `${maxChars}\u0000${requestUrl}`;
  const now = Date.now();
  const cached = snippetCache.get(key);
  if (cached && cached.expires > now) return cached.value;
  if (cached) snippetCache.delete(key);
  if ((snippetHostCooldown.get(host) || 0) > now) return "";
  if (snippetPending.has(key)) return snippetPending.get(key);

  const request = new Promise(resolve => {
    snippetQueue.push({ url: requestUrl, maxChars, host, deadline: now + SNIPPET_QUEUE_TIMEOUT_MS, resolve });
  }).then(value => {
    if (snippetCache.size >= 1000) snippetCache.delete(snippetCache.keys().next().value);
    snippetCache.set(key, { value, expires: Date.now() + (value ? SNIPPET_CACHE_TTL_MS : 30000) });
    return value;
  }).finally(() => snippetPending.delete(key));
  snippetPending.set(key, request);
  pumpSnippetQueue();
  return request;
};

/**
 * Snapshot eligible tabs in the active workspace.
 *
 * @returns { workspaceId, tabs } where each tab is:
 *   {
 *     id: number,           // positional index within this snapshot — NOT a stable tab id
 *     title: string,
 *     url: string,
 *     hostname: string,     // www.-stripped; "" for about:* URLs
 *     currentGroup: string | null,  // label of the tab-group it's currently in, or null
 *     _tab: <tab>           // live DOM element. underscore convention: "internal/not-serializable"
 *                           //   — callers may mutate via gBrowser.* APIs but should never
 *                           //     JSON.stringify a tab info object directly.
 *   }
 *
 * Grouped tabs ARE included — Pass 1 may want to move them between groups when their
 * current placement disagrees with the rules. Filters out: pinned, empty (placeholder),
 * glance, essential, and tabs from other workspaces.
 */
export const isGroupableTab = (tab, workspaceId = null) => {
  if (!tab?.isConnected || tab.pinned || tab.hasAttribute("pinned")) return false;
  if (workspaceId && tab.getAttribute("zen-workspace-id") !== workspaceId) return false;
  return !["zen-empty-tab", "zen-glance-tab", "zen-essential"].some(name => tab.hasAttribute(name));
};

export const getEligibleTabs = () => {
  const workspaceId = window.gZenWorkspaces?.activeWorkspace;
  if (!workspaceId || typeof gBrowser === "undefined" || !gBrowser.tabs) {
    return { workspaceId: null, tabs: [] };
  }

  const tabs = Array.from(gBrowser.tabs)
    .filter((tab) => isGroupableTab(tab, workspaceId))
    .map((tab, idx) => {
      const url = getTabUrl(tab);
      const currentGroupEl = closestFolderGroup(tab);
      const rawLabel = currentGroupEl?.getAttribute("label") || "";
      return {
        id: idx,
        title: getTabTitle(tab) || "(untitled)",
        url,
        hostname: getHostname(url),
        currentGroup: isUnsetLabel(rawLabel) ? null : rawLabel,
        _tab: tab,
      };
    });

  return { workspaceId, tabs };
};

// Cached DOM lookups for the toolbar button injection points.
// Invalidate on workspace changes (the active workspace's separator changes).
export const domCache = {
  separators: null,
  commandSet: null,

  getSeparators() {
    if (!this.separators || !this.separators.length) {
      this.separators = document.querySelectorAll(".pinned-tabs-container-separator");
    }
    return this.separators;
  },

  getCommandSet() {
    if (!this.commandSet) {
      this.commandSet = document.querySelector("commandset#zenCommandSet");
    }
    return this.commandSet;
  },

  invalidate() {
    this.separators = null;
    this.commandSet = null;
  },
};
