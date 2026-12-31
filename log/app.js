import { GitHubStore, ApiError, applyOps, encodeBytes, monthOf, scoreOf } from './store.js?v=43';
import { ARROWS, Blog, BLOG, SITE, arrows, pageHtml, photosIn } from './blog.js?v=43';
import { createVault, openVault, migrateVault, kvGet, kvDelete, queueCount, queueRemove, wipe } from './vault.js?v=43';

// 아이폰은 글씨가 16px보다 작은 입력칸을 누르면 화면을 확대한다. 그것만 막고, 손가락으로 확대하는 것은 그대로 된다
if (/iPhone|iPad|iPod/.test(navigator.userAgent)) document.querySelector('meta[name=viewport]').content += ', maximum-scale=1';

const REPO = 'rangchoi/log-data';
const PAGE = 50;
const PHOTO_MAX = 1600;

// 종류가 없는 예전 기록은 기타(memo)로 본다
const KINDS = {
  memo: { label: '기타', hint: '지금 무슨 생각을 하고 있나요?' },
  insight: { label: '인사이트', hint: '새로 알게 된 것, 나중에 다시 보고 싶은 생각을 적어 보세요' },
  resolve: { label: '다짐', hint: '나에게 해주고 싶은 말이나 다짐을 적어 보세요' },
  todo: { label: '할일메모', hint: '잊지 말고 해야 할 일을 적어 보세요' },
  job: { label: '일', hint: '일하면서 배운 것, 고민한 것을 적어 보세요' },
  feeling: { label: '감정', hint: '지금 어떤 기분인가요? 왜 그런 것 같나요?' },
  thanks: { label: '감사', hint: '오늘 고마웠던 일은 무엇인가요?' },
  praise: { label: '칭찬', hint: '오늘 나를 칭찬해 주고 싶은 일은 무엇인가요?' },
  regret: { label: '아쉬움', hint: '무엇이 아쉬웠나요? 다음엔 어떻게 해보고 싶나요?' },
  routine: { label: '루틴' },
  control: { label: '통제 노트' },
  photo: { label: '하루기록', hint: '이날을 한 줄로 남겨 보세요' },
  post: { label: '블로그' },
};
const MEMOS = ['insight', 'resolve', 'todo', 'job', 'feeling', 'thanks', 'praise', 'regret', 'memo'];
const SCORES = [[3, '초록', '잘함'], [2, '노랑', '보통'], [1, '빨강', '못함']];
// 통제 노트: 상황(text)과 두 칸을 적고, 나중에 after에 어떻게 됐는지 남긴다
const AREAS = [['work', '일'], ['life', '삶'], ['people', '관계'], ['etc', '기타']];
const FIELDS = [['text', '상황/배경/감정', '무슨 일이 있었는지'], ['cannot', '통제할 수 없는 것', '한 줄에 하나씩'], ['can', '통제할 수 있는 것', '한 줄에 하나씩']];
const RESULTS = [['done', '실행했어요'], ['part', '부분적으로'], ['not', '못 했어요']];
const STATES = [['need', '후속 기록 필요'], ['had', '후속 기록 완료']];
const nameOf = (pairs, key) => pairs.find(([k]) => k === key)?.[1] || '';
const TABS = ['memo', 'routine', 'control', 'photo', 'post'];
const CATS = [['work', '일'], ['life', '삶']];
const tabOf = k => (MEMOS.includes(k) ? 'memo' : k);
// 없앤 모닝페이지(morning)로 쓴 글은 다짐으로 본다
const known = k => (k === 'morning' ? 'resolve' : KINDS[k] ? k : 'memo');
const kindOf = entry => known(entry.kind);
// 메모는 종류를 여러 개 가질 수 있다. 하나뿐이면 kinds 없이 kind만 둔다
const kindsOf = entry => (entry.kinds ? [...new Set(entry.kinds.map(known))] : [kindOf(entry)]);
const kindFields = list => ({ kind: list[0], kinds: list.length > 1 ? list : undefined });

// 기타는 아무것도 고르지 않은 상태라 다른 종류와 함께 고르지 않는다
function toggled(list, k) {
  const next = list.includes(k) ? list.filter(x => x !== k) : [...list, k];
  const real = MEMOS.filter(x => x !== 'memo' && next.includes(x));
  return k === 'memo' || !real.length ? ['memo'] : real;
}

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

let session = null; // { vault, store, cache: {월: {sha, entries}}, queue: [{key, op}], edit }
let kind = 'memo'; // 지금 탭의 종류. 메모 탭에서는 picks의 첫 번째
let picks = ['memo'];
let filters = []; // 모아 볼 메모 종류. 비어 있으면 모두
let inArchive = false; // 메모 탭에서 아카이브를 보고 있는지
let texts = {}; // 탭마다 따로 두는 쓰던 글
let picked = null; // 올리려고 고른 사진 { data, size }
let editingRoutines = false;
let openNote = null; // 쓰고 있는 루틴 메모 { day, name, text, id?, time?, written? }
let control = { area: 'life' }; // 쓰던 통제 노트 { area, text, cannot, can }
let noteFilter = {}; // 통제 노트 모아 보기 { state, area }
let post = null; // 열어 둔 블로그 글 { id, created, base, title, sub, cat, slug, text, date }. date가 비었으면 발행하는 날이다. base와 saved는 마지막으로 저장한 때와 그 내용
let limit = PAGE;

/* ---------- 화면 전환 ---------- */

function show(name) {
  for (const id of ['setup', 'unlock', 'main']) $(id).hidden = id !== name;
  $('menu').hidden = name !== 'main';
}

async function start() {
  let old;
  try { old = await kvGet('salt'); }
  catch {
    show('setup');
    $('setup-msg').textContent = '이 브라우저에는 저장할 수 없어요. 시크릿 모드라면 일반 창에서 열어 주세요.';
    return;
  }
  if (old) { show('unlock'); $('unlock-pw').focus(); return; }
  try {
    const found = await openVault();
    if (found) await enter(found.vault, found.token);
    else show('setup');
  } catch {
    show('setup');
    $('setup-msg').textContent = '이 기기에 저장된 내용을 열지 못했어요. 앱을 닫았다가 다시 열어 주세요.';
  }
}

async function enter(vault, token) {
  const s = { vault, store: new GitHubStore({ token, repo: REPO }), cache: {}, queue: [], edit: null };
  s.cache = (await vault.get('cache')) || {};
  s.queue = await vault.queue();
  const draft = await vault.get('draft');
  s.edit = draft?.edit || null;
  session = s;
  $('search').value = '';
  setFilters([], false);
  inArchive = false;
  setToday();
  setPhoto(null);
  limit = PAGE;
  $('renew').hidden = true;
  show('main');
  // 메모로 시작하되, 쓰던 글이 있으면 그 종류로 돌아간다
  const last = known(draft?.kind);
  texts = draft?.texts || { [tabOf(last)]: draft?.text || '' };
  if (texts.morning) texts.memo = [texts.memo, texts.morning].filter(Boolean).join('\n\n');
  delete texts.morning;
  openNote = draft?.note ? { day: today(), ...draft.note } : null;
  control = draft?.control || { area: 'life' };
  post = draft?.post || null;
  picks = draft?.picks || [tabOf(last) === 'memo' ? last : 'memo'];
  kind = texts[tabOf(last)] && tabOf(last) !== 'memo' ? last : picks[0];
  if (last === 'control' && FIELDS.some(([f]) => control[f]?.trim())) kind = 'control';
  if (last === 'post' && post) kind = 'post';
  $('text').value = texts[tabOf(kind)] || '';
  setKind(kind);
  if (!$('text').hidden) $('text').focus();
  sync();
}

async function disconnect() {
  const n = await queueCount();
  const warning = n ? `아직 GitHub에 저장되지 않은 변경 ${n}개가 사라져요.\n` : '';
  if (!confirm(`${warning}이 기기에서 토큰과 사본을 지울까요?\nGitHub에 저장된 기록은 그대로 남아요.`)) return;
  session = null;
  await wipe();
  location.reload();
}

/* ---------- 처음 연결, 비밀번호를 쓰던 기기 옮기기 ---------- */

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
  if (e instanceof TypeError || e.name === 'TimeoutError') return '인터넷에 연결되지 않았어요.';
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
    const token = $('token').value.trim();
    await checkedStore(token);
    navigator.storage?.persist?.();
    await enter(await createVault(token), token);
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
    const { vault, token } = await migrateVault($('unlock-pw').value);
    await enter(vault, token);
  });
};

$('forgot').onclick = $('disconnect').onclick = disconnect;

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
    for (const { op } of items) {
      if (!['put', 'photo'].includes(op.type) || !op.photo) continue;
      const data = await s.vault.get(`photo:${op.photo}`);
      if (data) await s.store.uploadPhoto(op.photo, data);
    }
    s.cache[month] = await s.store.commit(month, items.map(q => q.op));
    await s.vault.set('cache', s.cache);
    for (const { op } of items) {
      if (op.type !== 'del') continue;
      for (const path of [op.photo, ...(op.photos || [])].filter(Boolean)) {
        await s.store.removePhoto(path);
        await kvDelete(`photo:${path}`);
      }
    }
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
  // 닫아 둔 때에는 새로 남기거나 고친 기록이 바로 보이게 그날만 편다
  const tab = op.type === 'put' && op.month !== 'settings' && tabOf(kindOf(op.entry));
  if (openDays.has(tab)) openDays.set(tab, op.entry.created.slice(0, 10));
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

