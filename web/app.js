// SafeDrop 화면 로직
// 1) 보내기: 검사(/api/judge) → 전송(/api/transfer: 서버가 다시 판정 + 토큰 발급) → P2P(WebRTC) 또는 서버 중계
// 2) 받기: 수신한 파일을 브라우저에서 직접 검증(서명·해시·수신자·만료) 후에만 다운로드 허용
// 화면 구성: 왼쪽 받는 사람(조직도) | 가운데 문서 원문 + 민감정보 형광 표시 | 오른쪽 수신자별 판정

const $ = (id) => document.getElementById(id);
const LABEL = {
  action: { ALLOW: '원본 허용', MASK: '마스킹본 전송', BLOCK: '차단' },
  short: { ALLOW: '원본', MASK: '가림', BLOCK: '차단' },
  rclass: { PRIVILEGED: '개인정보취급자', SAME_DEPT: '같은 부서', INTERNAL: '다른 부서', EXTERNAL: '외부' },
  category: { UNIQUE_ID: '고유식별정보', FINANCIAL: '금융정보', CONTACT: '연락처정보', SENSITIVE: '민감정보', UNREADABLE: '내용 확인 불가' },
  type: { RRN: '주민등록번호', FRN: '외국인등록번호', RRN_OR_FRN: '주민·외국인등록번호', PASSPORT: '여권번호', DRIVER: '운전면허번호',
    CARD: '카드번호', ACCOUNT: '계좌번호', PHONE: '휴대전화', LANDLINE: '전화번호', EMAIL: '이메일',
    HEALTH: '건강', BELIEF: '사상·신념', UNION: '노동조합', POLITICS: '정치적 견해', PRIVATE: '사생활' },
};
const CAT_ORDER = ['UNIQUE_ID', 'FINANCIAL', 'CONTACT', 'SENSITIVE', 'UNREADABLE'];
const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const P2P_TIMEOUT_MS = 8000;
const CHUNK = 16 * 1024;

let me = null, people = [], ws = null, pubKey = null;
const peers = {};      // 상대 id → RTCPeerConnection
const pendingIce = {}; // 연결 정보가 offer/answer보다 먼저 도착한 경우 잠시 보관
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const person = (id) => people.find((p) => p.id === id) || { name: id, dept: '' };

// 화면 상태 (표시용)
let lastJudge = null;     // 마지막 검사 응답
let judgedRids = '';      // 그 검사 때의 수신자 목록 (바뀌면 다시 검사 안내)
let viewRid = null;       // '받는 사람 기준' 보기로 고른 수신자
let inboxCount = 0;

// ---------------- 로그인·초기화 ----------------
// 세션 토큰은 탭마다 따로 보관(sessionStorage) → 한 브라우저에서 탭별로 다른 직원으로 시연 가능
let session = null;
try { session = sessionStorage.getItem('sd_session'); } catch (e) { /* 저장소를 못 쓰면 매번 로그인 */ }
let meUser = null;

// 모든 API 호출에 세션 토큰을 붙인다. 401이면 로그인 화면으로.
async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}), ...(session ? { Authorization: `Bearer ${session}` } : {}) };
  const r = await fetch(url, { ...opts, headers });
  if (r.status === 401 && url !== '/api/login') showLogin('로그인이 만료되었습니다. 다시 로그인하세요.');
  return r;
}

