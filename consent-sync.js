/*
 * Docs analytics consent sync for docs.ninjahackz.com.
 *
 * Mintlify loads every .js file in the content directory on every page, after the
 * page becomes interactive. This file:
 *  1. Sets Google Consent Mode v2 defaults to denied and defines gtag().
 *  2. Syncs consent with ninjahackz.com through the shared `nh_consent` cookie
 *     (domain .ninjahackz.com). `nh_consent` is the only cross-site contract.
 *  3. Mirrors the visitor's choice in Mintlify's built-in consent banner (c15t),
 *     which also decides whether Mintlify injects Google Tag Manager.
 *
 * Shared cookie contract (agreed with the WordPress side):
 *   name    nh_consent
 *   domain  .ninjahackz.com, path /, max-age 15552000, Secure, SameSite=Lax, not HttpOnly
 *   value   encodeURIComponent(JSON.stringify({
 *             v: 1,
 *             analytics_storage: "granted" | "denied",
 *             ad_storage: "granted" | "denied",
 *             ad_user_data: "granted" | "denied",
 *             ad_personalization: "granted" | "denied",
 *             ts: <unix seconds>,
 *             src: "docs" | "www"
 *           }))
 *   rule    whoever sets or changes consent rewrites the cookie with a fresh ts
 *           and its own src; the newer ts wins.
 */