const today = () => nowLocal().slice(0, 10);

// 앱을 켜 둔 채 자정이 지나면, 오늘로 두었던 날짜도 새 오늘로 넘긴다
let lastToday = '';
function setToday() {
  lastToday = $('date').value = $('date').max = today();
  $('to-today').hidden = true;
}
function rollDay() {
  const now = today();
  if (!session || now === lastToday) return;
  $('date').max = now;
  const kept = $('date').value && $('date').value !== lastToday; // 직접 고른 지난 날짜
  if (kept) lastToday = now;
  else if (!openNote?.text.trim()) setToday(); // 쓰던 루틴 메모가 있으면 다 쓸 때까지 그날에 둔다
  render();
}

// 고른 날짜로 남긴다. 지난 날짜면 실제로 쓴 시각을 written에 따로 둔다
function stamp() {
  const now = nowLocal(), day = $('date').value || now.slice(0, 10);
  return day === now.slice(0, 10) ? { created: now } : { created: day + now.slice(10), written: now };
}

const opsFor = settings => session.queue.map(q => q.op).filter(op => (op.month === 'settings') === settings);

function entries() {
  const all = Object.entries(session.cache).flatMap(([month, c]) => (month === 'settings' ? [] : c.entries));
  return applyOps(all, opsFor(false)).reverse();
}

const routines = () => applyOps(session.cache.settings?.entries || [], opsFor(true)).find(e => e.id === 'routines')?.items || [];

let saving = false;
$('compose').onsubmit = async event => {
  event.preventDefault();
  if (!session || kind === 'routine' || kind === 'post' || saving) return;
  rollDay();
  if (kind === 'control') { saveControl(); return; }
  const chosen = kind, kinds = tabOf(kind) === 'memo' ? picks : [kind], text = $('text').value.trim();
  const when = stamp(); // 기다리는 사이 날짜가 바뀌어도 누른 때의 날짜로 남긴다
  saving = true;
  try {
    // 고른 사진이 준비되기 전에 눌러도 사진이 빠지지 않게 기다린다
    if (chosen === 'photo' && !(await preparing)) return;
    const photo = chosen === 'photo' ? picked : null;
    if (!text && !photo) {
      if (chosen === 'photo') $('photo-msg').textContent = '한 줄이나 사진 중 하나는 있어야 해요.';
      return;
    }
    const entry = { id: crypto.randomUUID(), ...when, ...(chosen !== 'memo' && kindFields(kinds)), text };
    const op = { type: 'put', month: monthOf(entry), entry };
    if (photo) {
      op.photo = entry.photo = `photos/${entry.created.slice(0, 4)}/${entry.id}.jpg`;
      entry.size = photo.size;
      await session.vault.set(`photo:${op.photo}`, photo.data);
    }
    inArchive = false; // 방금 남긴 글이 보이게 한다
    await change(op);
    const tab = tabOf(chosen);
    if (tab !== tabOf(kind)) texts[tab] = ''; // 저장하는 사이 다른 탭으로 옮겼다
    else if ($('text').value.trim() === text) $('text').value = '';
    if (picked === photo) setPhoto(null);
    setToday();
    fit($('text'));
    saveDraft().catch(() => {});
  } catch {
    status('이 기기에 저장하지 못했어요. 쓰던 내용은 그대로 있어요.', true);
  } finally { saving = false; }
};

function fit(area) {
  const y = scrollY;
  area.style.height = 'auto';
  area.style.height = `${area.scrollHeight + 2}px`;
  if (scrollY !== y) scrollTo(0, y); // 긴 글을 쓸 때 화면이 튀지 않게 한다
}

function submitOnShortcut(event) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
}

/* 고른 글자를 **굵게**, *기울임*으로 감싼다. 이미 감싼 글자면 푼다 */
function mark(area, sign) {
  const { value } = area;
  let from = area.selectionStart, to = area.selectionEnd;
  if (from === to) {
    // 고른 글자가 없으면 표시를 넣고 그 사이에 커서를 둔다. 표시 사이가 비어 있으면 지운다
    const n = sign.length, empty = value.slice(from - n, from) === sign && value.slice(from, from + n) === sign;
    if (empty) replace(area, from - n, from + n, '');
    else replace(area, from, from, sign + sign);
    area.selectionStart = area.selectionEnd = empty ? from - n : from + n;
    area.dispatchEvent(new Event('input'));
    return;
  }
  while (value[from - 1] === '*') from--;
  while (value[to] === '*') to++;
  const parts = value.slice(from, to).split('\n').map(line => {
    const [, lead, open, text, close, tail] = line.match(/^(\s*(?:[-•] +)?)(\**)([^]*?)(\**)(\s*)$/);
    return { lead, text, tail, n: Math.min(open.length, close.length, 3) };
  });
  const has = p => (sign === '**' ? p.n >= 2 : p.n % 2 === 1);
  const off = parts.filter(p => p.text).every(has);
  const next = parts.map(p => {
    if (!p.text) return p.lead + p.tail;
    const n = has(p) === off ? p.n + (off ? -sign.length : sign.length) : p.n;
    return p.lead + '*'.repeat(n) + p.text + '*'.repeat(n) + p.tail;
  }).join('\n');
  replace(area, from, to, next);
  area.setSelectionRange(from, from + next.length);
  area.dispatchEvent(new Event('input'));
}

// 되돌리기(Cmd+Z)가 되도록 직접 친 것처럼 넣는다
function replace(area, from, to, text) {
  area.focus();
  area.setSelectionRange(from, to);
  if (from === to && !text) return;
  if (!document.execCommand(text ? 'insertText' : 'delete', false, text)) area.setRangeText(text, from, to, 'end');
}

/* 커서가 있는 줄이나 고른 줄들을 글머리표로 바꾼다. 모두 글머리표면 푼다 */
const BULLET_LINE = [/^( *)[-•] +/, '- '], HEAD_LINE = [/^( *)## +/, '## '];
function bullet(area, [has, sign] = BULLET_LINE) {
  const { value, selectionStart, selectionEnd } = area;
  const from = value.lastIndexOf('\n', selectionStart - 1) + 1;
  const end = value.indexOf('\n', selectionEnd), to = end < 0 ? value.length : end;
  const lines = value.slice(from, to).split('\n');
  const only = lines.length === 1;
  const off = lines.filter(line => only || line.trim()).every(line => has.test(line));
  const next = lines.map(line => {
    if (off) return line.replace(has, '$1');
    return has.test(line) || !(only || line.trim()) ? line : line.replace(/^ */, `$&${sign}`);
  }).join('\n');
  replace(area, from, to, next);
  if (only) area.selectionStart = area.selectionEnd = Math.max(from, selectionEnd + next.length - (to - from));
  else area.setSelectionRange(from, from + next.length);
  area.dispatchEvent(new Event('input'));
}

// 글머리표 줄에서 줄을 바꾸면 다음 줄도 이어 준다. 빈 글머리표에서 줄을 바꾸거나 Shift+Enter를 누르면 끝낸다
let softBreak = false;
document.addEventListener('keydown', event => {
  // 폰 키보드는 대문자 상태를 Shift로 알려주기도 해서 마우스를 쓰는 기기에서만 본다
  if (event.key === 'Enter') softBreak = event.shiftKey && matchMedia('(pointer: fine)').matches;
});
document.addEventListener('input', event => {
  const area = event.target;
  if (area.tagName !== 'TEXTAREA') return;
  if (!['insertLineBreak', 'insertParagraph'].includes(event.inputType) && !(event.inputType === 'insertText' && event.data === '\n')) return;
  if (softBreak) { softBreak = false; return; }
  const { value } = area;
  // 키보드가 줄바꿈을 다 끝낸 다음에 손댄다. 그사이 글이 바뀌었으면 그대로 둔다
  setTimeout(() => { if (area.isConnected && area.value === value) continueBullet(area); });
});
function continueBullet(area) {
  const at = area.selectionStart, { value } = area;
  if (at !== area.selectionEnd || value[at - 1] !== '\n') return;
  const from = value.lastIndexOf('\n', at - 2) + 1;
  const m = /^( *[-•] +)(.*)$/.exec(value.slice(from, at - 1));
  if (!m) return;
  // 내용이 있으면 새 글머리표를 넣고, 비어 있으면 글머리표만 지운다. 줄은 어느 쪽이든 바뀐다
  const next = m[2] ? value.slice(0, at) + m[1] + value.slice(at) : value.slice(0, from) + value.slice(at - 1);
  const caret = m[2] ? at + m[1].length : from + 1;
  if (m[2]) replace(area, at, at, m[1]);
  else replace(area, from, at - 1, '');
  if (area.value !== next) area.value = next; // 브라우저가 다르게 넣었으면 바로잡는다
  area.setSelectionRange(caret, caret);
  area.dispatchEvent(new Event('input'));
}

// 화살표를 치면 바로 기호로 바꾼다. Cmd+Z를 누르면 친 그대로 돌아가지만, 남긴 글에서는 기호로 보인다
document.addEventListener('input', event => {
  const area = event.target;
  if (area.tagName !== 'TEXTAREA' && !['blog-title', 'blog-sub'].includes(area.id)) return;
  if (event.isComposing || !['insertText', 'insertCompositionText'].includes(event.inputType)) return;
  const { value } = area;
  setTimeout(() => {
    const at = area.selectionStart;
    if (!area.isConnected || area.value !== value || at !== area.selectionEnd) return;
    // -->나 <=>처럼 다른 뜻으로 친 것은 그대로 둔다
    const typed = /(?:^|[^-=<])(<->|->|=>)$/.exec(value.slice(Math.max(0, at - 4), at))?.[1];
    if (!typed) return;
    const from = at - typed.length, next = value.slice(0, from) + ARROWS[typed] + value.slice(at);
    replace(area, from, at, ARROWS[typed]);
    if (area.value !== next) area.value = next;
    area.setSelectionRange(from + 1, from + 1);
    area.dispatchEvent(new Event('input'));
  });
});

// Cmd+B 굵게, Cmd+I 기울임, Cmd+Shift+8 글머리표
document.addEventListener('keydown', event => {
  const area = event.target;
  const list = event.code === 'Digit8' && event.shiftKey;
  const sign = { KeyB: '**', KeyI: '*' }[event.code] || { b: '**', i: '*', 'ㅠ': '**', 'ㅑ': '*' }[event.key.toLowerCase()];
  if (!(event.metaKey || event.ctrlKey) || event.altKey || !(list || (sign && !event.shiftKey))) return;
  if (area.tagName !== 'TEXTAREA') return;
  event.preventDefault();
  const act = () => (list ? bullet(area) : mark(area, sign));
  if (!event.isComposing) { act(); return; }
  // 한글 마지막 글자를 조합하는 중이면, 글자를 먼저 끝맺은 다음 감싼다
  area.blur();
  setTimeout(() => { area.focus(); act(); });
});

let draftTimer;
function saveDraft() {
  clearTimeout(draftTimer);
  if (!session) return Promise.resolve();
  return session.vault.set('draft', { texts: { ...texts, [tabOf(kind)]: $('text').value }, kind, picks, control, note: openNote, post, edit: session.edit });
}
function draftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraft().catch(() => {}), 400);
}