async function init() {
  people = await (await fetch('/api/people')).json();
  pubKey = await crypto.subtle.importKey('jwk', await (await fetch('/api/pubkey')).json(),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  $('loginUser').innerHTML = people.map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(p.dept)} ${esc(p.title)}${p.privileged ? ' (취급자)' : ''}${p.admin ? ' (관리자)' : ''}</option>`).join('');
  $('btnLogin').onclick = doLogin;
  $('loginPw').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
  $('btnLogout').onclick = () => { try { sessionStorage.removeItem('sd_session'); } catch (e) {} session = null; clearTimeout(wsTimer); ws?.close(); showLogin(''); };
  $('btnJudge').onclick = doJudge;
  $('btnSend').onclick = doSend;
  $('btnAudit').onclick = loadAudit;
  document.querySelectorAll('#evalBtns button').forEach((b) => b.onclick = () => runEval(b.dataset.eval));
  document.querySelectorAll('#tabs .tab').forEach((t) => t.onclick = () => showView(t.dataset.view));
  $('file').onchange = onFileChosen;
  $('btnChangeFile').onclick = () => $('file').click();
  // 'FILE' 표시나 '파일을 올려 주세요'(파일 이름)를 눌러도 파일 고르는 창을 연다
  $('filePick').onclick = () => $('file').click();
  $('filePick').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
  setupDrop();
  setupPopover();
  watchConnection();
  if (session) {
    const r = await api('/api/me');
    if (r.ok) return startApp(await r.json());
  }
  showLogin('');
}

function showLogin(msg) {
  $('app').hidden = true; $('meBox').hidden = true; $('tabs').hidden = true; $('login').hidden = false;
  $('loginMsg').textContent = msg;
}

async function doLogin() {
  $('loginMsg').textContent = '';
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid: $('loginUser').value, password: $('loginPw').value }) });
  const d = await r.json();
  if (!r.ok) { $('loginMsg').textContent = d.detail || '로그인 실패'; return; }
  session = d.token;
  try { sessionStorage.setItem('sd_session', session); } catch (e) {}
  $('loginPw').value = '';
  startApp(d.user);
}

function startApp(user) {
  meUser = user; me = user.id;
  $('login').hidden = true; $('app').hidden = false; $('meBox').hidden = false; $('tabs').hidden = false;
  $('meName').innerHTML = `<b>${esc(user.name)}</b><span>${esc(user.dept)} ${esc(user.title || '')}</span>`;
  $('tabSend').hidden = !!user.external;       // 외부 담당자는 받기만
  $('tabAdmin').hidden = !user.admin;          // 감사 로그는 정보보호 관리자만
  renderOrgTree();
  resetDoc();
  inboxCount = 0; updateInboxCount();
  $('inboxList').innerHTML = '<p class="empty-note">아직 받은 파일이 없습니다.</p>';
  $('inboxNav').innerHTML = '<p class="nav-empty">파일이 도착하면 여기에 쌓입니다. 누르면 오른쪽 영수증으로 이동합니다.</p>';
  receiptSeq = 0; $('inboxTotal').textContent = '0개';
  showView(user.external ? 'inbox' : 'send');
  connectWS();
  auditFilter = null;
  if (user.admin) loadAudit();
}

function showView(name) {
  document.querySelectorAll('main .view').forEach((v) => { v.hidden = v.dataset.view !== name; });
  document.querySelectorAll('#tabs .tab').forEach((t) => t.classList.toggle('on', t.dataset.view === name));
  if (name === 'inbox') { inboxCount = 0; updateInboxCount(); }
  hidePop(true);
}

function updateInboxCount() {
  $('inboxCount').textContent = inboxCount;
  $('inboxCount').hidden = !inboxCount;
}

// ---------------- 왼쪽: 받는 사람 (부서별 조직도) ----------------
function renderOrgTree() {
  const groups = [];
  for (const p of people.filter((x) => x.id !== me)) {
    let g = groups.find((x) => x.dept === p.dept);
    if (!g) groups.push(g = { dept: p.dept, external: p.external, list: [] });
    g.list.push(p);
  }
  $('recipients').innerHTML = groups.map((g) => `<div class="dept">
    <div class="dept-head"><span>${esc(g.dept)}${g.external ? ' · 외부' : ''}</span>
      <button class="btn ghost sm" data-dept="${esc(g.dept)}">전체</button></div>
    ${g.list.map((x) => `<label class="person">
      <input type="checkbox" value="${x.id}">
      <span class="nm"><b>${esc(x.name)}</b><span>${esc(x.title)}</span></span>
      ${x.privileged ? '<i class="tag priv">취급자</i>' : x.external ? '<i class="tag ext">외부</i>' : '<i></i>'}
    </label>`).join('')}</div>`).join('');
  $('recipients').querySelectorAll('input').forEach((c) => c.onchange = onRecipientsChanged);
  $('recipients').querySelectorAll('.dept-head button').forEach((b) => b.onclick = () => {
    const boxes = [...b.closest('.dept').querySelectorAll('input')];
    const on = !boxes.every((c) => c.checked);
    boxes.forEach((c) => { c.checked = on; });
    onRecipientsChanged();
  });
  onRecipientsChanged();
}

const checkedRids = () => [...document.querySelectorAll('#recipients input:checked')].map((x) => x.value);

function onRecipientsChanged() {
  const rids = checkedRids();
  document.querySelectorAll('#recipients .person').forEach((l) => l.classList.toggle('on', l.querySelector('input').checked));
  $('selCount').textContent = `${rids.length}명 선택`;
  // 검사 후 수신자가 바뀌면, 화면의 판정이 실제 보낼 대상과 달라지므로 다시 검사하도록 안내
  const stale = !!lastJudge && rids.join(',') !== judgedRids;
  $('btnJudge').classList.toggle('stale', stale);
  if (lastJudge) updateSendBar(stale);
}

// ---------------- 가운데: 파일 올리기·문서 ----------------
function setupDrop() {
  const area = $('docCanvas');
  const on = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
  const off = () => $('drop').classList.remove('over');
  area.addEventListener('dragover', on);
  area.addEventListener('dragenter', on);
  area.addEventListener('dragleave', (e) => { if (!area.contains(e.relatedTarget)) off(); });
  area.addEventListener('drop', (e) => {
    e.preventDefault(); off();
    if (!e.dataTransfer?.files?.length || $('send').hidden) return;
    $('file').files = e.dataTransfer.files;
    onFileChosen();
  });
}

function fileKind(name) { return (name.split('.').pop() || 'file').slice(0, 5); }

function onFileChosen() {
  const f = $('file').files[0];
  lastJudge = null; viewRid = null; judgedRids = '';
  $('btnSend').disabled = true;
  if (!f) return resetDoc();
  $('fileKind').textContent = fileKind(f.name);
  $('fileName').textContent = f.name;
  $('btnChangeFile').hidden = false;
  $('drop').hidden = true; $('sheet').hidden = true; $('docMeta').hidden = true;
  $('docReady').hidden = false;
  $('readyTitle').textContent = `${f.name} (${(f.size / 1024).toFixed(1)} KB) 내용을 읽는 중...`;
  $('sendMsg').textContent = '';
  clearVerdicts();
  onRecipientsChanged();
  loadPreview(f);
}

// 검사 전 원문 미리보기. TXT는 브라우저에서 바로 읽고, 그 밖의 형식(DOCX·HWPX·PDF·스캔)은
// 서버만 읽을 수 있어 기존 검사 API를 '보내는 사람 본인'을 대상으로 불러 원문(text)만 쓴다. (판정·전송과 무관)
let previewSeq = 0;
async function loadPreview(f) {
  const seq = ++previewSeq;
  const still = () => seq === previewSeq && $('file').files[0] === f && !lastJudge;
  try {
    let text, truncated = false, reason = '';
    if (/\.txt$/i.test(f.name)) {
      text = await f.text();
    } else {
      const fd = new FormData();
      fd.append('file', f); fd.append('recipient_ids', me);
      const r = await api('/api/judge', { method: 'POST', body: fd });
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
      text = d.readable ? d.text : null; truncated = d.text_truncated; reason = d.reason;
    }
    if (still()) renderPreview(f, text, truncated, reason);
  } catch (e) {
    if (still()) $('readyTitle').textContent = `${f.name} — 미리보기를 불러오지 못했습니다 (${e.message}). 검사는 그대로 할 수 있습니다.`;
  }
}

function renderPreview(f, text, truncated, reason) {
  const sheet = $('sheet');
  $('docReady').hidden = true; sheet.hidden = false;
  $('docMeta').innerHTML = '<span class="meta-note">검사 전 미리보기 · 왼쪽에서 받는 사람을 고르고 <b>검사하기</b>를 누르면 개인정보 표시와 마스킹된 모습이 나옵니다</span>';
  $('docMeta').hidden = false;
  if (text == null) {
    sheet.className = 'sheet unreadable';
    sheet.innerHTML = `<p class="unread-title">내용을 읽을 수 없는 문서입니다</p><p class="sub">${esc(reason || '')}</p>
      <p class="hint">이대로 검사하면 '확인 불가'로 모든 받는 사람에게 차단됩니다.</p>`;
    return;
  }
  sheet.className = 'sheet preview';
  sheet.innerHTML = (esc(text) || '<span class="sub">(본문 없음)</span>')
    + (truncated ? '<span class="trunc">문서가 길어 앞부분 5만 자만 미리 보여 줍니다.</span>' : '');
}

function resetDoc() {
  lastJudge = null; viewRid = null; judgedRids = '';
  try { $('file').value = ''; } catch (e) {}
  $('fileKind').textContent = 'FILE';
  $('fileName').textContent = '파일을 올려 주세요';
  $('btnChangeFile').hidden = true;
  $('drop').hidden = false; $('docReady').hidden = true; $('sheet').hidden = true; $('docMeta').hidden = true;
  $('sendMsg').textContent = '';
  $('btnJudge').classList.remove('stale');
  clearVerdicts();
}

function clearVerdicts() {
  $('btnSend').disabled = true;
  $('btnSend').textContent = '허가된 대상에게 전송';   // 이전 검사의 'N명에게 전송'이 남지 않게
  $('results').innerHTML = '<p class="empty-note">검사하면 받는 사람마다 원본 허용 · 마스킹본 · 차단 판정과 근거 조항이 여기에 나옵니다.</p>';
  $('tally').innerHTML = '';
  $('sendSum').textContent = '';
}

// 수신자 d의 판정에서 정보 유형 cat에 대한 조치·근거
function actionFor(dec, cat) {
  const r = dec.reasons.find((x) => x.category === cat);
  return r ? { action: r.action, clause: r.clause, clause_text: r.clause_text } : { action: 'ALLOW', clause: '', clause_text: '' };
}

function renderDoc() {
  const d = lastJudge;
  const sheet = $('sheet');
  $('docReady').hidden = true; $('drop').hidden = true; sheet.hidden = false;
  renderDocMeta();
  if (!d.readable) {
    sheet.className = 'sheet unreadable';
    sheet.innerHTML = `<p class="unread-title">내용 확인 불가 → 모든 수신자 차단</p><p class="sub">${esc(d.reason || '문서 내용을 읽을 수 없습니다.')}</p>
      <p class="hint">읽을 수 없는 문서는 개인정보 포함 여부를 확인할 수 없으므로 규정상 보내지 않습니다.</p>`;
    return;
  }
  sheet.className = 'sheet';
  const dec = viewRid ? d.decisions.find((x) => x.recipient.id === viewRid) : null;
  // 서버 위치(start/end)는 코드포인트 기준 → Array.from으로 잘라야 이모지 등에서도 어긋나지 않음
  const chars = Array.from(d.text || '');
  const ents = d.entities.map((e, i) => ({ ...e, i })).sort((a, b) => a.start - b.start || b.end - a.end);
  let html = '', cur = 0;
  for (const e of ents) {
    if (e.start < cur || e.end > chars.length) continue;          // 겹치는 표시는 바깥 것만
    html += esc(chars.slice(cur, e.start).join(''));
    const as = dec ? ` as-${actionFor(dec, e.category).action}` : '';
    html += `<mark class="hl ${e.category}${as}" data-i="${e.i}" tabindex="0">${esc(chars.slice(e.start, e.end).join(''))}</mark>`;
    cur = e.end;
  }
  html += esc(chars.slice(cur).join(''));
  const banner = dec?.action === 'BLOCK'
    ? `<div class="blocked-banner">${esc(dec.recipient.name)}님에게는 이 문서가 전송되지 않습니다 — 빨간 표시 부분 때문입니다. 지우고 다시 검사하면 보낼 수 있습니다.</div>` : '';
  const trunc = d.text_truncated ? '<span class="trunc">문서가 길어 앞부분 5만 자만 미리 보여 줍니다. 판정은 문서 전체를 기준으로 합니다.</span>' : '';
  sheet.innerHTML = banner + (html || '<span class="sub">(본문 없음)</span>') + trunc;
}

function renderDocMeta() {
  const d = lastJudge;
  const counts = {};
  d.entities.forEach((e) => { counts[e.category] = (counts[e.category] || 0) + 1; });
  const legend = CAT_ORDER.filter((c) => counts[c]).map((c) =>
    `<span><i class="${c}"></i>${LABEL.category[c]} <b>${counts[c]}</b></span>`).join('');
  const notes = [];
  if (d.readable && !d.entities.length) notes.push('<span class="meta-note">탐지된 개인정보 없음</span>');
  if (d.ocr_confidence != null) notes.push(`<span class="meta-note${d.readable ? '' : ' warn'}">스캔 문서·이미지 OCR · 인식 신뢰도 ${esc(d.ocr_confidence)}%${d.readable ? '' : ' (기준 미달)'}</span>`);
  const L = d.llm || {};
  if (L.llm === 'off') notes.push('<span class="meta-note">AI 문맥 판단 꺼짐 · 규칙 탐지만</span>');
  else if (L.llm) {
    notes.push(`<span class="meta-note">AI 문맥 판단 ${esc(L.llm)} · 후보 문장 ${esc(L.candidates)}개${L.cached ? ' (이전 판단 재사용)' : ''}</span>`);
    if (L.error) notes.push(`<span class="meta-note warn">AI 판단 실패 → 후보 문장을 민감정보로 간주 (${esc(L.error)})</span>`);
    if (L.injection) notes.push(`<span class="meta-note warn">AI에게 내리는 지시문 의심(${(L.injection_hits || []).map(esc).join(' / ')}) → 후보 문장을 민감정보로 간주</span>`);
  }
  const dec = viewRid ? d.decisions.find((x) => x.recipient.id === viewRid) : null;
  const viewing = dec
    ? `<span class="viewing">보기: <b>${esc(dec.recipient.name)}</b>님이 받는 문서 <span class="badge ${dec.action}">${LABEL.action[dec.action]}</span>
        <button class="btn ghost sm" id="btnViewAll">원문 표시로</button></span>`
    : (d.readable && d.entities.length ? '<span class="viewing meta-note">오른쪽에서 받는 사람을 누르면 그 사람이 받는 모습으로 보여 줍니다</span>' : '');
  $('docMeta').innerHTML = `<div class="legend">${legend}</div>${notes.join('')}${viewing}`;
  $('docMeta').hidden = false;
  const b = $('btnViewAll'); if (b) b.onclick = () => selectRecipient(null);
}

// 형광 표시 설명 팝업: 올리면 보이고, 누르면 고정
let popPinned = null;
function setupPopover() {
  const sheet = $('sheet');
  sheet.addEventListener('mouseover', (e) => { const m = e.target.closest('mark.hl'); if (m && !popPinned) showPop(m); });
  sheet.addEventListener('mouseout', (e) => { const m = e.target.closest('mark.hl'); if (m && !popPinned && !m.contains(e.relatedTarget)) hidePop(); });
  sheet.addEventListener('click', (e) => {
    const m = e.target.closest('mark.hl'); if (!m) return;
    e.stopPropagation();
    if (popPinned === m) return hidePop(true);
    hidePop(true); popPinned = m; m.classList.add('active'); showPop(m);
  });
  sheet.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('mark.hl')) e.target.click(); });
  document.addEventListener('click', (e) => { if (popPinned && !$('markPop').contains(e.target)) hidePop(true); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hidePop(true); });
  $('docCanvas').addEventListener('scroll', () => hidePop(true));
}

function showPop(m) {
  const e = lastJudge?.entities[+m.dataset.i]; if (!e) return;
  const hit = e.text.trim();
  const rows = lastJudge.decisions.map((dec) => {
    const a = actionFor(dec, e.category);
    return `<li><span class="who">${esc(dec.recipient.name)} <span>${LABEL.rclass[dec.recipient_class] || ''}</span></span>
      <span class="badge ${a.action}">${LABEL.short[a.action]}</span>
      ${a.clause ? `<span class="cl"><b class="mono">[${esc(a.clause)}]</b> ${esc(a.clause_text.length > 70 ? a.clause_text.slice(0, 70) + '…' : a.clause_text)}</span>` : ''}</li>`;
  }).join('');
  const pop = $('markPop');
  pop.innerHTML = `<div class="pop-head"><b>${LABEL.category[e.category] || esc(e.category)}</b><span class="mono">${esc(LABEL.type[e.type] || e.type)}</span></div>
    <div class="pop-hit">${esc(hit.length > 90 ? hit.slice(0, 90) + '…' : hit)}</div>
    <ul class="pop-rows">${rows}</ul>
    <div class="pop-foot">${popPinned ? '바깥을 누르면 닫힙니다' : '누르면 고정됩니다'}</div>`;
  pop.hidden = false;
  const r = m.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight;
  let x = Math.min(Math.max(8, r.left), innerWidth - pw - 8);
  let y = r.bottom + 6;
  if (y + ph > innerHeight - 8) y = Math.max(8, r.top - ph - 6);
  pop.style.left = `${x}px`; pop.style.top = `${y}px`;
}

function hidePop(force) {
  if (popPinned && !force) return;
  popPinned?.classList.remove('active');
  popPinned = null;
  $('markPop').hidden = true;
}

// ---------------- 보내기 ----------------
function formData() {
  const f = $('file').files[0];
  const rids = [...document.querySelectorAll('#recipients input:checked')].map((x) => x.value);
  if (!f || !rids.length) { $('sendMsg').textContent = !f ? '먼저 파일을 올려 주세요.' : '왼쪽에서 받는 사람을 한 명 이상 고르세요.'; return null; }
  const fd = new FormData();
  fd.append('file', f); fd.append('recipient_ids', rids.join(','));   // 발신자는 서버가 세션에서 정한다
  return fd;
}

async function doJudge() {
  const fd = formData(); if (!fd) return;
  hidePop(true);
  $('btnJudge').disabled = true;
  $('sendMsg').textContent = '검사 중... (AI 문맥 판단이 켜져 있으면 10초 안팎 걸립니다)';
  try {
    const r = await api('/api/judge', { method: 'POST', body: fd });
    const d = await r.json();
    if (!r.ok) { $('sendMsg').textContent = d.detail || '오류'; return; }
    lastJudge = d; judgedRids = fd.get('recipient_ids'); viewRid = null;
    $('sendMsg').textContent = '';
    $('fileKind').textContent = d.kind || fileKind(d.filename);
    $('fileName').textContent = d.filename;
    $('results').innerHTML = d.decisions.map(renderDecision).join('');
    $('results').querySelectorAll('.v-head').forEach((h) => h.onclick = () => selectRecipient(h.dataset.rid));
    // 검사하자마자 '마스킹된 모습'이 보이도록, 가림(MASK) 대상 첫 사람 기준으로 문서를 보여 준다. 없으면 원문 형광 표시
    const firstMask = d.readable && d.decisions.find((x) => x.action === 'MASK');
    if (firstMask) selectRecipient(firstMask.recipient.id); else renderDoc();
    renderTally();
    onRecipientsChanged();
    if (d.ai_explain && d.decisions.some((x) => x.reasons.length)) loadExplanations(d.judge_id);
  } finally { $('btnJudge').disabled = false; }
}

function selectRecipient(rid) {
  viewRid = viewRid === rid ? null : rid;
  document.querySelectorAll('#results .res').forEach((el) => el.classList.toggle('sel', el.id === `res-${viewRid}`));
  hidePop(true);
  if (lastJudge) renderDoc();
}

function renderTally() {
  const n = { ALLOW: 0, MASK: 0, BLOCK: 0 };
  lastJudge.decisions.forEach((x) => n[x.action]++);
  $('tally').innerHTML = ['ALLOW', 'MASK', 'BLOCK'].map((a) => `<span class="t-${a}"><b>${n[a]}</b>${LABEL.short[a]}</span>`).join('');
}

function updateSendBar(stale) {
  const ds = lastJudge.decisions;
  const go = ds.filter((x) => x.action !== 'BLOCK').length, blocked = ds.length - go;
  if (stale) {
    $('btnSend').disabled = true;
    $('sendSum').textContent = '받는 사람이 바뀌었습니다. 다시 검사한 뒤 보낼 수 있습니다.';
    return;
  }
  $('btnSend').disabled = !go;
  $('btnSend').textContent = go ? `${go}명에게 전송` : '보낼 수 있는 사람이 없습니다';
  $('sendSum').textContent = go
    ? `원본 ${ds.filter((x) => x.action === 'ALLOW').length}명 · 마스킹본 ${ds.filter((x) => x.action === 'MASK').length}명${blocked ? ` · 차단 ${blocked}명은 보내지 않습니다` : ''}. 전송 때 서버가 다시 판정합니다.`
    : '모든 받는 사람이 차단입니다. 표시된 부분을 지운 파일로 다시 검사하세요.';
}

// 판정은 먼저 보여주고, AI 설명(검색 근거 + 인용 검증)은 도착하는 대로 채운다.
// 경과 시간을 보여주고, 90초가 넘으면 기다리기를 멈추고 기본 설명을 유지한다.
const EXPLAIN_TIMEOUT_MS = 90000;
async function loadExplanations(jid) {
  const tags = () => document.querySelectorAll('.explain .tag');
  const t0 = Date.now();
  const tick = setInterval(() => tags().forEach((t) => {
    t.textContent = `기본 설명 · AI 설명 생성 중… (${Math.round((Date.now() - t0) / 1000)}초)`; }), 1000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), EXPLAIN_TIMEOUT_MS);
  try {
    const r = await api(`/api/explain/${jid}`, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const ex = await r.json();
    clearInterval(tick);
    for (const [rid, e] of Object.entries(ex)) {
      const box = document.querySelector(`#res-${rid} .explain`);
      if (box) box.outerHTML = renderExplain(e);
    }
  } catch (e) {
    clearInterval(tick);
    const why = e.name === 'AbortError' ? 'AI 응답 지연(90초 초과)' : `AI 설명 오류(${e.message})`;
    tags().forEach((t) => { t.textContent = `기본 설명 · ${why}`; });
  } finally { clearTimeout(timer); }
}

