const CACHE = "swingmate-v30";
const ASSETS = ["./", "./index.html", "./manifest.json?v=7", "./icon-192.png?v=7", "./icon-512.png?v=7", "./apple-touch-icon.png?v=7", "./iphone-sharing.html", "./payslip.mjs"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("swingmate-") && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname) || url.pathname.startsWith(scope.pathname + "api/")) return;
  e.respondWith(
    fetch(e.request, e.request.mode === "navigate" ? { cache: "no-cache" } : undefined).then(res => {
      if (res.ok) {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});

self.addEventListener("push", e => {
  let data = { title: "SwingMate", body: "Flight update", url: "/" };
  try {
    if (e.data) data = Object.assign(data, e.data.json());
  } catch (_) {}
  e.waitUntil(
    self.registration.showNotification(data.title || "SwingMate", {
      body: data.body || "",
      icon: "./icon-192.png?v=7",
      badge: "./icon-192.png?v=7",
      data: { url: data.url || "/" }
    })
  );
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const rawUrl = (e.notification.data && e.notification.data.url) || "/";
  const targetUrl = new URL(rawUrl, self.location.origin).href;
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(async list => {
      for (const client of list) {
        if ("navigate" in client) {
          try {
            const navClient = await client.navigate(targetUrl);
            if (navClient && "focus" in navClient) return navClient.focus();
          } catch (_) {}
        }
        try { client.postMessage({ type: "SWINGMATE_OPEN_URL", url: targetUrl }); } catch (_) {}
        if ("focus" in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
