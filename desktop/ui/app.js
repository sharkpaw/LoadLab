// The page of this computer. It asks the app for its state once a second; the app holds all of it.
const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);

const WORDS = {
  en: {
    thisComputer: 'This computer', dashboard: 'LoadLab dashboard', address: 'Address of LoadLab', signIn: 'Sign in to LoadLab', cancel: 'Cancel', connect: 'Connect', stop: 'Stop test',
    connectTitle: 'Connect this computer to LoadLab',
    connectText: 'LoadLab can then run its load tests from here. Plans and results stay in LoadLab.',
    signInHint: 'Then choose Test servers → Add test server there.',
    code: 'Or enter a pairing code from LoadLab', codeOnly: 'Pairing code', invited: 'LoadLab at {server} wants to run tests on this computer. Connect only if you know this address.',
    users: 'Users', rate: 'Requests/s', errors: 'Errors', total: 'Requests', k6cpu: 'Of its CPU',
    offlineTest: 'LoadLab has not been reachable for {n} s. The test goes on and its results are kept; after 60 s it ends.',
    wantedTitle: 'Waiting for your approval', wantedText: 'A test wanted to send requests to these addresses. Allow only addresses that belong to you or that you may test.',
    wantedBy: 'for “{site}”', wantedPrivate: 'in your local network, for “{site}”', allow: 'Allow',
    ready: 'Ready. Tests from LoadLab start here by themselves.', pausedText: 'Paused. This computer takes no new tests.', pause: 'Pause', resume: 'Resume',
    last: 'Last test: {name} · {n} requests · {time}',
    limits: 'What tests may use', cores: 'Processor cores:', coresOf: '{n} of {total}', maxUsers: 'Virtual users at most', estimated: 'about {n}',
    machine: 'In use right now: {cpu}% of the processor, {used} of {total} memory',
    hostsTitle: 'Addresses that may be tested from here', hostsText: 'Tests cannot reach anything else from this computer, whatever LoadLab asks for. *.example.com includes all subdomains.',
    noHosts: 'None yet, so no test can run here.', remove: 'Remove', everything: 'every public address', localNetwork: 'local network',
    privateHost: 'This address is on this computer or in my local network',
    linked: 'Connected to {server} as “{name}”.', disconnect: 'Disconnect', disconnectSure: 'Disconnect this computer? A running test ends. To connect again you need a new code.',
    s_starting: 'Starting…', s_unpaired: 'Not connected', s_connecting: 'Connecting…', s_online: 'Connected', s_paused: 'Paused', s_testing: 'Test is running', s_offline: 'LoadLab cannot be reached', s_revoked: 'The connection was revoked in LoadLab', s_asking: 'Waiting for access to the key. Please allow it in the window of the system.', s_missing: 'The key of this computer cannot be read. Connect it again with a new code.',
    t_preparing: 'Preparing…', t_stopping: 'Stopping…', t_sending: 'Sending the last results…', t_running: '{a} of about {b}',
    e_invalid_url: 'This is not an address of LoadLab. Example: https://loadlab.example.com', e_https_required: 'The address must start with https://', e_invalid_host: 'This is not a host name. Examples: shop.example.com, *.example.com',
    e_no_answer: 'LoadLab did not answer.', e_agent_stopped: 'The test program is just starting. Try again in a moment.', e_keychain_failed: 'The key could not be saved in the keychain.', e_no_server: 'Enter the address of LoadLab first.',
    e_code: 'This code is wrong, was already used or has expired. Create a new one in LoadLab.', e_unreachable: 'LoadLab cannot be reached at this address.',
  },
  tr: {
    thisComputer: 'Bu bilgisayar', dashboard: 'LoadLab paneli', address: 'LoadLab adresi', signIn: 'LoadLab’e giriş yap', cancel: 'Vazgeç', connect: 'Bağla', stop: 'Testi durdur',
    connectTitle: 'Bu bilgisayarı LoadLab’e bağla',
    connectText: 'Bağlayınca LoadLab yük testlerini buradan da çalıştırabilir. Planlar ve sonuçlar LoadLab’de kalır.',
    signInHint: 'Sonra orada Test sunucuları → Test sunucusu ekle’yi seçin.',
    code: 'Ya da LoadLab’deki bağlantı kodunu yazın', codeOnly: 'Bağlantı kodu', invited: '{server} adresindeki LoadLab bu bilgisayarda test çalıştırmak istiyor. Yalnızca bu adresi tanıyorsanız bağlayın.',
    users: 'Kullanıcı', rate: 'İstek/sn', errors: 'Hata', total: 'İstek', k6cpu: 'İşlemci payı',
    offlineTest: 'LoadLab’e {n} sn’dir ulaşılamıyor. Test sürüyor ve sonuçlar saklanıyor; 60 sn’de test biter.',
    wantedTitle: 'Onayınızı bekleyenler', wantedText: 'Bir test bu adreslere istek göndermek istedi. Yalnızca size ait ya da test etme izniniz olan adreslere izin verin.',
    wantedBy: '“{site}” için', wantedPrivate: 'yerel ağınızda, “{site}” için', allow: 'İzin ver',
    ready: 'Hazır. LoadLab’den gelen testler kendiliğinden başlar.', pausedText: 'Duraklatıldı. Bu bilgisayar yeni test almıyor.', pause: 'Duraklat', resume: 'Devam et',
    last: 'Son test: {name} · {n} istek · {time}',
    limits: 'Testler ne kadarını kullanabilir', cores: 'İşlemci çekirdeği:', coresOf: '{n} / {total}', maxUsers: 'En çok sanal kullanıcı', estimated: 'yaklaşık {n}',
    machine: 'Şu an kullanılan: işlemcinin %{cpu} kadarı, belleğin {used} / {total} kadarı',
    hostsTitle: 'Buradan test edilebilecek adresler', hostsText: 'LoadLab ne isterse istesin, testler bu bilgisayardan başka hiçbir adrese ulaşamaz. *.example.com bütün alt alan adlarını kapsar.',
    noHosts: 'Henüz yok; burada test çalışamaz.', remove: 'Kaldır', everything: 'internetteki bütün adresler', localNetwork: 'yerel ağ',
    privateHost: 'Bu adres bu bilgisayarda ya da yerel ağımda',
    linked: '{server} adresine “{name}” adıyla bağlı.', disconnect: 'Bağlantıyı kes', disconnectSure: 'Bu bilgisayarın bağlantısı kesilsin mi? Çalışan test biter. Yeniden bağlamak için yeni kod gerekir.',
    s_starting: 'Başlatılıyor…', s_unpaired: 'Bağlı değil', s_connecting: 'Bağlanıyor…', s_online: 'Bağlı', s_paused: 'Duraklatıldı', s_testing: 'Test çalışıyor', s_offline: 'LoadLab’e ulaşılamıyor', s_revoked: 'Bağlantı LoadLab’de iptal edildi', s_asking: 'Anahtara erişim bekleniyor. Sistemin açtığı pencerede izin verin.', s_missing: 'Bu bilgisayarın anahtarı okunamıyor. Yeni bir kodla yeniden bağlayın.',
    t_preparing: 'Hazırlanıyor…', t_stopping: 'Durduruluyor…', t_sending: 'Son sonuçlar gönderiliyor…', t_running: '{a} / yaklaşık {b}',
    e_invalid_url: 'Bu bir LoadLab adresi değil. Örnek: https://loadlab.example.com', e_https_required: 'Adres https:// ile başlamalı', e_invalid_host: 'Bu bir adres değil. Örnekler: shop.example.com, *.example.com',
    e_no_answer: 'LoadLab yanıt vermedi.', e_agent_stopped: 'Test programı yeni başlıyor. Biraz sonra yeniden deneyin.', e_keychain_failed: 'Anahtar, Anahtar Zinciri’ne kaydedilemedi.', e_no_server: 'Önce LoadLab adresini girin.',
    e_code: 'Bu kod yanlış, daha önce kullanılmış ya da süresi dolmuş. LoadLab’de yeni bir kod oluşturun.', e_unreachable: 'Bu adreste LoadLab’e ulaşılamıyor.',
  },
};
let lang = 'en';
const t = (key, vars = {}) => WORDS[lang][key].replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const number = (v, digits = 0) => (v == null ? '—' : v.toLocaleString(lang, { maximumFractionDigits: digits }));
const percent = (v) => v.toLocaleString(lang, { style: 'percent', maximumFractionDigits: 1 });
const bytes = (v) => `${number(v / 1024 ** 3, 1)} GB`;
const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function errorText(e) {
  const text = String(e?.message ?? e);
  if (WORDS[lang][`e_${text}`]) return t(`e_${text}`);
  if (/pairing code/.test(text)) return t('e_code');
  if (/connect|fetch|timed out|ECONN|certificate|LoadLab answered/i.test(text)) return t('e_unreachable');
  return text;
}
const showError = (e) => {
  $('error').hidden = !e;
  $('error').textContent = e ? errorText(e) : '';
};
async function run(command, args) {
  showError(null);
  try {
    await invoke(command, args);
    await refresh();
    return true;
  } catch (e) {
    showError(e);
    return false;
  }
}
function item(text, hint, label, action) {
  const li = document.createElement('li');
  const span = document.createElement('span');
  span.className = 'grow';
  const strong = document.createElement('strong');
  strong.textContent = text;
  span.append(strong);
  if (hint) {
    const small = document.createElement('small');
    small.textContent = hint;
    span.append(' ', small);
  }
  const button = document.createElement('button');
  button.textContent = label;
  button.setAttribute('aria-label', `${label}: ${text}`);
  button.onclick = action;
  li.append(span, button);
  return li;
}
/** Rebuilds a list only when it changed, so a button does not disappear under the pointer. */
function list(id, data, make) {
  const key = lang + JSON.stringify(data);
  if ($(id).dataset.key === key) return;
  $(id).dataset.key = key;
  $(id).replaceChildren(...make());
}