/* ---------- 기록 종류 ---------- */

function toggleButtons(box, kinds, active, choose) {
  box.replaceChildren(...kinds.map(k => {
    const b = el('button', { type: 'button', textContent: kinds === TABS && k === 'memo' ? '메모' : KINDS[k].label, onclick: () => choose(k) });
    b.setAttribute('aria-pressed', String(active.includes(k)));
    return b;
  }));
}

function setKind(next) {
  const from = tabOf(kind), to = tabOf(next);
  if (from !== to) {
    if (from === 'post') savePost();
    texts[from] = $('text').value;
    $('text').value = texts[to] || '';
    $('search').value = '';
    setFilters([], false);
    inArchive = false;
    noteFilter = {};
    limit = PAGE;
    setToday(); // 다른 탭에서 고른 지난 날짜가 따라오지 않게 한다
  }
  kind = next;
  const memo = MEMOS.includes(kind);
  toggleButtons($('tabs'), TABS, [tabOf(kind)], k => { setKind(k === 'memo' ? picks[0] : k); draftSoon(); });
  toggleButtons($('memos'), MEMOS, picks, k => { picks = toggled(picks, k); setKind(picks[0]); draftSoon(); });
  $('memos').hidden = $('filter').hidden = !memo;
  $('photo-box').hidden = kind !== 'photo';
  $('routine-box').hidden = kind !== 'routine';
  $('control-box').hidden = $('note-filters').hidden = kind !== 'control';
  $('blog-box').hidden = kind !== 'post';
  if (kind === 'control') drawControl();
  if (kind === 'post') drawPost();
  $('save').hidden = kind === 'routine' || kind === 'post';
  $('date').hidden = kind === 'post';
  $('text').hidden = ['routine', 'control', 'post'].includes(kind);
  $('text').placeholder = KINDS[kind].hint || '';
  $('text').rows = kind === 'photo' ? 1 : 3;
  $('text').classList.toggle('one-line', kind === 'photo');
  editingRoutines = false;
  fit($('text'));
  render(true);
}

function setPhoto(photo) {
  picked = photo;
  $('photo').value = $('photo-msg').textContent = '';
  $('preview').hidden = !photo;
  if (photo) $('preview').src = `data:image/jpeg;base64,${photo.data}`;
  else $('preview').removeAttribute('src');
  $('photo-label').textContent = photo ? '다른 사진 고르기' : '사진 고르기 (없어도 돼요)';
}

// 긴 변을 줄여 JPEG로 다시 만든다. 위치 같은 촬영 정보는 이때 빠진다
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    // decode()는 앱이 가려져 있으면 끝나지 않아서 load를 기다린다
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
    const scale = Math.min(1, PHOTO_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = el('canvas', { width: Math.round(img.naturalWidth * scale), height: Math.round(img.naturalHeight * scale) });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    return { data: encodeBytes(new Uint8Array(await blob.arrayBuffer())), size: [canvas.width, canvas.height] };
  } finally { URL.revokeObjectURL(url); }
}

let preparing = Promise.resolve(true);
$('photo').onchange = event => {
  const file = event.target.files[0];
  if (!file) return;
  $('photo-msg').textContent = '사진 준비 중…';
  const job = shrink(file).then(photo => {
    if (job !== preparing) return preparing; // 그사이 다른 사진을 골랐다
    setPhoto(photo);
    return true;
  }, () => {
    if (job !== preparing) return preparing;
    preparing = Promise.resolve(true);
    setPhoto(null);
    $('photo-msg').textContent = '이 사진은 열 수 없어요. JPG나 PNG로 바꿔서 골라 주세요.';
    return false;
  });
  preparing = job;
};

$('date').onchange = () => { $('to-today').hidden = !$('date').value || $('date').value === today(); render(true); };
$('to-today').onclick = () => { setToday(); render(true); };

/* ---------- 루틴 ---------- */

let drawnRoutines = '';
function renderRoutines(all, force) {
  if (kind !== 'routine') return;
  const day = $('date').value || today(), list = routines();
  const entry = all.find(e => e.id === `routine-${day}`);
  const used = [...(entry?.done || []), ...(entry?.notes || []).map(n => n.name)];
  const items = [...new Set([...list, ...(entry && day !== today() ? entry.items : []), ...used])];
  const editing = editingRoutines || !items.length;
  $('routine-form').hidden = !editing;
  $('routine-list').hidden = $('routine-edit').hidden = $('legend').hidden = editing;
  if (editing) { renderNames(list); return; }

  const key = JSON.stringify([day, items, entry?.notes, openNote && [openNote.day, openNote.name, openNote.id]]);
  // 메모를 쓰는 중에 동기화가 끝나도 입력창을 새로 그리지 않는다
  if (key !== drawnRoutines && (force || !document.activeElement?.closest('.note-form'))) {
    drawnRoutines = key;
    $('routine-list').replaceChildren(...items.map(name => routineRow(day, name, items, (entry?.notes || []).filter(n => n.name === name))));
    $('routine-list').querySelectorAll('textarea').forEach(fit);
  }
  for (const row of $('routine-list').querySelectorAll('.scores')) {
    const score = scoreOf(entry, row.dataset.name);
    for (const b of row.children) b.setAttribute('aria-pressed', String(Number(b.dataset.score) === score));
  }
}

function routineRow(day, name, items, notes) {
  const scores = el('div', { className: 'scores', role: 'group', ariaLabel: name }, ...SCORES.map(([score, color, word]) => {
    const b = el('button', { type: 'button', className: `score s${score}`, title: word, ariaLabel: `${name} ${word}(${color})`, onclick: () => {
      // 고른 색을 다시 누르면 아직 기록하지 않은 상태로 돌아간다
      routineChange(day, items, { type: 'check', name, score: b.getAttribute('aria-pressed') === 'true' ? 0 : score });
    } });
    b.dataset.score = score;
    return b;
  }));
  scores.dataset.name = name;
  const li = el('li', {}, el('div', { className: 'routine-row' },
    el('span', { className: 'routine-name', textContent: name }), scores,
    el('button', { type: 'button', textContent: '메모', ariaLabel: `${name} 메모 쓰기`, onclick: () => writeNote({ day, name, text: '' }) })));
  if (notes.length) li.append(el('ul', { className: 'notes' }, ...notes.map(n => el('li', {},
    el('time', { textContent: n.time }),
    el('div', { className: 'note-text' }, ...blocks(n.text)),
    el('button', { type: 'button', textContent: '수정', ariaLabel: `메모 수정: ${n.text}`, onclick: () => writeNote({ ...n, day }) }),
    el('button', { type: 'button', textContent: '삭제', ariaLabel: `메모 삭제: ${n.text}`, onclick: () => {
      if (!confirm('이 메모를 지울까요?')) return;
      if (openNote?.id === n.id) openNote = null;
      routineChange(day, items, { type: 'unnote', note: n.id });
    } })))));
  if (openNote?.name === name && openNote.day === day) li.append(noteForm(day, items));
  return li;
}

