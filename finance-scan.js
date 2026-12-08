(() => {
  'use strict';

  // Reported amounts are AUD cents, except debtToIncomePercent (percentage points).
  const fields = [
    ['totalDebt', 'Total debt', /^(?:total debt|total outstanding debt)$/i],
    ['mortgage', 'Mortgage balance', /^(?:mortgage balance|mortgage outstanding|outstanding mortgage balance)$/i],
    ['otherDebt', 'Other debt outstanding', /^(?:other debt outstanding|total non-mortgage debt)$/i],
    ['home', 'Estimated home value', /^(?:estimated home value|estimated property value)$/i],
    ['creditLimit', 'Total credit limit', /^total credit limit$/i],
    ['equity', 'Estimated equity', /^estimated equity$/i],
    ['estimatedValue', 'Estimated value', /^estimated value$/i],
    ['disposableMonthly', 'Disposable income per month', /^disposable income$/i, 'month'],
    ['debtToIncomePercent', 'Debt to income ratio', /^debt[- ]to[- ]income ratio$/i],
    ['grossAnnual', 'Income before tax per year', /^income before tax$/i, 'year'],
    ['debtExpensesMonthly', 'Debt and expenses per month', /^debt and expenses$/i, 'month']
  ];
  const money = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
  const ratio = key => key === 'debtToIncomePercent';
  const signed = key => key === 'equity' || key === 'disposableMonthly';
  const valid = (n, key) => Number.isFinite(n) && (signed(key) || n >= 0) &&
    (ratio(key) ? n <= 999999.99 : Number.isSafeInteger(n) && Math.abs(n) <= 99999999999);
  const formatted = (n, key) => ratio(key) ? `${n}%` : money.format(n / 100);
  const number = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?`;
  const token = new RegExp(`(?:[-−]?\\s*(?:AUD\\s*\\$?|A?\\$)\\s*[-−]?\\s*${number}|${number}\\s*%)`, 'gi');

  // Match the whole card: exactly one label and one value in either order.
  // Include the printed period; a salary or expense with no period is ambiguous.
  function readCard(text) {
    const row = text.replace(/\s+/g, ' ').trim();
    const tokens = [...row.matchAll(token)];
    if (tokens.length !== 1) return;
    const value = tokens[0][0].trim();
    const remainder = row.replace(token, ' ').replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
    const period = remainder.match(/\bper (month|year)\b/i);
    const label = remainder.replace(/\bper (month|year)\b/i, '').trim();
    const field = fields.find(([, , pattern, frequency]) => pattern.test(label) && frequency === period?.[1].toLowerCase());
      if (!field || ratio(field[0]) !== value.endsWith('%')) return;
    const raw = value.replace(/AUD|A?\$|[,%\s]/gi, '').replace(/−/g, '-');
    const n = ratio(field[0]) ? Number(raw) : Math.round(Number(raw) * 100);
    if (valid(n, field[0])) return [field[0], n];
  }

  function parse(text) {
    const matches = new Map();
    for (const block of text.split(/\n\s*\n/)) {
      const whole = readCard(block);
      const rows = whole ? [whole] : block.split(/\r?\n/).map(readCard).filter(Boolean);
      for (const [key, n] of rows) {
        if (!matches.has(key)) matches.set(key, n);
        else if (matches.get(key) !== n) matches.set(key, null);
      }
    }
    return Object.fromEntries([...matches].filter(([, n]) => n !== null));
  }

  // OCR text has no coordinates. Split at empty gutters before recognition so
  // neighbouring columns cannot trade amounts when OCR linearises the page.
  function cards(canvas) {
    const {width, height} = canvas;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const regions = [];
    function visit(x, y, w, h) {
      if (regions.length >= 20) return;
      const columns = new Uint8Array(w), rows = new Uint8Array(h);
      for (let j = 0; j < h; j++) {
        let prev = -1;
        for (let i = 0; i < w; i++) {
          const p = ((y + j) * width + x + i) * 4;
          const lum = (pixels[p] + pixels[p+1] * 2 + pixels[p+2]) / 4;
          if (prev >= 0 && Math.abs(prev - lum) > 24) columns[i] = rows[j] = 1;
          prev = lum;
        }
      }
      const top = rows.indexOf(1), bottom = rows.lastIndexOf(1);
      const left = columns.indexOf(1), right = columns.lastIndexOf(1);
      if (top < 0 || right - left < 8 || bottom - top < 5) return;
      function largestGap(mask, first, last) {
        let start = first, size = 0, middle = 0;
        for (let k = first + 1; k <= last; k++) {
          if (!mask[k]) continue;
          if (k - start - 1 > size) {
            size = k - start - 1;
            middle = start + Math.ceil(size / 2);
          }
          start = k;
        }
        return {size, middle};
      }
      const gutter = largestGap(columns, left, right);
      const gap = largestGap(rows, top, bottom);
      const lineHeights = Array.from(rows).join('').match(/1+/g).map(run => run.length).sort((a,b) => a-b);
      const lineHeight = lineHeights[Math.floor(lineHeights.length / 2)];
      if (gutter.size > Math.max(lineHeight * 2, (right-left) * .09)) {
        visit(x, y, gutter.middle, h);
        visit(x + gutter.middle, y, w - gutter.middle, h);
      } else if (gap.size > Math.max(12, lineHeight * 1.45)) {
        visit(x, y, w, gap.middle);
        visit(x, y + gap.middle, w, h - gap.middle);
      } else {
        regions.push([x, y + Math.max(0, top-8), w, Math.min(h, bottom+9) - Math.max(0, top-8)]);
      }
    }
    visit(0, 0, width, height);
    return regions;
  }

  async function scan(file) {
    const url = URL.createObjectURL(file);
    const canvas = document.createElement('canvas');
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 3200 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const { scanScreenshotText } = await import('./payslip.mjs?v=46');
      const texts = [];
      const regions = cards(canvas);
      // An overly fragmented page is safer to transcribe manually.
      if (regions.length > 15) return {};
      for (const [x, y, w, h] of regions) {
        const crop = document.createElement('canvas');
        crop.width = w;
        crop.height = h;
        try {
          crop.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
          // Only our geometric regions establish card boundaries, not OCR blank lines.
          texts.push((await scanScreenshotText(crop)).trim().replace(/\n\s*\n/g, '\n'));
        } finally {
          crop.width = crop.height = 0;
        }
      }
      return parse(texts.join('\n\n'));
    } finally {
      URL.revokeObjectURL(url);
      canvas.width = canvas.height = 0;
    }
  }

  function mount(root, state, save, rerender) {
    const panel = root.matches?.('[data-swing-finance]') ? root : root.querySelector('[data-swing-finance]');
    if (!panel) return;
    panel.querySelector('[data-fin-scan]')?.remove();
    if (state?.pay?.hidePay || !state || typeof save !== 'function') return;
    const snapshot = () => state.pay?.finance?.snapshot || {};
    const section = document.createElement('section');
    section.dataset.finScan = '';
    section.innerHTML = `<h3>Reported credit summary</h3>
      <p class="sub-txt">Reference only. These figures do not change balances, bills or pay estimates.</p>
      <ul></ul><details><summary>Import a screenshot</summary>
      <p>Choose an Australian-dollar summary. Text recognition runs on this device. Only figures you confirm are saved.</p>
      <label class="field">Screenshot (PNG, JPEG or WebP)<input type="file" accept="image/png,image/jpeg,image/webp"></label>
      <div data-preview></div></details><p role="status" tabindex="-1"></p>`;
    panel.append(section);
    const list = section.querySelector('ul');
    for (const [key, label] of fields) {
      const n = snapshot()[key];
      if (!valid(n, key)) continue;
      const li = document.createElement('li');
      li.textContent = `${label}: ${formatted(n, key)}`;
      list.append(li);
    }
    list.hidden = !list.childElementCount;
    const input = section.querySelector('input');
    const preview = section.querySelector('[data-preview]');
    const status = section.querySelector('[role=status]');
    const active = () => section.isConnected && !state.pay?.hidePay;
    input.onchange = async () => {
      preview.replaceChildren();
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 ** 2) {
        status.textContent = 'Choose a PNG, JPEG or WebP screenshot up to 20 MB.';
        return;
      }
      input.disabled = true;
      status.textContent = 'Reading screenshot on this device…';
      let result;
      try {
        result = await scan(file);
      } catch {
        result = {};
      } finally {
        input.disabled = false;
      }
      if (!active()) return;
      const choices = [];
      for (const [key, label] of fields) {
        const old = snapshot()[key];
        const row = document.createElement('div');
        row.className = 'field';
        const check = document.createElement('input');
        check.type = 'checkbox';
        const selection = document.createElement('label');
        selection.append(check, ` Save ${label}`);
        const editor = document.createElement('input');
        editor.type = 'number';
        editor.step = '0.01';
        if (!signed(key)) editor.min = '0';
        editor.setAttribute('aria-label', `${label} (${ratio(key) ? '%' : 'AUD'})`);
        editor.value = valid(result[key], key) ? (ratio(key) ? result[key] : result[key] / 100) : '';
        editor.placeholder = 'Enter from screenshot';
        row.append(selection, `${ratio(key) ? '%' : 'A$'} · Current: ${valid(old, key) ? formatted(old, key) : 'not saved'}`, editor);
        preview.append(row);
        choices.push({check, editor, key, old});
      }
      status.textContent = Object.keys(result).length
        ? 'Review or correct the detected figures. Uncertain fields are blank; enter them from your screenshot if needed. Select only the figures to save.'
        : 'No figures could be matched reliably. Enter figures from your screenshot and select the ones to save.';
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'btn btn-secondary';
      confirm.textContent = 'Save selected reported figures';
      preview.append(confirm);
      confirm.onclick = () => {
        if (!active()) return;
        const selected = choices.filter(({check}) => check.checked);
        if (!selected.length) {
          status.textContent = 'Select at least one figure first.';
          return;
        }
        const changes = {};
        for (const {key, editor} of selected) {
          const n = ratio(key) ? editor.valueAsNumber : Math.round(editor.valueAsNumber * 100);
          if (!editor.validity.valid || !valid(n, key)) {
            status.textContent = 'Enter a valid value for each selected figure.';
            editor.focus();
            return;
          }
          changes[key] = n;
        }
        if (selected.some(({key, old}) => snapshot()[key] !== old)) {
          preview.replaceChildren();
          status.textContent = 'The saved figures changed. Choose the screenshot again to review current values.';
          return;
        }
        state.pay ??= {};
        state.pay.finance ??= {};
        state.pay.finance.snapshot = {...snapshot(), ...changes};
        save();
        if (rerender) rerender();
        else mount(root, state, save);
        const message = root.querySelector('[data-fin-scan] [role=status]');
        if (message) {
          message.textContent = 'Selected reported figures saved.';
          message.focus();
        }
      };
    };
  }

  window.SwingFinanceScan = {mount, parse};
})();
