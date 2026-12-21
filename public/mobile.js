// ================= Zoit — on a phone =================
// A tab bar along the bottom, as in a phone app: Clients · Team · Account for lawyers, Matters · Account for
// clients. Account opens the profile menu as a sheet from the bottom. In Clients, a round + button holds
// New client / folder / draft and Upload.

const phoneMQ = matchMedia('(max-width: 760px)');
const isPhoneUI = () => phoneMQ.matches;
const tabBar = $('#tabBar');

// the profile menu lives beside its button on a computer, and as a bottom sheet on a phone
const pmHome = $('#profileMenu').parentElement;
function placeProfileMenu() {
  const menu = $('#profileMenu');
  if (menu.parentElement !== document.body) document.body.appendChild(menu);
  menu.classList.toggle('pm-sheet', isPhoneUI());
  menu.classList.toggle('pm-float', !isPhoneUI());
}
$('#topProfile').addEventListener('click', (e) => {
  e.stopPropagation();
  if ($('#profileMenu').classList.contains('hidden')) { fillProfile(); $('#profileMenu').classList.remove('hidden'); setTimeout(renderMyColours, 0); }
  else closeProfile();
});
// the name card at the bottom left: your subscription (Billing); clients have none
$('#meCard').addEventListener('click', () => { if (state.me?.role === 'team' && state.me.firm) openPlans(); });
function fillMe() {
  const me = state.me;
  if (!me) return;
  $('#topProfile').textContent = initials(me.name);
  $('#topProfile').style.setProperty('--c', me.color);
  const f = me.firm;
  $('#mePlan').textContent = f ? `${f.planName} · ₹${f.total.toLocaleString('en-IN')}/${f.cycle} ›` : '';
  $('#meCard').classList.toggle('static', me.role !== 'team' || !f);
}
setInterval(fillMe, 1000);
placeProfileMenu();
phoneMQ.addEventListener('change', () => { placeProfileMenu(); markTab(); });

tabBar.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  const tab = b.dataset.tab;
  if (tab !== 'account') closeProfile();
  if (tab !== 'team' && typeof closeTeam === 'function') closeTeam();
  if (tab !== 'matters') setRailOpen(false);
  if (tab === 'home') $('#homeBtn').click();
  if (tab === 'clients') $('#clientsBtn').click();
  if (tab === 'team') $('#teamBtn').click();
  if (tab === 'matters') setRailOpen(!$('.rail').classList.contains('open'));
  if (tab === 'account') {
    if ($('#profileMenu').classList.contains('hidden')) { fillProfile(); $('#profileMenu').classList.remove('hidden'); setTimeout(renderMyColours, 0); }
    else closeProfile();
  }
  markTab();
});
// which tab is lit
function markTab() {
  const on = !$('#profileMenu').classList.contains('hidden') ? 'account'
    : !$('#teamPanel').classList.contains('hidden') ? 'team'
    : $('.rail').classList.contains('open') ? 'matters'
    : !$('#explorer').classList.contains('hidden') ? 'clients'
    : !$('#home').classList.contains('hidden') ? 'home' : '';
  $$('[data-tab]', tabBar).forEach((b) => b.classList.toggle('on', b.dataset.tab === on));
}
document.addEventListener('click', () => setTimeout(markTab, 0));
setInterval(markTab, 800);

// Clients: the + button and its sheet (it uses the explorer's own New buttons)
$('#exFab').addEventListener('click', () => {
  const sheet = $('#exNewSheet');
  const opts = ['exNewClient', 'exNewFolder', 'exNewDraft', 'exUpload'].filter((id) => !$(`#${id}`).classList.contains('hidden'));
  sheet.innerHTML = opts.map((id) => `<button type="button" data-press="${id}">${$(`#${id}`).textContent.replace('＋', '').trim()}</button>`).join('')
    + '<button type="button" class="ex-sheet-cancel" data-press="">Cancel</button>';
  sheet.classList.toggle('hidden');
});
$('#exNewSheet').addEventListener('click', (e) => {
  const b = e.target.closest('[data-press]');
  if (!b) return;
  $('#exNewSheet').classList.add('hidden');
  if (b.dataset.press) $(`#${b.dataset.press}`).click();
});