function renderExplain(ex) {
  const took = ex.seconds != null ? ` (${ex.seconds}초${ex.model ? ', ' + esc(ex.model) : ''})` : '';
  return `<div class="explain ${ex.source}"><span class="tag">${ex.source === 'ai' ? 'AI 설명 · 인용 검증 통과' : '기본 설명'}${took}</span>
      ${esc(ex.text)}${ex.citations?.length ? ` <span class="cites">근거 ${ex.citations.map((c) => `[${esc(c)}]`).join(' ')}</span>` : ''}${ex.problems?.length ? `<div class="why">AI 설명 미사용 사유: ${esc(ex.problems.join(', '))}</div>` : ''}</div>`;
}

function renderDecision(x) {
  const reasons = x.reasons.map((r) =>
    `<li><i class="cat-dot cat-${r.category}"></i><span>${LABEL.category[r.category]}${r.category === 'UNREADABLE' ? '' : ' ' + r.count + '건'}</span>
      <span class="act ${r.action}">${LABEL.action[r.action]}</span>
      <span class="clause"><b>[${esc(r.clause)}]</b>${esc(r.clause_text)}</span></li>`).join('');
  const cats = x.reasons.filter((r) => r.action !== 'ALLOW').map((r) => LABEL.category[r.category]);
  const summary = x.action === 'ALLOW' ? (x.reasons.length ? '규정상 원본 그대로 받을 수 있음' : '탐지된 개인정보 없음')
    : x.action === 'MASK' ? `${cats.join('·')} 가린 사본으로 전송`
    : `${cats.join('·')} 때문에 보내지 않음`;
  const exBox = x.explanation ? renderExplain(x.explanation) : '';
  const preview = x.masked_preview ? `<p class="sec-title">마스킹본 미리보기 (받는 사람이 보게 될 내용)</p><pre class="masked-pre">${esc(x.masked_preview)}</pre>` : '';
  const hint = x.action === 'BLOCK' ? '<p class="hint">가운데 문서의 빨간 표시 부분을 지우면 다시 검사해 보낼 수 있습니다.</p>' : '';
  return `<div class="res ${x.action}" id="res-${x.recipient.id}">
    <button class="v-head" data-rid="${x.recipient.id}">
      <span class="v-who"><b>${esc(x.recipient.name)}</b><span>${esc(x.recipient.dept)} · ${LABEL.rclass[x.recipient_class]}</span></span>
      <span class="badge ${x.action}">${LABEL.action[x.action]}</span>
      <span class="v-cats">${esc(summary)}</span>
    </button>
    <div class="status"></div>
    <div class="v-body">
      ${exBox}
      ${reasons ? `<p class="sec-title">근거 조항</p><ul class="reasons">${reasons}</ul>` : ''}
      ${hint}${preview}
    </div></div>`;
}

