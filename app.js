import { normalizeIsbn, lookupIsbn, findSimilar, mergeBooks } from "./lib.js";

// ================= 保存（ブラウザ内の IndexedDB） =================
const DB_NAME = "my-bookshelf", STORE = "books";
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
const allBooks = () => tx("readonly", s => s.getAll());
const putBook = (b) => tx("readwrite", s => s.put(b));
const deleteBook = (id) => tx("readwrite", s => s.delete(id));
async function findByIsbn(isbn) {
  const list = await tx("readonly", s => s.index("isbn").getAll(isbn));
  return list[0] || null;
}

// 共有を見据えて、どの本棚・誰が・いつ を最初から記録しておく
function newBook(info, extra = {}) {
  const now = Date.now();
  return {
    id: info.isbn || `manual-${now}-${Math.random().toString(36).slice(2, 7)}`,
    isbn: info.isbn || "",
    title: info.title, author: info.author || "", publisher: info.publisher || "",
    pubdate: info.pubdate || "", cover: info.cover || "", source: info.source || "手入力",
    memo: info.memo || "",
    shelfId: "my", addedBy: "me", createdAt: now, updatedAt: now, ...extra,
  };
}

// ================= 画面の部品 =================
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const statusEl = $("status"), resultEl = $("result");
let mode = "check", busy = false;

function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove("show"), 2200);
}
function coverHtml(b) {
  return b.cover
    ? `<img class="cover" src="${esc(b.cover)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=noimg>表紙<br>なし</div>'">`
    : `<div class="noimg">表紙<br>なし</div>`;
}
function bookCard(b, actions = "") {
  const sub = [b.publisher, b.pubdate].filter(Boolean).join("・");
  return `<div class="card">${coverHtml(b)}<div class="body">
    <h2>${esc(b.title)}</h2>
    <div class="meta">${b.author ? esc(b.author) + "<br>" : ""}${sub ? esc(sub) + "<br>" : ""}${b.isbn ? "ISBN " + esc(b.isbn) : "ISBNなし"}${b.memo ? "<br>📝 " + esc(b.memo) : ""}</div>
    ${actions ? `<div class="actions">${actions}</div>` : ""}
  </div></div>`;
}
function fmtDay(ms) { const d = new Date(ms); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; }

async function refreshCount() {
  const n = (await allBooks()).length;
  $("count").textContent = `${n}冊`;
}

// ================= タブ =================
const hints = {
  check: "本屋で、その本をもう持っているか確かめます（圏外でも使えます）",
  add: "家の本を次々スキャンすると、そのまま本棚に登録されます",
};
function setTab(tab) {
  document.querySelectorAll(".tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  const scan = tab !== "shelf";
  $("scanArea").classList.toggle("hidden", !scan);
  $("shelfArea").classList.toggle("hidden", scan);
  if (scan) {
    mode = tab;
    $("modeHint").textContent = hints[tab];
    $("manualAddOpen").classList.toggle("hidden", tab !== "add");
    resultEl.innerHTML = ""; statusEl.textContent = "";
  } else {
    stopCamera();
    renderShelf();
  }
}
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => setTab(b.dataset.tab));

// ================= スキャン結果の処理 =================
async function handleIsbn(isbn) {
  if (busy) return;
  busy = true;
  try {
    if (mode === "check") await checkFlow(isbn);
    else await addFlow(isbn);
  } finally {
    busy = false;
    refreshCount();
  }
}

async function checkFlow(isbn) {
  const owned = await findByIsbn(isbn);
  if (owned) {
    statusEl.textContent = "";
    resultEl.innerHTML = `<div class="verdict have"><div class="big">✓ 持ってます</div>
      <div class="small">${fmtDay(owned.createdAt)} に登録</div></div>${bookCard(owned)}`;
    return;
  }
  // 持っていない。ネットがあれば書籍情報を調べ、似たタイトルの本がないか確かめる
  resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
    <div class="small">似た本がないか調べています…</div></div>`;
  const info = navigator.onLine ? await lookupIsbn(isbn) : null;
  if (!info) {
    resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
      <div class="small">${navigator.onLine ? "書籍情報が見つからず、似た本は確かめられませんでした" : "圏外のため、似たタイトルの本は確かめられませんでした"}<br>ISBN ${isbn}</div></div>`;
    return;
  }
  const similar = findSimilar(await allBooks(), info);
  const addBtn = `<button class="small" data-add>買ったので登録する</button>`;
  if (similar.length) {
    resultEl.innerHTML = `<div class="verdict similar"><div class="big">⚠ 似た本を持っています</div>
      <div class="small">この本自体は未登録ですが、同じタイトルの別の版かもしれません</div></div>
      <h3>スキャンした本</h3>${bookCard(info, addBtn)}
      <h3>持っている本</h3>${similar.map(b => bookCard(b)).join("")}`;
  } else {
    resultEl.innerHTML = `<div class="verdict none"><div class="big">持っていません</div>
      <div class="small">似たタイトルの本もありません</div></div>${bookCard(info, addBtn)}`;
  }
  resultEl.querySelector("[data-add]").onclick = async (e) => {
    await putBook(newBook(info));
    e.target.outerHTML = `<span class="meta">✓ 本棚に登録しました</span>`;
    refreshCount();
  };
}

