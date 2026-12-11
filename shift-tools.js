/* Load before the inline app. dayInfo is the app's flight-aware date resolver. */
globalThis.ShiftTools = (() => {
  "use strict";
  const dayMs = 86400000;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const dateOf = ms => new Date(ms).toISOString().slice(0, 10);
  const shiftDate = (date, days) => dateOf(Date.parse(date + "T00:00Z") + days * dayMs);
  const validDate = date => typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) &&
    Number.isFinite(Date.parse(date)) && dateOf(Date.parse(date)) === date;
  const inside = (start, end, time) => end > start ? time >= start && time < end :
    time >= start || time < end;

  const pairedFields = ["Start", "End", "Smoko", "Smoko2", "Smoko3"];
  const nightSwitch = '<label class="field"><span><input type="checkbox" data-mirror-night> Use day shift times for nights (+12 hours)</span></label>';

  function oppositeTime(time) {
    if (!clock.test(time)) return "";
    return String((Number(time.slice(0, 2)) + 12) % 24).padStart(2, "0") + time.slice(2);
  }

  function bindNightSwitch(form, hours) {
    const toggle = form.querySelector("[data-mirror-night]");
    toggle.checked = hours.mirrorNight ?? pairedFields.every(key =>
      !hours["night" + key] || hours["night" + key] === oppositeTime(hours["day" + key]));
    function refresh() {
      for (const key of pairedFields) {
        const day = form.elements.namedItem("day" + key);
        const night = form.elements.namedItem("night" + key);
        if (!day || !night) continue;
        night.readOnly = toggle.checked;
        if (toggle.checked) night.value = oppositeTime(day.value);
      }
    }
    toggle.onchange = refresh;
    form.addEventListener("input", e => { if (e.target.name?.startsWith("day")) refresh(); });
    refresh();
    return refresh;
  }

  function applyNightSwitch(form, hours) {
    hours.mirrorNight = form.querySelector("[data-mirror-night]").checked;
    if (hours.mirrorNight) for (const key of pairedFields) hours["night" + key] = oppositeTime(hours["day" + key]);
    return hours;
  }

  function breakTimes(hours, kind) {
    return [hours[kind + "Smoko"] ?? hours.smoko, hours[kind + "Smoko2"], hours[kind + "Smoko3"]].filter(Boolean);
  }

  // Empty day/night rows are allowed; never fill in an unspecified shift.
  function validateHours(hours) {
    for (const kind of ["day", "night"]) {
      const start = hours[kind + "Start"], end = hours[kind + "End"];
      const breaks = breakTimes({...hours, smoko: ""}, kind);
      if (!start && !end && !breaks.length) continue;
      if (!clock.test(start) || !clock.test(end) || start === end)
        return `Set different ${kind} shift start and finish times.`;
      if (new Set(breaks).size !== breaks.length) return `Choose different ${kind} break times.`;
      if (breaks.some(t => !clock.test(t) || !inside(start, end, t)))
        return `Set ${kind} smoko during the shift.`;
    }
    return "";
  }

  // Resolve site wall time to an instant, including fractional-hour offsets and DST.
  // A repeated clock time uses its first occurrence; a skipped clock time has no alarm.
  function siteClock(zone) {
    const format = new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone || undefined, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    });
    function wall(ms) {
      const parts = Object.fromEntries(format.formatToParts(ms).map(p => [p.type, p.value]));
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
    }
    function instant(date, time) {
      const key = date + "T" + time;
      const nominal = Date.parse(key + ":00Z");
      const candidates = [nominal - dayMs, nominal + dayMs].map(probe =>
        nominal - (Date.parse(wall(probe) + ":00Z") - probe));
      const match = candidates.sort((a, b) => a - b).find(ms => wall(ms) === key);
      return match ?? null;
    }
    return { instant, date: ms => wall(ms).slice(0, 10) };
  }

  function schedule(state, dayInfo, now = Date.now(), days = 90) {
    if (!Number.isInteger(days) || days < 1 || days > 366) throw RangeError("Use 1–366 days.");
    now = Number(now);
    const roster = state.roster, hours = roster.shiftHours || {};
    const site = siteClock(hours.timeZone);
    const today = site.date(now);
    const shifts = [];
    let missingHours = false;
    // Include yesterday's overnight shift when it continues into the window.
    for (let i = -1; i < days; i++) {
      const date = shiftDate(today, i);
      const edit = roster.shiftEdits?.[date];
      const kind = edit?.type ?? dayInfo(date).shiftType;
      if (kind !== "day" && kind !== "night") continue;
      const start = edit?.start ?? hours[kind + "Start"];
      const end = edit?.end ?? hours[kind + "End"];
      if (!clock.test(start) || !clock.test(end) || start === end) {
        if (i >= 0) missingHours = true;
        continue;
      }
      const nextDate = shiftDate(date, 1);
      const startMs = site.instant(date, start);
      const endMs = site.instant(end < start ? nextDate : date, end);
      if (startMs === null || endMs === null || endMs <= now || endMs <= startMs) continue;
      const breaks = breakTimes(hours, kind).filter(t => clock.test(t) && inside(start, end, t))
        .map(t => site.instant(t < start ? nextDate : date, t)).filter(Number.isFinite).sort((a,b) => a-b);
      shifts.push({ date, kind, start, end, startMs, endMs, breaks });
    }
    return { today, shifts, missingHours, through: shiftDate(today, days - 1) };
  }

  function countdown(plan, now = Date.now()) {
    const active = plan.shifts.filter(s => s.startMs <= now && now < s.endMs).pop();
    const next = plan.shifts.find(s => s.startMs > now);
    const shift = active || next || null;
    const target = active ? active.endMs : next?.startMs;
    const smokoMs = active ? active.breaks.find(at => at >= now) ?? null : null;
    return { phase: active ? "working" : next ? "upcoming" : plan.missingHours ? "unconfigured" : "off",
      shift, shiftRemainingMs: shift ? target - now : null, smokoMs, smokoRemainingMs: smokoMs == null ? null : smokoMs - now };
  }

  const stamp = ms => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  function reminders(plan, now = Date.now()) {
    return plan.shifts.flatMap(s => s.breaks.filter(at => at >= now).map(smokoMs => ({date:s.date, kind:s.kind, smokoMs}))).sort((a,b) => a.smokoMs-b.smokoMs);
  }
  // Bind to the chosen shift's reminder button. The adapter owns consent, subscription
  // and delivery; propagate rejection so the caller can offer the calendar alternative.
  async function requestSmokoPush(plan, date, subscribe, now = Date.now()) {
    const shift = reminders(plan, now).find(s => s.date === date);
    if (!shift) throw RangeError("No upcoming smoko on this shift.");
    return subscribe({ date, smokoMs: shift.smokoMs, times: shiftTimes(plan, date, now), kind: shift.kind });
  }
  function shiftTimes(plan, date, now) {
    return reminders(plan, now).filter(s => s.date === date).map(s => s.smokoMs);
  }
  function smokoICS(plan, now = Date.now(), date) {
    const shifts = reminders(plan, now).filter(s => date === undefined || s.date === date);
    if (!shifts.length) throw RangeError("No upcoming smoko alarms. Check your shift and smoko times.");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SwingMate//Smoko//EN", "CALSCALE:GREGORIAN"];
    for (const s of shifts) lines.push("BEGIN:VEVENT", `UID:smoko-${s.date}-${s.smokoMs}@swingmate`,
      `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(s.smokoMs)}`, "DURATION:PT1M",
      "SUMMARY:SwingMate smoko", "BEGIN:VALARM", "TRIGGER:PT0S", "ACTION:DISPLAY",
      "DESCRIPTION:Time for smoko", "END:VALARM", "END:VEVENT");
    return [...lines, "END:VCALENDAR", ""].join("\r\n");
  }

  // Extra overtime only, in addition to the recurring forecast. Snapshot its rate.
  function recordOvertime(state, date, hours, rate, multiplier) {
    if (!validDate(date)) throw RangeError("Choose a valid shift date.");
    if (rate == null && state.pay.mode === "hourly") rate = state.pay.hourlyRate;
    multiplier ??= state.pay.overtimeMultiplier;
    const positive = n => (typeof n === "number" || typeof n === "string") &&
      Number.isFinite(Number(n)) && Number(n) > 0;
    if (!positive(hours) || Number(hours) > 24 || !positive(rate) ||
        !positive(multiplier) || Number(multiplier) < 1)
      throw RangeError("Enter extra hours (up to 24), a positive hourly rate and a multiplier of at least 1.");
    const gross = Math.round(Number(hours) * Number(rate) * Number(multiplier) * 100) / 100;
    if (!Number.isSafeInteger(Math.round(gross * 100))) throw RangeError("Overtime amount is too large.");
    const entry = { hours: Number(hours), rate: Number(rate), multiplier: Number(multiplier), gross };
    state.roster.overtimeByDate = { ...state.roster.overtimeByDate, [date]: entry };
    return entry;
  }
  function overtimeTotal(roster, start, end) {
    if (!validDate(start) || !validDate(end) || start > end) throw RangeError("Invalid pay period.");
    let cents = 0;
    for (const [date, entry] of Object.entries(roster.overtimeByDate || {})) {
      if (validDate(date) && date >= start && date <= end && !entry?.pending && Number.isFinite(entry?.gross) && entry.gross >= 0)
        cents += Math.round(entry.gross * 100);
    }
    return cents / 100;
  }
  let dispose = () => {};

  function duration(ms) {
    const minutes = Math.max(0, Math.ceil(ms / 60000));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return [hours && `${hours} ${hours === 1 ? "hour" : "hours"}`,
      (!hours || rest) && `${rest} ${rest === 1 ? "minute" : "minutes"}`].filter(Boolean).join(" ");
  }

  // Append to the editable Today view (or its dedicated placeholder). Repeated mounts
  // replace only our panel. The caller can also invoke the returned teardown on navigation.
  function mount(root, state, save, render, dayInfo, downloadFile) {
    dispose();
    if (!root || state.tab && state.tab !== "Today") return () => {};
    const panel = document.createElement("section");
    panel.className = "tile span-12 action-stack";
    panel.dataset.shiftTools = "";
    const timeRow = kind => `<fieldset class="field"><legend>${kind === "day" ? "Day" : "Night"} shift</legend>
      <div class="grid-2">${["Start", "End", "Smoko", "Smoko2", "Smoko3"].map(field =>
        `<label class="field">${kind === "day" ? "Day" : "Night"} ${field.replace("Smoko", "break ").toLowerCase().trimEnd()}${field === "Smoko" ? " 1" : ""}
         <input type="time" name="${kind}${field}"></label>`).join("")}</div>${kind === "day" ? '<button type="button" class="btn btn-secondary btn-sm" data-break-preset>Use 9 am, noon &amp; 3 pm</button>' : ''}</fieldset>`;
    panel.innerHTML = `<h2>Shift tools</h2><strong data-clock></strong><p data-break></p>
      <button type="button" class="btn btn-secondary btn-sm" data-edit-shift aria-expanded="false" aria-controls="shift-tools-editor">Edit shift tools</button>
      <div id="shift-tools-editor" hidden><section data-settings><h3 tabindex="-1">Shift and smoko times</h3>
        <form data-hours class="action-stack">${timeRow("day")}${nightSwitch}${timeRow("night")}
        <label class="field">Site time zone<input name="timeZone" placeholder="e.g. Australia/Perth"></label>
        <p class="sub-txt">Leave the zone blank to use your device time. A finish before the start is the next day.</p>
        <button class="btn btn-primary">Save shift times</button></form></section>
      <section data-alarms><h3>Smoko reminders</h3>
        <label class="field">Choose a shift<select data-shifts></select></label>
        <p class="sub-txt" data-guidance></p><p data-current></p>
        <button type="button" class="btn btn-secondary" data-push>Set device reminder</button>
        <button type="button" class="btn btn-secondary" data-cancel>Cancel device reminder</button>
        <button type="button" class="btn btn-secondary" data-ics>Download calendar alarm</button>
        <p class="sub-txt">Import the .ics file into a calendar with alerts enabled. Once imported, the calendar handles the alarm even when SwingMate is closed.</p></section>
      <section data-ot><h3 tabindex="-1">Extra overtime</h3>
        <p class="sub-txt">Mark this shift now and enter the extra hours later. Only confirmed entries add to pay. Exclude overtime already in your regular forecast.</p>
        <button type="button" class="btn btn-secondary" data-mark>Mark overtime now</button>
        <label class="field">Saved overtime entries<select data-entries></select></label>
        <form data-overtime class="action-stack">
        <label class="field">Shift start date<input name="date" type="date" required></label>
        <label class="field">Extra hours<input name="hours" type="number" min="0.01" max="24" step="any" required></label>
        <label class="field">Base hourly rate ($)<input name="rate" type="number" min="0.01" step="any" required></label>
        <label class="field">Overtime multiplier<input name="multiplier" type="number" min="1" step="any" required></label>
        <p class="sub-txt" data-rate-hint></p><p data-entry></p>
        <button class="btn btn-primary">Confirm hours and pay</button>
        <button type="button" class="btn btn-secondary" data-remove>Remove dated entry</button></form></section></div>
      <p role="status" data-status></p>`;
    const hero = root.querySelector(".today-countdown")?.closest(".tile");
    if (hero) hero.before(panel); else root.append(panel);
    const find = key => panel.querySelector(`[data-${key}]`);
    function setEditing(open) {
      const toggle = find("edit-shift");
      panel.querySelector("#shift-tools-editor").hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "Close shift tools editor" : "Edit shift tools";
    }
    find("edit-shift").onclick = () => setEditing(find("edit-shift").getAttribute("aria-expanded") === "false");
    const hoursForm = find("hours"), ot = find("overtime"), choices = find("shifts");
    const field = (form, name) => form.elements.namedItem(name);
    const status = text => { find("status").textContent = text; };
    const roster = state.roster;
    const hours = roster.shiftHours || {};
    for (const input of hoursForm.querySelectorAll("input"))
      input.value = hours[input.name] ?? (input.name === "daySmoko" ? hours.smoko || "" : "");

    const refreshNight = bindNightSwitch(hoursForm, hours);
    find("break-preset").onclick = () => {
      ["09:00", "12:00", "15:00"].forEach((time, i) => field(hoursForm, ["daySmoko", "daySmoko2", "daySmoko3"][i]).value = time);
      refreshNight();
      status("Three day breaks selected. Save shift times to apply.");
    };
    let plan, zone, instantFormat, selectedDate, choiceKey, busy = false;
    function refreshPlan() {
      try {
        zone = siteClock(roster.shiftHours?.timeZone);
        instantFormat = new Intl.DateTimeFormat("en-AU", { timeZone: roster.shiftHours?.timeZone || undefined,
          weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
        plan = schedule(state, dayInfo);
      } catch (error) {
        zone = siteClock();
        plan = { today: zone.date(Date.now()), through: "", missingHours: true, shifts: [] };
        status(`Check your roster and site time zone: ${error.message}`);
      }
      choiceKey = null;
    }
    refreshPlan();
    function tick() {
      if (!panel.isConnected) { cleanup(); return; }
      const now = Date.now();
      if (zone.date(now) !== plan.today) refreshPlan();
      const counter = countdown(plan, now);
      find("clock").textContent = counter.shift ? `${counter.shift.kind === "day" ? "Day" : "Night"} shift ${counter.phase === "working" ? "ends" : "starts"} in ${duration(counter.shiftRemainingMs)}` :
        counter.phase === "unconfigured" ? "Set shift times to start the countdown." : "No shifts in the next 90 days.";
      const breaks = reminders(plan, now);
      let breakText = "No upcoming smoko configured.";
      if (counter.phase === "working") {
        if (counter.smokoMs != null) {
          breakText = `${duration(counter.smokoRemainingMs)} until smoko · ${instantFormat.format(counter.smokoMs)}`;
        } else if (counter.shift.breaks.length) {
          breakText = "No more smokos left on this shift.";
        } else {
          breakText = "No smoko set for this shift.";
        }
      } else if (counter.phase === "upcoming") {
        const nextBreak = counter.shift.breaks.find(at => at >= now);
        breakText = nextBreak != null
          ? `Next shift smoko · ${instantFormat.format(nextBreak)}`
          : breaks.length ? "No smoko set for your next shift." : "No upcoming smoko configured.";
      }
      find("break").textContent = breakText;
      const key = breaks[0]?.smokoMs ?? "";
      if (key !== choiceKey) {
        const prior = choices.value;
        choices.replaceChildren(...Array.from(new Set(breaks.map(s => s.date)), date => new Option(`${date} · ${shiftTimes(plan, date, now).length} upcoming break(s)`, date)));
        if (breaks.some(s => s.date === prior)) choices.value = prior;
        if (!breaks.length) choices.add(new Option("No upcoming break", ""));
        choiceKey = key;
      }
      const push = globalThis.SwingMateSmoko;
      const current = push?.current();
      const hint = push ? push.guidance() : "Web Push is unavailable here.";
      find("guidance").textContent = hint || "Remind me at each remaining break on this shift. Delivery time is approximate; update or cancel here if your shift changes.";
      find("current").textContent = current ? `Device reminder: ${instantFormat?.format(current.at) || new Date(current.at).toLocaleString()} for the ${current.shiftDate} shift.` : "No device reminder scheduled.";
      find("push").textContent = current ? "Replace device reminder" : "Set device reminder";
      find("push").disabled = !!hint || busy || !breaks.length;
      find("cancel").hidden = !current;
      find("cancel").disabled = busy;
      find("ics").disabled = !breaks.length;
    }
    function editDate(date) {
      selectedDate = date;
      const entry = roster.overtimeByDate?.[date];
      field(ot, "date").value = date;
      field(ot, "hours").value = entry?.hours ?? "";
      field(ot, "rate").value = entry?.rate ?? (state.pay.mode === "hourly" ? state.pay.hourlyRate || "" : "");
      field(ot, "multiplier").value = entry?.multiplier ?? state.pay.overtimeMultiplier ?? "";
      find("rate-hint").textContent = state.pay.mode === "hourly" ? "Confirmed entries keep the rate entered here." :
        "Salary and flat-day pay don’t imply extra overtime. Enter the agreed base hourly rate if this shift earns extra pay.";
      find("entry").textContent = entry?.pending ? "Pending hours · no pay added." :
        entry ? `Confirmed extra gross: $${Number(entry.gross).toFixed(2)}` : "No entry for this date.";
      find("remove").disabled = !entry;
      const dates = Object.keys(roster.overtimeByDate || {}).filter(validDate).sort().reverse();
      find("entries").replaceChildren(new Option("Choose an entry", ""),
        ...dates.map(d => new Option(`${d} · ${roster.overtimeByDate[d]?.pending ? "pending hours" : "confirmed"}`, d)));
      find("entries").value = entry ? date : "";
    }
    const workDate = () => {
      const c = countdown(plan);
      return c.phase === "working" ? c.shift.date : plan.today;
    };
    editDate(workDate());
    // save() handles the app's persistence/sync; render() refreshes other Today tiles.
    function saved(message, section, focusSelector) {
      const date = selectedDate;
      const written = save();
      render();
      const target = root.querySelector("[data-shift-tools]") || panel;
      const toggle = target.querySelector("[data-edit-shift]");
      if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
      if (section === "ot") {
        const input = target.querySelector('[name="date"]');
        input.value = date;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      target.querySelector(focusSelector).focus({ preventScroll: true });
      target.querySelector("[data-status]").textContent = written === false ? "Local save failed. Keep this page open and retry." : message;
    }
    hoursForm.addEventListener("submit", e => {
      e.preventDefault();
      const next = { ...roster.shiftHours, ...Object.fromEntries(new FormData(hoursForm)) };
      applyNightSwitch(hoursForm, next);
      next.timeZone = next.timeZone.trim();
      const error = validateHours(next);
      if (error) { status(error); return; }
      try { siteClock(next.timeZone); } catch { status("Enter a valid site time zone, such as Australia/Perth."); return; }
      next.smoko = next.daySmoko; // Older residential work-setup forms read this field.
      roster.shiftHours = next;
      refreshPlan();
      tick();
      saved("Shift times saved. Replace any reminder affected by the change.", "settings", "[data-settings] h3");
    });
    field(ot, "date").onchange = e => editDate(e.target.value);
    find("entries").onchange = e => { if (e.target.value) editDate(e.target.value); };
    find("mark").onclick = () => {
      const date = workDate();
      editDate(date);
      if (roster.overtimeByDate?.[date]) { status("This date already has an entry."); return; }
      roster.overtimeByDate = { ...roster.overtimeByDate, [date]: { pending: true } };
      saved(`Overtime marked for ${date}; add hours when ready.`, "ot", '[name="hours"]');
    };
    ot.onsubmit = e => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(ot));
      try { recordOvertime(state, data.date, data.hours, data.rate, data.multiplier); }
      catch (error) { status(error.message); return; }
      selectedDate = data.date;
      saved(`Extra overtime saved for ${data.date}.`, "ot", "[data-ot] h3");
    };
    find("remove").onclick = () => {
      delete roster.overtimeByDate[selectedDate];
      saved(`Overtime removed for ${selectedDate}.`, "ot", '[name="date"]');
    };
    async function changePush(cancel) {
      busy = true;
      tick();
      try {
        const push = globalThis.SwingMateSmoko;
        if (cancel) await push.cancel();
        else await requestSmokoPush(plan, choices.value, s => push.schedule({ at: s.smokoMs, times: s.times, shiftDate: s.date }));
        status(cancel ? "Device reminder canceled." : "Device reminder scheduled.");
      } catch (error) { status(`${error.message} You can also download a calendar alarm.`); }
      finally { busy = false; if (panel.isConnected) tick(); }
    }
    find("push").onclick = () => changePush(false);
    find("cancel").onclick = () => changePush(true);
    find("ics").onclick = () => {
      try {
        downloadFile(smokoICS(plan, Date.now(), choices.value), `smoko-${choices.value}.ics`, "text/calendar;charset=utf-8");
        status("Open the downloaded alarm in your calendar to finish.");
      } catch (error) { status(error.message); }
    };
    const resume = () => { if (!document.hidden && panel.isConnected) { refreshPlan(); tick(); } };
    const timer = setInterval(tick, 15000);
    function cleanup() {
      clearInterval(timer);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
      panel.remove();
      if (dispose === cleanup) dispose = () => {};
    }
    dispose = cleanup;
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    tick();
    return cleanup;
  }
  return Object.freeze({ mount, nightSwitch, bindNightSwitch, applyNightSwitch, validateHours, schedule, countdown, smokoICS, reminders, requestSmokoPush,
    recordOvertime, overtimeTotal });
})();