function writeNote(note) {
  const same = openNote && openNote.day === note.day && openNote.name === note.name && openNote.id === note.id;
  if (!same) {
    if (openNote?.text.trim() && !openNote.id && !confirm('쓰던 메모가 있어요. 지우고 새로 쓸까요?')) return;
    openNote = note;
    draftSoon();
    render(true);
  }
  const area = document.querySelector('.note-form textarea');
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

function noteForm(day, items) {
  const area = el('textarea', { value: openNote.text, rows: 1, className: 'one-line', placeholder: '예: 점심 샐러드, 30분 걷기', ariaLabel: `${openNote.name} 메모` });
  const close = () => { openNote = null; draftSoon(); };
  const save = async () => {
    const text = area.value.trim(), note = openNote;
    if (!text || !note) return;
    const now = nowLocal();
    const saved = { id: note.id || crypto.randomUUID(), name: note.name, text, time: note.id ? note.time : day === today() ? now.slice(11, 16) : '', written: note.written || now };
    close(); // 두 번 눌러도 한 번만 남는다
    if (!(await routineChange(day, items, { type: 'note', note: saved }))) { openNote = note; render(true); }
  };
  area.oninput = () => { openNote.text = area.value; fit(area); draftSoon(); };
  area.onkeydown = event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); save(); }
  };
  return el('div', { className: 'note-form' }, area, el('div', { className: 'actions' },
    el('button', { type: 'button', textContent: '취소', onclick: () => { close(); render(true); } }),
    el('button', { type: 'button', className: 'primary', textContent: '메모 저장', onclick: save })));
}

async function routineChange(day, items, op) {
  try {
    await change({ ...op, month: day.slice(0, 7), id: `routine-${day}`, created: day + nowLocal().slice(10), items });
    return true;
  } catch {
    status('이 기기에 저장하지 못했어요.', true);
    render(true);
    return false;
  }
}

/* 루틴 목록 */

function renderNames(list) {
  $('routine-done').hidden = !list.length;
  $('routine-names').replaceChildren(...list.map(name => el('li', {},
    el('span', { textContent: name }),
    el('button', { type: 'button', textContent: '빼기', ariaLabel: `${name} 빼기`, onclick: () => saveNames(routines().filter(n => n !== name)) }))));
}

async function saveNames(items) {
  editingRoutines = true;
  try { await change({ type: 'put', month: 'settings', entry: { id: 'routines', created: nowLocal(), text: '', items } }); return true; }
  catch { status('이 기기에 저장하지 못했어요.', true); return false; }
}

async function addName() {
  const name = $('routine-name').value.trim();
  if (!name) return;
  if (routines().includes(name) || await saveNames([...routines(), name])) $('routine-name').value = '';
  $('routine-name').focus();
}

$('routine-add').onclick = addName;
$('routine-name').onkeydown = event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  if (!event.isComposing) addName();
};
$('routine-edit').onclick = () => { editingRoutines = true; render(true); };
$('routine-done').onclick = () => { editingRoutines = false; render(true); };

/* ---------- 통제 노트 ---------- */

const chip = (label, on, onclick) => {
  const b = el('button', { type: 'button', textContent: label, onclick });
  b.setAttribute('aria-pressed', String(on));
  return b;
};

const field = (label, area) => el('label', { className: 'field' }, label, area);

// 새로 쓸 때와 고칠 때 같은 칸을 쓴다. 적는 대로 note에 담긴다
function controlFields(note) {
  const areas = el('div', { className: 'chips quarters', role: 'group', ariaLabel: '어디의 일인가요?' });
  const draw = () => areas.replaceChildren(...AREAS.map(([k, label]) => chip(label, note.area === k, () => { note.area = k; draw(); draftSoon(); })));
  draw();
  return [
    el('p', { className: 'field', textContent: '어디의 일인가요?' }), areas,
    ...FIELDS.map(([f, label, hint]) => field(label, el('textarea', { value: note[f] || '', placeholder: hint, rows: 2, onkeydown: submitOnShortcut,
      oninput: event => { note[f] = event.target.value; fit(event.target); draftSoon(); } }))),
  ];
}

function drawControl() {
  $('control-fields').replaceChildren(...controlFields(control));
  $('control-fields').querySelectorAll('textarea').forEach(fit);
}

const written = note => ({ area: note.area, ...Object.fromEntries(FIELDS.map(([f]) => [f, (note[f] || '').trim()])) });

async function saveControl() {
  const draft = control, note = written(draft);
  if (!FIELDS.some(([f]) => note[f])) { $('control-fields').querySelector('textarea').focus(); return; }
  saving = true;
  try {
    const entry = { id: crypto.randomUUID(), ...stamp(), kind: 'control', ...note };
    await change({ type: 'put', month: monthOf(entry), entry });
    // 저장하는 사이 더 적은 글은 지우지 않는다
    if (JSON.stringify(written(draft)) === JSON.stringify(note)) control = { area: note.area };
    setToday();
    if (kind === 'control') drawControl();
    saveDraft().catch(() => {});
  } catch {
    status('이 기기에 저장하지 못했어요. 쓰던 내용은 그대로 있어요.', true);
  } finally { saving = false; }
}

function controlEditor(entry) {
  const { after, note } = session.edit;
  const close = () => { session.edit = null; saveDraft().catch(() => {}); render(true); };
  const form = el('form', { className: 'editor', onsubmit: async event => {
    event.preventDefault();
    // 고치는 사이 다른 기기에서 바뀐 부분을 덮어쓰지 않게 지금 기록에 합친다
    const next = { ...(entries().find(e => e.id === entry.id) || entry), updated: nowLocal() };
    if (note) {
      const fields = written(note);
      if (!FIELDS.some(([f]) => fields[f])) return;
      Object.assign(next, fields);
    } else {
      const text = (after.text || '').trim();
      next.after = after.result || text ? { result: after.result, text, written: next.after?.written || nowLocal() } : undefined;
    }
    try { await putMoved(next, note && session.edit.day); close(); }
    catch { status('이 기기에 저장하지 못했어요.', true); }
  } });
  if (note) form.append(...controlFields(note));
  else {
    const results = el('div', { className: 'chips thirds', role: 'group', ariaLabel: '실행했나요?' });
    const draw = () => results.replaceChildren(...RESULTS.map(([k, label]) => chip(label, after.result === k, () => { after.result = after.result === k ? undefined : k; draw(); draftSoon(); })));
    draw();
    form.append(...noteBody(entry), el('p', { className: 'field', textContent: '실행했나요?' }), results,
      field('이후 기록', el('textarea', { value: after.text || '', placeholder: '해보니 어땠는지', rows: 2, onkeydown: submitOnShortcut,
        oninput: event => { after.text = event.target.value; fit(event.target); draftSoon(); } })));
  }
  form.append(el('div', { className: 'actions' }, ...(note ? [dayField(entry)] : []), el('span', { className: 'gap' }),
    el('button', { type: 'button', textContent: '취소', onclick: close }),
    el('button', { type: 'submit', className: 'primary', textContent: note ? '저장' : '후속 기록 저장' })));
  return form;
}

const noteBody = entry => FIELDS.filter(([f]) => entry[f]).map(([f, label]) => el('div', { className: 'part' }, el('h3', { textContent: label }), body(entry[f])));

const openCards = new Map(); // 노트마다 펼쳤는지. 처음에는 후속 기록이 필요한 노트만 펼쳐 둔다
function controlItem(entry, waiting, searching) {
  const li = el('li', { className: 'control' });
  if (session.edit?.id === entry.id) { li.append(controlEditor(entry)); return li; }
  const open = searching || (openCards.get(entry.id) ?? !entry.after);
  const meta = el('div', { className: 'meta' }, el('span', { className: 'kinds' }, el('span', { className: `kind ${entry.area}`, textContent: nameOf(AREAS, entry.area) || '기타' })));
  if (!entry.written) meta.append(el('time', { dateTime: entry.created, textContent: entry.created.slice(11, 16) }));
  meta.append(el('span', { className: 'gap' }));
  if (waiting) meta.append(el('span', { textContent: '저장 대기' }));
  li.append(meta);

  if (open) li.append(...noteBody(entry));
  else li.append(brief(FIELDS.map(([f]) => entry[f]).find(Boolean) || ''));
  if (entry.after) {
    const after = el('div', { className: 'part after' }, el('h3', {}, '이후 기록', el('span', { className: 'muted', textContent: nameOf(RESULTS, entry.after.result) })));
    if (entry.after.text) after.append(open ? body(entry.after.text) : brief(entry.after.text));
    li.append(after);
  }

  const edit = value => () => {
    if (!startEdit(entry.id, value)) return;
    document.querySelector('.editor').scrollIntoView({ block: 'nearest' });
  };
  const buttons = el('div', { className: 'card-actions' },
    el('button', { type: 'button', className: entry.after ? '' : 'primary', textContent: entry.after ? '후속 기록 수정' : '후속 기록 남기기', onclick: edit({ after: { result: entry.after?.result, text: entry.after?.text } }) }),
  );
  meta.append(
    el('button', { type: 'button', textContent: '수정', onclick: edit({ note: written(entry) }) }),
    el('button', { type: 'button', textContent: '삭제', onclick: () => {
      if (confirm('이 노트를 지울까요?')) change({ type: 'del', month: monthOf(entry), id: entry.id }).catch(() => status('지우지 못했어요.', true));
    } }));
  if (!searching) buttons.append(el('button', { type: 'button', className: 'fold', textContent: open ? '접기' : '펼치기', onclick: () => { openCards.set(entry.id, !open); render(true); } }));
  li.append(buttons);
  return li;
}

