/* global browser */
window.addEventListener("message", async (e) => {
  if (!e.data || !e.data.__tcc) return;
  let res;
  try { res = await browser.runtime.sendMessage(e.data.msg); } catch (err) { res = "ERR " + err; }
  window.postMessage({ __tccReply: e.data.id, res }, "*");
});
