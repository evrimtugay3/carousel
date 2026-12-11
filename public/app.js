const content = document.querySelector('#content');
const headerActions = document.querySelector('#header-actions');
const announcement = document.querySelector('#announcement');
const feedback = document.querySelector('#feedback');
const dialog = document.querySelector('#dialog');
const storageKey = 'carousel.dm.rooms';
const resourceLabels = { action: 'Action', bonusAction: 'Bonus Action', reaction: 'Reaction' };
const timeFormat = new Intl.DateTimeFormat('tr-TR', { hour: '2-digit', minute: '2-digit' });
const hpAmounts = new Map();

let session;
let controller;
let state;
let connected = false;
let pending = false;
let offlineMessage = '';
let feedbackTimer;
let lastHeader = '';
let lastMain = '';
let dialogMode;
let logLimit = 50;
let deferredFocus;

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function html(value) {
  const characters = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, character => characters[character]);
}

function recentRooms() {
  try {
    const rooms = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return Array.isArray(rooms) ? rooms.filter(room => typeof room?.name === 'string' && readSession(room.hash)?.role === 'dm') : [];
  } catch {
    return [];
  }
}

function rememberRoom(roomId, token, name) {
  try {
    const hash = sessionHash('dm', roomId, token);
    const rooms = recentRooms().filter(room => !room.hash.startsWith(`#dm=${roomId}.`));
    localStorage.setItem(storageKey, JSON.stringify([{ hash, name }, ...rooms].slice(0, 12)));
  } catch {
    // The private link remains available if browser storage is disabled.
  }
}

function readSession(hash) {
  const match = /^#(dm|player)=([A-Za-z0-9_-]{4,128})\.([A-Za-z0-9_-]{16,128})$/.exec(hash);
  return match && { role: match[1], roomId: match[2], token: match[3] };
}

function sessionHash(role, roomId, token) {
  return `#${role}=${roomId}.${token}`;
}

function navigate(hash = '') {
  history.pushState(null, '', `/${hash}`);
  openRoute();
}

function connectionStatus() {
  return `<span class="connection ${connected ? 'is-connected' : ''}"><span aria-hidden="true"></span>${connected ? 'Canlı' : 'Bağlanıyor'}</span>`;
}

function landing() {
  const rooms = recentRooms();
  return `<div class="landing">
    <section class="landing-intro">
      <div class="orbit-art" aria-hidden="true"><span></span><span></span><span></span></div>
      <h1>Savaş<br>masası<span>.</span></h1>
      <p>Sen savaşı yönet. Oyuncular kendi sıralarını ve karakter durumlarını telefonlarından takip etsin.</p>
    </section>
    <div class="landing-forms">
      <form class="panel new-room" data-form="room">
        <h2>Yeni savaş</h2>
        <label for="room-name">Savaş adı</label>
        <input id="room-name" name="name" maxlength="80" required placeholder="Örn. Sisli Orman" autocomplete="off" data-focus="room-name">
        <button class="button primary" type="submit" ${pending ? 'disabled' : ''}>${pending ? 'Açılıyor…' : 'Savaşı oluştur'}</button>
      </form>
      ${rooms.length ? `<section class="panel recent"><h2>Son savaşlar</h2><ul>${rooms.map(room => `<li><a data-route href="${html(room.hash)}">${html(room.name)}</a></li>`).join('')}</ul></section>` : ''}
    </div>
  </div>`;
}

function hpMeter(actor) {
  const percent = actor.hp / actor.maxHp;
  const label = `${actor.hp} / ${actor.maxHp} can`;
  const severity = percent <= 0.25 ? 'critical' : percent <= 0.5 ? 'low' : '';
  return `<progress class="hp-meter ${severity}" max="${actor.maxHp}" value="${actor.hp}" aria-label="${label}"></progress>`;
}

