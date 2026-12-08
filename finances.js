(() => {
  'use strict';

  const frequencies = new Map([
    ['once', 'One-off'], ['weekly', 'Weekly'], ['fortnightly', 'Fortnightly'],
    ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['yearly', 'Yearly']
  ]);
  const formatMoney = new Intl.NumberFormat('en-AU', {style: 'currency', currency: 'AUD'});
  const money = cents => formatMoney.format(cents / 100);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
  const pad = n => String(n).padStart(2, '0');
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const validDate = date => typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date) &&
    !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().startsWith(date);
  const validAmount = n => Number.isSafeInteger(n) && n >= 0 && n <= 99999999999;
  const validItem = item => item && typeof item.id === 'string' &&
    typeof item.name === 'string' && validAmount(item.cents);

  function model(state) {
    const f = state.pay.finance || {};
    return {
      ...f,
      bills: Array.isArray(f.bills) ? f.bills.filter(b => validItem(b) &&
        validDate(b.due) && frequencies.has(b.frequency)) : [],
      history: Array.isArray(f.history) ? f.history.filter(h => validItem(h) &&
        validDate(h.due) && validDate(h.paid)) : [],
      balances: f.balances || {}
    };
  }

  // UTC arithmetic on date-only strings avoids daylight-saving transitions.
  function advance(bill, steps = 1) {
    if (bill.frequency === 'once') return null;
    const date = new Date(bill.due);
    if (bill.frequency === 'weekly' || bill.frequency === 'fortnightly') {
      date.setUTCDate(date.getUTCDate() + steps * (bill.frequency === 'weekly' ? 7 : 14));
    } else {
      const anchor = bill.anchor || date.getUTCDate();
      const months = {monthly: 1, quarterly: 3, yearly: 12}[bill.frequency];
      date.setUTCMonth(date.getUTCMonth() + months * steps + 1, 0);
      date.setUTCDate(Math.min(anchor, date.getUTCDate()));
    }
    const result = date.toISOString().split('T')[0];
    return validDate(result) ? result : null;
  }

  function monthlyBills(f, month) {
    const start = `${month}-01`;
    let total = f.history.reduce((sum, h) => sum + (h.due.startsWith(month) ? h.cents : 0), 0);
    for (const bill of f.bills) {
      let due = bill.due;
      if (due < start && bill.frequency !== 'once') {
        const days = (Date.parse(start) - Date.parse(due)) / 86400000;
        const months = (+start.slice(0, 4) - +due.slice(0, 4)) * 12 + (+start.slice(5, 7) - +due.slice(5, 7));
        const jump = {weekly: days / 7, fortnightly: days / 14, monthly: months, quarterly: months / 3, yearly: months / 12};
        due = advance(bill, Math.floor(jump[bill.frequency]));
      }
      while (due && due.slice(0, 7) <= month) {
        if (due >= start) total += bill.cents;
        due = advance({...bill, due});
      }
    }
    return total;
  }

  function amountInput(name, label, cents, required = false) {
    return `<label class="field">${label} (A$)
      <input type="number" name="${name}" min="${required ? '0.01' : '0'}" max="999999999.99" step="0.01"
        value="${validAmount(cents) ? (cents / 100).toFixed(2) : ''}" ${required ? 'required' : ''}></label>`;
  }

  function billForm(bill = {}) {
    return `<form data-fin-form="bill" data-id="${esc(bill.id)}">
      <label class="field">Bill name<input name="title" maxlength="80" required value="${esc(bill.name)}"></label>
      ${amountInput('amount', 'Payment amount', bill.cents, true)}
      <label class="field">Next due date<input type="date" name="due" min="1900-01-01" max="9998-12-31" required value="${esc(bill.due || today())}"></label>
      <label class="field">Repeat<select name="frequency">${Array.from(frequencies, ([key, label]) =>
        `<option value="${key}" ${key === bill.frequency ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <button class="btn btn-primary" type="submit">${bill.id ? 'Save changes' : 'Add bill'}</button></form>`;
  }

  const balanceFields = [
    ['home', 'Estimated home value'], ['mortgage', 'Mortgage outstanding'],
    ['otherDebt', 'Other debt outstanding'], ['living', 'Other monthly living costs']
  ];

  function tile(title, value, hint) {
    return `<div class="tile"><h3 class="tile-kicker">${title}</h3><strong class="stat-num">${value}</strong><p class="sub-txt">${hint}</p></div>`;
  }

  function render(state, pay) {
    if (state.pay.hidePay) return '';
    const f = model(state);
    const b = f.balances;
    const now = today();
    const dueTotal = monthlyBills(f, now.slice(0, 7));
    const gross = Number.isFinite(pay?.yrGross) && pay.yrGross > 0 ? pay.yrGross : null;
    const net = gross !== null && Number.isFinite(pay.yrNet) ? Math.round(pay.yrNet * 100 / 12) : null;
    const balance = key => validAmount(b[key]) ? b[key] : 0;
    const debt = validAmount(b.mortgage) || validAmount(b.otherDebt) ? balance('mortgage') + balance('otherDebt') : null;
    const monthlyOutgoings = dueTotal + balance('living');
    const schedule = f.bills.slice().sort((a, b) => a.due.localeCompare(b.due));

    return `<section class="tile span-12" data-swing-finance aria-labelledby="fin-title">
      <h2 id="fin-title" tabindex="-1">Financial dashboard</h2>
      <p class="sub-txt">Monthly plan · ${esc(now.slice(0, 7))} · Australian dollars. Figures you save sync with your SwingMate pay settings. No bank or ClearScore account is connected.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:.65rem">
        ${tile('Estimated disposable income', net === null ? '—' : money(net - monthlyOutgoings), 'Monthly take-home minus monthly repayments and expenses. Negative means a shortfall.')}
        ${tile('Annual income before tax', gross === null ? '—' : money(Math.round(gross * 100)), 'Estimated gross annual roster pay, excluding employer super.')}
        ${tile('Monthly take-home', net === null ? '—' : money(net), 'Estimated annual after-tax roster pay ÷ 12. Set up pay to see an estimate.')}
        ${tile('Bills this month', money(dueTotal), 'All scheduled amounts due this calendar month, including those marked paid.')}
        ${tile('Other living costs', money(balance('living')), 'Monthly amount entered below; exclude scheduled bills. Blank counts as zero.')}
        ${tile('Monthly debt repayments and expenses', money(monthlyOutgoings), 'Scheduled bills due this month plus other living costs. Schedule debt repayments as bills; exclude them from living costs. Outstanding balances are not monthly payments.')}
        ${tile('Total debt', debt === null ? '—' : money(debt), 'Mortgage plus other debt entered. Missing balances count as zero.')}
        ${tile('Debt-to-income ratio', debt === null || gross === null ? '—' : `${(debt / 100 / gross).toFixed(2)}×`, 'Total debt balance divided by annual income before tax. Requires a debt entry and positive gross pay; this is not a monthly repayment percentage.')}
        ${tile('Estimated home value', validAmount(b.home) ? money(b.home) : '—', 'Your entered property value before subtracting the mortgage.')}
        ${tile('Home equity', validAmount(b.home) && validAmount(b.mortgage) ? money(b.home - b.mortgage) : '—', 'Home value minus mortgage. Enter both; use zero for a paid-off home.')}
      </div>
      <details><summary>Update balances and living costs</summary><form data-fin-form="balances">
      ${balanceFields.map(([key, label]) => amountInput(key, label, b[key])).join('')}
      <p class="sub-txt">Optional estimates. Payments do not adjust debt balances automatically.</p>
      <button class="btn btn-secondary" type="submit">Save balances</button></form></details>
      <h3>Payment schedule</h3><p class="sub-txt">Earliest unpaid date first. Marking paid records one occurrence; late payments never skip a due date. Short months use their last day.</p>
      <details><summary>Add a bill</summary>${billForm()}</details>
      ${schedule.length ? `<ul>${schedule.map(item => `<li>
        <h4>${esc(item.name)} · ${money(item.cents)}</h4>
        <p>${item.due < now ? 'Overdue' : item.due === now ? 'Due today' : 'Due'} · <time datetime="${item.due}">${item.due}</time> · ${frequencies.get(item.frequency)}</p>
        <button type="button" class="btn btn-secondary" data-fin-paid="${esc(item.id)}" data-due="${item.due}" aria-label="Mark ${esc(item.name)} due ${item.due} paid">Mark paid</button>
        <details><summary>Edit ${esc(item.name)}</summary>${billForm(item)}</details>
        <details><summary>Remove ${esc(item.name)}</summary><p>Remove all unpaid occurrences? Paid history stays.</p>
        <button type="button" class="btn btn-secondary" data-fin-remove="${esc(item.id)}">Confirm removal</button></details></li>`).join('')}</ul>` : '<p>No upcoming bills.</p>'}
      <details><summary>Payment history (${f.history.length})</summary>${f.history.length ?
        `<ul>${f.history.map(h => `<li>${esc(h.name)} · ${money(h.cents)} · due ${h.due} · paid ${h.paid}</li>`).join('')}</ul>` : '<p>No payments recorded.</p>'}</details>
      <p role="status" data-fin-status></p></section>`;
  }

  function bind(root, state, save, rerender) {
    const panel = root.matches?.('[data-swing-finance]') ? root : root.querySelector('[data-swing-finance]');
    if (!panel) return;
    function finish(f, message) {
      state.pay.finance = f;
      let saved;
      try {
        saved = save() !== false;
      } catch {
        saved = false;
      }
      rerender();
      const heading = document.getElementById('fin-title');
      if (heading) {
        heading.focus({preventScroll: true});
        heading.parentElement.querySelector('[data-fin-status]').textContent = saved ? message :
          'Local save failed. The change is visible now but may be lost if you close or reload SwingMate.';
      }
    }
    panel.onsubmit = event => {
      const form = event.target;
      if (!form.matches('form[data-fin-form]')) return;
      event.preventDefault();
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const cents = key => data.get(key) === '' ? null : Math.round(Number(data.get(key)) * 100);
      const f = model(state);
      if (form.dataset.finForm === 'balances') {
        f.balances = {...f.balances, ...Object.fromEntries(balanceFields.map(([key]) => [key, cents(key)]))};
        finish(f, 'Balances saved.');
        return;
      }
      const name = data.get('title').trim();
      if (!name) {
        const input = form.elements.namedItem('title');
        input.setCustomValidity('Enter a bill name.');
        input.reportValidity();
        input.setCustomValidity('');
        return;
      }
      const id = form.dataset.id;
      const old = f.bills.find(b => b.id === id);
      if (id && !old) return;
      const due = data.get('due');
      const frequency = data.get('frequency');
      const bill = {id: id || crypto.randomUUID(), name, due, cents: cents('amount'), frequency,
        anchor: old?.due === due && old.frequency === frequency ? old.anchor : Number(due.slice(-2))};
      f.bills = old ? f.bills.map(b => b.id === id ? bill : b) : [...f.bills, bill];
      finish(f, old ? 'Bill updated.' : 'Bill added.');
    };
    panel.onclick = event => {
      const button = event.target.closest('button[data-fin-paid],button[data-fin-remove]');
      if (!button) return;
      const id = button.dataset.finPaid || button.dataset.finRemove;
      const f = model(state);
      const bill = f.bills.find(b => b.id === id);
      if (!bill) return;
      if (button.hasAttribute('data-fin-remove')) {
        f.bills = f.bills.filter(b => b.id !== id);
        finish(f, 'Bill removed.');
        return;
      }
      if (button.dataset.due !== bill.due) return;
      f.history.unshift({id, name: bill.name, cents: bill.cents, due: bill.due, paid: today()});
      const due = advance(bill);
      f.bills = due ? f.bills.map(b => b.id === id ? {...b, due} : b) : f.bills.filter(b => b.id !== id);
      finish(f, `${bill.name} marked paid.`);
    };
  }

  window.SwingFinance = {render, bind};
})();