function setStatus(rid, text, cls) {
  const st = document.querySelector(`#res-${rid} .status`);
  if (st) { st.textContent = text; st.className = `status ${cls || ''}`; }
}

async function doSend() {
  const fd = formData(); if (!fd) return;
  $('btnSend').disabled = true;
  $('sendSum').textContent = '서버가 다시 판정하고 전송 허가 토큰을 발급하는 중...';
  const r = await api('/api/transfer', { method: 'POST', body: fd });
  const d = await r.json();
  if (!r.ok) { $('sendSum').textContent = d.detail || '오류'; return; }
  const original = new Uint8Array(await $('file').files[0].arrayBuffer());
  $('sendSum').textContent = `전송 ID ${d.tid}`;
  for (const item of d.items) {
    if (item.action === 'BLOCK') { setStatus(item.recipient.id, '보내지 않음 (차단)', 'no'); continue; }
    // 마스킹 사본: 원본 형식(DOCX·HWPX)은 payload_b64, 그 밖은 payload_text(.txt)
    const bytes = item.payload_b64 != null ? Uint8Array.from(atob(item.payload_b64), (c) => c.charCodeAt(0))
      : item.payload_text != null ? new TextEncoder().encode(item.payload_text) : original;
    setStatus(item.recipient.id, 'P2P 연결 시도 중...');
    try {
      await sendP2P(item.recipient.id, { tid: d.tid, token: item.token, file: item.file }, bytes);
      setStatus(item.recipient.id, `전송 완료 · P2P 직접 전송 (파일은 서버를 거치지 않음) · ${item.file}`, 'ok');
    } catch (e) {
      await sendRelay(d.tid, item, bytes);
      // 서버 중계는 설계된 정상 경로 — '실패'로 보이지 않게 결과 중심으로 안내 (사용자 테스트 피드백 반영)
      const why = /미접속|offline/i.test(e.message) ? '받는 사람이 지금 접속해 있지 않아' : '직접 연결이 되지 않아';
      setStatus(item.recipient.id, `전송 완료 · ${why} 서버가 잠시 보관 중이며, 받는 사람이 접속하면 바로 전달됩니다 (전달 즉시 삭제, 최대 10분)`, 'ok');
    }
  }
  if (meUser?.admin) loadAudit();
}

