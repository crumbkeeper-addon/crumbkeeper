/* global browser, TCC */
"use strict";

const DEFAULT_SETTINGS = {
  enabled: true,
  delaySec: 15,
  cleanOnStartup: true,
  cleanSiteData: true,
  showBadge: true,
};
const SWEEP_ALARM = "tcc-sweep";
const DEFAULT_STORE = "firefox-default";

async function getState() {
  const s = await browser.storage.local.get(["settings", "lists", "stats", "seenHosts"]);
  return {
    settings: Object.assign({}, DEFAULT_SETTINGS, s.settings || {}),
    lists: s.lists || [],
    stats: Object.assign({ cookiesDeleted: 0, sitesCleaned: 0, sweeps: 0, lastSweep: 0, proClicks: 0 }, s.stats || {}),
    seenHosts: s.seenHosts || {},
  };
}

async function getSessionKeeps() {
  // WHY: storage.session is wiped when the browser quits, which is exactly
  // "keep until restart"; no startup bookkeeping needed.
  const s = await browser.storage.session.get("sessionKeeps");
  return s.sessionKeeps || [];
}

async function openSiteSet() {
  const tabs = await browser.tabs.query({});
  const set = new Set();
  for (const t of tabs) {
    const host = TCC.hostFromUrl(t.url || t.pendingUrl || "");
    if (!host) continue;
    set.add(TCC.siteKey(t.cookieStoreId || DEFAULT_STORE, TCC.getSite(host)));
  }
  return set;
}

async function allCookieStores() {
  const ids = new Set([DEFAULT_STORE]);
  try {
    for (const s of await browser.cookies.getAllCookieStores()) ids.add(s.id);
  } catch (e) {
    /* ignore */
  }
  try {
    for (const c of await browser.contextualIdentities.query({})) ids.add(c.cookieStoreId);
  } catch (e) {
    // WHY: contextualIdentities throws when containers are disabled; the default store still works.
  }
  return [...ids];
}

async function getCookies(storeId) {
  // WHY: partitionKey {} returns partitioned cookies too (Firefox 94+), and firstPartyDomain
  // null is required when First-Party Isolation / resistFingerprinting is on. Cookie
  // AutoDelete passes neither, which is why its users report "says deleted, cookies still there".
  const attempts = [
    { storeId, partitionKey: {}, firstPartyDomain: null },
    { storeId, partitionKey: {} },
    { storeId, firstPartyDomain: null },
    { storeId },
  ];
  let lastErr;
  for (const q of attempts) {
    try {
      return await browser.cookies.getAll(q);
    } catch (e) {
      lastErr = e;
    }
  }
  console.warn("cookies.getAll failed", storeId, lastErr);
  return [];
}

async function removeCookie(c) {
  const details = { url: TCC.cookieUrl(c), name: c.name, storeId: c.storeId };
  if (c.firstPartyDomain !== undefined) details.firstPartyDomain = c.firstPartyDomain;
  if (c.partitionKey) details.partitionKey = c.partitionKey;
  try {
    const r = await browser.cookies.remove(details);
    return !!r;
  } catch (e) {
    console.warn("cookie remove failed", details, e);
    return false;
  }
}

async function removeSiteData(hosts, storeId) {
  if (!hosts.length) return;
  const opts = { hostnames: hosts };
  if (storeId && storeId !== DEFAULT_STORE) opts.cookieStoreId = storeId;
  try {
    await browser.browsingData.remove(opts, { localStorage: true, indexedDB: true, serviceWorkers: true });
  } catch (e) {
    // WHY: older Firefox rejects hostnames for indexedDB/serviceWorkers; localStorage alone is supported widely.
    try {
      await browser.browsingData.removeLocalStorage(opts);
    } catch (e2) {
      console.warn("site data removal failed", hosts, e2);
    }
  }
}

let sweeping = null;

async function sweep({ startup = false, manual = false } = {}) {
  if (sweeping) return sweeping;
  sweeping = (async () => {
    const state = await getState();
    if (!state.settings.enabled && !manual) return { deleted: 0, sites: 0 };
    const ctx = {
      openSites: await openSiteSet(),
      lists: state.lists,
      sessionKeeps: startup ? [] : await getSessionKeeps(),
      startup,
    };
    let deleted = 0;
    const cleanedSites = new Set();
    const siteDataHosts = new Map(); // storeId -> Set(host)
    for (const storeId of await allCookieStores()) {
      for (const c of await getCookies(storeId)) {
        const verdict = TCC.judgeCookie(c, ctx);
        if (!verdict.remove) continue;
        if (await removeCookie(c)) {
          deleted++;
          const host = TCC.normalizeHost(c.domain);
          cleanedSites.add(c.storeId + "|" + TCC.getSite(host));
          if (!siteDataHosts.has(c.storeId)) siteDataHosts.set(c.storeId, new Set());
          siteDataHosts.get(c.storeId).add(host);
        }
      }
    }
    // Hosts that left site data but maybe no cookies (localStorage-only trackers, apps).
    const seen = state.seenHosts;
    for (const key of Object.keys(seen)) {
      const [storeId, hostPort] = key.split("|");
      const host = TCC.stripPort(hostPort);
      if (TCC.judgeHost(host, storeId, ctx).remove) {
        if (!siteDataHosts.has(storeId)) siteDataHosts.set(storeId, new Set());
        // WHY: Firefox's browsingData hostnames match host:port exactly; on a non-default
        // port the bare host deletes nothing (measured in the e2e test, Firefox 161).
        siteDataHosts.get(storeId).add(hostPort);
        siteDataHosts.get(storeId).add(host);
        cleanedSites.add(storeId + "|" + TCC.getSite(host));
        delete seen[key];
      }
    }
    if (state.settings.cleanSiteData) {
      for (const [storeId, hosts] of siteDataHosts) await removeSiteData([...hosts], storeId);
    }
    state.stats.cookiesDeleted += deleted;
    state.stats.sitesCleaned += cleanedSites.size;
    state.stats.sweeps += 1;
    state.stats.lastSweep = Date.now();
    state.stats.lastSweepDeleted = deleted;
    await browser.storage.local.set({ stats: state.stats, seenHosts: seen });
    return { deleted, sites: cleanedSites.size };
  })();
  try {
    return await sweeping;
  } finally {
    sweeping = null;
  }
}

