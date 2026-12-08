(() => {
  "use strict";

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function placeCard(state, save, render) {
    const card = element("section", "", "tile span-6");
    card.innerHTML = '<h2>Worksite / town</h2><form class="action-stack">' +
      '<div class="field"><label for="today-worksite">Site name or nearest town</label>' +
      '<input id="today-worksite" type="text" placeholder="e.g. Karratha, WA"></div>' +
      '<label class="field">Transport contact (optional)<input type="tel" name="transport" maxlength="32" placeholder="Phone number"></label><div class="chips"><button class="btn btn-secondary btn-sm" type="submit">Save location</button></div></form>';
    const input = card.querySelector("input");
    const actions = card.querySelector(".chips");
    const place = (state.roster.siteName || "").trim();
    input.value = place;
    const phone = card.querySelector('[name="transport"]');
    phone.value = state.roster.transportPhone || "";
    if (phone.value) {
      const call = element("a", "Call transport", "btn btn-secondary btn-sm");
      call.href = "tel:" + phone.value.replace(/[^+0-9*#]/g, "");
      actions.append(call);
    }
    if (place) {
      for (const [label, query] of [["Map", place], ["Local transport", "public transport near " + place]]) {
        const link = element("a", label, "btn btn-secondary btn-sm");
        link.href = "https://www.google.com/maps/search/?" + new URLSearchParams({ api: "1", query });
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        actions.append(link);
      }
    }
    card.querySelector("form").addEventListener("submit", event => {
      event.preventDefault();
      state.roster.siteName = input.value.trim();
      state.roster.transportPhone = phone.value.trim();
      save();
      render();
      document.querySelector("#today-worksite")?.focus({ preventScroll: true });
    });
    return card;
  }

  function mount(root, state, save, render) {
    if (!root || state.tab !== "Today" || !root.querySelector(".today-countdown") ||
        root.querySelector(".onb-wrap, #exit-partner-view, [data-today-layout]")) return;

    const mode = state.roster.workMode === "residential" ? "residential" : "fifo";
    const controls = element("details", "", "tile span-12");
    controls.dataset.todayLayout = "";
    controls.append(element("summary", "Show / hide Today sections"));
    const choices = element("div", "", "chips");
    controls.append(choices);
    const place = placeCard(state, save, render);
    const summary = root.querySelector(".today-countdown").closest(".tile");
    const next = root.querySelector(".today-flight") ||
      (mode === "residential" && summary.nextElementSibling?.matches(".tile.span-5") ? summary.nextElementSibling : null);
    (next || summary).after(place);

    // Match the host's existing cards without moving or cloning their live controls.
    const container = selector => {
      const match = root.querySelector(selector);
      return match && match.closest("section, .tile");
    };
    const sections = [
      ["summary", "Roster summary", summary],
      ["next", mode === "fifo" ? "Next flight" : "Next shift", next],
      ["place", "Worksite / town", place],
      ["shift", "Shift tools", container('[data-today-section="shift-tools"], [data-shift-tools], #shift-tools, .shift-tools, #shift-tools-title')],
      ["facts", "Quick facts", container(".today-facts-title")],
      ["tools", "More tools", container("#qa-shortcut")],
      ["leave", "Leave maximiser", container("[data-leave-idx]")],
      ["faq", "Help & FAQs", container(".faq-list")]
    ];
    for (const [key, label, section] of sections) {
      if (!section) continue;
      const choice = element("label", "", "btn btn-secondary btn-sm");
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = state.ui?.todaySections?.[mode]?.[key] !== false;
      const initialDisplay = section.style.display;
      function apply() {
        section.hidden = !checkbox.checked;
        section.style.display = checkbox.checked ? initialDisplay : "none";
      }
      apply();
      checkbox.addEventListener("change", () => {
        state.ui ??= {};
        state.ui.todaySections ??= {};
        state.ui.todaySections[mode] ??= {};
        state.ui.todaySections[mode][key] = checkbox.checked;
        apply();
        save(true);
      });
      choice.append(checkbox, document.createTextNode(label));
      choices.append(choice);
    }
    root.prepend(controls);
  }

  window.SwingToday = { mount };
})();