function resourceButtons(actor, role, active, myTurn) {
  return Object.entries(resourceLabels).map(([resource, label]) => {
    const used = actor.resources[resource];
    const disabled = !connected || pending || !active || (role === 'player' && !myTurn && resource !== 'reaction');
    return `<button type="button" class="resource ${used ? 'used' : ''}" data-action="resource" data-id="${actor.id}" data-resource="${resource}" data-used="${!used}" data-focus="${actor.id}-${resource}" aria-pressed="${used}" ${disabled ? 'disabled' : ''}>
      <span class="resource-check" aria-hidden="true">${used ? '✓' : ''}</span><span>${label}</span>${role === 'player' ? `<span class="resource-status">${used ? 'Kullanıldı' : 'Hazır'}</span>` : ''}
    </button>`;
  }).join('');
}

function combatantRows() {
  return state.combatants.map((actor, index) => {
    const id = actor.id;
    const active = state.status === 'active' && state.currentId === id;
    const setup = state.status !== 'active';
    const disabled = pending || !connected ? 'disabled' : '';
    return `<li class="combatant ${active ? 'active' : ''}">
      <div class="combatant-main">
        <span class="initiative" title="İnisiyatif" aria-label="İnisiyatif ${actor.initiative}">${actor.initiative}</span>
        <div class="identity"><h3>${html(actor.name)}</h3><p>${actor.kind === 'player' ? 'Oyuncu' : 'Yaratık'}${active ? ' <span class="current-tag">Sırası</span>' : ''}</p></div>
        <div class="roster-hp"><span><strong>${actor.hp}</strong> / ${actor.maxHp} HP</span>${hpMeter(actor)}</div>
        <div class="roster-stat"><strong>${actor.ac ?? '—'}</strong><span>AC</span></div>
        <div class="roster-stat passive"><strong>${actor.passivePerception ?? '—'}</strong><span>Pasif algı</span></div>
        <button type="button" class="button compact" data-id="${id}" data-action="edit" data-focus="${id}-edit" aria-label="${html(actor.name)} bilgilerini düzenle" ${disabled}>Düzenle</button>
      </div>
      <div class="combatant-tools">
        <div class="resources" role="group" aria-label="${html(actor.name)} aksiyonları">${resourceButtons(actor, 'dm', !setup, active)}</div>
        <form class="hp-form" data-form="hp" data-id="${id}">
          <label class="visually-hidden" for="amount-${id}">${html(actor.name)} can değişikliği</label>
          <input id="amount-${id}" data-hp="${id}" data-focus="${id}-hp" name="amount" type="number" inputmode="numeric" min="1" max="9999" required placeholder="HP" value="${html(hpAmounts.get(id))}" ${disabled}>
          <button class="button compact damage" type="submit" value="damage" ${disabled}>Hasar</button><button class="button compact heal" type="submit" value="heal" ${disabled}>İyileştir</button>
        </form>
      </div>
      <div class="combatant-meta">
        ${actor.kind === 'player' ? `<button class="button link-button" type="button" data-action="share-player" data-id="${id}" data-focus="${id}-share">Oyuncu linkini kopyala</button>` : ''}
        <div class="move" aria-label="Tur sırası">
          <button type="button" class="button arrow" aria-label="${html(actor.name)} yukarı taşı" title="Yukarı taşı" data-action="move" data-direction="-1" data-id="${id}" data-focus="${id}-up" ${index === 0 ? 'disabled' : disabled}>↑</button>
          <button type="button" class="button arrow" aria-label="${html(actor.name)} aşağı taşı" title="Aşağı taşı" data-action="move" data-direction="1" data-id="${id}" data-focus="${id}-down" ${index === state.combatants.length - 1 ? 'disabled' : disabled}>↓</button>
        </div>
      </div>
    </li>`;
  }).join('');
}