async function scheduleSweep() {
  const { settings } = await getState();
  if (!settings.enabled) return;
  // WHY: an alarm survives the MV3 event page being suspended; setTimeout does not.
  browser.alarms.create(SWEEP_ALARM, { when: Date.now() + Math.max(1, settings.delaySec) * 1000 });
}

async function rememberHost(tab) {
  const host = TCC.hostPortFromUrl(tab.url || "");
  if (!host) return;
  const key = (tab.cookieStoreId || DEFAULT_STORE) + "|" + host;
  const { seenHosts = {} } = await browser.storage.local.get("seenHosts");
  if (seenHosts[key]) return;
  seenHosts[key] = 1;
  await browser.storage.local.set({ seenHosts });
}

async function updateBadge(tabId) {
  const { settings, lists } = await getState();
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch (e) {
    return;
  }
  const host = TCC.hostFromUrl(tab.url || "");
  let text = "";
  let color = "#6b7280";
  if (settings.showBadge && host) {
    const store = tab.cookieStoreId || DEFAULT_STORE;
    const entry = TCC.findListEntry(lists, host, store);
    const sessionHit = TCC.findListEntry(
      (await getSessionKeeps()).map((s) => ({ expression: s.expression, list: "session", container: s.container })),
      host,
      store
    );
    if (!settings.enabled) {
      text = "off";
    } else if (entry && entry.list === "keep") {
      text = "✓";
      color = "#15803d";
    } else if ((entry && entry.list === "session") || sessionHit) {
      text = "R";
      color = "#b45309";
    }
  }
  await browser.action.setBadgeText({ tabId, text });
  await browser.action.setBadgeBackgroundColor({ tabId, color });
}

browser.tabs.onRemoved.addListener(() => scheduleSweep());
browser.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url) {
    rememberHost(tab);
    // WHY: navigating a tab away from a site closes that site just like closing the tab.
    scheduleSweep();
  }
  if (info.url || info.status === "complete") updateBadge(tabId);
});
browser.tabs.onActivated.addListener(({ tabId }) => updateBadge(tabId));
browser.alarms.onAlarm.addListener((a) => {
  if (a.name === SWEEP_ALARM) sweep();
});
browser.runtime.onStartup.addListener(async () => {
  const { settings } = await getState();
  // WHY: restored tabs load first; sweeping 5 s later keeps their sites' cookies.
  if (settings.enabled && settings.cleanOnStartup) {
    browser.alarms.create("tcc-startup", { when: Date.now() + 5000 });
  }
});
browser.alarms.onAlarm.addListener((a) => {
  if (a.name === "tcc-startup") sweep({ startup: true });
});
browser.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    await browser.storage.local.set({ settings: DEFAULT_SETTINGS, installedAt: Date.now() });
    browser.runtime.openOptionsPage();
  }
});

// WHY: not an async listener. An async listener returns a promise for EVERY message, and
// Firefox answers with whichever listener resolves first, so unknown types must return
// undefined synchronously to let other listeners answer.
const HANDLED = new Set(["sweep", "refreshBadge", "setSessionKeep", "getSessionKeeps"]);
browser.runtime.onMessage.addListener((msg) => {
  if (!msg || !HANDLED.has(msg.type)) return undefined;
  return handleMessage(msg);
});

async function handleMessage(msg) {
  switch (msg.type) {
    case "sweep":
      return sweep({ manual: true });
    case "refreshBadge":
      if (msg.tabId) await updateBadge(msg.tabId);
      return true;
    case "setSessionKeep": {
      const keeps = await getSessionKeeps();
      const filtered = keeps.filter((k) => !(k.expression === msg.expression && k.container === msg.container));
      if (msg.on) filtered.push({ expression: msg.expression, container: msg.container });
      await browser.storage.session.set({ sessionKeeps: filtered });
      return true;
    }
    case "getSessionKeeps":
      return getSessionKeeps();
    default:
      return undefined;
  }
}
