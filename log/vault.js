// 이 기기에 남는 것(토큰, 사본, 보낼 기록, 쓰던 글)은 IndexedDB에 둔다.
// 키도 같은 곳에 있어 앱을 열면 바로 풀린다. 이 기기를 쓰는 사람을 막아 주지는 못한다.

const ROUNDS = 600000; // 비밀번호를 쓰던 때의 값. 그때 연결한 기기를 옮길 때만 쓴다

const opened = new Promise((resolve, reject) => {
  const req = indexedDB.open('rangchoi-log', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('kv');
    req.result.createObjectStore('queue', { autoIncrement: true });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function run(stores, mode, fn) {
  const tx = (await opened).transaction(stores, mode);
  const req = fn(tx);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const kvGet = key => run('kv', 'readonly', tx => tx.objectStore('kv').get(key));
const kvSet = (key, value) => run('kv', 'readwrite', tx => tx.objectStore('kv').put(value, key));
export const kvDelete = key => run('kv', 'readwrite', tx => { tx.objectStore('kv').delete(key); });
export const queueCount = () => run('queue', 'readonly', tx => tx.objectStore('queue').count());
export const queueRemove = keys => run('queue', 'readwrite', tx => { for (const k of keys) tx.objectStore('queue').delete(k); });
export const wipe = () => run(['kv', 'queue'], 'readwrite', tx => { tx.objectStore('kv').clear(); tx.objectStore('queue').clear(); });

async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROUNDS }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

class Vault {
  constructor(key) { this.key = key; }
  async seal(value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, new TextEncoder().encode(JSON.stringify(value))) };
  }
  async unseal({ iv, data }) {
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, data)));
  }
  async get(name) { const v = await kvGet(name); return v && this.unseal(v); }
  async set(name, value) { await kvSet(name, await this.seal(value)); }
  async enqueue(op) {
    const sealed = await this.seal(op);
    return run('queue', 'readwrite', tx => tx.objectStore('queue').add(sealed));
  }
  async queue() {
    let keys;
    const values = await run('queue', 'readonly', tx => {
      const s = tx.objectStore('queue');
      keys = s.getAllKeys();
      return s.getAll();
    });
    return Promise.all(values.map(async (v, i) => ({ key: keys.result[i], op: await this.unseal(v) })));
  }
}

export async function createVault(token) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const vault = new Vault(key);
  const sealed = await vault.seal(token);
  await run('kv', 'readwrite', tx => {
    tx.objectStore('kv').put(key, 'key');
    tx.objectStore('kv').put(sealed, 'token');
  });
  return vault;
}

// 연결된 적이 없으면 null
export async function openVault() {
  const key = await kvGet('key');
  if (!key) return null;
  const vault = new Vault(key);
  return { vault, token: await vault.get('token') };
}

// 비밀번호로 잠겨 있던 기기를 한 번만 풀어 준다. 틀리면 OperationError가 난다
export async function migrateVault(password) {
  const key = await deriveKey(password, await kvGet('salt'));
  const vault = new Vault(key);
  const token = await vault.get('token');
  await run('kv', 'readwrite', tx => {
    tx.objectStore('kv').put(key, 'key');
    tx.objectStore('kv').delete('salt');
  });
  return { vault, token };
}
