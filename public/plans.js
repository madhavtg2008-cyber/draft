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
let billing = null;
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const daysLeft = (t) => Math.max(0, Math.ceil((t - Date.now()) / 86400000));

async function loadBilling() {
  try { billing = await api('GET', '/api/billing'); state.me = (await api('GET', '/api/me')).user; } catch { /* keep what we have */ }
}
function renderPlans() {
  if (!billing) return;
  const st = billing.state, plan = billing.plans.find((x) => x.id === billing.plan) || billing.plans[0];
  $('#plFirm').textContent = state.me?.name || '';
  $('#plTitle').textContent = 'Your plan';
  $('#plUsage').innerHTML = st === 'active'
    ? `<div><b>${plan.name}</b> · ${plan.cycle === 'year' ? 'yearly' : 'monthly'}</div><div>${billing.paidUntil ? `Paid until <b>${fmtDay(billing.paidUntil)}</b>` : 'Active'}</div>`
    : st === 'trial'
      ? `<div><b>Free trial</b></div><div><b>${daysLeft(billing.trialUntil)}</b> day${daysLeft(billing.trialUntil) === 1 ? '' : 's'} left · ends ${fmtDay(billing.trialUntil)}</div>`
      : '<div><b>Your free trial has ended</b></div><div>Upgrade to keep editing — everything is still here.</div>';
  const card = (x) => `<button class="pl-opt${x.id === plan.id ? ' on' : ''}" data-plan="${x.id}">
      <span class="pl-opt-name">${x.name} <small>${x.cycle === 'year' ? 'yearly' : 'monthly'}</small></span>
      <span class="pl-opt-price">${rupees(x.price)}<small> / ${x.cycle}</small></span>
      ${x.cycle === 'year' ? `<span class="pl-save">${rupees(x.price / 12 | 0)} a month</span>` : ''}
    </button>`;
  const label = st === 'active' ? `Add another ${plan.cycle} — ${rupees(plan.price)}` : `Upgrade — pay ${rupees(plan.price)}`;
  $('#plList').innerHTML = `
    <div class="pl-label">Choose your plan</div>
    <div class="pl-opts">${billing.plans.map(card).join('')}</div>
    <button type="button" class="pl-upgrade" data-upgrade>${label}</button>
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
$('#plList').addEventListener('click', async (e) => {
  const opt = e.target.closest('[data-plan]');
  if (opt && !opt.classList.contains('on')) {
    // switch on screen straight away, save in the background (and switch back if the save fails)
    const before = billing.plan;
    billing.plan = opt.dataset.plan;
    renderPlans();
    try { state.me = (await api('POST', '/api/billing/plan', { plan: billing.plan })).user; fillProfile(); }
    catch (err) { billing.plan = before; renderPlans(); $('#plMsg').textContent = err.message; }
    return;
  }
  const up = e.target.closest('[data-upgrade]');
  if (up) await payForSeats([state.me.id], up);
});
// pay for your plan (also used from the Team panel)
async function payForSeats(ids, btn) {
  const label = btn?.textContent;
  const busy = (on, text) => { if (btn) { btn.disabled = on; btn.textContent = on ? text : label; } };
  const done = async (r) => {
    state.me = r.user;
    await loadBilling();
    renderPlans();
    fillProfile();
    if (typeof loadTeam === 'function') loadTeam();
    confirmDone('Payment received — your plan is active');
    applyPlanUI();
  };
  $('#plMsg').textContent = '';
  try {
    // no online payment (a local test copy): the seat switches on straight away
    if (!billing?.razorpayKey) { busy(true, 'Paying…'); return await done(await api('POST', '/api/billing/pay', { ids })); }
    busy(true, 'Opening checkout…');
    await loadCheckout();
    const order = await api('POST', '/api/billing/order', { ids }); // the price is worked out on the server
    const rzp = new window.Razorpay({
      key: order.key, order_id: order.order_id, amount: order.amount, currency: order.currency,
      name: 'Zoit', description: order.description, prefill: order.prefill, theme: { color: '#121212' },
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
$('#viewOnly').addEventListener('click', () => { if ($('#viewOnly').classList.contains('clickable')) openPlans(); });
