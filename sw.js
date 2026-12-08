const CACHE = "swingmate-v53";
const CORE = ["./?v=53", "./manifest.json?v=41", "./icon-192.png?v=41", "./icon-512.png?v=41", "./apple-touch-icon.png?v=41",
  "./icon-maskable-512.png?v=41", "./payslip.mjs?v=46", "./flight-import.mjs?v=44",
  "./shift-tools.js?v=53", "./today-tools.js?v=50", "./smoko-push.js?v=53", "./finances.js?v=49",
  "./finance-scan.js?v=49", "./cycle-notes.js?v=49", "./partner-sync.js?v=49"];
/* Optional: a failure here (or a redirect, e.g. /iphone-sharing.html -> /iphone-sharing) must not break install. */
const OPTIONAL = ["./iphone-sharing", "./privacy", "./fonts/inter-latin-wght-normal.woff2", "./vendor/pdfjs/pdf.min.mjs", "./vendor/pdfjs/pdf.worker.min.mjs"];

/* Keep versioned modules paired with their page. Other static entries share one key per path. */
function cacheKey(url) {
  if (url.pathname.endsWith(".mjs") || (url.pathname.endsWith(".js") && url.searchParams.has("v"))) return new Request(url.href);
  return new Request(url.origin + url.pathname);
}

self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(CACHE).then(async c => {
      await Promise.all(CORE.map(async u => {
        const res = await fetch(new Request(u, { cache: "reload" }));
        if (!res.ok || res.redirected) throw new Error("precache failed: " + u);
        await c.put(cacheKey(new URL(u, self.location.href)), res);
      }));
      await Promise.allSettled(OPTIONAL.map(async u => {
        const res = await fetch(new Request(u, { cache: "reload" }));
        if (res.ok && !res.redirected) await c.put(cacheKey(new URL(u, self.location.href)), res);
      }));
    }).then(() => self.skipWaiting())
  );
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
  const key = cacheKey(url);
  const shell = e.request.mode === "navigate" && url.pathname === scope.pathname;
  if (shell) url.searchParams.set("v", CACHE.slice("swingmate-v".length));
  e.respondWith(
    fetch(shell ? url.href : e.request, e.request.mode === "navigate" ? { cache: "no-cache" } : undefined).then(res => {
      if (res.ok && res.type === "basic" && !res.redirected) {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(key, clone));
      }
      return res;
    }).catch(() => caches.match(key).then(hit => hit || (e.request.mode === "navigate" ? caches.match(cacheKey(new URL("./", scope))) : undefined)))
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
      tag: data.tag || undefined,
      icon: "./icon-192.png?v=41",
      badge: "./icon-192.png?v=41",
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