async function sendRelay(tid, item, bytes) {
  const q = new URLSearchParams({ token: item.token });   // 서버가 토큰 서명·발신자=본인 여부를 확인
  const r = await api(`/api/relay/${tid}/${item.recipient.id}?${q}`, { method: 'PUT', body: bytes });
  if (!r.ok) throw new Error((await r.json()).detail || '중계 실패');
}

// ---------------- P2P (WebRTC DataChannel) ----------------
function newPeer(other) {
  peers[other]?.close();
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc.onicecandidate = (e) => e.candidate && ws.send(JSON.stringify({ to: other, type: 'ice', data: e.candidate }));
  peers[other] = pc;
  return pc;
}

function sendP2P(to, header, bytes) {
  return new Promise(async (resolve, reject) => {
    const timer = setTimeout(() => { peers[to]?.close(); reject(new Error('시간 초과')); }, P2P_TIMEOUT_MS);
    try {
      const online = await (await api('/api/online')).json();
      if (!online.includes(to)) { clearTimeout(timer); return reject(new Error('수신자 미접속')); }
      const pc = newPeer(to);
      const dc = pc.createDataChannel('file');
      dc.binaryType = 'arraybuffer';
      dc.onopen = async () => {
        dc.send(JSON.stringify({ ...header, size: bytes.length }));
        for (let i = 0; i < bytes.length; i += CHUNK) {
          while (dc.bufferedAmount > 1 << 20) await new Promise((r) => setTimeout(r, 20));
          dc.send(bytes.slice(i, i + CHUNK));
        }
        dc.send('EOF');
      };
      dc.onmessage = (e) => { if (e.data === 'ACK') { clearTimeout(timer); resolve(); setTimeout(() => pc.close(), 500); } };
      await pc.setLocalDescription(await pc.createOffer());
      ws.send(JSON.stringify({ to, type: 'offer', data: pc.localDescription }));
    } catch (e) { clearTimeout(timer); reject(e); }
  });
}