function logEvent(event) {
  const name = `<strong>${html(event.name)}</strong>`;
  switch (event.type) {
    case 'start': return 'Savaş başladı.';
    case 'end': return 'Savaş bitti.';
    case 'turn': return `${name} · sıra başladı.`;
    case 'resource': return `${name} · ${html(resourceLabels[event.resource])} ${event.used ? 'kullanıldı' : 'geri alındı'}.`;
    case 'damage': return `${name} ${event.amount} hasar aldı · ${event.hp} HP`;
    case 'heal': return `${name} · ${event.amount} iyileştirme · ${event.hp} HP`;
    default: return '';
  }
}

function logList(events) {
  if (!events.length) return '<p class="empty-log">Hamle, hasar ve sıra kayıtları burada görünecek.</p>';
  return `<ol class="log-list">${events.slice(0, logLimit).map(event => {
    const line = logEvent(event);
    if (!line) return '';
    return `<li class="log-entry log-entry-${html(event.type)}"><div>${line}</div><div class="log-meta">${event.round ? `Tur ${event.round} <span>·</span> ` : ''}<time datetime="${html(event.at)}">${timeFormat.format(new Date(event.at))}</time></div></li>`;
  }).join('')}${events.length > logLimit ? '<li><button class="button link-button" data-action="more-log" data-focus="more-log">Daha fazla kayıt göster</button></li>' : ''}</ol>`;
}

function dmScreen() {
  const active = state.status === 'active';
  const current = state.combatants.find(actor => actor.id === state.currentId);
  const disabled = pending || !connected ? 'disabled' : '';
  return `<div class="dm-screen">
    <header class="encounter-heading"><div><div class="eyebrow">DM ekranı</div><h1>${html(state.name)}</h1></div>
      <button class="button" data-action="share-dm" data-focus="share-dm">DM linkini kopyala</button>
    </header>
    <section class="turn-banner ${active ? 'is-active' : ''}" aria-label="Savaş durumu">
      <div class="turn-detail">
        ${active ? `<span class="turn-number"><span>Tur</span><strong>${state.round}</strong></span>` : ''}
        <div class="turn-copy">${active ? '<div class="eyebrow">Şu an oynuyor</div>' : ''}<h2 class="turn-title">${active ? html(current?.name ?? 'Savaş sürüyor') : state.status === 'ended' ? 'Savaş bitti' : 'Savaş hazırlığı'}</h2></div>
      </div>
      <div class="turn-actions">
        ${active ? '<button class="button quiet" data-action="end" data-focus="end" ' + disabled + '>Savaşı bitir</button>' : ''}
        <button class="button primary" data-action="${active ? 'advance' : 'start'}" data-focus="turn-control" ${state.combatants.length ? disabled : 'disabled'}>${active ? 'Turu ilerlet' : state.status === 'ended' ? 'Yeniden başlat' : 'Savaşı başlat'}</button>
      </div>
    </section>
    <div class="dm-grid">
      <section class="panel roster-panel" aria-labelledby="roster-heading">
        <div class="panel-heading roster-heading"><div><h2 id="roster-heading">Tur sırası</h2><p>${state.combatants.length} katılımcı</p></div><button class="button add-button" data-action="add" data-focus="add" ${disabled}><span aria-hidden="true">+</span> Katılımcı ekle</button></div>
        ${state.combatants.length ? `<div class="sort-row"><span>İnisiyatif</span><button class="button link-button" data-action="sort" data-focus="sort" ${state.combatants.length > 1 ? disabled : 'disabled'}>İnisiyatife göre sırala</button></div><ol class="roster">${combatantRows()}</ol>` : '<div class="empty-roster"><span class="empty-mark" aria-hidden="true"></span><p>İlk oyuncuyu veya yaratığı ekle.</p></div>'}
      </section>
      <section class="panel log-panel" aria-labelledby="log-heading"><div class="panel-heading"><h2 id="log-heading">Savaş kaydı</h2></div>${logList(state.log)}</section>
    </div>
  </div>`;
}

