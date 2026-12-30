import { GitHubStore, ApiError, applyOps, monthOf } from './store.js';
import { createVault, openVault, kvGet, queueCount, queueRemove, wipe } from './vault.js';

const REPO = 'rangchoi/log-data';
const LOCK_AFTER = 10 * 60 * 1000;
const PAGE = 50;
const TOKEN = /(https?:\/\/[^\s<>"]+)|#([\p{L}\p{N}_]+)/gu;

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

let session = null; // { vault, store, cache: {월: {sha, entries}}, queue: [{key, op}], edit }
let filterTag = '';
let limit = PAGE;

/* ---------- 화면 전환 ---------- */

function show(name) {
  for (const id of ['setup', 'unlock', 'main']) $(id).hidden = id !== name;
  $('menu').hidden = name !== 'main';
}

async function start() {
  try {
    if (await kvGet('salt')) { show('unlock'); $('unlock-pw').focus(); }
    else show('setup');
  } catch {
    show('setup');
    $('setup-msg').textContent = '이 브라우저에는 저장할 수 없어요. 시크릿 모드라면 일반 창에서 열어 주세요.';
  }
}

async function enter(vault, token) {
  const s = { vault, store: new GitHubStore({ token, repo: REPO }), cache: {}, queue: [], edit: null };
  s.cache = (await vault.get('cache')) || {};
  s.queue = await vault.queue();
  const draft = await vault.get('draft');
  s.edit = draft?.edit || null;
  session = s;
  $('text').value = draft?.text || '';
  $('search').value = '';
  filterTag = '';
  limit = PAGE;
  $('renew').hidden = true;
  show('main');
  fit($('text'));
  render(true);
  $('text').focus();
  sync();
}

async function lock() {
  if (!session) return;
  await saveDraft().catch(() => {});
  session = null;
  $('list').replaceChildren();
  $('tags').replaceChildren();
  $('text').value = $('search').value = '';
  show('unlock');
}

async function disconnect() {
  const n = await queueCount();
  const warning = n ? `아직 GitHub에 저장되지 않은 변경 ${n}개가 사라져요.\n` : '';
  if (!confirm(`${warning}이 기기에서 토큰과 사본을 지울까요?\nGitHub에 저장된 기록은 그대로 남아요.`)) return;
  session = null;
  await wipe();
  location.reload();
}

/* ---------- 처음 연결, 잠금 해제 ---------- */

async function checkedStore(token) {
  if (!token.startsWith('github_pat_')) throw new Error('github_pat_로 시작하는 fine-grained 토큰을 넣어 주세요.');
  const store = new GitHubStore({ token, repo: REPO });
  if (!(await store.info()).private) throw new Error('기록 저장소가 공개 상태라 연결하지 않았어요. 비공개로 바꿔 주세요.');
  await store.list();
  return store;
}

function explain(e) {
  if (e instanceof ApiError) {
    if (e.rateLimited) return 'GitHub 요청이 잠시 제한됐어요. 조금 뒤에 다시 시도할게요.';
    if (e.status === 401) return '토큰이 만료됐거나 올바르지 않아요. 새 토큰을 넣어 주세요.';
    if (e.status === 403 || e.status === 404) return `토큰에 ${REPO} 저장소의 Contents 읽기·쓰기 권한이 있는지 확인해 주세요.`;
    return `GitHub 오류예요. (${e.status})`;
  }
  if (e instanceof TypeError) return '인터넷에 연결되지 않았어요.';
  return e.message;
}

async function submit(form, msg, task) {
  const button = form.querySelector('button');
  button.disabled = true;
  msg.textContent = '확인하는 중…';
  try { await task(); msg.textContent = ''; form.reset(); }
  catch (e) { msg.textContent = e.name === 'OperationError' ? '비밀번호가 맞지 않아요.' : explain(e); }
  finally { button.disabled = false; }
}

$('setup-form').onsubmit = event => {
  event.preventDefault();
  submit(event.target, $('setup-msg'), async () => {
    const token = $('token').value.trim(), pw = $('new-pw').value;
    if (pw.length < 8) throw new Error('비밀번호는 8자 이상으로 정해 주세요.');
    if (pw !== $('new-pw2').value) throw new Error('비밀번호 두 개가 서로 달라요.');
    await checkedStore(token);
    navigator.storage?.persist?.();
    await enter(await createVault(pw, token), token);
  });
};

// 토큰만 바꾼다. 아직 보내지 못한 기록은 그대로 두었다가 새 토큰으로 보낸다
$('renew').onsubmit = event => {
  event.preventDefault();
  submit(event.target, $('renew-msg'), async () => {
    const s = session, token = $('new-token').value.trim();
    const store = await checkedStore(token);
    await s.vault.set('token', token);
    s.store = store;
    $('renew').hidden = true;
    sync();
  });
};

$('unlock-form').onsubmit = event => {
  event.preventDefault();
  submit(event.target, $('unlock-msg'), async () => {
    const { vault, token } = await openVault($('unlock-pw').value);
    await enter(vault, token);
  });
};

$('forgot').onclick = $('disconnect').onclick = disconnect;
$('lock').onclick = lock;

/* ---------- 동기화 ---------- */

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

let syncing = false, again = false;
async function sync() {
  if (syncing) { again = true; return; }
  const s = session;
  if (!s) return;
  syncing = true;
  status('동기화 중…');
  try {
    // 탭을 여러 개 열어도 한 번에 하나만 보낸다
    await navigator.locks.request('rangchoi-log-sync', () => syncOnce(s));
    if (s === session) status(s.queue.length ? `저장 대기 ${s.queue.length}개` : '저장됨');
  } catch (e) {
    if (s === session) {
      s.queue = await s.vault.queue().catch(() => s.queue);
      const waiting = s.queue.length ? ` 변경 ${s.queue.length}개는 이 기기에 보관 중이에요.` : '';
      status(explain(e) + waiting, true);
      if ([401, 403, 404].includes(e.status) && !e.rateLimited) $('renew').hidden = false;
    }
  } finally {
    syncing = false;
    if (s === session) render();
    if (again || (session && s !== session)) { again = false; sync(); }
  }
}

async function syncOnce(s) {
  s.queue = await s.vault.queue();
  const byMonth = Map.groupBy ? Map.groupBy(s.queue, q => q.op.month) : group(s.queue);
  for (const [month, items] of byMonth) {
    s.cache[month] = await s.store.commit(month, items.map(q => q.op));
    await s.vault.set('cache', s.cache);
    await queueRemove(items.map(q => q.key));
  }
  s.queue = await s.vault.queue();

  const remote = await s.store.list();
  // 방금 쓴 달은 commit이 돌려준 내용이 최신이다
  const stale = [...remote].filter(([m, sha]) => !byMonth.has(m) && s.cache[m]?.sha !== sha);
  await Promise.all(stale.map(async ([m, sha]) => { s.cache[m] = { sha, entries: await s.store.read(sha) }; }));
  for (const m of Object.keys(s.cache)) if (!remote.has(m) && !byMonth.has(m)) delete s.cache[m];
  await s.vault.set('cache', s.cache);
}

function group(items) {
  const out = new Map();
  for (const q of items) out.set(q.op.month, [...(out.get(q.op.month) || []), q]);
  return out;
}

async function change(op) {
  const s = session;
  const key = await s.vault.enqueue(op);
  s.queue.push({ key, op });
  render(true);
  sync();
}

/* ---------- 기록 ---------- */

// 한국에서 쓴 밤 11시 기록이 다음 날로 넘어가지 않도록, 쓴 곳의 시각과 시차를 함께 남긴다
function nowLocal() {
  const d = new Date(), off = -d.getTimezoneOffset(), p = n => String(n).padStart(2, '0');
  const zone = `${off < 0 ? '-' : '+'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
  return new Date(d.getTime() + off * 60000).toISOString().slice(0, 23) + zone;
}

function entries() {
  const all = Object.values(session.cache).flatMap(c => c.entries);
  return applyOps(all, session.queue.map(q => q.op)).reverse();
}

const tagsOf = text => [...new Set([...text.matchAll(TOKEN)].flatMap(m => (m[2] ? [m[2]] : [])))];

$('compose').onsubmit = async event => {
  event.preventDefault();
  const text = $('text').value.trim();
  if (!text || !session) return;
  const entry = { id: crypto.randomUUID(), created: nowLocal(), text };
  try {
    await change({ type: 'put', month: monthOf(entry), entry });
  } catch {
    status('이 기기에 저장하지 못했어요. 글은 입력창에 그대로 있어요.', true);
    return;
  }
  if ($('text').value.trim() === text) $('text').value = '';
  fit($('text'));
  saveDraft();
};

function fit(area) {
  area.style.height = 'auto';
  area.style.height = `${area.scrollHeight + 2}px`;
}

function submitOnShortcut(event) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
}

let draftTimer;
function saveDraft() {
  clearTimeout(draftTimer);
  if (!session) return Promise.resolve();
  return session.vault.set('draft', { text: $('text').value, edit: session.edit });
}
function draftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraft().catch(() => {}), 400);
}

$('text').oninput = () => { fit($('text')); draftSoon(); };
$('text').onkeydown = submitOnShortcut;
$('search').oninput = () => { limit = PAGE; render(true); };
$('more').onclick = () => { limit += PAGE; render(true); };

/* ---------- 목록 그리기 ---------- */

const dayFormat = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', timeZone: 'UTC' });

function pickTag(tag) {
  filterTag = filterTag === tag ? '' : tag;
  limit = PAGE;
  render(true);
}

function body(text) {
  const out = el('p', { className: 'text' });
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    out.append(text.slice(at, m.index));
    out.append(m[1]
      ? el('a', { href: m[1], textContent: m[1], target: '_blank', rel: 'noopener noreferrer' })
      : el('button', { type: 'button', className: 'hash', textContent: m[0], onclick: () => pickTag(m[2]) }));
    at = m.index + m[0].length;
  }
  out.append(text.slice(at));
  return out;
}

function editor(entry) {
  const area = el('textarea', { value: session.edit.text, ariaLabel: '기록 고치기' });
  const close = () => { session.edit = null; saveDraft().catch(() => {}); render(true); };
  const form = el('form', {
    className: 'editor',
    onsubmit: async event => {
      event.preventDefault();
      const text = area.value.trim();
      if (!text) return;
      try {
        if (text !== entry.text) await change({ type: 'put', month: monthOf(entry), entry: { ...entry, text, updated: nowLocal() } });
        close();
      } catch { status('이 기기에 저장하지 못했어요.', true); }
    },
  }, area, el('div', { className: 'actions' },
    el('button', { type: 'button', textContent: '취소', onclick: close }),
    el('button', { type: 'submit', className: 'primary', textContent: '저장' })));
  area.oninput = () => { session.edit.text = area.value; fit(area); draftSoon(); };
  area.onkeydown = submitOnShortcut;
  return form;
}

function item(entry, waiting) {
  const li = el('li');
  if (session.edit?.id === entry.id) { li.append(editor(entry)); return li; }
  const meta = el('div', { className: 'meta' },
    el('time', { dateTime: entry.created, textContent: entry.created.slice(11, 16) }));
  if (waiting) meta.append(el('span', { textContent: '저장 대기' }));
  meta.append(
    el('button', { type: 'button', textContent: '수정', onclick: () => {
      session.edit = { id: entry.id, text: entry.text };
      render(true);
      const area = document.querySelector('.editor textarea');
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    } }),
    el('button', { type: 'button', textContent: '삭제', onclick: () => {
      if (confirm('이 기록을 지울까요?')) {
        change({ type: 'del', month: monthOf(entry), id: entry.id }).catch(() => status('지우지 못했어요.', true));
      }
    } }));
  li.append(meta, body(entry.text));
  return li;
}

function render(force = false) {
  if (!session) return;
  // 고치는 중에 동기화가 끝나도 입력창을 새로 그리지 않는다
  if (!force && document.querySelector('.editor')) return;

  const all = entries();
  if (session.edit && !all.some(e => e.id === session.edit.id)) session.edit = null;

  const counts = new Map();
  for (const e of all) for (const t of tagsOf(e.text)) counts.set(t, (counts.get(t) || 0) + 1);
  if (filterTag && !counts.has(filterTag)) filterTag = '';
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t]) => t);
  if (filterTag && !top.includes(filterTag)) top.unshift(filterTag);
  $('tags').replaceChildren(...top.map(t => {
    const b = el('button', { type: 'button', textContent: `#${t}`, onclick: () => pickTag(t) });
    b.setAttribute('aria-pressed', String(t === filterTag));
    return b;
  }));

  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const found = all.filter(e => {
    const text = e.text.toLowerCase();
    return (!filterTag || tagsOf(e.text).includes(filterTag)) && words.every(w => text.includes(w));
  });

  const waiting = new Set(session.queue.filter(q => q.op.type === 'put').map(q => q.op.entry.id));
  const days = new Map();
  for (const e of found.slice(0, limit)) {
    const day = e.created.slice(0, 10);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  }
  $('list').replaceChildren(...[...days].map(([day, list]) => el('section', {},
    el('h2', { textContent: dayFormat.format(new Date(`${day}T00:00:00Z`)) }),
    el('ul', {}, ...list.map(e => item(e, waiting.has(e.id)))))));
  document.querySelectorAll('.editor textarea').forEach(fit);

  $('empty').hidden = found.length > 0;
  $('empty').textContent = all.length ? '찾는 기록이 없어요.' : '아직 기록이 없어요. 위에 첫 기록을 적어 보세요.';
  $('more').hidden = found.length <= limit;
}

/* ---------- 앱이 가려지거나 돌아올 때 ---------- */

let hiddenAt = 0, lockTimer;
document.addEventListener('visibilitychange', () => {
  clearTimeout(lockTimer);
  if (document.hidden) {
    hiddenAt = Date.now();
    saveDraft().catch(() => {});
    lockTimer = setTimeout(lock, LOCK_AFTER);
  } else if (hiddenAt && Date.now() - hiddenAt >= LOCK_AFTER) lock();
  else sync();
});
window.addEventListener('online', sync);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
start();
