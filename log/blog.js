// 앱에서 쓴 글을 블로그 모양의 HTML로 바꾸고, 공개 저장소에 한 번에 올린다.
// 이 앱으로 올린 글에는 log-id를 남긴다. 그 표시가 없는 예전 글은 고치거나 지우지 않는다.
import { GitHubStore, decodeText } from './store.js?v=44';

export const BLOG = 'rangchoi/rangchoi.github.io';
export const SITE = 'https://rangchoi.github.io';
const HOME = 'index.html', LIST = 'writing/index.html';
const HOME_MAX = 10;
const CATS = { work: '일', life: '삶' };

const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/* ---------- 본문 ---------- */

// 화살표를 기호로 바꾼다. -->나 <=>처럼 다른 뜻으로 친 것은 그대로 둔다
export const ARROWS = { '->': '→', '=>': '⇒', '<->': '↔' };
export const arrows = text => text.replace(/(^|[^-=<])(<->|->|=>)/g, (_, before, arrow) => before + ARROWS[arrow]);

// [글](주소), [낱말](? 용어: 설명), `코드`, 주소, ==형광펜==, ***둘 다***, **굵게**, *기울임*
const INLINE = /\[([^\]\n]+)\]\((https?:\/\/[^\s<>"()]+(?:\([^\s<>"()]*\)[^\s<>"()]*)*|\/(?!\/)[^\s<>"()]*)\)|(https?:\/\/[^\s<>"]+)|==([^\s=](?:.*?\S)??)==|\*\*\*([^\s*](?:.*?\S)??)\*\*\*|\*\*([^\s*](?:.*?\S)??)\*\*|\*([^\s*](?:[^*\n]*[^\s*])?)\*|`([^`\n]+)`|\[([^\]\n]+)\]\(\? *([^:()\n]+): *([^()\n]+)\)/g;
const PLAIN = { link: (_, label) => label, tag: (_, inner) => inner, text: arrows, url: s => s, term: word => word };
const HTML = {
  link: (url, label) => `<a href="${esc(url)}"${url.startsWith('/') ? '' : ' target="_blank" rel="noopener"'}>${label}</a>`,
  tag: (name, inner) => `<${name}>${inner}</${name}>`,
  text: s => esc(arrows(s)),
  url: esc,
  // 마우스를 올리거나 누르면 설명이 나온다
  term: (word, name, about) => `<span class="term" tabindex="0">${word}<span class="tip" role="note"><b>${name}</b>${about}</span></span>`,
};
function inline(text, out = HTML) {
  let html = '', at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [all, label, url, bare, marked, both, bold, italic, code, word, name, about] = m;
    if (italic && /[0-9a-z*]/i.test(text[m.index - 1] || '')) continue;
    html += out.text(text.slice(at, m.index));
    if (url) html += out.link(url, out.text(label));
    else if (bare) html += out.link(bare, out.url(bare));
    else if (marked) html += out.tag('mark', inline(marked, out));
    else if (both) html += out.tag('strong', out.tag('em', inline(both, out)));
    else if (bold) html += out.tag('strong', inline(bold, out));
    else if (code) html += out.tag('code', out.url(code));
    else if (word) html += out.term(out.text(word), out.text(name), out.text(about));
    else html += out.tag('em', inline(italic, out));
    at = m.index + all.length;
  }
  return html + out.text(text.slice(at));
}

const IMAGE = /^!\[([^\]\n]*)\]\((photos\/\d{4}\/[\w-]+\.jpg)\)$/;
// 블로그에 이미 있는 그림: ![설명](/images/… 가로x세로 "캡션"). 잇달아 쓰면 나란히 놓는다
const FIGURE = /^!\[([^\]\n]*)\]\((\/images\/[\w./-]+) (\d+)x(\d+)(?: "([^\n]*)")?\)$/;
const FENCE = /^```$/; // ``` 줄 사이는 코드 칸
const ITEM = /^( *)[-•] +(?=\S)/;
// [요약]으로 시작하면 빈 줄이 나올 때까지 TL;DR 박스에 담는다
const BOX = /^\[요약\](?!\() */;
export const photosIn = text => [...new Set(text.split('\n').flatMap(line => IMAGE.exec(line.trim())?.[2] || []))];

// 빈 줄이 문단을 나누고, 한 번만 바꾼 줄은 줄바꿈으로 둔다
function blocksOf(text) {
  const out = [];
  let last = null;
  const add = (type, line) => {
    if (last?.type === type) last.lines.push(line);
    else out.push(last = { type, lines: [line] });
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (last?.type === 'code') {
      if (FENCE.test(line)) last = null;
      else last.lines.push(raw);
    } else if (!line) last = null;
    else if (FENCE.test(line)) out.push(last = { type: 'code', lines: [] });
    else if (FIGURE.test(line)) add('figure', line);
    else if (IMAGE.test(line)) { out.push({ type: 'image', lines: [line] }); last = null; }
    else if (/^#{2,3} +\S/.test(line)) { out.push({ type: line.startsWith('###') ? 'h3' : 'h2', lines: [line.replace(/^#+ +/, '')] }); last = null; }
    else if (BOX.test(line)) out.push(last = { type: 'box', lines: [line.replace(BOX, '')] });
    else if (last?.type === 'box') last.lines.push(raw);
    else if (/^>/.test(line)) add('quote', line.replace(/^> ?/, ''));
    else if (ITEM.test(raw)) add('list', raw);
    else add('p', line);
  }
  return out;
}

function listHtml(lines) {
  const root = { depth: -1, items: [] }, stack = [root];
  for (const line of lines) {
    const m = ITEM.exec(line), depth = Math.min(2, Math.floor(m[1].length / 2));
    while (stack.at(-1).depth >= depth) stack.pop();
    const item = { depth, html: inline(line.slice(m[0].length).trim()), items: [] };
    stack.at(-1).items.push(item);
    stack.push(item);
  }
  const draw = items => `<ul>${items.map(i => `<li>${i.html}${i.items.length ? draw(i.items) : ''}</li>`).join('')}</ul>`;
  return draw(root.items);
}

// images: 사진 경로 → { src, width }
export function bodyHtml(text, images = new Map()) {
  return blocksOf(text).map(({ type, lines }) => {
    if (type === 'image') {
      const [, caption, path] = IMAGE.exec(lines[0]), image = images.get(path);
      if (!image) return '';
      const width = image.width ? ` width="${Number(image.width)}"` : '';
      return `<p><img src="${esc(image.src)}" alt="${esc(caption)}"${width} loading="lazy"></p>${caption ? `\n          <p class="small muted">${inline(caption)}</p>` : ''}`;
    }
    if (type === 'figure') {
      const all = lines.map(line => {
        const [, alt, src, width, height, caption] = FIGURE.exec(line);
        return `<figure><img src="${src}" alt="${esc(alt)}" width="${width}" height="${height}" loading="lazy">${caption ? `<figcaption>${inline(caption)}</figcaption>` : ''}</figure>`;
      }).join('');
      return lines.length > 1 ? `<div class="fig-row">${all}</div>` : all;
    }
    // 코드에서 #으로 시작하는 줄은 설명이라 흐리게 보인다
    if (type === 'code') return `<pre><code>${lines.map(line => esc(line).replace(/^(\s*)(#.*)$/, '$1<span class="c">$2</span>')).join('\n')}</code></pre>`;
    if (type === 'list') return listHtml(lines);
    if (type === 'box') {
      const inner = bodyHtml(lines.join('\n')).trim();
      return inner && `<aside class="tldr" aria-label="요약"><p class="tldr-title">TL;DR</p>${inner.replace(/\n\s*/g, '')}</aside>`;
    }
    const html = lines.map(line => inline(line)).join('<br>');
    if (type !== 'quote') return `<${type}>${html}</${type}>`;
    // 인용문 안에서 > 만 있는 줄은 문단을 나눈다
    const parts = html.split(/(?:<br>)*<br><br>(?:<br>)*/).filter(Boolean);
    return `<blockquote>${parts.length > 1 ? parts.map(part => `<p>${part}</p>`).join('') : html}</blockquote>`;
  }).filter(Boolean).map(html => `          ${html}`).join('\n');
}

// 검색과 공유에 보이는 한 줄. 형광펜을 칠한 문장(한두 단어 말고)이 있으면 그것, 없으면 첫 문단
function summary(text) {
  const marked = [...text.matchAll(/==([^\s=](?:.*?\S)??)==/g)].map(m => m[1]).find(line => line.length >= 15);
  const first = blocksOf(text).find(b => b.type === 'p')?.lines.join(' ') || '';
  const line = inline(marked || first, PLAIN).replace(/\s+/g, ' ').trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

// 옮겨 온 글에는 직접 써둔 소개(desc)가 있다
const aboutOf = post => post.desc || summary(post.text) || post.sub || post.title;

/* ---------- 글 한 편 ---------- */

// 머리말, 꼬리말, 스타일 주소는 지금 블로그 첫 화면에서 그대로 가져온다
function shellOf(home) {
  const pick = re => {
    const found = re.exec(home)?.[0];
    if (!found) throw new Error('블로그 첫 화면의 구조가 달라져서 글을 만들지 못했어요.');
    return found;
  };
  return {
    css: pick(/<link rel="stylesheet" href="\/style\.css[^>]*>/),
    count: /<script data-goatcounter[^>]*><\/script>/.exec(home)?.[0] || '',
    header: pick(/<header class="site-header">[^]*?<\/header>/),
    footer: pick(/<footer class="site-footer">[^]*?<\/footer>/),
  };
}

export function pageHtml(post, { home, date, path = '', images, preview = false }) {
  const shell = shellOf(home), title = esc(post.title), text = esc(aboutOf(post));
  // wide: 공유할 때의 제목에 부제까지 넣는다. 앱을 만들기 전에 올린 글에 있다
  const full = post.wide && post.sub ? `${title}: ${esc(post.sub)}` : title;
  const [y, m, d] = date.split('-').map(Number), content = bodyHtml(post.text, images);
  const script = !preview && /<figure>|class="term"/.test(content) ? '  <script src="/post.js"></script>\n' : '';
  const share = `  <meta name="log-id" content="${esc(post.id)}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="랑초이">
  <meta property="og:title" content="${full}">
  <meta property="og:description" content="${text}">
  <meta property="og:url" content="${SITE}/${esc(path)}">
  <meta property="og:image" content="${SITE}/og-image.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
`;
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${full} · 랑초이</title>
  <meta name="description" content="${text}">
${preview ? '' : share}  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  ${shell.css}
${preview || !shell.count ? '' : `  ${shell.count}\n`}</head>
<body>
  <div class="wrap">
    ${shell.header}

    <main>
      <article>
        <div class="post-meta"><span class="tag ${post.cat}">${CATS[post.cat]}</span><time datetime="${date}">${y}년 ${m}월 ${d}일</time></div>
        <h1>${title}</h1>
${post.sub ? `        <p class="subtitle">${esc(post.sub)}</p>\n` : ''}        <div class="post-body">
${content}
        </div>
      </article>
      <nav class="post-nav"><a href="/writing/">← 전체 글 보기</a></nav>
    </main>

    ${shell.footer}
  </div>
${script}</body>
</html>
`;
}

/* ---------- 글 목록 ---------- */

const LINE = /^ *<li\b.*<\/li>$/;
const has = (line, path) => LINE.test(line) && line.includes(`href="/${path}"`);
const card = (post, path) => `<span class="tag ${post.cat}">${CATS[post.cat]}</span><a class="title" href="/${path}">${esc(post.title)}${post.sub ? `<span class="sub">${esc(post.sub)}</span>` : ''}</a></li>`;

// 날짜가 그대로면 그 자리에서 바꾸고, 새 글이거나 날짜가 바뀌었으면 날짜 순서에 맞게 넣는다. post가 없으면 뺀다
const dayIn = line => /<span class="date">([\d.]+)</.exec(line)?.[1] || '';
function place(lines, top, line) {
  let at = top + 1;
  while (LINE.test(lines[at] || '') && dayIn(lines[at]) > dayIn(line)) at++;
  lines.splice(at, 0, line);
}

export function editHome(html, path, post, date) {
  const lines = html.split('\n'), at = lines.findIndex(line => has(line, path));
  const line = post && `        <li><span class="date">${date.replaceAll('-', '.')}</span>${card(post, path)}`;
  if (at >= 0 && line && dayIn(lines[at]) === dayIn(line)) { lines[at] = line; return lines.join('\n'); }
  if (at >= 0) lines.splice(at, 1);
  if (line) {
    const top = lines.findIndex(l => l.trim() === '<ul class="post-list">');
    if (top < 0) throw new Error('블로그 첫 화면의 글 목록을 찾지 못했어요.');
    place(lines, top, line);
    const items = lines.flatMap((l, i) => (i > top && LINE.test(l) ? [i] : []));
    for (const i of items.slice(HOME_MAX).reverse()) lines.splice(i, 1);
  }
  return lines.join('\n');
}

export function editList(html, path, post, date) {
  const lines = html.split('\n'), at = lines.findIndex(line => has(line, path));
  const line = post && `        <li data-cat="${post.cat}"><span class="date">${date.slice(5).replace('-', '.')}</span>${card(post, path)}`;
  const yearOf = l => /<h2 class="year">(\d{4})</.exec(l)?.[1], year = date?.slice(0, 4);
  if (at >= 0) {
    const now = yearOf(lines.slice(0, at).findLast(yearOf) || '');
    if (line && now === year && dayIn(lines[at]) === dayIn(line)) { lines[at] = line; return lines.join('\n'); }
    lines.splice(at, 1);
  }
  if (line) {
    if (!lines.some(yearOf)) throw new Error('블로그의 전체 글 목록을 찾지 못했어요.');
    let head = lines.findIndex(l => yearOf(l) === year);
    if (head < 0) {
      // 그해의 첫 글이면 연도 제목부터 만든다. 새해가 위로 온다
      head = lines.findIndex(l => yearOf(l) < year);
      const block = [`      <h2 class="year">${year}</h2>`, '      <ul class="post-list">', '      </ul>'];
      if (head >= 0) lines.splice(head, 0, ...block, '');
      else {
        const end = lines.findLastIndex(l => l.trim() === '</ul>');
        lines.splice(end + 1, 0, '', ...block);
        head = end + 2;
      }
    }
    if (lines[head + 1]?.trim() !== '<ul class="post-list">') throw new Error('블로그의 전체 글 목록을 찾지 못했어요.');
    place(lines, head + 1, line);
  }
  // 글이 하나도 남지 않은 해는 제목도 뺀다
  const empty = lines.findIndex((l, i) => yearOf(l) && lines[i + 1]?.trim() === '<ul class="post-list">' && lines[i + 2]?.trim() === '</ul>');
  if (empty >= 0 && lines.filter(yearOf).length > 1) {
    if (!lines[empty + 3]?.trim()) lines.splice(empty, 4);
    else lines.splice(empty - 1, 4);
  }
  return lines.join('\n');
}

/* ---------- 올리기 ---------- */

const mine = (html, id) => html.includes(`<meta name="log-id" content="${esc(id)}">`);
const folderOf = path => `images/${path.slice('posts/'.length, -'.html'.length)}/`;

export class Blog extends GitHubStore {
  constructor(token) { super({ token, repo: BLOG }); }

  async text(sha) { return decodeText((await this.request(`/git/blobs/${sha}`)).content); }

  // 글, 목록, 사진을 커밋 하나로 묶는다. 중간에 끊기면 아무것도 바뀌지 않는다
  async commitFiles(message, build) {
    for (let attempt = 0; ; attempt++) {
      const head = (await this.request(`/git/ref/heads/${this.branch}`)).object.sha;
      const base = (await this.request(`/git/commits/${head}`)).tree.sha;
      const tree = await this.request(`/git/trees/${base}?recursive=1`);
      if (tree.truncated) throw new Error('블로그 파일이 너무 많아 다 읽지 못했어요.');
      const files = new Map(tree.tree.filter(f => f.type === 'blob').map(f => [f.path, f.sha]));
      const changes = await build(files);
      if (!changes.length) return;
      const next = await this.request('/git/trees', { method: 'POST', body: { base_tree: base, tree: changes.map(c => ({ mode: '100644', type: 'blob', ...c })) } });
      if (next.sha === base) return;
      const who = { name: 'rangchoi', email: 'rangchoi@users.noreply.github.com' };
      const commit = await this.request('/git/commits', { method: 'POST', body: { message, tree: next.sha, parents: [head], author: who } });
      try {
        await this.request(`/git/refs/heads/${this.branch}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
        return;
      } catch (e) {
        // 그사이 블로그가 바뀌었으면 최신 내용에서 다시 만든다
        if ((e.status !== 409 && e.status !== 422) || attempt >= 4) throw e;
        await new Promise(r => setTimeout(r, 300 * 2 ** attempt));
      }
    }
  }

  // photos: 사진 경로 → { data, width }
  async publish(post, { path, date, photos }) {
    const folder = folderOf(path), uploaded = new Map();
    const images = new Map([...photos].map(([p, photo]) => [p, { src: `/${folder}${p.split('/').at(-1)}`, width: photo.width }]));
    await this.commitFiles(`${post.live ? '글 수정' : '새 글'}: ${post.title}`, async files => {
      if (files.has(path) && !mine(await this.text(files.get(path)), post.id)) throw new Error('같은 주소의 글이 이미 있어요. 주소 이름을 바꿔 주세요.');
      const [home, list] = await Promise.all([HOME, LIST].map(f => this.text(files.get(f))));
      const changes = [
        { path, content: pageHtml(post, { home, date, path, images }) },
        { path: HOME, content: editHome(home, path, post, date) },
        { path: LIST, content: editList(list, path, post, date) },
      ];
      const keep = new Set();
      for (const [p, photo] of photos) {
        const to = images.get(p).src.slice(1);
        keep.add(to);
        if (files.has(to)) continue;
        if (!uploaded.has(p)) uploaded.set(p, (await this.request('/git/blobs', { method: 'POST', body: { content: photo.data, encoding: 'base64' } })).sha);
        changes.push({ path: to, sha: uploaded.get(p) });
      }
      for (const f of files.keys()) if (f.startsWith(folder) && !keep.has(f)) changes.push({ path: f, sha: null });
      return changes;
    });
  }

  async takeDown(post) {
    const { path } = post.live, folder = folderOf(path);
    await this.commitFiles(`글 내리기: ${post.title}`, async files => {
      if (!files.has(path)) return [];
      if (!mine(await this.text(files.get(path)), post.id)) throw new Error('이 앱으로 올린 글이 아니라서 내리지 않았어요.');
      const [home, list] = await Promise.all([HOME, LIST].map(f => this.text(files.get(f))));
      return [
        { path, sha: null },
        { path: HOME, content: editHome(home, path) },
        { path: LIST, content: editList(list, path) },
        ...[...files.keys()].filter(f => f.startsWith(folder)).map(f => ({ path: f, sha: null })),
      ];
    });
  }
}
