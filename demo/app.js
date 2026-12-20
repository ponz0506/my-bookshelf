import { normalizeIsbn, lookupIsbn, findSimilar, mergeBooks } from "./lib.js";
const firebaseConfig = null; // 試作版：共有（本番データ）にはつながない

// ================= 自分だけの本棚（ブラウザ内の IndexedDB） =================
const DB_NAME = "my-bookshelf-demo", STORE = "books";
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const s = req.result.createObjectStore(STORE, { keyPath: "id" });
      s.createIndex("isbn", "isbn");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const result = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(result && "result" in result ? result.result : result);
    t.onerror = () => reject(t.error);
  });
}
const localAll = () => tx("readonly", s => s.getAll());
const localPut = (b) => tx("readwrite", s => s.put(b));
const localDelete = (id) => tx("readwrite", s => s.delete(id));

// ================= わが家の本棚（共有） =================
const HOME_KEY = "demo-householdId", NAME_KEY = "demo-myName", PRIVATE_KEY = "demo-addPrivate";
const share = {
  backend: null, uid: null, loadFailed: false,
  household: null,     // { id, members, names }
  books: [], booksLoaded: false, status: "",
};
const homeId = () => share.household && share.household.id;
const shelfOf = (b) => (b.shelfId && b.shelfId !== "my" ? "home" : "my");

// 2つの本棚をまとめて扱う
// ほしい本リストの本も同じ置き場所に list: "want" の印をつけて入れている（持っている本とは別扱い）
const isWant = (b) => b.list === "want";
async function allItems() {
  const mine = (await localAll()).map(b => ({ ...b, shelfId: "my" }));
  return homeId() ? [...mine, ...share.books] : mine;
}
async function allBooks() { return (await allItems()).filter(b => !isWant(b)); }
async function allWants() { return (await allItems()).filter(isWant); }
async function findByIsbn(isbn) { return (await allBooks()).find(b => b.isbn === isbn) || null; }
async function findWant(isbn) { return (await allWants()).find(b => b.isbn === isbn) || null; }
// 持っている本として登録する（ほしい本リストに同じ本があれば、リストから外す）
async function registerOwned(book) {
  if (book.isbn) for (const w of (await allWants()).filter(w => w.isbn === book.isbn)) await deleteBook(w);
  await putBook(book);
}
// ほしい本 → 持っている本（買ったとき）
function toOwned(w) {
  const { list, pending, wantedBy, ...rest } = w;
  const now = Date.now();
  return { ...rest, wantedAt: w.createdAt, createdAt: now, updatedAt: now, addedBy: share.uid || w.addedBy };
}
async function putBook(b) {
  if (shelfOf(b) === "my") return localPut(b);
  share.backend.putBook(b);
  upsertShared(b); // 画面にすぐ反映（同期の結果はあとで届く）
}
async function deleteBook(b) {
  if (shelfOf(b) === "my") return localDelete(b.id);
  share.backend.deleteBook(b.id);
  share.books = share.books.filter(x => x.id !== b.id);
}
function upsertShared(b) {
  share.books = [...share.books.filter(x => x.id !== b.id), b];
}
// 共有の準備ができていないとき（圏外で起動した等）は、自分だけの本棚に入れる
function canWriteHome() { return !!(homeId() && share.backend && share.uid); }
function defaultShelfId() {
  return canWriteHome() && !$("privateAdd").checked ? homeId() : "my";
}

function newBook(info, shelfId = defaultShelfId()) {
  const now = Date.now();
  return {
    id: info.isbn || `manual-${now}-${Math.random().toString(36).slice(2, 7)}`,
    isbn: info.isbn || "",
    title: info.title, author: info.author || "", publisher: info.publisher || "",
    pubdate: info.pubdate || "", cover: info.cover || "", source: info.source || "手入力",
    memo: info.memo || "",
    shelfId, addedBy: share.uid || "me", createdAt: now, updatedAt: now,
  };
}

// ================= 画面の部品 =================
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const statusEl = $("status"), resultEl = $("result");
let tab = "check", mode = "check", busy = false, scopeFilter = "all", wantWho = "all";
// 複数選択：sel は { list: "want" | "shelf", keys: 選んだ本 }（null なら複数選択モードではない）。shown はいま表示している本
let sel = null;
const shown = { want: [], shelf: [] };
// 一覧の絞り込み・並べ替え（本棚とほしい本リストで共用）
function filterSort(items, q, scope, sort) {
  q = q.trim().normalize("NFKC").toLowerCase();
  let list = items;
  if (homeId() && scope !== "all") list = list.filter(b => shelfOf(b) === scope);
  if (q) list = list.filter(b => `${b.title} ${b.author} ${b.publisher} ${b.memo} ${b.isbn}`.normalize("NFKC").toLowerCase().includes(q));
  const coll = new Intl.Collator("ja");
  if (sort === "new") list.sort((a, b) => b.createdAt - a.createdAt);
  if (sort === "old") list.sort((a, b) => a.createdAt - b.createdAt);
  if (sort === "title") list.sort((a, b) => coll.compare(a.title, b.title));
  if (sort === "author") list.sort((a, b) => coll.compare(a.author || "ん", b.author || "ん"));
  return list;
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove("show"), 2400);
}
function fmtDay(ms) { const d = new Date(ms); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; }
function whoAdded(b) {
  if (shelfOf(b) === "my") return "自分だけの本棚";
  if (b.addedBy === share.uid) return "自分が登録";
  const h = share.household || {};
  const n = (h.names && h.names[b.addedBy]) || (h.formerNames && h.formerNames[b.addedBy]);
  return n ? `${n}さんが登録` : "同居人が登録";
}
// ほしい本を「誰がほしいか」：登録した人。自分だけの本棚に入れた本は必ず自分
function wanterOf(b) {
  if (shelfOf(b) === "my" || b.addedBy === share.uid || b.addedBy === "me") return "me";
  return b.addedBy || "?";
}
// 「誰がほしいか」は編集で変えられる（wantedBy：ほしい人の一覧）。未設定の本は登録した人
function wantersOf(b) {
  if (Array.isArray(b.wantedBy) && b.wantedBy.length) {
    const seen = new Set();
    return b.wantedBy.map(u => (u === share.uid ? "me" : u)).filter(u => { const k = personKey(u); return seen.has(k) ? false : seen.add(k); });
  }
  return [wanterOf(b)];
}
const wantedByKey = (b, k) => wantersOf(b).some(u => personKey(u) === k);
// 「自分・〇〇さん」の形に
function wantersText(b) {
  return wantersOf(b).map(u => personKey(u) === "me" ? "自分" : `${personName(u)}さん`).join("・");
}
// 絞り込みは呼び名でまとめる（機種変更などで入り直した同じ人を1人として扱う）。自分と同じ呼び名なら自分
function personKey(u) {
  if (u === "me") return "me";
  const n = personName(u), mine = personName("me").replace(/（自分）$/, "");
  return n === mine ? "me" : n === "同居人" ? `u:${u}` : `n:${n}`;
}
function personName(u) {
  if (u === "me") { const n = (share.household && share.household.names || {})[share.uid] || localStorage.getItem(NAME_KEY); return n && n !== "自分" ? `${n}（自分）` : "自分"; }
  const h = share.household || {};
  return (h.names && h.names[u]) || (h.formerNames && h.formerNames[u]) || "同居人";
}
function coverHtml(b) {
  return b.cover
    ? `<img class="cover" src="${esc(b.cover)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=noimg>表紙<br>なし</div>'">`
    : `<div class="noimg">表紙<br>なし</div>`;
}
function bookCard(b, actions = "", showScope = true, extraMeta = "") {
  const sub = [b.publisher, b.pubdate].filter(Boolean).join("・");
  const scope = showScope && homeId() && b.shelfId
    ? `<br><span class="scope ${shelfOf(b) === "my" ? "my" : ""}">${shelfOf(b) === "my" ? "🔒 自分だけ" : "🏠 " + esc(whoAdded(b))}</span>` : "";
  return `<div class="card">${coverHtml(b)}<div class="body">
    <h2>${esc(b.title)}</h2>
    <div class="meta">${b.author ? esc(b.author) + "<br>" : ""}${sub ? esc(sub) + "<br>" : ""}${b.isbn ? "ISBN " + esc(b.isbn) : "ISBNなし"}${b.memo ? "<br>📝 " + esc(b.memo) : ""}${extraMeta}${scope}</div>
    ${actions ? `<div class="actions">${actions}</div>` : ""}
  </div></div>`;
}
async function refreshCount() {
  if (tab === "want") { $("count").textContent = `ほしい ${(await allWants()).length}冊`; return; }
  const books = await allBooks();
  $("count").textContent = homeId() ? `わが家 ${books.length}冊` : `${books.length}冊`;
}
// 共有の本棚が更新されたとき、表示中の画面を描き直す
function onSharedChanged() {
  refreshCount();
  if (tab === "shelf") renderShelf();
  if (tab === "want") renderWant();
  if (tab === "share") renderShare();
}

