// 글과 비슷한 메모를 찾는다. 이 기기 안에서 낱말만 견주고, 어디에도 보내지 않는다.

// 낱말 끝에 붙는 조사와 어미. 긴 것부터 떼어 '기록하는'과 '기록을'을 같은 낱말로 본다
const ENDINGS = ('에서는 으로는 에게는 이라는 이라고 이라도 까지는 부터는 이었다 하면서 하려고 하도록 했지만 하지만 하는데 했는데 해야지 해야 했던 했다 했고 했어 한다 하다 하는 하고 하게 하지 하면 하며 해서 하기 하자 '
  + '되는 되고 되지 되면 됐다 된다 되어 돼서 되기 스러운 스럽게 스럽다 이다 이고 이며 이나 이란 처럼 보다 까지 부터 에서 에게 한테 으로 라는 라고 라도 마다 조차 밖에 들이 들은 들을 들의 들도 '
  + '은 는 이 가 을 를 에 의 로 와 과 도 만 들 한 할 해 함 된 될 인').split(' ').sort((a, b) => b.length - a.length);
// 어느 글에나 나와서 관련이 있다고 보기 어려운 낱말
const COMMON = new Set(('그리고 그러나 그런데 그래서 그러면 그러니 그렇게 그렇지 그런 그럼 그냥 그것 그거 이것 이거 이런 이렇게 저런 어떤 어떻게 무엇 무슨 '
  + '나는 내가 나의 나를 나도 나에게 우리 너무 정말 진짜 아주 매우 조금 많이 많은 모든 모두 다시 계속 항상 아직 이제 지금 오늘 어제 내일 요즘 이번 다음 먼저 바로 '
  + '있다 있는 있고 있어 있었 있을 있던 있으 있지 없다 없는 없고 없이 없어 없을 같다 같은 같이 같아 같고 않다 않는 않고 않은 않게 않을 않아 아니 아닌 아니라 '
  + '하다 하는 하고 해서 했다 된다 되는 때문 위해 위한 통해 대한 대해 정도 경우 자체 이상 하나 가지 여러 다른 사실 생각 사람 느낌 순간 마음 시간 하루 '
  + '싶다 싶은 싶어 좋다 좋은 좋아 좋겠 보다 보면 보고 봐야 보니 되어 만약 혹은 또는 근데 약간 뭔가 이미 역시 물론 the and for with that this '
  + '일을 일에 일이 일은 일도 것이 것을 것은 것도 것들 그때 이때 하던 안에 선에 이야기 자신 스스로 하나하나 벌써 필요 열심히 쉽게 앞으로 고르 원하 안에서 선에서 좋겠다').split(' ').concat(ENDINGS));

function stem(word) {
  for (const end of ENDINGS) if (word.length - end.length >= 2 && word.endsWith(end)) return word.slice(0, -end.length);
  return word;
}

export function wordsOf(text) {
  const plain = text.replace(/https?:\/\/\S+|\]\(photos\/[^)]*\)/g, ' ').toLowerCase();
  const out = new Map();
  for (const word of plain.match(/[가-힣]{2,}|[a-z][a-z0-9]+/g) || []) {
    const s = stem(word);
    if (COMMON.has(word) || COMMON.has(s)) continue;
    out.set(s, (out.get(s) || 0) + 1);
  }
  return out;
}

// memos: [{ id, text }] → 비슷한 순서로 [{ id, words }]. words는 둘 다에 나온 낱말
export function related(title, text, memos, max = 5) {
  const head = wordsOf(title), post = wordsOf(`${title}\n${text}`);
  const docs = memos.map(m => ({ id: m.id, words: wordsOf(m.text) }));
  const seen = new Map();
  for (const { words } of docs) for (const w of words.keys()) seen.set(w, (seen.get(w) || 0) + 1);
  // 여러 메모에 흔한 낱말일수록 덜 친다
  const rare = w => Math.log(1 + docs.length / seen.get(w)) / Math.log(1 + docs.length);

  return docs.map(({ id, words }) => {
    const shared = [...words.keys()].filter(w => post.has(w));
    const weight = w => rare(w) * (1 + Math.log(post.get(w))) * (head.has(w) ? 2 : 1);
    shared.sort((a, b) => weight(b) - weight(a));
    // 긴 메모가 낱말이 많다는 이유만으로 앞서지 않게 한다
    const score = shared.reduce((sum, w) => sum + weight(w), 0) / Math.sqrt(4 + words.size);
    // 낱말 하나만 겹칠 때는 글의 제목에 있거나 세 번 넘게 나온 낱말이어야 한다
    const strong = shared.length >= 2 || shared.some(w => head.has(w) || post.get(w) >= 3);
    return { id, words: shared.slice(0, 3), score: strong ? score : 0 };
  }).filter(r => r.score >= 0.6).sort((a, b) => b.score - a.score).slice(0, max);
}
