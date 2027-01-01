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

  // ---- Sync ----
  var lastLocal = readC15t();

  function signature(local) {
    return local ? local.timeMs + '|' + local.measurement + '|' + local.marketing : '';
  }

  function syncOnLoad() {
    var shared = readShared();
    var local = readC15t();
    lastLocal = local;

    if (shared) {
      var localSec = local ? local.timeMs / 1000 : 0;
      if (!local || shared.ts > localSec) {
        // Shared choice is newer (or the only one): apply it.
        updateConsent(shared.state);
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
        return;
      }
    }

    if (local) {
      // Local docs choice is newer, or there is no shared choice yet.
      updateConsent(local.state);
      if (!shared || local.timeMs / 1000 > shared.ts) writeShared(local.state);
    }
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
