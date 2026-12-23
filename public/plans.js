// ================= Zoit — "client or law firm?" and the firm's plan =================

// ---------- the client / law firm choice (email sign-up, and after Google or Apple) ----------
function syncKind(form) {
  const kind = form.elements.kind.value; // client · firm (a new firm, or joining the firm that added this email) · associate (own account, no firm yet)
  for (const k of ['client', 'firm', 'associate']) form.querySelectorAll(`.for-${k}`).forEach((el) => el.classList.toggle('hidden', kind !== k));
  // clients use Zoit free: the pricing link is only for lawyers
  if (!form.classList.contains('hidden')) $('.auth-pricing')?.classList.toggle('hidden', kind === 'client');
  if (form.elements.firmName) form.elements.firmName.required = kind === 'firm';
}
['#registerForm', '#chooseForm'].forEach((sel) => {
  const form = $(sel);
  form.addEventListener('change', (e) => { if (e.target.name === 'kind') { syncKind(form); if (form.elements.kind.value === 'firm') form.elements.firmName.focus(); } });
  syncKind(form);
});

// someone new signed in with Google/Apple: ask who they are before creating the account
let chooseTicket = null;
const signInParts = ['.auth-switch', '#loginForm', '#registerForm', '.or', '.social', '.demo'];
function startChoose(r) {
  chooseTicket = r.ticket;
  $('#chooseName').textContent = r.name || r.email;
  signInParts.forEach((s) => $(s).classList.add('hidden'));
  $('#chooseForm').classList.remove('hidden');
  $('#authError').textContent = '';
  syncKind($('#chooseForm'));
}
function endChoose() {
  chooseTicket = null;
  $('#chooseForm').classList.add('hidden');
  ['.auth-switch', '#loginForm', '.or', '.social'].forEach((s) => $(s).classList.remove('hidden'));
  $$('.auth-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'login'));
  if (authConfig?.demo) $('.demo').classList.remove('hidden');
}
$('#chooseForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    state.me = (await api('POST', '/api/auth/social-finish', { ticket: chooseTicket, kind: f.kind.value, firmName: f.firmName.value })).user;
    endChoose();
    clearTimeout(typeTimer);
    await showApp();
  } catch (err) { $('#authError').textContent = err.message; }
});
$('#chooseBack').addEventListener('click', endChoose);

// ---------- your plan: every lawyer has their own ----------
// New accounts get a 14-day free trial; "Upgrade" buys the plan (monthly or yearly) for yourself.
// After the trial, Zoit still opens and shows everything, but editing waits for an upgrade.
const planPanel = $('#planPanel');
let billing = null, planSaving = null;
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const daysLeft = (t) => Math.max(0, Math.ceil((t - Date.now()) / 86400000));

