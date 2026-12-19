/*
 * Service Worker for md-reader offline reading, audio playback and read-along.
 *
 * Caches:
 *  - mdv-shell-v1: app shell (index.php, CSS, JS, pinned CDN libs & fonts).
 *  - mdv-pages-v1: explicitly saved pages (HTML fragments, audio, VTT, images).
 *
 * Audio files are stored as full 200 OK responses; incoming Range requests are
 * answered with synthesized 206 Partial Content responses so seeking and
 * Safari/iOS playback work completely offline.
 */
'use strict';

var SHELL_CACHE = 'mdv-shell-v1';
var PAGES_CACHE = 'mdv-pages-v1';

var LOCAL_SHELL = [
  '',
  'style.css',
  'app.js',
  'player.js',
  'offline.js'
];

var CDN_SHELL = [
  'https://unpkg.com/htmx.org@2.0.4/dist/htmx.min.js',
  'https://cdn.jsdelivr.net/npm/marked@15.0.7/marked.min.js',
  'https://cdn.jsdelivr.net/npm/dompurify@3.2.4/dist/purify.min.js'
];

function scopeUrl(rel) {
  return new URL(rel, self.registration.scope).href;
}

function isStaticShellPath(url) {
  for (var i = 1; i < LOCAL_SHELL.length; i++) {
    if (url.href === scopeUrl(LOCAL_SHELL[i])) return true;
  }
  return false;
}

function isCdnAsset(url) {
  if (CDN_SHELL.indexOf(url.href) >= 0) return true;
  return url.origin === 'https://cdn.jsdelivr.net' &&
    url.pathname.indexOf('/npm/@fontsource/opendyslexic@') === 0;
}

function isRootNav(url) {
  var root = new URL('./', self.registration.scope);
  var idx = new URL('index.php', self.registration.scope);
  return (url.href === root.href || url.href === idx.href) && !url.search;
}

function isAppNav(url) {
  var base = url.origin + url.pathname;
  return base === scopeUrl('') || base === scopeUrl('index.php') || base === scopeUrl('api.php');
}

// Race a network fetch against a timeout when a cached fallback is available,
// so a weak connection or captive portal falls back instead of hanging.
function fetchWithTimeout(req, ms) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; reject(new Error('Timeout')); }
    }, ms);
    fetch(req).then(function (res) {
      if (!done) { done = true; clearTimeout(timer); resolve(res); }
    }, function (err) {
      if (!done) { done = true; clearTimeout(timer); reject(err); }
    });
  });
}

// A response that followed a redirect can't answer a navigation (the browser
// rejects it), so store a plain copy instead.
function plain(res) {
  if (!res.redirected) return Promise.resolve(res);
  return res.blob().then(function (body) {
    return new Response(body, { status: res.status, statusText: res.statusText, headers: bodyHeaders(res.headers) });
  });
}

// Headers for a rebuilt body: the stored length / encoding no longer describe it.
function bodyHeaders(src) {
  var h = new Headers(src);
  h.delete('Content-Length');
  h.delete('Content-Encoding');
  return h;
}

// Requests made with cache: 'no-cache' / 'reload' (offline.js re-saving a page)
// must reach the network rather than be answered from the offline copy.
function wantsFresh(req) {
  return req.cache === 'no-cache' || req.cache === 'reload' || req.cache === 'no-store';
}

