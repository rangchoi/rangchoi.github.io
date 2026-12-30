// 기록을 비공개 GitHub 저장소의 entries/YYYY-MM.json 파일로 읽고 쓴다.

export class ApiError extends Error {
  constructor(status, message, rateLimited = false) {
    super(message);
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

const PATH = /^entries\/(\d{4}-\d{2})\.json$/;
const wait = ms => new Promise(r => setTimeout(r, ms));

export const monthOf = entry => entry.created.slice(0, 7);

export function encodeText(text) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export function decodeText(base64) {
  return new TextDecoder().decode(Uint8Array.from(atob(base64.replace(/\s/g, '')), c => c.charCodeAt(0)));
}

// 같은 작업을 두 번 적용해도 결과가 같다. 응답을 못 받아 다시 보내도 중복되지 않는다.
export function applyOps(entries, ops) {
  const byId = new Map(entries.map(e => [e.id, e]));
  for (const op of ops) {
    if (op.type === 'put') byId.set(op.entry.id, op.entry);
    else byId.delete(op.id);
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.created) - Date.parse(b.created) || (a.id < b.id ? -1 : 1));
}

function parseFile(text) {
  const data = JSON.parse(text);
  // 모르는 형식이면 덮어쓰지 않도록 여기서 멈춘다
  if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('기록 파일 형식을 읽을 수 없어요.');
  return data.entries;
}

export class GitHubStore {
  constructor({ token, repo, api = 'https://api.github.com', branch = 'main' }) {
    Object.assign(this, { token, repo, api, branch });
  }

  async request(path, { method = 'GET', body } = {}) {
    const res = await fetch(`${this.api}/repos/${this.repo}${path}`, {
      method,
      cache: 'no-store', // GitHub 응답은 60초 캐시되므로 항상 새로 받는다
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const limited = res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));
      throw new ApiError(res.status, data.message || `HTTP ${res.status}`, limited);
    }
    return res.json();
  }

  info() { return this.request(''); }

  // 월 → 파일 sha
  async list() {
    const tree = await this.request(`/git/trees/${this.branch}?recursive=1`);
    if (tree.truncated) throw new Error('기록 목록이 너무 커서 다 읽지 못했어요.');
    return new Map(tree.tree.flatMap(f => { const m = PATH.exec(f.path); return m ? [[m[1], f.sha]] : []; }));
  }

  async read(sha) {
    return parseFile(decodeText((await this.request(`/git/blobs/${sha}`)).content));
  }

  async commit(month, ops) {
    const path = `/contents/entries/${month}.json`;
    for (let attempt = 0; ; attempt++) {
      let sha, before = [];
      try {
        const file = await this.request(`${path}?ref=${this.branch}`);
        sha = file.sha;
        // 1MB가 넘는 파일은 내용이 비어서 온다
        before = file.encoding === 'base64' ? parseFile(decodeText(file.content)) : await this.read(sha);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      const entries = applyOps(before, ops);
      if (JSON.stringify(entries) === JSON.stringify(before)) return { sha, entries };
      try {
        const res = await this.request(path, {
          method: 'PUT',
          body: {
            message: `기록 ${month}`,
            branch: this.branch,
            content: encodeText(JSON.stringify({ version: 1, entries }, null, 1) + '\n'),
            ...(sha && { sha }),
          },
        });
        return { sha: res.content.sha, entries };
      } catch (e) {
        // 다른 기기가 먼저 저장했으면 최신 내용을 다시 읽어 합친다
        if ((e.status !== 409 && e.status !== 422) || attempt >= 5) throw e;
        await wait(200 * 2 ** attempt + Math.random() * 200);
      }
    }
  }
}