let view = null;
let invited = '';

function draw() {
  const { settings, status, invitation } = view;
  const connection = status?.connection ?? 'starting';
  const job = status?.job;
  // a revoked key has to be replaced, so the form comes back
  const connected = settings.paired && view.key === 'known' && !['revoked', 'unpaired', 'starting'].includes(connection);
  const state = settings.paired && view.key !== 'known' ? view.key : connection === 'online' ? (job ? 'testing' : settings.paused ? 'paused' : 'online') : connection;

  $('name').textContent = status?.name ?? t('thisComputer');
  $('stateText').textContent = t(`s_${state}`);
  $('state').dataset.state = state;
  $('dashboard').hidden = !settings.server;

  $('connect').hidden = !invitation && (connected || connection === 'starting' || state === 'asking');
  const key = invitation ? invitation.server + invitation.code : '';
  if (key !== invited) {
    invited = key;
    $('server').value = invitation?.server ?? settings.server ?? '';
    $('code').value = invitation?.code ?? '';
  } else if (!$('server').value && document.activeElement !== $('server')) $('server').value = settings.server ?? '';
  $('invited').hidden = $('cancelInvite').hidden = !invitation;
  $('signInRow').hidden = !!invitation;
  document.querySelector('label[for=code]').textContent = t(invitation ? 'codeOnly' : 'code');
  if (invitation) $('invited').textContent = t('invited', { server: invitation.server });

  $('test').hidden = !job;
  if (job) {
    const elapsed = job.startedAt ? (Date.now() - job.startedAt) / 1000 : 0;
    $('testName').textContent = job.name;
    $('testSite').textContent = `${job.site} · ${job.host}`;
    $('progress').value = Math.min(1, elapsed / job.durationSec);
    $('testTime').textContent = job.state === 'running' ? t('t_running', { a: clock(elapsed), b: clock(job.durationSec) }) : t(`t_${job.state}`);
    $('vus').textContent = number(job.vus);
    $('rps').textContent = number(job.rps);
    $('p95').textContent = job.p95 == null ? '—' : `${number(job.p95, job.p95 < 100 ? 1 : 0)} ms`;
    $('errors').textContent = percent(job.errorRate);
    $('requests').textContent = number(job.requests);
    $('cpu').textContent = job.cpuPct == null ? '—' : percent(job.cpuPct / 100 / status.cores);
    $('stopTest').disabled = job.state === 'stopping' || job.state === 'sending';
    $('offline').hidden = !job.offlineSec;
    $('offline').textContent = t('offlineTest', { n: job.offlineSec });
  }

  const wanted = status?.wanted ?? [];
  $('wanted').hidden = !wanted.length;
  list('wantedList', wanted, () => wanted.map((w) => item(w.host, t(w.private ? 'wantedPrivate' : 'wantedBy', { site: w.site }), t('allow'), () => run('allow_host', { host: w.host, private: w.private }))));

  $('idle').hidden = !connected || !!job;
  $('idleText').textContent = t(settings.paused ? 'pausedText' : 'ready');
  $('pause').textContent = t(settings.paused ? 'resume' : 'pause');
  $('last').hidden = !status?.last;
  if (status?.last) $('last').textContent = t('last', { name: status.last.name, n: number(status.last.requests), time: new Date(status.last.endedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }) });

  if (status) {
    $('cores').max = status.totalCores;
    if (document.activeElement !== $('cores')) $('cores').value = settings.cores;
    $('coresText').textContent = t('coresOf', { n: $('cores').value, total: status.totalCores });
    if (document.activeElement !== $('maxVus')) $('maxVus').value = settings.max_vus ?? '';
    $('maxVus').placeholder = t('estimated', { n: number(status.maxVus) });
    $('machine').textContent = t('machine', { cpu: status.cpuPct ?? '—', used: bytes(status.memUsed), total: bytes(status.memTotal) });
  }

  list('hosts', settings.hosts, () =>
    settings.hosts.length
      ? settings.hosts.map((h) => item(h.host, h.host === '*' ? t('everything') : h.private ? t('localNetwork') : '', t('remove'), () => run('remove_host', { host: h.host })))
      : [Object.assign(document.createElement('li'), { className: 'muted', textContent: t('noHosts') })],
  );

  $('linked').hidden = !connected;
  $('linkedText').textContent = t('linked', { server: status?.server ?? settings.server ?? '', name: status?.name ?? '…' });
}