function playerScreen() {
  const actor = state.combatant;
  const active = state.status === 'active';
  const turnText = state.isMyTurn ? 'Sıra sende' : active ? 'Sıranı bekle' : state.status === 'ended' ? 'Savaş bitti' : 'Savaşın başlaması bekleniyor';
  return `<article class="player-screen">
    <h1>${html(actor.name)}</h1>
    <div class="player-turn ${state.isMyTurn ? 'my-turn' : ''}"><span class="turn-indicator" aria-hidden="true"></span><strong>${turnText}</strong></div>
    <section class="player-stats" aria-label="Karakter durumu">
      <div class="panel player-hp"><span>Can</span><div><strong>${actor.hp}</strong><span> / ${actor.maxHp} HP</span></div>${hpMeter(actor)}</div>
      <div class="panel player-stat"><strong>${actor.ac ?? '—'}</strong><span>AC</span></div>
      <div class="panel player-stat"><strong>${actor.passivePerception ?? '—'}</strong><span>Pasif algı</span></div>
    </section>
    <section class="player-resources" aria-labelledby="action-heading"><h2 id="action-heading">Aksiyonlar</h2>${resourceButtons(actor, 'player', active, state.isMyTurn)}</section>
  </article>`;
}

function render() {
  const focused = document.activeElement?.dataset.focus ?? (document.activeElement === document.body ? deferredFocus : undefined);
  const roomName = content.querySelector('#room-name')?.value;
  const header = session ? `${connectionStatus()}${session.role === 'dm' ? '<a href="/" class="button quiet" data-route>Savaşlar</a>' : ''}` : '';
  const main = !session ? landing() : !state ? `<div class="notice panel"><h1>${offlineMessage ? 'Bağlantı açılamadı' : 'Bağlanıyor…'}</h1>${offlineMessage ? `<p>${html(offlineMessage)}</p><a href="/" class="button" data-route>Savaşlara dön</a>` : ''}</div>` : state.role === 'dm' ? dmScreen() : playerScreen();
  if (header !== lastHeader) {
    headerActions.innerHTML = header;
    lastHeader = header;
  }
  if (main !== lastMain) {
    const logScroll = content.querySelector('.log-list')?.scrollTop ?? 0;
    content.innerHTML = main;
    lastMain = main;
    if (logScroll && content.querySelector('.log-list')) content.querySelector('.log-list').scrollTop = logScroll;
    if (roomName != null && content.querySelector('#room-name')) content.querySelector('#room-name').value = roomName;
    if (focused) {
      const replacement = content.querySelector(`[data-focus="${CSS.escape(focused)}"]`);
      deferredFocus = replacement?.disabled && pending ? focused : undefined;
      replacement?.focus({ preventScroll: true });
    }
  }
  content.setAttribute('aria-busy', String(Boolean(session && !state && !offlineMessage)));
}

function showFeedback(message) {
  clearTimeout(feedbackTimer);
  feedback.textContent = message;
  feedback.classList.add('visible');
  feedbackTimer = setTimeout(() => feedback.classList.remove('visible'), 3500);
}

function setConnected(value) {
  if (connected !== value) {
    connected = value;
    render();
  }
}

function useState(next) {
  const first = !state;
  if (state && state.revision >= next.revision) return;
  if (next.role === 'player' && (next.isMyTurn || state?.isMyTurn) && next.isMyTurn !== state?.isMyTurn) {
    announcement.textContent = next.isMyTurn ? 'Sıra sende' : 'Sıran sona erdi';
  }
  state = next;
  offlineMessage = '';
  if (next.role === 'dm' && first) rememberRoom(session.roomId, session.token, next.name);
  render();
}

function roomPath(active, suffix = '') {
  return `/api/rooms/${active.roomId}${suffix}`;
}