// ---- Install & activate ---------------------------------------------------

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(function (cache) {
      var tasks = LOCAL_SHELL.map(function (rel) {
        var url = scopeUrl(rel);
        return fetch(url, { credentials: 'same-origin', cache: 'no-cache' })
          .then(function (res) { if (res.ok) return plain(res).then(function (r) { return cache.put(url, r); }); })
          .catch(function () { /* ignore individual failures */ });
      }).concat(CDN_SHELL.map(function (url) {
        return fetch(url, { mode: 'cors', credentials: 'omit' })
          .then(function (res) { if (res.ok) return cache.put(url, res); })
          .catch(function () { /* ignore if offline or self-hosted */ });
      }));
      return Promise.all(tasks);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k.indexOf('mdv-') === 0 && k !== SHELL_CACHE && k !== PAGES_CACHE) return caches.delete(k);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

// ---- Byte-range synthesis for cached audio --------------------------------

function parseRange(header, total) {
  var m = String(header || '').trim().match(/^bytes=(\d{0,19})-(\d{0,19})$/);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  var start, end;
  if (m[1] === '') {
    var suffix = parseInt(m[2], 10);
    start = suffix === 0 ? total : Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? total - 1 : Math.min(parseInt(m[2], 10), total - 1);
  }
  if (start >= total || start > end) return { invalid: true, total: total };
  return { start: start, end: end, total: total };
}

function rangeResponse(cached, rangeHeader) {
  return cached.blob().then(function (blob) {
    var total = blob.size;
    var r = parseRange(rangeHeader, total);
    if (!r) return new Response(blob, { status: 200, headers: cached.headers });
    if (r.invalid) {
      return new Response(null, {
        status: 416,
        statusText: 'Range Not Satisfiable',
        headers: { 'Content-Range': 'bytes */' + total }
      });
    }
    var slice = blob.slice(r.start, r.end + 1);
    var headers = new Headers();
    var ct = cached.headers.get('Content-Type');
    if (ct) headers.set('Content-Type', ct);
    headers.set('Content-Range', 'bytes ' + r.start + '-' + r.end + '/' + total);
    headers.set('Content-Length', String(r.end - r.start + 1));
    headers.set('Accept-Ranges', 'bytes');
    return new Response(slice, {
      status: 206,
      statusText: 'Partial Content',
      headers: headers
    });
  });
}

function offlineNoticeResponse() {
  var html = '<article class="doc notice">'
    + '<h1>Offline</h1>'
    + '<p>This page hasn’t been saved for offline reading. '
    + 'Pages marked with a checkmark in the sidebar are available offline.</p>'
    + '</article>';
  return new Response(html, {
    status: 404,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// ---- Fetch interception ---------------------------------------------------

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url = new URL(req.url);

  // 1. Pinned CDN scripts and OpenDyslexic fonts: cache-first.
  if (isCdnAsset(url)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(function (cache) {
        return cache.match(req.url).then(function (hit) {
          if (hit) return hit;
          return fetch(req).then(function (res) {
            if (res.ok) event.waitUntil(cache.put(req.url, res.clone()));
            return res;
          });
        });
      })
    );
    return;
  }

  // Only handle requests inside this app's scope from here on.
  if (url.origin !== self.location.origin) return;
  if (url.href.indexOf(self.registration.scope) !== 0) return;

  // 2. API requests (before navigation: a linked image opened offline is a navigation too).
  var apiHref = scopeUrl('api.php');
  if (url.origin + url.pathname === apiHref) {
    var action = url.searchParams.get('action');

    // Document fragment: network-first (refreshing cached copy if saved), cache fallback offline.
    // (Opening a fragment URL directly is a navigation: that's left to the page handler below.)
    if (action === 'render' && req.mode !== 'navigate') {
      event.respondWith(
        caches.open(PAGES_CACHE).then(function (cache) {
          return cache.match(req.url, { ignoreVary: true }).then(function (hit) {
            var net = hit ? fetchWithTimeout(req, 6000) : fetch(req);
            return net.then(function (res) {
              if (res.ok && hit) event.waitUntil(cache.put(req.url, res.clone()));
              return res;
            }).catch(function () {
              return hit || offlineNoticeResponse();
            });
          });
        })
      );
      return;
    }

    // Assets (audio, VTT, images): serve from offline cache if saved (with Range support).
    if (action === 'asset') {
      event.respondWith(
        caches.open(PAGES_CACHE).then(function (cache) {
          if (wantsFresh(req)) return fetch(req);
          return cache.match(req.url, { ignoreVary: true }).then(function (hit) {
            if (hit) {
              var range = req.headers.get('range');
              return range ? rangeResponse(hit, range) : hit;
            }
            return fetch(req);
          });
        })
      );
      return;
    }

    if (req.mode !== 'navigate') return;
  }

  // 3. Navigation (revisiting the site or a ?file=... URL): network-first, shell fallback.
  if (req.mode === 'navigate' && isAppNav(url)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(function (c) {
        return c.match(scopeUrl('')).then(function (shell) {
          var net = shell ? fetchWithTimeout(req, 6000) : fetch(req);
          return net.then(function (res) {
            if (res.ok && !res.redirected && isRootNav(url)) {
              event.waitUntil(c.put(scopeUrl(''), res.clone()));
            }
            return res;
          }).catch(function () {
            if (!shell) {
              return new Response('Offline — no cached pages available.', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
              });
            }
            // Flag the stand-in page so offline.js swaps in the requested document.
            return shell.text().then(function (html) {
              return new Response(html.replace('<body ', '<body data-offline-shell '), {
                status: 200,
                headers: bodyHeaders(shell.headers)
              });
            });
          });
        });
      })
    );
    return;
  }

  // 4. App shell static files (style.css, app.js, player.js, offline.js): network-first, cache fallback.
  if (isStaticShellPath(url)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(function (cache) {
        return fetch(req).then(function (res) {
          if (res.ok) event.waitUntil(cache.put(req.url, res.clone()));
          return res;
        }).catch(function () {
          return cache.match(req.url).then(function (hit) { return hit || Response.error(); });
        });
      })
    );
  }
});