(function () {
  'use strict';

  if (window.__nhConsentSyncLoaded) return;
  window.__nhConsentSyncLoaded = true;

  // ---- Shared cookie constants (contract) ----
  var SHARED_COOKIE = 'nh_consent';
  var SHARED_DOMAIN = '.ninjahackz.com';
  var SHARED_MAX_AGE = 15552000; // 180 days, in seconds
  var SHARED_SRC = 'docs';
  var SHARED_VERSION = 1;

  // ---- Mintlify c15t storage (observed on the live docs, c15t 2.1.0, offline mode) ----
  // Cookie `c15t` on host docs.ninjahackz.com, e.g.
  //   c.necessary:1,c.measurement:1,c.marketing:1,i.t:<ms>,i.sid:sub_...,i.mpf:<hash>
  // localStorage `c15t`, e.g.
  //   {"consents":{"necessary":true,...,"measurement":true,"marketing":true},"consentInfo":{"time":<ms>,...}}
  // `i.t` / consentInfo.time is the decision time in milliseconds. Categories shown:
  // necessary, measurement ("Analytics"), marketing ("Marketing").
  var C15T_KEY = 'c15t';
  var SIGNALS = ['analytics_storage', 'ad_storage', 'ad_user_data', 'ad_personalization'];
  var AD_SIGNALS = ['ad_storage', 'ad_user_data', 'ad_personalization'];
  var RELOAD_GUARD = 'nh_consent_sync_reload';
  var POLL_MS = 500;

  var host = location.hostname;
  var onNinjahackz = host === 'ninjahackz.com' || /\.ninjahackz\.com$/.test(host);

  // ---- gtag / Consent Mode ----
  window.dataLayer = window.dataLayer || [];
  function gtag() {
    window.dataLayer.push(arguments);
  }
  if (typeof window.gtag !== 'function') window.gtag = gtag;

  function consentCommand(kind, state) {
    // Use the page's gtag if one exists, otherwise ours. Both push `arguments`.
    (typeof window.gtag === 'function' ? window.gtag : gtag)('consent', kind, state);
  }

  function deniedAll() {
    return {
      ad_storage: 'denied',
      analytics_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    };
  }

  function stateFrom(analyticsGranted, adsGranted) {
    var ads = adsGranted ? 'granted' : 'denied';
    return {
      ad_storage: ads,
      analytics_storage: analyticsGranted ? 'granted' : 'denied',
      ad_user_data: ads,
      ad_personalization: ads,
    };
  }

  function sameState(a, b) {
    if (!a || !b) return false;
    for (var i = 0; i < SIGNALS.length; i++) if (a[SIGNALS[i]] !== b[SIGNALS[i]]) return false;
    return true;
  }

  var lastSent = null;
  function updateConsent(state) {
    if (sameState(lastSent, state)) return;
    lastSent = {
      ad_storage: state.ad_storage,
      analytics_storage: state.analytics_storage,
      ad_user_data: state.ad_user_data,
      ad_personalization: state.ad_personalization,
    };
    consentCommand('update', lastSent);
  }

  // Defaults first, so they sit ahead of any later update in dataLayer.
  var defaults = deniedAll();
  defaults.wait_for_update = 500;
  consentCommand('default', defaults);

  // ---- Cookies ----
  function readCookie(name) {
    var parts = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].replace(/^\s+/, '');
      if (p.indexOf(name + '=') === 0) return p.substring(name.length + 1);
    }
    return null;
  }

  function readShared() {
    var raw = readCookie(SHARED_COOKIE);
    if (!raw) return null;
    var obj;
    try {
      obj = JSON.parse(decodeURIComponent(raw));
    } catch (e) {
      return null;
    }
    if (!obj || typeof obj !== 'object' || obj.v !== SHARED_VERSION) return null;
    var ts = Number(obj.ts);
    if (!isFinite(ts) || ts <= 0) return null;
    var state = {};
    for (var i = 0; i < SIGNALS.length; i++) {
      var v = obj[SIGNALS[i]];
      if (v !== 'granted' && v !== 'denied') return null;
      state[SIGNALS[i]] = v;
    }
    return { state: state, ts: ts, src: typeof obj.src === 'string' ? obj.src : '' };
  }

  function writeShared(state) {
    var value = {
      v: SHARED_VERSION,
      analytics_storage: state.analytics_storage,
      ad_storage: state.ad_storage,
      ad_user_data: state.ad_user_data,
      ad_personalization: state.ad_personalization,
      ts: Math.floor(Date.now() / 1000),
      src: SHARED_SRC,
    };
    var cookie =
      SHARED_COOKIE + '=' + encodeURIComponent(JSON.stringify(value)) +
      '; path=/; max-age=' + SHARED_MAX_AGE + '; SameSite=Lax';
    if (onNinjahackz) cookie += '; domain=' + SHARED_DOMAIN;
    if (location.protocol === 'https:') cookie += '; Secure';
    document.cookie = cookie;
    return value;
  }

  // ---- c15t ----
  function readC15t() {
    var ls = null;
    try {
      var rawLs = window.localStorage.getItem(C15T_KEY);
      if (rawLs) ls = JSON.parse(rawLs);
    } catch (e) {
      ls = null;
    }
    var cookie = null;
    var rawCookie = readCookie(C15T_KEY);
    if (rawCookie) {
      cookie = { consents: {}, consentInfo: {} };
      var pairs = rawCookie.split(',');
      for (var i = 0; i < pairs.length; i++) {
        var idx = pairs[i].indexOf(':');
        if (idx === -1) continue;
        var k = pairs[i].substring(0, idx);
        var v = pairs[i].substring(idx + 1);
        if (k.indexOf('c.') === 0) cookie.consents[k.substring(2)] = v === '1';
        else if (k === 'i.t') cookie.consentInfo.time = Number(v);
        else if (k === 'i.sid') cookie.consentInfo.subjectId = v;
        else if (k === 'i.mpf') cookie.consentInfo.materialPolicyFingerprint = v;
      }
    }
    // c15t itself prefers the cookie over localStorage.
    var data = cookie || ls;
    if (!data || !data.consentInfo || !data.consentInfo.time) return null;
    var consents = data.consents || {};
    return {
      decided: true,
      measurement: consents.measurement === true,
      marketing: consents.marketing === true,
      timeMs: Number(data.consentInfo.time),
      subjectId: data.consentInfo.subjectId || null,
      state: stateFrom(consents.measurement === true, consents.marketing === true),
    };
  }

  function randomId() {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    var out = 'sub_';
    for (var i = 0; i < 24; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
    return out;
  }

  // Marks c15t as decided with the given categories, in the format c15t writes.
  // materialPolicyFingerprint is left out on purpose: c15t fills it in on load,
  // and a stale fingerprint would make c15t clear the stored choice.
  function writeC15t(state, timeMs, subjectId) {
    var measurement = state.analytics_storage === 'granted';
    var marketing = AD_SIGNALS.some(function (s) { return state[s] === 'granted'; });
    var sid = subjectId || randomId();
    var consents = {
      necessary: true,
      functionality: false,
      measurement: measurement,
      experience: false,
      marketing: marketing,
    };
    try {
      window.localStorage.setItem(
        C15T_KEY,
        JSON.stringify({ consents: consents, consentInfo: { time: timeMs, subjectId: sid } })
      );
    } catch (e) {}
    var parts = ['c.necessary:1'];
    if (measurement) parts.push('c.measurement:1');
    if (marketing) parts.push('c.marketing:1');
    parts.push('i.t:' + timeMs, 'i.sid:' + sid);
    var cookie = C15T_KEY + '=' + parts.join(',') + '; path=/; SameSite=Lax';
    cookie += '; expires=' + new Date(Date.now() + 365 * 864e5).toUTCString();
    if (location.protocol === 'https:') cookie += '; Secure';
    document.cookie = cookie;
  }

  function guardGet() {
    try { return sessionStorage.getItem(RELOAD_GUARD); } catch (e) { return null; }
  }
  function guardSet(v) {
    try { sessionStorage.setItem(RELOAD_GUARD, v); } catch (e) {}
  }


  // ---- Geo-based banner (match ninjahackz.com) ----
  // SureCookie Pro on ninjahackz.com uses geo_display_mode "selected_regions" with one
  // enabled preset, "EU, EEA, UK (GDPR)", and geo_fallback_mode "hide". Its countries:
  // EU 27 + GB + IS + LI + NO (31 codes). Switzerland is not in it. Verified against
  // SureCookie Pro enabled gdpr preset on 1 Jan 2027 (ccpa and lgpd are disabled).
  var REGULATED = [
    'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DE', 'DK', 'EE', 'FI', 'FR', 'GR', 'HU', 'IE',
    'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
    'GB', 'IS', 'LI', 'NO',
  ];
  // Same-origin Cloudflare trace on docs.ninjahackz.com; the "loc=" line is the country.
  var GEO_URL = '/cdn-cgi/trace';
  var GEO_TIMEOUT_MS = 1500;
  var GEO_CACHE = 'nh_consent_geo';
  var AUTO_KEY = 'nh_consent_auto';
  var HIDE_STYLE_ID = 'nh-consent-geo-hide';

  function isRegulated(country) {
    return REGULATED.indexOf(country) !== -1;
  }

  function readAuto() {
    try {
      var raw = window.localStorage.getItem(AUTO_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || typeof o !== 'object' || !isFinite(Number(o.c15tTime))) return null;
      return o;
    } catch (e) {
      return null;
    }
  }

  function writeAuto(country, c15tTime) {
    try {
      window.localStorage.setItem(
        AUTO_KEY,
        JSON.stringify({ country: country, time: Math.floor(Date.now() / 1000), c15tTime: c15tTime })
      );
    } catch (e) {}
  }

  function clearAuto() {
    try { window.localStorage.removeItem(AUTO_KEY); } catch (e) {}
  }

  // A stored c15t choice counts as explicit unless it is the one the auto-grant wrote.
  function isAutoLocal(local) {
    var a = readAuto();
    return !!(a && local && Number(a.c15tTime) === Number(local.timeMs));
  }

  function clearC15t() {
    try { window.localStorage.removeItem(C15T_KEY); } catch (e) {}
    var cookie = C15T_KEY + '=; path=/; max-age=0; SameSite=Lax';
    if (location.protocol === 'https:') cookie += '; Secure';
    document.cookie = cookie;
  }

  // Hide the c15t banner while the country lookup runs, so visitors outside the
  // regulated regions don't see it flash. Removed once the lookup settles.
  function hideBannerWhilePending() {
    if (document.getElementById(HIDE_STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = HIDE_STYLE_ID;
    st.textContent =
      '#c15t-banner,[id^="c15t-banner"],[data-testid="cookie-banner"],[aria-labelledby="c15t-banner-title"]{visibility:hidden!important}';
    (document.head || document.documentElement).appendChild(st);
  }
  function unhideBanner() {
    var st = document.getElementById(HIDE_STYLE_ID);
    if (st && st.parentNode) st.parentNode.removeChild(st);
  }

  function geoCacheGet() {
    try {
      var v = sessionStorage.getItem(GEO_CACHE);
      return v && /^[A-Z]{2}$/.test(v) ? v : null;
    } catch (e) {
      return null;
    }
  }
  function geoCacheSet(country) {
    try { sessionStorage.setItem(GEO_CACHE, country); } catch (e) {}
  }

  // Resolves to a two-letter country code, or null when unknown, failed or timed out.
  function lookupCountry() {
    var cached = geoCacheGet();
    if (cached) return Promise.resolve(cached);
    return new Promise(function (resolve) {
      var done = false;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (ctrl) ctrl.abort();
        resolve(null);
      }, GEO_TIMEOUT_MS);
      function finish(country) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (country) geoCacheSet(country);
        resolve(country);
      }
      try {
        fetch(GEO_URL, { credentials: 'omit', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
          .then(function (res) {
            if (!res.ok) throw new Error('geo_http_' + res.status);
            return res.text();
          })
          .then(function (text) {
            var m = /(?:^|\n)loc=([A-Z]{2})(?:\n|$)/.exec(text || '');
            var c = m ? m[1] : null;
            // XX = unknown, T1 = Tor. Treat both as unknown.
            if (c === 'XX' || c === 'T1') c = null;
            finish(c);
          })
          .catch(function () { finish(null); });
      } catch (e) {
        finish(null);
      }
    });
  }

  // ---- Sync ----
  var lastLocal = readC15t();

  function signature(local) {
    return local ? local.timeMs + '|' + local.measurement + '|' + local.marketing : '';
  }

  function reloadOnce(key) {
    if (guardGet() !== key) {
      guardSet(key);
      location.reload();
      return true;
    }
    return false;
  }

  function applyShared(shared, local) {
    updateConsent(shared.state);
    clearAuto();
    var matches = local && sameState(local.state, shared.state);
    if (!matches) {
      writeC15t(shared.state, Math.round(shared.ts * 1000), local && local.subjectId);
      lastLocal = readC15t();
    }
    // c15t reads storage when it starts and keeps it in memory. If the banner
    // is already on screen, or c15t already loaded a different choice (which
    // also decides whether Mintlify injects GTM), reload once so it re-reads.
    // Always reload once after rewriting c15t: c15t may already have started
    // with no stored choice and show the banner a moment later.
    if (!matches && guardGet() !== String(shared.ts)) {
      guardSet(String(shared.ts));
      location.reload();
      return;
    }
  }

  var geoPending = false;

  function syncOnLoad() {
    var shared = readShared();
    var local = readC15t();
    lastLocal = local;
    var autoLocal = isAutoLocal(local);
    var explicitLocal = autoLocal ? null : local;

    if (shared) {
      var localSec = explicitLocal ? explicitLocal.timeMs / 1000 : 0;
      if (!explicitLocal || shared.ts > localSec) {
        // Shared choice is newer (or the only one): apply it. Explicit choices win.
        applyShared(shared, local);
        return;
      }
    }

    if (explicitLocal) {
      // Local docs choice is newer, or there is no shared choice yet.
      clearAuto();
      updateConsent(explicitLocal.state);
      if (!shared || explicitLocal.timeMs / 1000 > shared.ts) writeShared(explicitLocal.state);
      return;
    }

    // No explicit choice on either site. Decide by country.
    if (autoLocal) {
      // Already auto-granted earlier. Keep it granted while the lookup confirms
      // the visitor is still outside the regulated regions.
      updateConsent(local.state);
    } else {
      hideBannerWhilePending();
    }
    geoPending = true;
    lookupCountry().then(function (country) {
      geoPending = false;
      // A choice may have arrived while the lookup ran.
      var sharedNow = readShared();
      var localNow = readC15t();
      if (sharedNow || (localNow && !isAutoLocal(localNow))) {
        unhideBanner();
        syncOnLoad();
        return;
      }
      if (country && !isRegulated(country)) {
        autoGrant(country, localNow);
        unhideBanner();
        return;
      }
      // Regulated, unknown, or lookup failed: behave as before and show the banner.
      if (localNow && isAutoLocal(localNow)) {
        clearC15t();
        clearAuto();
        lastLocal = null;
        if (!reloadOnce('geo-revoke')) unhideBanner();
        return;
      }
      unhideBanner();
    });
  }

  function autoGrant(country, local) {
    var granted = stateFrom(true, true);
    updateConsent(granted);
    if (local && isAutoLocal(local) && sameState(local.state, granted)) {
      lastLocal = local;
      return; // already stored; nothing to rewrite, no reload
    }
    var t = Date.now();
    writeAuto(country, t);
    writeC15t(granted, t, local && local.subjectId);
    lastLocal = readC15t();
    // Never write nh_consent for an automatic grant.
    // c15t already started with no stored choice, so reload once for it to read
    // the grant (which also lets Mintlify inject GTM).
    reloadOnce('geo-auto');
  }

  // The visitor decides or changes a choice on the docs banner: c15t writes a new
  // decision time. Mirror it to Google and to the shared cookie.
  function checkLocalChange() {
    var local = readC15t();
    if (signature(local) === signature(lastLocal)) return;
    var previous = lastLocal;
    lastLocal = local;
    if (!local) return; // cleared; nothing to mirror
    if (previous && local.timeMs === previous.timeMs) return;
    if (isAutoLocal(local)) return; // our own automatic grant, not a choice
    clearAuto(); // a change made in the banner or preferences is explicit
    updateConsent(local.state);
    writeShared(local.state);
  }

  syncOnLoad();
  setInterval(checkLocalChange, POLL_MS);
  window.addEventListener('mintlify:navigate', checkLocalChange);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') checkLocalChange();
  });
})();
