// 画面に依存しない処理（テストしやすいように分けてある）

// ---------- ISBN ----------
export function isValidIsbn13(s) {
  if (!/^97[89]\d{10}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(s[12]);
}
function isbn10to13(s) {
  const core = "978" + s.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}
export function normalizeIsbn(raw) {
  const s = String(raw ?? "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (s.length === 13 && isValidIsbn13(s)) return s;
  if (s.length === 10 && /^\d{9}[\dX]$/.test(s)) return isbn10to13(s);
  return null;
}

// ---------- 表示用の整形 ----------
export function cleanAuthor(a) {
  if (!a) return "";
  // openBD の「夏目,漱石,1867-1916」のような形を「夏目漱石」に
  return a.split(/\s+/).map(p => p.replace(/,?\d{4}-(\d{4})?/g, "").replace(/,/g, "")).filter(Boolean).join("、");
}
export function formatDate(d) {
  if (!d) return "";
  const m = String(d).match(/^(\d{4})-?(\d{2})?/);
  return m ? (m[2] ? `${m[1]}年${Number(m[2])}月` : `${m[1]}年`) : String(d);
}

// ---------- 似たタイトル（単行本と文庫、新装版などの二重買い対策） ----------
export function titleKey(title) {
  let t = String(title ?? "").normalize("NFKC").toLowerCase();
  t = t.replace(/[（(【\[〈《][^）)】\]〉》]*(文庫|新装|改訂|完全|愛蔵|版|新書|上|中|下|前編|後編)[^）)】\]〉》]*[）)】\]〉》]/g, "");
  t = t.replace(/(新装版|改訂版|完全版|愛蔵版|決定版|増補版|文庫版)/g, "");
  t = t.replace(/[\s・:：\-ー—―~〜!！?？。、,.「」『』"'“”]/g, "");
  return t;
}
// 巻数を除いたシリーズ名（「〇〇 3」と「〇〇 4」は別の本なので、似た本扱いにはしない）
function volumeOf(title) {
  const t = String(title ?? "").normalize("NFKC");
  const m = t.match(/(?:第)?(\d+)(?:巻)?\s*[)）]?\s*$/) || t.match(/[（(](上|中|下)[）)]/);
  return m ? m[1] : "";
}
export function findSimilar(books, target) {
  const key = titleKey(target.title);
  if (key.length < 2) return [];
  const vol = volumeOf(target.title);
  return books.filter(b => {
    if (target.isbn && b.isbn === target.isbn) return false;
    const k = titleKey(b.title);
    if (!k) return false;
    const same = k === key || (key.length >= 5 && k.length >= 5 && (k.startsWith(key) || key.startsWith(k)));
    if (!same) return false;
    return volumeOf(b.title) === vol; // 巻数が違えば別の本
  });
}

// ---------- 取り込み時の統合（新しく更新されたほうを残す） ----------
export function mergeBooks(current, incoming) {
  const map = new Map(current.map(b => [b.id, b]));
  let added = 0, updated = 0;
  for (const b of incoming) {
    if (!b || !b.id || !b.title) continue;
    const cur = map.get(b.id);
    if (!cur) { map.set(b.id, b); added++; }
    else if ((b.updatedAt || 0) > (cur.updatedAt || 0)) { map.set(b.id, b); updated++; }
  }
  return { books: [...map.values()], added, updated };
}

// ---------- 書籍情報の取得 ----------
async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(r.status);
  return r.json();
}
export const sources = [
  {
    name: "openBD",
    async get(isbn) {
      const d = await fetchJson(`https://api.openbd.jp/v1/get?isbn=${isbn}`);
      const s = d && d[0] && d[0].summary;
      if (!s || !s.title) return null;
      return {
        title: s.title + (s.volume ? ` ${s.volume}` : ""),
        author: cleanAuthor(s.author), publisher: s.publisher || "",
        pubdate: formatDate(s.pubdate), cover: s.cover || "",
      };
    },
  },
  {
    name: "Google Books",
    async get(isbn) {
      const d = await fetchJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`);
      const v = d.items && d.items[0] && d.items[0].volumeInfo;
      if (!v) return null;
      const img = v.imageLinks && (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail);
      return {
        title: v.title + (v.subtitle ? ` ${v.subtitle}` : ""),
        author: (v.authors || []).join("、"), publisher: v.publisher || "",
        pubdate: formatDate(v.publishedDate), cover: img ? img.replace("http://", "https://") : "",
      };
    },
  },
  {
    name: "国立国会図書館サーチ",
    async get(isbn) {
      const r = await fetch(`https://ndlsearch.ndl.go.jp/api/opensearch?isbn=${isbn}`);
      if (!r.ok) return null;
      const xml = new DOMParser().parseFromString(await r.text(), "application/xml");
      const item = xml.querySelector("item");
      if (!item) return null;
      const pick = (tag) => { const el = item.getElementsByTagName(tag)[0]; return el ? el.textContent.trim() : ""; };
      return {
        title: pick("dc:title") || pick("title"), author: cleanAuthor(pick("dc:creator") || pick("author")),
        publisher: pick("dc:publisher"), pubdate: formatDate(pick("dcterms:issued")), cover: "",
      };
    },
  },
];
export async function lookupIsbn(isbn) {
  for (const src of sources) {
    try {
      const book = await src.get(isbn);
      if (book && book.title) {
        if (!book.cover) book.cover = `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg`;
        return { ...book, isbn, source: src.name };
      }
    } catch (_) { /* 次の取得先へ */ }
  }
  return null;
}
