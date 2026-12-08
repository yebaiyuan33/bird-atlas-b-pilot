(() => {
  'use strict';
  const ACTIVE = 'birdstudy.v1.current';
  const FINISHED = 'birdstudy.v1.finished';
  const REGISTRATION = 'birdstudy.v1.registration';
  const entry = '/';
  const atlas = '/atlas/b/';
  const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const read = (store, key) => { const value = store.getItem(key); return value ? JSON.parse(value) : null; };
  const write = (store, key, value) => store.setItem(key, JSON.stringify(value));

  async function api(route, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch('/api/' + route, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
        cache: 'no-store', credentials: 'same-origin', signal: controller.signal
      });
      if (!response.ok) {
        const problem = new Error('Unsuccessful request');
        problem.status = response.status;
        throw problem;
      }
      return await response.json();
    } finally { clearTimeout(timer); }
  }

  function registration() {
    const form = document.querySelector('#studyRegistration');
    const resume = document.querySelector('#studyResume');
    const message = document.querySelector('#studyRegisterStatus');
    const button = document.querySelector('#studyBegin');
    function refresh() {
      try {
        const existing = read(localStorage, ACTIVE);
        form.hidden = Boolean(existing);
        resume.hidden = !existing;
      } catch { button.disabled = true; message.textContent = '请允许此网站在浏览器保存实验进度，再重新载入。'; }
    }
    refresh();
    window.addEventListener('pageshow', refresh);
    window.addEventListener('storage', e => { if (e.key === ACTIVE) refresh(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      const nameInput = form.elements.name;
      if (!nameInput.value.trim()) {
        message.textContent = '请填写姓名。';
        nameInput.focus();
        return;
      }
      button.disabled = true;
      message.textContent = '正在登记…';
      try {
        const checkKey = ACTIVE + '.check';
        localStorage.setItem(checkKey, '1'); localStorage.removeItem(checkKey);
        if (!read(localStorage, ACTIVE)) {
          const fields = {name:nameInput.value.trim(), condition:'B'};
          let registrationId = sessionStorage.getItem(REGISTRATION) || uid();
          sessionStorage.setItem(REGISTRATION, registrationId);
          let result;
          try { result = await api('register', {...fields,registration_id:registrationId}); }
          catch (e) {
            if (e.status!==409) throw e;
            registrationId=uid(); sessionStorage.setItem(REGISTRATION,registrationId);
            result=await api('register',{...fields,registration_id:registrationId});
          }
          if (!result.token || !result.session_id) throw new Error('Invalid registration');
          const {token, session_id, participant_id, limit_ms, condition} = result;
          write(localStorage, ACTIVE, {token, session_id, participant_id, limit_ms, condition});
          sessionStorage.removeItem(FINISHED);
          sessionStorage.removeItem(REGISTRATION);
        }
        form.reset();
        location.assign(atlas);
      } catch {
        button.disabled = false;
        message.textContent = '登记未完成。请检查网络和浏览器存储设置后重试。';
      }
    });
  }
  if (document.querySelector('#studyRegistration')) { registration(); return; }
  if (!location.pathname.startsWith(atlas)) return;

  const gate = document.createElement('dialog');
  gate.id = 'studyGate'; gate.dataset.studyUi = '';
  gate.setAttribute('aria-labelledby', 'studyGateTitle');
  gate.setAttribute('aria-describedby', 'studyGateMessage');
  gate.innerHTML = '<h2 id="studyGateTitle"></h2><p id="studyGateMessage"></p><div class="study-actions"></div>';
  document.body.append(gate);
  const heading = gate.querySelector('h2'), note = gate.querySelector('p'), actions = gate.querySelector('.study-actions');
  let phase = 'loading', session, keys, state;
  let baseElapsed = 0, baseWall = 0, basePerf = 0, lastElapsed = 0, stopTime = null;
  let pageLeft = false, stopping = false, syncing = false, sending = false, lastSync = 0, nextSend = 0, failures = 0;
  let leaseRelease = null, leaseHeld = false, memoryEvents = [], generation = 0;
  const pageId = uid();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function dialog(title, text, buttons = []) {
    heading.textContent = title; note.textContent = text; actions.replaceChildren();
    buttons.forEach(([caption, action, primary]) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = primary ? 'study-primary' : 'study-quiet';
      button.textContent = caption; button.onclick = action; actions.append(button);
    });
    if (!gate.open) gate.showModal();
    (actions.firstElementChild || heading).focus({preventScroll:true});
  }
  heading.tabIndex = -1;
  gate.addEventListener('cancel', e => { e.preventDefault(); if (phase === 'confirm') cancelExit(); });
  function completeScreen() {
    phase = 'ended';
    document.body.classList.remove('study-live');
    dialog('本次浏览已结束', '浏览记录已提交。感谢你的参与。', [['返回实验登记', () => location.replace(entry), true]]);
  }
  function exclusiveScreen() {
    phase = 'exclusive';
    document.body.classList.remove('study-live');
    dialog('实验已在另一标签页打开', '请回到原标签页继续，或关闭原标签页后在这里重试。', [['重新连接', () => location.reload(), true]]);
  }
  function elapsed() {
    if (stopTime !== null) return stopTime;
    if (!baseWall) return 0;
    const delta = Math.max(0, Date.now() - baseWall, performance.now() - basePerf);
    lastElapsed = Math.min(session.limit_ms, Math.max(lastElapsed, Math.floor(baseElapsed + delta)));
    return lastElapsed;
  }
  function syncClock(serverElapsed) {
    baseElapsed = Math.max(lastElapsed, Number(serverElapsed) || 0);
    baseWall = Date.now(); basePerf = performance.now(); lastElapsed = baseElapsed;
    state.clock = {elapsed_ms:baseElapsed, wall:baseWall}; saveState();
  }
  const active = () => leaseHeld && (phase === 'active' || phase === 'confirm');
  function owns() {
    if (!leaseHeld) return false;
    if (leaseRelease) return true;
    return read(localStorage, keys.lease)?.id === pageId;
  }
  function saveState() { write(localStorage, keys.state, state); }
  function record(type, data = {}) {
    if (!active() || !owns() || typeof type !== 'string' || !data || typeof data !== 'object' || Array.isArray(data)) return false;
    const event = {id:uid(), seq:++state.seq, t_ms:elapsed(), type, data};
    try {
      write(localStorage, keys.queue + event.id, event);
      saveState();
    } catch {
      if (!memoryEvents.some(e => e.id === event.id)) memoryEvents.push(event);
      void send();
    }
    return true;
  }
  window.AtlasStudy = {record, isActive:active, elapsedMs:elapsed};
  function pending() {
    const events = new Map(memoryEvents.map(e => [e.id, e]));
    for (let i=0; i<localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(keys.queue)) continue;
      const event = read(localStorage, key);
      if (event) events.set(event.id, event);
    }
    return [...events.values()].sort((a,b) => a.seq-b.seq);
  }
  function acknowledge(batch) {
    const ids = new Set(batch.map(e => e.id));
    for (const id of ids) localStorage.removeItem(keys.queue + id);
    memoryEvents = memoryEvents.filter(e => !ids.has(e.id));
  }
  function release() {
    if (!leaseHeld) return;
    if (leaseRelease) { leaseRelease(); leaseRelease = null; }
    else if (owns()) localStorage.removeItem(keys.lease);
    leaseHeld = false;
  }
  async function acquire() {
    if (navigator.locks?.request) {
      return await new Promise((resolve,reject) => {
        navigator.locks.request(keys.lease, {ifAvailable:true}, async lock => {
          if (!lock) { resolve(false); return; }
          leaseHeld = true;
          const held = new Promise(done => { leaseRelease = done; });
          resolve(true); await held;
        }).catch(reject);
      });
    }
    const other = read(localStorage, keys.lease);
    if (other && other.id !== pageId && Date.now()-other.wall < 25000) return false;
    write(localStorage, keys.lease, {id:pageId, wall:Date.now()});
    await sleep(120);
    leaseHeld = read(localStorage, keys.lease)?.id === pageId;
    return leaseHeld;
  }
  function finish() {
    write(sessionStorage, FINISHED, true);
    if (read(localStorage, ACTIVE)?.session_id === session.session_id) localStorage.removeItem(ACTIVE);
    localStorage.removeItem(keys.state); release(); completeScreen();
  }
  function waitingForReceipt(failed) {
    dialog(failed ? '正在等待提交' : '正在提交浏览记录',
      failed ? '浏览已结束，记录保存在此浏览器。网络恢复后会自动提交，也可以立即重试。' : '浏览已结束。请稍候，正在保存最后的浏览记录。',
      failed ? [['重新提交', () => { nextSend=0; void send(); }, true]] : []);
  }
  async function send() {
    if (sending || !session || !owns() || (!active() && phase !== 'ending') || Date.now() < nextSend) return;
    sending = true;
    try {
      for (;;) {
        const waiting = pending();
        const final = phase === 'ending' && waiting.length <= 32;
        if (!final && !waiting.length) break;
        const batch = waiting.slice(0,32);
        const response = final
          ? await api('end', {token:session.token, ...state.ending, events:batch})
          : await api('events', {token:session.token, events:batch});
        if (!owns()) return;
        if (final && response.status !== 'ended') throw new Error('Unconfirmed');
        acknowledge(batch);
        failures = 0; nextSend = 0;
        if (final) { finish(); break; }
        if (!active() && phase !== 'ending') break;
      }
    } catch {
      failures++;
      nextSend = Date.now() + Math.min(15000, 750 * 2**Math.min(failures,5));
      if (phase === 'ending') waitingForReceipt(true);
    } finally { sending = false; }
  }
  function surface() { return window.AtlasStudyInteraction?.surfaceContext?.() || {}; }
  function leave(reason, fields=surface()) {
    if (pageLeft) return;
    record('page_leave', {...fields,reason}); pageLeft = true;
  }
  function stop(reason, givenTime) {
    if (stopping || phase === 'ended' || phase === 'ending' || !owns()) return;
    stopping = true;
    stopTime = Math.min(session.limit_ms, Math.max(0, givenTime ?? elapsed()));
    const finalSurface=surface();
    document.dispatchEvent(new CustomEvent('atlas-study-stop', {detail:{reason, t_ms:stopTime}}));
    if (active()) leave(reason,finalSurface);
    state.ending = {reason, t_ms:stopTime};
    saveState();
    phase = 'ending'; nextSend = 0;
    waitingForReceipt(false);
    void send();
  }
  function cancelExit() {
    if (phase !== 'confirm') return;
    record('end_cancel',surface());
    phase='active'; gate.close();
    document.dispatchEvent(new Event('atlas-study-end-cancel'));
  }
  function confirmExit() {
    if (!active()) return;
    if (elapsed() >= session.limit_ms) { stop('time_limit', session.limit_ms); return; }
    record('end_prompt',surface());
    document.dispatchEvent(new Event('atlas-study-end-prompt'));
    phase = 'confirm';
    dialog('结束本次浏览？', '选择“确认结束”将提交本次浏览记录。', [
      ['继续浏览', cancelExit, false], ['确认结束', () => { record('end_confirm',surface()); stop('participant'); }, true]
    ]);
  }
  function installExit() {
    const controls = document.createElement('div');
    controls.id='studyDock'; controls.className='study-controls'; controls.dataset.studyUi='';
    const exit = document.createElement('button');
    exit.type = 'button'; exit.textContent = '结束浏览'; exit.onclick=confirmExit;
    controls.append(exit);
    // Single-bird details can be opened over an existing comparison dialog.
    const place = () => {
      const layer=document.querySelector('#detailDialog[open]') || document.querySelector('#birdCompareDialog[open]') || document.body;
      if (controls.parentNode!==layer) layer.append(controls);
    };
    place();
    new MutationObserver(place).observe(document.body,{attributes:true,subtree:true,attributeFilter:['open']});
  }
  function enter() {
    if (!owns()) { exclusiveScreen(); return; }
    phase='active'; pageLeft=false; lastSync=Date.now();
    if (!document.querySelector('#studyDock')) installExit();
    document.body.classList.add('study-live');
    gate.close();
    record('page_enter', {visible:!document.hidden});
    document.dispatchEvent(new Event('atlas-study-ready'));
    void send();
  }
  async function checkStatus() {
    if (syncing || !active() || !owns()) return;
    syncing=true; lastSync=Date.now();
    try {
      const result=await api('status', {token:session.token});
      if (active() && owns()) {
        if (result.status==='ended') stop(result.reason||'time_limit', result.elapsed_ms);
        else if (result.status==='active') syncClock(result.elapsed_ms);
      }
    } catch { /* The running clock and local queue continue while offline. */ }
    finally { syncing=false; }
  }
  function atlasUsable() {
    const count = window.ATLAS?.birds?.length;
    const grid = document.querySelector('#grid');
    if (!count || !grid || grid.querySelectorAll('.tile[data-id]').length!==count ||
        !window.AtlasExplorer?.getState || !window.Specimen?.show || document.body.classList.contains('preparing')) return false;
    const photos = grid.querySelectorAll('.tile:not([disabled]) img.birdPhoto');
    let visible = 0;
    for (const photo of photos) {
      const r=photo.getBoundingClientRect();
      if (r.width<1 || r.height<1 || r.bottom<=0 || r.right<=0 || r.top>=innerHeight || r.left>=innerWidth) continue;
      visible++;
      if (!(photo.complete && photo.naturalWidth>0)) return false;
    }
    return visible>0;
  }
  async function readyToStart(currentGeneration) {
    let spent=0;
    while (generation===currentGeneration && owns()) {
      if (!document.hidden) {
        if (atlasUsable()) return true;
        if (document.readyState==='complete' &&
            (!window.ATLAS?.birds?.length || !window.AtlasExplorer?.getState || !window.Specimen?.show)) return false;
        if (spent>=30000) return false;
        spent+=200;
      }
      await sleep(200);
    }
    return false;
  }
  async function boot() {
    const mine=++generation;
    phase='loading'; dialog('正在准备鸟类图鉴', '图鉴可以操作后将进入浏览。');
    try {
      session=read(localStorage, ACTIVE);
      if (!session) {
        if (read(sessionStorage, FINISHED)) { completeScreen(); return; }
        dialog('请先登记参与信息', '完成登记即可开始浏览鸟类图鉴。', [['前往登记', () => location.replace(entry), true]]); return;
      }
      const root='birdstudy.v1.'+session.session_id;
      keys={state:root+'.state', lease:root+'.lease', queue:root+'.event.'};
      if (!leaseHeld && !(await acquire())) { exclusiveScreen(); return; }
      state=read(localStorage, keys.state) || {seq:0};
      // Recover an event written just before the last page was interrupted.
      for (const event of pending()) state.seq=Math.max(state.seq,event.seq);
      if (state.ending) {
        stopTime=state.ending.t_ms; phase='ending'; waitingForReceipt(false); void send(); return;
      }
      const status=await api('status',{token:session.token});
      if (status.status==='ended') { stop(status.reason||'time_limit',status.elapsed_ms); return; }
      if (status.status==='active') syncClock(status.elapsed_ms);
      if (!(await readyToStart(mine))) {
        if (mine!==generation || !owns()) return;
        if (status.status==='active' && elapsed()>=session.limit_ms) { stop('time_limit',session.limit_ms); return; }
        dialog('图鉴尚未加载完成', status.status==='registered' ? '本次浏览尚未开始计时。请检查网络后重新载入图鉴。' : '本次浏览的计时仍在继续，请重新载入图鉴。', [['重新载入', () => location.reload(), true]]); return;
      }
      if (mine!==generation || !owns()) return;
      const result=await api('start',{token:session.token});
      if (mine!==generation || !owns() || phase==='ending') return;
      if (result.status==='ended') { stop(result.reason||'time_limit',result.elapsed_ms); return; }
      if (result.status!=='active') throw new Error('Inactive');
      syncClock(result.elapsed_ms); enter();
    } catch {
      if (mine===generation) dialog('暂时无法连接实验', '请检查网络后重试。已保存在本机的浏览记录会继续提交。', [['重新连接', () => void boot(), true]]);
    }
  }
  function tick() {
    if (!session || !leaseHeld) return;
    if (!owns()) { leaseHeld=false; generation++; exclusiveScreen(); return; }
    if (!leaseRelease) {
      const held=read(localStorage, keys.lease);
      if (Date.now()-held.wall>4000) write(localStorage, keys.lease, {id:pageId,wall:Date.now()});
    }
    if (active()) {
      if (elapsed()>=session.limit_ms) { stop('time_limit',session.limit_ms); return; }
      if (Date.now()-lastSync>30000) void checkStatus();
    }
    if (phase==='loading' && baseWall && elapsed()>=session.limit_ms) { generation++; stop('time_limit',session.limit_ms); return; }
    if (Date.now()>=nextSend && (phase==='ending' || (active() && Date.now()-lastBatch>=2500))) {
      lastBatch=Date.now(); void send();
    }
  }
  let lastBatch=0;
  setInterval(tick,500);
  document.addEventListener('visibilitychange', () => {
    if (!active() || !owns()) return;
    if (elapsed()>=session.limit_ms) { stop('time_limit',session.limit_ms); return; }
    record(document.hidden ? 'visibility_hidden' : 'visibility_visible',surface());
    if (!document.hidden) { tick(); void checkStatus(); }
    void send();
  });
  for (const event of ['pointerdown','keydown','click']) {
    document.addEventListener(event, e => {
      if (!active()) return;
      if (!owns() || elapsed()>=session.limit_ms) {
        e.preventDefault(); e.stopImmediatePropagation(); tick();
      }
    },true);
  }
  window.addEventListener('online', () => { nextSend=0; tick(); if (active()) void checkStatus(); });
  window.addEventListener('pagehide', () => {
    if (!session || !owns()) return;
    if (active()) {
      if (elapsed()>=session.limit_ms) stop('time_limit',session.limit_ms);
      else { const previous=surface(); window.AtlasStudyInteraction?.flush?.('page_leave'); leave('navigation',previous); }
    }
    const batch=pending().slice(0,32);
    if (batch.length && navigator.sendBeacon) {
      const body=new Blob([JSON.stringify({token:session.token,events:batch})],{type:'application/json'});
      if (body.size<60000) navigator.sendBeacon('/api/events',body);
    }
    generation++; release();
  });
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  void boot();
})();
