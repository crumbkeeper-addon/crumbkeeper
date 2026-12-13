/* global browser, TCC */
"use strict";
const $ = (id) => document.getElementById(id);
const FIELDS = ["enabled", "delaySec", "cleanOnStartup", "cleanSiteData", "showBadge"];
const DEFAULTS = { enabled: true, delaySec: 15, cleanOnStartup: true, cleanSiteData: true, showBadge: true };
let containers = {};

function say(t) { $("msg").textContent = t; }

async function loadContainers() {
  try {
    for (const c of await browser.contextualIdentities.query({})) {
      containers[c.cookieStoreId] = c.name;
      const o = document.createElement("option");
      o.value = c.cookieStoreId; o.textContent = c.name;
      $("newContainer").appendChild(o);
    }
  } catch (e) { /* containers disabled */ }
}

async function render() {
  const { settings = {}, lists = [] } = await browser.storage.local.get(["settings", "lists"]);
  const s = Object.assign({}, DEFAULTS, settings);
  for (const f of FIELDS) {
    const el = $(f);
    if (el.type === "checkbox") el.checked = !!s[f]; else el.value = s[f];
  }
  const tb = $("rows");
  tb.textContent = "";
  lists.slice().sort((a, b) => a.expression.localeCompare(b.expression)).forEach((e) => {
    const tr = document.createElement("tr");
    const cells = [e.expression, e.list === "keep" ? "Always" : "Until restart", e.container === "*" ? "All" : (containers[e.container] || e.container)];
    for (const c of cells) { const td = document.createElement("td"); td.textContent = c; tr.appendChild(td); }
    const td = document.createElement("td");
    const b = document.createElement("button"); b.textContent = "Remove";
    b.onclick = async () => {
      const cur = (await browser.storage.local.get("lists")).lists || [];
      await browser.storage.local.set({ lists: cur.filter((x) => !(x.expression === e.expression && x.container === e.container && x.list === e.list)) });
      render();
    };
    td.appendChild(b); tr.appendChild(td); tb.appendChild(tr);
  });
  if (!lists.length) { const tr = document.createElement("tr"); const td = document.createElement("td"); td.colSpan = 4; td.className = "muted"; td.textContent = "Nothing kept yet: every site is cleaned when closed."; tr.appendChild(td); tb.appendChild(tr); }
}

for (const f of FIELDS) {
  $(f).addEventListener("change", async () => {
    const { settings = {} } = await browser.storage.local.get("settings");
    const el = $(f);
    settings[f] = el.type === "checkbox" ? el.checked : Math.min(3600, Math.max(1, parseInt(el.value, 10) || 15));
    await browser.storage.local.set({ settings: Object.assign({}, DEFAULTS, settings) });
    say("Saved.");
  });
}

$("addBtn").onclick = async () => {
  const expr = $("newExpr").value.trim();
  if (!expr) return;
  const cur = (await browser.storage.local.get("lists")).lists || [];
  cur.push({ expression: expr, list: $("newList").value, container: $("newContainer").value });
  await browser.storage.local.set({ lists: TCC.dedupeLists(cur) });
  $("newExpr").value = "";
  say("Added " + expr + ".");
  render();
};

$("importBtn").onclick = async () => {
  const f = $("file").files[0];
  if (!f) { say("Choose a file first."); return; }
  try {
    const parsed = TCC.parseImport(await f.text());
    const cur = (await browser.storage.local.get("lists")).lists || [];
    const merged = TCC.dedupeLists(cur.concat(parsed.lists));
    const update = { lists: merged };
    if (parsed.settings) update.settings = Object.assign({}, DEFAULTS, parsed.settings);
    await browser.storage.local.set(update);
    say("Imported " + parsed.lists.length + " entries" + (parsed.source === "cookie-autodelete" ? " from Cookie AutoDelete" : "") + ". Your list now has " + merged.length + ".");
    render();
  } catch (e) {
    say("Could not import: " + e.message);
  }
};

$("exportBtn").onclick = async () => {
  const { settings = {}, lists = [] } = await browser.storage.local.get(["settings", "lists"]);
  const blob = new Blob([JSON.stringify({ app: "crumbkeeper", version: 1, lists, settings }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "crumbkeeper-list.json"; a.click();
};

loadContainers().then(render);