async function loadBilling() {
  try { billing = await api('GET', '/api/billing'); state.me = (await api('GET', '/api/me')).user; } catch { /* keep what we have */ }
}
function renderPlans() {
  if (!billing) return;
  if ($('#plPhone')) billing.phone = $('#plPhone').value; // keep a number being typed when the panel redraws
  const st = billing.state, plan = billing.plans.find((x) => x.id === billing.plan) || billing.plans[0];
  const cycleWord = (c) => (c === 'year' ? 'yearly' : 'monthly');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const paid = billing.paidUntil, trialEnd = billing.trialUntil;
  const usedPaid = st === 'active' && !billing.owner && paid;        // a paid period with an end date
  const ended = st === 'expired' && paid && paid <= Date.now();       // paid before, and it ran out
  $('#plFirm').textContent = state.me?.name || '';
  $('#plTitle').textContent = 'Your plan';

  // ----- the current plan: status, price, when it ends, how much is left -----
  let badge, facts, bar = null, note;
  if (billing.owner) {
    badge = 'Owner';
    facts = [['Status', 'Active'], ['Expires', 'Never']];
    note = 'You run Zoit, so your own account never needs paying for.';
  } else if (st === 'active' && !paid) {
    badge = 'Active';
    facts = [['Status', 'Active'], ['Expires', 'No end date']];
    note = 'Your account was set up before plans began, so it has no end date.';
  } else if (st === 'active') {
    const left = daysLeft(paid), total = plan.days || 30;
    badge = left <= 5 ? 'Ends soon' : 'Active';
    facts = [['Paid until', fmtDay(paid)], ['Days left', String(left)]];
    bar = Math.min(1, left / total);
    note = `Zoit doesn’t charge you automatically. Pay again before ${fmtDay(paid)} to keep editing without a break.`;
  } else if (st === 'trial') {
    const left = daysLeft(trialEnd);
    badge = 'Free trial';
    facts = [['Trial ends', fmtDay(trialEnd)], ['Days left', String(left)]];
    bar = Math.min(1, left / 14);
    note = 'Everything works during your trial. Pay any time to keep editing after it ends.';
  } else {
    badge = 'Expired';
    facts = ended ? [['Plan ended', fmtDay(paid)], ['Status', 'View only']] : [['Trial ended', trialEnd ? fmtDay(trialEnd) : '—'], ['Status', 'View only']];
    note = 'Everything is still here. Pay to keep editing.';
  }
  const priceLine = billing.owner ? 'Free' : `${rupees(plan.price)}<small> / ${plan.cycle}</small>`;
  $('#plUsage').innerHTML = `<div class="pl-sum">
      <div class="pl-sum-top"><span class="pl-sum-name">${billing.owner ? 'Owner account' : `${plan.name} <small>${cycleWord(plan.cycle)}</small>`}</span>
        <span class="pl-badge${st === 'expired' ? ' off' : ''}">${badge}</span></div>
      <div class="pl-sum-price">${priceLine}</div>
      <dl class="pl-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
      ${bar === null ? '' : `<div class="pl-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(bar * 100)}"><i style="width:${(bar * 100).toFixed(1)}%"></i></div>`}
      <p class="pl-note">${note}</p>
    </div>`;

  // ----- storage: how much is used, and buying more -----
  const st0 = billing.storage;
  const fmtGb = (b) => { const g = b / 1024 ** 3; return Number.isInteger(g) ? String(g) : g >= 10 ? g.toFixed(0) : g >= 1 ? g.toFixed(1) : g >= 0.01 ? g.toFixed(2) : (b / 1024 ** 2).toFixed(1) + ' MB'; };
  const storageHtml = !st0 ? '' : st0.unlimited
    ? '<div class="pl-label">Storage</div><p class="pl-after">Unlimited on the owner account.</p>'
    : (() => {
      const used = st0.used, lim = st0.limit, full = used >= lim, frac = Math.min(1, used / lim);
      const usedTxt = /MB$/.test(fmtGb(used)) ? fmtGb(used) : `${fmtGb(used)} GB`;
      const prices = st0.prices || { 1: st0.pricePerGb }, maxGb = Math.max(...Object.keys(prices).map(Number)), pick = Math.min(billing.buyGb || 1, maxGb);
      return `<div class="pl-label">Storage</div>
        <div class="pl-store${full ? ' full' : ''}">
          <div class="pl-store-top"><b>${usedTxt} of ${fmtGb(lim)} GB used</b>${full ? '<span class="pl-badge off">Full</span>' : ''}</div>
          <div class="pl-bar"><i style="width:${(frac * 100).toFixed(1)}%"></i></div>
          <small>${st0.freeGb} GB free${st0.extraGb ? ` + ${st0.extraGb} GB bought` : ''}. ${full ? 'New saves are paused until you add more. Nothing you have is lost.' : 'Extra storage is a one-time payment, and it stays yours.'}</small>
          ${billing.razorpayKey ? `<div class="pl-slide">
            <div class="pl-slide-top"><span>Add <b id="plGbOut">${pick} GB</b></span><b id="plGbPrice">${rupees(prices[pick])}</b></div>
            <input id="plGb" type="range" min="1" max="${maxGb}" step="1" value="${pick}" aria-label="How much storage to add" />
            <div class="pl-slide-ends"><span>1 GB</span><span>${maxGb} GB</span></div>
            <button type="button" class="pl-ghost" data-buy-storage>Buy ${pick} GB — ${rupees(prices[pick])}</button>
          </div>` : ''}
        </div>`;
    })();

  // ----- change the billing cycle, and pay -----
  const card = (x) => `<button class="pl-opt${x.id === plan.id ? ' on' : ''}" data-plan="${x.id}">
      <span class="pl-opt-name">${x.name} <small>${cycleWord(x.cycle)}</small></span>
      <span class="pl-opt-price">${rupees(x.price)}<small> / ${x.cycle}</small></span>
      ${x.cycle === 'year' ? `<span class="pl-save">${rupees(x.price / 12 | 0)} a month</span>` : ''}
    </button>`;
  // what paying now does: a new period starts at today, or at the end of the one already paid for
  const from = usedPaid && paid > Date.now() ? paid : Date.now();
  const nextEnd = from + (plan.days || 30) * 86400000;
  const label = st === 'active' ? `Add another ${plan.cycle} — ${rupees(plan.price)}` : `Pay ${rupees(plan.price)} — start your plan`;
  const after = st === 'active'
    ? `Your plan will then run until <b>${fmtDay(nextEnd)}</b>.`
    : `Your plan starts today and runs until <b>${fmtDay(nextEnd)}</b>.${st === 'trial' ? ' Any trial days left are not added on.' : ''}`;

  // ----- payment history -----
  const hist = billing.history || [];
  const rows = hist.length
    ? hist.map((h) => `<li><div><b>${fmtDay(h.paidAt)}</b><small>${h.storageGb ? `Extra storage · ${h.storageGb} GB` : `Standard ${cycleWord(h.cycle)}`}${h.ref ? ` · ref …${esc(h.ref)}` : ''}</small></div><span>${rupees(h.amount)}<em>Paid</em></span></li>`).join('')
    : '<li class="pl-none">No payments yet.</li>';

  $('#plList').innerHTML = `
    <div class="pl-label">Billing cycle <small>applies to your next payment</small></div>
    <div class="pl-opts">${billing.plans.map(card).join('')}</div>
    ${billing.owner ? '<p class="pl-after">As the owner you never need to pay. To see what customers see, sign in with another lawyer account.</p>'
      : `${billing.razorpayKey ? `<label class="pl-phone"><span>Mobile number for payment receipts</span>
        <input id="plPhone" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="14" placeholder="10-digit mobile number" value="${esc(billing.phone || '')}" /></label>` : ''}
    <button type="button" class="pl-upgrade" data-upgrade>${label}</button>
    <p class="pl-after">${after}</p>`}
    ${storageHtml}
    <div class="pl-label">Payment history</div>
    <ul class="pl-hist">${rows}</ul>
    <p class="pl-perks">Your own plan — every lawyer pays for themselves. Clients always use Zoit free.</p>`;
}
async function openPlans() {
  closeProfile();
  if (typeof closeTeam === 'function') closeTeam();
  planPanel.classList.remove('hidden');
  if (billing) renderPlans();
  await loadBilling();
  renderPlans();
}
function closePlans() { planPanel.classList.add('hidden'); $('#plMsg').textContent = ''; }
$('#pmPlan').addEventListener('click', openPlans);
$('#plClose').addEventListener('click', closePlans);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !planPanel.classList.contains('hidden')) { e.preventDefault(); closePlans(); } });
document.addEventListener('mousedown', (e) => {
  if (!planPanel.classList.contains('hidden') && !e.target.closest('#planPanel, #pmPlan, #meCard, #upgradeBtn, .home-upgrade, #viewOnly')) closePlans();
});
// the storage slider: the amount and the price follow it as it moves
$('#plList').addEventListener('input', (e) => {
  if (e.target.id !== 'plGb' || !billing?.storage) return;
  const gb = Number(e.target.value), price = (billing.storage.prices || {})[gb];
  billing.buyGb = gb;
  $('#plGbOut').textContent = `${gb} GB`;
  $('#plGbPrice').textContent = rupees(price);
  const btn = $('[data-buy-storage]'); if (btn) btn.textContent = `Buy ${gb} GB — ${rupees(price)}`;
});
$('#plList').addEventListener('click', async (e) => {
  const opt = e.target.closest('[data-plan]');
  if (opt && !opt.classList.contains('on')) {
    // switch on screen straight away, save in the background (and switch back if the save fails)
    const before = billing.plan;
    billing.plan = opt.dataset.plan;
    renderPlans();
    planSaving = api('POST', '/api/billing/plan', { plan: billing.plan });
    try { state.me = (await planSaving).user; fillProfile(); }
    catch (err) { billing.plan = before; renderPlans(); $('#plMsg').textContent = err.message; }
    finally { planSaving = null; }
    return;
  }
  const buy = e.target.closest('[data-buy-storage]');
  if (buy) {
    const phoneIn = $('#plPhone');
    if (phoneIn) {
      const digits = phoneIn.value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
      if (!/^[6-9]\d{9}$/.test(digits)) { $('#plMsg').textContent = 'Enter your 10-digit mobile number to pay.'; phoneIn.focus(); return; }
      billing.phone = digits;
    }
    billing.buyGb = Number($('#plGb')?.value) || 1;
    await payForSeats([state.me.id], buy, { storageGb: billing.buyGb });
    return;
  }
  const up = e.target.closest('[data-upgrade]');
  if (up) {
    // Razorpay asks for a mobile number unless it's given: ask for it here once, then it's remembered
    const phoneIn = $('#plPhone');
    if (phoneIn && billing?.razorpayKey) {
      const digits = phoneIn.value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
      if (!/^[6-9]\d{9}$/.test(digits)) { $('#plMsg').textContent = 'Enter your 10-digit mobile number to pay.'; phoneIn.focus(); return; }
      billing.phone = digits;
    }
    if (planSaving) { try { await planSaving; } catch { return; } } // a plan switch still saving: wait for it
    await payForSeats([state.me.id], up);
  }
});
// pay for your plan (also used from the Team panel)
async function payForSeats(ids, btn, opts = {}) { // opts.storageGb: buy that much extra storage instead of the plan
  const label = btn?.textContent;
  const busy = (on, text) => { if (btn) { btn.disabled = on; btn.textContent = on ? text : label; } };
  const done = async (r) => {
    state.me = r.user;
    await loadBilling();
    renderPlans();
    fillProfile();
    if (typeof loadTeam === 'function') loadTeam();
    confirmDone(opts.storageGb ? `Payment received — ${opts.storageGb} GB added` : 'Payment received — your plan is active');
    applyPlanUI();
  };
  $('#plMsg').textContent = '';
  try {
    // no online payment (a local test copy): the seat switches on straight away
    if (!billing?.razorpayKey) { busy(true, 'Paying…'); return await done(await api('POST', '/api/billing/pay', { ids })); }
    busy(true, 'Opening checkout…');
    await loadCheckout();
    const order = opts.storageGb
      ? await api('POST', '/api/billing/storage-order', { gb: opts.storageGb, phone: billing?.phone }) // priced on the server too
      : await api('POST', '/api/billing/order', { ids, plan: billing?.plan, phone: billing?.phone }); // the price is worked out on the server
    const rzp = new window.Razorpay({
      key: order.key, order_id: order.order_id, amount: order.amount, currency: order.currency,
      name: 'Zoit', description: order.description, prefill: order.prefill, theme: { color: '#121212' },
      // with the mobile number and email already filled in, Razorpay can go straight to the payment options
      readonly: { email: true, contact: !!order.prefill?.contact },
      handler: async (resp) => { // Razorpay says it's paid: the server checks its signature before anything changes
        busy(true, 'Confirming…');
        try { await done(await api('POST', '/api/billing/verify', resp)); }
        catch (err) { $('#plMsg').textContent = err.message; busy(false); }
      },
      modal: { ondismiss: () => { busy(false); if (!$('#plMsg').textContent) $('#plMsg').textContent = 'Payment cancelled — nothing was charged.'; } },
    });
    rzp.on('payment.failed', (resp) => { $('#plMsg').textContent = `Payment failed: ${resp.error?.description || 'please try again'}`; });
    rzp.open();
    busy(true, 'Waiting for payment…');
  } catch (err) {
    $('#plMsg').textContent = err.message;
    busy(false);
  }
}
// Razorpay's checkout script, loaded the first time someone pays
let checkoutLoading;
function loadCheckout() {
  if (window.Razorpay) return Promise.resolve();
  checkoutLoading = checkoutLoading || new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = 'https://checkout.razorpay.com/v1/checkout.js';
    sc.onload = resolve;
    sc.onerror = () => { checkoutLoading = null; reject(new Error('Couldn’t load the payment window — check your connection and try again.')); };
    document.head.appendChild(sc);
  });
  return checkoutLoading;
}

// ---------- Upgrade: a button while on the free trial (or after it), shown until the plan is paid ----------
function applyPlanUI() {
  const me = state.me, btn = $('#upgradeBtn');
  if (!btn) return;
  const st = me?.role === 'team' ? me.seat : null;
  btn.classList.toggle('hidden', !st || st === 'active');
  if (st === 'trial') btn.innerHTML = `Upgrade <small>${daysLeft(me.trialUntil)} day${daysLeft(me.trialUntil) === 1 ? '' : 's'} left</small>`;
  if (st === 'expired') btn.innerHTML = 'Upgrade <small>trial ended</small>';
}
$('#upgradeBtn').addEventListener('click', openPlans);
setInterval(applyPlanUI, 1500);
$('#viewOnly').addEventListener('click', (e) => { if (!e.target.closest('.vo-close') && $('#viewOnly').classList.contains('clickable')) openPlans(); });