async function onOffer(from, sdp) {
  const pc = newPeer(from);
  pc.ondatachannel = (e) => {
    const dc = e.channel; dc.binaryType = 'arraybuffer';
    let header = null; const parts = [];
    dc.onmessage = async (m) => {
      if (typeof m.data === 'string') {
        if (m.data === 'EOF') {
          dc.send('ACK');
          await verifyAndShow(header, new Uint8Array(await new Blob(parts).arrayBuffer()), 'P2P', from);
        } else header = JSON.parse(m.data);
      } else parts.push(m.data);
    };
  };
  await pc.setRemoteDescription(sdp);
  await flushIce(from);
  await pc.setLocalDescription(await pc.createAnswer());
  ws.send(JSON.stringify({ to: from, type: 'answer', data: pc.localDescription }));
}

async function flushIce(from) {
  for (const c of pendingIce[from] || []) await peers[from]?.addIceCandidate(c).catch(() => {});
  delete pendingIce[from];
}

// ---------------- 신호 채널 (WebSocket) ----------------
// 서버가 재시작·절전 후 깨어나면 연결이 끊기므로 자동으로 다시 연결한다 (1초 → 최대 30초 간격)
let wsRetry = 0, wsTimer = null;
function connectWS() {
  clearTimeout(wsTimer);
  if (ws) { ws.onclose = null; ws.close(); }
  if (!session) return;                                   // 로그아웃 상태면 연결하지 않음
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => { sock.send(JSON.stringify({ type: 'auth', token: session })); wsRetry = 0; $('conn').className = 'dot on'; $('conn').title = '연결됨'; };
  sock.onclose = (ev) => {
    $('conn').className = 'dot off'; $('conn').title = '연결 끊김';
    if (ws !== sock || !session) return;                 // 새 연결로 바뀌었거나 로그아웃
    if (ev.code === 4401) { showLogin('로그인이 만료되었습니다. 다시 로그인하세요.'); return; }
    wsTimer = setTimeout(connectWS, Math.min(30000, 1000 * 2 ** wsRetry++));
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'offer') await onOffer(msg.from, msg.data);
    else if (msg.type === 'answer') { await peers[msg.from]?.setRemoteDescription(msg.data); await flushIce(msg.from); }
    else if (msg.type === 'ice') {
      const pc = peers[msg.from];
      if (pc?.remoteDescription) await pc.addIceCandidate(msg.data).catch(() => {});
      else (pendingIce[msg.from] ||= []).push(msg.data);
    }
    else if (msg.type === 'relay') {
      const r = await api(`/api/relay/${msg.data.tid}/${me}`);
      if (r.ok) await verifyAndShow(msg.data, new Uint8Array(await r.arrayBuffer()), '서버 중계', msg.from);
    }
  };
}