// ================= タブ =================
const hints = {
  check: "本屋で、その本をもう持っているか確かめます（圏外でも使えます）",
  add: "家の本を次々スキャンすると、そのまま本棚に登録されます",
  want: "気になった本をスキャンすると、ほしい本リストに入ります（圏外でも記録できます）",
};
const titles = { check: "持ってる？", add: "本を登録", want: "ほしい本", shelf: "本棚", share: "共有" };
function setTab(t) {
  if (sel && sel.list !== t) { sel = null; updateBulkBar(); }
  tab = t;
  $("pageTitle").textContent = titles[t];
  document.querySelectorAll(".tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === t));
  const scan = t === "check" || t === "add" || t === "want";
  $("scanArea").classList.toggle("hidden", !scan);
  $("wantArea").classList.toggle("hidden", t !== "want");
  $("viewer").classList.toggle("compact", t === "want");
  $("shelfArea").classList.toggle("hidden", t !== "shelf");
  $("shareArea").classList.toggle("hidden", t !== "share");
  if (scan) {
    mode = t;
    $("modeHint").textContent = hints[t];
    $("manualAddOpen").classList.toggle("hidden", t !== "add");
    $("privateAddRow").classList.toggle("hidden", !privateRowVisible());
    resultEl.innerHTML = ""; statusEl.textContent = "";
    renderRecent();
  } else {
    stopCamera();
  }
  if (t === "shelf") renderShelf();
  if (t === "want") renderWant();
  if (t === "share") renderShare();
  refreshCount();
}
// ほしい本は「誰がほしいか」を共有するのが目的なので、自分だけにはしない
const privateRowVisible = () => tab === "add" && !!homeId();
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => setTab(b.dataset.tab));
$("privateAdd").checked = localStorage.getItem(PRIVATE_KEY) === "1";
$("privateAdd").onchange = () => localStorage.setItem(PRIVATE_KEY, $("privateAdd").checked ? "1" : "0");

// ================= スキャン結果の処理 =================
async function handleIsbn(isbn) {
  if (busy) return;
  busy = true;
  try {
    if (mode === "check") await checkFlow(isbn);
    else if (mode === "want") await wantFlow(isbn);
    else await addFlow(isbn);
  } finally {
    busy = false;
    refreshCount();
  }
}
// さっき調べた本（この画面を開いている間だけ覚えておく）
const recent = [];
const recentLabel = { have: "持ってます", similar: "似た本あり", none: "持っていない" };
function addRecent(title, kind) {
  recent.unshift({ title, kind });
  recent.splice(5);
  renderRecent();
}
function renderRecent() {
  const show = mode === "check" && recent.length > 1;
  $("recentArea").classList.toggle("hidden", !show);
  if (!show) return;
  $("recentList").innerHTML = recent.slice(1).map(r =>
    `<li><span class="dot ${r.kind}"></span><span class="rt">${esc(r.title)}</span><span class="rl ${r.kind}">${recentLabel[r.kind]}</span></li>`).join("");
}
// 共有の本棚がまだ読めていないときの注意書き
function sharedNote() {
  return homeId() && !share.booksLoaded
    ? `<p class="note">※わが家の本棚をまだ読み込めていないため、自分だけの本棚で確かめた結果です</p>` : "";
}