function drawNoteFilters() {
  const pick = (key, value) => () => { noteFilter[key] = noteFilter[key] === value ? '' : value; limit = PAGE; render(true); };
  $('note-filters').replaceChildren(
    ...STATES.map(([k, label]) => chip(label, noteFilter.state === k, pick('state', k))),
    ...AREAS.map(([k, label]) => chip(label, noteFilter.area === k, pick('area', k))));
}

const noteMatches = e => (!noteFilter.area || e.area === noteFilter.area) && (!noteFilter.state || (noteFilter.state === 'had') === !!e.after);
const noteWords = e => [nameOf(AREAS, e.area), e.cannot, e.can, e.after && nameOf(RESULTS, e.after.result), e.after?.text];

/* ---------- 블로그 ---------- */

const POST_KEYS = ['title', 'sub', 'cat', 'slug', 'text', 'date'];
const postEntry = id => entries().find(e => e.id === id);
const postFields = from => Object.fromEntries(POST_KEYS.map(k => [k, from?.[k] || '']));
const samePost = (a, b) => POST_KEYS.every(k => (a?.[k] || '') === (b?.[k] || ''));
const slugOf = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
let previewing = false, publishing = false;

function say(text = '', bad = false, link = '') {
  $('blog-msg').replaceChildren(text, ...(link ? [' ', el('a', { href: link, textContent: '글 보기', target: '_blank', rel: 'noopener noreferrer' })] : []));
  $('blog-msg').classList.toggle('bad', bad);
}

function newPost(text = '') {
  post = { id: crypto.randomUUID(), created: nowLocal(), ...postFields({ cat: 'life', text }) };
  previewing = false;
  say();
  if (kind === 'post') { drawPost(); render(true); } else setKind('post');
  draftSoon();
  if (text) postSoon(); else $('blog-title').focus();
  scrollTo(0, 0);
}

function openPost(entry) {
  post = { id: entry.id, created: entry.created, base: entry.updated, saved: postFields(entry), ...postFields(entry) };
  previewing = false;
  say();
  drawPost();
  render(true);
  draftSoon();
  scrollTo(0, 0);
}

function drawPost() {
  $('blog-top').hidden = Boolean(post);
  $('blog-edit').hidden = !post;
  if (!post) return;
  const live = postEntry(post.id)?.live;
  for (const k of ['title', 'sub', 'text', 'slug']) if ($(`blog-${k}`).value !== post[k]) $(`blog-${k}`).value = post[k];
  $('blog-about').textContent = post.cat === 'work' ? '더 잘 일하기 위한 고민. 일하는 방법이 남는 글이에요.' : '더 잘 살아가기 위한 고민. 일에서 시작했어도 내 생각과 가치관이 남는 글이에요.';
  $('blog-cats').replaceChildren(...CATS.map(([k, label]) => chip(label, post.cat === k, () => { post.cat = k; drawPost(); draftSoon(); postSoon(); })));
  $('blog-date').max = today();
  $('blog-date').value = post.date || live?.date || today();
  $('blog-slug').hidden = Boolean(live); // 한번 올린 글의 주소는 바꾸지 않는다
  $('blog-fields').hidden = previewing;
  $('blog-frame').hidden = !previewing;
  $('blog-preview').textContent = previewing ? '계속 쓰기' : '미리보기';
  $('blog-publish').textContent = live ? '고친 내용 올리기' : '발행';
  $('blog-publish').disabled = $('blog-preview').disabled = $('blog-back').disabled = publishing;
  $('blog-more').replaceChildren(...(live ? [
    el('a', { className: 'post-link', href: `${SITE}/${live.path}`, textContent: '블로그에서 보기 ↗', target: '_blank', rel: 'noopener noreferrer' }),
    el('button', { type: 'button', textContent: '블로그에서 내리기', disabled: publishing, onclick: takeDown }),
  ] : [el('span'), el('button', { type: 'button', textContent: '초안 삭제', disabled: publishing, onclick: deletePost })]));
  fit($('blog-text'));
}

// 다른 기기에서 고친 글이 들어왔고 여기서는 손대지 않았으면 새 내용으로 바꾼다
function refreshPost() {
  const e = postEntry(post.id);
  if (!e || !post.saved || e.updated === post.base || !samePost(post, post.saved)) return;
  Object.assign(post, postFields(e), { base: e.updated, saved: postFields(e) });
  drawPost();
}

/* 초안은 잠시 멈추거나, 목록으로 가거나, 앱을 벗어날 때 기록 저장소에 넣는다 */
let postTimer, postSaving = Promise.resolve();
function postSoon() {
  clearTimeout(postTimer);
  postTimer = setTimeout(savePost, 20 * 1000);
}
function savePost() {
  clearTimeout(postTimer);
  const p = post;
  if (!p || !session) return postSaving;
  return (postSaving = postSaving.then(() => putPost(p)));
}
async function putPost(p) {
  const e = postEntry(p.id), fields = postFields(p);
  if (samePost(e, p) || (!e && !['title', 'sub', 'text'].some(k => p[k].trim()))) return true;
  const now = nowLocal();
  let entry = { ...e, id: p.id, created: p.created, kind: 'post', ...fields, updated: now };
  if (e && e.updated !== p.base) {
    // 다른 기기에서도 고쳤으면 어느 쪽도 잃지 않게 새 초안으로 남긴다
    entry = { id: crypto.randomUUID(), created: now, kind: 'post', ...fields, title: `${fields.title} (겹친 글)`.trim(), updated: now };
    p.title = entry.title;
    if (p === post) say('다른 기기에서도 이 글을 고쳤어요. 여기서 쓴 글은 새 초안으로 따로 남겼어요.', true);
  }
  const before = { id: p.id, created: p.created, base: p.base, saved: p.saved };
  Object.assign(p, { id: entry.id, created: entry.created, base: now, saved: postFields(entry) });
  try {
    await change({ type: 'put', month: monthOf(entry), entry });
    saveDraft().catch(() => {});
    if (p === post && kind === 'post') drawPost();
    return true;
  } catch {
    Object.assign(p, before);
    status('이 기기에 저장하지 못했어요. 쓰던 글은 그대로 있어요.', true);
    return false;
  }
}

async function closePost() {
  if ((await savePost()) === false) return;
  post = null;
  previewing = false;
  drawPost();
  render(true);
  saveDraft().catch(() => {});
}

for (const k of ['title', 'sub', 'text', 'slug']) {
  $(`blog-${k}`).oninput = () => {
    if (!post) return;
    post[k] = $(`blog-${k}`).value;
    if (k === 'text') fit($('blog-text'));
    draftSoon();
    postSoon();
  };
}
$('blog-date').onchange = () => {
  if (!post) return;
  const day = $('blog-date').value;
  post.date = day && day <= today() ? day : '';
  drawPost();
  draftSoon();
  postSoon();
};
$('blog-new').onclick = () => newPost();
$('blog-back').onclick = closePost;

/* 본문 꾸미기 */
function highlight(area) {
  const { value } = area, sign = '==';
  let from = area.selectionStart, to = area.selectionEnd;
  while (from < to && /\s/.test(value[from])) from++;
  while (from < to && /\s/.test(value[to - 1])) to--;
  if (value.slice(from - 2, from) === sign && value.slice(to, to + 2) === sign) { from -= 2; to += 2; }
  const picked = value.slice(from, to), on = picked.length >= 4 && picked.startsWith(sign) && picked.endsWith(sign);
  const next = on ? picked.slice(2, -2) : picked.split('\n').map(line => (line.trim() ? sign + line + sign : line)).join('\n') || sign + sign;
  replace(area, from, to, next);
  if (picked) area.setSelectionRange(from, from + next.length);
  else area.setSelectionRange(from + 2, from + 2);
  area.dispatchEvent(new Event('input'));
}
// 커서가 있는 문단을 요약 박스로 만든다. 이미 박스면 푼다
function summaryBox(area) {
  const { value } = area, sign = '[요약] ';
  const from = value.lastIndexOf('\n\n', area.selectionStart - 1);
  const at = from < 0 ? 0 : from + 2;
  const on = /^\[요약\] ?/.exec(value.slice(at))?.[0];
  const caret = area.selectionEnd + (on ? -on.length : sign.length);
  replace(area, at, at + (on || '').length, on ? '' : sign);
  area.setSelectionRange(Math.max(at, caret), Math.max(at, caret));
  area.dispatchEvent(new Event('input'));
}
for (const [id, act] of [['blog-box-add', summaryBox], ['blog-head', area => bullet(area, HEAD_LINE)], ['blog-bold', area => mark(area, '**')], ['blog-mark', highlight]]) {
  $(id).onmousedown = event => event.preventDefault(); // 본문에서 고른 글자가 풀리지 않게 한다
  $(id).onclick = () => act($('blog-text'));
}
$('blog-pic').onclick = () => $('blog-photo').click();
$('blog-photo').onchange = async event => {
  const file = event.target.files[0], p = post, area = $('blog-text');
  event.target.value = '';
  if (!file || !p) return;
  say('사진 준비 중…');
  try {
    const { data } = await shrink(file), path = `photos/${today().slice(0, 4)}/${crypto.randomUUID()}.jpg`;
    await session.vault.set(`photo:${path}`, data);
    await change({ type: 'photo', month: p.created.slice(0, 7), photo: path });
    if (p !== post) return;
    const at = area.selectionEnd, { value } = area;
    const before = !at || value.slice(0, at).endsWith('\n\n') ? '' : value[at - 1] === '\n' ? '\n' : '\n\n';
    const after = value.slice(at).startsWith('\n\n') ? '' : value[at] === '\n' ? '\n' : '\n\n';
    replace(area, at, at, `${before}![](${path})${after}`);
    area.dispatchEvent(new Event('input'));
    say('사진을 넣었어요. [ ] 안에 글을 쓰면 사진 설명이 돼요.');
  } catch { say('이 사진은 열 수 없어요. JPG나 PNG로 바꿔서 골라 주세요.', true); }
};

