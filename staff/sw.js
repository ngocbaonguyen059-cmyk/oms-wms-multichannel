const VERSION='oms-staff-shell-v21';
const FILES=['/staff/','/staff/index.html','/staff/styles.css','/staff/app.js','/staff/scanner.js','/staff/vendor/zxing.min.js',
  '/src/vi-i18n.js','/src/server-auth.js','/src/server-account-ui.js','/src/server-live-map.js','/src/icons.js','/src/offline-store.js','/src/offline-queue.js','/src/live-events.js','/src/scan-audio.js','/warehouse-editor/model.js','/warehouse-editor/render.js','/warehouse-editor/floor-grid.js','/warehouse-editor/auth-ui.js','/warehouse-editor/auth-ui.css','/favicon.svg'];
self.addEventListener('install',event=>event.waitUntil(caches.open(VERSION).then(cache=>cache.addAll(FILES))));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('oms-staff-shell-')&&k!==VERSION).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  if(event.request.method!=='GET'||url.origin!==self.location.origin||!FILES.includes(url.pathname))return;
  // Never cache APIs, login responses, cookies, or another origin.
  event.respondWith(fetch(event.request).then(response=>{
    if(response.ok){const copy=response.clone();event.waitUntil(caches.open(VERSION).then(cache=>cache.put(url.pathname,copy)));}
    return response;
  }).catch(()=>caches.match(url.pathname)));
});
