/* global browser, TCC, TCC_CONFIG */
"use strict";
const $ = (id) => document.getElementById(id);
let tab, host, site, store;

async function load() {
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  host = TCC.hostFromUrl((tab && tab.url) || "");
  site = host ? TCC.getSite(host) : "";
  store = (tab && tab.cookieStoreId) || "firefox-default";
  const hasPerm = await browser.permissions.contains({ origins: ["<all_urls>"] });
  $("perm").style.display = hasPerm ? "none" : "block";
  await render();
}

function setStatus(cls, strong, rest) {
  const st = $("status");
  st.textContent = "";
  const sp = document.createElement("span");
  sp.className = cls;
  sp.textContent = strong;
  st.appendChild(sp);
  if (rest) st.appendChild(document.createTextNode(rest));
}

async function render() {
  const { settings = {}, lists = [], stats = {} } = await browser.storage.local.get(["settings", "lists", "stats"]);
  $("enabled").checked = settings.enabled !== false;
  $("site").textContent = site || "(no website in this tab)";
  const keeps = await browser.runtime.sendMessage({ type: "getSessionKeeps" });
  const entry = site ? TCC.findListEntry(lists, host, store) : null;
  const sess = site ? TCC.findListEntry((keeps || []).map((k) => ({ expression: k.expression, list: "session", container: k.container })), host, store) : null;
  const st = $("status");
  if (!site) {
    st.textContent = "";
    $("keep").disabled = $("session").disabled = true;
  } else if (entry && entry.list === "keep") {
    setStatus("keep", "Kept always.", " Cookies stay after you close it.");
    $("keep").textContent = "Stop keeping";
  } else if ((entry && entry.list === "session") || sess) {
    setStatus("session", "Kept until Firefox restarts.", "");
    $("session").textContent = "Stop keeping";
  } else {
    const d = settings.delaySec || 15;
    setStatus("clean", "Cleaned " + d + " s after its last tab closes.", "");
  }
  const last = stats.lastSweep ? new Date(stats.lastSweep).toLocaleString() : "never";
  $("stats").textContent = (stats.cookiesDeleted || 0).toLocaleString() + " cookies deleted from " + (stats.sitesCleaned || 0).toLocaleString() + " sites. Last clean: " + last + ".";
}

async function toggleKeep(list) {
  const data = await browser.storage.local.get("lists");
  let lists = data.lists || [];
  const exists = lists.find((e) => e.expression === site && e.list === list);
  if (list === "session") {
    const keeps = (await browser.runtime.sendMessage({ type: "getSessionKeeps" })) || [];
    const on = !keeps.some((k) => k.expression === site) && !exists;
    if (exists) lists = lists.filter((e) => e !== exists);
    await browser.storage.local.set({ lists });
    await browser.runtime.sendMessage({ type: "setSessionKeep", expression: site, container: "*", on });
  } else {
    lists = lists.filter((e) => !(e.expression === site));
    if (!exists) lists.push({ expression: site, list: "keep", container: "*" });
    await browser.storage.local.set({ lists });
    await browser.runtime.sendMessage({ type: "setSessionKeep", expression: site, container: "*", on: false });
  }
  $("keep").textContent = "Keep always";
  $("session").textContent = "Keep until restart";
  await browser.runtime.sendMessage({ type: "refreshBadge", tabId: tab.id });
  await render();
}

$("keep").onclick = () => toggleKeep("keep");
$("session").onclick = () => toggleKeep("session");
$("clean").onclick = async () => {
  $("clean").disabled = true;
  const r = await browser.runtime.sendMessage({ type: "sweep" });
  $("clean").textContent = "Deleted " + ((r && r.deleted) || 0) + " cookies";
  setTimeout(() => { $("clean").textContent = "Clean closed sites now"; $("clean").disabled = false; }, 2500);
  await render();
};
$("enabled").onchange = async (e) => {
  const { settings = {} } = await browser.storage.local.get("settings");
  settings.enabled = e.target.checked;
  await browser.storage.local.set({ settings });
  await browser.runtime.sendMessage({ type: "refreshBadge", tabId: tab.id });
  await render();
};
$("grant").onclick = async () => {
  await browser.permissions.request({ origins: ["<all_urls>"] });
  window.close();
};
$("options").onclick = () => { browser.runtime.openOptionsPage(); window.close(); };
$("pro").onclick = async () => {
  const { stats = {} } = await browser.storage.local.get("stats");
  stats.proClicks = (stats.proClicks || 0) + 1;
  await browser.storage.local.set({ stats });
  // WHY: the click is counted only by the page visit on our site; the extension sends nothing itself.
  const v = browser.runtime.getManifest().version;
  browser.tabs.create({ url: TCC_CONFIG.PRO_URL + "?from=popup&v=" + encodeURIComponent(v) });
  window.close();
};
load();