async function checkFlow(isbn) {
  const owned = await findByIsbn(isbn);
  if (owned) {
    statusEl.textContent = "";
    const by = homeId() ? `${whoAdded(owned)}・` : "";
    resultEl.innerHTML = `<div class="verdict have"><div class="big">✓ 持ってます</div>
      <div class="small">${esc(by)}${fmtDay(owned.createdAt)} に登録</div>${bookCard(owned)}</div>`;
    addRecent(owned.title, "have");
    return;
  }
  const wanted = await findWant(isbn);
  const wantWhoText = wanted && homeId() ? `${wantersText(wanted)}が` : "";
  const wantNote = wanted ? `<p class="want-note">♡ ${esc(wantWhoText)}ほしい本リストに入れています（${fmtDay(wanted.createdAt)}）</p>` : "";
  resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
    <div class="small">似た本がないか調べています…</div></div>${wantNote}${sharedNote()}`;
  const info = navigator.onLine ? await lookupIsbn(isbn) : null;
  if (!info) {
    resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
      <div class="small">${navigator.onLine ? "書籍情報が見つからず、似た本は確かめられませんでした" : "圏外のため、似たタイトルの本は確かめられませんでした"}<br>ISBN ${isbn}</div></div>${wantNote}${sharedNote()}
      ${wanted ? "" : `<button class="secondary" data-want>♡ ほしい本リストに入れる</button>`}`;
    bindWantBtn(isbn, null);
    addRecent(`ISBN ${isbn}`, "none");
    return;
  }
  const similar = findSimilar(await allBooks(), info);
  const addBtn = `<button class="small" data-add>買ったので登録する</button>${wanted ? "" : `<button class="small secondary" data-want>♡ ほしい</button>`}`;
  if (similar.length) {
    resultEl.innerHTML = `<div class="verdict similar"><div class="big">⚠ 似た本を持っています</div>
      <div class="small">この本自体は未登録ですが、同じタイトルの別の版かもしれません</div></div>${wantNote}${sharedNote()}
      <h3>スキャンした本</h3>${bookCard(info, addBtn, false)}
      <h3>持っている本</h3>${similar.map(b => bookCard(b)).join("")}`;
    addRecent(info.title, "similar");
  } else {
    resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
      <div class="small">似たタイトルの本もありません</div></div>${wantNote}${sharedNote()}${bookCard(info, addBtn, false)}`;
    addRecent(info.title, "none");
  }
  bindWantBtn(isbn, info);
  resultEl.querySelector("[data-add]").onclick = async (e) => {
    const b = newBook(info);
    await registerOwned(b);
    const w = resultEl.querySelector("[data-want]"); if (w) w.remove();
    e.target.outerHTML = `<span class="meta">✓ ${shelfOf(b) === "my" ? "本棚" : "わが家の本棚"}に登録しました</span>`;
    refreshCount();
  };
}
function bindWantBtn(isbn, info) {
  const btn = resultEl.querySelector("[data-want]");
  if (!btn) return;
  btn.onclick = async () => {
    const w = await saveWant(isbn, info);
    btn.outerHTML = `<span class="meta">♡ ${shelfOf(w) === "my" && homeId() ? "自分だけの" : ""}ほしい本リストに入れました</span>`;
  };
}

// ================= ほしい本リスト =================
// 書籍情報が取れなかったとき（圏外など）は仮の書名で記録し、あとでつながったときに埋める
function wantFromInfo(isbn, info) {
  const base = info || { isbn, title: `ISBN ${isbn}`, cover: `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg`, source: "" };
  const w = newBook(base, canWriteHome() ? homeId() : "my"); // つながっていないときだけ、端末内に置く
  w.list = "want";
  if (!info) w.pending = true;
  return w;
}
async function saveWant(isbn, info) {
  const w = wantFromInfo(isbn, info);
  await putBook(w);
  refreshCount();
  return w;
}
async function wantFlow(isbn) {
  const owned = await findByIsbn(isbn);
  if (owned) {
    statusEl.textContent = "";
    resultEl.innerHTML = `<div class="verdict have"><div class="big">✓ 持ってます</div>
      <div class="small">${esc(homeId() ? whoAdded(owned) + "・" : "")}${fmtDay(owned.createdAt)} に登録。ほしい本リストには入れませんでした</div>${bookCard(owned)}</div>`;
    return;
  }
  const already = await findWant(isbn);
  if (already) {
    statusEl.textContent = `もうほしい本リストに入っています（${fmtDay(already.createdAt)}）`;
    resultEl.innerHTML = bookCard(already);
    return;
  }
  // まず記録してしまう（店頭で待たせない）。書籍情報はあとから埋める
  const w = await saveWant(isbn, null);
  statusEl.textContent = "ほしい本リストに入れました。続けてスキャンできます";
  const show = (b, extra = "") => {
    resultEl.innerHTML = `${extra}${bookCard(b, `<button class="small danger" data-undo>取り消す</button>`)}`;
    resultEl.querySelector("[data-undo]").onclick = async () => {
      await deleteBook(b);
      statusEl.textContent = "取り消しました";
      resultEl.innerHTML = "";
      refreshCount(); renderWant();
    };
  };
  show(w, navigator.onLine ? `<p class="note">書籍情報を調べています…</p>` : `<p class="note">圏外のため書名はあとで自動で調べます</p>`);
  renderWant();
  if (!navigator.onLine) return;
  const filled = await fillWant(w);
  // 取り消された・別の本をスキャンした後なら画面はそのまま
  if (!(await findWant(isbn)) || !resultEl.querySelector("[data-undo]")) return;
  let extra = "";
  if (filled) {
    const similar = findSimilar(await allBooks(), filled);
    if (similar.length) extra = `<div class="verdict similar"><div class="big">⚠ 似た本を持っています</div>
      <div class="small">${similar.map(b => esc(b.title)).join("、")}</div></div>`;
  } else extra = `<p class="note">書籍情報が見つかりませんでした。リストの「編集」で書名を入れられます</p>`;
  show(filled || w, extra);
}
// 仮の書名の本を、書籍情報で埋める
// 同じ本を同時に2回調べないよう、調べている最中ならその結果を待つ
const filling = new Map();
function fillWant(w) {
  const key = `${shelfOf(w)}:${w.id}`;
  if (!filling.has(key)) filling.set(key, doFillWant(w).finally(() => filling.delete(key)));
  return filling.get(key);
}
async function doFillWant(w) {
  if (!navigator.onLine) return null;
  {
    const info = await lookupIsbn(w.isbn);
    if (!info) return null;
    const cur = (await allWants()).find(x => x.id === w.id && shelfOf(x) === shelfOf(w));
    if (!cur || !cur.pending) return null; // 消された・編集済み
    const { pending, ...rest } = cur;
    const filled = { ...rest, title: info.title, author: info.author, publisher: info.publisher, pubdate: info.pubdate,
      cover: info.cover || rest.cover, source: info.source, updatedAt: Date.now() };
    await putBook(filled);
    if (tab === "want") renderWant();
    return filled;
  }
}
async function renderWant() {
  const all = await allWants();
  $("wantHead").textContent = `ほしい本リスト（${all.length}冊）`;
  // 人ごとの絞り込み：自分 → ほかのメンバー → （抜けた人など）リストにいる人
  const people = new Map([["me", personName("me")]]); // 絞り込みの鍵 → 表示名
  const add = (u) => { const k = personKey(u); if (!people.has(k)) people.set(k, personName(u)); };
  ((share.household && share.household.members) || []).filter(u => u !== share.uid).forEach(add);
  all.forEach(b => wantersOf(b).forEach(add));
  const multi = !!homeId();
  if (!people.has(wantWho) && wantWho !== "all") wantWho = "all";
  const cnt = (k) => all.filter(b => wantedByKey(b, k)).length;
  $("wantPeople").classList.toggle("hidden", !multi);
  $("wantPeople").innerHTML = [["all", "みんな", all.length], ...[...people].map(([k, n]) => [k, n, cnt(k)])].map(([u, n, c]) =>
    `<button data-who="${esc(u)}" class="${u === wantWho ? "active" : ""}">${esc(n)}<span class="n">${c}</span></button>`).join("");
  $("wantPeople").querySelectorAll("[data-who]").forEach(el => el.onclick = () => { wantWho = el.dataset.who; renderWant(); });
  const mine = wantWho === "all" ? all : all.filter(b => wantedByKey(b, wantWho));
  const wants = filterSort(mine, $("wantSearch").value, "all", $("wantSort").value);
  const ul = $("wantList");
  const selecting = prepSelect("want", all, wants, "wantSelectBtn", ul);
  ul.innerHTML = !all.length ? `<li class="empty">まだ何もありません。<br>本屋で気になった本のバーコードをスキャンしてください。</li>`
    : !wants.length ? `<li class="empty">当てはまる本はありません</li>` : wants.map(b => {
    const locked = shelfOf(b) === "home" && !canWriteHome();
    const who = multi ? `<br><span class="wanter">♡ ${esc(wantersText(b))}がほしい${shelfOf(b) === "my" ? "・🔒 自分だけ" : ""}</span>` : "";
    const when = `<br><span class="wanted-at">${fmtDay(b.createdAt)} に追加${b.pending ? "・書名はあとで調べます" : ""}</span>${who}`;
    if (selecting) return pickItem(b, locked, bookCard(b, "", false, when));
    return `<li ${locked ? "" : `data-key="${esc(selKey(b))}"`}>${bookCard(b, locked ? "" :
      `<button class="small" data-bought="${esc(b.id)}" data-shelf="${shelfOf(b)}">買った（本棚へ）</button>
       <button class="small secondary" data-edit="${esc(b.id)}" data-shelf="${shelfOf(b)}">編集</button>
       <button class="small danger" data-del="${esc(b.id)}" data-shelf="${shelfOf(b)}">削除</button>`, false, when)}</li>`;
  }).join("");
  bindPicks(ul);
  const pick = (el, key) => wants.find(b => b.id === el.dataset[key] && shelfOf(b) === el.dataset.shelf);
  ul.querySelectorAll("[data-bought]").forEach(el => el.onclick = async () => {
    const w = pick(el, "bought");
    toast(await markBought(w) ? "もう本棚にあったので、リストから外しました" : shelfOf(w) === "my" ? "本棚に移しました" : "わが家の本棚に移しました");
    renderWant(); refreshCount();
  });
  ul.querySelectorAll("[data-edit]").forEach(el => el.onclick = () => openEdit(pick(el, "edit")));
  ul.querySelectorAll("[data-del]").forEach(el => el.onclick = async () => {
    const b = pick(el, "del");
    if (!confirm(`「${b.title}」をほしい本リストから外しますか？`)) return;
    await deleteBook(b);
    toast("外しました");
    renderWant(); refreshCount();
  });
  // 端末内に置いたほしい本（つながっていなかったときの分や、以前「自分だけ」にした分）は共有に移す
  if (canWriteHome() && share.booksLoaded && !renderWant.moving) {
    const local = all.filter(b => shelfOf(b) === "my");
    if (local.length) {
      renderWant.moving = true;
      for (const b of local) {
        await localDelete(b.id);
        if (!share.books.some(x => x.isbn && x.isbn === b.isbn)) await putBook({ ...b, shelfId: homeId(), addedBy: share.uid, updatedAt: Date.now() });
      }
      renderWant.moving = false;
      return renderWant();
    }
  }
  // 圏外で記録した本の書名を埋める
  if (navigator.onLine) all.filter(w => w.pending).forEach(w => fillWant(w));
}
// 買った：本棚へ移す。もう本棚にあればリストから外すだけ（true を返す）
async function markBought(w) {
  if (w.isbn && await findByIsbn(w.isbn)) { await deleteBook(w); return true; }
  await registerOwned(toOwned(w));
  return false;
}

// ================= 複数選択（ほしい本・本棚） =================
const selKey = (b) => `${shelfOf(b)}|${b.id}`;
const isLocked = (b) => shelfOf(b) === "home" && !canWriteHome();
const renderList = (list) => list === "want" ? renderWant() : renderShelf();
// 一覧を描く前に呼ぶ：複数選択中かを返し、ボタンや下のバーを合わせる
function prepSelect(list, all, visible, btnId, ul) {
  const selecting = !!sel && sel.list === list;
  if (selecting) { // 消えた本は選択から外す
    const keys = new Set(all.map(selKey));
    for (const k of [...sel.keys]) if (!keys.has(k)) sel.keys.delete(k);
  }
  shown[list] = visible;
  $(btnId).classList.toggle("hidden", selecting || !all.some(b => !isLocked(b)));
  ul.classList.toggle("selecting", selecting);
  updateBulkBar();
  return selecting;
}
function pickItem(b, locked, card) {
  const k = selKey(b);
  return `<li class="pickable ${sel.keys.has(k) ? "picked" : ""} ${locked ? "locked" : ""}" data-key="${esc(k)}"><span class="pickbox" aria-hidden="true"></span>${card}</li>`;
}
function bindPicks(ul) {
  ul.querySelectorAll("li.pickable:not(.locked)").forEach(el => el.onclick = () => {
    const k = el.dataset.key;
    sel.keys.has(k) ? sel.keys.delete(k) : sel.keys.add(k);
    el.classList.toggle("picked", sel.keys.has(k));
    updateBulkBar();
  });
}
function startSelect(list, firstKey) {
  sel = { list, keys: new Set(firstKey ? [firstKey] : []) };
  renderList(list);
}
function endSelect() { const list = sel && sel.list; sel = null; updateBulkBar(); if (list) renderList(list); }
// 本を長押しすると、その本を選んだ状態で複数選択に入る
function bindLongPress(ul, list) {
  let timer = null, fired = false, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(timer); timer = null; };
  ul.addEventListener("pointerdown", (e) => {
    const li = e.target.closest("li[data-key]");
    fired = false;
    if (!li || sel || e.target.closest("button, a, input")) return;
    sx = e.clientX; sy = e.clientY;
    timer = setTimeout(() => {
      timer = null; fired = true;
      if (navigator.vibrate) navigator.vibrate(15);
      startSelect(list, li.dataset.key);
    }, 500);
  });
  ul.addEventListener("pointermove", (e) => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  ["pointerup", "pointercancel", "pointerleave"].forEach(t => ul.addEventListener(t, cancel));
  // 長押しのあとの指を離したクリックで、選んだ本が外れないように
  ul.addEventListener("click", (e) => { if (fired) { fired = false; e.stopPropagation(); e.preventDefault(); } }, true);
  ul.addEventListener("contextmenu", (e) => { if (timer || fired || sel) e.preventDefault(); });
}
bindLongPress($("wantList"), "want");
bindLongPress($("list"), "shelf");

async function selectedBooks() {
  if (!sel) return [];
  const items = sel.list === "want" ? await allWants() : await allBooks();
  return items.filter(b => sel.keys.has(selKey(b)) && !isLocked(b));
}
function updateBulkBar() {
  const on = !!sel && sel.list === tab;
  $("bulkBar").classList.toggle("hidden", !on);
  document.body.classList.toggle("bulk", on);
  if (!on) return;
  const n = sel.keys.size;
  $("bulkCount").textContent = n ? `${n}冊を選んでいます` : "本をタップして選んでください";
  const selectable = shown[sel.list].filter(b => !isLocked(b));
  const allPicked = selectable.length && selectable.every(b => sel.keys.has(selKey(b)));
  $("bulkAll").textContent = allPicked ? "選択を解除" : "表示中を全部選ぶ";
  const show = { bulkWho: sel.list === "want" && !!homeId(), bulkBought: sel.list === "want",
    bulkToMy: sel.list === "shelf" && canWriteHome(), bulkToHome: sel.list === "shelf" && canWriteHome() };
  for (const [id, v] of Object.entries(show)) $(id).classList.toggle("hidden", !v);
  $("bulkDel").textContent = sel.list === "want" ? "外す" : "削除";
  $("bulkBar").querySelectorAll(".bulkbtns button").forEach(b => b.disabled = !n);
}
$("wantSelectBtn").onclick = () => startSelect("want");
$("shelfSelectBtn").onclick = () => startSelect("shelf");
$("bulkCancel").onclick = endSelect;
$("bulkAll").onclick = () => {
  const selectable = shown[sel.list].filter(b => !isLocked(b));
  const allPicked = selectable.every(b => sel.keys.has(selKey(b)));
  selectable.forEach(b => allPicked ? sel.keys.delete(selKey(b)) : sel.keys.add(selKey(b)));
  renderList(sel.list);
};
$("bulkBought").onclick = async () => {
  const list = await selectedBooks();
  if (!list.length || !confirm(`${list.length}冊を「買った」にして本棚へ移しますか？`)) return;
  let already = 0;
  for (const w of list) if (await markBought(w)) already++;
  toast(`${list.length}冊を本棚へ移しました${already ? `（うち${already}冊はもう本棚にあったので外しただけ）` : ""}`);
  refreshCount(); endSelect();
};
$("bulkDel").onclick = async () => {
  const list = await selectedBooks();
  if (!list.length) return;
  const want = sel.list === "want";
  const extra = !want && list.some(b => shelfOf(b) === "home") ? "\n（わが家の本は同居人の本棚からも消えます）" : "";
  if (!confirm(want ? `${list.length}冊をほしい本リストから外しますか？` : `${list.length}冊を本棚から削除しますか？${extra}`)) return;
  for (const b of list) await deleteBook(b);
  toast(want ? `${list.length}冊を外しました` : `${list.length}冊を削除しました`);
  refreshCount(); endSelect();
};
// 本棚：自分だけ ⇔ わが家 にまとめて移す
async function bulkMove(target) {
  const list = (await selectedBooks()).filter(b => (shelfOf(b) === "my") !== (target === "my"));
  if (!list.length) { toast(target === "my" ? "選んだ本はもう自分だけの本棚にあります" : "選んだ本はもうわが家の本棚にあります"); return; }
  const where = target === "my" ? "🔒 自分だけの本棚" : "🏠 わが家の本棚";
  const note = target === "my" ? "\n（同居人からは見えなくなります）" : "\n（同居人からも見えるようになります）";
  if (!confirm(`${list.length}冊を${where}に移しますか？${note}`)) return;
  for (const b of list) { await deleteBook(b); await putBook({ ...b, shelfId: target === "my" ? "my" : homeId(), updatedAt: Date.now() }); }
  toast(`${list.length}冊を${where}に移しました`);
  refreshCount(); endSelect();
}
$("bulkToMy").onclick = () => bulkMove("my");
$("bulkToHome").onclick = () => bulkMove("home");
// 編集：1冊ならいつもの編集画面、2冊以上なら著者・出版社・メモをまとめて書きかえる
$("bulkEdit").onclick = async () => {
  const list = await selectedBooks();
  if (!list.length) return;
  if (list.length === 1) { endSelect(); openEdit(list[0]); return; }
  const f = $("bulkEditForm");
  for (const k of ["author", "publisher", "memo"]) {
    const vals = new Set(list.map(b => b[k] || ""));
    f.elements[k].value = vals.size === 1 ? [...vals][0] : "";
    f.elements[k].placeholder = vals.size === 1 ? "" : "本ごとに違います";
  }
  f.elements.clearMemo.checked = false;
  $("bulkEditTitle").textContent = `${list.length}冊をまとめて編集`;
  $("bulkEditDialog").returnValue = "";
  $("bulkEditDialog").showModal();
};
$("bulkEditDialog").addEventListener("close", async () => {
  if ($("bulkEditDialog").returnValue !== "save") return;
  const f = $("bulkEditForm");
  const list = await selectedBooks();
  const v = Object.fromEntries(["author", "publisher", "memo"].map(k => [k, f.elements[k].value.trim()]));
  let changed = 0;
  for (const b of list) {
    const u = { ...b };
    for (const k of ["author", "publisher", "memo"]) if (v[k]) u[k] = v[k];
    if (f.elements.clearMemo.checked) u.memo = "";
    if (["author", "publisher", "memo"].some(k => (u[k] || "") !== (b[k] || ""))) { u.updatedAt = Date.now(); await putBook(u); changed++; }
  }
  toast(changed ? `${changed}冊を書きかえました` : "変わったところはありませんでした");
  endSelect();
});
$("bulkWho").onclick = async () => {
  const list = await selectedBooks();
  if (!list.length) return;
  $("bulkWhoTitle").textContent = `${list.length}冊のほしい人を変える`;
  $("bulkWhoBoxes").innerHTML = wantWhoBoxes(list);
  $("bulkWhoDialog").returnValue = "";
  $("bulkWhoDialog").showModal();
};
$("bulkWhoSave").addEventListener("click", (e) => requireWanter(e, $("bulkWhoBoxes")));
clearWanterError($("bulkWhoBoxes"));
$("bulkWhoDialog").addEventListener("close", async () => {
  if ($("bulkWhoDialog").returnValue !== "save") return;
  const wanters = [...$("bulkWhoBoxes").querySelectorAll('[name="wantWho"]:checked')].map(el => el.value);
  if (!wanters.length) return;
  const list = await selectedBooks();
  for (const b of list) await putBook({ ...b, wantedBy: wanters, updatedAt: Date.now() });
  toast(`${list.length}冊のほしい人を変えました`);
  endSelect();
});

$("wantSearch").addEventListener("input", renderWant);
$("wantSort").addEventListener("change", renderWant);
window.addEventListener("online", () => { if (tab === "want") renderWant(); });

async function addFlow(isbn) {
  const owned = await findByIsbn(isbn);
  if (owned) {
    statusEl.textContent = homeId() ? `この本はもう登録されています（${whoAdded(owned)}）` : "この本はもう登録されています";
    resultEl.innerHTML = bookCard(owned);
    return;
  }
  if (!navigator.onLine) {
    statusEl.textContent = "圏外のため書籍情報を調べられません";
    resultEl.innerHTML = `<button class="secondary" data-manual>ISBN ${isbn} を手入力で登録</button>`;
    resultEl.querySelector("[data-manual]").onclick = () => openEdit(null, { isbn });
    return;
  }
  statusEl.textContent = `ISBN ${isbn} を調べています…`;
  const info = await lookupIsbn(isbn);
  if (!info) {
    statusEl.textContent = "書籍情報が見つかりませんでした";
    resultEl.innerHTML = `<button class="secondary" data-manual>タイトルを手入力して登録</button>`;
    resultEl.querySelector("[data-manual]").onclick = () => openEdit(null, { isbn });
    return;
  }
  const book = newBook(info);
  await registerOwned(book);
  statusEl.textContent = `${shelfOf(book) === "my" ? (homeId() ? "自分だけの本棚" : "本棚") : "わが家の本棚"}に登録しました。続けてスキャンできます`;
  resultEl.innerHTML = bookCard(book, `<button class="small danger" data-undo>取り消す</button>`);
  resultEl.querySelector("[data-undo]").onclick = async () => {
    await deleteBook(book);
    statusEl.textContent = "登録を取り消しました";
    resultEl.innerHTML = "";
    refreshCount();
  };
}

$("lookupBtn").onclick = () => {
  const isbn = normalizeIsbn($("isbnInput").value);
  if (!isbn) { statusEl.textContent = "ISBNの形が正しくありません（978か979で始まる13桁、または10桁）"; return; }
  $("isbnInput").value = "";
  handleIsbn(isbn);
};
$("isbnInput").addEventListener("keydown", e => { if (e.key === "Enter") $("lookupBtn").click(); });

// ================= 手入力・編集 =================
let editing = null;
function openEdit(book, preset = {}) {
  editing = book;
  const f = $("editForm");
  const src = book || preset;
  for (const k of ["title", "author", "publisher", "isbn", "memo"]) f.elements[k].value = src[k] || "";
  f.elements.isbn.disabled = !!book; // 登録済みの本のISBNは変えない（IDに使っているため）
  f.elements.private.checked = book ? shelfOf(book) === "my" : $("privateAdd").checked;
  // ほしい本は常に共有なので「自分だけ」は選ばせない
  $("privateEditRow").classList.toggle("hidden", !canWriteHome() || (book && isWant(book)) || tab === "want");
  renderWantWho(book && isWant(book) && canWriteHome() ? book : null);
  $("editTitle").textContent = book ? "本の情報を編集" : "手入力で登録";
  $("editDialog").returnValue = "";
  $("editDialog").showModal();
}
// 編集画面の「ほしい人」：家のメンバー（と、いまほしい人に入っている抜けた人）から選ぶ
// books：対象の本。全部の本でほしい人に入っている人にチェックを入れておく
function wantWhoBoxes(books) {
  const people = new Map(); // 鍵 → [保存するID, 表示名]
  const add = (u) => { const k = personKey(u); if (!people.has(k)) people.set(k, [u === "me" ? share.uid : u, k === "me" ? personName("me") : personName(u)]); };
  add("me");
  ((share.household && share.household.members) || []).filter(u => u !== share.uid).forEach(add);
  books.forEach(b => wantersOf(b).forEach(add));
  return [...people].map(([k, [u, n]]) =>
    `<label class="check"><input type="checkbox" name="wantWho" value="${esc(u)}" ${books.every(b => wantedByKey(b, k)) ? "checked" : ""}> ${esc(n)}</label>`).join("");
}
function renderWantWho(book) {
  $("wantWhoRow").classList.toggle("hidden", !book);
  $("wantWhoBoxes").innerHTML = book ? wantWhoBoxes([book]) : "";
}
// チェックが0人なら止めて知らせる（保存ボタンの click で使う）
function requireWanter(e, box) {
  if (box.querySelector('[name="wantWho"]:checked')) return;
  e.preventDefault();
  const first = box.querySelector('[name="wantWho"]');
  first.setCustomValidity("ほしい人を1人以上選んでください"); first.reportValidity();
}
function clearWanterError(box) { box.addEventListener("change", () => box.querySelectorAll("input").forEach(el => el.setCustomValidity(""))); }
// ほしい人が0人のままでは保存させない
$("editSave").addEventListener("click", (e) => { if (!$("wantWhoRow").classList.contains("hidden")) requireWanter(e, $("wantWhoBoxes")); });
clearWanterError($("wantWhoBoxes"));
$("manualAddOpen").onclick = () => openEdit(null);
$("editDialog").addEventListener("close", async () => {
  if ($("editDialog").returnValue !== "save") return;
  const f = $("editForm");
  const v = Object.fromEntries(["title", "author", "publisher", "isbn", "memo"].map(k => [k, f.elements[k].value.trim()]));
  if (!v.title) return;
  const wanters = [...f.querySelectorAll('[name="wantWho"]:checked')].map(el => el.value);
  const wantEdit = editing && isWant(editing);
  const targetShelf = canWriteHome() && (wantEdit || !f.elements.private.checked) ? homeId() : wantEdit ? editing.shelfId : "my";
  if (editing) {
    const updated = { ...editing, title: v.title, author: v.author, publisher: v.publisher, memo: v.memo, updatedAt: Date.now() };
    delete updated.pending; // 手で直したら、自動で書名を埋めない
    if (wantEdit && wanters.length) updated.wantedBy = wanters;
    if (canWriteHome() && (targetShelf === "my") !== (shelfOf(editing) === "my")) {
      // 置き場所を変えた：元の本棚から消して、もう一方に入れる
      await deleteBook(editing);
      updated.shelfId = targetShelf;
      toast(wantEdit ? "保存しました" : targetShelf === "my" ? "自分だけの本棚に移しました" : "わが家の本棚に移しました");
    } else toast("保存しました");
    await putBook(updated);
    if (tab === "want") renderWant(); else renderShelf();
  } else {
    let isbn = "";
    if (v.isbn) {
      isbn = normalizeIsbn(v.isbn);
      if (!isbn) { toast("ISBNの形が正しくないため、ISBNなしで登録しました"); isbn = ""; }
      else if (await findByIsbn(isbn)) { toast("このISBNの本はもう登録されています"); return; }
    }
    const book = newBook({ ...v, isbn, cover: isbn ? `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg` : "" }, targetShelf);
    await registerOwned(book);
    toast("本棚に登録しました");
    if (tab === "shelf") renderShelf();
    else { statusEl.textContent = "本棚に登録しました"; resultEl.innerHTML = bookCard(book); }
  }
  refreshCount();
});

// ================= 本棚の一覧 =================
async function renderShelf() {
  const books = await allBooks();
  $("scopeChips").classList.toggle("hidden", !homeId());
  const list = filterSort(books, $("search").value, scopeFilter, $("sort").value);

  const ul = $("list");
  const selecting = prepSelect("shelf", books, list, "shelfSelectBtn", ul);
  $("shelfHead").textContent = list.length === books.length ? `${books.length}冊` : `${list.length}冊（全${books.length}冊）`;
  if (!books.length) {
    ul.innerHTML = `<li class="empty">まだ本が登録されていません。<br>「＋ 登録」タブで本のバーコードをスキャンしてください。</li>`;
  } else if (!list.length) {
    ul.innerHTML = `<li class="empty">当てはまる本はありません</li>`;
  } else {
    ul.innerHTML = list.map(b => {
      // 共有の準備ができていないときは、わが家の本は編集・削除できない
      const locked = shelfOf(b) === "home" && !canWriteHome();
      if (selecting) return pickItem(b, locked, bookCard(b));
      return `<li ${locked ? "" : `data-key="${esc(selKey(b))}"`}>${bookCard(b, locked ? "" :
        `<button class="small secondary" data-edit="${esc(b.id)}" data-shelf="${shelfOf(b)}">編集</button>
         <button class="small danger" data-del="${esc(b.id)}" data-shelf="${shelfOf(b)}">削除</button>`)}</li>`;
    }).join("");
  }
  bindPicks(ul);
  const pick = (el, key) => list.find(b => b.id === el.dataset[key] && shelfOf(b) === el.dataset.shelf);
  ul.querySelectorAll("[data-edit]").forEach(el => el.onclick = () => openEdit(pick(el, "edit")));
  ul.querySelectorAll("[data-del]").forEach(el => el.onclick = async () => {
    const b = pick(el, "del");
    const extra = shelfOf(b) === "home" ? "\n（同居人の本棚からも消えます）" : "";
    if (!confirm(`「${b.title}」を本棚から削除しますか？${extra}`)) return;
    await deleteBook(b);
    toast("削除しました");
    renderShelf(); refreshCount();
  });
  const last = localStorage.getItem("demo-lastBackup");
  $("lastBackup").textContent = last ? `最後に書き出した日：${fmtDay(Number(last))}` : "まだ書き出していません";
}
$("search").addEventListener("input", renderShelf);
$("sort").addEventListener("change", renderShelf);
document.querySelectorAll("[data-scope]").forEach(c => c.onclick = () => {
  scopeFilter = c.dataset.scope;
  document.querySelectorAll("[data-scope]").forEach(x => x.classList.toggle("active", x === c));
  renderShelf();
});

// ================= 書き出し・取り込み =================
$("exportBtn").onclick = async () => {
  const books = await allItems(); // ほしい本リストも一緒に書き出す
  const data = { app: "my-bookshelf", version: 1, exportedAt: new Date().toISOString(), books };
  const d = new Date();
  const name = `my本棚_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}.json`;
  const file = new File([JSON.stringify(data, null, 1)], name, { type: "application/json" });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: "my本棚のバックアップ" });
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    localStorage.setItem("demo-lastBackup", String(Date.now()));
    toast(`${books.length}冊を書き出しました`);
    renderShelf();
  } catch (e) {
    if (e.name !== "AbortError") toast("書き出せませんでした");
  }
};
$("importBtn").onclick = () => $("importFile").click();
$("importFile").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "my-bookshelf" || !Array.isArray(data.books)) throw new Error("format");
    // 取り込み先は、いま登録に使っている本棚（わが家 or 自分だけ）
    const target = defaultShelfId();
    const incoming = data.books.filter(b => b && b.id && b.title).map(b => ({ ...b, shelfId: target }));
    const current = (await allItems()).filter(b => (target === "my") === (shelfOf(b) === "my"));
    const { books, added, updated } = mergeBooks(current, incoming);
    const where = target === "my" ? (homeId() ? "自分だけの本棚" : "本棚") : "わが家の本棚";
    if (!confirm(`${where}に、${added}冊を追加・${updated}冊を更新します。よろしいですか？`)) return;
    const incomingSet = new Set(incoming);
    for (const b of books) if (incomingSet.has(b)) await putBook(b);
    toast(`取り込みました（追加${added}冊・更新${updated}冊）`);
    renderShelf(); refreshCount();
  } catch (_) {
    toast("my本棚のバックアップファイルではないようです");
  }
};

// ================= 共有タブ =================
const statusText = {
  synced: ["ok", "✓ 同期済み"],
  pending: ["wait", "圏外のため、変更はつながったときに送られます"],
  cache: ["wait", "圏外のため、端末内のコピーを表示しています"],
  error: ["wait", "同期でエラーが起きました。時間をおいて開き直してください"],
};
// この端末の種類（例：Android・Chrome、iPhone・ホーム画面のアプリ）
function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad"
    : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Macintosh/.test(ua) ? "Mac" : "その他";
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const br = standalone ? "ホーム画面のアプリ" : /EdgA?\//.test(ua) ? "Edge" : /CriOS|Chrome\//.test(ua) ? "Chrome"
    : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "ブラウザ";
  return `${os}・${br}`;
}
function fmtCode(c) { return c.match(/.{1,4}/g).join("-"); }
function joinUrl(c) { return `${location.origin}${location.pathname}?join=${c}`; }

function renderShare() {
  const el = $("shareBody");
  if (!firebaseConfig) {
    el.innerHTML = `<div class="panel"><h2>共有はまだ準備中です</h2><p class="note">共有用のサービス（Firebase）の設定が終わると使えるようになります。</p></div>`;
    return;
  }
  if (share.loadFailed) {
    el.innerHTML = `<div class="panel"><h2>共有の準備ができませんでした</h2><p class="note">ネットにつながった状態で開き直してください。${homeId() ? "それまでに登録した本は「🔒 自分だけ」に入ります。" : ""}</p></div>`;
    return;
  }
  if (!share.uid) {
    el.innerHTML = `<div class="panel"><p class="note">準備しています…</p></div>`;
    return;
  }
  const name = localStorage.getItem(NAME_KEY) || "";
  if (!homeId()) {
    el.innerHTML = `
      <div class="panel">
        <h2>わが家の本棚</h2>
        <p class="note">同居人と本棚を共有すると、どちらかが登録した本が相手のスマホにも自動で反映されます。本屋で「持ってる？」を確かめるときも、家族の本まで含めて判定します。</p>
        <input id="shareName" placeholder="あなたの呼び名" value="${esc(name)}" maxlength="20">
      </div>
      <div class="panel">
        <h2>はじめて使う人</h2>
        <p class="note">わが家の本棚を作り、招待リンクを同居人に送ります。</p>
        <button id="createHome">わが家の本棚を作る</button>
      </div>
      <div class="panel">
        <h2>招待された人</h2>
        <p class="note">送られてきた招待リンクを開くか、招待コードを入力してください。</p>
        <input id="joinCode" placeholder="招待コード（例：ABCD-EFGH-JKLM-NPQR）" autocomplete="off" autocapitalize="characters">
        <button id="joinHome" class="secondary">参加する</button>
      </div>`;
    const pending = sessionStorage.getItem("pendingJoin");
    if (pending) $("joinCode").value = fmtCode(pending);
    $("createHome").onclick = () => startHome("create");
    $("joinHome").onclick = () => startHome("join");
    return;
  }
  const h = share.household;
  const names = (h.members || []).map(u => {
    const n = (h.names || {})[u] || "（名前なし）";
    const d = (h.devices || {})[u];
    const seen = d && d.seen && d.seen.toMillis ? `・最後に開いた日 ${fmtDay(d.seen.toMillis())}` : "";
    const dev = u === share.uid ? `この端末（${esc(deviceLabel())}）` : d ? `${esc(d.label)}${seen}` : "端末情報なし（しばらく開かれていません）";
    const btn = u === share.uid ? "" : `<button class="small danger" data-remove="${esc(u)}">外す</button>`;
    return `<li><div class="mname">${esc(n)}${u === share.uid ? "（自分）" : ""}</div><div class="mdev">${dev}</div>${btn}</li>`;
  }).join("") || "<li>読み込み中…</li>";
  const [cls, text] = statusText[share.status] || ["wait", "接続しています…"];
  el.innerHTML = `
    <div class="panel">
      <h2>🏠 わが家の本棚</h2>
      <p class="note">メンバー</p><ul class="members">${names}</ul>
      <p class="sync ${cls}">${text}</p>
      <p class="note">わが家の本：${share.books.filter(b => !isWant(b)).length}冊</p>
    </div>
    <div class="panel">
      <h2>同居人を招待する</h2>
      <p class="note">このリンクを送り、相手のスマホで開いてもらってください。機種変更などでこのアプリのデータが消えたときも、同じコードで入り直せます。</p>
      <div class="code">${fmtCode(h.id)}</div>
      <button id="sendInvite">招待リンクを送る</button>
    </div>
    <div class="panel">
      <button id="leaveHome" class="danger">わが家の本棚から抜ける</button>
      <p class="note">抜けても本棚の本は消えません。招待コードがあれば、また参加できます。</p>
    </div>`;
  el.querySelectorAll("[data-remove]").forEach(b => b.onclick = async () => {
    const u = b.dataset.remove, n = (h.names || {})[u] || "名前なし";
    if (!confirm(`「${n}」（${((h.devices || {})[u] || {}).label || "端末情報なし"}）をメンバーから外しますか？\nその端末では、わが家の本が見られなくなります。登録した本は消えません。\n外したあとも、招待コードがあればまた参加できます。`)) return;
    try { await withTimeout(share.backend.removeMember(u, n), 10000); toast("外しました"); }
    catch (_) { toast("外せませんでした。ネットにつながっているか確かめてください"); }
  });
  $("sendInvite").onclick = async () => {
    const url = joinUrl(h.id);
    try {
      if (navigator.share) await navigator.share({ title: "my本棚への招待", text: "わが家の本棚に参加してください", url });
      else { await navigator.clipboard.writeText(url); toast("招待リンクをコピーしました"); }
    } catch (e) { if (e.name !== "AbortError") toast("送れませんでした"); }
  };
  $("leaveHome").onclick = async () => {
    if (!confirm("わが家の本棚から抜けますか？\nこのスマホでは、わが家の本が表示されなくなります。")) return;
    try { await withTimeout(share.backend.leaveHousehold((h.names || {})[share.uid] || localStorage.getItem(NAME_KEY) || ""), 10000); } catch (_) {}
    setHome(null);
    toast("抜けました");
  };
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}
async function startHome(kind) {
  const name = $("shareName").value.trim();
  if (!name) { toast("呼び名を入力してください"); $("shareName").focus(); return; }
  if (!navigator.onLine) { toast("ネットにつながっているときに操作してください"); return; }
  localStorage.setItem(NAME_KEY, name);
  let id;
  try {
    if (kind === "create") {
      id = await withTimeout(share.backend.createHousehold(name), 15000);
    } else {
      const code = share.backend.normalizeCode($("joinCode").value);
      if (code.length < 16) { toast("招待コードが短すぎます"); return; }
      id = await withTimeout(share.backend.joinHousehold(code, name), 15000);
    }
  } catch (e) {
    toast(kind === "join" ? "参加できませんでした。招待コードを確かめてください" : "作れませんでした。時間をおいて試してください");
    return;
  }
  sessionStorage.removeItem("pendingJoin");
  setHome(id);
  toast(kind === "create" ? "わが家の本棚を作りました" : "わが家の本棚に参加しました");
  // 相手の本が届くのを少し待ってから、重複を避けて移す
  setTimeout(offerMoveLocal, kind === "join" ? 2500 : 300);
}
// 自分だけの本棚にある本を、わが家の本棚に移すか聞く
async function offerMoveLocal() {
  const mine = await localAll();
  if (!mine.length || !canWriteHome()) return;
  if (!confirm(`自分の本棚にある${mine.length}冊を、わが家の本棚に移しますか？\n（移さなかった本は「🔒 自分だけ」として残り、同居人には見えません）`)) return;
  const shared = new Set(share.books.map(b => b.isbn).filter(Boolean));
  let moved = 0, dup = 0;
  for (const b of mine) {
    if (b.isbn && shared.has(b.isbn)) { dup++; } // 同居人がすでに登録している本は重複させない
    else { await putBook({ ...b, shelfId: homeId(), addedBy: share.uid, updatedAt: Date.now() }); moved++; }
    await localDelete(b.id);
  }
  toast(`${moved}冊を移しました${dup ? `（${dup}冊は登録済みでした）` : ""}`);
  onSharedChanged();
}
function setHome(id) {
  if (id) {
    localStorage.setItem(HOME_KEY, id);
    share.household = { id, names: {}, members: [] };
  } else {
    localStorage.removeItem(HOME_KEY);
    share.household = null;
  }
  share.books = []; share.booksLoaded = false; share.status = "";
  if (share.backend) share.backend.watch(id);
  $("privateAddRow").classList.toggle("hidden", !privateRowVisible());
  onSharedChanged();
}

async function initShare() {
  // 共有中なら、つながる前から「わが家の本棚に入っている」扱いにしておく
  const saved = localStorage.getItem(HOME_KEY);
  if (saved) share.household = { id: saved, names: {}, members: [] };
  // 招待リンクから開いたとき
  const join = new URLSearchParams(location.search).get("join");
  if (join) {
    history.replaceState(null, "", location.pathname);
    if (!saved) { sessionStorage.setItem("pendingJoin", join.toUpperCase()); setTab("share"); toast("呼び名を入れて「参加する」を押してください"); }
  }
  if (!firebaseConfig) return;
  try {
    share.backend = await import("./firebase-backend.js");
    share.uid = await share.backend.init(firebaseConfig, {
      onBooks(books) { share.books = books; share.booksLoaded = true; onSharedChanged(); },
      onHousehold(h, fromCache) {
        if (h) {
          share.household = h;
          if (!fromCache && share.touched !== h.id) { share.touched = h.id; share.backend.touchDevice(deviceLabel()); }
          onSharedChanged(); return;
        }
        if (!fromCache && homeId()) { setHome(null); toast("わが家の本棚から外れました"); }
      },
      onStatus(s) { share.status = s; if (tab === "share") renderShare(); },
    });
    if (!share.uid) throw new Error("signin");
    if (homeId()) share.backend.watch(homeId());
  } catch (e) {
    share.loadFailed = true;
  }
  if (tab === "share") renderShare();
  $("privateAddRow").classList.toggle("hidden", !privateRowVisible());
  refreshCount();
}

// ================= カメラとバーコード読み取り =================
let detector = null, stream = null, timer = null, lastCode = "", lastAt = 0;
async function getDetector() {
  if (detector) return detector;
  if ("BarcodeDetector" in window) {
    try {
      const fmts = await window.BarcodeDetector.getSupportedFormats();
      if (fmts.includes("ean_13")) return (detector = new window.BarcodeDetector({ formats: ["ean_13"] }));
    } catch (_) {}
  }
  // iPhone など標準機能がない端末用（ZXing を WebAssembly で動かすライブラリ）
  const mod = await import("https://cdn.jsdelivr.net/npm/barcode-detector@3.2.6/dist/es/ponyfill.js");
  return (detector = new mod.BarcodeDetector({ formats: ["ean_13"] }));
}
async function startCamera() {
  statusEl.textContent = "カメラを準備しています…";
  try {
    const det = await getDetector();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
    });
    const video = $("video");
    video.srcObject = stream;
    await video.play();
    $("viewer").classList.add("on");
    $("startBtn").classList.add("hidden");
    $("stopBtn").classList.remove("hidden");
    statusEl.textContent = "バーコードを枠に合わせてください";
    timer = setInterval(async () => {
      if (busy || video.readyState < 2) return;
      try {
        for (const c of await det.detect(video)) {
          const isbn = normalizeIsbn(c.rawValue);
          if (!isbn) continue; // 下の段（192…の価格コード）は無視
          const now = Date.now();
          if (isbn === lastCode && now - lastAt < 4000) return; // 同じ本の連続読み取りを防ぐ
          lastCode = isbn; lastAt = now;
          const f = $("flash"); f.classList.add("go"); setTimeout(() => f.classList.remove("go"), 30);
          if (navigator.vibrate) navigator.vibrate(80);
          handleIsbn(isbn);
          return;
        }
      } catch (_) {}
    }, 200);
  } catch (e) {
    statusEl.textContent = e && e.name === "NotAllowedError"
      ? "カメラの使用が許可されませんでした。ブラウザの設定でカメラを許可してください。"
      : `カメラを起動できませんでした（${e && (e.name || e.message)}）`;
  }
}
function stopCamera() {
  clearInterval(timer); timer = null;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  $("viewer").classList.remove("on");
  $("startBtn").classList.remove("hidden");
  $("stopBtn").classList.add("hidden");
}
$("startBtn").onclick = startCamera;
$("stopBtn").onclick = () => { stopCamera(); statusEl.textContent = ""; };
document.addEventListener("visibilitychange", () => { if (document.hidden && stream) stopCamera(); });

// ================= 起動 =================
setTab("check");
refreshCount();
initShare();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
// ================= 試作版：同居人がいる状態を見本データで再現 =================
share.uid = "me-demo";
share.household = { id: "demo", members: ["me-demo", "partner-demo"], formerNames: { "old-partner": "同居人（見本）" }, names: { "me-demo": localStorage.getItem("myName") || "自分", "partner-demo": "同居人（見本）" } };
const sample = (isbn, title, author, publisher, daysAgo) => ({ id: isbn, isbn, title, author, publisher, pubdate: "", cover: `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg`,
  source: "見本", memo: "", shelfId: "demo", addedBy: "partner-demo", list: "want", createdAt: Date.now() - daysAgo * 864e5, updatedAt: 0 });
share.books = [sample("9784167158057", "火花", "又吉直樹", "文藝春秋", 3), sample("9784087603255", "人間失格", "太宰治", "集英社", 10), { ...sample("9784003101018", "坊っちゃん", "夏目漱石", "岩波書店", 1), addedBy: "me-demo" }];
// 本棚の見本（わが家の本）
const owned = (isbn, title, author, publisher, by, daysAgo) => ({ ...sample(isbn, title, author, publisher, daysAgo), addedBy: by, list: undefined });
share.books.push(owned("9784101010014", "こころ", "夏目漱石", "新潮社", "partner-demo", 30), owned("9784101092058", "斜陽", "太宰治", "新潮社", "me-demo", 20), owned("9784062748681", "容疑者Xの献身", "東野圭吾", "文藝春秋", "partner-demo", 5));
share.booksLoaded = true;
// 試作版の「共有先」はこの画面の中だけ（開き直すと見本に戻る）
share.backend = { putBook() {}, deleteBook() {}, putMany() {} };

