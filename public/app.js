(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
    del: (k) => { try { localStorage.removeItem(k); } catch {} },
  };
  // crypto.randomUUID недоступен на http://192.168.x.x (не secure context) — запасной вариант
  const uid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
  const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

  const st = {
    userId: store.get('uid') || uid(),
    code: null, ownerId: null, lastSeq: 0, joined: false,
    byId: new Map(),    // id -> {msg, el}
    pending: new Map(), // id -> msg (ещё не подтверждены сервером)
    joining: false,
  };
  store.set('uid', st.userId);

  if (typeof io === 'undefined') {
    $('#homeError').textContent = 'Не загрузился socket.io. Откройте сайт через сервер (npm start), а не как файл.';
    $('#btnCreate').disabled = true;
    return;
  }
  const nameEl = $('#name');
  nameEl.value = store.get('name') || 'Гость-' + Math.floor(1000 + Math.random() * 9000);
  const getName = () => (nameEl.value.trim() || 'Гость').slice(0, 24);

  // ---------- Соединение ----------
  const socket = io({ reconnectionDelayMax: 4000, timeout: 8000 });
  const LABELS = { online: 'Онлайн', connecting: 'Переподключение…', offline: 'Нет сети', error: 'Ошибка сети' };
  let connState = 'connecting';
  function setConn(s) {
    connState = s;
    for (const id of ['dot', 'homeDot']) $('#' + id).className = 'dot ' + s;
    $('#connText').textContent = $('#homeConn').textContent = LABELS[s];
  }
  setConn('connecting');

  let firstConnect = true;
  socket.on('connect', () => {
    setConn('online');
    if (firstConnect) {
      firstConnect = false;
      const urlCode = normCode(new URLSearchParams(location.search).get('c'));
      if (urlCode) history.replaceState(null, '', location.pathname);
      const code = urlCode || store.get('code');
      if (code) doJoin(code, { silentFail: !urlCode });
    } else if (st.code) rejoin();
  });
  socket.on('disconnect', () => { st.joined = false; setConn(navigator.onLine ? 'connecting' : 'offline'); });
  socket.on('connect_error', () => setConn(navigator.onLine ? 'error' : 'offline'));
  socket.io.on('reconnect_attempt', () => { if (connState !== 'offline') setConn('connecting'); });
  addEventListener('offline', () => setConn('offline'));
  addEventListener('online', () => { if (!socket.connected) { setConn('connecting'); socket.connect(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!socket.connected) socket.connect();
    else if (st.code) rejoin(); // после «сна» вкладки подтягиваем пропущенное
  });
  // Если сеть сменилась (Wi-Fi ⇄ LTE), ждём, пока ping-timeout сам заметит обрыв, и переподключаемся
  if (navigator.connection) navigator.connection.addEventListener('change', () => {
    if (!socket.connected) socket.connect();
  });

  // ---------- Сессия ----------
  function waitConnected(ms) {
    return new Promise((res) => {
      if (socket.connected) return res(true);
      socket.connect();
      const ok = () => { clearTimeout(t); res(true); };
      const t = setTimeout(() => { socket.off('connect', ok); res(false); }, ms);
      socket.once('connect', ok);
    });
  }
  async function emitAck(ev, payload) {
    if (!(await waitConnected(6000))) return { ok: false, error: 'offline' };
    return new Promise((res) => {
      socket.timeout(8000).emit(ev, payload, (err, r) =>
        res(err ? { ok: false, error: 'timeout' } : (r || { ok: false, error: 'bad_response' })));
    });
  }
  const errText = (e) => ({
    not_found: 'Сессия с таким кодом не найдена',
    timeout: 'Нет ответа от сервера, попробуйте ещё раз',
    offline: 'Нет соединения с сервером. Проверьте сеть и адрес сайта',
    busy: 'Сервер занят, попробуйте ещё раз',
  }[e] || 'Не удалось выполнить действие');

  let joinToken = 0;
  async function doJoin(code, { silentFail } = {}) {
    const token = ++joinToken;               // результат более старого входа игнорируется
    store.set('name', getName());
    const r = await emitAck('join', { code, userId: st.userId, name: getName(), lastSeq: st.code === code ? st.lastSeq : 0 });
    if (token !== joinToken) return;
    if (!r.ok) {
      if (r.error === 'not_found') store.del('code');
      if (!silentFail) $('#homeError').textContent = errText(r.error);
      return;
    }
    if (st.code !== r.code) resetChat();
    st.code = r.code; st.ownerId = r.ownerId; st.joined = true;
    store.set('code', r.code);
    showChat();
    applyJoin(r);
    flush();
  }

  async function rejoin() {
    if (st.joining || !st.code) return;
    st.joining = true;
    const r = await emitAck('join', { code: st.code, userId: st.userId, name: getName(), lastSeq: st.lastSeq });
    st.joining = false;
    if (r.ok) { st.joined = true; applyJoin(r); flush(); }
    else if (r.error === 'not_found') endSession('Сессия больше не существует (закрыта или сервер перезапущен)');
    else if (socket.connected) setTimeout(rejoin, 2000);
  }

  function applyJoin(r) {
    const stick = nearBottom() || !st.byId.size;
    for (const m of r.messages) addMessage(m);
    updatePresence(r.members);
    if (stick) scrollBottom();
  }

  function resetChat() {
    st.byId.clear(); st.pending.clear(); st.lastSeq = 0;
    $('#list').textContent = '';
  }
  function endSession(note) {
    st.code = null; st.joined = false; st.ownerId = null;
    store.del('code'); resetChat();
    $('#chat').hidden = true; $('#home').hidden = false;
    $('#homeError').textContent = note || '';
    fit();
  }
  function showChat() {
    $('#home').hidden = true; $('#chat').hidden = false;
    $('#codeText').textContent = st.code;
    const mine = st.ownerId === st.userId;
    $('#mClear').hidden = $('#mClose').hidden = !mine;
    fit();
  }

  // ---------- Сообщения ----------
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const list = $('#list');
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const scrollBottom = () => { list.scrollTop = list.scrollHeight; };

  function paint(entry) {
    const { msg, el } = entry;
    el.classList.toggle('pending', !msg.seq);
    el.querySelector('.time').textContent = msg.seq ? fmtTime(msg.ts) + (msg.userId === st.userId ? ' ✓' : '') : 'отправка…';
  }

  function addMessage(m) {
    if (m.seq) st.lastSeq = Math.max(st.lastSeq, m.seq);
    let entry = st.byId.get(m.id);
    if (entry) { // подтверждение нашего сообщения (или дубль)
      if (!entry.msg.seq && m.seq) { Object.assign(entry.msg, { seq: m.seq, ts: m.ts }); st.pending.delete(m.id); paint(entry); }
      return;
    }
    if (m.seq) st.pending.delete(m.id);
    const mine = m.userId === st.userId;
    const el = document.createElement('div');
    el.className = 'msg ' + (mine ? 'me' : 'other');
    if (!mine) { const n = document.createElement('div'); n.className = 'name'; n.textContent = m.name; el.append(n); }
    const b = document.createElement('div'); b.className = 'bubble'; b.textContent = m.text;
    const t = document.createElement('div'); t.className = 'time';
    el.append(b, t);
    entry = { msg: m, el };
    st.byId.set(m.id, entry);
    const stick = nearBottom() || mine;
    list.append(el); paint(entry);
    if (stick) scrollBottom();
  }

  socket.on('message', addMessage);
  socket.on('presence', updatePresence);
  socket.on('cleared', ({ seq }) => {
    st.byId.clear(); list.textContent = ''; st.lastSeq = Math.max(st.lastSeq, seq);
    const s = document.createElement('div'); s.className = 'sys'; s.textContent = 'Сообщения очищены'; list.append(s);
  });
  socket.on('closed', () => endSession('Сессия закрыта владельцем'));

  function updatePresence(members) {
    const on = members.filter((m) => m.online).length;
    $('#members').textContent = `В сети: ${on} из ${members.length}`;
  }

  function send() {
    const ta = $('#text');
    const text = ta.value.trim();
    if (!text || !st.code) return;
    ta.value = ''; autosize();
    const m = { id: uid(), text, ts: Date.now(), userId: st.userId, name: getName() };
    st.pending.set(m.id, m);
    addMessage(m);
    flush();
  }

  // Отправка очереди: только когда есть соединение и вход в сессию; сервер дедуплицирует по id
  function flush() {
    if (!st.joined || !socket.connected) return;
    for (const m of st.pending.values()) {
      if (m.inflight) continue;
      m.inflight = true;
      socket.timeout(8000).emit('message', { id: m.id, text: m.text }, (err, r) => {
        m.inflight = false;
        if (err || !r) return;                       // повторим по таймеру/после переподключения
        if (r.ok) addMessage({ id: m.id, seq: r.seq, ts: r.ts, userId: m.userId, name: m.name, text: m.text });
        else if (r.error === 'not_in_session') { st.joined = false; rejoin(); }
      });
    }
  }
  setInterval(flush, 4000);

  // ---------- UI ----------
  const toast = (t) => {
    const el = $('#toast'); el.textContent = t; el.classList.add('show');
    clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 1600);
  };
  async function copyText(t) {
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(t); return true; } } catch {}
    const ta = document.createElement('textarea');
    ta.value = t; ta.style.cssText = 'position:fixed;opacity:0;top:0'; document.body.append(ta);
    ta.select(); ta.setSelectionRange(0, 999);
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    ta.remove(); return ok;
  }
  const linkFor = (code) => `${location.origin}/?c=${code}`;

  let busy = false;
  async function withBusy(btn, label, fn) {
    if (busy) return;
    busy = true;
    const old = btn.textContent; btn.disabled = true; btn.textContent = label;
    try { await fn(); } finally { busy = false; btn.disabled = false; btn.textContent = old; }
  }
  $('#btnCreate').onclick = () => withBusy($('#btnCreate'), 'Создаём…', async () => {
    $('#homeError').textContent = '';
    const r = await emitAck('create', { userId: st.userId });
    if (!r.ok) return ($('#homeError').textContent = errText(r.error));
    await doJoin(r.code);
  });
  $('#joinForm').onsubmit = (e) => {
    e.preventDefault();
    const code = normCode($('#codeInput').value);
    if (code.length < 6) return ($('#homeError').textContent = 'Введите 6 символов кода');
    $('#homeError').textContent = '';
    return withBusy($('#joinForm button'), 'Входим…', () => doJoin(code));
  };
  $('#codeInput').oninput = (e) => { e.target.value = normCode(e.target.value); };
  $('#btnCode').onclick = async () => toast((await copyText(st.code)) ? 'Код скопирован' : 'Не удалось скопировать');

  const sheet = $('#sheet'), qrDlg = $('#qrDlg');
  $('#btnMenu').onclick = () => sheet.showModal();
  $('#mCancel').onclick = () => sheet.close();
  $('#mQr').onclick = () => {
    sheet.close();
    const link = linkFor(st.code);
    $('#qrImg').src = '/api/qr?text=' + encodeURIComponent(link);
    $('#qrLink').textContent = link;
    $('#qrWarn').hidden = !['localhost', '127.0.0.1'].includes(location.hostname);
    $('#qrShare').hidden = !navigator.share;
    qrDlg.showModal();
  };
  $('#qrClose').onclick = () => qrDlg.close();
  $('#qrCopy').onclick = async () => toast((await copyText(linkFor(st.code))) ? 'Ссылка скопирована' : 'Не удалось скопировать');
  $('#qrShare').onclick = () => navigator.share({ title: 'Чат по коду', text: 'Код: ' + st.code, url: linkFor(st.code) }).catch(() => {});
  $('#mLeave').onclick = async () => { sheet.close(); await emitAck('leave', {}); endSession(''); };
  $('#mClear').onclick = async () => { sheet.close(); if (confirm('Очистить историю для всех участников?')) await emitAck('clear', {}); };
  $('#mClose').onclick = async () => { sheet.close(); if (confirm('Закрыть сессию для всех участников?')) await emitAck('close', {}); };

  // Поле ввода
  const ta = $('#text');
  function autosize() { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'; }
  ta.addEventListener('input', autosize);
  const coarse = matchMedia('(pointer:coarse)').matches;
  ta.addEventListener('keydown', (e) => { // на телефоне Enter = новая строка, на десктопе = отправить
    if (e.key === 'Enter' && !e.shiftKey && !coarse) { e.preventDefault(); send(); }
  });
  $('#sendForm').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('#btnSend').addEventListener('pointerdown', (e) => e.preventDefault()); // не закрывать клавиатуру
  ta.addEventListener('focus', () => setTimeout(scrollBottom, 300));

  // Виртуальная клавиатура: подгоняем контейнер под visualViewport
  const vv = window.visualViewport;
  function fit() {
    const stick = !$('#chat').hidden && nearBottom();
    const root = document.documentElement.style;
    root.setProperty('--app-h', (vv ? vv.height : innerHeight) + 'px');
    root.setProperty('--app-top', (vv ? vv.offsetTop : 0) + 'px');
    if (stick) scrollBottom();
  }
  if (vv) { vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); }
  addEventListener('resize', fit);
  fit();
})();
