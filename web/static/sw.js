/*
 * Service worker mínimo: guarda a casca do app para abrir rápido e funcionar com rede instável.
 * - /api/* NUNCA passa pelo cache (progresso, ZIPs e playlists são sempre do servidor).
 * - Navegação (HTML): rede primeiro, cache só se estiver offline — atualizações chegam na hora.
 * - Arquivos com hash do Vite (/assets/*): cache primeiro (o nome muda a cada build).
 */
const CACHE = "mp3dl-shell-v1";
const SHELL = ["/", "/favicon.svg", "/manifest.webmanifest", "/theme-init.js"];

self.addEventListener("install", (event) => {
    event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

    if (req.mode === "navigate") {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res.ok) {
                        const copy = res.clone();
                        caches.open(CACHE).then((c) => c.put("/", copy));
                    }
                    return res;
                })
                .catch(() => caches.match("/"))
        );
        return;
    }

    if (url.pathname.startsWith("/assets/") || SHELL.includes(url.pathname) || /\/icon-\d+\.png$/.test(url.pathname)) {
        event.respondWith(
            caches.match(req).then(
                (hit) =>
                    hit ||
                    fetch(req).then((res) => {
                        if (res.ok) {
                            const copy = res.clone();
                            caches.open(CACHE).then((c) => c.put(req, copy));
                        }
                        return res;
                    })
            )
        );
    }
});
