// Click Bro service worker: offline fallback + icons cache.
// API / login / dashboard data kabhi cache nahi hota (hamesha network se, taaki purana ya private data na dikhe).
const CACHE = "clickbro-v1";
const OFFLINE = "/admin/offline.html";
const ASSETS = [OFFLINE, "/admin/icons/icon-192.png", "/admin/icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("clickbro-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // CDN (Tailwind, Alpine, fonts): browser khud sambhale
  if (url.pathname.startsWith("/api/")) return; // API kabhi cache nahi
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).catch(() => caches.match(OFFLINE)));
    return;
  }
  if (url.pathname.startsWith("/admin/icons/")) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
  }
});