async function refresh() {
  view = await invoke('view');
  const next = view.turkish ? 'tr' : 'en';
  if ($('page').hidden || next !== lang) {
    lang = next;
    document.documentElement.lang = lang;
    for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
    $('page').hidden = false;
  }
  draw();
}

$('connectForm').onsubmit = async (e) => {
  e.preventDefault();
  $('connectButton').disabled = true;
  if (await run('connect', { server: $('server').value, code: $('code').value })) $('code').value = '';
  $('connectButton').disabled = false;
};
$('signIn').onclick = () => run('show_dashboard', { server: $('server').value });
$('cancelInvite').onclick = () => run('forget_invitation');
$('dashboard').onclick = () => run('show_dashboard');
$('stopTest').onclick = () => run('stop_test');
$('pause').onclick = () => run('set_paused', { paused: !view.settings.paused });
$('cores').oninput = () => draw();
const saveLimits = () => run('set_limits', { cores: Number($('cores').value), maxVus: Number($('maxVus').value) || null });
$('cores').onchange = saveLimits;
$('maxVus').onchange = saveLimits;
$('hostForm').onsubmit = async (e) => {
  e.preventDefault();
  if (await run('allow_host', { host: $('host').value, private: $('private').checked })) {
    $('host').value = '';
    $('private').checked = false;
  }
};
// asks in the page: the window has no confirm()
$('disconnect').onclick = () => {
  if ($('disconnect').dataset.sure) {
    delete $('disconnect').dataset.sure;
    return void run('disconnect');
  }
  $('disconnect').dataset.sure = '1';
  $('error').hidden = false;
  $('error').textContent = t('disconnectSure');
  setTimeout(() => delete $('disconnect').dataset.sure, 8000);
};

refresh().catch(showError);
// covered or hidden, the page stands still; it must not greet its owner with old numbers
document.addEventListener('visibilitychange', () => document.hidden || refresh().catch(() => {}));
setInterval(() => document.hidden || refresh().catch(() => {}), 1000);