async function request(path, { method = 'GET', token, body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method, headers, signal, cache: 'no-store', body: body && JSON.stringify(body) });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new RequestError(payload?.error ?? 'Sunucuya ulaşılamıyor.', response.status);
  return payload;
}

function isInvalid(error) {
  return error.status === 401 || error.status === 403 || error.status === 404;
}

function failLink(message) {
  controller?.abort();
  if (dialog.open) dialog.close();
  state = undefined;
  offlineMessage = message;
  connected = false;
  render();
}

async function refresh(active, signal) {
  try {
    const next = await request(roomPath(active), { token: active.token, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
    if (signal.aborted) return;
    setConnected(true);
    useState(next);
  } catch (error) {
    if (signal.aborted) return;
    if (isInvalid(error)) failLink('Savaş bağlantısı geçersiz veya artık kullanımda değil.');
    else {
      offlineMessage = 'Sunucuya ulaşılamıyor. Bağlantı tekrar deneniyor.';
      setConnected(false);
      render();
    }
  }
}

async function stream(active, signal) {
  const streamController = new AbortController();
  const streamSignal = AbortSignal.any([signal, streamController.signal]);
  let timer = setTimeout(() => streamController.abort(), 28000);
  try {
    const response = await fetch(roomPath(active, '/events'), {
      headers: { Authorization: `Bearer ${active.token}`, Accept: 'text/event-stream' },
      cache: 'no-store', signal: streamSignal,
    });
    if (!response.ok || !response.body) throw new RequestError('Canlı bağlantı kesildi.', response.status);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (!streamSignal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(() => streamController.abort(), 28000);
      buffer += value;
      buffer = buffer.replace(/\r\n/g, '\n');
      let eventEnd = buffer.indexOf('\n\n');
      while (eventEnd >= 0) {
        const data = buffer.slice(0, eventEnd).split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        buffer = buffer.slice(eventEnd + 2);
        if (data && !signal.aborted) {
          setConnected(true);
          useState(JSON.parse(data));
        }
        eventEnd = buffer.indexOf('\n\n');
      }
    }
  } finally {
    clearTimeout(timer);
    streamController.abort();
  }
}

function wait(signal) {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, 1800);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

async function listen(active, signal) {
  while (!signal.aborted) {
    try {
      await stream(active, signal);
    } catch (error) {
      if (!signal.aborted && isInvalid(error)) failLink('Savaş bağlantısı geçersiz veya artık kullanımda değil.');
    }
    if (signal.aborted) return;
    await refresh(active, signal);
    await wait(signal);
  }
}

function openRoute() {
  controller?.abort();
  controller = undefined;
  if (dialog.open) dialog.close();
  session = readSession(location.hash);
  state = undefined;
  pending = false;
  connected = false;
  offlineMessage = '';
  hpAmounts.clear();
  logLimit = 50;
  deferredFocus = undefined;
  lastMain = '';
  announcement.textContent = '';
  if (!session && location.hash) {
    showFeedback('Bağlantı geçersiz. DM’den yeni bir bağlantı iste.');
    history.replaceState(null, '', '/');
  }
  render();
  if (session) {
    controller = new AbortController();
    refresh(session, controller.signal);
    listen(session, controller.signal);
  }
}

async function runCommand(body) {
  if (pending || !session || !connected) return false;
  const active = session;
  const signal = controller.signal;
  pending = true;
  render();
  try {
    const next = await request(roomPath(active, '/commands'), { method: 'POST', token: active.token, body, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    if (signal.aborted) return false;
    useState(next);
    return true;
  } catch (error) {
    if (!signal.aborted) {
      if (error.status === 401) failLink('Savaş bağlantısı geçersiz veya artık kullanımda değil.');
      else if (error.status === 404) refresh(active, signal);
      const message = error instanceof RequestError ? error.message : 'Bağlantı kesildi. Tekrar dene.';
      const inlineError = dialog.open && dialog.querySelector('.form-error');
      if (inlineError) inlineError.textContent = message;
      else showFeedback(message);
    }
    return false;
  } finally {
    if (session === active) {
      pending = false;
      render();
    }
  }
}

function showDialog(mode, title, body) {
  dialogMode = mode;
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialog-heading">${title}</h2><button class="button compact" data-action="close-dialog" type="button">Kapat</button></div>${body}`;
  dialog.setAttribute('aria-labelledby', 'dialog-heading');
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[autofocus]')?.focus();
}

function numberInput(label, field, value, min, max, optional = false) {
  return `<label>${label}<input type="number" inputmode="${min < 0 ? 'text' : 'numeric'}" name="${field}" value="${html(value)}" min="${min}" max="${max}" ${optional ? '' : 'required'}></label>`;
}

function editDialog(actor) {
  showDialog('actor', actor ? 'Katılımcıyı düzenle' : 'Katılımcı ekle', `<form data-form="actor" data-id="${actor?.id ?? ''}">
    <fieldset class="dialog-fields">
      <label class="full">Karakter adı<input name="name" maxlength="80" required value="${html(actor?.name)}" autocomplete="off" autofocus></label>
      ${actor ? '' : '<label>Tür<select name="kind"><option value="player">Oyuncu</option><option value="monster">Yaratık</option></select></label>'}
      ${numberInput('İnisiyatif', 'initiative', actor?.initiative ?? 0, -100, 100)}
      ${numberInput('AC', 'ac', actor ? actor.ac : 10, 0, 99, true)}
      ${numberInput('Pasif algı', 'passivePerception', actor ? actor.passivePerception : 10, 0, 99, true)}
      ${numberInput('Azami can', 'maxHp', actor?.maxHp ?? 10, 1, 9999)}
      ${numberInput('Mevcut can (isteğe bağlı)', 'hp', actor?.hp, 0, actor?.maxHp ?? 10, true)}
      <p class="form-error full" aria-live="polite"></p>
      <div class="dialog-actions full">${actor ? `<button class="button danger" type="button" data-action="remove" data-id="${actor.id}">Katılımcıyı çıkar</button>` : ''}<button type="submit" class="button primary">${actor ? 'Kaydet' : 'Ekle'}</button></div>
    </fieldset>
  </form>`);
}

function confirmDialog(action, actor) {
  const remove = action === 'remove';
  showDialog('confirm', remove ? 'Katılımcı çıkarılsın mı?' : 'Savaş bitirilsin mi?', `<form data-form="confirm" data-command="${action}" data-id="${actor?.id ?? ''}">
    <p>${remove ? `${html(actor.name)} tur sırasından çıkarılacak ve oyuncu bağlantısı kapanacak.` : 'Oyuncu ekranlarında savaşın bittiği görünecek.'}</p>
    <p class="form-error" aria-live="polite"></p>
    <div class="dialog-actions"><button class="button danger" type="submit">${remove ? 'Katılımcıyı çıkar' : 'Savaşı bitir'}</button></div>
  </form>`);
}

async function copyLink(role, actor) {
  const token = role === 'dm' ? session.token : actor?.playerToken;
  if (!token) return;
  const url = `${location.origin}/${sessionHash(role, session.roomId, token)}`;
  const label = role === 'dm' ? 'DM bağlantısı' : 'Oyuncu bağlantısı';
  try {
    await navigator.clipboard.writeText(url);
    showFeedback(`${label} kopyalandı.`);
  } catch {
    showDialog('link', label, `<label class="copy-label">Bağlantıyı kopyala<input type="text" readonly id="copy-link" value="${html(url)}" autofocus></label>`);
    dialog.querySelector('#copy-link').select();
  }
}

function handleClick(event) {
  const route = event.target.closest('[data-route]');
  if (route && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    navigate(route.hash);
    return;
  }
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const { action, id, direction, resource, used } = control.dataset;
  const actor = state?.combatants?.find(entry => entry.id === id);
  switch (action) {
    case 'add': editDialog(); break;
    case 'edit': if (actor) editDialog(actor); break;
    case 'end': confirmDialog('end'); break;
    case 'remove': if (actor) confirmDialog('remove', actor); break;
    case 'share-player': copyLink('player', actor); break;
    case 'share-dm': copyLink('dm'); break;
    case 'close-dialog': dialog.close(); break;
    case 'more-log': logLimit += 50; render(); break;
    case 'sort':
    case 'start':
    case 'advance': runCommand({ type: action }); break;
    case 'move': runCommand({ type: action, id, direction: Number(direction) }); break;
    case 'resource': runCommand({ type: action, id, resource, used: used === 'true' }); break;
  }
}

async function createRoom(form) {
  if (pending) return;
  const name = new FormData(form).get('name').trim();
  if (!name) {
    showFeedback('Bir savaş adı gir.');
    return;
  }
  pending = true;
  render();
  try {
    const created = await request('/api/rooms', { method: 'POST', body: { name }, signal: AbortSignal.timeout(8000) });
    rememberRoom(created.roomId, created.token, created.state.name);
    navigate(sessionHash('dm', created.roomId, created.token));
  } catch (error) {
    showFeedback(error instanceof RequestError ? error.message : 'Savaş oluşturulamadı. Tekrar dene.');
  } finally {
    pending = false;
    render();
  }
}

async function submitDialog(form, body) {
  const submit = form.querySelector('[type="submit"]');
  const error = form.querySelector('.form-error');
  error.textContent = '';
  if (!connected) {
    error.textContent = 'Bağlantı kurulunca tekrar dene.';
    return;
  }
  submit.disabled = true;
  if (await runCommand(body)) dialog.close();
  else submit.disabled = false;
}

function handleSubmit(event) {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const { form: kind, id, command } = form.dataset;
  if (kind === 'room') {
    createRoom(form);
    return;
  }
  const data = new FormData(form);
  if (kind === 'hp') {
    runCommand({ type: event.submitter?.value ?? 'damage', id, amount: Number(data.get('amount')) }).then(success => {
      if (success) {
        hpAmounts.delete(id);
        render();
      }
    });
  } else if (kind === 'actor') {
    const name = data.get('name').trim();
    if (!name) {
      form.querySelector('.form-error').textContent = 'Bir karakter adı gir.';
      return;
    }
    const number = field => data.get(field) === '' ? null : Number(data.get(field));
    const body = { type: id ? 'edit' : 'add', name, initiative: number('initiative'), ac: number('ac'), passivePerception: number('passivePerception'), maxHp: number('maxHp') };
    if (data.get('hp') !== '') body.hp = number('hp');
    if (id) {
      for (const key of Object.keys(body)) {
        if (form.elements[key]?.defaultValue === data.get(key)) delete body[key];
      }
      if (Object.keys(body).length === 1) {
        dialog.close();
        return;
      }
      body.id = id;
    } else body.kind = data.get('kind');
    submitDialog(form, body);
  } else if (kind === 'confirm') {
    submitDialog(form, { type: command, ...(id ? { id } : {}) });
  }
}

document.addEventListener('click', handleClick);
document.addEventListener('submit', handleSubmit);
document.addEventListener('input', event => {
  const { target } = event;
  if (target.dataset.hp) hpAmounts.set(target.dataset.hp, target.value);
  if (dialogMode === 'actor' && target.name === 'maxHp') {
    const hp = target.form.elements.hp;
    hp.max = target.value;
    if (target.value && hp.value === hp.defaultValue && Number(hp.value) > Number(target.value)) hp.value = '';
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && controller && !controller.signal.aborted) refresh(session, controller.signal);
});
dialog.addEventListener('close', () => { dialogMode = undefined; });
window.addEventListener('popstate', openRoute);
openRoute();
