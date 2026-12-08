// Classic script. Pass { ui: state.ui, syncCode: state.syncCode,
// profileId: accountProfile?.id ?? null }; only null explicitly selects guest mode.
(() => {
  "use strict";
  const prefix = "swingmate_private_cycle_v1:";
  const observations = ["Period day", "Period started", "Period ended"];

  function scope({ profileId, syncCode }) {
    if (typeof profileId === "string" && /^[a-f0-9]{64}$/.test(profileId)) {
      return prefix + "profile:" + profileId;
    }
    if (profileId === null && typeof syncCode === "string" && /^sm-[a-f0-9]{32}$/i.test(syncCode)) {
      return prefix + "device:" + syncCode;
    }
    return null;
  }

  // Serialize changes across tabs, including consent revocation and device wipes.
  function locked(action) {
    return navigator.locks.request(prefix, action);
  }

  function clearProfile(context) {
    const key = scope(context);
    if (!key || !navigator.locks) return Promise.resolve();
    return locked(() => localStorage.removeItem(key));
  }

  function clearDevice() {
    if (!navigator.locks) return Promise.resolve();
    return locked(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix)) localStorage.removeItem(key);
      }
    });
  }

  class CycleNotes extends HTMLElement {
    onStorage = event => {
      if (event.key === this.key || event.key === null) this.render();
    };

    connectedCallback() {
      window.addEventListener("storage", this.onStorage);
      this.render();
    }

    disconnectedCallback() {
      window.removeEventListener("storage", this.onStorage);
      this.replaceChildren();
    }

    readLog() {
      const raw = localStorage.getItem(this.key);
      if (raw === null) return null;
      const log = JSON.parse(raw);
      if (!log?.consent || !log.days || typeof log.days !== "object") {
        throw new Error("Invalid local log");
      }
      return log;
    }

    render(message = "") {
      const opened = this.querySelector("details")?.open ?? false;
      this.innerHTML = `<details class="tile"><summary>Private calendar options</summary>
        <p>Partner period log · manual entries only. No automatic Flo sync or predictions.
        Entries stay in this browser, outside SwingMate exports and cloud sync.
        Anyone using this profile on this device can view them.</p>
        <div class="cycle-controls"></div><p role="status"></p></details>`;
      this.firstElementChild.open = opened;
      const controls = this.querySelector(".cycle-controls");
      const status = this.querySelector('[role="status"]');
      status.textContent = message;
      const button = (label, action) => {
        const el = document.createElement("button");
        el.type = "button";
        el.textContent = label;
        el.onclick = async () => {
          el.disabled = true;
          try {
            const result = await locked(() => this.contains(el) && action());
            if (this.contains(el)) this.render(result || "");
          } catch {
            status.textContent = "Local storage unavailable. Change was not saved.";
            el.disabled = false;
          }
        };
        controls.append(el);
        return el;
      };
      const erase = () => {
        if (!window.confirm("Delete every period entry for this profile on this device and withdraw consent?")) return;
        localStorage.removeItem(this.key);
        return "All entries deleted. Log turned off.";
      };
      let log;
      try {
        log = this.readLog();
      } catch {
        status.textContent = "Cannot read this local log.";
        button("Delete all and turn off", erase);
        return;
      }
      if (!log) {
        controls.innerHTML = `<label><input type="checkbox" autocomplete="off">
          My partner has explicitly agreed to me recording their period dates on this device.</label>`;
        const consent = controls.querySelector("input");
        const enable = button("Enable local log", () => {
          if (consent.checked && !this.readLog()) {
            localStorage.setItem(this.key, JSON.stringify({ consent: crypto.randomUUID(), days: {} }));
            return "Local log enabled.";
          }
        });
        enable.disabled = true;
        consent.onchange = () => { enable.disabled = !consent.checked; };
        return;
      }

      const label = document.createElement("label");
      label.textContent = "Period entry for " + this.day + " ";
      const select = document.createElement("select");
      select.append(new Option("Choose an observation", ""));
      for (const observation of observations) select.append(new Option(observation, observation));
      select.value = log.days[this.day] || "";
      label.append(select);
      controls.append(label);
      const update = value => {
        const latest = this.readLog();
        if (latest?.consent !== log.consent) return "Consent changed. Entry was not saved.";
        if (latest.days[this.day] !== log.days[this.day]) return "Entry changed in another view. Review it before editing.";
        if (value) latest.days[this.day] = value;
        else delete latest.days[this.day];
        localStorage.setItem(this.key, JSON.stringify(latest));
        return value ? "Entry saved." : "Entry removed.";
      };
      const save = button("Save entry", () => observations.includes(select.value) && update(select.value));
      save.disabled = !select.value;
      select.onchange = () => { save.disabled = !select.value; };
      if (log.days[this.day]) button("Remove entry", () => update(null));
      button("Delete all and turn off", erase);
    }
  }

  customElements.define("swingmate-cycle-notes", CycleNotes);

  function mount(root, state) {
    root.querySelector("swingmate-cycle-notes")?.remove();
    const day = state.ui?.selectedDay;
    const key = scope(state);
    if (!key || !navigator.locks || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const date = new Date(day + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return;
    const panel = document.createElement("swingmate-cycle-notes");
    panel.className = "span-12";
    panel.key = key;
    panel.day = day;
    root.append(panel);
  }

  window.SwingMateCycleNotes = Object.freeze({ mount, clearProfile, clearDevice });
})();
