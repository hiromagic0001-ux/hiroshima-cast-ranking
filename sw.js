const CACHE='hiroshima-cast-v12-bakusai-profile-link-20261207';
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(['/manifest.json'])).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const requestUrl=new URL(event.request.url);
  // Never cache cross-origin API/source responses. They must remain live and
  // must not fall back to stale X-only or partial JSON after a network error.
  if(requestUrl.origin!==self.location.origin || requestUrl.pathname.startsWith('/api/'))return;
  // HTML navigation must always come from the network. Never replay a cached
  // progress screen after a new deployment.
  if(event.request.mode==='navigate'){
    event.respondWith(fetch(new Request(event.request,{cache:'no-store'})));
    return;
  }
  event.respondWith(fetch(event.request).then(response=>{
    if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy));}
    return response;
  }).catch(()=>caches.match(event.request)));
});