// 본문에 들어간 사진을 모은다: 경로 → { data, width }
async function postPhotos(text) {
  const out = new Map();
  for (const path of photosIn(text)) {
    let data = await session.vault.get(`photo:${path}`);
    if (!data) {
      data = await session.store.readPhoto(path);
      session.vault.set(`photo:${path}`, data).catch(() => {});
    }
    const img = new Image(), src = `data:image/jpeg;base64,${data}`;
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('본문의 사진 하나를 열지 못했어요.')); img.src = src; });
    out.set(path, { data, src, width: img.naturalWidth });
  }
  return out;
}

$('blog-preview').onclick = async () => {
  if (previewing) { previewing = false; say(); drawPost(); return; }
  const p = post;
  savePost();
  say('미리보기 만드는 중…');
  try {
    const [home, images] = await Promise.all([fetch('/index.html', { cache: 'no-cache' }).then(r => r.text()), postPhotos(p.text)]);
    if (p !== post) return;
    const live = postEntry(p.id)?.live;
    $('blog-frame').srcdoc = pageHtml({ ...p, title: p.title.trim() || '제목 없음' }, { home, images, date: p.date || live?.date || today(), preview: true });
    previewing = true;
    say();
    drawPost();
    scrollTo(0, 0);
  } catch (e) { say(explain(e), true); }
};
function fitFrame() {
  const root = $('blog-frame').contentDocument?.querySelector('.wrap');
  if (root) $('blog-frame').style.height = `${Math.ceil(root.getBoundingClientRect().height) + 2}px`;
}
$('blog-frame').onload = () => { fitFrame(); setTimeout(fitFrame, 500); };
window.addEventListener('resize', () => { if (previewing) fitFrame(); });

function explainBlog(e) {
  if (e instanceof ApiError && !e.rateLimited && [403, 404].includes(e.status)) {
    return `이 기기의 토큰으로는 블로그에 올릴 수 없어요. GitHub의 토큰 설정에서 ${BLOG} 저장소를 추가해 주세요. 초안은 그대로 있어요.`;
  }
  return explain(e);
}

// 올린 결과를 초안에 적어 둔다. 그사이 고친 내용이 있어도 덮어쓰지 않는다
const setLive = (id, live) => {
  const e = postEntry(id);
  return change({ type: 'put', month: monthOf(e), entry: { ...e, live } });
};

$('blog-publish').onclick = async () => {
  const p = post;
  if (!p || publishing) return;
  if (!p.title.trim() || !p.text.trim()) { say('제목과 본문을 적어 주세요.', true); return; }
  const old = postEntry(p.id)?.live;
  if (!confirm(old ? '고친 내용을 블로그에 올릴까요?' : `“${p.title.trim()}” 글을 블로그에 발행할까요?\n누구나 볼 수 있게 돼요.`)) return;
  publishing = true;
  drawPost();
  say('블로그에 올리는 중…');
  try {
    if ((await savePost()) === false) return;
    const entry = postEntry(p.id), date = entry.date || entry.live?.date || today();
    const path = entry.live?.path || `posts/${date}-${slugOf(entry.slug) || entry.id.slice(0, 8)}.html`;
    const photos = await postPhotos(entry.text);
    await new Blog(session.store.token).publish({ ...entry, title: entry.title.trim(), sub: entry.sub.trim() }, { path, date, photos });
    await setLive(entry.id, { path, date, updated: entry.updated });
    if (p === post) say('올렸어요. 몇 분 안에 블로그에 보여요.', false, `${SITE}/${path}`);
  } catch (e) { if (p === post) say(explainBlog(e), true); }
  finally { publishing = false; if (kind === 'post') drawPost(); }
};

async function takeDown() {
  const p = post, entry = postEntry(p.id);
  if (publishing || !confirm(`“${entry.title}” 글을 블로그에서 내릴까요?\n초안은 여기에 남아요.`)) return;
  publishing = true;
  drawPost();
  say('블로그에서 내리는 중…');
  try {
    await new Blog(session.store.token).takeDown(entry);
    await setLive(entry.id, undefined);
    if (p === post) say('내렸어요. 몇 분 안에 블로그에서 사라져요.');
  } catch (e) { if (p === post) say(explainBlog(e), true); }
  finally { publishing = false; if (kind === 'post') drawPost(); }
}

async function deletePost() {
  const p = post;
  if (!confirm('이 초안을 지울까요? 넣은 사진도 함께 지워져요.')) return;
  clearTimeout(postTimer);
  await postSaving;
  const entry = postEntry(p.id);
  try {
    if (entry) await change({ type: 'del', month: monthOf(entry), id: entry.id, photos: photosIn(`${entry.text}\n${p.text}`) });
  } catch { say('지우지 못했어요.', true); return; }
  post = null;
  previewing = false;
  drawPost();
  render(true);
  saveDraft().catch(() => {});
}

// 한 줄에 글 하나. 누르면 바로 고치는 화면이 열린다
const postDay = entry => entry.date || entry.live?.date || entry.updated.slice(0, 10);
// 블로그와 같은 순서. 초안이 맨 위, 그다음은 최신 글부터
const byPost = (a, b) => Boolean(a.live) - Boolean(b.live) || postDay(b).localeCompare(postDay(a)) || Date.parse(b.created) - Date.parse(a.created);
// 가장 먼저 쓴 글이 1번이라, 새 글이 생겨도 번호가 밀리지 않는다. 초안에는 번호가 없다
const postNumbers = () => new Map(entries().filter(e => kindOf(e) === 'post' && e.live).sort(byPost).reverse().map((e, i) => [e.id, i + 1]));
function postItem(entry, number) {
  const { live } = entry, note = !live ? '초안' : live.updated === entry.updated ? '' : '안 올린 수정';
  return el('li', { className: 'row' }, el('button', { type: 'button', onclick: () => openPost(entry) },
    el('span', { className: 'num', textContent: number || '' }),
    el('span', { className: 'post-title', textContent: entry.title || '제목 없음' }),
    ...(note ? [el('span', { className: `kind ${live ? 'todo' : ''}`, textContent: note })] : []),
    el('time', { dateTime: postDay(entry), textContent: postDay(entry).replaceAll('-', '.') })));
}

/* ---------- 입력창 ---------- */

$('text').oninput = () => { fit($('text')); draftSoon(); };
$('text').onkeydown = submitOnShortcut;
$('search').oninput = () => { limit = PAGE; render(true); };

function setFilters(next, open) {
  filters = MEMOS.filter(k => next.includes(k));
  $('filter').textContent = !filters.length ? '모든 메모' : KINDS[filters[0]].label + (filters.length > 1 ? ` 외 ${filters.length - 1}개` : '');
  $('filter').setAttribute('aria-expanded', String(open));
  $('filter-box').hidden = !open;
  $('filter-clear').hidden = !filters.length;
  toggleButtons($('filters'), MEMOS, filters, k => refilter(filters.includes(k) ? filters.filter(x => x !== k) : [...filters, k]));
}

function refilter(next) {
  setFilters(next, true);
  limit = PAGE;
  render(true);
}

$('filter').onclick = () => setFilters(filters, $('filter-box').hidden);
$('filter-clear').onclick = () => refilter([]);
$('archive').onclick = () => {
  inArchive = !inArchive;
  limit = PAGE;
  // 아카이브로 가는 버튼은 목록 맨 밑에, 돌아오는 버튼은 바로 보이게 목록 위에 둔다
  render(true);
  if (inArchive) $('find').scrollIntoView();
  else scrollTo({ top: 0 });
};
$('more').onclick = () => { limit += PAGE; render(true); };

/* ---------- 목록 그리기 ---------- */

// 처음에는 모든 날을 펴 둔다. 하나를 접으면 모두 닫히고(null), 그 뒤로는 누른 날 하나만 펴진다
const openDays = new Map();
function dayHead(day, count, open, onclick) {
  return el('h2', {}, el('button', { type: 'button', className: 'day-head', ariaExpanded: String(open), onclick },
    el('span', { textContent: dayFormat.format(new Date(`${day}T00:00:00Z`)) }),
    el('span', { className: 'count', textContent: count })));
}

const dayFormat = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', timeZone: 'UTC' });

