// 「わが家の本棚」の保存先（Firebase）とのやりとりをまとめたファイル
// 画面側（app.js）はこのファイルの関数だけを使う
const V = "13.5.1";
const { initializeApp } = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`);
const { getAuth, signInAnonymously, onAuthStateChanged } = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`);
const {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, setDoc, updateDoc, deleteDoc, onSnapshot, collection, writeBatch,
  arrayUnion, arrayRemove, deleteField, serverTimestamp,
} = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-firestore.js`);

let auth, fs, uid = null, unsubHome = null, unsubBooks = null, hid = null;
let handlers = { onBooks() {}, onHousehold() {}, onStatus() {} };

// 招待コード（＝わが家の本棚のID）。紛らわしい文字（0とO、1とIなど）は使わない
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode() {
  const a = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(a, n => ALPHA[n % 32]).join("");
}
export function normalizeCode(s) { return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }

export async function init(config, h) {
  handlers = { ...handlers, ...h };
  const app = initializeApp(config);
  auth = getAuth(app);
  // 端末内にも本棚のコピーを持つ（圏外でも読める・書いた内容は後で送られる）
  fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  await new Promise((resolve) => {
    onAuthStateChanged(auth, async (user) => {
      if (user) { uid = user.uid; resolve(); return; }
      try { uid = (await signInAnonymously(auth)).user.uid; } catch (e) { handlers.onStatus("signin-failed"); }
      resolve();
    });
  });
  return uid;
}
export const myUid = () => uid;

export function watch(householdId) {
  stopWatch();
  hid = householdId;
  if (!hid) return;
  unsubHome = onSnapshot(doc(fs, "households", hid), (snap) => {
    const fromCache = snap.metadata.fromCache;
    if (!snap.exists() || !(snap.data().members || []).includes(uid)) { handlers.onHousehold(null, fromCache); return; }
    handlers.onHousehold({ id: hid, ...snap.data() }, fromCache);
  }, () => handlers.onHousehold(null, false));
  unsubBooks = onSnapshot(collection(fs, "households", hid, "books"), { includeMetadataChanges: true }, (snap) => {
    handlers.onBooks(snap.docs.map(d => d.data()));
    handlers.onStatus(snap.metadata.hasPendingWrites ? "pending" : snap.metadata.fromCache ? "cache" : "synced");
  }, () => handlers.onStatus("error"));
}
function stopWatch() {
  if (unsubHome) unsubHome(); if (unsubBooks) unsubBooks();
  unsubHome = unsubBooks = null;
}

export async function createHousehold(name) {
  const code = newCode();
  await setDoc(doc(fs, "households", code), {
    members: [uid], names: { [uid]: name }, createdAt: serverTimestamp(),
  });
  return code;
}
export async function joinHousehold(code, name) {
  // 参加できるのは「自分を名簿に足す」ことだけ（ルールで制限）。コードが違えば失敗する
  await updateDoc(doc(fs, "households", code), { members: arrayUnion(uid), [`names.${uid}`]: name });
  return code;
}
// 抜けても、登録した本の「誰が登録・誰がほしい」表示用に名前は残す
export async function leaveHousehold(name) {
  if (!hid) return;
  const id = hid;
  stopWatch(); hid = null;
  await updateDoc(doc(fs, "households", id), { members: arrayRemove(uid), [`names.${uid}`]: deleteField(), [`devices.${uid}`]: deleteField(),
    [`formerNames.${uid}`]: name || "" });
}

// この端末の種類と、最後に開いた日時を名簿に書く（同じ人が別の端末から入ったときに見分けるため）
export function touchDevice(label) {
  if (!hid) return;
  updateDoc(doc(fs, "households", hid), { [`devices.${uid}`]: { label, seen: serverTimestamp() } }).catch(() => {});
}
// ほかのメンバー（使わなくなった端末など）を名簿から外す。登録した本の「誰が登録」表示用に名前は残す
export async function removeMember(other, name) {
  if (!hid || other === uid) return;
  await updateDoc(doc(fs, "households", hid), {
    members: arrayRemove(other), [`names.${other}`]: deleteField(), [`devices.${other}`]: deleteField(),
    [`formerNames.${other}`]: name || "",
  });
}

// 書き込みは await しない：圏外でも端末内にすぐ反映され、つながったら送られる
export function putBook(book) {
  setDoc(doc(fs, "households", hid, "books", book.id), book).catch(() => handlers.onStatus("error"));
}
export function deleteBook(id) {
  deleteDoc(doc(fs, "households", hid, "books", id)).catch(() => handlers.onStatus("error"));
}
export async function putMany(books) {
  for (let i = 0; i < books.length; i += 400) {
    const b = writeBatch(fs);
    books.slice(i, i + 400).forEach(x => b.set(doc(fs, "households", hid, "books", x.id), x));
    await b.commit();
  }
}
