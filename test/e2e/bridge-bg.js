/* global browser */
// Test-only: copied into a temp build by run.js, never shipped.
// WHY: Firefox 161 WebDriver cannot run scripts in moz-extension pages, so tests reach the
// background through a content script on http://ctl.localhost.
browser.runtime.onMessage.addListener((m) => {
  if (!m || m.type !== "test") return undefined;
  return run(m);
});
async function run(m) {
  switch (m.op) {
    case "set": await browser.storage.local.set(m.data); return 1;
    case "get": return browser.storage.local.get(m.key);
    case "cookies": {
      const c = await browser.cookies.getAll({ storeId: m.storeId || "firefox-default", partitionKey: {} });
      return c.map((x) => x.name + (x.partitionKey && x.partitionKey.topLevelSite ? "@" + x.partitionKey.topLevelSite.replace(/^https?:\/\//, "").split(":")[0] : "")).sort();
    }
    case "containerTab": {
      const ci = await browser.contextualIdentities.create({ name: "Work", color: "blue", icon: "briefcase" });
      await browser.tabs.create({ url: m.url, cookieStoreId: ci.cookieStoreId });
      return ci.cookieStoreId;
    }
    default: return "unknown op";
  }
}
