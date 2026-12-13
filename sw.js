/* Service worker: guarda os arquivos do app para funcionar sem internet.
 * Ao alterar qualquer arquivo do app, aumente a versão abaixo. */
const CACHE = 'flashcards-v15';
const FILES = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'parser.js',
  'srs.js',
  'charts.js',
  'sync.js',
  'manifest.webmanifest',
  'lib/pdf.min.js',
  'lib/pdf.worker.min.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Só guarda respostas reais do app (nunca a tela de login, um 401 ou um redirecionamento)
const cacheable = (res) => res && res.ok && !res.redirected && res.type === 'basic';

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // Login, logout e API sempre vão direto ao servidor
  if (/^\/(login|logout|api\/)/.test(url.pathname)) return;

  // Abrir o app: primeiro o servidor (que confere o login); sem internet, usa a cópia guardada
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (cacheable(res)) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put('./', copy));
          }
          return res;
        })
        .catch(async () => (await caches.match(req, { ignoreSearch: true })) || caches.match('./'))
    );
    return;
  }

  // Demais arquivos: com internet, sempre a versão do servidor (assim uma atualização aparece na hora);
  // sem internet, a cópia guardada
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (cacheable(res)) cache.put(req, res.clone());
        else if (!res.ok) return (await cache.match(req, { ignoreSearch: true })) || res;
        return res;
      } catch {
        const cached = await cache.match(req, { ignoreSearch: true });
        return cached || Response.error();
      }
    })
  );
});
