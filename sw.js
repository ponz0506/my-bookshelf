// 一度開けば圏外でも動くようにするための仕組み（Service Worker）
const VERSION = "v11";
const APP = ["./", "index.html", "style.css", "app.js", "lib.js", "config.js", "firebase-backend.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(`app-${VERSION}`).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k.startsWith("app-") && k !== `app-${VERSION}`).map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  // アプリ本体：ネットにつながれば最新版、圏外なら保存しておいた版
  if (url.origin === location.origin) {
    e.respondWith(
      // cache: "no-cache"：ブラウザが一時保存した古い版（GitHub Pagesは最大10分）を使わず、必ず新しい版を確かめる
      fetch(e.request, { cache: "no-cache" }).then(res => {
        const copy = res.clone();
        caches.open(`app-${VERSION}`).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match(e.request, { ignoreSearch: true }))
    );
    return;
  }
  // 読み取りライブラリとFirebase（バージョン固定なので、一度取れば保存したものを使う）
  if (url.hostname === "cdn.jsdelivr.net" || (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"))) {
    e.respondWith(
      caches.open("lib").then(async c => {
        const hit = await c.match(e.request);
        if (hit) return hit;
        const res = await fetch(e.request);
        if (res.ok) c.put(e.request, res.clone());
        return res;
      })
    );
  }
  // 書籍情報の検索や表紙画像はそのまま（キャッシュしない）
});
