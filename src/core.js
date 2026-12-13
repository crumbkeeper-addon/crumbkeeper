// Pure logic: no browser APIs here, so test/core.test.js can run it under Node.
// Loaded after psl.js (globalThis.PSL_RULES).
(function (root) {
  "use strict";

  let pslIndex = null;

  function buildIndex(rules) {
    const normal = new Set();
    const wildcard = new Set();
    const exception = new Set();
    for (const r of rules) {
      if (r.startsWith("!")) exception.add(r.slice(1));
      else if (r.startsWith("*.")) wildcard.add(r.slice(2));
      else normal.add(r);
    }
    return { normal, wildcard, exception };
  }

  function isIp(host) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  }

  function normalizeHost(host) {
    if (!host) return "";
    host = String(host).trim().toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    host = host.replace(/^\.+/, "").replace(/\.+$/, "");
    return host;
  }

  // eTLD+1 ("site") of a hostname, following publicsuffix.org's algorithm.
  // Unknown TLDs fall back to the implicit "*" rule (last label is the suffix).
  function getSite(hostname) {
    const host = normalizeHost(hostname);
    if (!host) return "";
    if (isIp(host) || !host.includes(".")) return host;
    if (!pslIndex) pslIndex = buildIndex(root.PSL_RULES || []);
    const labels = host.split(".");
    let suffixLen = 1;
    for (let i = 0; i < labels.length; i++) {
      const candidate = labels.slice(i).join(".");
      const parent = labels.slice(i + 1).join(".");
      if (pslIndex.exception.has(candidate)) {
        suffixLen = labels.length - i - 1;
        break;
      }
      if (pslIndex.normal.has(candidate) || (parent && pslIndex.wildcard.has(parent))) {
        suffixLen = labels.length - i;
        break;
      }
    }
    if (suffixLen >= labels.length) return host; // the host is itself a public suffix
    return labels.slice(labels.length - suffixLen - 1).join(".");
  }

  function hostFromUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      return normalizeHost(u.hostname);
    } catch (e) {
      return "";
    }
  }

  // "host:port" when the URL has a non-default port, else the host.
  function hostPortFromUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      return u.host.toLowerCase();
    } catch (e) {
      return "";
    }
  }

  function stripPort(hostPort) {
    if (hostPort.startsWith("[")) return normalizeHost(hostPort.slice(0, hostPort.indexOf("]") + 1));
    const i = hostPort.lastIndexOf(":");
    return normalizeHost(i > -1 && hostPort.indexOf(":") === i ? hostPort.slice(0, i) : hostPort);
  }

  // List entry: { expression, list: "keep" | "session", container: "*" | cookieStoreId }
  // "example.com" and "*.example.com" both match example.com and every subdomain.
  // WHY: Cookie AutoDelete treated "example.com" as exact-host only, and users kept
  // getting logged out of login.example.com; keeping the whole domain is the safe side.
  // "/regex/" expressions are matched against the hostname as-is.
  function expressionMatches(expression, host) {
    if (!expression || !host) return false;
    const expr = expression.trim().toLowerCase();
    if (expr.length > 2 && expr.startsWith("/") && expr.endsWith("/")) {
      try {
        return new RegExp(expr.slice(1, -1)).test(host);
      } catch (e) {
        return false;
      }
    }
    const domain = normalizeHost(expr.replace(/^\*\./, ""));
    if (!domain) return false;
    return host === domain || host.endsWith("." + domain);
  }

  function findListEntry(lists, host, storeId) {
    let best = null;
    for (const e of lists || []) {
      if (e.container && e.container !== "*" && e.container !== storeId) continue;
      if (!expressionMatches(e.expression, host)) continue;
      // "keep" beats "session" when both match.
      if (!best || (best.list === "session" && e.list === "keep")) best = e;
    }
    return best;
  }

  function sessionKeepMatches(sessionKeeps, host, storeId) {
    return findListEntry(
      (sessionKeeps || []).map((s) => ({ expression: s.expression, list: "session", container: s.container })),
      host,
      storeId
    );
  }

  // openSites: Set of `${storeId}|${site}` built from every open http(s) tab.
  function siteKey(storeId, site) {
    return storeId + "|" + site;
  }

  function cookieHost(cookie) {
    return normalizeHost(cookie.domain);
  }

  function partitionTopSite(cookie) {
    const top = cookie.partitionKey && cookie.partitionKey.topLevelSite;
    if (top) return getSite(hostFromUrl(top) || top);
    if (cookie.firstPartyDomain) return getSite(cookie.firstPartyDomain);
    return "";
  }

  // Decide one cookie: returns { remove: bool, reason }.
  function judgeCookie(cookie, ctx) {
    const host = cookieHost(cookie);
    const site = getSite(host);
    const store = cookie.storeId || "firefox-default";
    const top = partitionTopSite(cookie);
    if (ctx.openSites.has(siteKey(store, site))) return { remove: false, reason: "open" };
    // WHY: a partitioned (third-party) cookie belongs to the page it was set under; while
    // that page is open, deleting it breaks the embed (e.g. a video player's state).
    if (top && ctx.openSites.has(siteKey(store, top))) return { remove: false, reason: "open-partition" };
    const listHit = findListEntry(ctx.lists, host, store) || (top && findListEntry(ctx.lists, top, store));
    if (listHit && listHit.list === "keep") return { remove: false, reason: "keep" };
    if (listHit && listHit.list === "session" && !ctx.startup) return { remove: false, reason: "session" };
    const sessionHit = sessionKeepMatches(ctx.sessionKeeps, host, store);
    if (sessionHit && !ctx.startup) return { remove: false, reason: "session" };
    return { remove: true, reason: "closed" };
  }

  function judgeHost(host, store, ctx) {
    return judgeCookie({ domain: host, storeId: store }, ctx);
  }

  function cookieUrl(cookie) {
    const host = cookieHost(cookie);
    const scheme = cookie.secure ? "https://" : "http://";
    return scheme + host + (cookie.path || "/");
  }

  // Cookie AutoDelete export: { "<storeId>": [ { expression, listType: "WHITE"|"GREY", storeId } ] }
  // Our export: { app: "crumbkeeper", version: 1, lists: [...], settings: {...} }
  function parseImport(text) {
    const data = JSON.parse(text);
    if (data && Array.isArray(data.lists)) { // app "crumbkeeper" (or "tab-cookie-cleaner" from the pre-brand build)
      return { lists: data.lists.filter((e) => e && e.expression).map(cleanEntry), settings: data.settings || null, source: "native" };
    }
    const out = [];
    if (data && typeof data === "object") {
      for (const [key, arr] of Object.entries(data)) {
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item || typeof item.expression !== "string") continue;
          const store = item.storeId || key || "*";
          out.push(
            cleanEntry({
              expression: item.expression,
              list: String(item.listType || "WHITE").toUpperCase() === "GREY" ? "session" : "keep",
              // WHY: CAD's "default" key means the non-container store.
              container: store === "default" ? "firefox-default" : store,
            })
          );
        }
      }
    }
    if (!out.length) throw new Error("No list entries found in this file.");
    return { lists: out, settings: null, source: "cookie-autodelete" };
  }

  function cleanEntry(e) {
    return {
      expression: String(e.expression).trim(),
      list: e.list === "session" ? "session" : "keep",
      container: e.container || "*",
    };
  }

  function dedupeLists(lists) {
    const seen = new Map();
    for (const e of lists) {
      const k = e.expression.toLowerCase() + "|" + e.container;
      const prev = seen.get(k);
      if (!prev || (prev.list === "session" && e.list === "keep")) seen.set(k, e);
    }
    return [...seen.values()];
  }

  const api = {
    getSite,
    hostFromUrl,
    hostPortFromUrl,
    stripPort,
    normalizeHost,
    expressionMatches,
    findListEntry,
    siteKey,
    judgeCookie,
    judgeHost,
    cookieUrl,
    parseImport,
    dedupeLists,
  };
  root.TCC = api;
  if (typeof module !== "undefined") module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
