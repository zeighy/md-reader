/*
 * Offline caching for md-reader: saves page text, images, narration audio and
 * WebVTT read-along timings into Cache Storage so pages and the site work in
 * offline / airplane mode. sw.js answers requests from that cache.
 */
(function () {
  'use strict';

  if (!('serviceWorker' in navigator) || !('caches' in window) || !window.isSecureContext) return;

  var SHELL_CACHE = 'mdv-shell-v1';
  var PAGES_CACHE = 'mdv-pages-v1';
  var INDEX_KEY = 'mdv-offline-index';
  var CONFIRM_BYTES = 25 * 1024 * 1024;   // ask before "Save all" downloads more than this

  var $ = function (id) { return document.getElementById(id); };
  var ctrl = $('offline-control');
  var summaryEl = $('offline-summary');
  var saveAllBtn = $('offline-save-all');
  var clearBtn = $('offline-clear');
  var notices = $('player-notices');

  var EXTERNAL = /^([a-z][a-z0-9+.-]*:|\/\/)/i;
  var IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
  var enabled = false;         // Service Worker registered: saving is meaningful
  var activePage = null;       // current <article class="doc">
  var savingFiles = Object.create(null);
  var toppingUp = Object.create(null);   // quiet background refresh of a saved page
  var fullLoadPending = true;            // first page came from index.php, not via sw.js
  var bulkAbort = null;
  var toastEl = null;
  var toastTimer = 0;

  // Same encoding as app.js / player.js, so Cache Storage keys match the
  // URLs the page actually requests.
  function encPath(p) { return encodeURIComponent(p).replace(/%2F/g, '/'); }
  function absUrl(rel) { return new URL(rel, location.href).href; }
  function renderUrl(file) { return absUrl('api.php?action=render&file=' + encPath(file)); }
  function assetUrl(file) { return absUrl('api.php?action=asset&file=' + encPath(file)); }
  var ASSET_PREFIX = absUrl('api.php?action=asset&file=');

  function resolveRef(baseDir, ref) {
    try {
      var u = new URL(ref, 'http://docs/' + (baseDir ? encPath(baseDir) + '/' : ''));
      var raw = u.pathname.slice(1), path;
      try { path = decodeURIComponent(raw); } catch (e) { path = raw; }
      return path;
    } catch (e) {
      return null;
    }
  }

  function fmtBytes(n) {
    if (!n || n < 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function isAbort(err) { return !!err && err.name === 'AbortError'; }
  function isQuota(err) { return !!err && (err.name === 'QuotaExceededError' || err.code === 22); }

  // ---- Index persistence --------------------------------------------------
  // Always re-read before changing it, so two open tabs don't undo each other.

  function loadIndex() {
    try {
      var raw = localStorage.getItem(INDEX_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      var out = {};
      Object.keys(parsed).forEach(function (k) {
        var e = parsed[k];
        if (e && typeof e === 'object' && Array.isArray(e.urls)) out[k] = e;
      });
      return out;
    } catch (e) {
      return {};
    }
  }

  function saveIndex(idx) {
    try { localStorage.setItem(INDEX_KEY, JSON.stringify(idx)); } catch (e) { /* quota / private */ }
  }

  function updateIndex(fn) {
    index = loadIndex();
    fn(index);
    saveIndex(index);
  }

  var index = loadIndex();

  window.addEventListener('storage', function (e) {
    if (e.key !== INDEX_KEY && e.key !== null) return;
    index = loadIndex();
    refreshAllUI();
  });

  // Every URL some saved page still needs.
  function usedUrls() {
    var used = Object.create(null);
    Object.keys(index).forEach(function (k) {
      (index[k].urls || []).forEach(function (u) { used[u] = true; });
    });
    return used;
  }

  // ---- Toast notifications ------------------------------------------------

  function showToast(text) {
    if (!notices) return;
    clearTimeout(toastTimer);
    if (toastEl) toastEl.remove();
    toastEl = document.createElement('div');
    toastEl.className = 'pl-notice pl-toast';
    var span = document.createElement('span');
    span.textContent = text;
    toastEl.appendChild(span);
    notices.appendChild(toastEl);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.remove();
      toastEl = null;
    }, 4000);
  }

  // ---- Online / offline state ---------------------------------------------

  function updateOnlineState() {
    var offline = navigator.onLine === false;
    document.body.classList.toggle('is-offline', offline);
    document.querySelectorAll('.offline-badge').forEach(function (el) {
      el.hidden = !offline;
    });
    refreshAllUI();
  }

  window.addEventListener('online', updateOnlineState);
  window.addEventListener('offline', updateOnlineState);

  // ---- Extracting local assets from a rendered fragment -------------------

  // The markdown without its YAML front matter, which isn't part of the page.
  function mdBody(md) {
    return window.mdvSplitFrontMatter ? window.mdvSplitFrontMatter(md).body : md;
  }

  // Asset URLs a rendered page needs: local images (and local image links)
  // in the document and in header.md / footer.md.
  function collectImageUrls(container, add) {
    container.querySelectorAll('[data-md]').forEach(function (block) {
      var ta = block.querySelector('textarea.md-src');
      if (!ta || !window.marked || !window.DOMPurify) return;
      var f = block.getAttribute('data-file') || '';
      var baseDir = f.indexOf('/') >= 0 ? f.slice(0, f.lastIndexOf('/')) : '';
      // A <template> is inert: nothing in it loads or runs while we look.
      var tpl = document.createElement('template');
      tpl.innerHTML = DOMPurify.sanitize(marked.parse(mdBody(ta.value)), {
        FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed'],
        ALLOW_DATA_ATTR: false
      });
      tpl.content.querySelectorAll('img[src], a[href]').forEach(function (el) {
        var isImg = el.tagName === 'IMG';
        var ref = (el.getAttribute(isImg ? 'src' : 'href') || '').trim();
        if (!ref || ref.charAt(0) === '#' || EXTERNAL.test(ref)) return;
        var p = resolveRef(baseDir, ref);
        if (!p || (!isImg && !IMAGE_EXT.test(p))) return;
        add(assetUrl(p));
      });
    });
  }

  function extractFragmentInfo(html, fallbackFile) {
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    var doc = tpl.content.querySelector('article.doc:not(.notice)');
    if (!doc) return null;
    var file = doc.getAttribute('data-file') || fallbackFile;
    var label = doc.getAttribute('data-label') || file;
    var ta = doc.querySelector('textarea.md-src');
    if (ta) {
      var m = /^\s{0,3}#\s+(.+?)\s*#*\s*$/m.exec(mdBody(ta.value));
      if (m) label = m[1];
    }
    var images = [];
    var seen = Object.create(null);
    collectImageUrls(tpl.content, function (u) {
      if (!seen[u]) { seen[u] = true; images.push(u); }
    });
    return {
      file: file,
      label: label,
      audio: doc.getAttribute('data-audio') || '',
      vtt: doc.getAttribute('data-vtt') || '',
      images: images
    };
  }

  // ---- Caching operations -------------------------------------------------

  function ensureShellCached() {
    var rootUrl = absUrl('./');
    return caches.open(SHELL_CACHE).then(function (cache) {
      return cache.match(rootUrl).then(function (hit) {
        if (hit) return;
        return fetch(rootUrl, { credentials: 'same-origin' }).then(function (res) {
          if (res.ok && !res.redirected) return cache.put(rootUrl, res);
        }).catch(function () { /* ignore */ });
      });
    });
  }

  // Coordinate cache writes and orphan cleanup across open tabs so one tab's
  // startup cleanup never deletes files another tab is mid-save on.
  function withOfflineLock(fn, opts) {
    if (navigator.locks && navigator.locks.request) {
      return opts
        ? navigator.locks.request('mdv-offline', opts, function (lock) { return lock ? fn() : undefined; })
        : navigator.locks.request('mdv-offline', fn);
    }
    return fn();
  }

  // cache: 'no-cache' makes sw.js go to the network (revalidating cheaply with
  // the ETag) instead of answering from the copy being refreshed.
  // Store `res` directly (no clone) so large audio files don't stay buffered in RAM.
  function fetchAndStore(cache, url, signal) {
    return fetch(url, { credentials: 'same-origin', cache: 'no-cache', signal: signal }).then(function (res) {
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      var cl = parseInt(res.headers.get('Content-Length') || '', 10);
      return cache.put(url, res).then(function () {
        if (isFinite(cl) && cl >= 0) return cl;
        return cache.match(url, { ignoreVary: true }).then(function (stored) {
          return stored ? stored.blob().then(function (b) { return b.size; }) : 0;
        });
      });
    });
  }

  // Drop cached URLs no saved page refers to (after a failed or cancelled save).
  function dropUnused(urls) {
    index = loadIndex();
    var used = usedUrls();
    var orphans = urls.filter(function (u) { return !used[u]; });
    if (!orphans.length) return Promise.resolve();
    return caches.open(PAGES_CACHE).then(function (cache) {
      return Promise.all(orphans.map(function (u) { return cache.delete(u, { ignoreVary: true }); }));
    }).catch(function () { /* ignore */ });
  }

  function savePage(file, signal) {
    return withOfflineLock(function () {
      var fragUrl = renderUrl(file);
      var savedUrls = [];
      var totalBytes = 0;

      var work = caches.open(PAGES_CACHE).then(function (cache) {
        // 1. The HTML fragment (markdown text + header/footer partials).
        return fetch(fragUrl, {
          credentials: 'same-origin',
          headers: { 'HX-Request': 'true' },
          cache: 'no-store',
          signal: signal
        }).then(function (res) {
          if (res.status !== 200) throw new Error('HTTP ' + res.status);
          var copy = res.clone();
          return res.text().then(function (html) {
            var info = extractFragmentInfo(html, file);
            if (!info) throw new Error('Not a document');
            totalBytes += new Blob([html]).size;
            savedUrls.push(fragUrl);
            return cache.put(fragUrl, copy).then(function () { return info; });
          });
        }).then(function (info) {
          // 2. Audio (whole file; sw.js answers Range requests from it), timings, images.
          var chain = Promise.resolve();
          var store = function (url, optional) {
            chain = chain.then(function () {
              return fetchAndStore(cache, url, signal).then(function (n) {
                totalBytes += n;
                savedUrls.push(url);
              }, function (err) {
                // A missing optional image shouldn't stop the text and audio being saved.
                if (!optional || isAbort(err) || isQuota(err)) throw err;
              });
            });
          };
          if (info.audio) store(assetUrl(info.audio), false);
          if (info.vtt) store(assetUrl(info.vtt), false);
          info.images.forEach(function (u) { store(u, true); });

          return chain.then(ensureShellCached).then(function () {
            var entry = {
              label: info.label,
              savedAt: Date.now(),
              bytes: totalBytes,
              hasAudio: !!info.audio,
              hasVtt: !!info.vtt,
              urls: savedUrls
            };
            var old = null;
            updateIndex(function (idx) {
              old = idx[info.file] || null;
              idx[info.file] = entry;
            });
            // Assets the page no longer uses (e.g. a removed image) can go.
            if (old) {
              var keep = Object.create(null);
              savedUrls.forEach(function (u) { keep[u] = true; });
              dropUnused((old.urls || []).filter(function (u) { return !keep[u]; }));
            }
            return entry;
          });
        });
      });

      return work.catch(function (err) {
        return dropUnused(savedUrls).then(function () { throw err; });
      });
    });
  }

  function removePage(file) {
    var entry = null;
    updateIndex(function (idx) { entry = idx[file] || null; delete idx[file]; });
    if (!entry) return Promise.resolve();
    // Shared assets (an image used on two pages) stay while another page needs them.
    return dropUnused(entry.urls || []);
  }

  function clearAllPages() {
    updateIndex(function (idx) { Object.keys(idx).forEach(function (k) { delete idx[k]; }); });
    return caches.delete(PAGES_CACHE);
  }

  // Bring the stored index and Cache Storage back in line: forget pages the
  // browser evicted, and delete cached files no saved page refers to (left by
  // an interrupted save or by site data being partly cleared).
  function reconcileIndex() {
    return caches.open(PAGES_CACHE).then(function (cache) {
      var files = Object.keys(index);
      return Promise.all(files.map(function (f) {
        return cache.match(renderUrl(f), { ignoreVary: true }).then(function (hit) { return hit ? null : f; });
      })).then(function (missing) {
        missing = missing.filter(Boolean);
        if (missing.length) updateIndex(function (idx) { missing.forEach(function (f) { delete idx[f]; }); });
        if (Object.keys(savingFiles).length || Object.keys(toppingUp).length || bulkAbort) return;
        // Skip orphan cleanup if another tab holds the save lock.
        return withOfflineLock(function () {
          index = loadIndex();
          var used = usedUrls();
          return cache.keys().then(function (reqs) {
            return Promise.all(reqs.map(function (r) {
              if (!used[r.url]) return cache.delete(r, { ignoreVary: true });
            }));
          });
        }, { ifAvailable: true });
      });
    }).catch(function () { /* ignore */ }).then(refreshAllUI);
  }

  // A saved page seen online: keep its offline copy in step with what's on
  // screen (new images, a newly added audio or timing file, updated text after
  // a full page load) without downloading everything again.
  function topUp(article) {
    // Not rendered yet (app.js hasn't run): the images aren't on screen to compare.
    if (!enabled || article.querySelector('textarea.md-src')) return;
    var fullLoad = fullLoadPending;
    fullLoadPending = false;
    var file = article.getAttribute('data-file') || '';
    var entry = index[file];
    if (!entry || savingFiles[file] || toppingUp[file] || bulkAbort || navigator.onLine === false) return;

    var want = [renderUrl(file)];
    var add = function (u) { if (want.indexOf(u) < 0) want.push(u); };
    var audio = article.getAttribute('data-audio');
    var vtt = article.getAttribute('data-vtt');
    if (audio) add(assetUrl(audio));
    if (vtt) add(assetUrl(vtt));
    document.querySelectorAll('#content [data-md] .md-body img[src], #content [data-md] .md-body a[href]').forEach(function (el) {
      var u = el.tagName === 'IMG' ? el.src : el.href;
      if (u.indexOf(ASSET_PREFIX) !== 0) return;
      if (el.tagName === 'A' && !IMAGE_EXT.test(new URL(u).searchParams.get('file') || '')) return;
      add(u);
    });

    var have = Object.create(null);
    entry.urls.forEach(function (u) { have[u] = true; });
    var missing = want.filter(function (u) { return !have[u]; });
    var stale = entry.urls.filter(function (u) { return want.indexOf(u) < 0; });
    if (!missing.length && !stale.length && !fullLoad) return;

    // Only what changed is downloaded: never the whole page's audio again.
    var fragUrl = renderUrl(file);
    var added = [], bytes = 0;
    toppingUp[file] = true;
    withOfflineLock(function () {
      return caches.open(PAGES_CACHE).then(function (cache) {
        var chain = Promise.resolve();
        // After a full page load the cached text may be older than what's on screen
        // (htmx navigation refreshes it in sw.js already).
        if (fullLoad || missing.indexOf(fragUrl) >= 0) {
          chain = chain.then(function () {
            return fetch(fragUrl, { credentials: 'same-origin', headers: { 'HX-Request': 'true' }, cache: 'no-store' })
              .then(function (res) {
                if (res.status !== 200) return;
                return cache.put(fragUrl, res).then(function () {
                  if (!have[fragUrl]) added.push(fragUrl);
                });
              });
          });
        }
        missing.forEach(function (u) {
          if (u === fragUrl) return;
          chain = chain.then(function () {
            return fetchAndStore(cache, u).then(function (n) { bytes += n; added.push(u); }, function () {});
          });
        });
        return chain;
      }).catch(function () { /* keep the old copy */ }).then(function () {
        var gone = [];
        updateIndex(function (idx) {
          var e = idx[file];
          if (!e) { gone = added; return; }    // removed meanwhile
          e.urls = e.urls.filter(function (u) { return stale.indexOf(u) < 0; });
          added.forEach(function (u) { if (e.urls.indexOf(u) < 0) e.urls.push(u); });
          e.bytes = (e.bytes || 0) + bytes;
          e.hasAudio = !!audio;
          e.hasVtt = !!vtt;
        });
        delete toppingUp[file];
        return dropUnused(stale.concat(gone));
      });
    }).then(refreshAllUI);
  }

  // ---- UI rendering -------------------------------------------------------

  function describeContent(hasAudio, hasVtt) {
    if (hasAudio && hasVtt) return 'text, audio & read-along';
    if (hasAudio) return 'text & audio';
    return 'text';
  }

  var ICON_SAVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14"/></svg>';
  var ICON_SAVED = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';

  function ensurePageButton(article) {
    if (!article || article.classList.contains('notice')) return null;
    var bar = article.querySelector('.doc-bar');
    if (!bar) return null;
    var btn = bar.querySelector('.offline-page-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'offline-page-btn';
      bar.appendChild(btn);
    }
    return btn;
  }

  // Delegated: Back/Forward restores a snapshot of the button without its listeners.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('.offline-page-btn');
    var article = btn && btn.closest('article.doc');
    if (!article || btn.getAttribute('aria-disabled') === 'true' || btn.disabled) return;
    onPageButtonClick(article);
  });

  function updatePageButton() {
    if (!activePage || !enabled) return;
    // Back/Forward can put back a snapshot with a stale button: rebuild state.
    var btn = ensurePageButton(activePage);
    if (!btn) return;
    var file = activePage.getAttribute('data-file') || '';
    var hasAudio = !!activePage.getAttribute('data-audio');
    var hasVtt = !!activePage.getAttribute('data-vtt');
    var entry = index[file];
    var busy = !!savingFiles[file];
    var offline = navigator.onLine === false;

    btn.classList.toggle('is-saved', !!entry && !busy);
    btn.classList.toggle('is-saving', busy);
    btn.removeAttribute('aria-pressed');
    btn.removeAttribute('aria-label');
    // aria-disabled (not disabled) while saving, so keyboard focus stays put.
    btn.disabled = false;
    btn.setAttribute('aria-disabled', 'false');
    btn.setAttribute('aria-busy', String(busy));

    if (busy) {
      btn.setAttribute('aria-disabled', 'true');
      btn.innerHTML = ICON_SAVE + '<span>Saving…</span>';
      btn.title = 'Saving ' + describeContent(hasAudio, hasVtt) + ' for offline use';
    } else if (entry) {
      btn.innerHTML = ICON_SAVED + '<span>Saved offline</span>';
      btn.setAttribute('aria-label', 'Saved offline. Remove from offline storage');
      btn.title = 'Saved for offline use (' + describeContent(entry.hasAudio, entry.hasVtt) + ', '
        + fmtBytes(entry.bytes) + ') — click to remove';
    } else {
      btn.disabled = offline;
      btn.innerHTML = ICON_SAVE + '<span>Save offline</span>';
      btn.title = offline
        ? 'Reconnect to save this page for offline use'
        : 'Save ' + describeContent(hasAudio, hasVtt) + ' for offline use';
    }
  }

  function failureMessage(err, what) {
    if (isQuota(err)) return 'Not enough storage space to save ' + what + ' offline.';
    return 'Couldn’t save ' + what + ' for offline use.';
  }

  function askPersistence() {
    // Ask the browser not to evict saved pages under storage pressure (best effort).
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  }

  function onPageButtonClick(article) {
    var file = article.getAttribute('data-file') || '';
    if (!file || savingFiles[file]) return;

    if (index[file]) {
      if (navigator.onLine === false && !window.confirm('You are offline. Remove this saved page? You won’t be able to open it again until you reconnect.')) return;
      removePage(file).then(function () {
        refreshAllUI();
        showToast('Removed from offline storage');
      });
      return;
    }

    if (navigator.onLine === false) {
      showToast('Reconnect to save pages for offline use');
      return;
    }

    askPersistence();
    savingFiles[file] = true;
    refreshAllUI();
    savePage(file).then(function (entry) {
      delete savingFiles[file];
      refreshAllUI();
      showToast('Saved offline (' + describeContent(entry.hasAudio, entry.hasVtt) + ' · ' + fmtBytes(entry.bytes) + ')');
    }, function (err) {
      delete savingFiles[file];
      refreshAllUI();
      showToast(failureMessage(err, 'this page'));
    });
  }

  function updateTreeBadges() {
    document.querySelectorAll('#tree a[data-file]').forEach(function (a) {
      var saved = enabled && !!index[a.getAttribute('data-file') || ''];
      a.classList.toggle('is-cached', saved);
      if (saved) a.setAttribute('data-offline', 'saved');
      else a.removeAttribute('data-offline');
    });
  }

  function updateSidebarControl() {
    if (!ctrl || !enabled) return;
    ctrl.hidden = false;
    var files = Object.keys(index);
    var count = files.length;
    var bytes = 0;
    files.forEach(function (f) { bytes += (index[f].bytes || 0); });

    if (!bulkAbort) {
      summaryEl.textContent = count === 0
        ? 'None saved'
        : count + (count === 1 ? ' page' : ' pages') + ' · ' + fmtBytes(bytes);
      var treeFiles = document.querySelectorAll('#tree a[data-file]');
      var allSaved = treeFiles.length > 0 && Array.prototype.every.call(treeFiles, function (a) {
        return !!index[a.getAttribute('data-file') || ''];
      });
      saveAllBtn.textContent = allSaved ? 'Refresh all' : 'Save all';
      saveAllBtn.title = allSaved
        ? 'Download the latest version of every saved page'
        : 'Save all pages, audio and read-along for offline use';
      saveAllBtn.disabled = navigator.onLine === false;
    }
    clearBtn.hidden = count === 0 || !!bulkAbort || Object.keys(savingFiles).length > 0;
  }

  function refreshAllUI() {
    updateTreeBadges();
    updateSidebarControl();
    updatePageButton();
  }

  // ---- Sidebar "Save all" & "Clear" ---------------------------------------

  function runSaveAll(pages, sig) {
    var saved = 0, failed = 0;
    var chain = Promise.resolve();
    pages.forEach(function (p, i) {
      chain = chain.then(function () {
        if (sig.aborted) throw new DOMException('Aborted', 'AbortError');
        if (savingFiles[p.file]) return;
        summaryEl.textContent = 'Saving ' + (i + 1) + ' / ' + pages.length + '…';
        savingFiles[p.file] = true;
        updatePageButton();
        return savePage(p.file, sig).then(function () {
          saved++;
        }, function (err) {
          // One unreadable page shouldn't stop the rest; running out of space or cancelling does.
          if (isAbort(err) || isQuota(err) || sig.aborted) throw err;
          failed++;
        }).then(function () {
          delete savingFiles[p.file];
          updateTreeBadges();
          updatePageButton();
        }, function (err) {
          delete savingFiles[p.file];
          throw err;
        });
      });
    });
    return chain.then(function () { return { saved: saved, failed: failed }; });
  }

  if (saveAllBtn) {
    saveAllBtn.addEventListener('click', function () {
      if (bulkAbort) {
        bulkAbort.abort();
        return;
      }
      if (navigator.onLine === false) return;

      askPersistence();
      bulkAbort = new AbortController();
      var sig = bulkAbort.signal;
      saveAllBtn.textContent = 'Cancel';
      saveAllBtn.title = 'Stop saving pages';
      saveAllBtn.disabled = false;
      clearBtn.hidden = true;
      summaryEl.textContent = 'Checking pages…';

      fetch(absUrl('api.php?action=manifest'), { credentials: 'same-origin', cache: 'no-store', signal: sig })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (data) {
          var pages = (data && Array.isArray(data.pages)) ? data.pages.filter(function (p) {
            return p && typeof p.file === 'string' && p.file;
          }) : [];
          var refreshing = pages.every(function (p) { return !!index[p.file]; });
          var todo = refreshing ? pages : pages.filter(function (p) { return !index[p.file]; });
          var bytes = 0;
          todo.forEach(function (p) { bytes += +p.bytes || 0; });
          if (!refreshing && bytes > CONFIRM_BYTES
              && !window.confirm('Save ' + todo.length + (todo.length === 1 ? ' page' : ' pages')
                + ' for offline use? This downloads about ' + fmtBytes(bytes) + '.')) {
            throw new DOMException('Aborted', 'AbortError');
          }
          return runSaveAll(todo, sig);
        })
        .then(function (res) {
          bulkAbort = null;
          refreshAllUI();
          if (res.failed) {
            showToast('Saved ' + res.saved + ' of ' + (res.saved + res.failed) + ' pages; some couldn’t be saved.');
          } else if (res.saved > 0) {
            showToast('Saved ' + res.saved + (res.saved === 1 ? ' page' : ' pages') + ' for offline use');
          } else {
            showToast('There are no pages to save');
          }
        }, function (err) {
          bulkAbort = null;
          refreshAllUI();
          showToast(isAbort(err) ? 'Offline save cancelled' : failureMessage(err, 'all pages'));
        });
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', function () {
      var msg = navigator.onLine === false
        ? 'You are offline. Remove all saved pages? You won’t be able to open them again until you reconnect.'
        : 'Remove all saved offline pages?';
      if (!window.confirm(msg)) return;
      clearAllPages().then(function () {
        refreshAllUI();
        showToast('Cleared offline storage');
      });
    });
  }

  // ---- Page lifecycle & offline direct-URL hydration ----------------------

  document.addEventListener('mdv:page', function (e) {
    activePage = (e.detail && e.detail.article) || null;
    updatePageButton();
    if (activePage) topUp(activePage);
  });

  updateOnlineState();

  // Register the Service Worker; the offline controls appear once it's in place
  // (if sw.js can't be served, saving pages would be pointless).
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function () {
    enabled = true;
    reconcileIndex().then(function () {
      if (activePage) topUp(activePage);
    });
  }).catch(function () { /* unsupported or blocked: leave the controls hidden */ });

  // Opened ?file=... while offline: sw.js served the cached start page instead
  // (marked with data-offline-shell), which shows the default document. Swap
  // in the requested page from the offline cache.
  var offlineShell = document.body.hasAttribute('data-offline-shell');
  if (offlineShell) fullLoadPending = false;
  var first = document.querySelector('#content article.doc:not(.notice)');
  var wantFile = new URLSearchParams(location.search).get('file');
  var renderedFile = first ? (first.getAttribute('data-file') || '') : '';
  if (offlineShell && wantFile && wantFile !== renderedFile && window.htmx) {
    var hydrate = function () {
      htmx.ajax('GET', 'api.php?action=render&file=' + encPath(wantFile), {
        target: '#content',
        swap: 'innerHTML'
      });
    };
    // Wait for DOMContentLoaded so htmx has already applied the htmx-config meta tag.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hydrate, { once: true });
    else hydrate();
  } else if (first) {
    activePage = first;
  }
  refreshAllUI();
})();
