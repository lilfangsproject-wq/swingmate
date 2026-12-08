/* Load before the inline app; initialise once after app state is available. */
globalThis.PartnerSync = (() => {
  "use strict";
  const tokenPattern = /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{40,220}$/;
  const button = (action, label) =>
    `<button type="button" class="btn btn-secondary btn-sm" data-partner-action="${action}">${label}</button>`;
  const heading = title => `<div class="tile-head"><h2>${title}</h2><button type="button" class="btn btn-secondary btn-sm" data-close-modal="1">Close</button></div>`;
  const interval = 5 * 60 * 1000;

  function create({ state, accountId, save, pushStateNow, render, openModal, closeModal, toast, copyText }) {
    let snapshot = null, pending = null, lastAttempt = null;
    const current = () => state().roster.partnerRoster?.availabilityToken;
    const identity = () => accountId() || state().syncCode;

    async function post(path, bearer, extraHeaders = {}) {
      const headers = { ...extraHeaders };
      if (bearer) headers.Authorization = "Bearer " + bearer;
      const response = await fetch("./api/partner/" + path, {
        method: "POST", cache: "no-store", redirect: "error", headers
      });
      if (!response.ok) throw Error("Partner sync unavailable");
      return response.json();
    }
    async function read(token) {
      if (!tokenPattern.test(token)) throw Error("Invalid link");
      const data = await post("read", token);
      if (!/^\d{4}-\d\d-\d\d$/.test(data.from) || !Number.isFinite(Date.parse(data.from)) ||
          !/^[01]{366}$/.test(data.bits)) throw Error("Invalid availability");
      return { token, from: Date.parse(data.from), bits: data.bits };
    }
    async function refresh(force) {
      const token = current();
      if (!token || pending?.token === token ||
          (!force && lastAttempt?.token === token && Date.now() - lastAttempt.time < interval)) return;
      const firstAttempt = lastAttempt?.token !== token;
      const task = { token };
      pending = task;
      lastAttempt = { token, time: Date.now() };
      let result = null;
      try { result = await read(token); } catch { /* Never show an unverified match. */ }
      if (task !== pending) return;
      pending = null;
      if (current() !== token) return;
      const changed = firstAttempt || snapshot?.token !== result?.token ||
        snapshot?.from !== result?.from || snapshot?.bits !== result?.bits;
      snapshot = result;
      if (changed && ["Today", "Roster", "R&R"].includes(state().tab)) render();
      if (force && !result) toast("Couldn’t refresh. Check your connection or ask for a new link.");
    }
    function isOff(date, partner) {
      if (!snapshot || snapshot.token !== partner?.availabilityToken) return false;
      return snapshot.bits[(Date.parse(date) - snapshot.from) / 86400000] === "1";
    }
    function controls() {
      const token = current();
      if (token) queueMicrotask(() => refresh(false));
      const status = !token ? "" : snapshot?.token === token ? "Comparing the next 366 days." :
        lastAttempt?.token === token && !pending ? "Partner availability unavailable." : "Loading partner availability…";
      return '<section aria-label="Partner availability"><div class="chips">' +
        button("share", "Share my availability") + button("add", token ? "Replace partner" : "Add partner") +
        (token ? button("refresh", "Refresh partner") + button("remove", "Remove partner") : "") +
        (state().roster.availabilityGeneration ? button("stop", "Stop sharing mine") : "") +
        '</div><p role="status" class="sub-txt">' + status + '</p></section>';
    }
    function showAdd(link = "") {
      openModal(heading("Add a partner") +
        '<form id="partner-sync-add"><div class="field"><label for="partner-sync-link">Partner’s availability link</label>' +
        '<input id="partner-sync-link" type="url" autocomplete="off" required></div>' +
        '<p class="sub-txt">Compare your days off. Adding someone doesn’t share your own availability.</p>' +
        '<button class="btn btn-primary" type="submit">Compare days off</button></form>');
      document.getElementById("partner-sync-link").value = link;
    }
    function invite() {
      if (!location.hash.startsWith("#availability=")) return;
      const link = location.href;
      history.replaceState(history.state, "", location.pathname + location.search);
      showAdd(link);
    }
    async function share(source) {
      const owner = identity();
      const roster = state().roster;
      if (!roster.availabilityGeneration) {
        roster.availabilityGeneration = crypto.randomUUID();
        save();
      }
      const generation = roster.availabilityGeneration;
      if (!await pushStateNow()) throw Error();
      if (identity() !== owner || roster !== state().roster || generation !== roster.availabilityGeneration) return;
      const result = await post("link", accountId() ? null : state().syncCode, { "X-Share-Generation": generation });
      if (identity() !== owner || generation !== state().roster.availabilityGeneration || !source.isConnected) return;
      if (!tokenPattern.test(result.token)) throw Error();
      openModal(heading("Share my availability") +
        '<p class="sub-txt">Anyone with this link can see which dates you are free over the next year. Your pay, shift times, flights and locations stay private.</p>' +
        '<div class="field"><label for="partner-outgoing">Read-only availability link</label><input id="partner-outgoing" readonly></div>' +
        button("copy", "Copy availability link"));
      document.getElementById("partner-outgoing").value = location.origin + location.pathname + "#availability=" + result.token;
      render();
    }
    document.addEventListener("click", async event => {
      const source = event.target.closest?.("[data-partner-action]");
      if (!source) return;
      const action = source.dataset.partnerAction;
      source.disabled = true;
      try {
        if (action === "share") await share(source);
        if (action === "copy") copyText(document.getElementById("partner-outgoing").value, "Availability link copied");
        if (action === "add") showAdd();
        if (action === "refresh") await refresh(true);
        if (action === "remove") {
          state().roster.partnerRoster = null;
          snapshot = pending = lastAttempt = null;
          save(); render();
        }
        if (action === "stop") {
          delete state().roster.availabilityGeneration;
          save();
          const synced = await pushStateNow();
          render();
          toast(synced ? "Sharing stopped. Existing links expire as sync propagates." :
            "Stop saved on this device. Existing links stay active until your changes sync.");
        }
      } catch { toast("Couldn’t share availability. Try again online."); }
      finally { source.disabled = false; }
    });
    document.addEventListener("submit", async event => {
      const form = event.target;
      if (form.id !== "partner-sync-add") return;
      event.preventDefault();
      const field = form.querySelector("input");
      const submit = form.querySelector("button");
      if (submit.disabled) return;
      const owner = identity(), original = field.value.trim();
      submit.disabled = true;
      try {
        const url = new URL(original);
        const token = url.hash.slice("#availability=".length);
        if (url.origin !== location.origin || !url.hash.startsWith("#availability=")) throw Error();
        const result = await read(token);
        if (!form.isConnected || form.closest("[inert]") || !form.getClientRects().length ||
            identity() !== owner || field.value.trim() !== original) return;
        pending = null;
        snapshot = result;
        lastAttempt = { token, time: Date.now() };
        state().roster.partnerRoster = { name: "Partner", availabilityToken: token };
        save(); closeModal(); render(); toast("Comparing shared days off");
      } catch { toast("Couldn’t read that availability link. Check the link and try again online."); }
      finally { submit.disabled = false; }
    });
    const visible = () => { if (!document.hidden && current()) refresh(false); };
    window.addEventListener("online", () => refresh(true));
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("hashchange", invite);
    setInterval(visible, interval);
    return { controls, isOff, invite };
  }
  return { create };
})();