async function addFlow(isbn) {
  const owned = await findByIsbn(isbn);
  if (owned) {
    statusEl.textContent = "この本はもう登録されています";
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
  await putBook(book);
  statusEl.textContent = "本棚に登録しました。続けてスキャンできます";
  resultEl.innerHTML = bookCard(book, `<button class="small danger" data-undo>取り消す</button>`);
  resultEl.querySelector("[data-undo]").onclick = async () => {
    await deleteBook(book.id);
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
let editingId = null;
function openEdit(book, preset = {}) {
  editingId = book ? book.id : null;
  const f = $("editForm");
  const src = book || preset;
  for (const k of ["title", "author", "publisher", "isbn", "memo"]) f.elements[k].value = src[k] || "";
  f.elements.isbn.disabled = !!book; // 登録済みの本のISBNは変えない（IDに使っているため）
  $("editTitle").textContent = book ? "本の情報を編集" : "手入力で登録";
  $("editDialog").returnValue = "";
  $("editDialog").showModal();
}
$("manualAddOpen").onclick = () => openEdit(null);
$("editDialog").addEventListener("close", async () => {
  if ($("editDialog").returnValue !== "save") return;
  const f = $("editForm");
  const v = Object.fromEntries(["title", "author", "publisher", "isbn", "memo"].map(k => [k, f.elements[k].value.trim()]));
  if (!v.title) return;
  if (editingId) {
    const cur = (await allBooks()).find(b => b.id === editingId);
    if (!cur) return;
    await putBook({ ...cur, title: v.title, author: v.author, publisher: v.publisher, memo: v.memo, updatedAt: Date.now() });
    toast("保存しました");
    renderShelf();
  } else {
    let isbn = "";
    if (v.isbn) {
      isbn = normalizeIsbn(v.isbn);
      if (!isbn) { toast("ISBNの形が正しくないため、ISBNなしで登録しました"); isbn = ""; }
      else if (await findByIsbn(isbn)) { toast("このISBNの本はもう登録されています"); return; }
    }
    const book = newBook({ ...v, isbn, cover: isbn ? `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg` : "" });
    await putBook(book);
    toast("本棚に登録しました");
    if (!$("shelfArea").classList.contains("hidden")) renderShelf();
    else { statusEl.textContent = "本棚に登録しました"; resultEl.innerHTML = bookCard(book); }
  }
  refreshCount();
});

// ================= 本棚の一覧 =================
async function renderShelf() {
  const books = await allBooks();
  const q = $("search").value.trim().normalize("NFKC").toLowerCase();
  let list = q ? books.filter(b => `${b.title} ${b.author} ${b.publisher} ${b.memo}`.normalize("NFKC").toLowerCase().includes(q)) : books;
  const sort = $("sort").value;
  const coll = new Intl.Collator("ja");
  if (sort === "new") list.sort((a, b) => b.createdAt - a.createdAt);
  if (sort === "title") list.sort((a, b) => coll.compare(a.title, b.title));
  if (sort === "author") list.sort((a, b) => coll.compare(a.author || "ん", b.author || "ん"));

  const ul = $("list");
  if (!books.length) {
    ul.innerHTML = `<li class="empty">まだ本が登録されていません。<br>「＋ 登録」タブで本のバーコードをスキャンしてください。</li>`;
  } else if (!list.length) {
    ul.innerHTML = `<li class="empty">「${esc(q)}」に当てはまる本はありません</li>`;
  } else {
    ul.innerHTML = list.map(b => `<li>${bookCard(b,
      `<button class="small secondary" data-edit="${esc(b.id)}">編集</button>
       <button class="small danger" data-del="${esc(b.id)}">削除</button>`)}</li>`).join("");
  }
  ul.querySelectorAll("[data-edit]").forEach(el => el.onclick = () => openEdit(books.find(b => b.id === el.dataset.edit)));
  ul.querySelectorAll("[data-del]").forEach(el => el.onclick = async () => {
    const b = books.find(x => x.id === el.dataset.del);
    if (!confirm(`「${b.title}」を本棚から削除しますか？`)) return;
    await deleteBook(b.id);
    toast("削除しました");
    renderShelf(); refreshCount();
  });
  const last = localStorage.getItem("lastBackup");
  $("lastBackup").textContent = last ? `最後に書き出した日：${fmtDay(Number(last))}` : "まだ書き出していません";
}
$("search").addEventListener("input", renderShelf);
$("sort").addEventListener("change", renderShelf);

// ================= 書き出し・取り込み =================
$("exportBtn").onclick = async () => {
  const books = await allBooks();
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
    localStorage.setItem("lastBackup", String(Date.now()));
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
    const { books, added, updated } = mergeBooks(await allBooks(), data.books);
    if (!confirm(`${added}冊を追加、${updated}冊を更新します。よろしいですか？`)) return;
    await tx("readwrite", s => { books.forEach(b => s.put(b)); });
    toast(`取り込みました（追加${added}冊・更新${updated}冊）`);
    renderShelf(); refreshCount();
  } catch (_) {
    toast("my本棚のバックアップファイルではないようです");
  }
};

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
// ブラウザがデータを勝手に消さないようにお願いする（対応ブラウザのみ）
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
// 圏外でも開けるようにする
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
