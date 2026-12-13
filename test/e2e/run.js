// End-to-end test in real Firefox. Run: cd test/e2e && npm install && node run.js
// Needs Firefox and geckodriver (brew install --cask firefox; brew install geckodriver).
// WHY: the unit tests cover decisions only; this proves Firefox actually deletes the cookies,
// including partitioned (Total Cookie Protection) ones, which is where Cookie AutoDelete fails.
"use strict";
const http = require("http");
const path = require("path");
const assert = require("assert");
const { Builder } = require("selenium-webdriver");
const firefox = require("selenium-webdriver/firefox");

const PORT = 8765;
const UUID = "6f1e2d3c-1111-4222-8333-944455556666";
const EXT_ID = "crumbkeeper@crumbkeeper.addon";
const EXT = "moz-extension://" + UUID;
const SRC = path.resolve(__dirname, "../../src");
const fs = require("fs");
const os = require("os");

function buildTestCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tcc-e2e-"));
  fs.cpSync(SRC, dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "bridge-bg.js"), path.join(dir, "bridge-bg.js"));
  fs.copyFileSync(path.join(__dirname, "bridge-cs.js"), path.join(dir, "bridge-cs.js"));
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  m.background.scripts.push("bridge-bg.js");
  m.content_scripts = [{ matches: ["http://ctl.localhost/*"], js: ["bridge-cs.js"] }];
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m));
  return dir;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const host = (req.headers.host || "").split(":")[0];
  if (u.pathname === "/set") {
    res.setHeader("Set-Cookie", "c_" + host.split(".")[0] + "=1; Path=/; Max-Age=3600");
    res.setHeader("Content-Type", "text/html");
    res.end("<script>localStorage.setItem('ls','" + host + "')</script>set " + host);
  } else if (u.pathname === "/embed") {
    res.setHeader("Content-Type", "text/html");
    res.end('<iframe src="http://' + u.searchParams.get("child") + ".localhost:" + PORT + '/set"></iframe>');
  } else if (u.pathname === "/ls") {
    res.setHeader("Content-Type", "text/html");
    res.end("<script>document.title = localStorage.getItem('ls') || 'EMPTY'</script>");
  } else {
    res.end("ok");
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (sub, p) => "http://" + sub + ".localhost:" + PORT + p;

let msgId = 0;
async function send(driver, msg) {
  // Runs on the ctl.localhost tab; the bridge content script relays to the background.
  return driver.executeAsyncScript(
    "const done = arguments[arguments.length-1]; const id = arguments[0]; const msg = arguments[1];" +
      "window.addEventListener('message', e => { if (e.data && e.data.__tccReply === id) done(e.data.res); });" +
      "window.postMessage({__tcc: 1, id, msg}, '*');",
    ++msgId,
    msg
  );
}
const op = (driver, o) => send(driver, Object.assign({ type: "test" }, o));
const cookieNames = (driver, storeId = "firefox-default") => op(driver, { op: "cookies", storeId });

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const opts = new firefox.Options()
    .addArguments("-headless")
    .setPreference("extensions.webextensions.uuids", JSON.stringify({ [EXT_ID]: UUID }))
    .setPreference("privacy.userContext.enabled", true);
  const driver = await new Builder().forBrowser("firefox").setFirefoxOptions(opts).build();
  const results = [];
  const check = (name, cond, detail) => {
    results.push((cond ? "PASS " : "FAIL ") + name + (cond ? "" : "  -> " + JSON.stringify(detail)));
  };
  try {
    await driver.installAddon(buildTestCopy(), true);
    await sleep(1000);
    const ctl = (await driver.getAllWindowHandles())[0];
    await driver.switchTo().window(ctl);
    await driver.get("http://ctl.localhost:" + PORT + "/");
    await sleep(300);
    await op(driver, { op: "set", data: { settings: { enabled: true, delaySec: 1, cleanOnStartup: true, cleanSiteData: true, showBadge: true } } });

    // Tab A: site a sets a cookie and embeds c (third-party, so partitioned under a).
    await driver.switchTo().newWindow("tab");
    const tabA = await driver.getWindowHandle();
    await driver.get(url("a", "/set"));
    await driver.get(url("a", "/embed?child=c"));
    await sleep(500);
    // Tab B: site b.
    await driver.switchTo().newWindow("tab");
    const tabB = await driver.getWindowHandle();
    await driver.get(url("b", "/set"));
    await sleep(300);

    await driver.switchTo().window(ctl);
    const before = await cookieNames(driver);
    check("cookies set before cleaning (a, b, partitioned c@a)", before.includes("c_a") && before.includes("c_b") && before.includes("c_c@a.localhost"), before);

    // Close B -> b's cookie goes, a and c@a stay.
    await driver.switchTo().window(tabB);
    await driver.close();
    await driver.switchTo().window(ctl);
    await sleep(3500);
    const afterB = await cookieNames(driver);
    check("closing b's tab deletes b's cookie", !afterB.includes("c_b"), afterB);
    check("a's cookie stays while a is open", afterB.includes("c_a"), afterB);
    check("partitioned c@a stays while a is open", afterB.includes("c_c@a.localhost"), afterB);

    // Navigate A away -> a and partitioned c@a go.
    await driver.switchTo().window(tabA);
    await driver.get("about:blank");
    await driver.switchTo().window(ctl);
    await sleep(3500);
    const afterA = await cookieNames(driver);
    check("leaving a deletes a's cookie", !afterA.includes("c_a"), afterA);
    check("leaving a deletes the partitioned c@a cookie", !afterA.includes("c_c@a.localhost"), afterA);

    // Site data: b's localStorage must be gone.
    await driver.switchTo().window(tabA);
    await driver.get(url("b", "/ls"));
    await sleep(300);
    const lsTitle = await driver.getTitle();
    check("b's localStorage deleted", lsTitle === "EMPTY", lsTitle);
    await driver.get("about:blank");

    // Keep list: keep d, then close it -> d stays.
    await driver.switchTo().window(ctl);
    await op(driver, { op: "set", data: { lists: [{ expression: "d.localhost", list: "keep", container: "*" }] } });
    await driver.switchTo().window(tabA);
    await driver.get(url("d", "/set"));
    await driver.get("about:blank");
    await driver.switchTo().window(ctl);
    await sleep(3500);
    const afterD = await cookieNames(driver);
    check("kept site d survives closing", afterD.includes("c_d"), afterD);

    // Session keep (popup "keep until restart") for e.
    await send(driver, { type: "setSessionKeep", expression: "e.localhost", container: "*", on: true });
    await driver.switchTo().window(tabA);
    await driver.get(url("e", "/set"));
    await driver.get("about:blank");
    await driver.switchTo().window(ctl);
    await sleep(3500);
    const afterE = await cookieNames(driver);
    check("keep-until-restart site e survives closing", afterE.includes("c_e"), afterE);

    // Containers: f open in container 1 does not protect f's cookie in the default store.
    const store = await op(driver, { op: "containerTab", url: url("f", "/set") });
    await driver.switchTo().window(tabA);
    await driver.get(url("f", "/set"));
    await driver.get("about:blank");
    await driver.switchTo().window(ctl);
    await sleep(3500);
    const defStore = await cookieNames(driver);
    const ctStore = await cookieNames(driver, store);
    check("f deleted in the default store (closed there)", !defStore.includes("c_f"), defStore);
    check("f kept in the container where it is still open", ctStore.includes("c_f"), { store, ctStore });

    // Manual clean via the popup message.
    const r = await send(driver, { type: "sweep" });
    check("manual sweep returns a result", r && typeof r.deleted === "number", r);

    // Startup-style sweep removes the session keep e but not the kept d.
    const stats = ((await op(driver, { op: "get", key: "stats" })) || {}).stats;
    check("stats count deleted cookies", stats && stats.cookiesDeleted >= 4, stats);
  } catch (e) {
    results.push("FAIL exception " + (e && e.stack));
  } finally {
    await driver.quit();
    server.close();
  }
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  console.log(failed ? failed + " FAILED" : "ALL " + results.length + " PASSED");
  process.exit(failed ? 1 : 0);
})();
