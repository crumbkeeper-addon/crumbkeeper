// Run: node --test test/
"use strict";
const test = require("node:test");
const assert = require("node:assert");
require("../src/psl.js");
const T = require("../src/core.js");

test("getSite follows the public suffix list", () => {
  assert.strictEqual(T.getSite("www.example.com"), "example.com");
  assert.strictEqual(T.getSite("a.b.example.co.uk"), "example.co.uk");
  assert.strictEqual(T.getSite("foo.github.io"), "foo.github.io");
  assert.strictEqual(T.getSite(".accounts.google.com"), "google.com");
  assert.strictEqual(T.getSite("localhost"), "localhost");
  assert.strictEqual(T.getSite("192.168.1.10"), "192.168.1.10");
  assert.strictEqual(T.getSite("www.ck"), "www.ck"); // exception rule !www.ck
  assert.strictEqual(T.getSite("a.b.unknowntld"), "b.unknowntld");
  assert.strictEqual(T.getSite("xn--mgbaam7a8h.example.xn--mgbaam7a8h"), "example.xn--mgbaam7a8h"); // .امارات punycode
});

test("expressions match the domain and its subdomains, regex supported", () => {
  assert.ok(T.expressionMatches("example.com", "example.com"));
  assert.ok(T.expressionMatches("example.com", "login.example.com"));
  assert.ok(T.expressionMatches("*.example.com", "example.com"));
  assert.ok(!T.expressionMatches("example.com", "badexample.com"));
  assert.ok(T.expressionMatches("/^mail\\./", "mail.proton.me"));
  assert.ok(!T.expressionMatches("/[/", "x.com"));
});

function ctx(open, lists = [], sessionKeeps = [], startup = false) {
  return { openSites: new Set(open.map(([s, site]) => T.siteKey(s, site))), lists, sessionKeeps, startup };
}

test("cookies of open sites stay, closed sites go", () => {
  const c = ctx([["firefox-default", "example.com"]]);
  assert.strictEqual(T.judgeCookie({ domain: ".www.example.com", storeId: "firefox-default" }, c).remove, false);
  assert.strictEqual(T.judgeCookie({ domain: "tracker.net", storeId: "firefox-default" }, c).remove, true);
});

test("containers are separate: an open site in one container does not protect another", () => {
  const c = ctx([["firefox-container-1", "example.com"]]);
  assert.strictEqual(T.judgeCookie({ domain: "example.com", storeId: "firefox-container-1" }, c).remove, false);
  assert.strictEqual(T.judgeCookie({ domain: "example.com", storeId: "firefox-default" }, c).remove, true);
});

test("partitioned cookies stay while their top-level site is open, go after", () => {
  const cookie = { domain: "youtube.com", storeId: "firefox-default", partitionKey: { topLevelSite: "https://example.com" } };
  assert.strictEqual(T.judgeCookie(cookie, ctx([["firefox-default", "example.com"]])).remove, false);
  assert.strictEqual(T.judgeCookie(cookie, ctx([])).remove, true);
});

test("keep list and container-scoped entries", () => {
  const lists = [
    { expression: "github.com", list: "keep", container: "*" },
    { expression: "bank.com", list: "keep", container: "firefox-container-2" },
    { expression: "news.com", list: "session", container: "*" },
  ];
  assert.strictEqual(T.judgeCookie({ domain: "api.github.com", storeId: "firefox-default" }, ctx([], lists)).remove, false);
  assert.strictEqual(T.judgeCookie({ domain: "bank.com", storeId: "firefox-container-2" }, ctx([], lists)).remove, false);
  assert.strictEqual(T.judgeCookie({ domain: "bank.com", storeId: "firefox-default" }, ctx([], lists)).remove, true);
  assert.strictEqual(T.judgeCookie({ domain: "news.com", storeId: "firefox-default" }, ctx([], lists)).remove, false);
  // Startup clean removes "until restart" sites but never "keep".
  assert.strictEqual(T.judgeCookie({ domain: "news.com", storeId: "firefox-default" }, ctx([], lists, [], true)).remove, true);
  assert.strictEqual(T.judgeCookie({ domain: "github.com", storeId: "firefox-default" }, ctx([], lists, [], true)).remove, false);
});

test("session keeps from the popup protect until startup", () => {
  const keeps = [{ expression: "shop.com", container: "*" }];
  assert.strictEqual(T.judgeCookie({ domain: "shop.com", storeId: "firefox-default" }, ctx([], [], keeps)).remove, false);
  assert.strictEqual(T.judgeCookie({ domain: "shop.com", storeId: "firefox-default" }, ctx([], [], keeps, true)).remove, true);
});

test("imports a Cookie AutoDelete export", () => {
  const cad = JSON.stringify({
    default: [
      { expression: "*.github.com", listType: "WHITE", storeId: "default", cleanAllCookies: true },
      { expression: "news.com", listType: "GREY", storeId: "default" },
    ],
    "firefox-container-1": [{ expression: "bank.com", listType: "WHITE", storeId: "firefox-container-1" }],
  });
  const r = T.parseImport(cad);
  assert.strictEqual(r.source, "cookie-autodelete");
  assert.deepStrictEqual(r.lists, [
    { expression: "*.github.com", list: "keep", container: "firefox-default" },
    { expression: "news.com", list: "session", container: "firefox-default" },
    { expression: "bank.com", list: "keep", container: "firefox-container-1" },
  ]);
  assert.throws(() => T.parseImport("{}"));
});

test("round-trips our own export and dedupes", () => {
  const own = JSON.stringify({ app: "crumbkeeper", version: 1, lists: [{ expression: "a.com", list: "keep", container: "*" }], settings: { delaySec: 30 } });
  const r = T.parseImport(own);
  assert.strictEqual(r.settings.delaySec, 30);
  const d = T.dedupeLists([
    { expression: "a.com", list: "session", container: "*" },
    { expression: "A.com", list: "keep", container: "*" },
  ]);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].list, "keep");
});

test("cookieUrl builds a removable URL", () => {
  assert.strictEqual(T.cookieUrl({ domain: ".example.com", secure: true, path: "/x" }), "https://example.com/x");
});

test("host:port helpers", () => {
  assert.strictEqual(T.hostPortFromUrl("http://b.localhost:8765/x"), "b.localhost:8765");
  assert.strictEqual(T.hostPortFromUrl("https://example.com/"), "example.com");
  assert.strictEqual(T.stripPort("b.localhost:8765"), "b.localhost");
  assert.strictEqual(T.stripPort("example.com"), "example.com");
  assert.strictEqual(T.stripPort("[::1]:8080"), "::1");
});