// **굵게**, *기울임*, 주소를 보이는 모양으로 바꾼다
const INLINE = /(https?:\/\/[^\s<>"]+)|\*\*\*([^\s*](?:.*?\S)??)\*\*\*|\*\*([^\s*](?:.*?\S)??)\*\*|\*([^\s*](?:[^*\n]*[^\s*])?)\*/g;
function inline(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [all, link, both, bold, italic] = m;
    if (italic && /[0-9a-z*]/i.test(text[m.index - 1] || '')) continue; // 3*4*5 같은 글은 그대로 둔다
    out.push(arrows(text.slice(at, m.index)));
    if (link) out.push(el('a', { href: link, textContent: link, target: '_blank', rel: 'noopener noreferrer' }));
    else if (both) out.push(el('strong', {}, el('em', {}, ...inline(both))));
    else if (bold) out.push(el('strong', {}, ...inline(bold)));
    else out.push(el('em', {}, ...inline(italic)));
    at = m.index + all.length;
  }
  out.push(arrows(text.slice(at)));
  return out;
}
// '- '로 시작하는 줄은 글머리표로 보인다. 앞에 두 칸씩 띄우면 한 단계 안으로 들어간다
const BULLET = /^( *)[-•] +(?=\S)/;
function blocks(text) {
  const lines = text.split('\n');
  if (!lines.some(line => BULLET.test(line))) return inline(text);
  const out = [];
  let list = null, plain = null;
  const flush = () => {
    // 끝에 있는 빈 줄은 화면에서 사라지므로 줄바꿈을 하나 더 넣는다
    if (plain) out.push(el('div', {}, ...inline(plain.join('\n') + (plain.at(-1) ? '' : '\n'))));
    plain = null;
  };
  for (const line of lines) {
    const m = BULLET.exec(line);
    if (!m) { list = null; (plain ||= []).push(line); continue; }
    flush();
    if (!list) out.push(list = el('ul', { className: 'bullets' }));
    list.append(el('li', { className: `in${Math.min(2, Math.floor(m[1].length / 2))}` }, ...inline(line.slice(m[0].length))));
  }
  flush();
  return out;
}
const body = text => el('div', { className: 'text' }, ...blocks(text));
const brief = text => el('p', { className: 'text brief' }, ...inline(text.replace(/^( *)- +(?=\S)/gm, '$1• ')));

// 다른 기록을 고치려고 할 때, 고치던 글이 있으면 먼저 묻는다
function startEdit(id, value) {
  if (session.edit && session.edit.id !== id) {
    const { id: old, from, ...now } = session.edit;
    const alive = entries().some(e => e.id === old);
    if (alive && JSON.stringify(now) !== from && !confirm('고치던 글이 있어요. 지우고 이 기록을 고칠까요?')) return false;
  }
  session.edit = { id, from: JSON.stringify(value), ...value };
  draftSoon();
  render(true);
  return true;
}

// 고치는 화면의 날짜 칸
function dayField(entry) {
  return el('input', { type: 'date', className: 'day', value: session.edit.day || entry.created.slice(0, 10), max: today(), ariaLabel: '날짜',
    onchange: event => {
      const day = event.target.value;
      if (!day || day > today()) event.target.value = session.edit.day || entry.created.slice(0, 10);
      else { session.edit.day = day; draftSoon(); }
    } });
}

// 고친 기록을 저장한다. 날짜를 바꿨으면 그 날짜로 옮기고, 실제로 쓴 시각은 written에 남긴다
async function putMoved(entry, day = '') {
  if (!day || day === entry.created.slice(0, 10)) return change({ type: 'put', month: monthOf(entry), entry });
  const real = entry.written || entry.created, same = day === real.slice(0, 10);
  const moved = { ...entry, created: same ? real : day + real.slice(10), written: same ? undefined : real };
  if (monthOf(moved) === monthOf(entry)) return change({ type: 'put', month: monthOf(entry), entry: moved });
  // 달이 바뀌면 파일도 바뀐다. 새 달에 먼저 넣고 나서 옛 달에서 빼, 중간에 끊겨도 사라지지 않게 한다
  await change({ type: 'put', month: monthOf(moved), entry: { ...moved, id: crypto.randomUUID() } });
  return change({ type: 'del', month: monthOf(entry), id: entry.id });
}

function editor(entry) {
  const area = el('textarea', { value: session.edit.text, ariaLabel: '기록 고치기' });
  const fixed = kindOf(entry) === 'photo';
  const before = kindsOf(entry);
  const pick = el('div', { className: 'chips memos', role: 'group', ariaLabel: '메모 종류', hidden: fixed });
  const chosen = () => session.edit.kinds || before;
  const draw = () => toggleButtons(pick, MEMOS, chosen(), k => { session.edit.kinds = toggled(chosen(), k); draw(); draftSoon(); });
  if (!fixed) draw();
  const close = () => { session.edit = null; saveDraft().catch(() => {}); render(true); };
  const form = el('form', {
    className: 'editor',
    onsubmit: async event => {
      event.preventDefault();
      const text = area.value.trim();
      if (!text && !entry.photo) return;
      const next = chosen(), { day } = session.edit;
      try {
        if (text !== entry.text || next.join() !== before.join() || (day && day !== entry.created.slice(0, 10))) {
          await putMoved({ ...entry, ...kindFields(next), text, updated: nowLocal() }, day);
        }
        close();
      } catch { status('이 기기에 저장하지 못했어요.', true); }
    },
  }, pick, area, el('div', { className: 'actions' }, dayField(entry), el('span', { className: 'gap' }),
    el('button', { type: 'button', textContent: '취소', onclick: close }),
    el('button', { type: 'submit', className: 'primary', textContent: '저장' })));
  if (!fixed) form.append(el('button', { type: 'button', className: 'quiet', textContent: '블로그 초안으로 가져가기', onclick: () => { const text = area.value; close(); newPost(text); } }));
  area.oninput = () => { session.edit.text = area.value; fit(area); draftSoon(); };
  area.onkeydown = submitOnShortcut;
  return form;
}

/* 사진은 화면에 가까워질 때 불러오고, 한 번 받은 것은 이 기기에 둔다 */
const loaded = new Map();
const watcher = new IntersectionObserver(seen => {
  for (const { target, isIntersecting } of seen) {
    if (!isIntersecting) continue;
    watcher.unobserve(target);
    loadPhoto(target);
  }
}, { rootMargin: '600px' });

async function loadPhoto(img) {
  const s = session, path = img.dataset.path;
  try {
    let data = await s.vault.get(`photo:${path}`);
    if (!data) {
      data = await s.store.readPhoto(path);
      s.vault.set(`photo:${path}`, data).catch(() => {});
    }
    loaded.set(path, `data:image/jpeg;base64,${data}`);
    img.src = loaded.get(path);
  } catch { img.alt = '사진을 불러오지 못했어요.'; }
}

function photo(entry) {
  const img = el('img', { className: 'photo', alt: entry.text || '사진', width: entry.size?.[0] || 4, height: entry.size?.[1] || 3 });
  img.dataset.path = entry.photo;
  if (loaded.has(entry.photo)) img.src = loaded.get(entry.photo);
  else watcher.observe(img);
  return img;
}

/* 루틴은 월요일부터 일요일까지 한 주씩 표로 쌓는다 */
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const weekday = day => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
const weekOf = day => addDays(day, -weekday(day));
const routineDay = entry => entry.id.slice('routine-'.length);
const shortDay = day => `${Number(day.slice(5, 7))}.${Number(day.slice(8))}`;
const DAYS = [...'월화수목금토일'];
const openWeeks = new Map(); // 주마다 메모를 펼쳤는지

function weekSection(monday, entries, words) {
  const now = today(), thisWeek = weekOf(now), days = DAYS.map((_, n) => addDays(monday, n));
  const byDay = new Map(entries.map(e => [routineDay(e), e]));
  const mine = days.flatMap(d => byDay.get(d) || []);
  const list = routines();
  const seen = new Set(mine.flatMap(e => [...e.items, ...e.done, ...(e.notes || []).map(n => n.name)]));
  const names = [...new Set([...list.filter(n => monday === thisWeek || seen.has(n)), ...seen])];

  const head = el('tr', {}, el('td'), ...days.map((d, n) => {
    const th = el('th', { scope: 'col', className: d === now ? 'now' : '' }, DAYS[n], el('small', { textContent: Number(d.slice(8)) }));
    return th;
  }));
  const rows = names.map(name => el('tr', {}, el('th', { scope: 'row', textContent: name }), ...days.map(d => {
    const [score, , word] = SCORES.find(([x]) => x === scoreOf(byDay.get(d), name)) || [0, '', '아직'];
    return el('td', {}, el('button', {
      type: 'button', className: `cell s${score}`, disabled: d > now, title: word, ariaLabel: `${shortDay(d)} ${name} ${word}`,
      onclick: () => { $('date').value = d; editingRoutines = false; $('date').onchange(); scrollTo({ top: 0 }); },
    }));
  })));

  const label = monday === thisWeek ? '이번 주' : monday === addDays(thisWeek, -7) ? '지난주' : '';
  const section = el('section', { className: 'week' },
    el('h2', {}, label, el('span', { className: label ? 'muted' : '', textContent: `${shortDay(monday)} – ${shortDay(days[6])}` })),
    el('table', {}, el('thead', {}, head), el('tbody', {}, ...rows)));

  const hit = n => words.every(w => `${n.name} ${n.text}`.toLowerCase().includes(w));
  const noted = mine.map(e => [routineDay(e), (e.notes || []).filter(hit)]).filter(([, notes]) => notes.length).reverse();
  if (noted.length) {
    const details = el('details', { open: words.length > 0 || (openWeeks.get(monday) ?? monday === thisWeek) },
      el('summary', { textContent: `메모 ${noted.reduce((sum, [, notes]) => sum + notes.length, 0)}개` }),
      ...noted.map(([d, notes]) => el('div', { className: 'noted' },
        el('h3', { textContent: `${shortDay(d)} ${DAYS[weekday(d)]}` }),
        el('ul', { className: 'notes' }, ...notes.map(n => el('li', {}, el('b', { textContent: n.name }), el('time', { textContent: n.time }), el('div', { className: 'note-text' }, ...blocks(n.text))))))));
    details.firstChild.onclick = () => openWeeks.set(monday, !details.open);
    section.append(details);
  }
  return section;
}

function renderWeeks(all, found, words) {
  const weeks = new Set(found.map(e => weekOf(routineDay(e))));
  if (!words.length && routines().length) weeks.add(weekOf(today()));
  const sorted = [...weeks].sort().reverse();
  $('list').replaceChildren(...sorted.slice(0, limit).map(w => weekSection(w, all, words)));
  $('empty').hidden = sorted.length > 0;
  $('empty').textContent = words.length ? '찾는 기록이 없어요.' : '위에 루틴을 추가하면 여기에 한 주씩 쌓여요.';
  $('more').hidden = sorted.length <= limit;
}

function item(entry, waiting) {
  const k = kindOf(entry);
  const li = el('li');
  if (session.edit?.id === entry.id) { li.append(editor(entry)); return li; }
  const meta = el('div', { className: 'meta' });
  // 하루기록 탭에는 하루기록만 있으니 종류 이름을 붙이지 않는다
  if (k !== 'photo') meta.append(el('span', { className: 'kinds' }, ...kindsOf(entry).map(x => el('span', { className: `kind ${x}`, textContent: KINDS[x].label }))));
  // 지난 날짜로 남긴 기록은 시각이 의미가 없다
  if (!entry.written) meta.append(el('time', { dateTime: entry.created, textContent: entry.created.slice(11, 16) }));
  meta.append(el('span', { className: 'gap' }));
  if (waiting) meta.append(el('span', { textContent: '저장 대기' }));
  if (tabOf(k) === 'memo') {
    meta.append(el('button', { type: 'button', textContent: entry.archived ? '꺼내기' : '보관', onclick: () => {
      change({ type: 'put', month: monthOf(entry), entry: { ...entry, archived: entry.archived ? undefined : true } })
        .catch(() => status('이 기기에 저장하지 못했어요.', true));
    } }));
  }
  meta.append(
    el('button', { type: 'button', textContent: '수정', onclick: () => {
      if (!startEdit(entry.id, { text: entry.text })) return;
      const area = document.querySelector('.editor textarea');
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    } }),
    el('button', { type: 'button', textContent: '삭제', onclick: () => {
      if (confirm('이 기록을 지울까요?')) {
        change({ type: 'del', month: monthOf(entry), id: entry.id, ...(entry.photo && { photo: entry.photo }) }).catch(() => status('지우지 못했어요.', true));
      }
    } }));
  li.append(meta);
  if (entry.photo) li.append(photo(entry));
  if (entry.text) li.append(body(entry.text));
  return li;
}

function render(force = false) {
  if (!session) return;
  const all = entries();
  renderRoutines(all, force);
  if (kind === 'control') drawNoteFilters();
  const writing = kind === 'post' && post;
  $('find').hidden = $('list').hidden = Boolean(writing);
  if (kind === 'post' || kind === 'routine') $('fold-all').hidden = true;
  if (writing) { $('archive').hidden = $('empty').hidden = $('more').hidden = true; refreshPost(); return; }
  // 고치는 중에 동기화가 끝나도 입력창을 새로 그리지 않는다
  if (!force && document.querySelector('.editor')) return;

  if (session.edit && !all.some(e => e.id === session.edit.id)) session.edit = null;

  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  // 보관한 메모는 아카이브에서만 보인다
  const tab = all.filter(e => tabOf(kindOf(e)) === tabOf(kind)), memo = tabOf(kind) === 'memo';
  const inTab = memo ? tab.filter(e => Boolean(e.archived) === inArchive) : tab;
  $('archive').hidden = !memo;
  if (inArchive && $('list').previousElementSibling !== $('archive')) $('list').before($('archive'));
  if (!inArchive && $('more').nextElementSibling !== $('archive')) $('more').after($('archive'));
  $('archive').textContent = inArchive ? '아카이브 보는 중 · 메모로 돌아가기' : `아카이브 ${tab.filter(e => e.archived).length}개`;
  const found = inTab.filter(e => {
    const text = [e.text, e.title, e.sub, ...(e.done || []), ...(e.notes || []).flatMap(n => [n.name, n.text]), ...(kind === 'control' ? noteWords(e) : [])].join(' ').toLowerCase();
    return (!filters.length || kindsOf(e).some(k => filters.includes(k))) && (kind !== 'control' || noteMatches(e)) && words.every(w => text.includes(w) || text.replaceAll('*', '').includes(w));
  });

  if (kind === 'routine') { renderWeeks(inTab, found, words); return; }

  const waiting = new Set(session.queue.map(q => q.op.entry?.id || q.op.id));
  $('more').hidden = found.length <= limit;
  $('empty').hidden = found.length > 0;
  if (kind === 'post') {
    // 초안이 맨 위, 그다음은 블로그와 같은 날짜 순서
    const sorted = found.sort(byPost), numbers = postNumbers();
    $('list').replaceChildren(el('ul', {}, ...sorted.slice(0, limit).map(e => postItem(e, numbers.get(e.id)))));
    $('empty').textContent = inTab.length ? '찾는 글이 없어요.' : '아직 쓴 글이 없어요. 초안은 나만 볼 수 있고, 발행해야 블로그에 올라가요.';
    return;
  }
  const days = new Map(), counts = new Map(), unit = memo ? '메모' : kind === 'control' ? '노트' : '기록';
  for (const e of found) counts.set(e.created.slice(0, 10), (counts.get(e.created.slice(0, 10)) || 0) + 1);
  for (const e of found.slice(0, limit)) {
    const day = e.created.slice(0, 10);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  }
  // 찾거나 모아 볼 때는 따로 기억해서, 닫아 두었어도 찾은 기록이 보인다
  const finding = words.length > 0 || filters.length > 0 || (kind === 'control' && Boolean(noteFilter.area || noteFilter.state));
  const tabKey = memo && inArchive ? 'archive' : tabOf(kind), key = finding ? JSON.stringify([tabKey, words, filters, noteFilter]) : tabKey;
  $('list').replaceChildren(...[...days].map(([day, list]) => {
    // 고치는 기록이 있는 날은 접지 않는다
    const open = (!openDays.has(key) || openDays.get(key) === day) || list.some(e => e.id === session.edit?.id);
    const toggle = event => {
      const top = event.currentTarget.getBoundingClientRect().top;
      openDays.set(key, open ? null : day);
      render(true);
      // 위쪽 날이 접혀도 누른 날짜가 손가락 밑에 그대로 있게 한다
      const head = document.querySelector(`#list [data-day="${day}"] .day-head`);
      if (!head) return;
      scrollBy(0, head.getBoundingClientRect().top - top);
      head.focus({ preventScroll: true });
    };
    const section = el('section', {}, dayHead(day, `${unit} ${counts.get(day)}개`, open, toggle));
    section.dataset.day = day;
    if (open) section.append(el('ul', {}, ...list.map(e => (kind === 'control' ? controlItem(e, waiting.has(e.id), words.length > 0) : item(e, waiting.has(e.id))))));
    return section;
  }));
  document.querySelectorAll('.editor textarea').forEach(fit);

  const anyOpen = Boolean(document.querySelector('#list .day-head[aria-expanded="true"]'));
  $('fold-all').hidden = !days.size;
  $('fold-all').textContent = anyOpen ? '모두 접기' : '모두 펴기';
  $('fold-all').onclick = () => {
    if (anyOpen) openDays.set(key, null);
    else openDays.delete(key);
    render(true);
  };

  $('empty').textContent = inTab.length ? '찾는 기록이 없어요.' : memo && inArchive ? '아직 보관한 메모가 없어요. 메모의 보관 버튼을 누르면 여기로 옮겨져요.' : '아직 기록이 없어요. 위에 첫 기록을 적어 보세요.';
}

/* ---------- 앱이 가려지거나 돌아올 때 ---------- */

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveDraft().catch(() => {}); savePost(); }
  else { rollDay(); sync(); checkUpdate(); }
});
window.addEventListener('online', sync);

// 앱을 계속 켜 두면 예전 코드가 남는다. 새 버전이 나왔으면 알려준다
const versionIn = text => text.match(/app\.js\?v=(\d+)/)?.[1];
async function checkUpdate() {
  try {
    const res = await fetch('./', { cache: 'no-store' });
    const live = res.ok && versionIn(await res.text());
    if (live && Number(live) > Number(versionIn(import.meta.url))) $('update').hidden = false;
  } catch { /* 인터넷이 없으면 다음에 본다 */ }
}
setInterval(() => { if (!document.hidden) checkUpdate(); }, 10 * 60 * 1000);
// 저장하지 못한 기록이 있으면 1분마다 다시 보낸다. 토큰을 바꿔야 할 때는 기다린다
setInterval(() => {
  if (document.hidden || !session) return;
  rollDay();
  if (session.queue.length && $('renew').hidden) sync();
}, 60 * 1000);
$('update').onclick = async () => {
  await Promise.all([saveDraft().catch(() => {}), savePost()]);
  location.reload();
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
start();