// ---------------- 수신 검증 ----------------
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function verifyAndShow(header, bytes, via, from) {
  const [payload, sig] = (header?.token || '.').split('.');
  let claims = {}, checks = [], sha = '';
  try {
    claims = JSON.parse(new TextDecoder().decode(b64u(payload)));
    const sigOk = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, b64u(sig), new TextEncoder().encode(payload));
    sha = hex(await crypto.subtle.digest('SHA-256', bytes));
    checks = [
      ['서버 서명', sigOk],
      ['파일 해시 일치', sha === claims.sha256],
      ['수신자 = 나', claims.recipient === me],
      ['만료 전', claims.exp * 1000 > Date.now()],
    ];
  } catch (e) { checks = [['토큰 형식', false]]; }
  const ok = checks.every(([, v]) => v);
  const detail = checks.filter(([, v]) => !v).map(([k]) => k).join(', ');
  api('/api/receipt', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tid: claims.tid || header?.tid, verified: ok, via, detail }) });
  showReceipt({ header, bytes, via, from, claims, checks, ok, sha });
  if (meUser?.admin) loadAudit();
}

// 받은 파일 화면 왼쪽 '수신 상태': 연결 표시(#conn)가 바뀔 때 함께 바꾼다 (연결 로직은 connectWS 그대로)
function watchConnection() {
  const paint = () => {
    const on = $('conn').classList.contains('on');
    $('recvState').classList.toggle('on', on);
    $('recvState').querySelector('b').textContent = on ? '수신 대기 중' : '연결 끊김';
    $('recvState').querySelector('span span').textContent = on
      ? '보낸 파일이 도착하면 바로 검증합니다' : '자동으로 다시 연결하는 중입니다. 그동안 온 파일은 서버가 잠시 보관합니다';
  };
  new MutationObserver(paint).observe($('conn'), { attributes: true, attributeFilter: ['class'] });
  paint();
}

let receiptSeq = 0;
function addInboxNav(id, fname, from, ok, when) {
  const nav = $('inboxNav');
  if (nav.querySelector('.nav-empty')) nav.innerHTML = '';
  nav.insertAdjacentHTML('afterbegin', `<button class="nav-item" data-rc="${id}">
    <b title="${esc(fname)}">${esc(fname)}</b><span class="badge ${ok ? 'ok' : 'bad'}">${ok ? '통과' : '실패'}</span>
    <span class="meta">${esc(person(from).name)} · ${esc(when)}</span></button>`);
  nav.firstElementChild.onclick = () => {
    const rc = $(id); if (!rc) return;
    rc.scrollIntoView({ behavior: 'smooth', block: 'start' });
    rc.classList.add('flash'); setTimeout(() => rc.classList.remove('flash'), 1200);
  };
  $('inboxTotal').textContent = `${nav.querySelectorAll('.nav-item').length}개`;
}

// 검증 결과를 '검증 영수증'으로 표시 (검증 로직은 위 verifyAndShow, 여기는 화면만)
function showReceipt({ header, bytes, via, from, claims, checks, ok, sha }) {
  const t = (ms) => new Date(ms).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const value = {
    '서버 서명': 'ECDSA P-256',
    '파일 해시 일치': sha ? `SHA-256 ${sha.slice(0, 12)}…` : '',
    '수신자 = 나': claims.recipient ? `${person(claims.recipient).name} (${claims.recipient})` : '',
    '만료 전': claims.exp ? `${t(claims.exp * 1000)}까지` : '',
    '토큰 형식': '읽을 수 없음',
  };
  const box = $('inboxList');
  if (box.querySelector('.empty-note')) box.innerHTML = '';
  const fname = claims.file || header?.file || '?';
  const action = claims.action ? `<span>조치 <b>${LABEL.action[claims.action] || esc(claims.action)}</b></span>` : '';
  const link = ok
    ? `<a class="btn primary" download="${esc(fname)}" href="${URL.createObjectURL(new Blob([bytes]))}">내려받기 · ${(bytes.length / 1024).toFixed(1)} KB</a>`
    : '<span class="refused">수신 거부됨 · 내려받을 수 없음</span>';
  const rcId = `rc-${++receiptSeq}`;
  addInboxNav(rcId, fname, from, ok, new Date().toLocaleTimeString('ko-KR', { hour12: false }));
  box.insertAdjacentHTML('afterbegin', `<article class="receipt${ok ? '' : ' fail'}" id="${rcId}">
    <div class="rc-head">
      <div><div class="rc-file">${esc(fname)}</div>
        <div class="rc-from">보낸 사람 ${esc(person(from).name)} · ${esc(person(from).dept)} · ${t(Date.now())} 수신</div></div>
      <span class="stamp ${ok ? 'ok' : 'bad'}">${ok ? '검증 통과' : '검증 실패'}</span>
    </div>
    <div class="rc-checks">${checks.map(([k, v]) => `<div class="rc-check${v ? '' : ' no'}">
      <span class="k"><i class="${v ? 'mark-ok' : 'mark-no'}"></i>${esc(k)}</span>
      <span class="v${k === '파일 해시 일치' ? ' mono' : ''}" title="${esc(value[k] || '')}">${esc(value[k] || (v ? '확인' : '불일치'))}</span></div>`).join('')}</div>
    <div class="rc-foot">
      <div class="rc-meta"><span>경로 <b>${esc(via)}</b></span>${action}${claims.tid ? `<span>전송 ID <b class="mono">${esc(claims.tid)}</b></span>` : ''}</div>
      ${link}
    </div></article>`);
  if ($('inbox').hidden) {
    // 보내기 화면에서 작업 중이 아니면 받은 파일로 바로 넘어가고, 작업 중이면 탭에 개수만 표시
    if (!$('file').files.length) showView('inbox');
    else { inboxCount++; updateInboxCount(); }
  }
}

// ---------------- 감사 로그 ----------------
const EVENT = {
  approved: { label: '전송 허가', desc: '서버가 다시 판정하고 허가 토큰 발급' },
  blocked: { label: '차단', desc: '규정상 보내지 않음' },
  relayed: { label: '서버 중계', desc: '받는 사람이 없어 잠시 보관 후 전달' },
  received: { label: '수신 검증', desc: '받는 쪽 브라우저의 4가지 검증 결과' },
  login: { label: '로그인', desc: '시연 계정 접속' },
};
let auditRows = [], auditFilter = null;

async function loadAudit() {
  const r = await api('/api/audit?limit=100');
  if (!r.ok) return;
  auditRows = await r.json();
  renderAuditSummary();
  renderAuditTable();
}

function renderAuditSummary() {
  const n = (ev) => auditRows.filter((x) => x.event === ev).length;
  const recv = auditRows.filter((x) => x.event === 'received');
  const ok = recv.filter((x) => x.verified).length;
  const mask = auditRows.filter((x) => x.event === 'approved' && x.action === 'MASK').length;
  const detail = {
    approved: `원본 ${n('approved') - mask} · 마스킹본 ${mask}`,
    received: `통과 ${ok} · 실패 ${recv.length - ok}`,
  };
  const rows = [['all', '전체', `기록 ${auditRows.length}건`, auditRows.length],
    ...Object.keys(EVENT).map((k) => [k, EVENT[k].label, detail[k] || EVENT[k].desc, n(k)])];
  $('auditBasis').textContent = `최근 ${auditRows.length}건`;
  $('evSum').innerHTML = rows.map(([k, label, d, cnt]) =>
    `<button class="ev-row${(auditFilter || 'all') === k ? ' on' : ''}" data-ev="${k}">
      <i class="ev-c-${k}"></i><b>${label}</b><span class="n">${cnt}</span><span class="d">${esc(d)}</span></button>`).join('');
  $('evSum').querySelectorAll('.ev-row').forEach((b) => b.onclick = () => {
    auditFilter = b.dataset.ev === 'all' ? null : b.dataset.ev;
    renderAuditSummary(); renderAuditTable();
  });
}

function renderAuditTable() {
  const name = (id) => (id ? person(id).name : '');
  const rows = auditFilter ? auditRows.filter((x) => x.event === auditFilter) : auditRows;
  $('auditFilterTag').hidden = !auditFilter;
  if (auditFilter) $('auditFilterTag').textContent = `${EVENT[auditFilter].label}만 보기`;
  const content = (r) => [
    // 차단 기록엔 action 필드가 없으므로 이벤트로 판단해 같은 모양의 '차단' 배지를 붙인다
    r.event === 'blocked' ? '<span class="badge BLOCK soft">차단</span>'
      : r.action ? `<span class="badge ${esc(r.action)}">${LABEL.action[r.action] || esc(r.action)}</span>` : '',
    r.clauses ? r.clauses.map((c) => `<span class="cl-chip">${esc(c)}</span>`).join('') : '',
    r.verified != null ? `<span class="vr ${r.verified ? 'ok' : 'no'}">${r.verified ? '검증 통과' : '검증 실패 · ' + esc(r.detail)}</span> <span class="meta-note">(${esc(r.via)})</span>` : '',
  ].filter(Boolean).join(' ');
  $('audit').innerHTML = rows.length ? `<table><thead><tr><th>시각 (한국)</th><th>이벤트</th><th>보낸 사람</th><th>받는 사람</th><th>파일</th><th>조치 · 근거 조항</th></tr></thead><tbody>` +
    rows.map((r) => `<tr><td class="t">${esc(r.time.slice(5))}</td>
      <td><span class="ev"><i class="ev-c-${esc(r.event)}"></i>${EVENT[r.event]?.label || esc(r.event)}</span></td>
      <td>${esc(name(r.sender))}</td><td>${esc(name(r.recipient))}</td>
      <td class="f" title="${esc(r.file || '')}">${esc(r.file || '')}</td><td>${content(r)}</td></tr>`).join('') + '</tbody></table>'
    : '<p class="empty-note">기록 없음</p>';
}

init();

// 관리자 전용 성능 측정: 처음 누르면 시작, 다시 누르면 진행 상황·결과를 보여준다
async function runEval(name) {
  const rerun = $('evalRerun').checked ? 1 : 0;
  $('evalRerun').checked = false;
  $('evalOut').textContent = `${name} 요청 중...`;
  const r = await api(`/api/eval/${name}?rerun=${rerun}`);
  $('evalOut').textContent = await r.text();
}
