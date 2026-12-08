import http from "node:http";
import * as cheerio from "cheerio";

const PORT = Number(process.env.PORT || 10000);
// External pages change slowly; keep verified results shared between visitors.
const SHARED_BAKUSAI_RESPONSE_CACHE_TTL_MS = 15 * 60 * 1000;
const CAST_RANKING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CITYHEAVEN_STORE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const backgroundRefreshes = new Set();
function scheduleBackgroundRefresh(key, path) {
  if (backgroundRefreshes.has(key)) return false;
  backgroundRefreshes.add(key);
  const timer = setTimeout(() => {
    fetch(`http://127.0.0.1:${PORT}${path}`, {
      headers: { "user-agent": "HiroshimaCastBackgroundRefresh/1.0" },
      signal: AbortSignal.timeout(180000)
    }).then(async response => {
      if (!response.ok) console.warn(JSON.stringify({ event: "background_refresh_http_error", key, status: response.status }));
    }).catch(error => {
      console.warn(JSON.stringify({ event: "background_refresh_failed", key, error: String(error?.message || error) }));
    }).finally(() => backgroundRefreshes.delete(key));
  }, 0);
  timer.unref?.();
  console.log(JSON.stringify({ event: "background_refresh_scheduled", key }));
  return true;
}

const SOURCE_URL = "https://estama.jp/etc/ranking/therapist/3401/";
const ALLOWED_ORIGIN = "https://hiroshima-cast-portal.onrender.com";
const ALLOWED_ORIGINS = new Set([ALLOWED_ORIGIN, "https://hiroshima-cast-ranking.onrender.com", "https://hiroshima-mens-esthe.onrender.com", "https://hiroshima-soapland.onrender.com"]);
let lastFetchAt = 0;
let bakusaiAccessBlockedUntil = 0;
let cachedInspection = null;
let rankingLinkAuditJob = null;
let cachedMultiSourceRanking = null;
let cachedCityHeavenStoreRanking = null;
let cityHeavenReviewProgress = { active: false, completed: 0, total: 0, percent: 0, activeStores: [], stage: "未開始", updatedAt: new Date().toISOString() };
let cityHeavenStoreRankingProgress = { active: false, percent: 0, stage: "未開始", updatedAt: new Date().toISOString() };
let multiSourcePartialRanking = null;
let multiSourceProgress = { active: false, completed: 0, total: 9, percent: 0, stage: "未開始", updatedAt: new Date().toISOString() };

// Coalesce concurrent Bakusai requests onto one D1 settings read. The shared
// settings document contains all thread snapshots; reading it once per store
// caused avoidable contention and occasional 8-second timeouts.
let bakusaiSettingsSnapshot = null;
let bakusaiSettingsSnapshotAt = 0;
let bakusaiSettingsLoadPromise = null;
let bakusaiSettingsWriteChain = Promise.resolve();

// Serialize outbound Bakusai requests and leave a conservative gap between
// page loads. Do not immediately retry 429 responses: retrying from the same
// server can amplify a source-side rate limit across the remaining stores.
let bakusaiFetchQueue = Promise.resolve();
let bakusaiLastFetchStartedAt = 0;
const BAKUSAI_MIN_REQUEST_INTERVAL_MS = 5000;
async function fetchBakusaiPage(url, headers, timeoutMs) {
  const request = bakusaiFetchQueue.then(async () => {
    const waitMs = Math.max(0, BAKUSAI_MIN_REQUEST_INTERVAL_MS - (Date.now() - bakusaiLastFetchStartedAt));
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    bakusaiLastFetchStartedAt = Date.now();
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      console.warn(JSON.stringify({
        event: "bakusai_http_429_received",
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
        action: "no_immediate_retry"
      }));
    }
    return response;
  });
  bakusaiFetchQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function loadBakusaiSettings(storageUrl, storageHeaders) {
  // Keep one process-local copy for an entire 15-store scan; all writes below
  // refresh this snapshot. If D1 briefly times out, prefer the last known copy
  // over failing every store request (raw snapshots remain separately age-checked).
  if (bakusaiSettingsSnapshot && Date.now() - bakusaiSettingsSnapshotAt < 10 * 60 * 1000) {
    return { ok: true, value: bakusaiSettingsSnapshot, source: "process-cache" };
  }
  if (bakusaiSettingsLoadPromise) return bakusaiSettingsLoadPromise;
  bakusaiSettingsLoadPromise = (async () => {
    const response = await fetch(new URL("/v1/data/settings", storageUrl), {
      headers: storageHeaders, signal: AbortSignal.timeout(8000)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || ("storage_http_" + response.status));
    const value = data.found && data.value && typeof data.value === "object" && !Array.isArray(data.value)
      ? data.value : {};
    bakusaiSettingsSnapshot = value;
    bakusaiSettingsSnapshotAt = Date.now();
    return { ok: true, value, source: "d1" };
  })().catch(error => bakusaiSettingsSnapshot
    ? { ok: true, value: bakusaiSettingsSnapshot, source: "stale-process-cache", refreshError: String(error?.message || error) }
    : { ok: false, error: String(error?.message || error) })
    .finally(() => { bakusaiSettingsLoadPromise = null; });
  return bakusaiSettingsLoadPromise;
}

function send(res, status, body, origin) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": ALLOWED_ORIGINS.has(origin) ? origin : ALLOWED_ORIGIN,
    "vary": "Origin"
  });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const requestUrl = new URL(req.url || "/", "http://localhost");
  let pathname = decodeURIComponent(requestUrl.pathname);
  for (const invisible of ["\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF"]) pathname = pathname.split(invisible).join("");
  while (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  console.log(JSON.stringify({ event: "request", method: req.method, path: pathname, query: requestUrl.search || "", origin: origin || null }));
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": ALLOWED_ORIGINS.has(origin) ? origin : ALLOWED_ORIGIN,
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "Content-Type",
      "access-control-max-age": "600"
    });
    return res.end();
  }
  if (pathname === "/health" && req.method === "GET") {
    return send(res, 200, { ok: true, service: "hiroshima-cast-refresh-api", mode: "diagnostic-only" }, origin);
  }

  if (pathname === "/api/casts/reservation-candidate/ares-miho" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const profileUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/ares_hiroshima/girlid-44717768/";
    const reviewUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/ares_hiroshima/reviews/?girlid=44717768";
    const officialRosterUrl = "https://www.ares-hiroshima.com/top/girls/";
    const fetchHtml = async url => {
      const response = await fetch(url, { signal: AbortSignal.timeout(14000), headers: {
        "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
        "accept": "text/html,application/xhtml+xml"
      }});
      if (!response.ok) throw new Error("source_http_" + response.status);
      const html = await response.text();
      if (html.length < 1500 || html.length > 5000000) throw new Error("unexpected_html_size");
      return { html, status: response.status };
    };
    try {
      const [profileResult, reviewResult, officialResult] = await Promise.allSettled([
        fetchHtml(profileUrl), fetchHtml(reviewUrl), fetchHtml(officialRosterUrl)
      ]);
      if (profileResult.status !== "fulfilled" || reviewResult.status !== "fulfilled") {
        return send(res, 502, { ok: false, status: "最新情報の取得未完了",
          profileError: profileResult.status === "rejected" ? String(profileResult.reason?.message || profileResult.reason) : null,
          reviewError: reviewResult.status === "rejected" ? String(reviewResult.reason?.message || reviewResult.reason) : null,
          retrievedAt: new Date().toISOString(), note: "取得できなかった情報は前回値で置き換えません。" }, origin);
      }
      const profile$ = cheerio.load(profileResult.value.html);
      const review$ = cheerio.load(reviewResult.value.html);
      const profileTitle = profile$("title").first().text().replace(/\s+/g, " ").trim();
      const reviewTitle = review$("title").first().text().replace(/\s+/g, " ").trim();
      const profileText = profile$("body").text().replace(/\s+/g, " ").trim();
      const reviewText = review$("body").text().replace(/\s+/g, " ").trim();
      const profileValid = /Ares/i.test(profileTitle + " " + profileText.slice(0, 5000)) && /みほ/.test(profileText) && /22歳/.test(profileText);
      const reviewValid = /Ares/i.test(reviewTitle + " " + reviewText.slice(0, 5000)) && /みほ/.test(reviewText);
      const countPatterns = [
        /口コミの信頼性向上への取り組みについて\s*([0-9,]+)\s*件/,
        /口コミ(?:総数|件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/,
        /([0-9,]+)\s*件(?:の)?口コミ/
      ];
      let reviewCount = null, reviewCountMatch = null;
      if (reviewValid) for (const pattern of countPatterns) {
        const match = reviewText.match(pattern);
        if (match) { reviewCount = Number(match[1].replace(/,/g, "")); reviewCountMatch = match[0]; break; }
      }
      if (!profileValid || !reviewValid || !Number.isFinite(reviewCount)) {
        return send(res, 502, { ok: false, status: "口コミ件数の検証未完了",
          profileValid, reviewValid, reviewCount: null, profileTitle, reviewTitle,
          retrievedAt: new Date().toISOString(),
          note: "ページ本人・店舗の照合または個人口コミ件数の明示表記を確認できない場合は更新しません。" }, origin);
      }
      const diaryIndex = profileText.lastIndexOf("投稿!!写メ日記");
      const scheduleLimit = diaryIndex >= 0 ? diaryIndex : profileText.length;
      const scheduleIndex = profileText.lastIndexOf("出勤情報", scheduleLimit);
      const scheduleRaw = scheduleIndex >= 0 ? profileText.slice(scheduleIndex, scheduleLimit) : "";
      const firstScheduleDate = scheduleRaw.match(/\d{1,2}\/\d{1,2}\s*[（(][^)）]{1,6}[)）]/);
      const scheduleExcerpt = scheduleRaw
        ? (firstScheduleDate ? scheduleRaw.slice(firstScheduleDate.index, firstScheduleDate.index + 520) : scheduleRaw.slice(-520))
            .split(".diary_img_blur")[0].slice(0, 320).trim()
        : null;
      const diaryExcerpt = diaryIndex >= 0 ? profileText.slice(diaryIndex, diaryIndex + 420) : null;
      let officialRosterListed = null, officialRosterError = null;
      if (officialResult.status === "fulfilled") {
        const official$ = cheerio.load(officialResult.value.html);
        const officialText = official$("body").text().replace(/\s+/g, " ").trim();
        officialRosterListed = /みほ/.test(officialText);
      } else officialRosterError = String(officialResult.reason?.message || officialResult.reason);
      return send(res, 200, { ok: true, status: "最新情報を確認",
        candidate: { id: "ares:miho:44717768", name: "みほ", storeName: "Ares（アース）",
          age: 22, body: "T161・88(E)・58・86", reviewCount,
          reviewCountMatchedText: reviewCountMatch, profileUrl, reviewUrl, officialRosterUrl,
          officialRosterListed, officialRosterError, scheduleExcerpt, diaryExcerpt,
          xHandle: "miho_ares" },
        retrievedAt: new Date().toISOString(), sourceChecked: {
          profile: profileUrl, individualReviews: reviewUrl, officialRoster: officialRosterUrl
        } }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, status: "最新情報の取得未完了",
        error: String(error?.message || error), retrievedAt: new Date().toISOString(),
        note: "取得失敗時は前回の確認済み値を最新値として扱いません。" }, origin);
    }
  }

  if (pathname === "/api/bakusai/discover-threads" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const boards = [
      { industry: "deli", ctgid: 103, bid: 185, label: "広島・風俗掲示板" },
      { industry: "deli", ctgid: 103, bid: 1886, label: "広島・店舗スレッド" },
      { industry: "deli", ctgid: 103, bid: 1888, label: "広島・個人スレッド" },
      { industry: "mens", ctgid: 136, bid: 1037, label: "広島・メンズエステ店舗" },
      { industry: "mens", ctgid: 136, bid: 4907, label: "広島・メンズエステ個人" }
    ];
    const knownStores = (requestUrl.searchParams.get("stores") || "").split("|")
      .map(value => value.normalize("NFKC").replace(/[\s　（）()・～〜]/g, "").toLowerCase().trim())
      .filter(value => value.length >= 2 && value.length <= 50).slice(0, 100);
    let knownPairs = [];
    try {
      knownPairs = JSON.parse(requestUrl.searchParams.get("known") || "[]")
        .filter(item => item && typeof item.store === "string" && typeof item.cast === "string")
        .map(item => ({
          store: item.store.normalize("NFKC").replace(/[\s　（）()・～〜]/g, "").toLowerCase().trim(),
          cast: item.cast.normalize("NFKC").replace(/[\s　（）()・～〜]/g, "").toLowerCase().trim(),
          industry: ["mens","deli","soap"].includes(item.industry) ? item.industry : null
        })).filter(item => item.store.length >= 2 && item.cast.length >= 2).slice(0, 250);
    } catch { knownPairs = []; }
    const castStores = new Map();
    for (const item of knownPairs) {
      if (!castStores.has(item.cast)) castStores.set(item.cast, new Map());
      castStores.get(item.cast).set(item.store, item);
    }
    const found = new Map();
    const fetchListing = async url => {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000), headers: {
        "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
        "accept": "text/html,application/xhtml+xml"
      }});
      if (!response.ok) throw new Error("source_http_" + response.status);
      const html = await response.text();
      if (html.length < 1000 || html.length > 5000000) throw new Error("unexpected_html_size");
      return html;
    };
    const normalize = value => String(value || "").normalize("NFKC")
      .replace(/爆サイ.*$/i, "").replace(/[\s　（）()・～〜「」『』【】]/g, "").toLowerCase();
    const outcomes = await Promise.all(boards.map(async board => {
      let pagesChecked = 0, boardFound = 0, error = null;
      for (let page = 1; page <= 2; page++) {
        const listingUrl = page === 1
          ? `https://bakusai.com/thr_tl/acode=8/ctgid=${board.ctgid}/bid=${board.bid}/`
          : `https://bakusai.com/thr_tl/acode=8/ctgid=${board.ctgid}/bid=${board.bid}/p=${page}/`;
        try {
          const html = await fetchListing(listingUrl);
          const $ = cheerio.load(html);
          pagesChecked++;
          $('a[href*="/thr_res/"][href*="/tid="]').each((_, el) => {
            const href = $(el).attr("href") || "";
            let u;
            try { u = new URL(href, "https://bakusai.com"); } catch { return; }
            const threadPath = u.pathname.match(/^\/thr_res\/acode=8\/ctgid=(103|136)\/bid=(\d+)\/tid=(\d+)(?:\/(?:p=\d+\/)?tp=\d+(?:\/rw=\d+)?)?\/?$/);
            if (u.hostname !== "bakusai.com" || !threadPath) return;
            const id = Number(threadPath[3]);
            if (!id) return;
            u.pathname = "/thr_res/acode=8/ctgid=" + threadPath[1] + "/bid=" + threadPath[2] + "/tid=" + id + "/";
            const label = $(el).text().replace(/\s+/g, " ").trim();
            const context = $(el).closest("li,article,tr,.thread_list,.threadlist,.list_item").first().text().replace(/\s+/g, " ").trim();
            const title = (label.length >= 2 ? label : context).slice(0, 180);
            if (!title || /最新レス|次のページ|前のページ|次へ|戻る/.test(title)) return;
            const key = u.pathname.match(/\/tid=\d+/)?.[0];
            const item = found.get(key) || { url: "https://bakusai.com" + u.pathname, title, industry: board.industry, board: board.label, sourceBoards: [] };
            item.sourceBoards.push(board.label);
            if (title.length > item.title.length) item.title = title;
            found.set(key, item);
          });
          boardFound = [...found.values()].filter(item => item.sourceBoards.includes(board.label)).length;
        } catch (e) {
          error = String(e?.message || e).slice(0, 160);
          if (page === 1) break;
        }
      }
      return { board: board.label, pagesChecked, candidates: boardFound, ok: pagesChecked > 0, error };
    }));
    const all = [...found.values()];
    const mapped = all.map(item => {
      const title = normalize(item.title);
      const directStore = knownStores
        .map(value => ({ value, index: title.indexOf(value) }))
        .filter(x => x.index >= 0).sort((a,b) => b.value.length-a.value.length)[0]?.value || null;
      const castCandidates = knownPairs.filter(pair => title.includes(pair.cast))
        .sort((a,b) => b.cast.length-a.cast.length);
      let matchedStore = directStore, matchedCast = null;
      if (directStore) {
        const pair = castCandidates.find(candidate => candidate.store === directStore);
        matchedCast = pair?.cast || null;
      } else if (castCandidates.length) {
        const longest = castCandidates[0].cast;
        const sameCast = castCandidates.filter(candidate => candidate.cast === longest);
        const uniqueStores = [...new Set(sameCast.map(candidate => candidate.store))];
        if (uniqueStores.length === 1) {
          matchedStore = uniqueStores[0];
          matchedCast = longest;
        }
      }
      return { ...item, matchedStore, matchedCast,
        verification: matchedStore ? "known_store_or_unique_cast_match" : "needs_manual_store_verification" };
    });
    const verified = mapped.filter(item => item.matchedStore);
    const pending = mapped.filter(item => !item.matchedStore);
    return send(res, 200, {
      ok: outcomes.some(item => item.ok), checkedAt: new Date().toISOString(),
      boardResults: outcomes, scannedCount: all.length, matchedCount: verified.length,
      pendingCount: pending.length, candidates: mapped.slice(0, 250),
      note: "掲示板一覧で発見した候補です。既知の店舗名と一致したものだけ自動登録候補にし、未知店舗・市外混入の可能性があるものは保留します。掲示板一覧の取得に失敗したカテゴリは未確認として扱います。"
    }, origin);
  }

  if (pathname === "/api/bakusai/thread-status" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const rawUrl = requestUrl.searchParams.get("url") || "";
    const mentionNames = (requestUrl.searchParams.get("names") || "").split("|").map(value => value.normalize("NFKC").trim()).filter(value => value && value.length <= 30).slice(0, 16);
    let target;
    try { target = new URL(rawUrl); } catch { return send(res, 400, { ok: false, error: "invalid_thread_url" }, origin); }
    if (target.protocol !== "https:" || target.hostname !== "bakusai.com" ||
        !/^\/thr_res\/acode=8\/ctgid=(?:103|136)\/bid=\d+\/tid=\d+(?:\/(?:p=\d+\/)?tp=\d+(?:\/rw=\d+)?|\/tp=\d+|\/p=\d+)?\/?$/.test(target.pathname)) {
      return send(res, 400, { ok: false, error: "thread_url_not_allowed" }, origin);
    }
    // Shared 24-hour cache in the existing Cloudflare D1 storage bridge.
    // Cache only fully verified rolling-24h results; never turn failures or
    // incomplete timestamp parses into a zero-count ranking result.
    const forceBakusaiRefresh = requestUrl.searchParams.get("refresh") === "1";
    const threadParts = target.pathname.match(/ctgid=(\d+)\/bid=(\d+)\/tid=(\d+)/);
    const persistentCacheId = threadParts ? [threadParts[1], threadParts[2], threadParts[3]].join("_") : null;
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    const storageHeaders = storageToken ? { authorization: `Bearer ${storageToken}` } : null;
    let persistentCacheValue = { schemaVersion: 1, entries: {} };
    let persistentSettingsValue = {};
    let persistentCacheReady = false;
    let cachedRawPosts = null;
    let cachedReplyCount = null;
    let cachedRawSavedAt = 0;
    let persistentCacheSaved = null;
    let persistentCacheAge = 0;
    let replyCount = null;
    if (storageUrl && storageHeaders) {
      try {
        // The storage bridge only permits established top-level keys. Keep this
        // cache namespaced inside the existing settings object without replacing
        // or discarding any other settings.
        const cacheLoad = await loadBakusaiSettings(storageUrl, storageHeaders);
        if (cacheLoad.ok) {
          persistentSettingsValue = cacheLoad.value;
          persistentCacheValue = persistentSettingsValue.__bakusaiRawCacheV1 && typeof persistentSettingsValue.__bakusaiRawCacheV1 === "object"
            ? persistentSettingsValue.__bakusaiRawCacheV1 : { schemaVersion: 1, entries: {} };
          if (!persistentCacheValue.entries || typeof persistentCacheValue.entries !== "object") persistentCacheValue.entries = {};
          persistentCacheReady = true;
          persistentCacheSaved = persistentCacheValue.entries[persistentCacheId] || null;
          persistentCacheAge = Date.now() - Number(persistentCacheSaved?.savedAt || 0);
          const responseCacheAge = Date.now() - Number(persistentCacheSaved?.responseSavedAt || 0);
          if (!forceBakusaiRefresh && persistentCacheSaved?.responsePayload &&
              persistentCacheSaved.responsePayload.recent24Complete === true &&
              Number.isFinite(persistentCacheSaved.responsePayload.recent24Count) &&
              responseCacheAge >= 0) {
            if (responseCacheAge >= SHARED_BAKUSAI_RESPONSE_CACHE_TTL_MS) {
              const refreshParams = new URLSearchParams(requestUrl.searchParams);
              refreshParams.set("refresh", "1");
              scheduleBackgroundRefresh("bakusai:" + persistentCacheId,
                "/api/bakusai/thread-status?" + refreshParams.toString());
              return send(res, 200, {
                ...persistentCacheSaved.responsePayload, cached: true, stale: true,
                cacheAgeMs: responseCacheAge, cacheSource: "shared-server-cache",
                refreshInBackground: true
              }, origin);
            }
            return send(res, 200, {
              ...persistentCacheSaved.responsePayload, cached: true,
              cacheAgeMs: responseCacheAge, cacheSource: "shared-server-cache"
            }, origin);
          }
          console.log(JSON.stringify({ event: "bakusai_server_cache_read", source: cacheLoad.source, cacheHit: Boolean(persistentCacheSaved?.responsePayload) }));
        } else {
          console.log(JSON.stringify({ event: "bakusai_server_cache_read_failed", error: cacheLoad.error || null }));
        }
      } catch (cacheError) {
        console.log(JSON.stringify({ event: "bakusai_server_cache_read_failed", error: String(cacheError?.message || cacheError) }));
      }
    }
    if (Date.now() < bakusaiAccessBlockedUntil) {
      const retryAfterSeconds = Math.ceil((bakusaiAccessBlockedUntil - Date.now()) / 1000);
      return send(res, 503, { ok: false, error: "bakusai_temporarily_blocked", detail: "爆サイ側のアクセス制限を検知したため、自動再取得を一時停止しています。約" + Math.ceil(retryAfterSeconds / 60) + "分後に再試行してください。", retryAfterSeconds }, origin);
    }
    const fetchHtml = async (url, timeoutMs = 12000) => {
      const headers = {
        "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
        "accept": "text/html,application/xhtml+xml"
      };
      let response;
      let lastError = null;
      // Bakusai occasionally stalls for longer than the first request window.
      // Retry only network timeouts once; never retry HTTP errors or access blocks.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await fetchBakusaiPage(url, headers, attempt === 0 ? timeoutMs : Math.max(timeoutMs, 20000));
          break;
        } catch (error) {
          lastError = error;
          const message = String(error?.name || "") + " " + String(error?.message || error);
          const timedOut = /timeout|abort/i.test(message);
          if (!timedOut || attempt === 1) throw error;
          console.warn(JSON.stringify({ event: "bakusai_fetch_timeout_retry", url, firstTimeoutMs: timeoutMs }));
        }
      }
      if (!response) throw lastError || new Error("source_fetch_failed");
      if (!response.ok) {
        // Capture a small, sanitized diagnostic sample for the next naturally
        // occurring source denial. Never retry or alter the request here.
        let bodyPreview = "";
        try {
          bodyPreview = (await response.clone().text())
            .replace(/<[^>]*>/g, " ")
            .slice(0, 240);
        } catch {}
        const diagnosticHeaders = {};
        for (const name of ["server", "via", "content-type", "date", "cf-ray", "x-request-id", "x-cache", "location"]) {
          const value = response.headers.get(name);
          if (value) diagnosticHeaders[name] = name === "location" ? value.split("?")[0] : value.slice(0, 160);
        }
        console.warn(JSON.stringify({
          event: "bakusai_http_denial_diagnostic",
          status: response.status,
          requestedUrl: url,
          finalUrl: response.url,
          redirected: response.redirected,
          headers: diagnosticHeaders,
          bodyPreview
        }));
        throw new Error("source_http_" + response.status);
      }
      const html = await response.text();
      if (html.length < 1000 || html.length > 5000000) throw new Error("unexpected_html_size");
      return html;
    };
    const normalizeTitle = value => String(value || "").normalize("NFKC")
      .replace(/爆サイ.*$/i, "").replace(/(?:part|ＰＡＲＴ)\s*\d+/ig, "")
      .replace(/[①②③④⑤⑥⑦⑧⑨⑩]/g, "").replace(/[0-9０-９]+(?:スレ|個目|代目)?$/g, "")
      .replace(/[\s　・:：【】「」『』()（）［］]/g, "").toLowerCase();
    try {
      let html = await fetchHtml(target.toString(), requestUrl.searchParams.get("window") === "24h" ? 12000 : 12000);
      let $ = cheerio.load(html);
      // The default thread URL can expose only the last-opened reply. Follow
      // Bakusai's explicit "最新レス" link to retrieve the actual newest page.
      let latestPageFetch = { attempted: false, ok: false, finalUrl: null, error: null };
      const latestHref = requestUrl.searchParams.get('window') === '24h' ? '' : ($('a').filter((_, el) => /最新レス/.test($(el).text().replace(/\s+/g, ' ').trim())).first().attr('href') || '');
      if (latestHref) {
        try {
          const latestUrl = new URL(latestHref, 'https://bakusai.com');
          const sameThread = latestUrl.hostname === 'bakusai.com' &&
            latestUrl.pathname.includes('/thr_res/') &&
            latestUrl.pathname.includes('/tid=' + (target.pathname.match(/\/tid=(\d+)/)?.[1] || ''));
          if (sameThread) {
            latestPageFetch.attempted = true;
            latestPageFetch.finalUrl = latestUrl.toString();
            const latestHtml = await fetchHtml(latestUrl.toString());
            const latest$ = cheerio.load(latestHtml);
            const currentCount = $('[id="res_block"]').length;
            const latestCount = latest$('[id="res_block"]').length;
            const currentNo = Number(($('[id="res_block"]').first().find('.res_rotundate').text().match(/#(\d+)/) || [])[1] || 0);
            const latestNo = Number((latest$('[id="res_block"]').first().find('.res_rotundate').text().match(/#(\d+)/) || [])[1] || 0);
            latestPageFetch.ok = latestCount > 0;
            latestPageFetch.currentVisiblePost = currentNo || null;
            latestPageFetch.latestVisiblePost = latestNo || null;
            if (latestCount > currentCount || latestNo > currentNo) {
              html = latestHtml;
              $ = latest$;
            }
          }
        } catch (error) {
          latestPageFetch.error = String(error?.message || error).slice(0, 180);
        }
      }
      const title = $("title").first().text().replace(/\s+/g, " ").trim();
      const bodyText = $("body").text().replace(/\s+/g, " ");
      if (/アクセスエラー|アクセスが制限/i.test(title + " " + bodyText.slice(0, 1200))) {
        bakusaiAccessBlockedUntil = Date.now() + 10 * 60 * 1000;
        console.log(JSON.stringify({ event: "bakusai_access_blocked", title, htmlBytes: Buffer.byteLength(html), cooldownUntil: new Date(bakusaiAccessBlockedUntil).toISOString() }));
        return send(res, 502, { ok: false, error: "bakusai_access_blocked", detail: "爆サイ側からアクセスエラーページが返されました。投稿本文は取得できていません。アクセス集中を避けるため10分間は自動再取得を停止します。" }, origin);
      }
      replyCount = null;
      $('[class*="res_count"],[class*="rescount"],[class*="thread_count"],[data-res-count]').each((_, el) => {
        const value = $(el).attr("data-res-count") || $(el).text();
        const match = String(value).match(/([0-9,]{1,6})/);
        if (match) replyCount = Math.max(replyCount || 0, Number(match[1].replace(/,/g, "")));
      });
      const countPatterns = [
        /(?:総レス数|レス数|レス件数|全レス)\s*[：:]?\s*([0-9,]{1,6})/i,
        /([0-9,]{1,6})\s*レス(?:\s|　|$)/i
      ];
      for (const pattern of countPatterns) {
        const match = bodyText.match(pattern);
        if (match) replyCount = Math.max(replyCount || 0, Number(match[1].replace(/,/g, "")));
      }
      const responseIds = [...html.matchAll(/(?:id=["'](?:res|レス|response)[_-]?(\d{1,4})["']|data-res-no=["'](\d{1,4})["'])/gi)]
        .map(m => Number(m[1] || m[2])).filter(Number.isFinite);
      if (responseIds.length) replyCount = Math.max(replyCount || 0, ...responseIds);
      // Compare the persistent raw cache only after the current thread's reply
      // count has been parsed. Evaluating this before parsing caused a
      // ReferenceError and prevented cache reuse on every request.
      const cacheAgeMs = persistentCacheAge;
      if (!forceBakusaiRefresh && Array.isArray(persistentCacheSaved?.rawPosts) && persistentCacheSaved.rawPosts.length > 0 &&
          Number.isFinite(persistentCacheSaved.replyCount) && Number.isInteger(replyCount) &&
          replyCount >= persistentCacheSaved.replyCount && replyCount - persistentCacheSaved.replyCount <= 180 &&
          cacheAgeMs >= 0 && cacheAgeMs < 24 * 60 * 60 * 1000) {
        cachedRawPosts = persistentCacheSaved.rawPosts;
        cachedReplyCount = persistentCacheSaved.replyCount;
        cachedRawSavedAt = persistentCacheSaved.savedAt;
        console.log(JSON.stringify({ event: "bakusai_server_raw_cache_candidate", cacheId: persistentCacheId, ageMs: cacheAgeMs, cachedPosts: cachedRawPosts.length, newReplies: replyCount - cachedReplyCount }));
      }
      let successorUrl = null;
      $('a[href*="/thr_res/"]').each((_, el) => {
        const label = $(el).text().replace(/\s+/g, " ").trim();
        const href = $(el).attr("href") || "";
        if (!successorUrl && /次スレ|新スレ|続スレ|次のスレ/i.test(label) && href.includes("/tid=")) {
          try { const u = new URL(href, "https://bakusai.com"); if (u.hostname === "bakusai.com") successorUrl = u.toString(); } catch {}
        }
      });
      if (replyCount !== null && replyCount >= 999 && !successorUrl) {
        const ctgid = Number(target.pathname.match(/\/ctgid=(\d+)/)?.[1] || 0);
        const bid = Number(target.pathname.match(/\/bid=(\d+)/)?.[1] || 0);
        const currentId = Number(target.pathname.match(/\/tid=(\d+)/)?.[1] || 0);
        const currentKey = normalizeTitle(title);
        const candidates = [];
        for (let page = 1; page <= 9; page++) {
          const listingUrl = page === 1
            ? `https://bakusai.com/thr_tl/acode=8/ctgid=${ctgid}/bid=${bid}/`
            : `https://bakusai.com/thr_tl/acode=8/ctgid=${ctgid}/bid=${bid}/p=${page}/`;
          try {
            const listingHtml = await fetchHtml(listingUrl);
            const listing = cheerio.load(listingHtml);
            listing('a[href*="/thr_res/"][href*="/tid="]').each((_, el) => {
              const href = listing(el).attr("href") || "";
              const label = listing(el).text().replace(/\s+/g, " ").trim();
              const id = Number(href.match(/\/tid=(\d+)/)?.[1] || 0);
              const key = normalizeTitle(label);
              if (id > currentId && key && key === currentKey) {
                try { candidates.push(new URL(href, "https://bakusai.com").toString()); } catch {}
              }
            });
          } catch {}
        }
        if (candidates.length) successorUrl = candidates.sort((a,b) =>
          Number(b.match(/\/tid=(\d+)/)?.[1] || 0) - Number(a.match(/\/tid=(\d+)/)?.[1] || 0))[0];
      }
      // Read the newest visible post timestamp when the public thread page exposes one.
      // Prefer explicit machine-readable timestamps; fall back to visible date strings.
      const dateCandidates = [];
      $("time[datetime], [datetime], [data-time]").each((_, el) => {
        const raw = $(el).attr("datetime") || $(el).attr("data-time") || "";
        if (!raw) return;
        let parsed = Date.parse(raw);
        if (!Number.isFinite(parsed) && /^\d{10,13}$/.test(raw)) parsed = Number(raw) * (raw.length === 10 ? 1000 : 1);
        if (Number.isFinite(parsed) && parsed > 0) dateCandidates.push(parsed);
      });
      const visibleDatePattern = /20\d{2}[年\/.\-]\s?\d{1,2}[月\/.\-]\s?\d{1,2}日?(?:\s*[（(]?[月火水木金土日](?:曜)?[）)]?)?(?:\s*[T ]\s*\d{1,2}:\d{2}(?::\d{2})?)?/g;
      const visibleDates = [...bodyText.matchAll(visibleDatePattern)].map(match => match[0]);
      const latestLabelText = $(".last-posted-at").first().text().replace(/\s+/g, " ").trim();
      const latestLabelMatch = latestLabelText.match(visibleDatePattern);
      if (latestLabelMatch) visibleDates.push(latestLabelMatch[0]);
      for (const raw of visibleDates) {
        const normalized = raw.replace(/年|月/g, "/").replace(/日/g, "").replace(/[.]/g, "/").replace(/[（(]?[月火水木金土日](?:曜)?[）)]?/g, "").replace(/\s*T\s*/, " ").trim();
        // Bakusai's visible timestamps are Japan local time, not server-local/UTC.
        // Explicitly attach +09:00 so the browser does not add another nine hours.
        const hasClock = /\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(normalized);
        const parsed = Date.parse(normalized.replace(" ", "T") + (hasClock ? "+09:00" : "T00:00:00+09:00"));
        if (Number.isFinite(parsed) && parsed > 0) dateCandidates.push(parsed);
      }
      // Derive the displayed latest-post time only from the newest actual reply,
      // not arbitrary page metadata (which can contain unrelated/future timestamps).
      const newestReplyHeader = $('[id="res_block"]').first().find('.res_header').first().text().replace(/\s+/g, ' ').trim();
      const newestReplyDate = newestReplyHeader.match(/20\d{2}[年\/.\-]\s?\d{1,2}[月\/.\-]\s?\d{1,2}(?:日)?(?:\s*[（(]?[月火水木金土日](?:曜)?[）)]?)?\s+\d{1,2}:\d{2}(?::\d{2})?/);
      let latestPostAt = null;
      // Bakusai currently renders post numbers in span.res_rotundate (not links),
      // with date and body in sibling .res_header and .res_body elements.
      const extractedPosts = new Map();
      if (cachedRawPosts) {
        for (const post of cachedRawPosts) {
          if (post && Number.isInteger(post.postNo) && post.postNo > 0 && typeof post.date === "string") {
            extractedPosts.set(post.postNo, { postNo: post.postNo, date: post.date, excerpt: String(post.excerpt || "").slice(0,220), fullText: String(post.fullText || post.excerpt || "").slice(0,220) });
          }
        }
      }
      const usePersistentRawCache = Boolean(cachedRawPosts && extractedPosts.size > 0);
      const pageFetches = [];
      const baseThreadUrl = new URL(target.toString());
      baseThreadUrl.search = "";
      baseThreadUrl.hash = "";
      // Accept stored links with optional pagination suffixes and rebuild each page from the thread root.
      baseThreadUrl.pathname = baseThreadUrl.pathname.replace(/(?:\/(?:p|tp|rw)=\d+)+\/?$/, "").replace(/\/$/, "") + "/";
      // Page completeness is checked against 20 parsed replies per page.
      // Keep page-count math consistent with that check.
      const pageCount = replyCount !== null && replyCount > 0 ? Math.ceil(replyCount / 20) : 1;
      const recent30Only = requestUrl.searchParams.get("window") === "30d";
      const previousDayOnly = requestUrl.searchParams.get("window") === "previous-day";
      const nowJstForWindow = new Date(Date.now() + 9 * 60 * 60 * 1000);
      const cutoff30ForWindow = new Date(nowJstForWindow.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      // Store ranking needs only the trailing 30 days. Fetch newest pages first
      // and stop as soon as a dated post crosses that boundary.
      const maxPagesToFetch = Math.min(pageCount, 100);
      let pageNumbers = Array.from({ length: maxPagesToFetch }, (_, i) => pageCount - i);
      if (!pageNumbers.includes(1) && pageCount <= 20) pageNumbers.push(1);
      const findPostDate = node => {
        // Prefer the complete visible reply header. A nested commentTime element can
        // contain only a day fragment (for example "2"), which is not a usable date.
        const visibleHeader = node.find('.res_header').first();
        const headerText = (visibleHeader.length ? visibleHeader.text() : node.find('[itemprop="commentTime"]').first().text()).replace(/\s+/g, ' ').trim();
        const machineDates = node.find('time,[datetime],[data-time],[title]').map((_, el) => {
          const attrs = el.attribs || {};
          return attrs.datetime || attrs['data-time'] || attrs.title || '';
        }).get();
        // Convert Unix timestamps exposed by individual reply elements into
        // Japan-local text so the shared parser does not mistake UTC for JST.
        for (const raw of machineDates) {
          const valueText = String(raw).trim();
          if (!/^\d{10,13}$/.test(valueText)) continue;
          const value = Number(valueText) * (valueText.length === 10 ? 1000 : 1);
          if (!Number.isFinite(value) || value <= 0) continue;
          const jst = new Date(value + 9 * 60 * 60 * 1000);
          machineDates.push(jst.toISOString().slice(0, 19).replace('T', ' '));
          break;
        }
        const candidates = [headerText, ...machineDates, node.text()];
        const datePattern = /20\d{2}[年\/.-]\s?\d{1,2}[月\/.-]\s?\d{1,2}(?:日)?(?:\s*[（(]?[月火水木金土日](?:曜)?[）)])?(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?)?/;
        for (const candidate of candidates) {
          const match = String(candidate || '').replace(/T(?=\d{1,2}:)/g, ' ').match(datePattern);
          if (match) return match[0];
        }
        // Some Bakusai layouts omit the year in each reply header (e.g. 12/06 06:58).
        const shortDatePattern = /(?:^|[^0-9])(\d{1,2})[\/月.](\d{1,2})(?:日)?\s*(?:[（(]?[月火水木金土日](?:曜)?[）)])?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/;
        for (const candidate of candidates) {
          const match = String(candidate || '').match(shortDatePattern);
          if (!match) continue;
          const now = new Date();
          let year = now.getFullYear();
          let timestamp = Date.UTC(year, Number(match[1]) - 1, Number(match[2]), Number(match[3]) - 9, Number(match[4]), Number(match[5] || 0));
          if (timestamp > Date.now() + 2 * 86400000) timestamp = Date.UTC(year - 1, Number(match[1]) - 1, Number(match[2]), Number(match[3]) - 9, Number(match[4]), Number(match[5] || 0));
          // Keep Japan-local wall time; parseJstPostTimestamp applies +09:00 once.
          const jst = new Date(timestamp + 9 * 60 * 60 * 1000);
          return jst.toISOString().slice(0, 19).replace('T', ' ');
        }
        return null;
      };
      const parsePostsFromPage = pageHtml => {
        const page$ = cheerio.load(pageHtml);
        page$('[id="res_block"]').each((_, el) => {
          const block = page$(el);
          const numberText = block.find('.res_rotundate').first().text().replace(/\s+/g, ' ').trim();
          const numberMatch = numberText.match(/#\s*(\d{1,4})/);
          if (!numberMatch) return;
          const postNo = Number(numberMatch[1]);
          // Bakusai includes a non-reply placeholder labelled #0; exclude it.
          if (!Number.isInteger(postNo) || postNo < 1) return;
          const headerText = block.find('.res_header').first().text().replace(/\s+/g, ' ').trim();
          const bodyNode = block.find('.res_body,.resbody,[class*="res_body"],[class*="resbody"]').first();
          const dateMatch = findPostDate(block);
          let excerpt = bodyNode.text().replace(/\s+/g, ' ').trim().replace(/\[匿名さん\]/g, '').trim();
          const existing = extractedPosts.get(postNo);
          if (!existing || excerpt.length > (existing.fullText?.length || existing.excerpt.length)) extractedPosts.set(postNo, { postNo, date: dateMatch || (existing?.date || null), excerpt: excerpt.slice(0, 220), fullText: excerpt });
        });
        page$('.res_list_article[id^="res"]').each((_, el) => {
          const article = page$(el);
          const idMatch = (article.attr('id') || '').match(/^res(\d{1,4})$/);
          if (!idMatch) return;
          const postNo = Number(idMatch[1]);
          if (!Number.isInteger(postNo) || postNo < 1) return;
          const dateText = article.find('[itemprop="commentTime"]').first().text().replace(/\s+/g, ' ').trim();
          const bodyNode = article.find('[itemprop="commentText"], .resbody, .res_body, [class*="res_body"]').first();
          let excerpt = bodyNode.text().replace(/\s+/g, ' ').trim().replace(/\[匿名さん\]/g, '').replace(/返信移動/g, '').trim();
          const dateMatch = findPostDate(article);
          const existing = extractedPosts.get(postNo);
          if (!existing || excerpt.length > (existing.fullText?.length || existing.excerpt.length)) extractedPosts.set(postNo, { postNo, date: dateMatch || (existing?.date || null), excerpt: excerpt.slice(0, 220), fullText: excerpt });
        });
      };
      const fetchPage = async pageNo => {
        const pageUrl = new URL(baseThreadUrl.toString());
        pageUrl.pathname = pageUrl.pathname.replace(/\/$/, '') + (pageNo > 1 ? '/p=' + pageNo : '') + '/tp=1/';
        let lastError = null;
        const isRolling24h = requestUrl.searchParams.get("window") === "24h";
        // Recent-page requests are the critical path for store ranking. Give
        // Bakusai a realistic response window and one retry instead of failing
        // the newest pages after a short 8-second timeout.
        const maxAttempts = isRolling24h ? 3 : 2;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            if (attempt) await new Promise(resolve => setTimeout(resolve, isRolling24h ? 1800 * attempt : 900));
            const pageHtml = await fetchHtml(pageUrl.toString(), isRolling24h ? 25000 : 12000);
            parsePostsFromPage(pageHtml);
            const page$ = cheerio.load(pageHtml);
            const blockPostNos = page$('[id="res_block"]').map((_, el) => {
              const matchBlock = page$(el).find('.res_rotundate').first().text().match(/#\s*(\d{1,4})/);
              return matchBlock ? Number(matchBlock[1]) : null;
            }).get().filter(value => Number.isInteger(value) && value > 0);
            const articlePostNos = page$('.res_list_article[id^="res"]').map((_, el) => {
              const matchArticle = (page$(el).attr('id') || '').match(/^res(\d{1,4})$/);
              return matchArticle ? Number(matchArticle[1]) : null;
            }).get().filter(value => Number.isInteger(value) && value > 0);
            const pagePostNos = [...new Set([...blockPostNos, ...articlePostNos])];
            return { page: pageNo, ok: true, parsed: pagePostNos.length, minPostNo: pagePostNos.length ? Math.min(...pagePostNos) : null, maxPostNo: pagePostNos.length ? Math.max(...pagePostNos) : null, retried: attempt > 0 };
          } catch (error) {
            lastError = error;
          }
        }
        return { page: pageNo, ok: false, error: String(lastError?.message || lastError).slice(0, 120), retried: true };
      };
      const recent24Only = requestUrl.searchParams.get("window") === "24h";
      if (recent24Only || previousDayOnly) {
        const checkedPages = [];
        const nowJstForDaily = new Date(Date.now() + 9 * 60 * 60 * 1000);
        const previousDayDate = new Date(Date.UTC(nowJstForDaily.getUTCFullYear(), nowJstForDaily.getUTCMonth(), nowJstForDaily.getUTCDate() - 1)).toISOString().slice(0, 10);
        const previousDayStartAt = Date.parse(previousDayDate + "T00:00:00+09:00");
        // Keep a 48-hour raw timestamp window so a persistent cache can be
        // reused for up to 24 hours while still covering the current rolling day.
        const cutoff24ForFetch = previousDayOnly ? previousDayStartAt : Date.now() - (usePersistentRawCache ? 0 : 48) * 60 * 60 * 1000;
        // On a cache hit, refresh only enough newest pages to cover newly added
        // reply numbers; on a cold start, walk until the 48-hour safety boundary.
        const cachedNewPageCount = usePersistentRawCache ? Math.max(1, Math.ceil(Math.max(0, replyCount - cachedReplyCount) / 20)) : 0;
        const recent24PageNumbers = Array.from({ length: Math.min(maxPagesToFetch, usePersistentRawCache ? cachedNewPageCount : 10) }, (_, index) => index + 1);
        // Fetch recent pages one at a time. Parallel requests caused 502/503
        // responses from Bakusai; serial requests with per-page retries are more
        // reliable and preserve strict completeness checks for the 24-hour count.
        for (const pageNo of recent24PageNumbers) {
          const result = await fetchPage(pageNo);
          pageFetches.push(result);checkedPages.push(pageNo);
          const timestamps = [...extractedPosts.values()].map(post => {
            const match = String(post.date || "").match(/(20\d{2})[年\/.\-]\s?(\d{1,2})[月\/.\-]\s?(\d{1,2})(?:日)?(?:\s*[（(]?[月火水木金土日](?:曜)?[）)]?)?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
            return match ? Date.UTC(Number(match[1]), Number(match[2])-1, Number(match[3]), Number(match[4])-9, Number(match[5]), Number(match[6] || 0)) : null;
          }).filter(Number.isFinite);
          const oldest = timestamps.length ? Math.min(...timestamps) : null;
          const newest = timestamps.length ? Math.max(...timestamps) : null;
          if (usePersistentRawCache) {
            if (checkedPages.length >= recent24PageNumbers.length) break;
          } else if ((oldest !== null && oldest <= cutoff24ForFetch) || (newest !== null && newest < cutoff24ForFetch)) break;
        }
        pageNumbers = checkedPages;
      } else if (recent30Only) {
        const checkedPages = [];
        for (const pageNo of pageNumbers) {
          const result = await fetchPage(pageNo);
          pageFetches.push(result);
          checkedPages.push(pageNo);
          const dates = [...extractedPosts.values()].map(post => {
            const match = String(post.date || "").match(/(20\d{2})\D+(\d{1,2})\D+(\d{1,2})/);
            return match ? match[1] + "-" + String(match[2]).padStart(2,"0") + "-" + String(match[3]).padStart(2,"0") : null;
          }).filter(Boolean);
          if (dates.some(date => date <= cutoff30ForWindow)) break;
        }
        pageNumbers = checkedPages;
      } else {
        for (let offset = 0; offset < pageNumbers.length; offset += 8) {
          const batch = await Promise.all(pageNumbers.slice(offset, offset + 8).map(fetchPage));
          pageFetches.push(...batch);
        }
      }
      pageFetches.sort((a, b) => a.page - b.page);
      const posts = [...extractedPosts.values()].sort((a,b) => b.postNo-a.postNo).slice(0,20).map(({ postNo, date }) => ({ postNo, date }));
      // Count all public posts parsed from the fetched page, not only the 20 shown in the UI.
      // Use Japan-local calendar dates so the 365-day window matches the app audience.
      const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
      const cutoffJst = new Date(nowJst.getTime() - 365 * 24 * 60 * 60 * 1000);
      const recent365Cutoff = cutoffJst.toISOString().slice(0, 10);
      const parseJstPostTimestamp = value => {
        const match = String(value || "").match(/(20\d{2})[年\/\.\-]\s?(\d{1,2})[月\/\.\-]\s?(\d{1,2})(?:日)?(?:\s*[（(]?[月火水木金土日](?:曜)?[）)]?)?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
        if (!match || match[4] === undefined) return null;
        return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]) - 9, Number(match[5]), Number(match[6] || 0));
      };
      // Determine the latest time only after all fetched pages have been parsed.
      const newestParsedReply = [...extractedPosts.values()].sort((a, b) => b.postNo - a.postNo)[0];
      const newestParsedReplyTimestamp = newestParsedReply?.date ? parseJstPostTimestamp(newestParsedReply.date) : null;
      const fallbackLatestTimestamp = (newestReplyDate ? parseJstPostTimestamp(newestReplyDate[0]) : null) ?? parseJstPostTimestamp(latestLabelText);
      const chosenLatestTimestamp = newestParsedReplyTimestamp ?? fallbackLatestTimestamp;
      latestPostAt = Number.isFinite(chosenLatestTimestamp) && chosenLatestTimestamp <= Date.now() + 120000
        ? new Date(chosenLatestTimestamp).toISOString()
        : null;
      const datedPublicPosts = [...extractedPosts.values()].map(post => {
        const match = String(post.date || "").match(/(20\d{2})\D+(\d{1,2})\D+(\d{1,2})/);
        if (!match) return null;
        return { postNo: post.postNo, date: match[1] + "-" + String(match[2]).padStart(2,"0") + "-" + String(match[3]).padStart(2,"0"), timestamp: parseJstPostTimestamp(post.date) };
      }).filter(Boolean);
      const cutoff30Jst = new Date(nowJst.getTime() - 30 * 24 * 60 * 60 * 1000);
      const recent30Cutoff = cutoff30Jst.toISOString().slice(0, 10);
      const foldKana = value => String(value || "").normalize("NFKC").replace(/[ァ-ヶ]/g, character => String.fromCharCode(character.charCodeAt(0) - 0x60));
      // Exclude posts that allege or hint at private sexual conduct from popularity metrics.
      const isSensitiveSexualClaimPost = post => {
        const body = String(extractedPosts.get(post.postNo)?.fullText || extractedPosts.get(post.postNo)?.excerpt || "").normalize("NFKC");
        return /本番|生中|中出し|ゴムなし|ゴム無し|挿入|スペサ|スペシャルサービス|裏オプション|裏メニュー|(?:NN|NS)(?:対応|可|可能|あり|有り|店外|直|確定|疑惑|の噂)|(?:対応|可|可能|あり|有り|店外|直|確定|疑惑|の噂)(?:NN|NS)/i.test(body);
      };
      const safeDatedPublicPosts = datedPublicPosts.filter(post => !isSensitiveSexualClaimPost(post));
      const recent365Count = safeDatedPublicPosts.filter(post => post.date >= recent365Cutoff).length;
      const recent30Count = safeDatedPublicPosts.filter(post => post.date >= recent30Cutoff).length;
      const countMentionsSince = cutoff => Object.fromEntries(mentionNames.map(name => {
        const foldedName = foldKana(name);
        const hits = datedPublicPosts.filter(post => {
          if (post.date < cutoff || isSensitiveSexualClaimPost(post)) return false;
          const excerpt = extractedPosts.get(post.postNo)?.fullText || extractedPosts.get(post.postNo)?.excerpt || "";
          return foldKana(excerpt).includes(foldedName);
        }).sort((a, b) => a.postNo - b.postNo);
        return [name, { count: hits.length, postNumbers: hits.map(post => post.postNo) }];
      }));
      const recent365Mentions = countMentionsSince(recent365Cutoff);
      const recent30Mentions = countMentionsSince(recent30Cutoff);
      const oldestParsedPostDate = datedPublicPosts.length
        ? datedPublicPosts.reduce((oldest, post) => post.date < oldest ? post.date : oldest, datedPublicPosts[0].date)
        : null;
      const reached365Boundary = Boolean(oldestParsedPostDate && oldestParsedPostDate <= recent365Cutoff);
      const allPostsDated = datedPublicPosts.length === extractedPosts.size;
      const hasPostMarkers = extractedPosts.size > 0 || pageFetches.some(page => page.parsed > 0) || replyCount === 0;
      const fetchedPagesParsed = pageFetches.length === pageNumbers.length && pageFetches.every(page => page.ok && page.parsed === Math.max(0, Math.min(20, replyCount - ((page.page - 1) * 20))));
      const allPagesFetched = pageNumbers.length === pageCount && fetchedPagesParsed;
      const recent365Complete = Boolean(replyCount !== null && hasPostMarkers && allPostsDated && fetchedPagesParsed && (allPagesFetched || reached365Boundary));
      const reached30Boundary = Boolean(oldestParsedPostDate && oldestParsedPostDate <= recent30Cutoff);
      const recent30Complete = Boolean(replyCount !== null && hasPostMarkers && allPostsDated && fetchedPagesParsed && (allPagesFetched || reached30Boundary));
      const cutoff24At = Date.now() - 24 * 60 * 60 * 1000;
      const timestampedPublicPosts = datedPublicPosts.filter(post => Number.isFinite(post.timestamp));
      const recent24RawCount = timestampedPublicPosts.filter(post => post.timestamp >= cutoff24At && post.timestamp <= Date.now()).length;
      const nowJstForDailyCount = new Date(Date.now() + 9 * 60 * 60 * 1000);
      const previousDay = new Date(Date.UTC(nowJstForDailyCount.getUTCFullYear(), nowJstForDailyCount.getUTCMonth(), nowJstForDailyCount.getUTCDate() - 1)).toISOString().slice(0, 10);
      const previousDayStartAt = Date.parse(previousDay + "T00:00:00+09:00");
      const previousDayEndAt = previousDayStartAt + 24 * 60 * 60 * 1000;
      const previousDayRawCount = timestampedPublicPosts.filter(post => post.timestamp >= previousDayStartAt && post.timestamp < previousDayEndAt).length;
      const oldestTimestamp = timestampedPublicPosts.length ? Math.min(...timestampedPublicPosts.map(post => post.timestamp)) : null;
      const newestTimestamp = timestampedPublicPosts.length ? Math.max(...timestampedPublicPosts.map(post => post.timestamp)) : null;
      const isDeletedPlaceholderPost = post => /(?:この投稿は削除されました|投稿者により削除されました|投稿者が削除しました|このレスは削除されました|削除されました|投稿が削除されました)/.test([post.fullText, post.excerpt].filter(Boolean).join(" ").normalize("NFKC").replace(/\s+/g, " ").trim());
      // Deleted replies have no public timestamp by design; they must not invalidate an otherwise complete count.
      const missingTimestampPosts = [...extractedPosts.values()].filter(post => !isDeletedPlaceholderPost(post) && !Number.isFinite(post.date ? parseJstPostTimestamp(post.date) : null));
      const allPostsTimestamped = missingTimestampPosts.length === 0;
      const recent24BoundaryReached = Boolean(oldestTimestamp !== null && oldestTimestamp <= cutoff24At);
      const newestAlreadyOlderThan24h = Boolean(newestTimestamp !== null && newestTimestamp < cutoff24At);
      const recent24PagesParsed = recent24Only ? pageFetches.length === pageNumbers.length && pageFetches.every(page => page.ok && page.parsed > 0) : fetchedPagesParsed;
      const recent24Complete = Boolean(hasPostMarkers && allPostsTimestamped && recent24PagesParsed && (allPagesFetched || recent24BoundaryReached || newestAlreadyOlderThan24h));
      const previousDayBoundaryReached = Boolean(oldestTimestamp !== null && oldestTimestamp <= previousDayStartAt);
      const newestOlderThanPreviousDay = Boolean(newestTimestamp !== null && newestTimestamp < previousDayStartAt);
      const previousDayComplete = Boolean(previousDayOnly && hasPostMarkers && allPostsTimestamped && recent24PagesParsed && (allPagesFetched || previousDayBoundaryReached || newestOlderThanPreviousDay));
      const previousDayCount = previousDayComplete ? previousDayRawCount : null;
      // Never report zero when the thread's own latest-post label proves activity
      // within the rolling 24-hour window. In that case the per-post timestamp parser
      // has missed records, so the count is unknown rather than zero.
      const latestLabelTimestamp = parseJstPostTimestamp(latestLabelText);
      const latestLabelIsRecent = Number.isFinite(latestLabelTimestamp) && latestLabelTimestamp >= cutoff24At && latestLabelTimestamp <= Date.now();
      const recent24Count = recent24Complete && !(recent24RawCount === 0 && latestLabelIsRecent) ? recent24RawCount : null;
      // In an individual cast thread, "上げるな" usually means "do not bump this thread":
      // replies push the thread upward and make the cast more visible. Do not confuse this
      // with a request to keep the cast out of a ranking.
      const bumpSuppressionTerms = [
        /(?:スレッド|スレ|個スレ|個人スレ|このスレ|レス|書き込み|書込|投稿).{0,14}(?:上げるな|あげるな|上げんな|あげんな|ageるな|ageんな)/i,
        /(?:上げるな|あげるな|上げんな|あげんな|ageるな|ageんな).{0,14}(?:スレッド|スレ|個スレ|個人スレ|レス|書き込み|書込|投稿)/i,
        /(?:^|[^ぁ-んァ-ヶ一-龠])(?:上げるな|あげるな|上げんな|あげんな|ageるな|ageんな)(?:$|[^ぁ-んァ-ヶ一-龠])/i,
        /(?:sage進行|sageで(?:頼む|お願いします|いい)|age禁止|スレを上げないで)/i,
        /(?:書き込むな|書き込みするな|レスするな|レスすんな).{0,12}(?:スレ|個スレ|個人スレ|上がる|上げ)/i,
        /(?:スレ|個スレ|個人スレ).{0,12}(?:書き込むな|書き込みするな|レスするな|レスすんな)/i
      ];
      const bumpSuppressionPosts = datedPublicPosts.filter(post => {
        if (post.date < recent365Cutoff || isSensitiveSexualClaimPost(post)) return false;
        const body = String(extractedPosts.get(post.postNo)?.fullText || extractedPosts.get(post.postNo)?.excerpt || "").normalize("NFKC");
        // Exclude explicit requests about ranking position, ratings, prices, or sales;
        // the signal is specifically about avoiding a reply that bumps this thread.
        if (/(?:ランキング|順位|評価|点数|価格|売上)/.test(body)) return false;
        return bumpSuppressionTerms.some(pattern => pattern.test(body));
      });
      const visibilitySuppression = {
        recent365Count: bumpSuppressionPosts.length,
        complete: recent365Complete,
        signalType: "thread_bump_suppression",
        possibleFavoriteConcealment: recent365Complete && bumpSuppressionPosts.length >= 2,
        interpretation: recent365Complete && bumpSuppressionPosts.length >= 2
          ? "個人掲示板への書き込みでスレッドが上位に上がり目立つことを避ける投稿が複数確認されました。お気に入り隠し・高人気の可能性を示す兆候ですが、人気の断定材料ではありません。"
          : bumpSuppressionPosts.length
            ? "スレッドを上げない・書き込まない趣旨の投稿を確認しました。件数が少ないため人気傾向の断定はできません。"
            : "スレッドを上げない趣旨の投稿は確認できていません（投稿なしとは限りません）。"
      };
      const switched = Boolean(replyCount !== null && replyCount >= 999 && successorUrl);
      const postNumberAnchors = $('[class*="res_rotundate"]').filter((_, el) => /^#\d{1,4}$/.test($(el).text().trim())).length;
      const paginationLinks = $('a[href*="tp="]').slice(0, 30).map((_, el) => ({ text: $(el).text().replace(/\s+/g, ' ').trim().slice(0, 50), href: $(el).attr('href') || '' })).get();
      const structuralSamples = $('[id*="res"],[class*="res"],[id*="post"],[class*="post"]').slice(0, 18).map((_, el) => ({
        tag: el.tagName || '',
        id: ($(el).attr('id') || '').slice(0, 100),
        className: ($(el).attr('class') || '').toString().slice(0, 140)
      })).get();
      const raw471 = html.indexOf("#471");
      const raw471Context = null;
      const rawBodyMarkers = (html.match(/res_body/g) || []).length;
      const rawPostMarkers = (html.match(/res_rotundate/g) || []).length;
      const rawTargetText = html.includes("本当に一理あると思うこれに尽きる");
      console.log(JSON.stringify({ event: "bakusai_fetch_diagnostic", httpStatus: 200, htmlBytes: Buffer.byteLength(html), title, bodyTextLength: bodyText.length, postNumberAnchors, extractedPosts: posts.length, latestPageFetch, raw471Found: raw471 >= 0, rawBodyMarkers, rawPostMarkers, paginationLinks, structuralSamples, recent24Diagnostic: { recent24Only, pageCount, requestedPages: pageNumbers, fetchedPages: pageFetches.map(page => ({ page: page.page, ok: page.ok, parsed: page.parsed, minPostNo: page.minPostNo, maxPostNo: page.maxPostNo })), extractedPostCount: extractedPosts.size, datedPostCount: datedPublicPosts.length, timestampedPostCount: timestampedPublicPosts.length, recent24RawCount, cutoff24At, oldestTimestamp, newestTimestamp, allPostsTimestamped, missingTimestampPosts: missingTimestampPosts.slice(0, 20).map(post => ({ postNo: post.postNo, date: post.date, excerpt: post.excerpt })), replyHeaderSamples: $('[id="res_block"]').slice(0, 5).map((_, el) => ({ postNo: $(el).find('.res_rotundate').first().text().trim(), header: $(el).find('.res_header').first().text().replace(/\s+/g, ' ').trim().slice(0, 180) })).get(), articleDateSamples: $('.res_list_article[id^="res"]').slice(0, 5).map((_, el) => { const article = $(el); return { id: article.attr('id'), dateText: article.find('[itemprop="commentTime"]').first().text().replace(/\\s+/g, ' ').trim(), header: article.find('.res_header').first().text().replace(/\\s+/g, ' ').trim().slice(0, 180), html: (article.html() || '').slice(0, 700) }; }).get(), recent24PagesParsed, recent24BoundaryReached, allPagesFetched, newestAlreadyOlderThan24h, recent24Complete, latestLabelText, latestLabelTimestamp, latestLabelIsRecent, failureReasons: [!hasPostMarkers ? "no_post_markers" : null, !allPostsTimestamped ? "some_extracted_posts_have_no_timestamp" : null, !recent24PagesParsed ? "one_or_more_pages_failed_or_empty" : null, !(allPagesFetched || recent24BoundaryReached || newestAlreadyOlderThan24h) ? "24h_boundary_not_reached" : null].filter(Boolean) } }));
      const responsePayload = {
        ok: true, title, replyCount, threshold: 999, reached: replyCount !== null && replyCount >= 999,
        diagnostics: { htmlBytes: Buffer.byteLength(html), bodyTextLength: bodyText.length, postNumberAnchors, extractedPosts: posts.length, parsedPublicPosts: extractedPosts.size, recent365Count, recent365Complete, recent365Cutoff, recent30Count, recent30Complete, recent30Cutoff, recent24Count, recent24Complete, oldestParsedPostDate, latestPageFetch, pageFetches, pageCount, recent24Only, recent24PagesParsed, recent24RawCount, recent24Complete, latestLabelText, latestLabelTimestamp, latestLabelIsRecent, oldestTimestamp, newestTimestamp, allPostsTimestamped, missingTimestampPosts: missingTimestampPosts.slice(0, 20).map(post => ({ postNo: post.postNo, date: post.date, excerpt: post.excerpt })), recent24BoundaryReached, pageDateSamples: pageFetches.map(page => ({page:page.page,parsed:page.parsed,minPostNo:page.minPostNo,maxPostNo:page.maxPostNo})), postDateSamples: [...extractedPosts.values()].slice(0, 25).map(post => ({postNo:post.postNo,date:post.date})), paginationLinks, structuralSamples },
        activeUrl: switched ? successorUrl : target.toString(), successorUrl, switched,
        latestPostAt,
        recent365Count, recent365Complete, recent365Cutoff, recent30Count, recent30Complete, recent30Cutoff, recent24Count, recent24Complete, previousDay, previousDayCount, previousDayComplete, previousDayStartAt, previousDayEndAt, oldestParsedPostDate, recent365Mentions, recent30Mentions,
        visibilitySuppression,
        posts,
        postsAvailable: posts.length > 0,
        checkedAt: new Date().toISOString(),
        note: replyCount === null ? "公開ページからレス数を判読できません。未確認として現行リンクを維持しました。" :
          switched ? "999レス到達を確認し、同一タイトルの後継スレッドへ切り替えました。" :
          replyCount >= 999 ? "999レス到達を確認しましたが、同一タイトルの後継スレッドを確認できません。現行リンクを維持しました。" :
          "999レス未満です。現行スレッドを維持しました。"
      };
      const rawCacheCutoff = Date.now() - 48 * 60 * 60 * 1000;
      const rawCachePosts = [...extractedPosts.values()].filter(post => {
        const timestamp = post.date ? parseJstPostTimestamp(post.date) : null;
        return Number.isFinite(timestamp);
      }).map(post => ({ postNo: post.postNo, date: post.date, excerpt: String(post.excerpt || "").slice(0,220), fullText: String(post.fullText || post.excerpt || "").slice(0,220) }));
      const rawCacheOldest = rawCachePosts.reduce((oldest, post) => {
        const timestamp = parseJstPostTimestamp(post.date);
        return timestamp < oldest ? timestamp : oldest;
      }, Infinity);
      const rawCacheCoverageComplete = allPostsTimestamped && (rawCacheOldest <= rawCacheCutoff || allPagesFetched || (newestTimestamp !== null && newestTimestamp < rawCacheCutoff));
      if (requestUrl.searchParams.get("window") === "24h" && recent24Complete === true && Number.isFinite(recent24Count) && rawCacheCoverageComplete && persistentCacheReady && persistentCacheId && rawCachePosts.length) {
        const cacheEntry = {
          ...persistentCacheSaved,
          savedAt: Date.now(),
          replyCount,
          rawPosts: rawCachePosts,
          responseSavedAt: Date.now(),
          responsePayload
        }; 
        const entries = { ...persistentCacheValue.entries, [persistentCacheId]: cacheEntry };
        const keys = Object.keys(entries);
        for (const key of keys.sort((a,b) => Number(entries[a]?.savedAt || 0) - Number(entries[b]?.savedAt || 0)).slice(0, Math.max(0, keys.length - 100))) delete entries[key];
        try {
          // Serialize full-settings writes and merge against the newest in-process
          // snapshot so simultaneous thread completions cannot overwrite each other.
          const saveOperation = bakusaiSettingsWriteChain.then(async () => {
            const baseSettings = bakusaiSettingsSnapshot || persistentSettingsValue;
            const baseCache = baseSettings.__bakusaiRawCacheV1 && typeof baseSettings.__bakusaiRawCacheV1 === "object"
              ? baseSettings.__bakusaiRawCacheV1 : { schemaVersion: 1, entries: {} };
            const mergedEntries = { ...(baseCache.entries || {}), [persistentCacheId]: cacheEntry };
            const mergedKeys = Object.keys(mergedEntries);
            for (const key of mergedKeys.sort((a,b) => Number(mergedEntries[a]?.savedAt || 0) - Number(mergedEntries[b]?.savedAt || 0)).slice(0, Math.max(0, mergedKeys.length - 100))) delete mergedEntries[key];
            const nextSettings = { ...baseSettings, __bakusaiRawCacheV1: { schemaVersion: 1, entries: mergedEntries } };
            const saveResponse = await fetch(new URL("/v1/data/settings", storageUrl), { method: "PUT", headers: { ...storageHeaders, "content-type": "application/json" }, body: JSON.stringify(nextSettings), signal: AbortSignal.timeout(10000) });
            const saved = await saveResponse.json();
            if (!saveResponse.ok || !saved.ok) throw new Error(saved.error || ("storage_http_" + saveResponse.status));
            bakusaiSettingsSnapshot = nextSettings;
            bakusaiSettingsSnapshotAt = Date.now();
          });
          bakusaiSettingsWriteChain = saveOperation.catch(() => {});
          await saveOperation;
          console.log(JSON.stringify({ event: "bakusai_server_raw_cache_saved", cacheId: persistentCacheId, rawPostCount: rawCachePosts.length, replyCount }));
        } catch (cacheError) { console.log(JSON.stringify({ event: "bakusai_server_cache_save_failed", cacheId: persistentCacheId, error: String(cacheError?.message || cacheError) })); }
      }
      return send(res, 200, { ...responsePayload, cached: usePersistentRawCache, cacheAgeMs: usePersistentRawCache ? Date.now() - cachedRawSavedAt : null }, origin);
    } catch (error) {
      const detail = String(error?.message || error);
      const sourceAccessDenied = /source_http_(?:403|429)/i.test(detail);
      if (sourceAccessDenied) {
        // A source-side 403/429 is a signal to stop the whole scan, not to
        // probe other threads. Keep the cooldown long enough to avoid a retry
        // storm after the browser's per-request timeout/retry cycle.
        const cooldownMs = 30 * 60 * 1000;
        bakusaiAccessBlockedUntil = Math.max(bakusaiAccessBlockedUntil, Date.now() + cooldownMs);
        const retryAfterSeconds = Math.ceil((bakusaiAccessBlockedUntil - Date.now()) / 1000);
        console.warn(JSON.stringify({
          event: "bakusai_source_access_denied",
          cacheId: persistentCacheId,
          url: target.toString(),
          sourceStatus: /source_http_429/i.test(detail) ? 429 : 403,
          detail,
          cooldownUntil: new Date(bakusaiAccessBlockedUntil).toISOString()
        }));
        return send(res, 503, {
          ok: false,
          error: "bakusai_temporarily_blocked",
          sourceStatus: /source_http_429/i.test(detail) ? 429 : 403,
          blockedUrl: target.toString(),
          detail: "爆サイ側がHTTP " + (/source_http_429/i.test(detail) ? "429" : "403") + "を返しました。保存済み結果を保持し、30分間は全掲示板の自動再取得を停止します。",
          retryAfterSeconds
        }, origin);
      }
      console.warn(JSON.stringify({ event: "bakusai_fetch_failed", cacheId: persistentCacheId, url: target.toString(), detail }));
      return send(res, 502, { ok: false, error: "bakusai_fetch_failed", detail }, origin);
    }
  }

  if (pathname === "/api/casts/inspect" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const targets = [
      { group: "delihel", name: "カガミ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/girlid-47414845/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/reviews/?girlid=47414845" },
      { group: "delihel", name: "サアヤ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-50354138/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=50354138" },
      { group: "delihel", name: "メイ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-14020683/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=14020683" },
      { group: "delihel", name: "ルリア", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/girlid-53089242/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/reviews/?girlid=53089242" },
      { group: "delihel", name: "ユズキ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/girlid-55666630/" },
      { group: "delihel", name: "ブルマー", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-64319837/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=64319837" },
      { group: "delihel", name: "ミウ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-53813734/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=53813734" },
      { group: "delihel", name: "ユノハ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-28810342/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=28810342" },
      { group: "delihel", name: "ジュン", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/girlid-55136221/" },
      { group: "delihel", name: "マナミ", profile: "https://fuzoku.jp/hiroshimacoco/girl/90/" },
      { group: "delihel", name: "マーコ", profile: "https://fuzoku.jp/hiroshimacoco/girl/486/" },
      { group: "delihel", name: "ソノ", profile: "https://ranking-deli.jp/hiroshima/area151/style2/252/4782529/maildiary/" },
      { group: "delihel", name: "エミリ", profile: "https://fuzoku.jp/hiroshimacoco/girl/682/" },
      { group: "delihel", name: "サクラコ", profile: "https://fuzoku.jp/hiroshimacoco/girl/741/" },
      { group: "delihel", name: "アンナ", profile: "https://fuzoku.jp/hiroshimacoco/girl/209/" },
      { group: "delihel", name: "ユリー", profile: "https://ranking-deli.jp/hiroshima/area151/style2/252/1837827/maildiary/" },
      { group: "soapland", name: "ことね", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-52248528/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=52248528" },
      { group: "soapland", name: "きらら", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/girlid-46701341/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/reviews/?girlid=46701341" },
      { group: "soapland", name: "すず", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-50677299/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=50677299" },
      { group: "soapland", name: "れい", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/girlid-12723960/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/reviews/?girlid=12723960" },
      { group: "soapland", name: "イヴ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-57738554/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=57738554" },
      { group: "soapland", name: "さや", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-50622923/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=50622923" },
      { group: "soapland", name: "ゆめ", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-54071012/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=54071012" },
      { group: "soapland", name: "ひな", profile: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/girlid-65602665/", review: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=65602665" }
    ];
    const checkPage = async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetch(url, { signal: controller.signal, headers: {
          "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
          "accept": "text/html,application/xhtml+xml"
        }});
        if (!response.ok) return { ok: false, status: response.status, url };
        const html = await response.text();
        if (html.length < 1500 || html.length > 5000000) return { ok: false, status: response.status, error: "unexpected_html_size", bytes: html.length, url };
        const $ = cheerio.load(html);
        const title = $("title").first().text().replace(/\s+/g, " ").trim();
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        return { ok: Boolean(title && bodyText.length > 100), status: response.status, title: title.slice(0, 140), bytes: Buffer.byteLength(html), url };
      } catch (error) {
        return { ok: false, error: String(error?.message || error), url };
      } finally { clearTimeout(timer); }
    };
    const results = [];
    for (let i = 0; i < targets.length; i += 6) {
      const batch = targets.slice(i, i + 6);
      results.push(...(await Promise.all(batch.map(async target => {        const profile = await checkPage(target.profile);        const review = target.review ? await checkPage(target.review) : null;        return [{ group: target.group, name: target.name, type: "profile", ...profile },          ...(review ? [{ group: target.group, name: target.name, type: "review", ...review }] : [])];      }))).flat());    }    const groups = ["delihel", "soapland"].map(group => {      const rows = results.filter(x => x.group === group);      const profiles = rows.filter(x => x.type === "profile");      const reviews = rows.filter(x => x.type === "review");
      return { group, expectedProfiles: group === "delihel" ? 16 : 8,
        checkedProfiles: profiles.length, successfulProfiles: profiles.filter(x => x.ok).length,
        reviewPagesChecked: reviews.length, successfulReviewPages: reviews.filter(x => x.ok).length,
        failed: rows.filter(x => !x.ok).map(x => ({ name: x.name, type: x.type, status: x.status || null, error: x.error || null })) };
    });
    return send(res, 200, { ok: groups.every(x => x.successfulProfiles === x.expectedProfiles),
      mode: "diagnostic-only", metricPolicy: "媒体・店舗ごとの指標を混合しません。プロフィール確認と口コミ数の比較可能性は別判定です。",
      retrievedAt: new Date().toISOString(), groups, sampleResults: results.slice(0, 10),
      note: "診断専用。順位や既存データの更新・上書きは行いません。" }, origin);
  }
  if (pathname === "/api/casts/metrics-inspect" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const targets = [
      { group: "delihel", name: "カガミ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/reviews/?girlid=47414845" },
      { group: "delihel", name: "サアヤ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=50354138" },
      { group: "delihel", name: "メイ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=14020683" },
      { group: "delihel", name: "ルリア", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/reviews/?girlid=53089242" },
      { group: "delihel", name: "ブルマー", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=64319837" },
      { group: "delihel", name: "ミウ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=53813734" },
      { group: "delihel", name: "ユノハ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/reviews/?girlid=28810342" },
      { group: "delihel", name: "ジュン", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/hiroshima_hyoban/reviews/?girlid=55136221" },
      { group: "soapland", name: "ことね", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=52248528" },
      { group: "soapland", name: "きらら", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/reviews/?girlid=46701341" },
      { group: "soapland", name: "すず", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=50677299" },
      { group: "soapland", name: "れい", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/eight/reviews/?girlid=12723960" },
      { group: "soapland", name: "イヴ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=57738554" },
      { group: "soapland", name: "さや", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=50622923" },
      { group: "soapland", name: "ゆめ", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=54071012" },
      { group: "soapland", name: "ひな", url: "https://www.cityheaven.net/hiroshima/A3401/A340101/sherbet/reviews/?girlid=65602665" }
    ];
    const inspectReview = async target => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetch(target.url, { signal: controller.signal, headers: {
          "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
          "accept": "text/html,application/xhtml+xml"
        }});
        if (!response.ok) return { ...target, ok: false, status: response.status };
        const html = await response.text();
        if (html.length < 1500 || html.length > 5000000) return { ...target, ok: false, status: response.status, error: "unexpected_html_size" };
        const $ = cheerio.load(html);
        const title = $("title").first().text().replace(/\s+/g, " ").trim();
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        const keywordSnippets = [...bodyText.matchAll(/.{0,45}(?:口コミ|レビュー|投稿|件数|総数).{0,55}/g)]
          .slice(0, 16).map(match => match[0]);
        const countCandidates = [];
        const reviewTotalText = $(".review-total").first().text().replace(/\s+/g, " ").trim();
        const reviewTotalMatch = reviewTotalText.match(/([0-9,]+)\s*件/);
        if (reviewTotalMatch) countCandidates.push({
          source: "DOM .review-total",
          matchedText: reviewTotalText,
          count: Number(reviewTotalMatch[1].replace(/,/g, ""))
        });
        const patterns = [
          /口コミ(?:件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/g,
          /([0-9,]+)\s*件(?:の)?(?:口コミ|レビュー|投稿)/g,
          /レビュー(?:件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/g
        ];
        for (const pattern of patterns) {
          for (const match of bodyText.matchAll(pattern)) countCandidates.push({
            source: "body text",
            matchedText: match[0],
            count: Number(match[1].replace(/,/g, ""))
          });
        }
        const matchingElements = [];
        $("body *").each((_, el) => {
          if (matchingElements.length >= 30) return;
          const text = $(el).children().length ? "" : $(el).text().replace(/\s+/g, " ").trim();
          if (text && text.length <= 100 && /口コミ|レビュー|投稿|[0-9,]+件/.test(text)) {
            matchingElements.push({ tag: el.tagName, className: String($(el).attr("class") || "").slice(0, 100), text });
          }
        });
        return { ...target, ok: Boolean(title && bodyText.length > 100), status: response.status,
          title: title.slice(0, 140), bytes: Buffer.byteLength(html), bodyLength: bodyText.length,
          countCandidates: countCandidates.slice(0, 20), keywordSnippets, matchingElements };
      } catch (error) {
        return { ...target, ok: false, error: String(error?.message || error) };
      } finally { clearTimeout(timer); }
    };
    const results = [];
    for (let i = 0; i < targets.length; i += 4) {
      results.push(...await Promise.all(targets.slice(i, i + 4).map(inspectReview)));
    }
    const groups = ["delihel", "soapland"].map(group => {
      const rows = results.filter(row => row.group === group);
      return { group, expected: group === "delihel" ? 8 : 8, checked: rows.length,
        successful: rows.filter(row => row.ok).length,
        pagesWithCountCandidate: rows.filter(row => row.countCandidates?.length).length,
        failures: rows.filter(row => !row.ok).map(row => ({ name: row.name, status: row.status || null, error: row.error || null })) };
    });
    return send(res, 200, { ok: groups.every(group => group.checked === group.expected && group.successful === group.expected),
      mode: "diagnostic-only", metricPolicy: "口コミ件数の抽出候補を表示するだけで、順位・既存データは変更しません。",
      retrievedAt: new Date().toISOString(), groups, results }, origin);
  }
  if (pathname === "/api/stores/inspect" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const sources = [
      { id: "salonowa", label: "サロノワ・また行きたい順", url: "https://www.salonowa.jp/area/hiroshima/hiroshima" },
      { id: "mensesthe_rank", label: "メンズエステ情報ランキング・アクセス順", url: "https://mensesthe-rank.jp/areas/hiroshima-hiroshima" },
      { id: "menes_note", label: "メンエスノート・口コミ情報", url: "https://men-esthe-review.com/area/%E5%BA%83%E5%B3%B6%E5%B8%82" }
    ];
    const results = await Promise.all(sources.map(async source => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        let response;
        try {
          response = await fetch(source.url, { signal: controller.signal, headers: {
            "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
            "accept": "text/html,application/xhtml+xml"
          }});
        } finally { clearTimeout(timer); }
        if (!response.ok) throw new Error("source_http_" + response.status);
        const html = await response.text();
        if (html.length < 5000 || html.length > 5000000) throw new Error("unexpected_html_size");
        const $ = cheerio.load(html);
        const title = $("title").first().text().replace(/\s+/g, " ").trim();
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        const links = new Set();
        const candidateLinks = [];
        const storeLinks = [];
        $("a[href]").each((_, el) => {
          const href = $(el).attr("href") || "";
          const label = $(el).text().replace(/\s+/g, " ").trim();
          if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;
          let absolute;
          try { absolute = new URL(href, source.url); } catch { return; }
          links.add(absolute.origin + absolute.pathname);
          let node = $(el);
          const ancestors = [];
          for (let depth = 0; depth < 4 && node.length; depth++, node = node.parent()) {
            ancestors.push({
              tag: node[0]?.tagName || "",
              className: String(node.attr("class") || "").slice(0, 120),
              text: node.text().replace(/\s+/g, " ").trim().slice(0, 260)
            });
          }
          const item = { text: label, href: absolute.href, ancestors };
          if (label.length >= 2 && label.length <= 45) candidateLinks.push(item);
          if ((source.id === "salonowa" && /\/shop\/[^/]+\/paid/.test(absolute.pathname)) ||
              (source.id === "mensesthe_rank" && /\/areas\/hiroshima-hiroshima\/shops\//.test(absolute.pathname)) ||
              (source.id === "menes_note" && /\/stores\/[0-9a-f-]+/.test(absolute.pathname))) {
            storeLinks.push(item);
          }
        });
        const countMentions = [...bodyText.matchAll(/(?:全\s*)?([0-9,]+)\s*(?:店舗|店|件|口コミ)/g)]
          .slice(0, 12).map(m => m[0]);
        const headingSamples = $("h1,h2,h3").toArray().map(el => $(el).text().replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 24);
        // Extract source-specific candidates without combining incomparable metrics.
        let parsedRecords = [];
        let parserValidation = {};
        if (source.id === "salonowa") {
          const addSalonowaCards = (page$, pageUrl) => {
            page$(".c-card__body").each((_, el) => {
              const card = page$(el);
              const shopAnchor = card.find("a[href*='/shop/']").first();
              const rawName = card.find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").first().text()
                || shopAnchor.text() || "";
              const cleanName = rawName.replace(/^\s*\d+位\s*/, "").replace(/\s+/g, " ").trim()
                .split(/\s+(?:[^\s]{1,12}駅|本日\d+名)/)[0].trim();
              const name = cleanName;
              if (!name || name.length > 100 || parsedRecords.some(item => item.name === name)) return;
              const cardText = card.text().replace(/\s+/g, " ").trim();
              const ratingMatch = cardText.match(/また行く！?\s*([0-5]\.\d)\s*\(([\d,]+)件\)/);
              const hrefRaw = shopAnchor.attr("href") || card.closest("a[href*='/shop/']").attr("href") || "";
              const href = hrefRaw ? new URL(hrefRaw, pageUrl).href : null;
              const rankMatch = cardText.match(/(?:^|\s)(\d+)位/);
              parsedRecords.push({ rank: rankMatch ? Number(rankMatch[1]) : parsedRecords.length + 1, name, href,
                rating: ratingMatch ? Number(ratingMatch[1]) : null,
                reviewCount: ratingMatch ? Number(ratingMatch[2].replace(/,/g, "")) : null,
                metric: "また行きたい順" });
            });
          };
          addSalonowaCards($, source.url);
          parserValidation = { cardSelectorCount: $(".c-card__body").length, parsedCount: parsedRecords.length,
            expectedDisplayCount: 52, linkedCount: parsedRecords.filter(x => x.href).length,
            unlinkedCount: parsedRecords.filter(x => !x.href).length };
        } else if (source.id === "mensesthe_rank") {
          const groupRanks = { "通常店舗": 0, "アジアン店舗": 0 };
          const seenShopUrls = new Set();
          $("a[href*='/areas/hiroshima-hiroshima/shops/']").each((_, el) => {
            const anchor = $(el);
            const href = anchor.attr("href") || "";
            if (/\/casts?\//.test(href)) return;
            const shopUrl = new URL(href, source.url);
            // The source may link the same shop with and without a trailing slash.
            // Deduplicate by canonical origin + pathname, not the raw href string.
            const canonicalShopPath = shopUrl.pathname.replace(/\/+$/, "").toLowerCase();
            const shopKey = `${shopUrl.origin}${canonicalShopPath}`;
            if (seenShopUrls.has(shopKey)) return;
            const absoluteHref = shopUrl.href;
            const raw = anchor.text().replace(/\s+/g, " ").trim();
            const cityIndex = raw.lastIndexOf("広島市");
            let name = cityIndex >= 0 ? raw.slice(cityIndex + "広島市".length).trim()
              : raw.replace(/^\d+\s*/, "").replace(/^MEN'S\s*ESTHETIC\s*/i, "").trim();
            name = name.replace(/^広島市/, "").replace(/\s*アジアン\s*$/, "").trim();
            if (!name || name.length > 80) return;
            const rankingGroup = /アジアン/.test(raw) ? "アジアン店舗" : "通常店舗";
            groupRanks[rankingGroup] += 1;
            seenShopUrls.add(shopKey);
            parsedRecords.push({ rank: groupRanks[rankingGroup], rankingGroup, name, href: absoluteHref, metric: "アクセス人気順" });
          });
          const mainCount = groupRanks["通常店舗"];
          const asianCount = groupRanks["アジアン店舗"];
          const publishedCountMatch = bodyText.match(/広島市のメンズエステ掲載店\s*([0-9,]+)\s*件/);
          const publishedStoreCount = publishedCountMatch
            ? Number(publishedCountMatch[1].replace(/,/g, ""))
            : null;
          const ranksContinuous = ["通常店舗", "アジアン店舗"].every(group => {
            const ranks = parsedRecords.filter(x => x.rankingGroup === group).map(x => x.rank);
            return ranks.every((rank, index) => rank === index + 1);
          });
          parserValidation = { parsedCount: parsedRecords.length,
            expectedDisplayCount: Number.isInteger(publishedStoreCount) ? publishedStoreCount : 107,
            publishedStoreCount, normalStoreCount: mainCount, asianStoreCount: asianCount, ranksContinuous };
        } else if (source.id === "menes_note") {
          $("a[href*='/stores/']").each((_, el) => {
            const href = $(el).attr("href") || "";
            if (/\/stores\/[0-9a-f-]+/i.test(href) === false || /#/.test(href)) return;
            const anchor = $(el);
            const rawText = anchor.text().replace(/\s+/g, " ").trim();
            const ratingMatch = rawText.match(/([0-5]\.\d)（([\d,]+)件）/);
            const name = anchor.find("h2,h3").first().text().replace(/\s+/g, " ").trim()
              || rawText.match(/^(.+?)(?=中電前駅|宝町|袋町|市役所前駅|八丁堀|広島駅|日本人ルーム|ルームオイル|オイル)/)?.[1]?.trim()
              || rawText.slice(0, 45);
            if (!name) return;
            parsedRecords.push({ rank: parsedRecords.length + 1, name, href: new URL(href, source.url).href,
              rating: ratingMatch ? Number(ratingMatch[1]) : null,
              reviewCount: ratingMatch ? Number(ratingMatch[2].replace(/,/g, "")) : null,
              metric: "口コミ評価" });
          });
          parsedRecords = [...new Map(parsedRecords.map(x => [x.href, x])).values()];
          parserValidation = { parsedCount: parsedRecords.length, expectedDisplayCount: 152 };
        }
        const paginationLinks = $("a[href]").toArray().map(el => {
          const href = $(el).attr("href") || "";
          const text = $(el).text().replace(/\s+/g, " ").trim();
          return { text, href: new URL(href, source.url).href };
        }).filter(x => /page=|次へ|次のページ|もっと見る|load more/i.test(x.href + " " + x.text) || x.href.includes("/page/")).slice(0, 20);
        const pageDiagnostics = [];
        const salonowaCardNames = source.id === "salonowa"
          ? [...new Set($(".c-card__body").toArray().map(el => $(el).find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").first().text().replace(/\s+/g, " ").trim()).filter(Boolean))]
          : [];
        let additionalPageCount = 0;
        const maxPage = Math.min(12, Math.max(1, ...paginationLinks.map(item => {
          try { return Number(new URL(item.href).searchParams.get("page") || 1); } catch { return 1; }
        })));
        if (source.id === "salonowa" || source.id === "menes_note") {
          for (let pageNo = 2; pageNo <= maxPage; pageNo++) {
            const pageUrl = new URL(source.url);
            pageUrl.searchParams.set("page", String(pageNo));
            const pageResponse = await fetch(pageUrl.href, { headers: {
              "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
              "accept": "text/html,application/xhtml+xml"
            }});
            if (!pageResponse.ok) throw new Error(source.id + "_page_" + pageNo + "_http_" + pageResponse.status);
            const pageHtml = await pageResponse.text();
            if (pageHtml.length < 3000) throw new Error(source.id + "_page_" + pageNo + "_too_small");
            const page$ = cheerio.load(pageHtml);
            const beforeCount = parsedRecords.length;
            if (source.id === "salonowa") {
              page$(".c-card__body").each((_, el) => {
                const card = page$(el);
                const shopAnchor = card.find("a[href*='/shop/']").first();
                const rawName = card.find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").first().text()
                  || shopAnchor.text() || "";
                const name = rawName.replace(/^\s*\d+位\s*/, "").replace(/\s+/g, " ").trim()
                  .split(/\s+(?:[^\s]{1,12}駅|本日\d+名)/)[0].trim();
                if (!name || name.length > 100 || parsedRecords.some(item => item.name === name)) return;
                const cardText = card.text().replace(/\s+/g, " ").trim();
                const ratingMatch = cardText.match(/また行く！?\s*([0-5]\.\d)\s*\(([\d,]+)件\)/);
                const hrefRaw = shopAnchor.attr("href") || card.closest("a[href*='/shop/']").attr("href") || "";
                const href = hrefRaw ? new URL(hrefRaw, pageUrl.href).href : null;
                const rankMatch = cardText.match(/(?:^|\s)(\d+)位/);
                parsedRecords.push({ rank: rankMatch ? Number(rankMatch[1]) : parsedRecords.length + 1, name, href,
                  rating: ratingMatch ? Number(ratingMatch[1]) : null,
                  reviewCount: ratingMatch ? Number(ratingMatch[2].replace(/,/g, "")) : null,
                  metric: "また行きたい順" });
              });
            } else {
              page$("a[href*='/stores/']").each((_, el) => {
                const href = page$(el).attr("href") || "";
                if (!/\/stores\/[0-9a-f-]+/i.test(new URL(href, pageUrl.href).pathname) || /#/.test(href)) return;
                const anchor = page$(el);
                const rawText = anchor.text().replace(/\s+/g, " ").trim();
                const ratingMatch = rawText.match(/([0-5]\.\d)（([\d,]+)件）/);
                const name = anchor.find("h2,h3").first().text().replace(/\s+/g, " ").trim()
                  || rawText.match(/^(.+?)(?=中電前駅|宝町|袋町|市役所前駅|八丁堀|広島駅|日本人ルーム|ルームオイル|オイル)/)?.[1]?.trim()
                  || rawText.slice(0, 45);
                if (!name) return;
                parsedRecords.push({ rank: parsedRecords.length + 1, name, href: new URL(href, pageUrl.href).href,
                  rating: ratingMatch ? Number(ratingMatch[1]) : null,
                  reviewCount: ratingMatch ? Number(ratingMatch[2].replace(/,/g, "")) : null,
                  metric: "口コミ評価" });
              });
            }
            parsedRecords = [...new Map(parsedRecords.map(item => [item.href, item])).values()];
            const pageCardNames = source.id === "salonowa"
              ? [...new Set(page$(".c-card__body").toArray().map(el => page$(el).find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").first().text().replace(/\s+/g, " ").trim()).filter(Boolean))]
              : [];
            pageDiagnostics.push({ page: pageNo, htmlBytes: Buffer.byteLength(pageHtml),
              cardBodyCount: source.id === "salonowa" ? page$(".c-card__body").length : null,
              uniqueCardNameCount: pageCardNames.length, parsedBefore: beforeCount,
              parsedAfter: parsedRecords.length, pageNameSamples: pageCardNames.slice(0, 8) });
            if (parsedRecords.length > beforeCount) additionalPageCount++;
          }
          parserValidation = { ...parserValidation, parsedCount: parsedRecords.length, additionalPageCount,
            salonowaCardNameCount: source.id === "salonowa" ? salonowaCardNames.length : undefined,
            expectedDisplayCount: source.id === "salonowa" ? 52 : 152 };
        }
        const salonUnlinkedCards = source.id === "salonowa" ? $(".c-card__body").toArray().map(el => {
          const card = $(el);
          const name = card.find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").first().text().replace(/\s+/g, " ").trim();
          const anchors = card.find("a[href]").toArray().map(a => ({ text: $(a).text().replace(/\s+/g, " ").trim().slice(0, 60), href: $(a).attr("href") })).slice(0, 5);
          return { name, anchors };
        }).filter(item => !item.anchors.some(a => /\/shop\//.test(a.href || ""))).slice(0, 20) : [];
        const mensStoreLinkDiagnostics = source.id === "mensesthe_rank" ? [...new Map($("a[href*='/areas/hiroshima-hiroshima/shops/']").toArray().map(a => { const a$ = $(a); const href = a$.attr("href") || ""; const url = new URL(href, source.url); return [url.pathname, { href: url.href, text: a$.text().replace(/\s+/g, " ").trim().slice(0, 100), path: url.pathname }]; }).filter(([path]) => /^\/areas\/hiroshima-hiroshima\/shops\/[^/]+\/?$/.test(path)))].map(([, item]) => item) : [];
        const salonCardHtmlSamples = source.id === "salonowa" ? $(".c-card__body").toArray().filter(el => !$(el).find("a[href*='/shop/']").length).slice(0, 5).map(el => $(el).parent().html()?.slice(0, 1800) || $(el).html()?.slice(0, 1800)) : [];
        const mensShopHrefDiagnostics = source.id === "mensesthe_rank" ? [...new Set($("a[href*='/areas/hiroshima-hiroshima/shops/']").toArray().map(a => $(a).attr("href")).filter(Boolean))].slice(-15) : [];
        const salonCardSamples = source.id === "salonowa" ? $(".c-card__body").toArray().slice(0, 12).map(el => {
          const card = $(el);
          return {
            text: card.text().replace(/\s+/g, " ").trim().slice(0, 180),
            nameCandidates: card.find("h2,h3,[class*='shop-card__name'],[class*='shop-card__title']").toArray().map(n => $(n).text().replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 3),
            shopLinks: card.find("a[href*='/shop/']").toArray().map(a => ({ text: $(a).text().replace(/\s+/g, " ").trim(), href: $(a).attr("href") })).slice(0, 3),
            ratingText: card.find("a.c-rating--voice").first().text().replace(/\s+/g, " ").trim()
          };
        }) : [];
        const valid = title.length > 0 && bodyText.length > 1000 && links.size >= 10;
        return { id: source.id, label: source.label, url: source.url, ok: valid,
          httpStatus: response.status, htmlBytes: Buffer.byteLength(html), title,
          uniqueLinkCount: links.size, countMentions, headingSamples,
          storeLinkCount: storeLinks.length, storeLinkSamples: storeLinks.slice(0, 12),
          parserValidation, parsedCount: parsedRecords.length, parsedSamples: parsedRecords.slice(0, 5), records: parsedRecords.map(record => ({ ...record, sourceId: source.id, sourceLabel: source.label })),
          paginationLinks, salonCardSamples, pageDiagnostics, salonowaCardNames: salonowaCardNames.slice(0, 20),
          salonUnlinkedCards, salonCardHtmlSamples, mensStoreLinkDiagnostics, mensShopHrefDiagnostics,
          candidateLinks: candidateLinks.slice(0, 8), retrievedAt: new Date().toISOString(),
          note: valid ? "店舗リンクの親要素構造を診断用に抽出。順位・件数の確定抽出は未実施です。" : "ページ構造の検証条件を満たしません。" };
      } catch (error) {
        return { id: source.id, label: source.label, url: source.url, ok: false,
          status: "更新未確認", error: String(error?.message || error),
          note: "取得失敗時は既存データを変更しません。" };
      }
    }));
    return send(res, results.every(x => x.ok) ? 200 : 502, {
      ok: results.every(x => x.ok), mode: "diagnostic-only",
      metricPolicy: "媒体ごとの指標は独立して扱い、総合順位へ混合しません。",
      sources: results,
      note: "診断専用。店舗ランキングの公開・既存データの上書きは行いません。"
    }, origin);
  }

  // Persist only complete, validated source-specific store rankings.
  // The 278-store roster and its audit metadata remain untouched.
  if (pathname === "/api/stores/refresh" && req.method === "POST") {
    if (!ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "allowed_app_origin_required" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    const expected = { salonowa: 52, mensesthe_rank: 107, menes_note: 152 };
    const labels = {
      salonowa: "サロノワ・また行きたい順",
      mensesthe_rank: "メンズエステ情報ランキング・アクセス順",
      menes_note: "メンエスノート・口コミ評価"
    };
    const metrics = {
      salonowa: "また行きたい順",
      mensesthe_rank: "アクセス人気順（通常店舗・アジアン店舗別）",
      menes_note: "口コミ評価・口コミ件数"
    };
    const sourceUrls = {
      salonowa: "https://www.salonowa.jp/area/hiroshima/hiroshima",
      mensesthe_rank: "https://mensesthe-rank.jp/areas/hiroshima-hiroshima",
      menes_note: "https://men-esthe-review.com/area/%E5%BA%83%E5%B3%B6%E5%B8%82"
    };
    try {
      const headers = { authorization: `Bearer ${storageToken}` };
      const existingResponse = await fetch(new URL("/v1/data/ranking_state", storageUrl), {
        headers, signal: AbortSignal.timeout(15000)
      });
      const existing = await existingResponse.json();
      if (!existingResponse.ok || !existing.ok) {
        return send(res, 502, { ok: false, error: "ranking_state_read_failed", upstreamStatus: existingResponse.status }, origin);
      }
      const current = existing.found && existing.value && typeof existing.value === "object" ? existing.value : {};
      const priorSources = current.sources && typeof current.sources === "object" && !Array.isArray(current.sources)
        ? current.sources : {};
      const inspectResponse = await fetch(`http://127.0.0.1:${PORT}/api/stores/inspect`, {
        headers: { origin: ALLOWED_ORIGIN, accept: "application/json" },
        signal: AbortSignal.timeout(120000)
      });
      const inspection = await inspectResponse.json();
      if (!Array.isArray(inspection.sources)) {
        return send(res, 502, { ok: false, error: "inspection_result_invalid" }, origin);
      }
      const attemptedAt = new Date().toISOString();
      const nextSources = { ...priorSources };
      const checks = [];
      for (const id of Object.keys(expected)) {
        const source = inspection.sources.find(item => item.id === id);
        const records = Array.isArray(source?.records) ? source.records : [];
        // mensesthe_rank changes its published listing count over time; use the
        // count explicitly displayed by the source page instead of a stale hard-coded value.
        const expectedCount = id === "mensesthe_rank" &&
          Number.isInteger(source?.parserValidation?.expectedDisplayCount)
          ? source.parserValidation.expectedDisplayCount : expected[id];
        const hrefHosts = {
          salonowa: new Set(["salonowa.jp", "www.salonowa.jp"]),
          mensesthe_rank: new Set(["mensesthe-rank.jp", "www.mensesthe-rank.jp"]),
          menes_note: new Set(["men-esthe-review.com", "www.men-esthe-review.com"])
        }[id];
        const validRecords = records.length === expectedCount && records.every(record => {
          if (!record || !Number.isInteger(record.rank) || record.rank < 1 ||
              typeof record.name !== "string" || !record.name.trim() || record.name.length > 100) return false;
          if (!record.href && id === "salonowa") return true;
          try {
            const url = new URL(record.href);
            return url.protocol === "https:" && hrefHosts.has(url.hostname);
          } catch { return false; }
        });
        let ranksValid = false;
        if (id === "mensesthe_rank") {
          const groups = ["通常店舗", "アジアン店舗"];
          ranksValid = groups.every(group => {
            const groupRows = records.filter(record => record.rankingGroup === group);
            return groupRows.every((record, index) => record.rank === index + 1) &&
              records.every(record => groups.includes(record.rankingGroup));
          });
        } else {
          const sortedRanks = records.map(record => record.rank).sort((a, b) => a - b);
          ranksValid = sortedRanks.every((rank, index) => rank === index + 1);
        }
        const hrefs = records.map(record => record.href).filter(Boolean);
        const uniqueHrefs = new Set(hrefs).size === hrefs.length;
        const valid = Boolean(source?.ok && validRecords && ranksValid && uniqueHrefs);
        const previous = priorSources[id] && typeof priorSources[id] === "object" ? priorSources[id] : {};
        if (valid) {
          nextSources[id] = {
            sourceId: id, label: labels[id], url: sourceUrls[id], metric: metrics[id],
            status: "更新済み", records, recordCount: records.length, expectedCount,
            lastAttemptAt: attemptedAt, lastSuccessAt: attemptedAt, error: null
          };
        } else {
          nextSources[id] = {
            ...previous,
            sourceId: id, label: labels[id], url: sourceUrls[id], metric: metrics[id],
            status: "更新未確認", expectedCount,
            recordCount: Array.isArray(previous.records) ? previous.records.length : 0,
            lastAttemptAt: attemptedAt,
            error: source?.error || (source?.ok
              ? `件数・順位・リンク検証不一致（取得 ${records.length} / 期待 ${expectedCount}）`
              : "外部媒体の取得またはページ構造の確認に失敗")
          };
        }
        checks.push({ id, status: nextSources[id].status, receivedCount: records.length,
          expectedCount, savedRecordCount: nextSources[id].recordCount, error: nextSources[id].error || null });
      }
      const nextState = {
        ...current, schemaVersion: 1, sources: nextSources,
        lastAttemptAt: attemptedAt,
        lastRun: { attemptedAt, checks, note: "媒体別に独立保存。取得失敗・検証不一致の場合は直前の成功データを保持。" }
      };
      const writeResponse = await fetch(new URL("/v1/data/ranking_state", storageUrl), {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(nextState),
        signal: AbortSignal.timeout(20000)
      });
      const write = await writeResponse.json();
      if (!writeResponse.ok || !write.ok) {
        return send(res, 502, { ok: false, error: "ranking_state_write_failed", upstreamStatus: writeResponse.status }, origin);
      }
      const verifyResponse = await fetch(new URL("/v1/data/ranking_state", storageUrl), {
        headers, signal: AbortSignal.timeout(15000)
      });
      const verify = await verifyResponse.json();
      if (!verifyResponse.ok || !verify.ok || !verify.found ||
          !verify.value?.sources || Object.keys(expected).some(id => verify.value.sources[id]?.status !== nextSources[id]?.status)) {
        return send(res, 502, { ok: false, error: "ranking_state_verify_failed", checks }, origin);
      }
      return send(res, 200, {
        ok: true, mode: "persisted-source-separated", checks,
        rankingState: verify.value,
        note: "媒体別の順位だけをD1へ保存しました。278店舗の基本情報・照合メモは変更していません。"
      }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "store_ranking_refresh_failed",
        detail: String(error?.message || error),        note: "保存前の取得・検証に失敗した場合、既存のランキングデータは変更しません。" }, origin);
    }  }
  if (pathname === "/api/casts/alternative-inspect" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);    const sources = [
      { id: "bestcastdata", label: "BEST CAST DATA・最高キャスト選出人数", url: "https://bestcastdata.jp/hiroshima/hiroshima-city/" },      { id: "fuzoku_repeat", label: "風俗じゃぱん・リピートランキング", url: "https://fuzoku.jp/hiroshimacoco/girllist/ranking/" }
    ];    const results = await Promise.all(sources.map(async source => {
      const controller = new AbortController();      const timer = setTimeout(() => controller.abort(), 15000);
      try {        const response = await fetch(source.url, { signal: controller.signal, headers: {
          "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",          "accept": "text/html,application/xhtml+xml"
        }});        if (!response.ok) throw new Error("source_http_" + response.status);
        const html = await response.text();
        if (html.length < 5000 || html.length > 5000000) throw new Error("unexpected_html_size");
        const $ = cheerio.load(html);
        const title = $("title").first().text().replace(/\s+/g, " ").trim();
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        const links = [];
        $("a[href]").each((_, el) => {
          const a = $(el);
          const href = a.attr("href") || "";
          const text = a.text().replace(/\s+/g, " ").trim();
          if (!href || !text) return;
          let absolute;
          try { absolute = new URL(href, source.url).href; } catch { return; }
          const ancestors = [];
          let node = a;
          for (let depth = 0; depth < 6 && node.length; depth++, node = node.parent()) {
            ancestors.push({ tag: node[0]?.tagName || "", className: String(node.attr("class") || "").slice(0, 120),
              text: node.text().replace(/\s+/g, " ").trim().slice(0, 260) });
          }
          if ((source.id === "bestcastdata" && /cityheaven\.net/.test(absolute)) ||
              (source.id === "fuzoku_repeat" && /\/hiroshimacoco\/girl\//.test(absolute))) {
            links.push({ text, href: absolute, ancestors });
          }
        });
        const validTitle = source.id === "bestcastdata" ? /最高キャスト/.test(title + " " + bodyText) :
          /リピートランキング/.test(title + " " + bodyText);
        return { id: source.id, label: source.label, url: source.url, ok: validTitle && links.length >= 5,
          httpStatus: response.status, htmlBytes: Buffer.byteLength(html), title,
          candidateCount: links.length, candidateSamples: links.slice(0, 12),
          bodySamples: source.id === "bestcastdata" ? bodyText.match(/.{0,35}最高キャスト.{0,35}/g)?.slice(0, 12) || [] : [],
          retrievedAt: new Date().toISOString(),
          note: "取得・DOM構造診断のみ。順位の確定、既存データの変更・上書きは行いません。" };
      } catch (error) {
        return { id: source.id, label: source.label, url: source.url, ok: false,
          status: "更新未確認", error: String(error?.message || error),
          note: "取得失敗時は既存データを変更しません。" };
      } finally { clearTimeout(timer); }
    }));
    return send(res, results.every(x => x.ok) ? 200 : 502, { ok: results.every(x => x.ok),
      mode: "diagnostic-only",
      metricPolicy: "最高キャスト選出人数とリピート順位は独立した指標として扱います。",
      sources: results,
      note: "診断専用。既存ランキングの公開・上書きは行いません。" }, origin);
  }

  if (pathname === "/api/casts/cityheaven-review-counts/progress" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    return send(res, 200, { ok: true, ...cityHeavenReviewProgress }, origin);
  }

  // Dedicated CityHeaven cast-review refresh. This route reads the already-saved
  // cast roster and updates only official CityHeaven review-count fields; it never
  // calls or modifies the Bakusai store-ranking pipeline.
  if (pathname === "/api/casts/cityheaven-review-counts" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "cast_storage_not_configured" }, origin);
    const headers = { authorization: "Bearer " + storageToken };
    try {
      const castsEndpoint = new URL("/v1/data/casts", storageUrl);
      const ledgerEndpoint = new URL("/v1/data/cityheaven_review_counts", storageUrl);
      const [castsResponse, ledgerResponse] = await Promise.all([
        fetch(castsEndpoint, { headers, signal: AbortSignal.timeout(15000) }),
        fetch(ledgerEndpoint, { headers, signal: AbortSignal.timeout(12000) })
      ]);
      if (!castsResponse.ok) throw new Error("cast_snapshot_http_" + castsResponse.status);
      const castsResult = await castsResponse.json();
      const snapshot = castsResult?.value;
      if (!castsResult?.ok || !castsResult?.found || !Array.isArray(snapshot?.records)) {
        return send(res, 409, { ok: false, error: "saved_cast_snapshot_missing", note: "既存の保存済みキャスト一覧が確認できないため、変更せず終了しました。" }, origin);
      }
      const ledger = new Map();
      if (ledgerResponse.ok) {
        const priorLedger = await ledgerResponse.json();
        for (const row of Array.isArray(priorLedger.value?.records) ? priorLedger.value.records : []) {
          if (row?.profileKey && Number.isFinite(Number(row.reviewCount)) && Number(row.reviewCount) >= 0) {
            ledger.set(String(row.profileKey), { reviewCount: Number(row.reviewCount),
              reviewCountHref: row.reviewCountHref || null,
              reviewCountLastVerifiedAt: row.reviewCountLastVerifiedAt || null });
          }
        }
      }
      const getCityHeavenProfile = record => {
        const sources = record.sources && typeof record.sources === "object" ? record.sources : (record.sources = {});
        const source = sources.cityheaven_shop_rosters && typeof sources.cityheaven_shop_rosters === "object"
          ? sources.cityheaven_shop_rosters : (sources.cityheaven_shop_rosters = {});
        const candidates = [source.href, source.profile, record.profile].filter(Boolean);
        for (const raw of candidates) {
          try {
            const u = new URL(raw);
            if (/^(?:www\.)?cityheaven\.net$/i.test(u.hostname) && /girlid-\d+/i.test(u.pathname)) return { url: u, source };
          } catch {}
        }
        return null;
      };
      // Ares official CityHeaven profile was independently matched to the official store roster.
      // Keep it in the review-count snapshot (not in score/ranking inputs) so its
      // individual official reviews can be counted by the same verified-only pipeline.
      const aresMihoProfile = "https://www.cityheaven.net/hiroshima/A3401/A340101/ares_hiroshima/girlid-44717768/";
      const aresMihoGirlId = "44717768";
      const aresMihoAlreadySaved = snapshot.records.some(record => {
        const profile = getCityHeavenProfile(record);
        return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === aresMihoGirlId;
      });
      if (!aresMihoAlreadySaved) {
        snapshot.records.push({
          id: "manual:ares:miho:44717768", name: "みほ〖これぞ令和美女の極み〗",
          industry: "deli", storeName: "Ares(アース)☆超恋人軍団☆広島最大級！！",
          storeVerification: "official_cityheaven_profile", profile: aresMihoProfile,
          age: 22, body: "T161・88(E)・58・86",
          score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
          evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
          discoverySources: ["cityheaven_official_profile"], discoveryCount: 1,
          status: "公式プロフィール確認・口コミ件数を確認中",
          sources: { cityheaven_shop_rosters: {
            href: aresMihoProfile, store: "Ares(アース)☆超恋人軍団☆広島最大級！！",
            reviewCount: null, context: "Ares公式在籍一覧とCityHeaven本人プロフィールを照合"
          } }
        });
        console.info(JSON.stringify({ event: "cityheaven_official_profile_seed_added",
          store: "Ares(アース)☆超恋人軍団☆広島最大級！！", name: "みほ", girlId: aresMihoGirlId }));
      }
      // Ares official roster + CityHeaven individual page verified: Meruru (girlId 57326068).
      // Add to the dedicated review snapshot only; do not alter score/ranking inputs.
      const aresMeruruProfile = "https://www.cityheaven.net/hiroshima/A3401/A340101/ares_hiroshima/girlid-57326068/";
      const aresMeruruGirlId = "57326068";
      const aresMeruruAlreadySaved = snapshot.records.some(record => {
        const profile = getCityHeavenProfile(record);
        return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === aresMeruruGirlId;
      });
      if (!aresMeruruAlreadySaved) {
        snapshot.records.push({
          id: "manual:ares:meruru:57326068", name: "めるる〖この可愛さ異常事態〗",
          industry: "deli", storeName: "Ares(アース)☆超恋人軍団☆広島最大級！！",
          storeVerification: "official_cityheaven_profile", profile: aresMeruruProfile,
          age: 20, body: "T149・87(D)・56・85",
          score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
          evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
          discoverySources: ["cityheaven_official_profile"], discoveryCount: 1,
          status: "公式プロフィール確認・口コミ件数を確認中",
          sources: { cityheaven_shop_rosters: {
            href: aresMeruruProfile, store: "Ares(アース)☆超恋人軍団☆広島最大級！！",
            reviewCount: null, context: "Ares公式在籍一覧とCityHeaven本人プロフィール・個人口コミページを照合"
          } }
        });
        console.info(JSON.stringify({ event: "cityheaven_official_profile_seed_added",
          store: "Ares(アース)☆超恋人軍団☆広島最大級！！", name: "めるる", girlId: aresMeruruGirlId }));
      }
      // Additional Ares casts matched between the official store roster and CityHeaven profiles.
      // These records enter only the dedicated official-review snapshot, never score/ranking inputs.
      const aresOfficialReviewCandidates = [
        { girlId: "66895628", name: "さくらこ〖地元完全未経験〗", age: 19, body: "T157・87(F)・55・84" },
        { girlId: "70169218", name: "うい〖超絶可愛い天使降臨〗", age: 19, body: "T162・90(F)・54・83" },
        { girlId: "70281942", name: "りず〖童顔巨乳元看護師〗", age: 24, body: "T160・88(F)・55・89" }
      ];
      for (const candidate of aresOfficialReviewCandidates) {
        const profileUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/ares_hiroshima/girlid-" + candidate.girlId + "/";
        const alreadySaved = snapshot.records.some(record => {
          const profile = getCityHeavenProfile(record);
          return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === candidate.girlId;
        });
        if (alreadySaved) continue;
        snapshot.records.push({
          id: "manual:ares:" + candidate.girlId, name: candidate.name,
          industry: "deli", storeName: "Ares(アース)☆超恋人軍団☆広島最大級！！",
          storeVerification: "official_cityheaven_profile", profile: profileUrl,
          age: candidate.age, body: candidate.body,
          score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
          evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
          discoverySources: ["cityheaven_official_profile"], discoveryCount: 1,
          status: "公式プロフィール確認・口コミ件数を確認中",
          sources: { cityheaven_shop_rosters: {
            href: profileUrl, store: "Ares(アース)☆超恋人軍団☆広島最大級！！",
            reviewCount: null, context: "Ares公式在籍一覧とCityHeaven本人プロフィールを照合"
          } }
        });
        console.info(JSON.stringify({ event: "cityheaven_official_profile_seed_added",
          store: "Ares(アース)☆超恋人軍団☆広島最大級！！", name: candidate.name, girlId: candidate.girlId }));
      }
      // RUSH CityHeaven official roster profiles independently verified from the store page.
      // Add only to the dedicated official-review snapshot; never to cast scoring inputs.
      const rushOfficialReviewCandidates = [
        { girlId: "50354138", name: "ーサアヤー", age: 25, body: "T158・88(G)・54・75" },
        { girlId: "58297962", name: "ーソノー", age: 23, body: "T160・85(E)・54・81" },
        { girlId: "53813734", name: "ーミウー", age: 24, body: "T167・84(E)・56・78" }
      ];
      for (const candidate of rushOfficialReviewCandidates) {
        const profileUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/rush/girlid-" + candidate.girlId + "/";
        const alreadySaved = snapshot.records.some(record => {
          const profile = getCityHeavenProfile(record);
          return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === candidate.girlId;
        });
        if (alreadySaved) continue;
        snapshot.records.push({
          id: "manual:rush:" + candidate.girlId, name: candidate.name,
          industry: "deli", storeName: "RUSH (RUSH ラッシュグループ)",
          storeVerification: "official_cityheaven_profile", profile: profileUrl,
          age: candidate.age, body: candidate.body,
          score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
          evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
          discoverySources: ["cityheaven_official_profile"], discoveryCount: 1,
          status: "公式プロフィール確認・口コミ件数を確認中",
          sources: { cityheaven_shop_rosters: {
            href: profileUrl, store: "RUSH (RUSH ラッシュグループ)",
            reviewCount: null, context: "RUSH公式CityHeaven店舗ページと本人プロフィールを照合"
          } }
        });
        console.info(JSON.stringify({ event: "cityheaven_official_profile_seed_added",
          store: "RUSH (RUSH ラッシュグループ)", name: candidate.name, girlId: candidate.girlId }));
      }
      // Poporon profiles independently identified from publicly indexed CityHeaven profile IDs.
      // Keep these records in the dedicated official-review snapshot only; never alter score/ranking inputs.
      const poporonOfficialReviewCandidates = [
        { girlId: "69723622", name: "みさき" },
        { girlId: "62579576", name: "まお" },
        { girlId: "69759690", name: "るい" },
        { girlId: "69670661", name: "りお" }
      ];
      for (const candidate of poporonOfficialReviewCandidates) {
        const profileUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/poporon/girlid-" + candidate.girlId + "/";
        const alreadySaved = snapshot.records.some(record => {
          const profile = getCityHeavenProfile(record);
          return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === candidate.girlId;
        });
        if (alreadySaved) continue;
        snapshot.records.push({
          id: "manual:poporon:" + candidate.girlId, name: candidate.name,
          industry: "deli", storeName: "ポポロン☆広島",
          storeVerification: "official_cityheaven_profile", profile: profileUrl,
          age: null, body: null,
          score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
          evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
          discoverySources: ["cityheaven_official_profile"], discoveryCount: 1,
          status: "公式プロフィール確認・口コミ件数を確認中",
          sources: { cityheaven_shop_rosters: {
            href: profileUrl, store: "ポポロン☆広島",
            reviewCount: null, context: "公開情報で確認できたCityHeaven本人プロフィールID。公式口コミ件数は個別ページから検証"
          } }
        });
        console.info(JSON.stringify({ event: "cityheaven_official_profile_seed_added",
          store: "ポポロン☆広島", name: candidate.name, girlId: candidate.girlId }));
      }
      // You:More official CityHeaven roster was missing from the saved cast snapshot.
      // Discover its public roster page and seed only exact official girlid profiles.
      // The later worker fetches each individual official reviews page; no zero-count
      // inference is made for profiles whose review page cannot be verified.
      const youMoreRosterUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/youmore/girllist/";
      try {
        const response = await fetch(youMoreRosterUrl, {
          signal: AbortSignal.timeout(18000), redirect: "follow",
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            "accept": "text/html,application/xhtml+xml,*/*", "accept-language": "ja-JP,ja;q=0.9" }
        });
        if (!response.ok) throw new Error("youmore_roster_http_" + response.status);
        const html = await response.text();
        if (!/youmore\/girllist|とびきりかわいい専門/.test(html) || html.length < 10000)
          throw new Error("youmore_roster_validation_failed");
        const $roster = cheerio.load(html);
        const discovered = new Map();
        $roster('a[href*="girlid-"]').each((_, element) => {
          const anchor = $roster(element);
          let href = "";
          try { href = new URL(anchor.attr("href"), youMoreRosterUrl).href; } catch {}
          const id = href.match(/girlid-(\d+)/i)?.[1];
          if (!id || !/cityheaven\.net$/i.test(new URL(href).hostname) ||
              !/\/youmore\/girlid-\d+\/?$/i.test(new URL(href).pathname)) return;
          const nameSources = [
            anchor.text(), anchor.attr("aria-label"), anchor.attr("title"),
            anchor.find("img").first().attr("alt")
          ].filter(Boolean);
          let name = nameSources.map(value => String(value).replace(/\s+/g, " ").trim())
            .find(value => value.length >= 2 && value.length <= 40) || "";
          if (!name) {
            let node = anchor;
            for (let depth = 0; depth < 5 && node.length; depth++, node = node.parent()) {
              const context = node.text().replace(/\s+/g, " ").trim();
              const match = context.match(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー・]{2,14}(?:〖[^〗]{1,24}〗)?)\s*(?:\d{1,2}歳|T\d{3})/u);
              if (match) { name = match[1].trim(); break; }
            }
          }
          name = name.replace(/\s+/g, " ").trim();
          if (!name || name.length > 40 || /口コミ|プロフィール|女の子|一覧/.test(name)) return;
          if (!discovered.has(id)) discovered.set(id, { id, name, href });
        });
        let added = 0, alreadyPresent = 0;
        for (const candidate of discovered.values()) {
          const profileUrl = "https://www.cityheaven.net/hiroshima/A3401/A340101/youmore/girlid-" + candidate.id + "/";
          const existingRecord = snapshot.records.find(record => {
            const profile = getCityHeavenProfile(record);
            return profile?.url.pathname.match(/girlid-(\d+)/i)?.[1] === candidate.id;
          });
          if (existingRecord) {
            const existingStore = String(existingRecord.storeName || existingRecord.store ||
              existingRecord.sources?.cityheaven_shop_rosters?.store || "").normalize("NFKC");
            if (!existingStore || /You\s*:\s*More|You：More|とびきりかわいい専門/i.test(existingStore)) {
              existingRecord.storeName = "とびきりかわいい専門～You:More～";
              existingRecord.sources = existingRecord.sources && typeof existingRecord.sources === "object" ? existingRecord.sources : {};
              existingRecord.sources.cityheaven_shop_rosters = {
                ...(existingRecord.sources.cityheaven_shop_rosters || {}),
                href: profileUrl, store: "とびきりかわいい専門～You:More～"
              };
            }
            alreadyPresent++;
            continue;
          }
          snapshot.records.push({
            id: "manual:youmore:" + candidate.id, name: candidate.name,
            industry: "deli", storeName: "とびきりかわいい専門～You:More～",
            storeVerification: "official_cityheaven_roster", profile: profileUrl,
            age: null, body: null, score: null, scoreEligible: false, scoreCoverage: 0,
            sourceCount: 0, evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
            discoverySources: ["cityheaven_official_roster"], discoveryCount: 1,
            status: "CityHeaven公式プロフィール確認・口コミ件数を取得中",
            sources: { cityheaven_shop_rosters: {
              href: profileUrl, store: "とびきりかわいい専門～You:More～",
              reviewCount: null, context: "CityHeaven公式You:More在籍一覧から本人プロフィールIDを取得"
            } }
          });
          added++;
        }
        console.info(JSON.stringify({ event: "youmore_cityheaven_roster_discovered",
          rosterUrl: youMoreRosterUrl, profilesFound: discovered.size, added, alreadyPresent }));
      } catch (error) {
        console.warn(JSON.stringify({ event: "youmore_cityheaven_roster_discovery_failed",
          error: String(error?.message || error).slice(0, 180),
          note: "You:Moreの未確認プロフィールは追加せず、既存データを保持" }));
      }
      const targetsById = new Map();
      for (const record of snapshot.records) {
        const match = getCityHeavenProfile(record);
        if (!match) continue;
        const girlId = match.url.pathname.match(/girlid-(\d+)/i)?.[1];
        if (girlId && !targetsById.has(girlId)) targetsById.set(girlId, { girlId, record, source: match.source, profileUrl: match.url.href });
      }
      const targets = [...targetsById.values()];
      if (!targets.length) return send(res, 409, { ok: false, error: "cityheaven_roster_profiles_missing",
        snapshotRecords: snapshot.records.length,
        note: "保存済み一覧からCityHeaven公式プロフィールURLを特定できませんでした。既存データは変更していません。" }, origin);
      // Reuse recently verified official counts and re-fetch only missing or stale rows.
      const freshnessMs = 24 * 60 * 60 * 1000;
      const rows = [];
      const pendingTargets = [];
      for (const target of targets) {
        const key = "cityheaven:" + target.girlId;
        const prior = ledger.get(key);
        const verifiedAt = Date.parse(prior?.reviewCountLastVerifiedAt || "");
        if (prior && Number.isFinite(Number(prior.reviewCount)) && Number.isFinite(verifiedAt) &&
            Date.now() - verifiedAt >= 0 && Date.now() - verifiedAt < freshnessMs) {
          target.source.reviewCount = Number(prior.reviewCount);
          target.source.reviewCountHref = prior.reviewCountHref || null;
          target.source.reviewCountLastVerifiedAt = prior.reviewCountLastVerifiedAt;
          target.source.reviewCountStale = false;
          rows.push({ girlId: target.girlId, name: target.record.name,
            store: target.record.storeName || target.record.store || target.source.store || null,
            reviewCount: Number(prior.reviewCount), ok: true, reused: true });
        } else pendingTargets.push(target);
      }
      const activeReviewStores = new Set();
      let completedReviewTargets = rows.length;
      cityHeavenReviewProgress = { active: pendingTargets.length > 0, completed: completedReviewTargets, total: targets.length,
        percent: targets.length ? Math.floor(completedReviewTargets / targets.length * 100) : 100,
        activeStores: [], stage: pendingTargets.length ? "CityHeaven公式口コミを取得準備中" : "確認済みデータを再利用", updatedAt: new Date().toISOString() };
      console.info(JSON.stringify({ event: "cityheaven_dedicated_review_refresh_started",
        targets: targets.length, pending: pendingTargets.length, reused: rows.length }));
      let nextIndex = 0;
      const workers = Array.from({ length: Math.min(12, pendingTargets.length) }, async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= pendingTargets.length) return;
          const target = pendingTargets[index];
          const targetStoreName = String(target.record.storeName || target.record.store || target.source.store || "店舗名未確認");
          activeReviewStores.add(targetStoreName);
          cityHeavenReviewProgress = { ...cityHeavenReviewProgress, active: true,
            activeStores: [...activeReviewStores].slice(0, 12),
            stage: "アクセス中：" + targetStoreName + "／" + String(target.record.name || "キャスト名未確認"),
            updatedAt: new Date().toISOString() };
          const reviewUrl = new URL(target.profileUrl);
          reviewUrl.pathname = reviewUrl.pathname.replace(/girlid-\d+\/?$/i, "reviews/");
          reviewUrl.search = "";
          reviewUrl.searchParams.set("girlid", target.girlId);
          let failure = null, count = null;
          for (const candidate of [reviewUrl.href, "https://r.jina.ai/" + reviewUrl.href]) {
            try {
              const response = await fetch(candidate, { signal: AbortSignal.timeout(18000), redirect: "follow",
                headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
                  "accept": "text/html,application/xhtml+xml,text/plain,*/*", "accept-language": "ja-JP,ja;q=0.9" } });
              if (!response.ok) throw new Error("source_http_" + response.status);
              const body = await response.text();
              if (body.length < 100 || /403 Forbidden|Sorry, you have been blocked|Performing security verification|Just a moment\./i.test(body)) {
                throw new Error("source_access_blocked_or_empty");
              }
              const $page = cheerio.load(body);
              const textBody = $page("body").text().replace(/\s+/g, " ").trim() + " " + body.replace(/\s+/g, " ");
              // Prefer CityHeaven's explicit review-total element when present.
              const reviewTotalText = $page(".review-total").first().text().replace(/\s+/g, " ").trim();
              const reviewTotalMatch = reviewTotalText.match(/([0-9,]+)\s*件/);
              if (reviewTotalMatch) count = Number(reviewTotalMatch[1].replace(/,/g, ""));
              const patterns = [
                /口コミ(?:件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/g,
                /([0-9,]+)\s*件(?:の)?(?:口コミ|レビュー|投稿)/g,
                /レビュー(?:件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/g,
                /口コミの信頼性向上への取り組みについて\s*([0-9,]+)\s*件/g
              ];
              if (count === null) {
                const candidates = [];
                for (const pattern of patterns) {
                  for (const found of textBody.matchAll(pattern)) {
                    const value = Number(found[1].replace(/,/g, ""));
                    if (Number.isFinite(value) && value >= 0) candidates.push(value);
                  }
                }
                if (candidates.length) count = candidates[0];
              }
              if (count === null || !Number.isFinite(count) || count < 0) {
                throw new Error("official_review_total_not_found" +
                  (reviewTotalText ? ":review_total=" + reviewTotalText.slice(0, 80) : ""));
              }
              break;
            } catch (error) { failure = String(error?.message || error); }
          }
          if (count !== null) {
            const verifiedAt = new Date().toISOString();
            const key = "cityheaven:" + target.girlId;
            ledger.set(key, { reviewCount: count, reviewCountHref: reviewUrl.href, reviewCountLastVerifiedAt: verifiedAt });
            target.source.reviewCount = count;
            target.source.reviewCountHref = reviewUrl.href;
            target.source.reviewCountLastVerifiedAt = verifiedAt;
            target.source.reviewCountStale = false;
            rows.push({ girlId: target.girlId, name: target.record.name, store: target.record.storeName || target.record.store || target.source.store || null,
              reviewCount: count, ok: true });
          } else {
            const failureReason = String(failure || "review_count_unverified").slice(0, 180);
            rows.push({ girlId: target.girlId, name: target.record.name, store: target.record.storeName || target.record.store || target.source.store || null,
              ok: false, reason: failureReason });
            console.warn(JSON.stringify({ event: "cityheaven_review_count_profile_unverified",
              girlId: target.girlId, name: String(target.record.name || "").slice(0, 80),
              store: targetStoreName.slice(0, 100), reason: failureReason }));
          }
          activeReviewStores.delete(targetStoreName);
          completedReviewTargets++;
          cityHeavenReviewProgress = { ...cityHeavenReviewProgress, active: completedReviewTargets < targets.length,
            completed: completedReviewTargets, total: targets.length,
            percent: targets.length ? Math.min(99, Math.floor(completedReviewTargets / targets.length * 100)) : 100,
            activeStores: [...activeReviewStores].slice(0, 12),
            stage: "処理済み：" + completedReviewTargets + "/" + targets.length + "名",
            updatedAt: new Date().toISOString() };
        }
      });
      await Promise.all(workers);
      const verified = rows.filter(row => row.ok);
      if (verified.length) {
        const savedAt = Date.now();
        const ledgerPayload = { schemaVersion: 1, savedAt,
          records: [...ledger.entries()].map(([profileKey, value]) => ({ profileKey, ...value })) };
        const ledgerWrite = await fetch(ledgerEndpoint, { method: "PUT",
          headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(ledgerPayload),
          signal: AbortSignal.timeout(15000) });
        const ledgerWriteResult = await ledgerWrite.json();
        if (!ledgerWrite.ok || !ledgerWriteResult.ok) throw new Error("cityheaven_review_ledger_write_failed");
        const snapshotPayload = { ...snapshot, savedAt, checkedAt: new Date().toISOString(), records: snapshot.records };
        const snapshotWrite = await fetch(castsEndpoint, { method: "PUT",
          headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(snapshotPayload),
          signal: AbortSignal.timeout(20000) });
        const snapshotWriteResult = await snapshotWrite.json();
        if (!snapshotWrite.ok || !snapshotWriteResult.ok) throw new Error("cast_snapshot_review_update_failed");
      }
      const grouped = new Map();
      for (const row of verified) {
        const key = String(row.store || "").normalize("NFKC").trim();
        if (!key) continue;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(row);
      }
      const topThreeByStore = [...grouped.entries()].map(([store, values]) => ({
        store, topThree: values.sort((a,b) => b.reviewCount - a.reviewCount).slice(0,3)
      }));
      cityHeavenReviewProgress = { ...cityHeavenReviewProgress, active: false, completed: targets.length, total: targets.length, percent: 100, activeStores: [], stage: "CityHeaven公式口コミの取得完了", updatedAt: new Date().toISOString() };
      const failureReasons = {};
      for (const row of rows.filter(item => !item.ok)) {
        const reason = String(row.reason || "unknown").split(":")[0].slice(0, 80);
        failureReasons[reason] = (failureReasons[reason] || 0) + 1;
      }
      console.info(JSON.stringify({ event: "cityheaven_dedicated_review_refresh_finished",
        attempted: targets.length, newlyChecked: pendingTargets.length, reused: targets.length - pendingTargets.length,
        verified: verified.length, failed: rows.length - verified.length, failureReasons,
        storesWithVerifiedCounts: grouped.size }));
      return send(res, verified.length ? 200 : 502, { ok: verified.length > 0,
        mode: "cityheaven-official-review-counts-only", attempted: targets.length,
        newlyChecked: pendingTargets.length, reused: targets.length - pendingTargets.length,
        verified: verified.length, unverified: rows.length - verified.length,
        topThreeByStore, rows: rows.slice(0, 100),
        note: "CityHeaven公式キャスト別口コミ件数のみを更新。未確認は0件扱いせず、爆サイ店舗ランキングにはアクセス・変更しません。" }, origin);
    } catch (error) {
      cityHeavenReviewProgress = { ...cityHeavenReviewProgress, active: false, activeStores: [], stage: "取得失敗：" + String(error?.message || error).slice(0, 100), updatedAt: new Date().toISOString() };
      console.error(JSON.stringify({ event: "cityheaven_dedicated_review_refresh_failed", error: String(error?.message || error) }));
      return send(res, 502, { ok: false, error: "cityheaven_review_refresh_failed",
        detail: String(error?.message || error), note: "既存データを保持し、口コミ数を未確認のままにしています。" }, origin);
    }
  }

  // Fetch exact CityHeaven profile photos only for each store's verified review-count top three.
  // This is separate from both Bakusai and the official review-count retrieval.
  if (pathname === "/api/casts/cityheaven-top-three-photos" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "cast_storage_not_configured" }, origin);
    const headers = { authorization: "Bearer " + storageToken };
    // This route owns its fetcher; the fetchPage in the multi-source route
    // is block-scoped and is not visible here.
    const fetchPage = async source => {
      const urls = [source.url, ...(source.fallbackUrls || [])].filter(Boolean);
      const errors = [];
      for (const url of [...new Set(urls)]) {
        try {
          const response = await fetch(url, {
            signal: AbortSignal.timeout(source.timeoutMs || 15000),
            redirect: "follow",
            headers: {
              "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
              "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
              "accept-language": "ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6",
              "cache-control": "no-cache",
              "referer": new URL(url).origin + "/"
            }
          });
          if (!response.ok) throw new Error("source_http_" + response.status);
          const body = await response.text();
          if (/Performing security verification|Just a moment\.\.\.|challenges\.cloudflare\.com/i.test(body))
            throw new Error("source_anti_bot_challenge");
          if (body.length < 300 || body.length > 5000000) throw new Error("unexpected_html_size");
          const isJina = new URL(url).hostname === "r.jina.ai";
          if (isJina && /(?:^|\n)\s*(?:Title:\s*)?403 Forbidden|Sorry, you have been blocked|You are unable to access/i.test(body))
            throw new Error("source_access_blocked");
          const originalUrl = isJina ? url.slice("https://r.jina.ai/".length) : url;
          const html = isJina
            ? body.split(/\r?\n/).map(line =>
                "<p>" + line.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)(?:\s+[^)]*)?\)/g, '<a href="$2">$1</a>') + "</p>"
              ).join("\n")
            : body;
          const $ = cheerio.load(html);
          return { html, $, url: isJina ? originalUrl : (response.url || url),
            markdown: isJina ? body : null,
            title: $("title").first().text().replace(/\s+/g, " ").trim() };
        } catch (error) {
          errors.push(String(error?.message || error));
        }
      }
      throw new Error(errors.join("|") || "source_fetch_failed");
    };
    try {
      // Keep the photo-route validator local: the similarly named helper used by
      // multi-source ranking is scoped to that route and is not visible here.
      const isVerifiedImageAsset = value => {
        try {
          const url = new URL(value);
          if (url.protocol !== "https:" || !/\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname)) return false;
          const host = url.hostname.toLowerCase();
          const path = url.pathname.toLowerCase();
          if (host === "img.cityheaven.net" || host === "img2.cityheaven.net") return path.includes("/img/girls/") || path.includes("/img/girl/");
          return false;
        } catch { return false; }
      };
      const normalizePhotoIdentity = value => String(value || "").normalize("NFKC")
        .toLowerCase().replace(/[【】〖〗「」『』\s　]/g, "").replace(/[^\p{L}\p{N}]/gu, "");
      const normalizePhotoStore = value => normalizePhotoIdentity(value)
        .replace(/(?:広島店|広島|本店|公式|グループ)$/g, "");
      const isSafeAlternatePortrait = (value, pageHost = "") => {
        try {
          const url = new URL(value);
          if (url.protocol !== "https:" || /\.(?:svg|gif)$/i.test(url.pathname)) return false;
          const path = url.pathname.toLowerCase();
          if (/(?:logo|icon|badge|rank|movie|banner|noimage|dummy|shop)/i.test(path)) return false;
          if (!/\.(?:jpe?g|png|webp|avif)$/i.test(path)) return false;
          return !pageHost || url.hostname === pageHost ||
            /(?:img|image|photo|cdn|static|media)/i.test(url.hostname);
        } catch { return false; }
      };
      const endpoint = new URL("/v1/data/casts", storageUrl);
      const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("cast_snapshot_read_http_" + response.status);
      const stored = await response.json();
      if (!stored.ok || !Array.isArray(stored.value?.records)) throw new Error("cast_snapshot_missing");
      const snapshot = stored.value;
      const groups = new Map();
      for (const record of snapshot.records) {
        const source = record?.sources?.cityheaven_shop_rosters;
        const count = Number(source?.reviewCount);
        const href = String(source?.href || "");
        if (!source || source.reviewCount === null || source.reviewCount === undefined ||
            source.reviewCount === "" || !Number.isFinite(count) || count < 0 || !href) continue;
        const store = String(source.store || record.storeName || record.store || "").normalize("NFKC").trim();
        if (!store) continue;
        if (!groups.has(store)) groups.set(store, []);
        groups.get(store).push({ record, source, store, reviewCount: count, href });
      }
      const topThreeByStore = [...groups.entries()].map(([store, values]) => ({
        store, topThree: values.sort((a,b) => b.reviewCount - a.reviewCount).slice(0,3)
      }));
      // Promote an already verified source-level photo URL to the root field used by cast cards.
      // This restores display without another scrape and keeps exact official-source provenance.
      let promoted = 0;
      for (const record of snapshot.records) {
        const source = record?.sources?.cityheaven_shop_rosters;
        if (!isVerifiedImageAsset(record?.profileImageUrl) && isVerifiedImageAsset(source?.imageUrl)) {
          record.profileImageUrl = source.imageUrl;
          promoted++;
        }
      }
      // Recover photos for every verified CityHeaven roster profile, not only each store's top three.
      // Identity is the official profile URL / girlid, never the display name.
      // Keep pagination stable across batches: the stored snapshot is rewritten
      // after each batch, so filtering out already-recovered photos here would
      // shrink the list and make the next offset skip profiles.
      const allPhotoTargets = snapshot.records.map(record => ({
        record,
        source: record?.sources?.cityheaven_shop_rosters,
        href: String(record?.sources?.cityheaven_shop_rosters?.href || "")
      })).filter(target => {
        if (!target.source || !/^https:\/\/(?:www\.)?cityheaven\.net\//i.test(target.href)) return false;
        let profilePath = "";
        try { profilePath = new URL(target.href).pathname; } catch { return false; }
        return /\/girlid-\d+\/?$/i.test(profilePath);
      });
      const offset = Math.max(0, Number(requestUrl.searchParams.get("offset")) || 0);
      const limit = Math.min(20, Math.max(1, Number(requestUrl.searchParams.get("limit")) || 20));
      // Allow a manual, identity-safe recovery pass for specific official profiles.
      // This avoids the normal first-page batch overlooking newly added profiles at the end of the roster.
      const requestedGirlIds = new Set(String(requestUrl.searchParams.get("girlids") || "")
        .split(",").map(value => value.trim()).filter(value => /^\d+$/.test(value)));
      const selectedPhotoTargets = requestedGirlIds.size
        ? allPhotoTargets.filter(target => requestedGirlIds.has(target.href.match(/girlid-(\d+)/i)?.[1] || ""))
        : allPhotoTargets;
      const photoTargets = requestedGirlIds.size
        ? selectedPhotoTargets
        : allPhotoTargets.slice(offset, offset + limit);
      let nextIndex = 0;
      let matched = 0;
      let alreadyPresent = 0;
      const workers = Array.from({ length: Math.min(4, photoTargets.length) }, async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= photoTargets.length) return;
          const target = photoTargets[index];
          const girlId = target.href.match(/girlid-(\d+)/i)?.[1];
          if (!girlId) continue;
          // Keep stable offsets while avoiding unnecessary network requests for
          // profiles that already have a verified official portrait.
          if (isVerifiedImageAsset(target.record.profileImageUrl) || isVerifiedImageAsset(target.source?.imageUrl)) {
            alreadyPresent++;
            continue;
          }
          // A roster-card image is already tied to this exact profile href by the
          // official CityHeaven roster parser. Prefer that verified association
          // before scraping the detail page (which may hide lazy-loaded images).
          const rosterImage = String(target.source?.imageUrl || "").trim();
          try {
            if (rosterImage) {
              const candidate = new URL(rosterImage);
              const host = candidate.hostname.toLowerCase();
              const path = candidate.pathname.toLowerCase();
              const officialPortrait = candidate.protocol === "https:" &&
                (host === "img.cityheaven.net" || host === "img2.cityheaven.net") &&
                /\/img\/girls?\//.test(path) &&
                !/(?:logo|icon|badge|rank|movie|banner|shop)/i.test(path);
              if (officialPortrait) {
                target.record.profileImageUrl = candidate.href;
                target.source.imageUrl = candidate.href;
                target.source.imageSource = "cityheaven_official_roster_linked_portrait";
                matched++;
                continue;
              }
            }
          } catch {}
          try {
            const profileUrl = new URL(target.href);
            profileUrl.pathname = profileUrl.pathname.replace(/(girlid-\d+)(?:\/movie)?\/?$/i, "$1/");
            profileUrl.search = "";
            profileUrl.hash = "";
            const detail = await fetchPage({ id: "cityheaven_top_three_profile_photo",
              label: "CityHeaven店舗上位3名プロフィール写真", url: profileUrl.href, timeoutMs: 12000,
              fallbackUrls: ["https://r.jina.ai/" + profileUrl.href] });
            const rawImages = [];
            const addRaw = value => {
              const raw = String(value || "").trim();
              if (!raw) return;
              const entries = /srcset/i.test(raw) ? raw.split(",").map(part => part.trim().split(/\s+/)[0]) : [raw];
              for (const entry of entries) { try { rawImages.push(new URL(entry, detail.url || profileUrl.href).href); } catch {} }
            };
            // The page URL itself contains the verified girlid. CityHeaven's
            // CDN filename is not guaranteed to repeat that ID, so do not reject
            // a portrait solely because its asset filename uses an internal key.
            // Prefer the page's canonical social image, then its own portrait elements.
            for (const key of ["og:image","twitter:image","twitter:image:src"])
              addRaw(detail.$(`meta[property="${key}"],meta[name="${key}"]`).first().attr("content"));
            detail.$("img,source").each((_, el) => {
              const node = detail.$(el);
              for (const attr of ["src","data-src","data-lazy-src","data-original","data-original-src",
                "data-image","data-srcset","srcset"]) addRaw(node.attr(attr));
            });
            const imageUrl = [...new Set(rawImages)].find(value => {
              try {
                const url = new URL(value), path = url.pathname.toLowerCase();
                return isVerifiedImageAsset(url.href) &&
                  /^(?:img|img2)\.cityheaven\.net$/i.test(url.hostname) &&
                  /\/img\/girls?\//.test(path) &&
                  !/(?:logo|icon|badge|rank|movie|banner|shop|noimage|dummy)/i.test(path);
              } catch { return false; }
            }) || null;
            if (imageUrl) {
              target.record.profileImageUrl = imageUrl;
              target.source.imageUrl = imageUrl;
              target.source.imageSource = "cityheaven_top_three_individual_profile_exact_id";
              matched++;
              continue;
            }
          } catch (error) {
            console.warn(JSON.stringify({ event: "cityheaven_top_three_photo_profile_failed",
              girlId, error: String(error?.message || error).slice(0, 220) }));
          }

          // CityHeaven failed: try an already identity-matched profile from another
          // publisher. Require the exact cast name AND exact store on that source
          // record before accepting its image; never search by a common name alone.
          const expectedName = normalizePhotoIdentity(target.record.name);
          const expectedStore = normalizePhotoStore(target.store || target.record.storeName || target.record.store);
          const alternateEntries = Object.entries(target.record.sources || {})
            .filter(([sourceId, sourceRecord]) => sourceId !== "cityheaven_shop_rosters" &&
              sourceRecord && typeof sourceRecord === "object" &&
              normalizePhotoIdentity(sourceRecord.name) === expectedName &&
              expectedStore && normalizePhotoStore(sourceRecord.store || sourceRecord.storeName || sourceRecord.shopName) === expectedStore &&
              typeof sourceRecord.href === "string" && /^https:\/\//i.test(sourceRecord.href));
          for (const [sourceId, sourceRecord] of alternateEntries.slice(0, 3)) {
            try {
              const profileUrl = new URL(sourceRecord.href);
              const directImage = String(sourceRecord.imageUrl || "").trim();
              if (directImage && isSafeAlternatePortrait(directImage)) {
                target.record.profileImageUrl = new URL(directImage).href;
                target.source.imageUrl = target.record.profileImageUrl;
                target.source.imageSource = "verified_alternate_source:" + sourceId;
                target.source.alternatePhotoSource = profileUrl.href;
                matched++;
                break;
              }
              const alternatePage = await fetchPage({ id: "alternate_cast_profile_photo",
                label: "別サイト本人プロフィール写真", url: profileUrl.href, timeoutMs: 10000,
                fallbackUrls: ["https://r.jina.ai/" + profileUrl.href] });
              const pageText = alternatePage.$("body").text().replace(/\s+/g, " ");
              if (!pageText.includes(String(sourceRecord.name).trim())) continue;
              const candidates = [];
              const addAlternate = value => {
                const raw = String(value || "").trim();
                if (!raw) return;
                const entries = /srcset/i.test(raw) ? raw.split(",").map(part => part.trim().split(/\s+/)[0]) : [raw];
                for (const entry of entries) {
                  try { candidates.push(new URL(entry, alternatePage.url || profileUrl.href).href); } catch {}
                }
              };
              for (const key of ["og:image","twitter:image","twitter:image:src"])
                addAlternate(alternatePage.$('meta[property="' + key + '"],meta[name="' + key + '"]').first().attr("content"));
              alternatePage.$("img,source").each((_, el) => {
                const node = alternatePage.$(el);
                for (const attr of ["src","data-src","data-lazy-src","data-original","data-image","srcset"])
                  addAlternate(node.attr(attr));
              });
              const alternateImage = [...new Set(candidates)].find(value =>
                isSafeAlternatePortrait(value, profileUrl.hostname));
              if (!alternateImage) continue;
              target.record.profileImageUrl = alternateImage;
              target.source.imageUrl = alternateImage;
              target.source.imageSource = "verified_alternate_profile:" + sourceId;
              target.source.alternatePhotoSource = profileUrl.href;
              matched++;
              break;
            } catch (error) {
              console.warn(JSON.stringify({ event: "alternate_cast_photo_source_failed",
                girlId, sourceId, error: String(error?.message || error).slice(0, 180) }));
            }
          }
        }
      });
      await Promise.all(workers);
      if (matched > 0 || promoted > 0) {
        const savedAt = Date.now();
        const updatedSnapshot = { ...snapshot, savedAt, checkedAt: new Date().toISOString(), records: snapshot.records };
        const save = await fetch(endpoint, { method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(updatedSnapshot),
          signal: AbortSignal.timeout(20000) });
        const result = await save.json();
        if (!save.ok || !result.ok) throw new Error("cast_snapshot_photo_write_failed");
        // Keep this API instance's in-memory response aligned with the updated durable snapshot.
        if (cachedMultiSourceRanking?.payload && Array.isArray(cachedMultiSourceRanking.payload.records)) {
          cachedMultiSourceRanking.payload = { ...cachedMultiSourceRanking.payload,
            records: snapshot.records, checkedAt: updatedSnapshot.checkedAt, savedAt };
          cachedMultiSourceRanking.cachedAtMs = savedAt;
        }
      }
      const resultGroups = topThreeByStore.map(group => ({
        store: group.store,
        topThree: group.topThree.map(row => ({ name: row.record.name, reviewCount: row.reviewCount,
          profileImageUrl: row.record.profileImageUrl || null, profile: row.href }))
      }));
      console.info(JSON.stringify({ event: "cityheaven_top_three_photo_refresh_finished",
        stores: topThreeByStore.length, attempted: photoTargets.length - alreadyPresent, alreadyPresent, matched, promoted,
        failed: photoTargets.length - alreadyPresent - matched }));
      return send(res, 200, { ok: true, mode: "cityheaven-photos-only",
        stores: topThreeByStore.length, totalTargets: allPhotoTargets.length,
        offset, attempted: photoTargets.length - alreadyPresent, alreadyPresent, matched, promoted,
        failed: photoTargets.length - alreadyPresent - matched, nextOffset: offset + photoTargets.length,
        done: offset + photoTargets.length >= allPhotoTargets.length,
        topThreeByStore: resultGroups,
        note: "CityHeaven公式在籍プロフィールの写真のみを本人IDで照合して補完。プロフィール・口コミ数・爆サイ店舗ランキングは変更しません。" }, origin);
    } catch (error) {
      console.error(JSON.stringify({ event: "cityheaven_top_three_photo_refresh_failed", error: String(error?.message || error) }));
      return send(res, 502, { ok: false, error: "cityheaven_top_three_photo_refresh_failed",
        detail: String(error?.message || error) }, origin);
    }
  }

  if (pathname === "/api/casts/multi-source-ranking/progress" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    return send(res, 200, { ok: true, ...multiSourceProgress }, origin);
  }

  if (pathname === "/api/stores/cityheaven-ranking/progress" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    return send(res, 200, { ok: true, ...cityHeavenStoreRankingProgress }, origin);
  }

  if (pathname === "/api/stores/cityheaven-ranking" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const force = requestUrl.searchParams.get("refresh") === "1";
    if (!force && cachedCityHeavenStoreRanking) {
      const cacheAgeMs = Date.now() - cachedCityHeavenStoreRanking.cachedAtMs;
      if (cacheAgeMs < CITYHEAVEN_STORE_CACHE_TTL_MS) {
        cityHeavenStoreRankingProgress = { active: false, percent: 100, stage: "APIキャッシュから表示", updatedAt: new Date().toISOString() };
        return send(res, 200, { ...cachedCityHeavenStoreRanking.payload, cached: true, cacheAgeMs }, origin);
      }
      if (!cityHeavenStoreRankingProgress.active) {
        scheduleBackgroundRefresh("cityheaven-store-ranking", "/api/stores/cityheaven-ranking?refresh=1");
      }
      return send(res, 200, { ...cachedCityHeavenStoreRanking.payload, cached: true, stale: true, cacheAgeMs,
        refreshInBackground: true }, origin);
    }
    cityHeavenStoreRankingProgress = { active: true, percent: 5, stage: "取得を開始", updatedAt: new Date().toISOString() };
    const urls = ["https://www.cityheaven.net/hiroshima/shop-ranking-204976/",
      "https://r.jina.ai/https://www.cityheaven.net/hiroshima/shop-ranking-204976/"];
    const errors = [];
    let parsedPage = null;
    for (let sourceIndex = 0; sourceIndex < urls.length; sourceIndex++) {
      const url = urls[sourceIndex];
      try {
        cityHeavenStoreRankingProgress = { active: true, percent: sourceIndex === 0 ? 12 : 52, stage: sourceIndex === 0 ? "公式ランキングをダウンロード中" : "代替経路から再取得中", updatedAt: new Date().toISOString() };
        const response = await fetch(url, { signal: AbortSignal.timeout(18000), redirect: "follow",
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            "accept": "text/html,application/xhtml+xml" } });
        if (!response.ok) throw new Error("HTTP " + response.status);
        cityHeavenStoreRankingProgress = { active: true, percent: sourceIndex === 0 ? 34 : 70, stage: "ページ本文を受信中", updatedAt: new Date().toISOString() };
        const text = await response.text();
        cityHeavenStoreRankingProgress = { active: true, percent: sourceIndex === 0 ? 45 : 78, stage: "受信完了・内容を解析中", updatedAt: new Date().toISOString() };
        const $ = cheerio.load(text);
        const title = $("title").text().replace(/\s+/g, " ").trim();
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        // CityHeaven changes page titles and page copy frequently. Validate the
        // actual shop-link structure below instead of requiring fixed title text.
        if (text.length < 500 || bodyText.length < 100) throw new Error("cityheaven_shop_ranking_response_too_short");
        parsedPage = { $, title, url };
        cityHeavenStoreRankingProgress = { active: true, percent: 82, stage: "店舗情報を照合中", updatedAt: new Date().toISOString() };
        break;
      } catch (error) {
        const message = String(error?.message || error);
        errors.push(message);
        console.warn(JSON.stringify({ event: "cityheaven_store_ranking_source_failed",
          sourceIndex, url, error: message }));
      }
    }
    if (!parsedPage) {
      const detail = errors.join(" / ") || "no_source_response";
      cityHeavenStoreRankingProgress = { active: false, percent: 0, stage: "取得失敗",
        error: detail, updatedAt: new Date().toISOString() };
      console.error(JSON.stringify({ event: "cityheaven_store_ranking_fetch_failed", details: errors }));
      return send(res, 502, { ok: false, error: "store_ranking_fetch_failed: " + detail,
        code: "store_ranking_fetch_failed", details: errors }, origin);
    }
    const { $, title, url } = parsedPage;
    cityHeavenStoreRankingProgress = { active: true, percent: 88, stage: "店舗データを抽出中", updatedAt: new Date().toISOString() };
    const records = [], seen = new Set();
    const audit = { acceptedShopLinks: 0, uniqueShopLinks: [] };
    $("a[href]").each((_, element) => {
      const a = $(element), raw = a.attr("href") || "";
      let absolute;
      try { absolute = new URL(raw, url); } catch { return; }
      if (!/^(?:www\.)?cityheaven\.net$/i.test(absolute.hostname)) return;
      const match = absolute.pathname.match(/^\/hiroshima\/(A\d+)\/(A\d+)\/([^/?#]+)\/?$/i);
      if (!match || /^(?:shop-list|ranking|sitemap)$/i.test(match[3])) return;
      const key = absolute.hostname.toLowerCase().replace(/^www\./, "") + absolute.pathname.replace(/\/+$/, "").toLowerCase();
      if (seen.has(key)) return;
      seen.add(key); audit.acceptedShopLinks++;
      let node = a, cardText = a.text().replace(/\s+/g, " ").trim();
      let cardName = a.attr("title") || a.find("img").first().attr("alt") || "";
      for (let depth = 0; depth < 7 && node.length; depth++, node = node.parent()) {
        const text = node.text().replace(/\s+/g, " ").trim();
        if (text.length > cardText.length && text.length < 1800) cardText = text;
        if (!cardName) {
          const heading = node.find("h1,h2,h3,h4,[class*='shopName'],[class*='shop-name']").first().text().replace(/\s+/g, " ").trim();
          if (heading && heading.length <= 100) cardName = heading;
        }
      }
      const name = String(cardName || a.text().replace(/\s+/g, " ").trim() || match[3]).trim();
      if (!name || name.length > 120) return;
      const reviewMatch = cardText.match(/(?:口コミ|クチコミ|レビュー)\\s*[:：]?\\s*([\\d,]+)\\s*件/i) || cardText.match(/([\\d,]+)\\s*件\\s*(?:の)?(?:口コミ|クチコミ|レビュー)/i);
      // Only accept a date explicitly associated with the newest review/post.
      // Ranking-page retrieval time must never be presented as a post timestamp.
      const latestPostLabel = cardText.match(/(?:最新(?:の)?口コミ|口コミ投稿日|最新(?:の)?書き込み|最新投稿|最終投稿|投稿日)\\s*[:：]?\\s*((?:20\d{2})[年\\/.\\-]\\s?\d{1,2}[月\\/.\\-]\\s?\d{1,2}日?(?:\\s*\d{1,2}:\d{2}(?::\d{2})?)?)/i);
      let latestPostAt = null;
      if (latestPostLabel) {
        const normalizedDate = latestPostLabel[1].replace(/年|月/g, "/").replace(/日/g, "").replace(/[.]/g, "/").replace(/\s+/g, " ").trim();
        const parsedDate = Date.parse(normalizedDate);
        if (Number.isFinite(parsedDate)) latestPostAt = new Date(parsedDate).toISOString();
      }
      records.push({ name, sourceRank: records.length + 1, rank: null, href: absolute.href,
        reviewCount: reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null,
        latestPostAt,
        metric: "CityHeaven広島店舗口コミ件数順", context: cardText.slice(0, 700) });
      audit.uniqueShopLinks.push({ name, href: absolute.href });
    });
    if (records.length < 3) { cityHeavenStoreRankingProgress = { active: false, percent: 0, stage: "店舗データの検証に失敗", updatedAt: new Date().toISOString() }; return send(res, 502, { ok: false, error: "cityheaven_shop_ranking_cards_validation_failed", recordCount: records.length, audit }, origin); }
    records.sort((a,b) => (Number.isFinite(b.reviewCount)?b.reviewCount:-1) - (Number.isFinite(a.reviewCount)?a.reviewCount:-1) || a.sourceRank-b.sourceRank);
    records.forEach((record,index)=>{record.rank=index+1;});
    audit.reviewCountKnown = records.filter(x=>Number.isFinite(x.reviewCount)).length;
    audit.reviewCountMissing = records.filter(x=>!Number.isFinite(x.reviewCount)).map(x=>x.name);
    const payload = { ok: true, checkedAt: new Date().toISOString(), sourceStats: [{
      id: "cityheaven_shop_ranking", label: "CityHeaven・広島店舗ランキング", ok: true,
      recordCount: records.length, url: "https://www.cityheaven.net/hiroshima/shop-ranking-204976/"
    }], storeRankingSources: [{ id: "cityheaven_shop_ranking", label: "CityHeaven・広島店舗ランキング",
      url: "https://www.cityheaven.net/hiroshima/shop-ranking-204976/", ok: true,
      recordCount: records.length, diagnostics: audit, records }], records, note: "店舗順位・口コミ件数のみ。キャスト個人評価には使用しません。" };
    cachedCityHeavenStoreRanking = { cachedAtMs: Date.now(), payload };
    cityHeavenStoreRankingProgress = { active: false, percent: 100, stage: "取得・解析完了", records: records.length, updatedAt: new Date().toISOString() };
    return send(res, 200, payload, origin);
  }

  // Live multi-source cast ranking. Metrics stay source-specific and are normalized
  // only for a composite score when a cast is confirmed by at least two ranking sources.
  if (pathname === "/api/casts/multi-source-ranking" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const force = requestUrl.searchParams.get("refresh") === "1";
    // On a cold API process, hydrate the in-memory response cache from the durable D1 snapshot
    // before considering any slow upstream scrape. Keep stale-but-recent snapshots visible
    // while a single background refresh runs.
    if (!cachedMultiSourceRanking) {
      const storageUrl = process.env.CAST_STORAGE_URL;
      const storageToken = process.env.CAST_STORAGE_API_TOKEN;
      if (storageUrl && storageToken) {
        try {
          const storedResponse = await fetch(new URL("/v1/data/casts", storageUrl), {
            headers: { authorization: `Bearer ${storageToken}` },
            signal: AbortSignal.timeout(10000)
          });
          if (storedResponse.ok) {
            const stored = await storedResponse.json();
            const snapshot = stored?.value;
            const savedAt = Number(snapshot?.savedAt);
            const cacheAgeMs = Date.now() - savedAt;
            if (stored?.ok && stored?.found && Array.isArray(snapshot?.records) &&
                snapshot.records.length > 0 && Number.isFinite(savedAt) &&
                cacheAgeMs >= 0 && cacheAgeMs < 30 * 24 * 60 * 60 * 1000) {
              // Apply the identity visibility rule to durable snapshots too. Older
              // snapshots may predate the live-refresh filter; hide candidates without
              // a cast name and verified shop name without deleting source records.
              const visibleSnapshotRecords = snapshot.records.filter(record => {
                const castName = String(record?.name || "").trim();
                const storeName = String(record?.storeName || record?.store || record?.shopName || "").trim();
                return Boolean(castName && storeName) &&
                  !/^(?:不明|未確認|店舗名未確認|所属未確認)$/i.test(storeName);
              });
              console.info(JSON.stringify({ event: "shared_cast_snapshot_identity_filter",
                stored: snapshot.records.length, visible: visibleSnapshotRecords.length,
                hidden: snapshot.records.length - visibleSnapshotRecords.length }));
              const snapshotPayload = {
                ok: true,
                records: visibleSnapshotRecords,
                sourceStats: Array.isArray(snapshot.sourceStats) ? snapshot.sourceStats : [],
                checkedAt: snapshot.checkedAt || new Date(savedAt).toISOString(),
                sharedSnapshot: true
              };
              cachedMultiSourceRanking = { cachedAtMs: savedAt, payload: snapshotPayload };
              console.log(JSON.stringify({ event: "multi_source_cache_hydrated_from_shared_storage",
                recordCount: snapshot.records.length, cacheAgeMs, savedAt }));
              if (cacheAgeMs < CAST_RANKING_CACHE_TTL_MS && !force) {
                multiSourceProgress = { active: false, completed: 10, total: 10, percent: 100,
                  stage: "共有保存キャッシュを表示", updatedAt: new Date().toISOString() };
                return send(res, 200, { ...snapshotPayload, cached: true, cacheAgeMs,
                  cacheSource: "shared-d1" }, origin);
              }
              if (!force) {
                if (!multiSourceProgress.active) {
                  scheduleBackgroundRefresh("multi-source-ranking", "/api/casts/multi-source-ranking?refresh=1");
                }
                return send(res, 200, { ...snapshotPayload, cached: true, stale: true, cacheAgeMs,
                  cacheSource: "shared-d1", refreshInBackground: true }, origin);
              }
            }
          } else {
            console.log(JSON.stringify({ event: "multi_source_shared_cache_read_http_error", status: storedResponse.status }));
          }
        } catch (error) {
          console.log(JSON.stringify({ event: "multi_source_shared_cache_read_failed", error: String(error?.message || error) }));
        }
      }
    }
    if (!force && cachedMultiSourceRanking) {
      const cacheAgeMs = Date.now() - cachedMultiSourceRanking.cachedAtMs;
      if (cacheAgeMs < CAST_RANKING_CACHE_TTL_MS) {
        multiSourceProgress = { active: false, completed: 10, total: 10, percent: 100, stage: "キャッシュ済みデータを表示", updatedAt: new Date().toISOString() };
        return send(res, 200, { ...cachedMultiSourceRanking.payload, cached: true, cacheAgeMs }, origin);
      }
      if (!multiSourceProgress.active) {
        scheduleBackgroundRefresh("multi-source-ranking", "/api/casts/multi-source-ranking?refresh=1");
      }
      return send(res, 200, { ...cachedMultiSourceRanking.payload, cached: true, stale: true, cacheAgeMs,
        refreshInBackground: true }, origin);
    }
    if (multiSourceProgress.active) {
      const inFlightPayload = multiSourcePartialRanking || cachedMultiSourceRanking?.payload;
      if (inFlightPayload) {
        console.log(JSON.stringify({ event: "multi_source_refresh_already_active_served_cache",
          recordCount: Array.isArray(inFlightPayload.records) ? inFlightPayload.records.length : 0,
          forceRequested: force }));
        return send(res, 200, { ...inFlightPayload, cached: true, refreshInProgress: true }, origin);
      }
    }
    multiSourcePartialRanking = null;
    const sources = [
      { id: "delicon", label: "デリヘルリスト・直近7日人気", url: "https://delicon.jp/hiroshima-city/ranking/" },
      { id: "fuzoku_repeat", label: "風俗じゃぱん・リピート順位", url: "https://fuzoku.jp/hiroshimacoco/girllist/ranking/",
        fallbackUrls: ["https://www.fuzoku.jp/hiroshimacoco/girllist/ranking/",
          "https://r.jina.ai/https://fuzoku.jp/hiroshimacoco/girllist/ranking/"] },
      { id: "bestcast", label: "BEST CAST DATA・最高キャスト選出人数", url: "https://bestcastdata.jp/hiroshima/hiroshima-city/" },
      { id: "fuzoku_roster", label: "風俗じゃぱん・現行在籍一覧", url: "https://fuzoku.jp/hiroshimacoco/girllist/",
        fallbackUrls: ["https://www.fuzoku.jp/hiroshimacoco/girllist/",
          "https://r.jina.ai/https://fuzoku.jp/hiroshimacoco/girllist/"] },
      { id: "panecheck_reviews", label: "パネマジチェッカー・デリヘル口コミ数", url: "https://panecheck.com/ranking?area=hiroshima%2Fhiroshima&type=reviews",
        fallbackUrls: ["https://r.jina.ai/https://panecheck.com/ranking?area=hiroshima%2Fhiroshima&type=reviews", "https://panecheck.com/hiroshima/hiroshima/girls", "https://www.panecheck.com/ranking?area=hiroshima%2Fhiroshima&type=reviews"] },
      { id: "fucolle_casts", label: "フーコレ・広島デリヘル人気キャスト順位", url: "https://www.fucolle.com/32/hiroshima/type1/cpv.php", timeoutMs: 20000, fallbackUrls: ["https://r.jina.ai/https://www.fucolle.com/32/hiroshima/type1/cpv.php"] },
      { id: "cvnk_casts", label: "CVNK・広島市デリヘル口コミ件数順位", url: "https://cvnk.jp/hiroshima/hiroshima-city/delivery-health" },
      { id: "miss_heaven_2026", label: "CityHeaven公式・ミスヘブン2026広島予選（ユーザー投票）", url: "https://www.cityheaven.net/hiroshima/missheaven-winners/", fallbackUrls: ["https://r.jina.ai/https://www.cityheaven.net/hiroshima/missheaven-winners/"] },
      { id: "nsnn_deli_discovery", label: "NSNN・広島流川デリヘルの新着／在籍キャスト（発見専用）", url: "https://nsnn.jp/hiroshima-shi-deriheru/",
        fallbackUrls: ["https://r.jina.ai/https://nsnn.jp/hiroshima-shi-deriheru/"] },
      { id: "cityheaven_shop_ranking", label: "CityHeaven公式・広島店舗ページと在籍キャスト口コミ数", url: "https://www.cityheaven.net/hiroshima/shop-ranking-204976/",
        fallbackUrls: ["https://r.jina.ai/https://www.cityheaven.net/hiroshima/shop-ranking-204976/"] },
    ];
    multiSourceProgress = { active: true, completed: 0, started: 0, inFlight: 0, total: sources.length, percent: 1, stage: "9媒体の取得を開始", updatedAt: new Date().toISOString() };
    const normalizeName = value => String(value || "").normalize("NFKC")
      .replace(/\s*\(\d{1,2}\)\s*$/, "")
      // Parenthesized kana in Japanese cast names is usually a reading,
      // not part of the display name. Remove it for cross-site identity only.
      .replace(/[（(][ぁ-ゖァ-ヺー]+[）)]/g, "")
      .replace(/[☆★♡♥✦✨「」『』【】［］()（）]/g, "")
      .replace(/^(?:新人|新着|NEW)\s*/i, "")
      .replace(/(?:\s|　)*(?:\d{1,2}歳|T\d{2,3}.*|B\d{2}.*)$/i, "")
      .replace(/[\s　・～〜ー_]/g, "").toLowerCase();
    // Accept only known portrait asset locations; Fuzoku's portrait CDN uses
    // /img/shop/.../gimg/ (the "shop" segment is the owning shop, not a shop logo).
    const isVerifiedImageAsset = value => {
      try {
        const url = new URL(value);
        if (url.protocol !== "https:" || !/\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname)) return false;
        const host = url.hostname.toLowerCase();
        const path = url.pathname.toLowerCase();
        if (host === "d33zyvzp273vlc.cloudfront.net") return /\/gimg\//.test(path);
        if (host === "img.cityheaven.net" || host === "img2.cityheaven.net") return /\/img\/girls?\//.test(path);
        if (host === "www.fucolle.com") return /^\/photo\/girl\/\d+\/[^/]+\.(?:jpe?g|png|webp)$/i.test(url.pathname);
        if (host === "delicon.jp") return /^\/img\/girl\//.test(path) && !/(?:logo|icon|badge|rank|movie|banner)/i.test(path);
        return !/(?:logo|icon|badge|rank|movie|banner|shop)/i.test(path) && host !== "www.cityheaven.net";
      } catch { return false; }
    };
    let startedSources = 0;
    let completedSources = 0;
    const updateSourceProgress = (source, phase) => {
      const percent = Math.min(90, Math.max(multiSourceProgress.percent || 1,
        Math.round((completedSources + Math.min(0.75, startedSources - completedSources) * 0.35) / sources.length * 90)));
      multiSourceProgress = { ...multiSourceProgress, active: true,
        completed: completedSources, started: startedSources,
        inFlight: Math.max(0, startedSources - completedSources),
        percent, stage: source.label + "：" + phase,
        updatedAt: new Date().toISOString() };
    };
    const fetchPage = async source => {
      startedSources += 1;
      updateSourceProgress(source, "取得開始");
      const urls = [];
      try {
        const parsed = new URL(source.url);
        if (parsed.hostname === "fuzoku.jp") {
          const pathAndQuery = parsed.pathname + parsed.search;
          // Prefer the free text-reader mirror because the origin returns 403
          // to the Render runtime; retain direct hosts as fallbacks.
          urls.push("https://r.jina.ai/https://fuzoku.jp" + pathAndQuery);
          urls.push(source.url, "https://www.fuzoku.jp" + pathAndQuery);
        } else urls.push(source.url);
      } catch { urls.push(source.url); }
      urls.push(...(source.fallbackUrls || []));
      const uniqueUrls = [...new Set(urls)];
      const errors = [];
      for (const url of uniqueUrls) {
        try {
          updateSourceProgress(source, "接続中");
          const response = await fetch(url, { signal: AbortSignal.timeout(source.timeoutMs || 15000), redirect: "follow", headers: {
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "accept-language": "ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6",
            "cache-control": "no-cache",
            "referer": new URL(url).origin + "/"
          }});
          if (!response.ok) throw new Error("source_http_" + response.status);
          const body = await response.text();
          if (/Performing security verification|Just a moment\.\.\.|challenges\.cloudflare\.com/i.test(body)) {
            throw new Error("source_anti_bot_challenge");
          }
          if (body.length < 300 || body.length > 5000000) throw new Error("unexpected_html_size");
          const isJina = new URL(url).hostname === "r.jina.ai";
          // Jina can return an HTTP 200 Markdown error page when the origin
          // blocks access. Never parse that page as a valid store roster.
          if (isJina && /(?:^|\\n)\\s*(?:Title:\\s*)?403 Forbidden|Sorry, you have been blocked|You are unable to access/i.test(body)) {
            throw new Error("source_access_blocked");
          }
          const originalUrl = isJina ? url.slice("https://r.jina.ai/".length) : url;
          // Jina Reader converts bot-blocked public pages to Markdown. Convert
          // its absolute Markdown links to anchors so the existing source-specific
          // parsers can validate the same profile URLs and rank text.
          const html = isJina
            ? body.split(/\r?\n/).map(line =>
                "<p>" + line.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)(?:\s+[^)]*)?\)/g, '<a href="$2">$1</a>') + "</p>"
              ).join("\n")
            : body;
          const $ = cheerio.load(html);
          return { html, $, url: isJina ? originalUrl : (response.url || url),
            markdown: isJina ? body : null,
            title: $("title").first().text().replace(/\s+/g, " ").trim() };
        } catch (error) {
          errors.push(String(error?.message || error));
        }
      }
      throw new Error(errors.join("|") || "source_fetch_failed");
    };
    const extractLinkedImage = (anchor, baseUrl, castName) => {
      let found = null;
      anchor.find("img").each((_, element) => {
        if (found) return;
        const image = anchor.find("img").eq(_);
        const alt = (image.attr("alt") || "").replace(/^Image\s*\d*:\s*/i, "").trim();
        const srcset = image.attr("data-lazy-srcset") || image.attr("data-srcset") || image.attr("srcset") || "";
        const srcsetUrl = srcset ? srcset.split(",")[0].trim().split(/\\s+/)[0] : "";
        const raw = image.attr("data-src") || image.attr("data-lazy-src") ||
          image.attr("data-original") || image.attr("data-original-src") || srcsetUrl ||
          image.attr("src") || "";
        if (!raw || /\\.svg(?:$|[?#])|(?:^|[/_-])(?:logo|icon|badge|rank|movie)(?:[/_.-]|$)/i.test(raw)) return;
        if (alt && castName && !normalizeName(alt).includes(normalizeName(castName)) && !normalizeName(castName).includes(normalizeName(alt))) return;
        try {
          const url = new URL(raw, baseUrl);
          if (url.protocol === "https:") found = url.href;
        } catch {}
      });
      return found;
    };
    // Download pages through a bounded worker queue. Large parallel bursts trigger
    // 403/429 responses and make the whole refresh appear to fail.
    const mapWithConcurrency = async (items, limit, worker) => {
      const output = new Array(items.length);
      let nextIndex = 0;
      const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= items.length) return;
          output[index] = await worker(items[index], index);
        }
      });
      await Promise.all(workers);
      return output;
    };
    const results = await mapWithConcurrency(sources, 3, async source => {
      try {
        const page = await fetchPage(source);
        const $ = page.$;
        const bodyText = $("body").text().replace(/\s+/g, " ").trim();
        const records = [];
        let sourceFresh = true, sourceUpdatedAt = null, advertisedTotal = null, pagesChecked = null, sourceCityHeavenLinkAudit = null;
        if (source.id === "delicon") {
          $("a[href]").each((_, el) => {
            const a = $(el), raw = a.text().replace(/\s+/g, " ").trim();
            const m = raw.match(/^(\d{1,2})位\s*(.+)$/);
            if (!m) return;
            const href = a.attr("href") || "";
            // The page contains both store rankings and cast rankings. Only
            // individual cast profile URLs (/cast/NNNN/) with age and body data
            // are valid; store cards must never enter the cast candidate set.
            if (!/\/cast\/\d+\/?(?:[?#].*)?$/.test(href) ||
                !/\d{1,2}歳/.test(raw) || !/\d{3}\s*cm|B\d{2,3}\([A-Z]\)/i.test(raw)) return;
            const rest = m[2];
            const nameMatch = rest.match(/^(.+?)\s+(?:\d{1,2}歳|\d{3}cm|B\d{2,3}\()/i);
            const name = (nameMatch ? nameMatch[1] : "").trim();
            if (!name || name.length > 40) return;
            let absolute = null; try { absolute = new URL(href, source.url).href; } catch {}
            if (!absolute) return;
            // Include the anchor text itself: Delicon puts age/body details inside
            // the ranking link, while the parent often contains only layout text.
            const anchorText = a.text().replace(/\s+/g, " ").trim();
            const parentText = a.parent().text().replace(/\s+/g, " ").trim();
            const ctx = [anchorText, parentText].filter(Boolean).join(" ");
            const detailMatch = anchorText.match(/(\d{1,2}歳.*|(?:\d{3}cm\s*)?B\d{2,3}\([A-Z]\)\s*W\d{2,3}\s*H\d{2,3})/i);
            records.push({ name, rank: Number(m[1]), metric: "電話・お気に入り・口コミ・直近7日閲覧（掲載プラン加味）", href: absolute, imageUrl: extractLinkedImage(a, page.url || source.url, name), context: (detailMatch ? detailMatch[0] + " " : "") + ctx.slice(0, 220) });
          });
          const updateMatch = bodyText.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日更新/);
          if (updateMatch) {
            sourceUpdatedAt = new Date(Number(updateMatch[1]), Number(updateMatch[2]) - 1, Number(updateMatch[3])).toISOString();
            sourceFresh = Date.now() - Date.parse(sourceUpdatedAt) <= 14 * 24 * 60 * 60 * 1000;
          } else sourceFresh = false;
          const valid = /人気女性ランキング/.test(bodyText) && records.length >= 10;
          if (!valid || records.length < 20) throw new Error("delicon_cast_parser_validation_failed_" + records.length);
        } else if (source.id === "fuzoku_repeat") {
          const valid = /リピートランキング/.test(page.title + " " + bodyText);
          if (!valid) throw new Error("fuzoku_repeat_title_validation_failed");
          const fuzokuRepeatStore = (page.title.match(/[｜|]\s*([^｜|]+?)(?:（広島|のリピートランキング|$)/)?.[1] || "").trim() || null;
          const markdown = page.markdown || "";
          // Only the profile-name anchor carries an age; its sibling
          // "出勤情報を見る" anchor points to the same URL but has no age.
          $("a[href*='/hiroshimacoco/girl/']").each((_, el) => {
            const a = $(el);
            const label = a.text().replace(/\s+/g, " ").trim().replace(/^\d+†/, "");
            const ageMatch = label.match(/\((\d{1,2})\)/);
            if (!ageMatch || /出勤情報|口コミ|プロフィール/.test(label)) return;
            const anchorLabel = label.replace(/\s*\(\d{1,2}\).*$/, "").trim();
            const name = anchorLabel.replace(/[_*]/g, "")
              .replace(/[☆★♡♥✦✨「」『』【】]/g, "").trim();
            if (!name || name.length > 40) return;
            const nameAt = markdown.indexOf(anchorLabel);
            if (nameAt < 0) return;
            // The official ranking page orders the linked cast cards from 1st
            // to 10th; use their DOM order to avoid Markdown formatting quirks.
            const rank = records.length + 1;
            const after = markdown.slice(nameAt, nameAt + 360);
            const profileMatch = after.match(/T\d{2,3}\s*\/\s*B\d{2,3}\([A-Z]\)\s*\/\s*W\d{2,3}\s*\/\s*H\d{2,3}/i);
            if (!profileMatch) return;
            records.push({ name, rank, age: Number(ageMatch[1]), store: fuzokuRepeatStore,
              profile: profileMatch[0].replace(/\s+/g, ""),
              metric: "店舗公式掲載のリピートランキング",
              href: new URL(a.attr("href"), source.url).href,
              context: [label, profileMatch[0]].join(" ").slice(0, 220) });
          });
          const unique = [...new Map(records.map(record => [record.rank, record])).values()];
          records.length = 0; records.push(...unique.sort((a,b) => a.rank - b.rank).slice(0, 30));
          if (records.length < 5) throw new Error("fuzoku_repeat_parser_validation_failed_" + records.length);
          sourceFresh = null;
        } else if (source.id === "bestcast") {
          const dateMatch = bodyText.match(/ランキング取得日\s*(\d{1,2})\/(\d{1,2})/);
          if (dateMatch) {
            let year = new Date().getFullYear();
            let parsedDate = new Date(year, Number(dateMatch[1]) - 1, Number(dateMatch[2]));
            if (parsedDate.getTime() > Date.now() + 24 * 60 * 60 * 1000) parsedDate = new Date(year - 1, Number(dateMatch[1]) - 1, Number(dateMatch[2]));
            sourceUpdatedAt = parsedDate.toISOString();
            sourceFresh = Date.now() - parsedDate.getTime() <= 30 * 24 * 60 * 60 * 1000;
          } else sourceFresh = false;
          const valid = /最高キャスト/.test(page.title + " " + bodyText) && /広島市/.test(bodyText);
          if (!valid) throw new Error("bestcast_title_validation_failed");
          $("a[href*='cityheaven.net']").each((_, el) => {
            const a = $(el), href = a.attr("href") || "";
            if (!/girlid-\d+/.test(href)) return;
            let node = a, context = "";
            for (let depth = 0; depth < 7 && node.length; depth++, node = node.parent()) {
              const t = node.text().replace(/\s+/g, " ").trim();
              if (t.length > 20 && t.length < 700 && /最高キャスト/.test(t)) { context = t; break; }
            }
            if (!context) return;
            const rankPrefix = context.match(/(?:^|\s)\d+\.\s*(\d+)位\s*/);
            let rest = rankPrefix ? context.slice(context.indexOf(rankPrefix[0]) + rankPrefix[0].length) : context;
            rest = rest.replace(/♡\s*最高キャスト.*$/,"").replace(/\s*広島市.*$/,"").trim();
            const parts = rest.split(/\s+/).filter(Boolean);
            const name = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
            const countMatch = context.match(/最高キャスト\s*([0-9,]+)\s*人/);
            if (!name || name.length > 40) return;
            let absolute = null; try { absolute = new URL(href, source.url).href; } catch {}
            records.push({ name, rank: rankPrefix ? Number(rankPrefix[1]) : records.length + 1,
              metric: "最高キャスト選出人数", count: countMatch ? Number(countMatch[1].replace(/,/g, "")) : null,
              href: absolute, context: context.slice(0, 260) });
          });
          const unique = [...new Map(records.map(x => [x.href, x])).values()];
          records.length = 0; records.push(...unique.slice(0, 100));
          if (records.length < 5) throw new Error("bestcast_parser_validation_failed");
        } else if (source.id === "panecheck_reviews") {
          console.log(JSON.stringify({ event: "panecheck_page_audit", url: page.url, title: page.title, bodyPreview: bodyText.slice(0, 1400) }));
          const reviewMarkerCount = (bodyText.match(/口コミ\s*[0-9,]+\s*件/g) || []).length;
          const pageHost = (() => { try { return new URL(page.url).hostname.replace(/^www\./, ""); } catch { return ""; } })();
          const valid = (/ランキング/.test(page.title + " " + bodyText) && /口コミ数/.test(bodyText)) ||
            (/\/(?:hiroshima\/hiroshima)\/girls\/?$/.test(page.url) && /広島市/.test(bodyText)) ||
            (pageHost === "panecheck.com" && /広島/.test(bodyText) && reviewMarkerCount >= 3);
          if (!valid) throw new Error("panecheck_reviews_title_validation_failed_host_" + pageHost + "_reviews_" + reviewMarkerCount);
          const byHref = new Map();
          $("a[href]").each((_, el) => {
            const a = $(el), name = a.text().replace(/\s+/g, " ").trim();
            if (!name || name.length > 40 || /口コミ|プロフィール|詳細|お気に入り/.test(name)) return;
            let node = a, context = "";
            for (let depth = 0; depth < 9 && node.length; depth++, node = node.parent()) {
              const t = node.text().replace(/\s+/g, " ").trim();
              if (t.length >= name.length && t.length < 700 && /デリヘル/.test(t) && /口コミ\s*[0-9,]+件/.test(t)) {
                context = t; break;
              }
            }
            if (!context) return;
            if (/\/girls\/?$/.test(page.url) && !/デリヘル/.test(context)) return;
            const reviewMatch = context.match(/口コミ\s*([0-9,]+)\s*件/);
            if (!reviewMatch) return;
            const href = a.attr("href") || "";
            let absolute = null; try { absolute = new URL(href, page.url).href; } catch {}
            if (!absolute || byHref.has(absolute)) return;
            const ageMatch = context.match(/\((\d{1,2})歳\)/);
            const bodyMatch = context.match(/B\d{2,3}\([A-Z]\)(?:\s*W\d{2,3})?(?:\s*H\d{2,3})?/i);
            byHref.set(absolute, { name, href: absolute, rank: 0, count: Number(reviewMatch[1].replace(/,/g, "")),
              age: ageMatch ? Number(ageMatch[1]) : null, profile: bodyMatch ? bodyMatch[0] : null,
              metric: "利用者口コミ件数（デリヘル掲載のみ）", context: context.slice(0, 260) });
          });
          records.push(...[...byHref.values()].sort((a,b) => b.count - a.count).slice(0, 50));
          records.forEach((record, index) => { record.rank = index + 1; });
          if (records.length < 3) throw new Error("panecheck_reviews_parser_validation_failed_" + records.length);
          sourceFresh = null;
        } else if (source.id === "fucolle_casts") {
          const fucollePages = [page];
          for (let pageNo = 2; pageNo <= 5; pageNo++) {
            const url = source.url + "?page=" + pageNo;
            const nextPage = await fetchPage({ ...source, url, fallbackUrls: ["https://r.jina.ai/" + url] });
            const nextText = nextPage.$("body").text().replace(/\s+/g, " ").trim();
            if (!/広島のデリヘル/.test(nextPage.title + " " + nextText) ||
                !/人気ランキング/.test(nextPage.title + " " + nextText)) {
              throw new Error("fucolle_page_validation_failed_" + pageNo);
            }
            fucollePages.push(nextPage);
          }
          pagesChecked = fucollePages.length;
          for (const rankingPage of fucollePages) {
            const rankingText = rankingPage.$("body").text().replace(/\s+/g, " ").trim();
            const valid = /広島のデリヘル/.test(rankingPage.title + " " + rankingText) &&
              /人気ランキング/.test(rankingPage.title + " " + rankingText);
            if (!valid) throw new Error("fucolle_deli_ranking_validation_failed");
            rankingPage.$("a[href*='/girl']").each((_, el) => {
              const a = rankingPage.$(el);
              const hrefRaw = a.attr("href") || "";
              if (!/\/shop\/shop\d+\/girl\d+\//.test(hrefRaw)) return;
              let href = null;
              try { href = new URL(hrefRaw, rankingPage.url).href; } catch {}
              if (!href) return;
              const anchorText = a.text().replace(/\s+/g, " ").trim();
              let context = anchorText;
              let node = a;
              for (let depth = 0; depth < 7 && node.length; depth++, node = node.parent()) {
                const candidate = node.text().replace(/\s+/g, " ").trim();
                if (/第\d{1,2}位/.test(candidate) && /(?:\d{1,2}歳|T\.)/.test(candidate) && candidate.length < 500) {
                  context = candidate; break;
                }
              }
              const rankMatch = context.match(/第(\d{1,2})位/);
              const ageMatch = context.match(/(?:^|\s)(\d{1,2})歳/);
              const bodyMatch = context.match(/T\.\d{2,3}\s*B\.\d{2,3}\([A-Z]\)\s*W\.\d{2,3}\s*H\.\d{2,3}/i);
              let name = anchorText.replace(/^第\d{1,2}位\s*/, "").replace(/\s+(?:\d{1,2}歳|T\.).*$/i, "").trim();
              if (!name) {
                const nameMatch = context.match(/第\d{1,2}位\s*(.+?)\s+(?:\d{1,2}歳|T\.)/);
                name = nameMatch ? nameMatch[1].trim() : "";
              }
              name = name.split(/[〜～~]/)[0].replace(/[☆★♡♥✦✨「」『』【】]/g, "").trim();
              if (!rankMatch || !name || name.length > 40) return;
              records.push({ name, rank: Number(rankMatch[1]),
                metric: "フーコレ広島デリヘル人気ランキング", href, imageUrl: extractLinkedImage(a, rankingPage.url || source.url, name),
                age: ageMatch ? Number(ageMatch[1]) : null,
                profile: bodyMatch ? bodyMatch[0] : null, context: context.slice(0, 280) });
            });
          }
          const unique = [...new Map(records.map(record => [record.href, record])).values()];
          records.length = 0; records.push(...unique.slice(0, 150));
          if (records.length < 50) throw new Error("fucolle_cast_parser_validation_failed_" + records.length);
          sourceFresh = null;
        } else if (source.id === "cvnk_casts") {
          // CVNK's area page is Deli-only. Use only the measurable review count
          // as a low-weight within-source percentile; editorial recommendations are ignored.
          const seen = new Set();
          $("a[href*='girlid-']").each((_, el) => {
            const a = $(el);
            let absolute;
            try { absolute = new URL(a.attr("href") || "", source.url); } catch { return; }
            if (absolute.protocol !== "https:" || !/cityheaven\.net$/.test(absolute.hostname) ||
                !/girlid-\d+/.test(absolute.pathname) || seen.has(absolute.href)) return;
            let node = a, context = "";
            for (let depth = 0; depth < 8 && node.length; depth++, node = node.parent()) {
              const candidate = node.text().replace(/\s+/g, " ").trim();
              if (candidate.length >= 10 && candidate.length <= 1200 &&
                  /デリヘル/.test(candidate) && /口コミ\s*[:：]?\s*[0-9,]+件/.test(candidate)) {
                context = candidate; break;
              }
            }
            if (!context) return;
            const rawName = a.text().replace(/\s+/g, " ").trim();
            let undecorated = rawName;
            // CVNK wraps some names with long-vowel marks, but a final ー can
            // also be part of the real name (e.g. ブルマー). Strip paired wrappers only.
            if (/^[ー―—–-].+[ー―—–-]$/.test(undecorated)) {
              undecorated = undecorated.slice(1, -1);
            } else {
              undecorated = undecorated.replace(/^[―—–-]+|[―—–-]+$/g, "");
            }
            const name = undecorated.split(/[〜～~]/)[0].trim()
              .replace(/(?:Platinum|Master)$/i, "").trim();
            if (!name || name.length > 40 || /口コミ|プロフィール|詳細/.test(name)) return;
            const ageMatch = context.match(/(?:^|\s)(\d{1,2})歳/);
            const bodyMatch = context.match(/T\d{2,3}\s*[･・/]\s*\d{2,3}\([A-Z]\)[･・/]\s*\d{2,3}[･・/]\s*\d{2,3}/i);
            const reviewMatch = context.match(/口コミ\s*[:：]?\s*([0-9,]+)件/);
            // CVNK cards link the cast to an official CityHeaven shop page.
            // Read that shop link from the same card instead of guessing from area text.
            let store = null;
            let storeHref = null;
            let cardNode = a;
            for (let depth = 0; depth < 8 && cardNode.length && !store; depth++, cardNode = cardNode.parent()) {
              cardNode.find("a[href]").each((_, shopElement) => {
                if (store) return;
                const shopAnchor = cardNode.find("a[href]").eq(_);
                const rawShopHref = shopAnchor.attr("href") || "";
                let shopUrl;
                try { shopUrl = new URL(rawShopHref, page.url || source.url); } catch { return; }
                const shopPathParts = shopUrl.pathname.split("/").filter(Boolean);
                if (!/^(?:www\.)?cityheaven\.net$/i.test(shopUrl.hostname) ||
                    shopPathParts.length !== 4 || shopPathParts[0].toLowerCase() !== "hiroshima" ||
                    !/^A\d+$/i.test(shopPathParts[1]) || !/^A\d+$/i.test(shopPathParts[2])) return;
                const label = shopAnchor.text().replace(/\s+/g, " ").trim();
                const cleaned = String(label || "").normalize("NFKC")
                  .replace(/^【[^】]*(?:デリヘル|メンズエステ|エステ|ソープ|ヘルス)[^】]*】\\s*/, "").trim();
                const genericStore = /^(?:中区デリヘル|広島デリヘル|デリヘル|メンズエステ|ソープランド|広島で評判のお店はココです)$/
                  .test(cleaned.replace(/[\\s　!！。、・]/g, "").toLowerCase());
                if (cleaned && !genericStore && cleaned.length <= 100 && context.includes(label)) {
                  store = cleaned;
                  storeHref = shopUrl.href;
                }
              });
            }
            seen.add(absolute.href);
            records.push({ name, href: absolute.href, store, storeHref, rank: null, imageUrl: extractLinkedImage(a, page.url || source.url, name),
              age: ageMatch ? Number(ageMatch[1]) : null,
              profile: bodyMatch ? bodyMatch[0] : null,
              reviewCount: reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null,
              metric: "CVNK掲載口コミ件数の媒体内順位（参考指標）",
              context: context.slice(0, 300) });
          });
          if (records.length < 3) throw new Error("cvnk_cast_parser_validation_failed_" + records.length);
          records.sort((a, b) => (b.reviewCount || 0) - (a.reviewCount || 0));
          records.forEach((record, index) => { record.rank = index + 1; });
          sourceFresh = null;
        } else if (source.id === "miss_heaven_2026") {
          // Official Hiroshima-area Miss Heaven 2026 user-vote results.
          // The page is region-specific; the category 1 section is Deli.
          const officialText = page.title + " " + bodyText;
          if (!/ミスヘブン/.test(officialText) || !/広島/.test(officialText)) {
            throw new Error("miss_heaven_official_hiroshima_page_validation_failed");
          }
          const deliSection = $(".area_ranking_box.cat9").filter((_, section) =>
            /デリヘル部門/.test($(section).find(".area_title").text())).first();
          if (!deliSection.length) throw new Error("miss_heaven_official_deli_section_missing");
          const deliRows = [];
          deliSection.find("li.box").each((index, li) => {
            const item = $(li);
            const a = item.find("a.clearfix").first();
            if (!a.length) return;
            const name = a.find("li.name").first().text().replace(/\s+/g, " ").trim();
            const store = a.find("ul.text li").map((_, cell) =>
              $(cell).text().replace(/\s+/g, " ").trim()).get()
              .filter(value => value && value !== name).join(" ").trim();
            const className = String(item.attr("class") || "");
            const rankMatch = className.match(/(?:^|\s)rank(\d+)(?:\s|$)/);
            const iconRank = (a.find("p.icon img").attr("src") || "").match(/\/(\d{2})_final\.png$/);
            const rank = rankMatch ? Number(rankMatch[1]) : iconRank ? Number(iconRank[1]) : index + 1;
            let href = null;
            try { href = new URL(a.attr("href"), page.url).href; } catch {}
            if (!name || !store || !href || !Number.isInteger(rank)) return;
            deliRows.push({ name, store, href, rank });
          });
          if (deliRows.length < 3) {
            throw new Error("miss_heaven_official_hiroshima_deli_rows_validation_failed_" + deliRows.length);
          }
          for (const row of deliRows) {
            records.push({ name: row.name, rank: row.rank, scorePopulation: deliRows.length,
              href: row.href, imageUrl: (() => {
                // Accept a result-card portrait only when its CityHeaven filename ID
                // exactly matches the linked girl profile ID.
                const profileId = String(row.href || "").match(/(?:girlid-|[?&]girlid=)(\d+)/i)?.[1] || null;
                if (profileId) {
                  const card = deliSection.find("li.box").filter((_, el) => {
                    try { return new URL($(el).find("a.clearfix").first().attr("href"), page.url).href === row.href; }
                    catch { return false; }
                  }).first();
                  const candidates = [];
                  card.find("img,source").each((_, el) => {
                    const node = $(el);
                    for (const attr of ["src", "data-src", "data-lazy-src", "data-original",
                      "data-original-src", "srcset", "data-srcset"]) {
                      const raw = String(node.attr(attr) || "").trim();
                      if (!raw) continue;
                      const values = attr.includes("srcset")
                        ? raw.split(",").map(part => part.trim().split(/\s+/)[0]) : [raw];
                      for (const value of values) {
                        try {
                          const candidate = new URL(value, page.url);
                          const filenameId = (candidate.pathname.split("/").pop() || "")
                            .match(/^gr(?:dr|pe|pb)0*(\d+)/i)?.[1] || null;
                          if (isVerifiedImageAsset(candidate.href) &&
                              /^(?:img|img2)\.cityheaven\.net$/i.test(candidate.hostname) &&
                              /\/img\/girls?\//i.test(candidate.pathname) &&
                              filenameId === profileId) candidates.push(candidate.href);
                        } catch {}
                      }
                    }
                  });
                  const unique = [...new Set(candidates)];
                  if (unique.length === 1) return unique[0];
                }
                const anchor = deliSection.find("a.clearfix").filter((_, el) => {
                  try { return new URL($(el).attr("href"), page.url).href === row.href; }
                  catch { return false; }
                }).first();
                return extractLinkedImage(anchor, page.url || source.url, row.name);
              })(), age: null, profile: null, store: row.store,
              metric: "CityHeaven公式・ミスヘブン2026広島予選デリヘル部門（ユーザー投票順位）",
              context: row.name + " " + row.store + " 2026年 ミスヘブン2026 広島予選 デリヘル部門 " + row.rank + "位" });
          }
          sourceFresh = null;
          sourceUpdatedAt = null;
        } else if (source.id === "cityheaven_shop_ranking") {
          // The TOP20 page renders shop cards, not explicit "1位" text.
          // Extract the ordered shop-card links; keep this store-level signal
          // separate from all cast scoring and identity matching.
          const validPage = /【広島】デリヘルTOP20|デリヘルTOP20|シティヘブン/.test(page.title + " " + bodyText);
          if (!validPage) throw new Error("cityheaven_shop_ranking_page_validation_failed");
          const seenShops = new Set();
          const cityheavenLinkAudit = { hiroshimaPathLinks: 0, acceptedShopLinks: 0, uniqueShopLinks: [], missingNameSamples: [], rejectedPathSamples: [] };
          $("a[href]").each((_, el) => {
            const a = $(el);
            const raw = a.attr("href") || "";
            let absolute;
            try { absolute = new URL(raw, page.url); } catch { return; }
            if (!/^(?:www\.)?cityheaven\.net$/i.test(absolute.hostname)) return;
            if (/^\/hiroshima\//i.test(absolute.pathname)) cityheavenLinkAudit.hiroshimaPathLinks++;
            // Accept encoded/non-ASCII slugs too; audit links outside the shop-card shape.
            const match = absolute.pathname.match(/^\/hiroshima\/(A\d+)\/(A\d+)\/([^/?#]+)\/?$/i);
            if (!match || /^(?:shop-list|ranking|sitemap)$/i.test(match[3])) {
              if (/^\/hiroshima\//i.test(absolute.pathname) && cityheavenLinkAudit.rejectedPathSamples.length < 30) {
                cityheavenLinkAudit.rejectedPathSamples.push({ path: absolute.pathname, label: a.text().replace(/\s+/g, " ").trim().slice(0, 100) });
              }
              return;
            }
            cityheavenLinkAudit.acceptedShopLinks++;
            const key = absolute.origin + absolute.pathname.replace(/\/+$/, "");
            if (seenShops.has(key)) return;
            seenShops.add(key);
            const linkLabel = a.text().replace(/\s+/g, " ").trim();
            cityheavenLinkAudit.uniqueShopLinks.push({ path: absolute.pathname, label: linkLabel.slice(0, 120) });
            let node = a;
            let cardText = a.text().replace(/\s+/g, " ").trim();
            let cardName = a.attr("title") || a.find("img").first().attr("alt") || "";
            for (let depth = 0; depth < 7 && node.length; depth++, node = node.parent()) {
              const text = node.text().replace(/\s+/g, " ").trim();
              if (text.length > cardText.length && text.length < 1800) cardText = text;
              if (!cardName) {
                const heading = node.find("h1,h2,h3,h4,[class*='shopName'],[class*='shop-name']").first().text().replace(/\s+/g, " ").trim();
                if (heading && heading.length <= 100) cardName = heading;
              }
            }
            const name = String(cardName || a.text().replace(/\s+/g, " ").trim() || match[3]).trim();
            if (!name || name.length > 120) {
              if (cityheavenLinkAudit.missingNameSamples.length < 30) cityheavenLinkAudit.missingNameSamples.push({ path: absolute.pathname, label: linkLabel.slice(0, 120), cardText: cardText.slice(0, 240) });
              return;
            }
            const reviewMatch = cardText.match(/口コミ\s*[:：]?\s*([\d,]+)\s*件/);
            records.push({ name, rank: records.length + 1, href: absolute.href,
              reviewCount: reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null,
              metric: "CityHeaven広島デリヘルTOP20掲載順（店舗単位・キャスト得点には不使用）",
              context: cardText.slice(0, 700) });
          });
          if (records.length < 3) throw new Error("cityheaven_shop_ranking_cards_validation_failed_" + records.length);
          // Visit each ranked Hiroshima shop's public page and collect only linked
          // CityHeaven cast profiles. These records are discovery/store-affiliation
          // evidence only and are never used as cast popularity scores.
          const storeRosterRecords = [];
          const storeRosterAudit = [];
          // Fetch five shops per batch; log each batch so upstream stalls are visible.
          // Each shop is isolated: a slow shop must not discard successful roster results.
          for (let offset = 0; offset < records.length; offset += 2) {
            // A blocked shop page must not suppress checks for the other shops.
            // Each shop is isolated and the Jina fallback is attempted by fetchPage.
            if (offset > 0) await new Promise(resolve => setTimeout(resolve, 1500));
            const batch = records.slice(offset, offset + 2);
            console.info(JSON.stringify({ event: "cityheaven_shop_roster_batch_started",
              batch: Math.floor(offset / 2) + 1, batchCount: Math.ceil(records.length / 2),
              completedBefore: offset, shopCount: batch.length,
              shops: batch.map(shop => shop.name) }));
            const batchStartedAt = Date.now();
            const batches = await Promise.all(batch.map(async shop => {
              try {
                const shopPage = await fetchPage({ id: "cityheaven_shop_roster",
                  label: "CityHeaven店舗在籍一覧", url: shop.href, timeoutMs: 12000,
                  fallbackUrls: ["https://r.jina.ai/" + shop.href] });
                const $shop = shopPage.$;
                const shopBodyText = $shop("body").text().replace(/\s+/g, " ").trim();
                const shopAnchorSamples = $shop("a[href]").toArray().slice(0, 12).map(element => ({
                  text: $shop(element).text().replace(/\s+/g, " ").trim().slice(0, 70),
                  href: String($shop(element).attr("href") || "").slice(0, 240)
                }));
                const girlidHrefSamples = $shop('a[href*="girlid-"]').toArray().slice(0, 8).map(element =>
                  String($shop(element).attr("href") || "").slice(0, 240));
                const shopFetchDiagnostics = {
                  sourceUrl: shopPage.url || shop.href,
                  htmlBytes: Buffer.byteLength(shopPage.html || ""),
                  bodyTextLength: shopBodyText.length,
                  anchorCount: $shop("a[href]").length,
                  girlidAnchorCount: $shop('a[href*="girlid-"]').length,
                  bodyTextSample: shopBodyText.slice(0, 360),
                  anchorSamples: shopAnchorSamples,
                  girlidHrefSamples
                };
                const found = [];
                $shop("a[href]").each((_, element) => {
                  const a = $shop(element), rawHref = a.attr("href") || "";
                  let profileUrl;
                  try { profileUrl = new URL(rawHref, shopPage.url || shop.href); } catch { return; }
                  if (!/^(?:www\.)?cityheaven\.net$/i.test(profileUrl.hostname) ||
                      !/girlid-\d+/i.test(profileUrl.pathname) ||
                      !profileUrl.pathname.startsWith(new URL(shop.href).pathname.replace(/\/+$/, "") + "/")) return;
                  const image = a.find("img").first();
                  let context = "";
                  let profileCardNode = a;
                  let node = a;
                  for (let depth = 0; depth < 7 && node.length; depth++, node = node.parent()) {
                    const candidate = node.text().replace(/\s+/g, " ").trim();
                    if (candidate.length < 1400 && /\d{1,2}歳/.test(candidate) &&
                        /T\d{2,3}/i.test(candidate) && (!context || candidate.length < context.length)) {
                      context = candidate;
                      profileCardNode = node;
                    }
                  }
                  if (!context) context = a.parent().parent().text().replace(/\s+/g, " ").trim();
                  const label = (a.text() || image.attr("alt") || a.attr("title") || "")
                    .replace(/^Image\s*\d*:\s*/i, "").replace(/\s+/g, " ").trim();
                  // Require actual profile-card text with age and measurements;
                  // navigation labels and image alt text are never cast names.
                  if (!/\d{1,2}歳/.test(context) || !/T\d{2,3}/i.test(context)) return;
                  const agePosition = context.search(/\d{1,2}歳/);
                  let beforeAge = context.slice(0, agePosition)
                    .replace(/^.*?\d{1,2}:\d{2}\s*[〜～~–—-]\s*\d{1,2}:\d{2}\s*/, "")
                    .replace(/^(?:(?:店長オススメ|情報|新人|新着|本日出勤)\s*)+/, "")
                    .replace(/[（(]+$/, "").trim();
                  beforeAge = beforeAge.split(/[★☆⭐◆◇]/)[0].trim();
                  let name = beforeAge.split(/\s+/)[0] || "";
                  name = name.replace(/^[ー―—–-]+|[ー―—–-]+$/g, "").trim();
                  if (!name || /^(?:店長オススメ|情報|動画|写メ日記|出勤情報)$/.test(name) ||
                      /^\d+$/.test(name) || name.length > 24 ||
                      /^\d{1,2}[\/／月]\d{1,2}日?(?:入店|デビュー|出勤)?$/.test(name) ||
                      /(?:入店|デビュー|出勤日)$/.test(name) ||
                      /プロフィール|詳細|口コミ|ランキング|出勤情報|予約|^\d{1,2}:\d{2}/.test(name)) return;
                  // CityHeaven lazy-loads portraits through several attributes and may
                  // place more than one image inside a profile link. Inspect every
                  // candidate and retain only the site's known portrait CDN assets.
                  const imageCandidates = [];
                  // The portrait can sit beside the girlid link in a wrapper
                  // above the text-only profile node. Expand only as far as the
                  // nearest ancestor that actually contains an image.
                  let imageSearchNode = profileCardNode;
                  for (let depth = 0; depth < 4 && imageSearchNode.length &&
                       imageSearchNode.find("img,source").length === 0; depth++) {
                    imageSearchNode = imageSearchNode.parent();
                  }
                  imageSearchNode.find("img,source").each((_, imageEl) => {
                    const img = $shop(imageEl);
                    for (const attr of ["data-src", "data-lazy-src", "data-original",
                      "data-original-src", "data-image", "src", "data-srcset", "srcset"]) {
                      const rawValue = String(img.attr(attr) || "").trim();
                      if (!rawValue) continue;
                      const entries = attr.includes("srcset")
                        ? rawValue.split(",").map(part => part.trim().split(/\s+/)[0])
                        : [rawValue];
                      for (const entry of entries) {
                        try {
                          const parsed = new URL(entry, shopPage.url || shop.href);
                          if (isVerifiedImageAsset(parsed.href) &&
                              /^(?:img|img2)\.cityheaven\.net$/i.test(parsed.hostname) &&
                              /\/img\/girls?\//i.test(parsed.pathname)) imageCandidates.push(parsed.href);
                        } catch {}
                      }
                    }
                  });
                  const imageDebug = [];
                  imageSearchNode.find("img,source").each((_, debugEl) => {
                    const imageNode = $shop(debugEl);
                    const debugAttrs = { ...(debugEl.attribs || {}) };
                    for (const key of Object.keys(debugAttrs)) debugAttrs[key] = String(debugAttrs[key]).slice(0, 500);
                    if (imageDebug.length < 8) imageDebug.push({
                      tag: debugEl.tagName, attrs: debugAttrs,
                      parentHtml: String(imageNode.parent().html() || "").slice(0, 1800),
                      grandparentClass: String(imageNode.parent().parent().attr("class") || "").slice(0, 180)
                    });
                  });
                  if (found.filter(x => x.__photoDebug).length < 8) {
                    const nodeInfo = node => node && node.length ? {
                      tag: node.get(0)?.tagName || null,
                      className: String(node.attr("class") || "").slice(0, 180),
                      imageCount: node.find("img,source").length
                    } : null;
                    found.push({ __photoDebug: true, name, context: context.slice(0, 180),
                      profileNode: nodeInfo(profileCardNode), imageNode: nodeInfo(imageSearchNode), imageDebug });
                  }
                  const imageUrl = [...new Set(imageCandidates)][0] || null;
                  const officialReviewMatch = context.match(/口コミ(?:数|件数)?\s*[:：]?\s*([0-9,]+)\s*件/);
                  found.push({ name, store: shop.name, href: profileUrl.href, imageUrl,
                    reviewCount: officialReviewMatch ? Number(officialReviewMatch[1].replace(/,/g, "")) : null,
                    rank: null, metric: "CityHeaven店舗公式プロフィールのキャスト別口コミ件数",
                    context: context.slice(0, 500) });
                });
                const photoDebug = found.filter(x => x.__photoDebug).slice(0, 8);
                const records = found.filter(x => !x.__photoDebug);
                return { shop: shop.name, ok: records.length > 0,
                  title: shopPage.title, count: records.length,
                  error: records.length ? null : "no_verified_profile_links",
                  ...shopFetchDiagnostics,
                  profileLinks: records.slice(0, 4).map(x => ({ name: x.name, href: x.href })),
                  photoDebug, records };
              } catch (error) {
                const reason = String(error?.message || error);
                return { shop: shop.name, ok: false, error: reason.slice(0, 160), count: 0, records: [] };
              }
            }));
            for (const result of batches) {
              storeRosterAudit.push({ shop: result.shop, ok: result.ok, title: result.title || null,
                count: result.count, error: result.error || null,
                sourceUrl: result.sourceUrl || null, htmlBytes: result.htmlBytes ?? null,
                bodyTextLength: result.bodyTextLength ?? null, anchorCount: result.anchorCount ?? null,
                girlidAnchorCount: result.girlidAnchorCount ?? null,
                bodyTextSample: result.bodyTextSample || null,
                anchorSamples: result.anchorSamples || [], girlidHrefSamples: result.girlidHrefSamples || [],
                profileLinks: result.profileLinks || [], photoDebug: result.photoDebug || [] });
              storeRosterRecords.push(...result.records);
            }
            console.info(JSON.stringify({ event: "cityheaven_shop_roster_batch_finished",
              batch: Math.floor(offset / 2) + 1, completedShops: Math.min(offset + batch.length, records.length),
              totalShops: records.length, successfulShops: batches.filter(row => row.ok).length,
              failedShops: batches.filter(row => !row.ok).map(row => ({ shop: row.shop, error: row.error || null })),
              profileCount: storeRosterRecords.length, elapsedMs: Date.now() - batchStartedAt }));
          }
          const uniqueStoreRoster = [...new Map(storeRosterRecords.map(record => [record.href, record])).values()];
          // Review counts are collected for the full roster first. Individual profile
          // pages are fetched only for each store's verified top three, avoiding
          // hundreds of redundant profile requests on every ranking refresh.
          const cityHeavenPhotoMatches = [];
          // Retry official review totals independently from profile-photo retrieval.
          // A slow/blocked portrait page must not prevent a cast's review count from being checked.
          const reviewRetryTargets = []; // Official review totals are checked by the dedicated endpoint after the full roster snapshot is saved.
          console.info(JSON.stringify({ event: "cityheaven_review_retry_started",
            rosterCount: uniqueStoreRoster.length, retryTargets: reviewRetryTargets.length,
            stores: [...new Set(reviewRetryTargets.map(record => record.store))].length }));
          // Review-page access is independent of shop-roster access. A blocked roster page
          // must never suppress direct checks of known individual cast review pages.
          const reviewRetryRows = await mapWithConcurrency(
            reviewRetryTargets,
            2,
            async record => {
              await new Promise(resolve => setTimeout(resolve, 500));
              const profileUrl = new URL(record.href);
              const girlId = profileUrl.pathname.match(/girlid-(\d+)/i)?.[1];
              if (!girlId) return { record, ok: false, reason: "profile_id_missing" };
              profileUrl.pathname = profileUrl.pathname.replace(/girlid-\d+\/?$/i, "reviews/");
              profileUrl.search = "";
              profileUrl.searchParams.set("girlid", girlId);
              for (let attempt = 0; attempt < 2; attempt++) {
                try {
                  const reviewPage = await fetchPage({ id: "cityheaven_cast_review_total_retry",
                    label: "CityHeaven公式キャスト別口コミ件数再確認", url: profileUrl.href, timeoutMs: 15000,
                    // CityHeaven may block the Render origin after repeated profile reads.
                    // Retry the same official review URL through Jina Reader before marking it unverified.
                    fallbackUrls: ["https://r.jina.ai/" + profileUrl.href] });
                  const reviewText = reviewPage.$("body").text().replace(/\s+/g, " ").trim();
                  const patterns = [
                    /口コミの信頼性向上への取り組みについて\s*([0-9,]+)\s*件/,
                    /口コミ(?:総数|件数|数)?\s*[:：]?\s*([0-9,]+)\s*件/,
                    /([0-9,]+)\s*件(?:の)?口コミ/
                  ];
                  let count = null;
                  for (const pattern of patterns) {
                    const match = reviewText.match(pattern);
                    if (match) { count = Number(match[1].replace(/,/g, "")); break; }
                  }
                  if (count !== null && Number.isFinite(count)) {
                    record.reviewCount = count;
                    record.reviewCountHref = profileUrl.href;
                  }
                  return { record, ok: count !== null, count };
                } catch (error) {
                  const reason = String(error?.message || error);
                  if (/source_http_(?:403|429)|source_access_blocked|source_anti_bot_challenge/i.test(reason)) {
                    return { record, ok: false, reason: reason.slice(0, 140) };
                  }
                  if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1800));
                  else return { record, ok: false, reason: reason.slice(0, 140) };
                }
              }
              return { record, ok: false, reason: "review_retry_exhausted" };
            }
          );
          console.info(JSON.stringify({ event: "cityheaven_cast_review_count_retry_audit",
            attempted: reviewRetryRows.length,
            recovered: reviewRetryRows.filter(row => row.ok).length,
            failed: reviewRetryRows.filter(row => !row.ok).length,
            samples: reviewRetryRows.filter(row => row.ok).slice(0, 20).map(row => ({
              name: row.record.name, store: row.record.store, reviewCount: row.count
            }))
          }));

          // Emit the review totals after individual profile/review pages have
          // been fetched. The earlier roster-discovery event is intentionally
          // emitted before this enrichment and therefore cannot report final totals.
          const cityHeavenFinalReviewRows = uniqueStoreRoster
            .filter(record => record.reviewCount !== null && record.reviewCount !== undefined &&
              record.reviewCount !== "" && Number.isFinite(Number(record.reviewCount)))
            .sort((a, b) => Number(b.reviewCount) - Number(a.reviewCount));
          console.info(JSON.stringify({ event: "cityheaven_cast_review_count_audit",
            profileCount: uniqueStoreRoster.length,
            reviewCountRecordCount: cityHeavenFinalReviewRows.length,
            reviewCountStoreCount: new Set(cityHeavenFinalReviewRows.map(record => record.store)).size,
            reviewCountSamples: cityHeavenFinalReviewRows.slice(0, 30).map(record => ({
              name: record.name, store: record.store, reviewCount: Number(record.reviewCount),
              reviewPageVerified: Boolean(record.reviewCountHref),
              profile: record.href
            })),
            missingReviewCountSamples: uniqueStoreRoster.filter(record =>
              record.reviewCount === null || record.reviewCount === undefined || record.reviewCount === "")
              .slice(0, 12).map(record => ({ name: record.name, store: record.store, profile: record.href }))
          }));
          // After official review totals have been checked, fetch photos only
          // for the three highest-count casts in each store. Never rank by photos,
          // roster order, or an unverified/missing review total.
          const topThreePhotoTargets = [];
          const reviewEligibleByStore = new Map();
          for (const record of uniqueStoreRoster) {
            if (record.reviewCount === null || record.reviewCount === undefined ||
                record.reviewCount === "" || !Number.isFinite(Number(record.reviewCount))) continue;
            const key = String(record.store || "").normalize("NFKC").trim();
            if (!reviewEligibleByStore.has(key)) reviewEligibleByStore.set(key, []);
            reviewEligibleByStore.get(key).push(record);
          }
          for (const rows of reviewEligibleByStore.values()) {
            rows.sort((a, b) => Number(b.reviewCount) - Number(a.reviewCount));
            topThreePhotoTargets.push(...rows.slice(0, 3));
          }
          // NATURAL「みずき♡」は口コミ件数の有無にかかわらず、本人確認済みCityHeaven girlidで公式プロフィール写真を取得する。
          // 写メ日記や別キャストの画像は使わず、公式個人プロフィールURLから同一girlidのCDN画像だけを採用。
          const mizukiNaturalProfile = uniqueStoreRoster.find(record =>
            String(record.href || "").match(/girlid-(\d+)/i)?.[1] === "64650973" &&
            /natural/i.test(String(record.store || "")) &&
            String(record.name || "").normalize("NFKC").replace(/[♡♥\s　・]/g, "") === "みずき"
          );
          if (mizukiNaturalProfile &&
              !topThreePhotoTargets.some(record => String(record.href || "").includes("girlid-64650973"))) {
            topThreePhotoTargets.push(mizukiNaturalProfile);
          }
          console.info(JSON.stringify({ event: "cityheaven_mizuki_profile_photo_target",
            found: Boolean(mizukiNaturalProfile),
            profile: mizukiNaturalProfile?.href || null,
            hasRosterPhoto: Boolean(mizukiNaturalProfile?.imageUrl) }));
          const topPhotoRows = await mapWithConcurrency(topThreePhotoTargets.filter(record => !record.imageUrl), 2, async record => {
            await new Promise(resolve => setTimeout(resolve, 500));
            const girlId = String(record.href || "").match(/girlid-(\d+)/i)?.[1];
            if (!girlId) return { record, imageUrl: null, reason: "profile_id_missing" };
            try {
              const detail = await fetchPage({ id: "cityheaven_top_three_profile_photo",
                label: "CityHeaven店舗上位3名プロフィール写真", url: record.href, timeoutMs: 12000 });
              const rawImages = [];
              const addRaw = value => {
                const raw = String(value || "").trim();
                if (!raw) return;
                const entries = /srcset/i.test(raw) ? raw.split(",").map(part => part.trim().split(/\s+/)[0]) : [raw];
                for (const entry of entries) { try { rawImages.push(new URL(entry, detail.url || record.href).href); } catch {} }
              };
              detail.$("img,source").each((_, el) => {
                const node = detail.$(el);
                for (const attr of ["src","data-src","data-lazy-src","data-original","data-original-src","srcset","data-srcset"]) addRaw(node.attr(attr));
              });
              for (const key of ["og:image","twitter:image","twitter:image:src"])
                addRaw(detail.$(`meta[property="${key}"],meta[name="${key}"]`).first().attr("content"));
              const imageUrl = [...new Set(rawImages)].find(value => {
                try {
                  const url = new URL(value), filename = url.pathname.split("/").pop() || "";
                  const filenameId = filename.match(/^gr(?:dr|pe|pb)0*(\d+)/i)?.[1] || null;
                  return isVerifiedImageAsset(url.href) &&
                    /^(?:img|img2)\.cityheaven\.net$/i.test(url.hostname) &&
                    (url.pathname.toLowerCase().includes("/img/girls/") || url.pathname.toLowerCase().includes("/img/girl/")) && filenameId === girlId;
                } catch { return false; }
              }) || null;
              if (imageUrl) {
                record.imageUrl = imageUrl;
                record.imageSource = "cityheaven_top_three_individual_profile_exact_id";
              }
              return { record, imageUrl, reason: imageUrl ? "exact_profile_id" : "no_exact_id_image" };
            } catch (error) {
              return { record, imageUrl: null, reason: String(error?.message || error).slice(0, 120) };
            }
          });
          for (const row of topPhotoRows) if (row.imageUrl) cityHeavenPhotoMatches.push({
            name: row.record.name, store: row.record.store, href: row.record.href, imageUrl: row.imageUrl
          });
          console.info(JSON.stringify({ event: "cityheaven_top_three_profile_photo_audit",
            targetCount: topThreePhotoTargets.length, matchedPhotoCount: cityHeavenPhotoMatches.length,
            failedCount: topPhotoRows.filter(row => !row.imageUrl).length,
            targets: topThreePhotoTargets.map(row => ({ name: row.name, store: row.store,
              reviewCount: Number(row.reviewCount), hasRosterPhoto: Boolean(row.imageUrl) })),
            samples: cityHeavenPhotoMatches.slice(0, 30).map(row => ({ name: row.name, store: row.store }))
          }));
          sourceFresh = null;
          sourceCityHeavenLinkAudit = { ...cityheavenLinkAudit,
            storeRosterAudit, storeRosterRecordCount: uniqueStoreRoster.length };
          source.storeRosterRecords = uniqueStoreRoster;
        } else if (source.id === "nsnn_deli_discovery") {
          // This city/industry page is a Deli-only directory, not a popularity
          // ranking. Use its explicit cast profile links only for discovery and
          // identity checks; never assign ranks or scoring points from it.
          // The directory's heading/count wording changes as its page is refreshed.
          // Keep the source constrained to Hiroshima + Deli, then validate the
          // actual cast-profile links below rather than requiring one exact phrase.
          const valid = /広島|流川/.test(page.title + " " + bodyText) &&
            /デリヘル/.test(page.title + " " + bodyText);
          if (!valid) throw new Error("nsnn_deli_page_validation_failed");
          const seen = new Set();
          $("a[href*='/cast/']").each((_, el) => {
            const a = $(el);
            const hrefRaw = a.attr("href") || "";
            if (!/\/cast\/\d+\/?(?:[?#].*)?$/.test(hrefRaw)) return;
            let href;
            try { href = new URL(hrefRaw, page.url).href; } catch { return; }
            if (seen.has(href)) return;
            const label = a.text().replace(/\s+/g, " ").trim();
            const ageMatch = label.match(/(\d{1,2})歳/);
            if (!ageMatch) return;
            let name = label.slice(0, ageMatch.index)
              .replace(/^(?:(?:新着|本日出勤|新人)\s*)+/, "")
              .replace(/^\d{1,2}:\d{2}〜\d{1,2}:\d{2}/, "")
              .trim();
            if (!name || name.length > 40 || /店舗|キャスト|出勤/.test(name)) return;
            const profileMatch = label.match(/T\\s*\d{2,3}\\s*B\\s*\d{2,3}\\s*\\([A-Z]\\)\\s*W\\s*\d{2,3}\\s*H\\s*\d{2,3}/i);
            // Accept a directory thumbnail only when its alt text exactly names this cast.
            // This adds a verified portrait source without borrowing neighboring/shop images.
            const profileImage = a.find("img").first();
            const imageAlt = (profileImage.attr("alt") || "").replace(/^Image\\s*\d*:\\s*/i, "").trim();
            const rawImage = profileImage.attr("data-src") || profileImage.attr("data-lazy-src") ||
              profileImage.attr("data-original") || profileImage.attr("src") || "";
            let imageUrl = null;
            if (imageAlt && normalizeName(imageAlt) === normalizeName(name) && rawImage) {
              try {
                const candidate = new URL(rawImage, page.url);
                if (candidate.protocol === "https:" && isVerifiedImageAsset(candidate.href)) imageUrl = candidate.href;
              } catch {}
            }
            seen.add(href);
            records.push({ name, href, age: Number(ageMatch[1]), imageUrl,
              profile: profileMatch ? profileMatch[0].replace(/\s+/g, "") : null,
              rank: null, metric: "NSNN掲載の広島流川デリヘル新着・在籍プロフィール（発見専用）",
              context: label.slice(0, 320) });
          });
          if (records.length < 3) throw new Error("nsnn_deli_cast_parser_validation_failed_" + records.length);
          sourceFresh = null;
        } else if (source.id === "fuzoku_roster") {
          const valid = /在籍一覧/.test(page.title + " " + bodyText);
          if (!valid) throw new Error("fuzoku_roster_title_validation_failed");
          // Follow the directory's own pagination links; the live advertised total is parsed below.
          const rosterText = String(page.markdown || "") + " " + bodyText;
          const advertisedTotalMatch = rosterText.match(/在籍中の女の子[^0-9]{0,20}([0-9,]+)\s*人/);
          advertisedTotal = advertisedTotalMatch ? Number(advertisedTotalMatch[1].replace(/,/g, "")) : null;
          const requiredPages = advertisedTotal ? Math.min(10, Math.ceil(advertisedTotal / 50)) : 4;
          const pageUrls = new Set([source.url]);
          $("a[href]").each((_, el) => {
            const a = $(el), label = a.text().replace(/\s+/g, " ").trim();
            if (!/^(?:2|3|4|次のページ>?|次へ>?|›|»)$/.test(label)) return;
            try {
              const url = new URL(a.attr("href"), source.url);
              if (url.hostname === new URL(source.url).hostname && url.pathname.includes("/hiroshimacoco/girllist")) pageUrls.add(url.href);
            } catch {}
          });
          // Some pagination controls are rendered as buttons without hrefs; use the site's observed /pageN/ route as fallback.
          for (let pageNo = 2; pageNo <= requiredPages; pageNo++) {
            if (pageUrls.size >= requiredPages) break;
            try { pageUrls.add(new URL("page" + pageNo + "/", source.url).href); } catch {}
          }
          // Fuzoku Japan uses /girllist/page2/ etc. Do not rely only on
          // visible pagination labels: some page templates render them without
          // a numeric anchor label.
          for (let pageNo = 2; pageNo <= requiredPages; pageNo++) {
            const url = new URL("page" + pageNo + "/", source.url).href;
            pageUrls.add(url);
          }
          const rosterUrls = [...pageUrls].slice(0, requiredPages);
          const rosterPages = [page];
          const additionalRosterPages = await mapWithConcurrency(rosterUrls
            .filter(url => url !== source.url), 3, async url => {
              const p = await fetchPage({ ...source, url });
              const text = p.$("body").text().replace(/\s+/g, " ").trim();
              if (!/在籍一覧/.test(p.title + " " + text)) throw new Error("fuzoku_roster_page_validation_failed_" + url);
              return p;
            });
          rosterPages.push(...additionalRosterPages);
          pagesChecked = rosterPages.length;
          const pageRecordCounts = [];
          // Keep Markdown lines in the page scope: both the profile-link parser
          // and the nested-image fallback below need to inspect the same page.
          for (const rosterPage of rosterPages) {
            const $page = rosterPage.$;
            // The roster page title explicitly names its owning shop.
            const rosterTitleText = [rosterPage.title, ...String(rosterPage.markdown || "").split(/\r?\n/).slice(0, 8)].join(" ");
            const rosterStoreName = (rosterTitleText.match(/在籍一覧\s+(.+?)(?:\s*[-｜|（(]|$)/)?.[1] ||
              rosterTitleText.match(/(?:^|#\s*)在籍一覧\s+(.+?)(?:\s*[-｜|（(]|$)/)?.[1] ||
              rosterTitleText.match(/^(.*?)\s*-\s*広島\//)?.[1] || "").trim() || null;
            const beforePageCount = records.length;
            $page("a[href]").each((_, el) => {
              const a = $page(el), rawHref = a.attr("href") || "";
              if (!/\/(?:hiroshimacoco\/)?girl\/\d+\/?(?:[?#].*)?$/.test(rawHref)) return;
              let href;
              try { href = new URL(rawHref, rosterPage.url || source.url).href; } catch { return; }
              if (!/^(?:www\.)?fuzoku\.jp$/i.test(new URL(href).hostname)) return;
              const name = a.text().replace(/\*/g, "").replace(/\s+/g, " ").trim()
                .replace(/\s+\(\d{1,2}\)\s*.*$/, "")
                .replace(/\s+T\d{2,3}.*$/, "").trim();
              if (!name || name.length > 40 || /口コミ|プロフィール|詳細|出勤情報を見る|出勤TEL/.test(name) || /^\d+\s*件$/.test(name)) return;
              let node = a, context = "";
              // Review badges may sit beside the profile link rather than inside
              // its immediate card; climb a little further but keep a bounded row.
              for (let depth = 0; depth < 12 && node.length; depth++, node = node.parent()) {
                const t = node.text().replace(/\s+/g, " ").trim();
                if (t.length >= name.length && t.length < 900) {
                  context = t;
                  if (/口コミ\s*[:：]?\s*[0-9,]+\s*件/.test(t)) break;
                }
              }
              const ageMatch = context.match(/\((\d{1,2})\)/);
              const sizeMatch = context.match(/T\d{2,3}\s*\/\s*B\d{2,3}\([A-Z]\)\s*\/\s*W\d{2,3}\s*\/\s*H\d{2,3}/i);
              const reviewMatch = context.match(/口コミ\s*[:：]?\s*([0-9,]+)\s*件/);
              const profileImage = a.find("img").first();
              const profileImageAlt = (profileImage.attr("alt") || "").replace(/^Image\s*\d*:\s*/i, "").trim();
              const rawProfileImage = profileImage.attr("data-src") || profileImage.attr("data-original") || profileImage.attr("src") || "";
              const profileImageUrl = profileImageAlt && normalizeName(profileImageAlt) === normalizeName(name) && rawProfileImage
                ? new URL(rawProfileImage, rosterPage.url || source.url).href : null;
              records.push({ name, href, store: rosterStoreName, age: ageMatch ? Number(ageMatch[1]) : null,
                profile: sizeMatch ? sizeMatch[0] : null, imageUrl: profileImageUrl,
                reviewCount: reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null,
                active: !/受付終了/.test(context), metric: "在籍確認・口コミ件数", context: context.slice(0, 220) });
            });
            // Jina Reader keeps each profile link and its review badge on separate
            // Markdown lines are also used by the nested-image fallback below.
            const mdLines = String(rosterPage.markdown || "").split("\n");
            if (rosterPage.markdown) {
              for (let lineIndex = 0; lineIndex < mdLines.length; lineIndex++) {
                const line = mdLines[lineIndex];
                const linkPattern = /\[([^\]]+)\]\((https?:\/\/(?:www\.)?fuzoku\.jp\/(?:hiroshimacoco\/)?girl\/\d+\/?(?:[?#][^)]*)?)\)/g;
                let match;
                while ((match = linkPattern.exec(line))) {
                  const href = new URL(match[2]).href;
                  const label = match[1].replace(/\s+/g, " ").trim();
                  const contextLines = [line];
                  for (let nextIndex = lineIndex + 1; nextIndex < Math.min(mdLines.length, lineIndex + 13); nextIndex++) {
                    if (/\[.*?\]\(https?:\/\/(?:www\.)?fuzoku\.jp\/(?:hiroshimacoco\/)?girl\//.test(mdLines[nextIndex])) break;
                    contextLines.push(mdLines[nextIndex]);
                  }
                  const block = contextLines.join(" ").slice(0, 1200);
                  const name = label.replace(/\s+\(\d{1,2}\)\s*.*$/, "")
                    .replace(/\s+T\d{2,3}.*$/, "").trim();
                  if (!name || name.length > 40) continue;
                  const ageMatch = label.match(/\((\d{1,2})\)/);
                  const sizeMatch = block.match(/T\d{2,3}\s*\/\s*B\d{2,3}\([A-Z]\)\s*\/\s*W\d{2,3}\s*\/\s*H\d{2,3}/i);
                  const reviewMatch = block.match(/口コミ\s*[:：]?\s*([0-9,]+)\s*件/);
                  const existing = records.find(record => record.href === href);
                  const reviewCount = reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null;
                  if (existing) {
                    if (existing.reviewCount === null && reviewCount !== null) existing.reviewCount = reviewCount;
                    if (!existing.store && rosterStoreName) existing.store = rosterStoreName;
                    if (!existing.profile && sizeMatch) existing.profile = sizeMatch[0];
                    if (!existing.age && ageMatch) existing.age = Number(ageMatch[1]);
                    if (reviewCount !== null) existing.context = block.slice(0, 220);
                  } else {
                    records.push({ name, href, store: rosterStoreName, age: ageMatch ? Number(ageMatch[1]) : null,
                      profile: sizeMatch ? sizeMatch[0] : null, reviewCount,
                      active: !/受付終了/.test(block), metric: "在籍確認・口コミ件数", context: block.slice(0, 220) });
                  }
                }
              }
            }
            // Some first-page profiles are exposed only as nested Markdown image links.
            // The plain-text profile anchor is absent, so recover the outer profile URL
            // and the cast name from the image alt text.
            for (const line of mdLines) {
              const hrefStart = line.lastIndexOf("https://fuzoku.jp/");
              if (hrefStart < 0) continue;
              const hrefEnd = line.indexOf(")", hrefStart);
              if (hrefEnd < 0) continue;
              let profileUrl;
              try { profileUrl = new URL(line.slice(hrefStart, hrefEnd)); } catch { continue; }
              const profilePathParts = profileUrl.pathname.split("/").filter(Boolean);
              const profileId = profilePathParts[profilePathParts.length - 1] || "";
              if (profilePathParts[profilePathParts.length - 2] !== "girl" || !profileId || [...profileId].some(ch => ch < "0" || ch > "9")) continue;
              const imageMatch = line.match(/!\[Image\s*\d*:\s*([^\]]+)\]\((https?:\/\/[^)]+)\)/);
              const name = imageMatch ? imageMatch[1].trim() : "";
              const imageUrl = imageMatch ? imageMatch[2] : null;
              if (!name || name.length > 40 || /^(動画|写メ日記|プロフィール|詳細)$/.test(name)) continue;
              const existingRecord = records.find(record => record.href === profileUrl.href);
              if (existingRecord) {
                if (!existingRecord.imageUrl && imageUrl && normalizeName(name) === normalizeName(existingRecord.name)) existingRecord.imageUrl = imageUrl;
                continue;
              }
              records.push({ name, href: profileUrl.href, store: rosterStoreName, age: null, profile: null, imageUrl, reviewCount: null,
                active: !line.includes("受付終了"), metric: "在籍確認・口コミ件数", context: line.slice(0, 220) });
            }
            // Review badges are separate links (/girl/{id}/girlreview/),
            // not descendants of the cast profile card. Join them by the site's
            // stable girl ID rather than relying on nearby DOM text.
            $page("a[href*='/girlreview/']").each((_, el) => {
              const a = $page(el);
              const href = a.attr("href") || "";
              const idMatch = href.match(/\/girl\/(\d+)\/girlreview\//);
              const countMatch = a.text().replace(/\s+/g, " ").match(/([0-9,]+)\s*件/);
              if (!idMatch || !countMatch) return;
              const record = records.find(item => {
                try { return new URL(item.href).pathname.match(/\/girl\/(\d+)\/?$/)?.[1] === idMatch[1]; }
                catch { return false; }
              });
              if (record) record.reviewCount = Number(countMatch[1].replace(/,/g, ""));
            });
            pageRecordCounts.push({ url: rosterPage.url || source.url, records: records.length - beforePageCount });
          }
          const firstPageProfileLinks = page.$("a[href]").toArray().map(el => {
            const a = page.$(el), href = a.attr("href") || "";
            try {
              const url = new URL(href, page.url || source.url);
              return /^(?:www\.)?fuzoku\.jp$/i.test(url.hostname) && /\/(?:hiroshimacoco\/)?girl\/\d+\/?$/.test(url.pathname)
                ? { href: url.href, label: a.text().replace(/\s+/g, " ").trim().slice(0, 100), path: url.pathname } : null;
            } catch { return null; }
          }).filter(Boolean);
          const parsedProfilePaths = new Set(records.map(x => { try { return new URL(x.href).pathname; } catch { return ""; } }));
          const markdownProfileLines = String(page.markdown || "").split("\n").filter(line => line.includes("girl/"));
          const markdownProfileLinks = markdownProfileLines.map(line => line.slice(0, 300));
          console.info(JSON.stringify({ event: "fuzoku_roster_page_audit", advertisedTotal, pagesChecked, pageRecordCounts,
            firstPageProfileHrefCount: new Set(firstPageProfileLinks.map(x => x.path)).size,
            firstPageUnparsedProfileSamples: firstPageProfileLinks.filter(x => !parsedProfilePaths.has(x.path)).slice(0, 10),
            firstPageMarkdownProfileLineCount: markdownProfileLinks.length,
            firstPageMarkdownProfileSamples: markdownProfileLinks.slice(0, 12),
            firstPageReviewLinkCount: page.$("a[href*='/girlreview/']").length }));
          const unique = [...new Map(records.map(x => [x.href, x])).values()];
          records.length = 0; records.push(...unique);
          const minimumRosterRecords = Math.max(100, advertisedTotal ? Math.ceil(advertisedTotal * 0.70) : 100);
          if (pagesChecked < 3 || records.length < minimumRosterRecords)
            throw new Error("fuzoku_roster_pagination_validation_failed_" + records.length + "_of_" + (advertisedTotal ?? "unknown"));
          sourceUpdatedAt = null;
          sourceFresh = true;
        }
        return { id: source.id, label: source.label, url: source.url, ok: true, fresh: sourceFresh,
          sourceUpdatedAt, title: page.title, retrievedAt: new Date().toISOString(), recordCount: records.length,
          advertisedTotal: source.id === "fuzoku_roster" ? advertisedTotal : null,
          pagesChecked: ["fuzoku_roster", "fucolle_casts"].includes(source.id) ? pagesChecked : 1,
          diagnostics: sourceCityHeavenLinkAudit, records,
          storeRosterRecords: source.storeRosterRecords || [] };
      } catch (error) {
        return { id: source.id, label: source.label, url: source.url, ok: false,
          error: String(error?.message || error), recordCount: 0, records: [] };
      } finally {
        completedSources += 1;
        multiSourceProgress = { ...multiSourceProgress, active: true,
          completed: completedSources, started: startedSources,
          inFlight: Math.max(0, startedSources - completedSources),
          percent: Math.max(multiSourceProgress.percent || 1,
            Math.min(90, Math.round(completedSources / sources.length * 90))),
          stage: source.label + " の取得完了",
          updatedAt: new Date().toISOString() };
      }
    });
    multiSourceProgress.percent = 93;
    multiSourceProgress.stage = "媒体間のキャスト照合・重複確認";
    multiSourceProgress.updatedAt = new Date().toISOString();
    const sourceById = Object.fromEntries(results.map(x => [x.id, x]));
    const cityHeavenShopRosterRecords = results.flatMap(result => result.storeRosterRecords || []);
    // User-supplied official CityHeaven profile: independently verified cast/store pair.
    // Keep review count and image unset unless the official source parser confirms them.
    const verifiedUserProvidedProfiles = [
      { name: "きあら♡広島NO.1", store: "cocoro ♡素人専門♡",
        href: "https://www.cityheaven.net/hiroshima/A3401/A340101/cocoro_hiroshima/girlid-42611441/",
        reviewCount: null, context: "ユーザー提供のCityHeaven公式個人プロフィールURL。氏名・所属店舗を確認済み。" },
      { name: "ーツグミー", store: "RUSH (RUSH ラッシュグループ)｜広島・流川のデリヘル",
        href: null, age: 22, body: "B82(C) W54 H79", reviewCount: null,
        context: "ユーザー確認済みの氏名・所属店舗。公式プロフィールURL・口コミ件数は未確認。" },
      { name: "あい", store: "ELEGANCE｜広島・流川のデリヘル",
        href: null, age: 39, body: "B86(E) W59 H88", reviewCount: null,
        context: "ユーザー確認済みの氏名・所属店舗。公式プロフィールURL・口コミ件数は未確認。" }
    ];
    for (const verified of verifiedUserProvidedProfiles) {
      const exists = cityHeavenShopRosterRecords.some(record =>
        String(record.href || "").includes("girlid-42611441") ||
        (String(record.name || "").normalize("NFKC") === verified.name.normalize("NFKC") &&
         String(record.store || "").normalize("NFKC") === verified.store.normalize("NFKC")));
      if (!exists) cityHeavenShopRosterRecords.push(verified);
    }
    sourceById.cityheaven_shop_rosters = {
      id: "cityheaven_shop_rosters", label: "CityHeaven広島17店舗・公式在籍プロフィール",
      url: sourceById.cityheaven_shop_ranking?.url || null,
      ok: Boolean(sourceById.cityheaven_shop_ranking?.ok),
      fresh: null, recordCount: cityHeavenShopRosterRecords.length,
      records: cityHeavenShopRosterRecords
    };
    const cityHeavenReviewRows = cityHeavenShopRosterRecords
      .filter(record => Number.isFinite(Number(record.reviewCount)) && record.reviewCount !== null && record.reviewCount !== undefined)
      .sort((a, b) => Number(b.reviewCount) - Number(a.reviewCount));
    console.info(JSON.stringify({ event: "cityheaven_shop_roster_discovery",
      shopCount: sourceById.cityheaven_shop_ranking?.records?.length || 0,
      profileCount: cityHeavenShopRosterRecords.length,
      reviewCountRecordCount: cityHeavenReviewRows.length,
      reviewCountStoreCount: new Set(cityHeavenReviewRows.map(record => record.store)).size,
      reviewCountSamples: cityHeavenReviewRows.slice(0, 15).map(record => ({
        name: record.name, store: record.store, reviewCount: record.reviewCount,
        profile: record.href, hasPhoto: Boolean(record.imageUrl)
      })),
      shops: sourceById.cityheaven_shop_ranking?.diagnostics?.storeRosterAudit || [] }));
    // Derive a separate review-volume metric from explicit review counts on the
    // current Deli roster. This is not an additional publisher; the scoring gate
    // below counts Fuzoku Japan as one publisher even when repeat + reviews both exist.
    const fuzokuReviewRows = (sourceById.fuzoku_roster?.records || [])
      .filter(record => Number.isFinite(record.reviewCount) && record.reviewCount > 0)
      .sort((a, b) => b.reviewCount - a.reviewCount);
    console.info(JSON.stringify({ event: "fuzoku_review_audit",
      rosterCount: sourceById.fuzoku_roster?.records?.length || 0,
      reviewCountRows: fuzokuReviewRows.length,
      samples: fuzokuReviewRows.slice(0, 8).map(x => ({ name: x.name, reviewCount: x.reviewCount, context: x.context })) }));
    sourceById.fuzoku_reviews = {
      id: "fuzoku_reviews", label: "風俗じゃぱん・キャスト別口コミ件数",
      url: "https://fuzoku.jp/hiroshimacoco/girllist/",
      ok: Boolean(sourceById.fuzoku_roster?.ok) && fuzokuReviewRows.length >= 5,
      fresh: sourceById.fuzoku_roster?.fresh ?? null,
      sourceUpdatedAt: sourceById.fuzoku_roster?.sourceUpdatedAt ?? null,
      recordCount: fuzokuReviewRows.length,
      records: fuzokuReviewRows.map((record, index) => ({
        ...record, rank: index + 1, scorePopulation: fuzokuReviewRows.length,
        count: record.reviewCount, metric: "風俗じゃぱん在籍一覧に表示されたキャスト別口コミ件数",
        context: String(record.context || "") + " 口コミ " + record.reviewCount + "件"
      }))
    };
    // Audit CVNK identity overlap against the live Delicon ranking without
    // fuzzy-merging people or allowing CVNK editorial signals into scoring.
    const identityNameKey = value => String(value || "").normalize("NFKC")
      .replace(/[（(][ぁ-ゖァ-ヺー]+[）)]/g, "")
      .replace(/^[☆★♡♥✦✨\s]*(?:新人|新着|NEW)\s*/i, "")
      .replace(/^[☆★♡♥✦✨\sー―—–-]+|[ー―—–-]+$/g, "")
      .split(/[〜～~]/)[0].replace(/(?:Platinum|Master)$/i, "")
      .replace(/[\s　・･]/g, "").toLowerCase();
    const cityHeavenGirlId = value => String(value || "").match(/girlid[-=](\d+)/i)?.[1] || null;
    const deliconRecords = sourceById.delicon?.records || [];
    const bestcastRecords = sourceById.bestcast?.records || [];
    const cvnkRecords = sourceById.cvnk_casts?.records || [];
    const deliconById = new Map(deliconRecords.map(record => [cityHeavenGirlId(record.href), record]).filter(([id]) => id));
    const bestcastById = new Map(bestcastRecords.map(record => [cityHeavenGirlId(record.href), record]).filter(([id]) => id));
    const deliconByName = new Map();
    for (const record of deliconRecords) {
      const key = identityNameKey(record.name);
      if (!key) continue;
      if (!deliconByName.has(key)) deliconByName.set(key, []);
      deliconByName.get(key).push(record);
    }
    const cvnkMatchAudit = cvnkRecords.map(record => {
      const id = cityHeavenGirlId(record.href);
      const nameMatches = deliconByName.get(identityNameKey(record.name)) || [];
      const idMatch = id ? deliconById.get(id) || null : null;
      const bestcastMatch = id ? bestcastById.get(id) || null : null;
      const crossSourceMatch = idMatch ? "delicon_profile_id" : bestcastMatch ? "bestcast_profile_id_deli_classified_by_cvnk" :
        nameMatches.length === 1 ? "exact_normalized_name_candidate" : nameMatches.length > 1 ? "ambiguous_name" : "cvnk_profile_verified_only";
      return { cvnkName: record.name, cvnkGirlId: id, cvnkReviewCount: record.reviewCount ?? null,
        cvnkAge: record.age ?? null, cvnkProfile: record.profile ?? null,
        matchType: crossSourceMatch, crossSourceMatched: crossSourceMatch !== "cvnk_profile_verified_only" && crossSourceMatch !== "ambiguous_name",
        matchedDeliconName: idMatch?.name || (nameMatches.length === 1 ? nameMatches[0].name : null),
        matchedDeliconGirlId: cityHeavenGirlId(idMatch?.href || (nameMatches.length === 1 ? nameMatches[0].href : "")),
        matchedBestcastName: bestcastMatch?.name || null, bestcastRank: bestcastMatch?.rank ?? null,
        bestcastCount: bestcastMatch?.count ?? null };
    });
    const sourceOverlapAudit = {};
    for (const [leftId, rightId] of [["delicon", "fuzoku_repeat"], ["delicon", "fucolle_casts"], ["fuzoku_repeat", "fucolle_casts"], ["fuzoku_repeat", "fuzoku_roster"], ["fucolle_casts", "fuzoku_roster"], ["delicon", "cvnk_casts"], ["fucolle_casts", "cvnk_casts"], ["delicon", "miss_heaven_2026"], ["fuzoku_repeat", "miss_heaven_2026"], ["fucolle_casts", "miss_heaven_2026"], ["cvnk_casts", "miss_heaven_2026"]]) {
      const left = new Map((sourceById[leftId]?.records || []).map(record => [normalizeName(record.name), record]).filter(([key]) => key));
      const right = new Map((sourceById[rightId]?.records || []).map(record => [normalizeName(record.name), record]).filter(([key]) => key));
      const matches = [...left.keys()].filter(key => right.has(key));
      sourceOverlapAudit[leftId + "_x_" + rightId] = {
        matchedNames: matches.map(key => left.get(key)?.name || right.get(key)?.name).slice(0, 30),
        matchCount: matches.length
      };
    }
    const cvnkMatchSummary = {
      cvnkRecordCount: cvnkRecords.length,
      cvnkProfilesVerified: cvnkMatchAudit.filter(row => Boolean(row.cvnkGirlId)).length,
      matchedToDeliconByProfileId: cvnkMatchAudit.filter(row => row.matchType === "delicon_profile_id").length,
      matchedToBestcastByProfileId: cvnkMatchAudit.filter(row => row.matchType === "bestcast_profile_id_deli_classified_by_cvnk").length,
      exactNameCandidates: cvnkMatchAudit.filter(row => row.matchType === "exact_normalized_name_candidate").length,
      ambiguousNames: cvnkMatchAudit.filter(row => row.matchType === "ambiguous_name").length,
      notCrossMatched: cvnkMatchAudit.filter(row => row.matchType === "cvnk_profile_verified_only").length,
      matches: cvnkMatchAudit
    };
    // Record source health in logs so live retrieval failures are distinguishable
    // from genuine zero-result sources during production verification.
    console.info(JSON.stringify({ event: "multi_source_ranking_sources",
      sources: [...results.map(x => ({ id: x.id, ok: x.ok, fresh: x.fresh ?? null,
        recordCount: x.recordCount, pagesChecked: x.pagesChecked ?? null, error: x.error || null })),
        { id: "fuzoku_reviews", derivedFrom: "fuzoku_roster", ok: sourceById.fuzoku_reviews.ok,
          recordCount: sourceById.fuzoku_reviews.recordCount,
          sample: sourceById.fuzoku_reviews.records.slice(0, 12).map(r => ({ name: r.name, count: r.reviewCount, context: r.context })) }],
      cvnkMatchAudit: cvnkMatchSummary, sourceOverlapAudit,
      sourceNameSamples: Object.fromEntries(["delicon", "fuzoku_repeat", "fuzoku_roster", "fucolle_casts", "miss_heaven_2026", "nsnn_deli_discovery"].map(id =>
        [id, (sourceById[id]?.records || []).slice(0, 15).map(record => ({ name: record.name, rank: record.rank ?? null }))])),
      cityheavenShopLinkAudit: sourceById.cityheaven_shop_ranking?.diagnostics || null,
      cityheavenShopSamples: (sourceById.cityheaven_shop_ranking?.records || []).map(record => ({
        name: record.name, rank: record.rank, reviewCount: record.reviewCount ?? null, href: record.href
      })),
      sourceProfileSamples: Object.fromEntries(["delicon", "cvnk_casts", "fucolle_casts"].map(id =>
        [id, (sourceById[id]?.records || []).slice(0, 12).map(record => ({ name: record.name, href: record.href || null,
          girlId: cityHeavenGirlId(record.href), context: String(record.context || "").slice(0, 160) }))])) }));
    const candidates = new Map();
    const cleanDisplayName = value => String(value || "").normalize("NFKC")
      .replace(/^[☆★♡♥✦✨\s]*(?:新人|新着|NEW)\s*/i, "")
      .replace(/^[☆★♡♥✦✨\s]+/, "").trim();
    const extractDetails = context => {
      const value = String(context || "").replace(/\s+/g, " ").trim();
      const ageMatch = value.match(/(?:^|\s)(\d{1,2})歳(?:\s|$)/) || value.match(/\((\d{1,2})\)/);
      const rosterSize = value.match(/T\d{2,3}\s*\/\s*B\d{2,3}\([A-Z]\)\s*\/\s*W\d{2,3}\s*\/\s*H\d{2,3}/i);
      const deliconSize = value.match(/(?:\d{3}\s*cm\s*)?B\d{2,3}\([A-Z]\)\s*W\d{2,3}\s*H\d{2,3}/i);
      const reviewMatch = value.match(/口コミ\s*[:：]?\s*([0-9,]+)\s*件/);
      return {
        age: ageMatch ? Number(ageMatch[1]) : null,
        body: rosterSize ? rosterSize[0] : deliconSize ? deliconSize[0] : null,
        reviewCount: reviewMatch ? Number(reviewMatch[1].replace(/,/g, "")) : null
      };
    };
    const rankingSourceIds = ["delicon", "fuzoku_repeat", "fuzoku_reviews", "panecheck_reviews", "fucolle_casts", "cvnk_casts", "miss_heaven_2026"];
    // Conservative cross-site identity signature: exact age + bust/cup + waist + hip.
    // Height is intentionally excluded because some sources omit or round it.
    const identitySignature = context => {
      const value = String(context || "").normalize("NFKC").replace(/\s+/g, " ");
      const age = value.match(/(?:^|\s)(\d{1,2})歳(?:\s|$)/)?.[1] || value.match(/[（(](\d{1,2})[）)]/)?.[1];
      let measurements = value.match(/B\.?\s*(\d{2,3})\s*\(([A-Z])\)\s*W\.?\s*(\d{2,3})\s*H\.?\s*(\d{2,3})/i);
      if (!measurements) {
        const compact = value.match(/T\.?\s*\d{2,3}\s*[･·./]\s*(\d{2,3})\(([A-Z])\)\s*[･·./]\s*(\d{2,3})\s*[･·./]\s*(\d{2,3})/i);
        if (compact) measurements = [compact[0], compact[1], compact[2], compact[3], compact[4]];
      }
      if (!age || !measurements) return null;
      return [age, measurements[1], measurements[2].toUpperCase(), measurements[3], measurements[4]].join("|");
    };
    const bodySignature = context => {
      const value = String(context || "").normalize("NFKC").replace(/\s+/g, " ");
      let match = value.match(/(?:T\.?\s*)?(\d{3})\s*(?:cm\s*)?B\.?\s*(\d{2,3})\s*\(([A-Z])\)\s*W\.?\s*(\d{2,3})\s*H\.?\s*(\d{2,3})/i);
      if (match) return [match[1], match[2], match[3].toUpperCase(), match[4], match[5]].join("|");
      match = value.match(/(?:T\.?\s*)?(\d{3})\s*[･·./]\s*(\d{2,3})\(([A-Z])\)\s*[･·./]\s*(\d{2,3})\s*[･·./]\s*(\d{2,3})/i);
      return match ? [match[1], match[2], match[3].toUpperCase(), match[4], match[5]].join("|") : null;
    };
    const signatureCountsBySource = {};
    const bodySignatureCountsBySource = {};
    // Include discovery-only sources in identity matching too; otherwise their
    // unique profile measurements can never merge aliases into ranked candidates.
    const identitySourceIds = [...new Set([...rankingSourceIds, "fuzoku_roster", "nsnn_deli_discovery", "cityheaven_shop_rosters"])];
    for (const id of identitySourceIds) {
      const counts = new Map();
      const bodyCounts = new Map();
      for (const record of sourceById[id]?.records || []) {
        const signature = identitySignature(record.context);
        if (signature) counts.set(signature, (counts.get(signature) || 0) + 1);
        const bodyKey = bodySignature(record.context);
        if (bodyKey) bodyCounts.set(bodyKey, (bodyCounts.get(bodyKey) || 0) + 1);
      }
      signatureCountsBySource[id] = counts;
      bodySignatureCountsBySource[id] = bodyCounts;
    }
    const add = (record, sourceId) => {
      const nameKey = normalizeName(record.name);
      if (!nameKey || nameKey.length < 2) return;
      const signature = identitySignature(record.context);
      const bodyKey = bodySignature(record.context);
      // CityHeaven's girlid is a stable profile identifier across source names.
      // Prefer it over display-name matching so aliases from separate publishers
      // resolve to one candidate without merging same-name casts from other shops.
      const profileUrls = [record.href, record.profile, record.url].filter(value => typeof value === "string");
      const cityHeavenGirlId = profileUrls.map(value => value.match(/girlid-(\d+)/i)?.[1]).find(Boolean) || null;
      const profileMatches = cityHeavenGirlId
        ? [...candidates.entries()].filter(([_, candidate]) => candidate.cityHeavenGirlId === cityHeavenGirlId && !candidate.sources[sourceId])
        : [];
      const signatureIsUnique = signature && signatureCountsBySource[sourceId]?.get(signature) === 1;
      const bodyKeyIsUnique = bodyKey && bodySignatureCountsBySource[sourceId]?.get(bodyKey) === 1;
      const signatureMatches = !profileMatches.length && signatureIsUnique
        ? [...candidates.entries()].filter(([_, candidate]) => candidate.identitySignature === signature && !candidate.sources[sourceId])
        : [];
      const bodyMatches = !profileMatches.length && !signatureMatches.length && bodyKeyIsUnique
        ? [...candidates.entries()].filter(([_, candidate]) => candidate.identityBodySignature === bodyKey && !candidate.sources[sourceId])
        : [];
      const nameMatches = !profileMatches.length && !signatureMatches.length && !bodyMatches.length
        ? [...candidates.entries()].filter(([_, candidate]) => normalizeName(candidate.name) === nameKey && !candidate.sources[sourceId])
        : [];
      const matchedByProfile = profileMatches.length === 1;
      const matchedBySignature = !matchedByProfile && signatureMatches.length === 1;
      const matchedByBody = !matchedByProfile && !matchedBySignature && bodyMatches.length === 1;
      const matchedByName = !matchedByProfile && !matchedBySignature && !matchedByBody && nameMatches.length === 1;
      const key = matchedByProfile ? profileMatches[0][0]
        : matchedBySignature ? signatureMatches[0][0]
        : matchedByBody ? bodyMatches[0][0]
        : matchedByName ? nameMatches[0][0]
        : cityHeavenGirlId ? "cityheaven:" + cityHeavenGirlId
        : nameKey;
      let item = candidates.get(key);
      if (!item) {
        item = { name: cleanDisplayName(record.name), sources: {}, roster: false, profile: null, age: null, body: null, reviewCount: null,
          cityHeavenGirlId, identitySignature: signature || null, identityBodySignature: bodyKey || null, identityMatchMethods: [] };
        candidates.set(key, item);
      }
      if (!item.cityHeavenGirlId && cityHeavenGirlId) item.cityHeavenGirlId = cityHeavenGirlId;
      const matchMethod = matchedByProfile ? "cityheaven_girlid" : matchedBySignature ? "exact_age_body_signature"
        : matchedByBody ? "unique_full_measurement_signature" : matchedByName ? "normalized_name" : "new_identity";
      if (!item.identityMatchMethods.includes(matchMethod)) item.identityMatchMethods.push(matchMethod);
      if (!item.identitySignature && signature) item.identitySignature = signature;
      if (!item.identityBodySignature && bodyKey) item.identityBodySignature = bodyKey;
      if (!item.sources[sourceId]) item.sources[sourceId] = record;
      const extracted = extractDetails(record.context);
      if (sourceId === "fuzoku_roster") item.roster = true;
      if (record.age != null || extracted.age != null) item.age = record.age ?? extracted.age;
      if (record.profile || extracted.body) item.body = record.profile || extracted.body;
      if (record.reviewCount != null || extracted.reviewCount != null) item.reviewCount = record.reviewCount ?? extracted.reviewCount;
      if (sourceId === "fuzoku_roster" && record.href) item.profile = record.href;
      if (!item.profile && record.href) item.profile = record.href;
    };
    const ambiguousNames = {};
    for (const id of rankingSourceIds) {
      const counts = new Map();
      for (const record of sourceById[id]?.records || []) {
        const key = normalizeName(record.name);
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
      ambiguousNames[id] = [...counts.values()].filter(count => count > 1).length;
      for (const record of sourceById[id]?.records || []) {
        const key = normalizeName(record.name);
        // A name appearing more than once within one source is not a safe
        // identity key. Do not merge it with another shop's same-name cast.
        if (key && counts.get(key) === 1) add(record, id);
      }
    }
    for (const record of sourceById.fuzoku_roster?.records || []) add(record, "fuzoku_roster");
    // CVNK is for cast discovery and identity cross-checking only.
    for (const record of sourceById.cvnk_casts?.records || []) add(record, "cvnk_casts");
    for (const record of sourceById.fuzoku_reviews?.records || []) add(record, "fuzoku_reviews");
    for (const record of sourceById.nsnn_deli_discovery?.records || []) add(record, "nsnn_deli_discovery");
    // Official shop-profile discovery adds cast/store/image evidence and its own explicit per-cast review count; this review count is used only for that shop's local TOP 3, never for the overall cast score.
    // It is intentionally absent from rankingSourceIds and cannot change scores.
    for (const record of sourceById.cityheaven_shop_rosters?.records || []) add(record, "cityheaven_shop_rosters");
    // This endpoint serves the Deli-only page. BEST CAST DATA is city-wide and
    // does not reliably expose an industry classification, so it must not add
    // esthe/soap casts to this list or influence the Deli score.
    const rankingSources = [
      // Rebalanced to the observed independent publisher coverage:
      // Fuzoku repeat (30%) + Fucolle (20%) + CVNK reviews (10%) can
      // satisfy the unchanged 3-publisher / 60%-coverage rule.
      // Miss Heaven user votes retain their required 20% share.
      { id: "delicon", weight: 0.1000 },
      { id: "fuzoku_repeat", weight: 0.3000 },
      { id: "fuzoku_reviews", weight: 0.0500 },
      { id: "panecheck_reviews", weight: 0.0500 },
      { id: "fucolle_casts", weight: 0.2000 },
      { id: "cvnk_casts", weight: 0.1000 },
      { id: "miss_heaven_2026", weight: 0.2000 }
    ];
    const lengths = Object.fromEntries(rankingSources.map(x => [x.id, sourceById[x.id]?.records?.length || 0]));
    const output = [];
    for (const item of candidates.values()) {
      const scores = [];
      for (const source of rankingSources) {
        const record = item.sources[source.id];
        const total = record?.scorePopulation || lengths[source.id];
        if (!sourceById[source.id]?.ok || sourceById[source.id]?.fresh === false || !record || !Number.isFinite(record.rank) || total < 2) continue;
        const points = 100 * (total - Math.max(1, record.rank) + 1) / total;
        scores.push({ sourceId: source.id, label: sourceById[source.id].label, rank: record.rank, points: Math.max(0, Math.min(100, points)), metric: record.metric, count: record.count ?? null });
      }
      const publisherFor = id => id === "fuzoku_repeat" || id === "fuzoku_reviews" ? "fuzoku_japan" : id;
      const independentPublishers = new Set(scores.map(x => publisherFor(x.sourceId)));
      const totalWeight = scores.reduce((sum, x) => sum + (rankingSources.find(s => s.id === x.sourceId)?.weight || 0), 0);
      // A formal overall rank requires broad enough coverage; never inflate a
      // two-source partial score by renormalizing only the available weights.
      const scoreCoverage = Math.round(totalWeight * 1000) / 10;
      const scoreEligible = independentPublishers.size >= 3 && totalWeight >= 0.60;
      const score = scoreEligible
        ? Math.round(scores.reduce((sum, x) => sum + x.points * (rankingSources.find(s => s.id === x.sourceId).weight), 0) / totalWeight)
        : null;
      const discoverySources = Object.keys(item.sources).filter(id => id === "cvnk_casts" || id === "fuzoku_roster" || id === "nsnn_deli_discovery");
      output.push({ ...item, industry: "deli", score, scoreEligible, scoreCoverage, sourceCount: independentPublishers.size,
        evaluatedSourceCount: scores.length, sourceScores: scores,
        discoverySources, discoveryCount: discoverySources.length,
        status: scoreEligible ? "複数サイト確認済み" : item.roster ? "在籍確認・評価中（評価データ不足）" : discoverySources.length ? "比較情報あり・評価データ不足" : "評価データ不足（総合順位対象外）" });
    }
    // Keep every cast found on a verified CityHeaven shop roster visible even
    // when no second ranking source has matched them yet. These are discovery-only
    // records: they never receive a score or affect the formal ranking.
    const normalizeRosterIdentity = value => String(value || "").normalize("NFKC")
      .replace(/[☆★♡♥✦✨「」『』【】［］()（）]/g, "")
      .replace(/[\s　・～〜ー_]/g, "").toLowerCase();
    const normalizeRosterStore = value => String(value || "").normalize("NFKC")
      .replace(/(?:広島|広島市|広島店|本店|支店|グループ|GROUP|\s|　|[（）()「」『』【】［］・～〜☆★])/g, "").toLowerCase();
    const rosterRecords = sourceById.cityheaven_shop_rosters?.records || [];
    let rosterAddedCount = 0, rosterPhotoAddedCount = 0;
    for (const roster of rosterRecords) {
      if (!roster?.name || !roster?.store) continue;
      const identity = normalizeRosterIdentity(roster.name);
      const storeIdentity = normalizeRosterStore(roster.store);
      if (!identity || !storeIdentity) continue;
      const rosterGirlId = String(roster.href || "").match(/girlid-(\d+)/i)?.[1] || null;
      const sameNameItems = output.filter(item => normalizeRosterIdentity(item.name) === identity);
      const existing = sameNameItems.find(item => {
        const itemStoreIdentity = normalizeRosterStore(item.storeName || item.store || "");
        const sameVerifiedStore = itemStoreIdentity && itemStoreIdentity === storeIdentity;
        const uniqueUnassignedName = sameNameItems.length === 1 && !itemStoreIdentity;
        const itemProfileUrls = [
          item.profile,
          ...Object.values(item.sources || {}).flatMap(source =>
            [source?.href, source?.profile, source?.url].filter(value => typeof value === "string"))
        ].filter(value => typeof value === "string");
        const sameCityHeavenProfile = rosterGirlId && itemProfileUrls.some(value =>
          new RegExp("girlid-" + rosterGirlId + "(?:/|$|[?#])", "i").test(value));
        return sameVerifiedStore || sameCityHeavenProfile || uniqueUnassignedName;
      });
      if (existing) {
        if (!existing.profile && roster.href) existing.profile = roster.href;
        if (!existing.profileImageUrl && roster.imageUrl) {
          existing.profileImageUrl = roster.imageUrl;
          rosterPhotoAddedCount++;
        }
        if (!existing.storeName) existing.storeName = roster.store;
        if (!existing.storeVerification) existing.storeVerification = "official_store_roster";
        existing.sources ||= {};
        existing.sources.cityheaven_shop_rosters = {
          href: roster.href, store: roster.store, imageUrl: roster.imageUrl || null,
          reviewCount: roster.reviewCount ?? null, context: roster.context || ""
        };
        continue;
      }
      output.push({
        name: roster.name, industry: "deli", storeName: roster.store,
        storeVerification: "user_confirmed_store", profile: roster.href || null,
        profileImageUrl: roster.imageUrl || null, age: roster.age ?? null, body: roster.body || null,
        score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
        evaluatedSourceCount: 0, sourceScores: [], discoverySources: ["cityheaven_shop_rosters"],
        discoveryCount: 1, status: "公式在籍確認・評価データ不足",
        sources: { cityheaven_shop_rosters: { href: roster.href, store: roster.store,
          imageUrl: roster.imageUrl || null, reviewCount: roster.reviewCount ?? null,
          context: roster.context || "" } }
      });
      rosterAddedCount++;
    }
    console.info(JSON.stringify({ event: "cityheaven_roster_candidates_added",
      officialRosterCount: rosterRecords.length, addedCount: rosterAddedCount,
      photoAddedToExistingCount: rosterPhotoAddedCount,
      formalRankingEligible: 0 }));
    // Hide unidentifiable discovery records: every displayed cast must have both a name and a verified store name. Keep the source records untouched for future matching; this is a presentation/ranking-output filter only.
    const beforeIdentityFilterCount = output.length;
    for (let i = output.length - 1; i >= 0; i--) {
      const item = output[i];
      const castName = String(item?.name || "").trim();
      const storeName = String(item?.storeName || item?.store || item?.shopName || "").trim();
      if (!castName || !storeName || /^(?:不明|未確認|店舗名未確認|所属未確認)$/i.test(storeName)) output.splice(i, 1);
    }
    console.info(JSON.stringify({ event: "unidentified_cast_candidates_hidden", before: beforeIdentityFilterCount, visible: output.length, hidden: beforeIdentityFilterCount - output.length }));
    // Persisted user-confirmed discovery candidates are shown as unranked records.
    // They never contribute to source scores or formal ranking eligibility.
    try {
      const candidateStorageUrl = process.env.CAST_STORAGE_URL;
      const candidateStorageToken = process.env.CAST_STORAGE_API_TOKEN;
      if (candidateStorageUrl && candidateStorageToken) {
        const candidateResponse = await fetch(new URL("/v1/data/cast_candidates", candidateStorageUrl), {
          headers: { authorization: `Bearer ${candidateStorageToken}` },
          signal: AbortSignal.timeout(10000)
        });
        const candidateData = await candidateResponse.json();
        const manualCandidates = candidateData?.ok && candidateData?.found && Array.isArray(candidateData.value?.records)
          ? [...candidateData.value.records] : [];
        // User-requested initial registration: keep the newly detected Ares cast
        // visible as an unranked candidate until verified profile data is obtained.
        manualCandidates.push({
          id: "manual:ares:yume", name: "ゆめ", industry: "deli",
          storeName: "Ares(アース)☆超恋人軍団☆広島最大級!!",
          storeVerification: "user_confirmed_store",
          profile: "https://nsnn.jp/cast/69676804/", profileImageUrl: null, age: null, body: null,
          score: null, scoreEligible: false, scoreCoverage: 0,
          sourceCount: 0, evaluatedSourceCount: 0, sourceScores: [],
          reviewCount: null, discoverySources: ["user_candidate_registration"],
          discoveryCount: 1, status: "新規検出・評価データ不足",
          sources: { user_candidate_registration: {
            store: "Ares(アース)☆超恋人軍団☆広島最大級!!",
            profile: null, photo: null, reviewCount: null
          }}
        });
        // Treat a trailing descriptive 【...】 label as a display suffix, not a
        // different person. Store matching remains mandatory to avoid same-name merges.
        const identityKey = value => String(value || "").normalize("NFKC")
          .replace(/【[^】]*】/g, "")
          .replace(/[\s　（）()・～〜☆★!！]/g, "").toLowerCase();
        for (const candidate of manualCandidates) {
          const candidateName = String(candidate?.name || "").trim();
          const candidateStore = String(candidate?.storeName || "").trim();
          if (!candidateName || !candidateStore || /^(?:不明|未確認|店舗名未確認|所属未確認)$/i.test(candidateStore)) continue;
          const duplicate = output.find(item =>
            identityKey(item?.name) === identityKey(candidateName) &&
            identityKey(item?.storeName || item?.store || item?.shopName) === identityKey(candidateStore));
          if (duplicate) {
            if (!duplicate.profile && candidate.profile) duplicate.profile = candidate.profile;
            if (!duplicate.profileImageUrl && candidate.profileImageUrl) duplicate.profileImageUrl = candidate.profileImageUrl;
            duplicate.sources ||= {};
            Object.assign(duplicate.sources, candidate.sources || {});
            if (candidateName.length > String(duplicate.name || "").length) duplicate.name = candidateName;
            duplicate.discoverySources = [...new Set([...(duplicate.discoverySources || []), ...(candidate.discoverySources || [])])];
          } else {
            output.push({
              ...candidate, score: null, scoreEligible: false, scoreCoverage: 0,
              sourceCount: 0, evaluatedSourceCount: 0, sourceScores: [],
              reviewCount: null, status: "新規検出・評価データ不足"
            });
          }
        }
      }
    } catch (candidateMergeError) {
      console.warn(JSON.stringify({ event: "manual_cast_candidates_merge_failed",
        error: String(candidateMergeError?.message || candidateMergeError) }));
    }
    output.sort((a,b) => { const ac=a.reviewCount!==null&&a.reviewCount!==undefined&&a.reviewCount!==""&&Number.isFinite(Number(a.reviewCount))?Number(a.reviewCount):-1; const bc=b.reviewCount!==null&&b.reviewCount!==undefined&&b.reviewCount!==""&&Number.isFinite(Number(b.reviewCount))?Number(b.reviewCount):-1; return bc-ac || String(a.name||"").localeCompare(String(b.name||""),"ja"); });
    console.info(JSON.stringify({ event: "multi_source_ranking_eligibility_audit", candidateCount: output.length,
      eligibleCount: output.filter(item => item.scoreEligible).length,
      coverageBuckets: output.reduce((counts, item) => { const key = String(item.scoreCoverage ?? 0); counts[key] = (counts[key] || 0) + 1; return counts; }, {}),
      eligibleSamples: output.filter(item => item.scoreEligible).slice(0, 20).map(item => ({ name: item.name, score: item.score, scoreCoverage: item.scoreCoverage, sourceCount: item.sourceCount, sourceScores: item.sourceScores.map(source => ({ sourceId: source.sourceId, rank: source.rank, points: source.points })) })),
      nearEligibleSamples: output.filter(item => !item.scoreEligible && item.sourceCount >= 2).slice(0, 30).map(item => ({ name: item.name, scoreCoverage: item.scoreCoverage, sourceCount: item.sourceCount, sourceScores: item.sourceScores.map(source => ({ sourceId: source.sourceId, rank: source.rank, points: source.points })), availableSourceIds: Object.keys(item.sources || {}) })) }));
    // Return the evidence-based cast ranking as soon as source collection and scoring finish.
    // Profile-photo and store-page verification continues in this same server request;
    // the browser receives the enriched cache after progress reaches 100%.
    multiSourceProgress.percent = 90;
    multiSourceProgress.stage = "順位を先行表示・写真と店舗情報を確認中";
    multiSourceProgress.updatedAt = new Date().toISOString();
    multiSourcePartialRanking = {
      ok: results.some(x => x.ok), mode: "live-multi-source-partial",
      checkedAt: new Date().toISOString(),
      sourceStats: results.map(x => ({ id: x.id, label: x.label, ok: x.ok, fresh: x.fresh ?? null, sourceUpdatedAt: x.sourceUpdatedAt || null, recordCount: x.recordCount, advertisedTotal: x.advertisedTotal ?? null, pagesChecked: x.pagesChecked ?? null, error: x.error || null, url: x.url })),
      rankingCount: output.filter(x => x.score !== null).length, candidateCount: output.length,
      storeRankingSources: results.filter(x => x.id === "cityheaven_shop_ranking").map(x => ({
        id: x.id, label: x.label, url: x.url, ok: x.ok, recordCount: x.recordCount,
        diagnostics: x.diagnostics || null,
        records: (x.records || []).map(r => ({ name: r.name, rank: r.rank, href: r.href, reviewCount: r.reviewCount ?? null, metric: r.metric }))
      })),
      cityheavenStoreCastAudit: null, records: output, enrichmentPending: true,
      note: "順位は媒体の取得結果と照合ルールに基づく先行表示です。写真・店舗情報の本人確認はバックグラウンドで継続しています。"
    };
    if (multiSourcePartialRanking.ok) send(res, 200, multiSourcePartialRanking, origin);
    // Enrich the first 100 ranked candidates with publicly displayed profile photos
    // and explicit store affiliations. Missing/blocked images remain null.
    const profileImageCache = globalThis.__hiroshimaCastProfileCache ||= new Map();
    const normalizeStoreLabel = value => String(value || "").normalize("NFKC")
      .split("").filter(character => ![" ", "　", "（", "）", "(", ")", "「", "」", "『", "』", "【", "】", "・", "～", "〜", "☆", "★"].includes(character)).join("").toLowerCase();
    const cleanStoreLabel = value => String(value || "").normalize("NFKC")
      .replace(/^【[^】]*(?:デリヘル|メンズエステ|エステ|ソープ|ヘルス)[^】]*】\s*/, "").trim();
    const isGenericStoreLabel = value => { const normalized = cleanStoreLabel(value).normalize("NFKC").replace(/[\s　!！。、・]/g, "").toLowerCase(); return /^(?:中区デリヘル|広島デリヘル|デリヘル|メンズエステ|ソープランド|広島で評判のお店はココです)$/.test(normalized); };
    // Keep discovery-only roster portraits available after ranking-source merging.
    // Match exact display names, plus an explicitly supplied kana reading in parentheses
    // (e.g. 乙葉(おとは) -> オトハ). Never infer a reading from kanji alone.
    const rosterPhotoNameKeys = value => {
      const raw = String(value || "").normalize("NFKC");
      const keys = [normalizeName(raw)];
      const reading = raw.match(/[（(]([ぁ-ゖァ-ヺー]+)[）)]/);
      if (reading) {
        const kana = reading[1].replace(/[ぁ-ゖ]/g, character =>
          String.fromCharCode(character.charCodeAt(0) + 0x60));
        keys.push(normalizeName(kana));
      }
      return [...new Set(keys.filter(key => key && key.length >= 2))];
    };
    const rosterPortraitIndex = new Map();
    for (const source of results.filter(entry => entry.id === "fuzoku_roster")) {
      for (const record of source.records || []) {
        if (!record?.imageUrl || !record?.name || !isVerifiedImageAsset(record.imageUrl)) continue;
        for (const key of rosterPhotoNameKeys(record.name)) {
          const list = rosterPortraitIndex.get(key) || [];
          list.push(record);
          rosterPortraitIndex.set(key, list);
        }
      }
    }
    const cityHeavenRosterPhotoAudit = (sourceById.cityheaven_shop_rosters?.records || [])
      .filter(record => record?.imageUrl && isVerifiedImageAsset(record.imageUrl));
    console.info(JSON.stringify({ event: "cityheaven_roster_photo_match_audit",
      rosterRecordCount: sourceById.cityheaven_shop_rosters?.records?.length || 0,
      verifiedRosterPhotoCount: cityHeavenRosterPhotoAudit.length,
      uniqueNameCount: new Set(cityHeavenRosterPhotoAudit.map(record => normalizeName(record.name)).filter(Boolean)).size,
      samplePhotos: cityHeavenRosterPhotoAudit.slice(0, 12).map(record => ({
        name: record.name, store: record.store,
        imageHost: (() => { try { return new URL(record.imageUrl).hostname; } catch { return null; } })(),
        imagePath: (() => { try { return new URL(record.imageUrl).pathname; } catch { return null; } })()
      }))
    }));
    const rosterPhotoAudit = (results.find(entry => entry.id === "fuzoku_roster")?.records || []);
    const verifiedRosterPhotos = rosterPhotoAudit.filter(record => record?.imageUrl && isVerifiedImageAsset(record.imageUrl));
    const getUniqueRosterPhotoMatches = item => [...new Map(
      rosterPhotoNameKeys(item.name).flatMap(key => rosterPortraitIndex.get(key) || [])
        .map(record => [record.imageUrl, record])
    ).values()];
    const rosterCandidateMatches = output.filter(item => getUniqueRosterPhotoMatches(item).length === 1);
    console.info(JSON.stringify({ event: "fuzoku_roster_photo_match_audit",
      rosterRecordCount: rosterPhotoAudit.length,
      rosterRecordsWithImageUrl: rosterPhotoAudit.filter(record => record?.imageUrl).length,
      verifiedRosterPhotoCount: verifiedRosterPhotos.length,
      rosterPortraitIndexSize: rosterPortraitIndex.size,
      uniqueCandidateNameMatches: rosterCandidateMatches.length,
      sampleRosterPhotos: verifiedRosterPhotos.slice(0, 12).map(record => ({
        name: record.name, imageHost: (() => { try { return new URL(record.imageUrl).hostname; } catch { return null; } })(),
        imagePath: (() => { try { return new URL(record.imageUrl).pathname; } catch { return null; } })()
      })),
      sampleCandidateMatches: rosterCandidateMatches.slice(0, 20).map(item => ({
        candidate: item.name, rosterName: getUniqueRosterPhotoMatches(item)[0]?.name
      }))
    }));
    // Apply already-verified Fuzoku roster data before any profile-page network checks.
    // A unique exact-name portrait match is sufficient; its store label comes from
    // the roster page title, not from an inferred cast affiliation.
    let rosterPhotoAppliedCount = 0;
    let rosterStoreAppliedCount = 0;
    for (const item of output) {
      // The roster page's global title ("広島で評判のお店はココです！") is
      // not a shop affiliation. Clear that placeholder instead of treating it
      // as verified store data; retain only independently named shop records.
      if (item.storeName && isGenericStoreLabel(item.storeName)) {
        item.storeName = null;
        item.storeVerification = "not_found";
      }
      const matches = getUniqueRosterPhotoMatches(item);
      if (matches.length !== 1) continue;
      const record = matches[0];
      if (!item.profileImageUrl) {
        item.profileImageUrl = record.imageUrl;
        item.profileImageSource = record.href || "https://fuzoku.jp/hiroshimacoco/girllist/";
        rosterPhotoAppliedCount++;
      }
      if (!item.storeName && record.store && !isGenericStoreLabel(record.store) &&
          item.storeVerification !== "conflicting_sources") {
        item.storeName = record.store;
        item.storeVerification = "roster_exact_name_match";
        rosterStoreAppliedCount++;
      }
    }
    console.info(JSON.stringify({ event: "fuzoku_roster_verified_data_applied",
      rosterPhotoAppliedCount, rosterStoreAppliedCount }));
    // DTO Hiroshima cast-list fallback: fetch the directory once, then match each
    // missing-photo candidate by an exact normalized name. Never use a neighboring card.
    let dtoPhotoRosterPromise = null;
    const getDtoPhotoRoster = () => {
      if (!dtoPhotoRosterPromise) dtoPhotoRosterPromise = (async () => {
        const dtoPage = await fetchPage({ id: "dto_photo_fallback", label: "DTO広島店舗キャスト写真一覧",
          url: "https://s.dto.jp/shop/19995/gals?order=8", timeoutMs: 12000,
          fallbackUrls: ["https://r.jina.ai/https://s.dto.jp/shop/19995/gals?order=8"] });
        const $dto = dtoPage.$;
        const rows = [];
        $dto("a[href]").each((_, element) => {
          const anchor = $dto(element);
          const anchorName = anchor.text().replace(/\s+/g, " ").trim();
          const image = anchor.find("img").first();
          const alt = String(image.attr("alt") || "").replace(/^Image\\s*\\d*:\\s*/i, "").trim();
          const imageRaw = image.attr("data-src") || image.attr("data-lazy-src") ||
            image.attr("data-original") || image.attr("src") || "";
          if (!imageRaw) return;
          let imageUrl = null;
          try {
            const candidate = new URL(imageRaw, dtoPage.url);
            if (candidate.protocol === "https:" && isVerifiedImageAsset(candidate.href)) imageUrl = candidate.href;
          } catch {}
          if (!imageUrl) return;
          let href = null;
          try { href = new URL(anchor.attr("href") || "", dtoPage.url).href; } catch {}
          rows.push({ name: anchorName, alt, href, imageUrl });
        });
        return rows;
      })().catch(error => {
        console.warn(JSON.stringify({ event: "dto_photo_fallback_failed", error: String(error?.message || error) }));
        return [];
      });
      return dtoPhotoRosterPromise;
    };
    const enrichProfile = async item => {
      const sourceRecords = Object.values(item.sources || {});
      const contextStore = record => {
        const context = String(record?.context || "").replace(/\s+/g, " ").trim();
        const recordHref = String(record?.href || "");
        // Delicon card context contains area labels, not a reliable cast-to-shop
        // affiliation. Do not promote labels such as "中区デリヘル" to store names.
        return null;
      };
      const profileUrls = [...new Set([item.profile, ...sourceRecords.map(record => record?.href)]
        .filter(value => typeof value === "string" && (value.startsWith("https://") || value.startsWith("http://"))) )];
      const cityHeavenDirectory = sourceById.cityheaven_shop_ranking?.records || [];
      const cityHeavenStoreFromUrl = value => {
        try {
          const pathname = new URL(value).pathname.replace(/\/+$/, "");
          const match = pathname.match(/^(\/hiroshima\/A\d+\/A\d+\/[^/]+)(?:\/|$)/i);
          if (!match) return null;
          const shop = cityHeavenDirectory.find(candidate => {
            try { return new URL(candidate.href).pathname.replace(/\/+$/, "") === match[1]; } catch { return false; }
          });
          return shop?.name || null;
        } catch { return null; }
      };
      // Use CityHeaven's official shop-roster profiles as an additional exact identity
      // source. Prefer unique physical-profile/signature matches; never guess from a
      // duplicated display name.
      const cityHeavenRoster = sourceById.cityheaven_shop_rosters?.records || [];
      const candidateNameKey = normalizeName(item.name);
      // Store-first identity resolution: only compare a cast against profiles
      // from the same explicitly verified shop. This rule applies to every cast,
      // not to a hand-maintained list of individual profile URLs.
      const candidateStoreKeys = new Set([
        item.storeName,
        ...sourceRecords.map(record => record?.store || record?.storeName || record?.shopName)
      ].filter(value => typeof value === "string" && value.trim())
        .map(normalizeStoreLabel).filter(value => value && value.length >= 3));
      const rosterStoreMatches = record => {
        const rosterStoreKey = normalizeStoreLabel(record?.store || "");
        return rosterStoreKey.length >= 3 && [...candidateStoreKeys].some(key =>
          key === rosterStoreKey || key.startsWith(rosterStoreKey) || rosterStoreKey.startsWith(key));
      };
      const candidateSignature = item.identitySignature || null;
      const candidateBodySignature = item.identityBodySignature || null;
      const signatureMatches = candidateSignature
        ? cityHeavenRoster.filter(record => rosterStoreMatches(record) && identitySignature(record.context) === candidateSignature)
        : [];
      const bodySignatureMatches = !signatureMatches.length && candidateBodySignature
        ? cityHeavenRoster.filter(record => rosterStoreMatches(record) && bodySignature(record.context) === candidateBodySignature)
        : [];
      // A display-name-only merge is not enough to attach a shop roster profile:
      // two different shops can have casts with the same stage name. Require an
      // independent age/body identity match before allowing exact-name fallback.
      const hasStrongIdentityMatch = (item.identityMatchMethods || []).some(method =>
        method !== "normalized_name");
      const exactNameMatches = hasStrongIdentityMatch ? [...new Map(cityHeavenRoster
        .filter(record => normalizeName(record.name) === candidateNameKey && rosterStoreMatches(record))
        .map(record => [record.href || (record.name + "|" + record.store), record])).values()] : [];
      // Promotional display suffixes can make a verified shop-roster name look
      // different (e.g. "いちご★プレミアム☆彡" vs roster name "いちご").
      // Permit a prefix match only when the source independently confirms the
      // same shop, the roster match is unique, and the portrait filename ID
      // exactly equals that roster profile's girlid.
      const promotionalStoreMatches = [...new Map(cityHeavenRoster
        .filter(record => {
          const rosterName = normalizeName(record?.name);
          if (!rosterName || rosterName.length < 2 || !candidateNameKey.startsWith(rosterName) ||
              !record?.href || !record?.imageUrl || !isVerifiedImageAsset(record.imageUrl) ||
              ![...candidateStoreKeys].some(candidateStoreKey => { const rosterStoreKey = normalizeStoreLabel(record.store); return rosterStoreKey.length >= 3 && (candidateStoreKey === rosterStoreKey || candidateStoreKey.startsWith(rosterStoreKey)); })) return false;
          try {
            const profileId = String(record.href).match(/girlid-(\d+)/i)?.[1];
            const imagePath = new URL(record.imageUrl).pathname;
            const imageId = (imagePath.split("/").pop() || "").match(/^gr(?:dr|pe|pb)0*(\d+)/i)?.[1];
            return !!profileId && imageId === profileId;
          } catch { return false; }
        })
        .map(record => [record.href, record])).values()];
      const cityHeavenRosterMatches = signatureMatches.length === 1 ? signatureMatches
        : bodySignatureMatches.length === 1 ? bodySignatureMatches
        : !signatureMatches.length && !bodySignatureMatches.length && exactNameMatches.length === 1 ? exactNameMatches
        : !signatureMatches.length && !bodySignatureMatches.length && !exactNameMatches.length && promotionalStoreMatches.length === 1 ? promotionalStoreMatches
        : [];
      const cityHeavenRosterStores = [...new Set(cityHeavenRosterMatches
        .map(record => cleanStoreLabel(record.store)).filter(value => value && !isGenericStoreLabel(value)))];
      const cityHeavenRosterImages = [...new Set(cityHeavenRosterMatches
        .filter(record => record.imageUrl && isVerifiedImageAsset(record.imageUrl))
        .map(record => record.imageUrl))];
      // Do not transfer an affiliation across candidates joined only by a
      // normalized display name. Keep store labels only when identity was
      // independently corroborated by age/body measurements or profile identity.
      const trustedSourceStoreNames = hasStrongIdentityMatch
        ? sourceRecords.map(record => cleanStoreLabel(record?.store || record?.storeName || record?.shopName || contextStore(record)))
        : [];
      const storeNames = [...new Set([
        ...trustedSourceStoreNames,
        ...profileUrls.map(cityHeavenStoreFromUrl),
        ...(cityHeavenRosterStores.length === 1 ? cityHeavenRosterStores : [])
      ].map(value => value ? cleanStoreLabel(value) : null).filter(value => value && !isGenericStoreLabel(value)))];
      const normalizedStores = [...new Set(storeNames.map(normalizeStoreLabel))];
      const pathStore = profileUrls.map(cityHeavenStoreFromUrl).find(Boolean) || null;
      item.storeName = normalizedStores.length === 1 ? storeNames[0] : null;
      item.storeVerification = pathStore && normalizedStores.length === 1 ? "profile_store_path" : normalizedStores.length === 1 ? "source_explicit" : normalizedStores.length > 1 ? "conflicting_sources" : "not_found";
      const profileHostPriority = url => {
        try {
          const host = new URL(url).hostname;
          if (host.endsWith("nsnn.jp")) return 1;
          if (host.endsWith("cityheaven.net")) return 2;
          if (host.endsWith("fucolle.com")) return 3;
          if (host.endsWith("delicon.jp")) return 4;
          if (host.endsWith("fuzoku.jp")) return 5;
          return 6;
        } catch { return 9; }
      };
      profileUrls.sort((a, b) => profileHostPriority(a) - profileHostPriority(b));
      const preferredProfileUrl = profileUrls[0] || null;
      // Preserve a previously verified roster portrait while looking up only
      // the missing affiliation. A failed profile-page request must not erase it.
      // Use a roster thumbnail only when the source record itself names this exact cast.
      // Never borrow an arbitrary image from another source record: it may be a shop banner.
      // Match exact profile URLs against both the Fuzoku and CityHeaven shop rosters.
      // This recovers portraits even when roster display names contain nicknames,
      // symbols, or suffixes that differ from the cross-source candidate name.
      const rosterByExactProfile = [
        ...(results.find(entry => entry.id === "fuzoku_roster")?.records || []),
        ...(sourceById.cityheaven_shop_rosters?.records || [])
      ];
      const canonicalProfilePath = value => {
        try {
          return new URL(value).pathname.replace(/\/movie\/?$/i, "").replace(/\/+$/, "") || "/";
        } catch { return null; }
      };
      const exactRosterProfileMatch = profileUrls.map(value => {
        try {
          const url = new URL(value);
          const path = canonicalProfilePath(value);
          const matches = rosterByExactProfile.filter(record => {
            try {
              const candidate = new URL(record.href);
              return candidate.hostname.toLowerCase() === url.hostname.toLowerCase() &&
                canonicalProfilePath(record.href) === path &&
                record.imageUrl && isVerifiedImageAsset(record.imageUrl);
            } catch { return false; }
          });
          const uniqueImages = [...new Map(matches.map(record => [record.imageUrl, record])).values()];
          return uniqueImages.length === 1 ? uniqueImages[0] : null;
        } catch { return null; }
      }).find(Boolean) || null;
      // Also match CityHeaven portraits by the numeric girlid, even when the
      // ranking display name has promotional suffixes (e.g. "いちご★プレミアム☆彡").
      // Require the profile URL ID and portrait filename ID to agree exactly.
      const profileIds = new Set(profileUrls
        .map(value => String(value).match(/(?:girlid-|[?&]girlid=)(\d+)/i)?.[1])
        .filter(Boolean));
      const exactRosterIdMatches = [...new Map(rosterByExactProfile
        .filter(record => {
          if (!record?.imageUrl || !isVerifiedImageAsset(record.imageUrl)) return false;
          try {
            const profileId = String(record.href || "").match(/girlid-(\d+)/i)?.[1];
            const imageUrl = new URL(record.imageUrl);
            const filenameId = (imageUrl.pathname.split("/").pop() || "").match(/^gr(?:dr|pe|pb)0*(\d+)/i)?.[1];
            return !!profileId && profileIds.has(profileId) && filenameId === profileId;
          } catch { return false; }
        })
        .map(record => [record.imageUrl, record])).values()];
      const exactRosterIdMatch = exactRosterIdMatches.length === 1 ? exactRosterIdMatches[0] : null;
      const sourcePhotoMatches = Object.entries(item.sources || {}).flatMap(([sourceId, record]) => {
        if (typeof record?.imageUrl !== "string" || !isVerifiedImageAsset(record.imageUrl) ||
            typeof record?.name !== "string") return [];
        const exactNameMatch = normalizeName(record.name) === normalizeName(item.name);
        const signature = identitySignature(record.context);
        const bodyKey = bodySignature(record.context);
        const uniqueSignatureMatch = !!(signature && signature === item.identitySignature &&
          signatureCountsBySource[sourceId]?.get(signature) === 1);
        const uniqueBodyMatch = !!(bodyKey && bodyKey === item.identityBodySignature &&
          bodySignatureCountsBySource[sourceId]?.get(bodyKey) === 1);
        const recordStoreKey = normalizeStoreLabel(record?.store || record?.storeName || record?.shopName || "");
        const sameVerifiedStore = recordStoreKey.length >= 3 && [...candidateStoreKeys].some(key =>
          key === recordStoreKey || key.startsWith(recordStoreKey) || recordStoreKey.startsWith(key));
        return sameVerifiedStore && (exactNameMatch || uniqueSignatureMatch || uniqueBodyMatch) ? [record] : [];
      });
      const uniqueSourcePhotoMatches = [...new Map(sourcePhotoMatches.map(record => [record.imageUrl, record])).values()];
      // Do not pick an arbitrary portrait when the same normalized name belongs
      // to multiple shop profiles; require one unique image or an exact profile URL.
      const matchedCastPhoto = (uniqueSourcePhotoMatches.length === 1 ? uniqueSourcePhotoMatches[0] : null)
        || exactRosterProfileMatch || exactRosterIdMatch || (() => {
        const matches = getUniqueRosterPhotoMatches(item);
        // If duplicate roster names point to the same portrait, the image is still
        // unambiguous; do not discard it merely because multiple profile URLs exist.
        const uniqueImages = matches;
        return uniqueImages.length === 1 ? uniqueImages[0] : null;
      })();
      const cityHeavenRosterImage = cityHeavenRosterImages.length === 1 ? cityHeavenRosterImages[0] : null;
      if (item.storeVerification !== "conflicting_sources" &&
          (matchedCastPhoto || cityHeavenRosterImage)) {
        try {
          const photoUrl = new URL(matchedCastPhoto?.imageUrl || cityHeavenRosterImage);
          if (photoUrl.protocol === "https:" && !/\.svg$/i.test(photoUrl.pathname) &&
              !/(?:^|[/_-])(?:logo|icon|badge|rank|movie|banner)(?:[/_.-]|$)/i.test(photoUrl.pathname)) {
            item.profileImageUrl = photoUrl.href;
            item.profileImageSource = matchedCastPhoto?.href || cityHeavenRosterMatches[0]?.href || preferredProfileUrl || null;
          }
        } catch {}
      }
      if (item.profileImageUrl && item.storeName) return;
      const allowedHosts = ["cityheaven.net", "fuzoku.jp", "nsnn.jp", "delicon.jp", "estama.jp", "fucolle.com", "cvnk.jp", "bestcastdata.jp", "undernavi.com", "dto.jp", "yoasobi-heaven.com"];
      // A cast can have several independent public profile links. If the preferred
      // page has no portrait, try up to three other source pages instead of stopping
      // at the first URL. Keep the portrait checks strict on every page.
      for (const profileUrl of profileUrls.slice(0, 3)) {
      let parsed;
      try { parsed = new URL(profileUrl); } catch { continue; }
      if (!["http:", "https:"].includes(parsed.protocol)) continue;
      if (!allowedHosts.some(host => parsed.hostname === host || parsed.hostname.endsWith("." + host))) continue;
      const cached = profileImageCache.get(profileUrl);
      if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
        // Cache entries are created only after the current strict identity/store checks.
        // Reuse both positive and negative results for this refresh window to avoid
        // downloading the same blocked or already-verified profile repeatedly.
        if (!item.storeName && cached.storeName && item.storeVerification !== "conflicting_sources") {
          item.storeName = cached.storeName;
          item.storeVerification = "profile_cache_verified";
        }
        item.profileReasons = cached.profileReasons || [];
        item.profilePageTitle = cached.pageTitle || null;
        if (cached.imageUrl && item.storeVerification !== "conflicting_sources") {
          item.profileImageUrl = cached.imageUrl;
          item.profileImageSource = profileUrl;
        }
        if (cached.imageUrl && item.storeName) return;
        // A cached miss skips only this URL; continue to the next independent profile source.
        continue;
      }
      if (item.profileImageUrl && item.storeName) return;
      try {
        let html = "";
        try {
          const response = await fetch(profileUrl, { signal: AbortSignal.timeout(6000), headers: {
            "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
            "accept": "text/html,application/xhtml+xml"
          }});
          if (response.ok) {
            const directHtml = await response.text();
            if (directHtml.length >= 1000 && directHtml.length <= 4000000 &&
                !/Performing security verification|Just a moment\\.\\.\\.|challenges\\.cloudflare\\.com/i.test(directHtml)) html = directHtml;
          }
        } catch {}
        // Some public cast-profile pages block server-side clients but are readable
        // through Jina Reader. Convert its Markdown image/link syntax for the same
        // strict portrait-CDN and cast-identity checks below.
        if (!html && ["cityheaven.net", "nsnn.jp", "fuzoku.jp", "undernavi.com", "dto.jp", "yoasobi-heaven.com"].some(host =>
          parsed.hostname === host || parsed.hostname.endsWith("." + host))) {
          const readerResponse = await fetch("https://r.jina.ai/" + profileUrl, { signal: AbortSignal.timeout(7000), headers: {
            "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
            "accept": "text/plain"
          }});
          if (!readerResponse.ok) throw new Error("profile_reader_http_" + readerResponse.status);
          const markdown = await readerResponse.text();
          if (markdown.length < 500 || markdown.length > 4000000) throw new Error("profile_reader_size_invalid");
          html = markdown.split(/\r?\n/).map(line => "<p>" + line
            .replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+[^)]*)?\)/g, '<img alt="$1" src="$2">')
            .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)(?:\s+[^)]*)?\)/g, '<a href="$2">$1</a>') + "</p>").join("\n");
        }
        if (!html || html.length < 500 || html.length > 4000000) throw new Error("profile_html_size_invalid");
        const page = cheerio.load(html);
        const pageTitle = page("title").first().text().trim();
        const ogTitle = page('meta[property="og:title"]').attr("content") || pageTitle;
        const metaImage = page('meta[property="og:image"]').attr("content") || page('meta[name="twitter:image"]').attr("content") || page('meta[property="twitter:image"]').attr("content");
        // Accept a portrait when its alt text names the cast, it is a dedicated
        // CityHeaven girl asset, or the individual profile title independently
        // identifies this exact cast. This recovers pages with blank image alt text
        // while still rejecting generic banners and logos.
        const castName = String(item.name || "").trim();
        const titlePrefix = String(ogTitle).split(/[｜|]/)[0].trim();
        const titleCastName = titlePrefix.replace(/^.*[」』】]\s*/, "").replace(/\s*[（(]\d{1,2}歳[）)]\s*$/, "").trim();
        const isExactProfileTitleMatch = !!castName && normalizeName(titleCastName) === normalizeName(castName);
        const matchingImages = [];
        const isCityHeavenCastProfile = parsed.hostname.endsWith("cityheaven.net") && /girlid-\d+/i.test(parsed.pathname);
        // NSNN individual cast pages may expose the portrait only through og:image.
        // Require both the dedicated /cast/ID route and an exact cast-name title match.
        const nsnnTitle = String(ogTitle).split(/[｜|]/)[0].trim();
        const nsnnTitleName = nsnnTitle
          .replace(/\s*[（(]\d{1,2}(?:歳)?[）)]\s*$/, "")
          .replace(/(?:新人|新着|NEW)$/i, "")
          .trim();
        const nsnnTitleAge = nsnnTitle.match(/[（(](\d{1,2})(?:歳)?[）)]/)?.[1] || null;
        // NSNN sometimes appends a status suffix such as "新人" to the official
        // cast name. Accept that suffix only on a dedicated /cast/ID page and
        // only when the age printed in that page title also matches the candidate.
        const nsnnIdentityName = value => normalizeName(String(value || "").replace(/【[^】]*】/g, "").trim());
        const isExactNsnnCastProfile = parsed.hostname === "nsnn.jp" &&
          /\/cast\/\d+\/?$/i.test(parsed.pathname) &&
          nsnnIdentityName(nsnnTitleName) === nsnnIdentityName(castName) &&
          (!item.age || !nsnnTitleAge || Number(nsnnTitleAge) === Number(item.age));
        page("img").each((_, element) => {
          const image = page(element);
          const alt = (image.attr("alt") || "").replace(/^Image\s*\d*:\s*/i, "").trim();
          // Collect lazy-load and responsive-image attributes before placeholder src.
          const imageCandidates = [
            image.attr("data-lazy-src"), image.attr("data-original-src"),
            image.attr("data-src"), image.attr("data-lazy-srcset"),
            image.attr("data-original"), image.attr("data-srcset"),
            image.attr("srcset"), image.attr("src")
          ].flatMap(value => {
            if (!value) return [];
            if (value.includes(",") || /\s+\d+(?:\.\d+)?x/.test(value)) {
              return value.split(",").map(part => part.trim().split(/\s+/)[0]).filter(Boolean);
            }
            return [value.trim()];
          });
          if (!imageCandidates.length || /(?:logo|icon|badge|rank|movie|banner|shop)/i.test(image.attr("class") || "")) return;
          const exactAltMatch = !!(castName && alt && normalizeName(alt) === normalizeName(castName));
          for (const src of imageCandidates) {
            let verifiedCityHeavenPortrait = false;
            if (isCityHeavenCastProfile) {
              try {
                const candidate = new URL(src, profileUrl);
                verifiedCityHeavenPortrait = isVerifiedImageAsset(candidate.href) &&
                  ["img.cityheaven.net", "img2.cityheaven.net"].includes(candidate.hostname.toLowerCase());
              } catch {}
            }
            // An exact cast-name page title is an identity anchor when image alt text is blank.
            // A dedicated NSNN /cast/ID page whose title matches this cast is
            // also a valid identity anchor for its own portrait, even when alt is blank.
            if (exactAltMatch || verifiedCityHeavenPortrait || isExactProfileTitleMatch || isExactNsnnCastProfile) {
              try {
                const candidate = new URL(src, profileUrl);
                if (isVerifiedImageAsset(candidate.href)) matchingImages.push(candidate.href);
              } catch {}
            }
          }
        });
        // On an individual CityHeaven girlid page, accept only its dedicated
        // girl-photo CDN path from social metadata; generic shop banners are rejected.
        if (isCityHeavenCastProfile && metaImage) {
          try {
            const candidate = new URL(metaImage, profileUrl);
            if (isVerifiedImageAsset(candidate.href) &&
                ["img.cityheaven.net", "img2.cityheaven.net"].includes(candidate.hostname.toLowerCase()) &&
                (candidate.pathname.includes("/img/girls/") || candidate.pathname.includes("/img/girl/"))) matchingImages.push(candidate.href);
          } catch {}
        }
        // NSNN og:image is accepted only when the individual profile page title
        // independently confirms the exact cast name; generic/shop previews fail.
        if (isExactNsnnCastProfile && metaImage) {
          try {
            const candidate = new URL(metaImage, profileUrl);
            if (isVerifiedImageAsset(candidate.href)) matchingImages.push(candidate.href);
          } catch {}
        }
        const rawImage = [...new Set(matchingImages)][0] || null;
        const imageUrl = rawImage;
        const fucolleStore = page('a[href*="/shop/shop"]').first().text().replace(/\s+/g, " ").trim() || null;
        // NSNN profile title format: cast name | official shop name（area）...
        const nsnnTitleStore = parsed.hostname.endsWith("nsnn.jp")
          ? (pageTitle.split(/[｜|]/)[1] || "").replace(/[（(](?:広島|流川|薬研堀).*$/, "").replace(/のNN・NS情報.*$/, "").trim() || null
          : null;
        const cityHeavenTitleStore = parsed.hostname.endsWith("cityheaven.net")
          ? (pageTitle.match(/】\s*([^｜|]+?)\s*-\s*[^｜|]+(?:｜|$)/)?.[1] || "").trim() || null
          : null;
        let cityHeavenStore = null;
        page('a[href*="/hiroshima/A3401/A340101/"]').each((_, element) => {
          const href = page(element).attr("href") || "";
          const label = page(element).text().replace(/\s+/g, " ").trim();
          try {
            const parts = new URL(href, profileUrl).pathname.split("/").filter(Boolean);
            const genericArea = /(?:区|広島市)\s*(?:デリヘル|エステ|ソープ|ヘルス)/.test(label) || /^(?:広島市|中区|南区|西区|東区|安佐南区|安佐北区|佐伯区|安芸区|府中町)$/.test(label);
            if (!cityHeavenStore && parts.length >= 4 && label.length >= 2 && !genericArea && !/girlid-|reviews|ranking/.test(href)) cityHeavenStore = label;
          } catch {}
        });
        const storeFromProfile = [nsnnTitleStore, fucolleStore, cityHeavenTitleStore, cityHeavenStore,
          page('a[href*="/shops/"]').first().text().replace(/\s+/g, " ").trim()]
          .map(cleanStoreLabel).find(value => value && !isGenericStoreLabel(value)) || null;
        const quotedStore = parsed.hostname.endsWith("cityheaven.net") ? null :
          pageTitle.match(/[「『【]([^」』】]{2,60})[」』】]/)?.[1]?.trim() || null;
        // A generic page-title prefix is not proof of a store name.
        const storeFromTitle = [storeFromProfile, quotedStore].map(cleanStoreLabel).find(value => value && !isGenericStoreLabel(value)) || null;
        const pageText = page("body").text().replace(/\s+/g, " ").trim();
        const extractProfileSection = (startLabel, endLabel) => {
          const start = pageText.indexOf(startLabel);
          if (start < 0) return null;
          const from = start + startLabel.length;
          const end = pageText.indexOf(endLabel, from);
          const value = pageText.slice(from, end < 0 ? from + 180 : end).trim().slice(0, 150);
          if (!value || /プレイ|性感|サービス|性器|性交|挿入/.test(value)) return null;
          return value;
        };
        const profileReasons = [
          { label: "容姿・雰囲気（店舗紹介文）", text: extractProfileSection("容姿（スタイル）について", "性格・雰囲気について") },
          { label: "性格・接客（店舗紹介文）", text: extractProfileSection("性格・雰囲気について", "総合評価") }
        ].filter(reason => reason.text);
        const profileStoreName = item.storeName || storeFromProfile || storeFromTitle;
        const result = { at: Date.now(),
          imageUrl,
          storeName: profileStoreName, profileReasons, pageTitle };
        profileImageCache.set(profileUrl, result);
        if (result.imageUrl) {
          item.profileImageUrl = result.imageUrl;
          item.profileImageSource = profileUrl;
        }
        if (!item.storeName && result.storeName && item.storeVerification !== "conflicting_sources") {
          item.storeName = result.storeName;
          item.storeVerification = storeFromProfile ? "profile_store_link" : "profile_title_candidate";
        }
        item.profileReasons = result.profileReasons;
        item.profilePageTitle = pageTitle;
      } catch {
        profileImageCache.set(profileUrl, { at: Date.now(), imageUrl: null, storeName: item.storeName || null });
      }
      if (item.profileImageUrl) break;
      }
      // Last-resort DTO roster lookup, only when the page explicitly labels the
      // portrait with this exact cast name (or the linked card text is an exact match).
      if (!item.profileImageUrl) {
        const dtoRows = await getDtoPhotoRoster();
        const exact = dtoRows.filter(row =>
          (row.alt && normalizeName(row.alt) === normalizeName(item.name)) ||
          (row.name && normalizeName(row.name) === normalizeName(item.name)));
        const uniqueImages = [...new Set(exact.map(row => row.imageUrl))];
        if (uniqueImages.length === 1) {
          item.profileImageUrl = uniqueImages[0];
          item.profileImageSource = exact[0].href || "https://s.dto.jp/shop/19995/gals?order=8";
        }
      }
    };
    // Re-check only missing profile details. Casts that already have both a
    // verified portrait and a store affiliation do not need another network visit.
    // This keeps the full candidate list intact while avoiding hundreds of redundant
    // profile-page requests on every ranking refresh.
    const profileTargets = output.filter(item =>
      !item.storeName &&
      (item.profile || Object.values(item.sources || {}).some(record => record?.href))
    );
    const profileAlreadyComplete = output.length - profileTargets.length;
    multiSourceProgress.percent = 91;
    multiSourceProgress.stage = profileTargets.length
      ? `写真・店舗情報の不足分を確認中（既存確認済み${profileAlreadyComplete}件／対象${profileTargets.length}件）`
      : `写真・店舗情報は確認済み（${profileAlreadyComplete}件）`;
    multiSourceProgress.updatedAt = new Date().toISOString();
    // Keep the full cast-photo audit while using a moderate bounded queue.
    // Verified and failed profile lookups are cached for one hour, so each profile
    // is fetched at most once per refresh window instead of being retried by every cast.
    for (let index = 0; index < profileTargets.length; index += 24) {
      const batch = profileTargets.slice(index, index + 24);
      await mapWithConcurrency(batch, 8, enrichProfile);
      multiSourceProgress.percent = profileTargets.length
        ? 91 + Math.round((index + batch.length) / profileTargets.length * 5) : 96;
      multiSourceProgress.stage = `写真・店舗情報を補完中（${Math.min(index + batch.length, profileTargets.length)}/${profileTargets.length}件）`;
      multiSourceProgress.updatedAt = new Date().toISOString();
    }
    const imageItems = output.filter(item => item.profileImageUrl);
    const storeItems = output.filter(item => item.storeName);
    console.info(JSON.stringify({ event: "multi_source_profile_enrichment",
      targetCount: profileTargets.length, imageCount: imageItems.length, storeCount: storeItems.length,
      profileReasonCount: output.filter(item => item.profileReasons?.length).length,
      imageSamples: imageItems.map(item => ({ name: item.name, storeName: item.storeName,
        imageHost: (() => { try { return new URL(item.profileImageUrl).hostname; } catch { return null; } })(),
        imagePath: (() => { try { return new URL(item.profileImageUrl).pathname.slice(0, 180); } catch { return null; } })(),
        sourceHost: (() => { try { return new URL(item.profileImageSource || "").hostname; } catch { return null; } })() })),
      storeSamples: storeItems.slice(0, 12).map(item => ({ name: item.name, storeName: item.storeName, verification: item.storeVerification, pageTitle: item.profilePageTitle || null })),
      missingStoreSamples: profileTargets.filter(item => !item.storeName).slice(0, 12).map(item => ({ name: item.name, profileHost: (() => { try { return new URL(item.profile || Object.values(item.sources || {}).find(record => record?.href)?.href).hostname; } catch { return null; } })(), pageTitle: item.profilePageTitle || null })),
      missingImageSamples: profileTargets.filter(item => !item.profileImageUrl).slice(0, 12).map(item => ({ name: item.name, profileHost: (() => { try { return new URL(item.profile || Object.values(item.sources || {}).find(record => record?.href)?.href).hostname; } catch { return null; } })() })),
      missingImageSamples: profileTargets.filter(item => !item.profileImageUrl).slice(0, 12).map(item => ({ name: item.name, profileHost: (() => { try { return new URL(item.profile || Object.values(item.sources || {}).find(record => record?.href)?.href).hostname; } catch { return null; } })() })) }));
    const beforeStoreFilterCount = output.length;
    const isPachipocchariCast = item => {
      const storeValues = [item.storeName, item.shopName, item.store,
        ...Object.values(item.sources || {}).map(record => record?.storeName || record?.shopName || record?.store)]
        .filter(value => typeof value === "string");
      return storeValues.some(value => /ぽっちゃり/.test(value.normalize("NFKC")));
    };
    const visibleOutput = output.filter(item => !isPachipocchariCast(item));
    const excludedPachipocchariCount = beforeStoreFilterCount - visibleOutput.length;
    output.splice(0, output.length, ...visibleOutput);
    console.info(JSON.stringify({ event: "pachipocchari_store_filter",
      beforeCount: beforeStoreFilterCount, retainedCount: output.length,
      excludedPachipocchariCount,
      retainedWithoutVerifiedStoreCount: output.filter(item =>
        !item.storeName || item.storeVerification === "conflicting_sources").length }));
    const rankingCount = output.filter(x => x.score !== null).length;
    // Cross-check only explicit cast-to-store affiliations against the CityHeaven
    // shop directory. This is an audit/discovery aid, never a cast ranking signal.
    const normalizeStoreForMatch = value => String(value || "").normalize("NFKC")
      .replace(/(?:広島|広島市|広島店|本店|支店|\s|　|[（）()「」『』【】［］・～〜☆★])/g, "")
      .replace(/(?:グループ|GROUP)$/i, "").toLowerCase();
    const cityShops = (sourceById.cityheaven_shop_ranking?.records || []).map(shop => ({
      ...shop, normalized: normalizeStoreForMatch(shop.name)
    })).filter(shop => shop.normalized.length >= 3);
    const explicitStoreCastRecords = [
      ...results.flatMap(source => (source.records || [])
        .filter(record => typeof record.store === "string" && record.store.trim() && !isGenericStoreLabel(record.store))
        .map(record => ({ sourceId: source.id, name: record.name, store: record.store, href: record.href || null }))),
      ...output.filter(item => item.storeVerification === "profile_store_path" && item.storeName)
        .map(item => ({ sourceId: "cityheaven_profile_url", name: item.name, store: item.storeName, href: item.profile || Object.values(item.sources || {}).find(record => record?.href)?.href || null })),
      ...(sourceById.cityheaven_shop_rosters?.records || []).map(record =>
        ({ sourceId: "cityheaven_shop_rosters", name: record.name, store: record.store, href: record.href || null }))
    ];
    const cityheavenStoreCastMatches = explicitStoreCastRecords.map(cast => {
      const key = normalizeStoreForMatch(cast.store);
      if (key.length < 3) return null;
      const exact = cityShops.filter(shop => shop.normalized === key);
      const contains = exact.length ? exact : cityShops.filter(shop =>
        Math.min(shop.normalized.length, key.length) >= 3 &&
        (shop.normalized.includes(key) || key.includes(shop.normalized)));
      if (contains.length !== 1) return { sourceId: cast.sourceId, castName: cast.name,
        reportedStore: cast.store, matchStatus: contains.length ? "ambiguous" : "unmatched",
        candidateShops: contains.slice(0, 5).map(shop => ({ name: shop.name, rank: shop.rank })) };
      const shop = contains[0];
      return { sourceId: cast.sourceId, castName: cast.name, castHref: cast.href,
        reportedStore: cast.store, matchStatus: exact.length ? "exact_store_name" : "unique_name_containment",
        cityheavenShop: shop.name, cityheavenShopRank: shop.rank, cityheavenShopHref: shop.href };
    }).filter(Boolean);
    const cityheavenStoreCastAudit = {
      explicitStoreCastRecordCount: explicitStoreCastRecords.length,
      matchedCount: cityheavenStoreCastMatches.filter(x => x.matchStatus === "exact_store_name" || x.matchStatus === "unique_name_containment").length,
      unmatchedCount: cityheavenStoreCastMatches.filter(x => x.matchStatus === "unmatched").length,
      ambiguousCount: cityheavenStoreCastMatches.filter(x => x.matchStatus === "ambiguous").length,
      matches: cityheavenStoreCastMatches
    };
    console.info(JSON.stringify({ event: "cityheaven_store_cast_audit", ...cityheavenStoreCastAudit }));
    multiSourceProgress.percent = 97;
    multiSourceProgress.stage = "総合評価・ランキングを集計中";
    multiSourceProgress.updatedAt = new Date().toISOString();
    const payload = { ok: results.some(x => x.ok), mode: "live-multi-source",
      checkedAt: new Date().toISOString(), sourceStats: results.map(x => ({ id: x.id, label: x.label, ok: x.ok, fresh: x.fresh ?? null, sourceUpdatedAt: x.sourceUpdatedAt || null, recordCount: x.recordCount, advertisedTotal: x.advertisedTotal ?? null, pagesChecked: x.pagesChecked ?? null, error: x.error || null, url: x.url })),
      rankingCount, candidateCount: output.length, ambiguousNameGroups: ambiguousNames,
      // Store-level rankings are exposed independently; never merged into cast scores.
      storeRankingSources: results.filter(x => x.id === "cityheaven_shop_ranking").map(x => ({
        id: x.id, label: x.label, url: x.url, ok: x.ok, recordCount: x.recordCount,
        diagnostics: x.diagnostics || null,
        records: (x.records || []).map(r => ({ name: r.name, rank: r.rank, href: r.href,
          reviewCount: r.reviewCount ?? null, metric: r.metric }))
      })),
      cvnkMatchAudit: cvnkMatchSummary, cityheavenStoreCastAudit, sourceOverlapAudit, records: output,
      scoring: { industry: "deli", minimumSources: 3, minimumCoverage: 60, weights: { delicon: 10, fuzoku_repeat: 30, fuzoku_reviews: 5, panecheck_reviews: 5, fucolle_casts: 20, cvnk_casts: 10, miss_heaven_2026: 20 }, excludedSources: { bestcast: "業種区分を確実に判定できないためデリヘルランキングから除外" }, policy: "CityHeaven公式ミスヘブン総選挙2026のユーザー投票結果を最重要の独立指標（20%）として採用し、店舗側が作成する掲載ランキングとは別種の評価として扱う。公式結果の個人順位のみを使用し、店舗順位はキャスト得点に使用しない。デリヘル所属が公式結果上で明示確認できるキャストだけをデリヘルページへ反映し、ソープ・エステを混在させない。その他にデリヘルリストの直近7日人気、風俗じゃぱんの店舗内リピート順位とキャスト別口コミ件数（同一媒体のため独立媒体数は1として扱う）、パネマジチェッカーのデリヘル口コミ件数、フーコレの広島デリヘル人気順位、CVNKのデリヘル口コミ件数を照合。CVNKは口コミ件数を媒体内順位に換算して使用し、編集部おすすめ等の評価は使用しない。各媒体内で百分位換算し、独立3媒体以上かつ配点カバー率60%以上を満たす場合のみ正式な総合点を算出。基準未満は総合順位対象外とし、取得済み媒体だけで重みを再正規化した部分点を表示しない。公開更新日が不明な媒体は不明と表示し、取得失敗や欠測を0件扱いしない。在籍一覧の口コミ件数は参考順位として使用し、リピート順位と同一媒体にまとめて独立媒体数を二重計上しない。口コミ件数のない在籍情報は候補発見・在籍確認専用。" },
      note: "取得できなかった媒体は欠測扱い。0件・未掲載と同一視せず、既存データへの書き込みは行わない。"
    };
    // Persist the shared cast dataset before reporting 100% completion.
    // The browser/workflow may start the official-review phase as soon as this
    // progress flag reaches 100, so it must never race the D1 snapshot write.
    let sharedCastDataSaved = false;
    // Persist the shared cast dataset from the API server itself. This must not
    // depend on a visitor opening the browser ranking page first.
    if (Array.isArray(payload.records) && payload.records.length) {
      const storageUrl = process.env.CAST_STORAGE_URL;
      const storageToken = process.env.CAST_STORAGE_API_TOKEN;
      if (storageUrl && storageToken) {
        try {
          const endpoint = new URL("/v1/data/casts", storageUrl);
          const reviewCountsEndpoint = new URL("/v1/data/cityheaven_review_counts", storageUrl);
          const headers = { authorization: `Bearer ${storageToken}` };
          const existingResponse = await fetch(endpoint, { headers, signal: AbortSignal.timeout(15000) });
          if (existingResponse.ok) {
            const existing = await existingResponse.json();
            const separatelyStoredOfficialCounts = new Map();
            try {
              const reviewCacheResponse = await fetch(reviewCountsEndpoint, { headers, signal: AbortSignal.timeout(12000) });
              if (reviewCacheResponse.ok) {
                const reviewCache = await reviewCacheResponse.json();
                for (const row of Array.isArray(reviewCache.value?.records) ? reviewCache.value.records : []) {
                  if (row?.profileKey && row.reviewCount !== null && row.reviewCount !== undefined && row.reviewCount !== "" && Number.isFinite(Number(row.reviewCount))) {
                    separatelyStoredOfficialCounts.set(String(row.profileKey), { reviewCount: Number(row.reviewCount), reviewCountHref: row.reviewCountHref || null, reviewCountLastVerifiedAt: row.reviewCountLastVerifiedAt || null });
                  }
                }
              }
            } catch (reviewCacheError) {
              console.log(JSON.stringify({ event: "cityheaven_review_count_ledger_read_failed", error: String(reviewCacheError?.message || reviewCacheError) }));
            }
            if (Number(existing.value?.savedAt) > Date.now()) {
              sharedCastDataSaved = true;
              console.log(JSON.stringify({ event: "shared_cast_data_preserve_newer", existingSavedAt: existing.value.savedAt }));
            } else {
              // Never erase a previously verified CityHeaven review total merely because
              // the current refresh was blocked or returned an incomplete roster.
              // Match by the official CityHeaven girlid, not by a possibly duplicated name.
              const officialProfileKey = value => {
                try {
                  const url = new URL(String(value || ""));
                  const id = url.pathname.match(/girlid-(\d+)/i)?.[1];
                  return /(?:^|\.)cityheaven\.net$/i.test(url.hostname) && id ? "cityheaven:" + id : null;
                } catch { return null; }
              };
              // Preserve previously verified cast portraits when a later source refresh
              // returns incomplete image metadata. Match only by the exact official
              // profile URL / CityHeaven girl ID; never match by display name alone.
              const photoProfileKey = value => {
                try {
                  const url = new URL(String(value || ""));
                  if (url.protocol !== "https:") return null;
                  const path = url.pathname.replace(/\/movie\/?$/i, "").replace(/\/+$/, "") || "/";
                  return url.hostname.toLowerCase() + "|" + path;
                } catch { return null; }
              };
              const previousPhotos = new Map();
              const previousSourcePhotos = new Map();
              const addPreviousPhoto = (key, photo) => {
                if (!key || typeof photo !== "string" || !isVerifiedImageAsset(photo)) return;
                if (!previousPhotos.has(key)) previousPhotos.set(key, photo);
                else if (previousPhotos.get(key) !== photo) previousPhotos.set(key, null);
              };
              for (const prior of Array.isArray(existing.value?.records) ? existing.value.records : []) {
                const priorSources = prior?.sources && typeof prior.sources === "object" ? prior.sources : {};
                const profileKeys = [
                  officialProfileKey(prior?.profile),
                  officialProfileKey(priorSources?.cityheaven_shop_rosters?.href),
                  photoProfileKey(prior?.profile),
                  ...Object.values(priorSources).map(source => photoProfileKey(source?.href || source?.profile))
                ].filter(Boolean);
                for (const key of profileKeys) addPreviousPhoto(key, prior?.profileImageUrl);
                for (const [sourceId, source] of Object.entries(priorSources)) {
                  const key = photoProfileKey(source?.href || source?.profile);
                  if (key && typeof source?.imageUrl === "string" && isVerifiedImageAsset(source.imageUrl)) {
                    previousSourcePhotos.set(sourceId + "|" + key, source.imageUrl);
                  }
                }
              }
              let preservedProfileImageRecords = 0;
              let preservedSourceImageRecords = 0;
              for (const record of payload.records) {
                const sources = record?.sources && typeof record.sources === "object" ? record.sources : {};
                if (!record.profileImageUrl) {
                  const keys = [
                    officialProfileKey(record?.profile),
                    officialProfileKey(sources?.cityheaven_shop_rosters?.href),
                    photoProfileKey(record?.profile),
                    ...Object.values(sources).map(source => photoProfileKey(source?.href || source?.profile))
                  ].filter(Boolean);
                  const candidates = [...new Set(keys.map(key => previousPhotos.get(key)).filter(Boolean))];
                  if (candidates.length === 1) {
                    record.profileImageUrl = candidates[0];
                    const priorSource = (Array.isArray(existing.value?.records) ? existing.value.records : [])
                      .find(prior => prior?.profileImageUrl === candidates[0] &&
                        [officialProfileKey(prior?.profile), photoProfileKey(prior?.profile),
                         officialProfileKey(prior?.sources?.cityheaven_shop_rosters?.href),
                         ...Object.values(prior?.sources || {}).map(source => photoProfileKey(source?.href || source?.profile))]
                          .filter(Boolean).some(key => keys.includes(key)));
                    if (priorSource?.profileImageSource) record.profileImageSource = priorSource.profileImageSource;
                    preservedProfileImageRecords++;
                  }
                }
                for (const [sourceId, source] of Object.entries(sources)) {
                  if (source?.imageUrl || typeof source?.href !== "string") continue;
                  const key = photoProfileKey(source.href);
                  const priorImage = key ? previousSourcePhotos.get(sourceId + "|" + key) : null;
                  if (priorImage) {
                    source.imageUrl = priorImage;
                    preservedSourceImageRecords++;
                  }
                }
              }
              console.info(JSON.stringify({ event: "verified_cast_photos_preserved",
                preservedProfileImageRecords, preservedSourceImageRecords }));
              const previousOfficialCounts = new Map(separatelyStoredOfficialCounts);
              for (const prior of Array.isArray(existing.value?.records) ? existing.value.records : []) {
                const source = prior?.sources?.cityheaven_shop_rosters;
                const count = Number(source?.reviewCount);
                const key = officialProfileKey(source?.href || prior?.profile);
                if (key && source?.reviewCount !== null && source?.reviewCount !== undefined &&
                    source?.reviewCount !== "" && Number.isFinite(count) && count >= 0) {
                  previousOfficialCounts.set(key, {
                    reviewCount: count,
                    reviewCountHref: source.reviewCountHref || null,
                    reviewCountLastVerifiedAt: source.reviewCountLastVerifiedAt ||
                      existing.value?.checkedAt || (Number(existing.value?.savedAt) ? new Date(Number(existing.value.savedAt)).toISOString() : null)
                  });
                }
              }
              let preservedOfficialCountRecords = 0;
              let currentOfficialCountRecords = 0;
              for (const record of payload.records) {
                const source = record?.sources?.cityheaven_shop_rosters;
                if (!source) continue;
                const count = Number(source.reviewCount);
                const hasCurrentCount = source.reviewCount !== null && source.reviewCount !== undefined &&
                  source.reviewCount !== "" && Number.isFinite(count) && count >= 0;
                const key = officialProfileKey(source.href || record.profile);
                if (hasCurrentCount) {
                  source.reviewCount = count;
                  source.reviewCountStale = false;
                  source.reviewCountLastVerifiedAt = payload.checkedAt || new Date().toISOString();
                  if (key) previousOfficialCounts.set(key, {
                    reviewCount: count, reviewCountHref: source.reviewCountHref || null,
                    reviewCountLastVerifiedAt: source.reviewCountLastVerifiedAt
                  });
                  currentOfficialCountRecords++;
                } else if (key && previousOfficialCounts.has(key)) {
                  const prior = previousOfficialCounts.get(key);
                  source.reviewCount = prior.reviewCount;
                  source.reviewCountHref = prior.reviewCountHref || source.reviewCountHref || null;
                  source.reviewCountLastVerifiedAt = prior.reviewCountLastVerifiedAt;
                  source.reviewCountStale = true;
                  preservedOfficialCountRecords++;
                }
              }
              if (previousOfficialCounts.size) {
                try {
                  const reviewLedger = { schemaVersion: 1, savedAt: Date.now(), records: [...previousOfficialCounts.entries()].map(([profileKey, value]) => ({ profileKey, reviewCount: value.reviewCount, reviewCountHref: value.reviewCountHref || null, reviewCountLastVerifiedAt: value.reviewCountLastVerifiedAt || null })) };
                  const ledgerResponse = await fetch(reviewCountsEndpoint, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(reviewLedger), signal: AbortSignal.timeout(15000) });
                  const ledgerResult = await ledgerResponse.json();
                  if (!ledgerResponse.ok || !ledgerResult.ok) throw new Error(ledgerResult.error || ("review_ledger_http_" + ledgerResponse.status));
                  console.log(JSON.stringify({ event: "cityheaven_review_count_ledger_saved", records: reviewLedger.records.length }));
                } catch (ledgerError) { console.log(JSON.stringify({ event: "cityheaven_review_count_ledger_save_failed", error: String(ledgerError?.message || ledgerError) })); }
              }
              console.log(JSON.stringify({ event: "cityheaven_review_count_preservation",
                currentVerifiedRecords: currentOfficialCountRecords,
                preservedPreviousRecords: preservedOfficialCountRecords,
                previousStoredRecords: previousOfficialCounts.size }));
              const sharedPayload = { schemaVersion: 1, savedAt: Date.now(), checkedAt: payload.checkedAt || new Date().toISOString(), records: payload.records, sourceStats: Array.isArray(payload.sourceStats) ? payload.sourceStats : [] };
              const saveResponse = await fetch(endpoint, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(sharedPayload), signal: AbortSignal.timeout(20000) });
              const saved = await saveResponse.json();
              if (!saveResponse.ok || !saved.ok) throw new Error(saved.error || ("storage_http_" + saveResponse.status));
              sharedCastDataSaved = true;
              console.log(JSON.stringify({ event: "shared_cast_data_saved", records: sharedPayload.records.length, savedAt: sharedPayload.savedAt }));
            }
          } else {
            throw new Error("storage_read_http_" + existingResponse.status);
          }
        } catch (error) {
          console.log(JSON.stringify({ event: "shared_cast_data_save_failed", error: String(error?.message || error) }));
        }
      } else {
        console.log(JSON.stringify({ event: "shared_cast_data_storage_not_configured" }));
      }
    }
    payload.sharedCastDataSaved = sharedCastDataSaved;
    multiSourceProgress = { active: false, completed: sources.length, total: sources.length,
      percent: sharedCastDataSaved ? 100 : 99,
      stage: sharedCastDataSaved ? "取得・照合・共有保存が完了" : "共有保存を確認できず・既存データを保持",
      updatedAt: new Date().toISOString() };
    if (payload.ok) cachedMultiSourceRanking = { cachedAtMs: Date.now(), payload };
    multiSourcePartialRanking = null;
    return res.writableEnded ? undefined : send(res, payload.ok ? 200 : 502, payload, origin);
  }

  if (pathname === "/api/fuzoku/list-inspect" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const source = "https://fuzoku.jp/hiroshimacoco/girllist/";
    const controller = new AbortController();    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(source, { signal: controller.signal, headers: {
        "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
        "accept": "text/html,application/xhtml+xml"
      }});
      if (!response.ok) throw new Error("source_http_" + response.status);
      const html = await response.text();
      if (html.length < 5000 || html.length > 5000000) throw new Error("unexpected_html_size");
      const $ = cheerio.load(html);
      const title = $("title").first().text().replace(/\s+/g, " ").trim();
      const bodyText = $("body").text().replace(/\s+/g, " ").trim();
      const records = [];
      $("a[href*='/hiroshimacoco/girl/']").each((_, el) => {
        const anchor = $(el);
        const href = new URL(anchor.attr("href"), source).href;
        const name = anchor.text().replace(/\s+/g, " ").trim();
        if (!name || name.length > 40 || /口コミ|プロフィール|詳細/.test(name)) return;
        let node = anchor;
        let context = "";
        for (let depth = 0; depth < 5 && node.length; depth++, node = node.parent()) {
          const candidate = node.text().replace(/\s+/g, " ").trim();
          if (candidate.length >= name.length && candidate.length <= 500) { context = candidate; if (/口コミ/.test(candidate)) break; }
        }
        const countMatch = context.match(/口コミ\s*[:：]?\s*([0-9,]+)\s*件/);
        records.push({ name, href, reviewCount: countMatch ? Number(countMatch[1].replace(/,/g, "")) : null,          reviewCountExplicit: Boolean(countMatch), context: context.slice(0, 240) });
      });
      const unique = [...new Map(records.map(item => [item.href, item])).values()];
      const activeCount = bodyText.match(/([0-9,]+)人/);
      const pageRange = bodyText.match(/([0-9,]+)件?中?\s*1\s*[〜～-]\s*50/);
      const valid = /広島で評判のお店|広島ココ/.test(title + " " + bodyText) && unique.length >= 20;
      return send(res, 200, { ok: valid, mode: "diagnostic-only", source,
        retrievedAt: new Date().toISOString(), httpStatus: response.status,
        htmlBytes: Buffer.byteLength(html), title,
        activeCastCount: activeCount ? Number(activeCount[1].replace(/,/g, "")) : null,
        pageRange: pageRange ? pageRange[0] : null,
        listedCastCount: unique.length,
        explicitReviewCountCount: unique.filter(item => item.reviewCountExplicit).length,
        records: unique.slice(0, 60),
        note: "一覧ページの明示された口コミ件数のみ抽出。プロフィールや一覧の未表示件数を0件と扱わず、既存データも変更しません。"
      }, origin);    } catch (error) {
      return send(res, 502, { ok: false, status: "更新未確認", source,
        error: String(error?.message || error),
        note: "取得または構造検証に失敗したため、既存データには触れていません。" }, origin);
    } finally { clearTimeout(timer); }
  }
  // One-time, non-destructive import of the existing Hiroshima 278-store candidate database.
  // The route seeds D1 only when the stores key is absent; it never replaces existing data.  // Merge audit metadata from the canonical 278-record source into existing D1 stores.
  // Never replace the roster or business fields; preserve every current store record.
  if (pathname === "/api/storage/sync-duplicate-audit" && req.method === "POST") {
    if (!ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "allowed_app_origin_required" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;    const storageToken = process.env.CAST_STORAGE_API_TOKEN;    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    try {
      const headers = { authorization: `Bearer ${storageToken}` };
      const existingResponse = await fetch(new URL("/v1/data/stores", storageUrl), { headers, signal: AbortSignal.timeout(15000) });
      const existing = await existingResponse.json();
      if (!existingResponse.ok || !existing.ok || !existing.found || !Array.isArray(existing.value?.records)) {
        return send(res, 502, { ok: false, error: "existing_stores_read_failed" }, origin);
      }
      const sourceUrl = "https://raw.githubusercontent.com/hiromagic0001-ux/hiroshima-cast-ranking/main/switcher/store-database.json";
      const sourceResponse = await fetch(sourceUrl, { signal: AbortSignal.timeout(20000) });
      if (!sourceResponse.ok) return send(res, 502, { ok: false, error: "source_database_unavailable", sourceStatus: sourceResponse.status }, origin);
      const source = await sourceResponse.json();
      if (source.totalCandidates !== 278 || !Array.isArray(source.records) || source.records.length !== 278) {
        return send(res, 409, { ok: false, error: "source_database_validation_failed", count: source.records?.length ?? null }, origin);
      }
      const current = existing.value;
      if (current.records.length !== 278) return send(res, 409, { ok: false, error: "existing_record_count_mismatch", count: current.records.length }, origin);
      const sourceNames = new Set();
      for (const record of source.records) {
        if (!record.name || sourceNames.has(record.name)) return send(res, 409, { ok: false, error: "source_names_not_unique", name: record.name || null }, origin);
        sourceNames.add(record.name);
      }
      const currentByName = new Map();
      for (const record of current.records) {
        if (!record.name || currentByName.has(record.name)) return send(res, 409, { ok: false, error: "existing_names_not_unique", name: record.name || null }, origin);
        currentByName.set(record.name, record);
      }
      const auditFields = ["individualAudit", "batchAudit", "duplicateReview", "duplicateAudit",
        "duplicateGroup", "duplicateRole", "duplicateCanonicalName", "contactReview", "contactReviewDone"];
      let updatedRecords = 0;
      let fieldsSynced = 0;
      const nextRecords = current.records.map(record => {
        const sourceRecord = source.records.find(item => item.name === record.name);        if (!sourceRecord) return record;
        const merged = { ...record };
        let changed = false;
        for (const field of auditFields) {
          if (Object.prototype.hasOwnProperty.call(sourceRecord, field)) {
            merged[field] = sourceRecord[field];
            changed = true;
            fieldsSynced++;
          }
        }
        if (changed) updatedRecords++;
        return merged;
      });
      if (nextRecords.length !== 278 || currentByName.size !== sourceNames.size) {
        return send(res, 409, { ok: false, error: "record_roster_validation_failed" }, origin);
      }
      const next = {
        ...current,
        records: nextRecords,
        ...(Array.isArray(source.batchAudits) ? { batchAudits: source.batchAudits } : {}),
        ...(source.auditSummary ? { auditSummary: source.auditSummary } : {}),
        ...(source.duplicateAuditSummary ? { duplicateAuditSummary: source.duplicateAuditSummary } : {})
      };
      const writeResponse = await fetch(new URL("/v1/data/stores", storageUrl), {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(next),
        signal: AbortSignal.timeout(20000)
      });
      const write = await writeResponse.json();
      if (!writeResponse.ok || !write.ok) return send(res, 502, { ok: false, error: "audit_sync_write_failed", upstreamStatus: writeResponse.status }, origin);
      return send(res, 200, {
        ok: true, updatedKey: "stores", recordsPreserved: current.records.length,
        updatedRecords, fieldsSynced, groupsReviewed: source.duplicateAuditSummary?.groupsReviewed ?? null,
        updatedAt: write.updatedAt,
        note: "278件の店舗レコードと既存の店舗情報は保持し、個別確認・一括確認・重複照合などの監査メモだけを同期しました。"
      }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "audit_sync_failed", detail: String(error?.message || error) }, origin);    }
  }
  if (pathname === "/api/storage/import-initial-stores" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    try {
      const headers = { authorization: `Bearer ${storageToken}` };
      const existingResponse = await fetch(new URL("/v1/data/stores", storageUrl), { headers, signal: AbortSignal.timeout(15000) });
      const existing = await existingResponse.json();
      if (!existingResponse.ok || !existing.ok) return send(res, 502, { ok: false, error: "storage_read_before_import_failed", upstreamStatus: existingResponse.status }, origin);
      if (existing.found) return send(res, 200, { ok: true, imported: false, reason: "stores_key_already_exists", existingRecordCount: Array.isArray(existing.value?.records) ? existing.value.records.length : null }, origin);
      const sourceUrl = "https://raw.githubusercontent.com/hiromagic0001-ux/hiroshima-cast-ranking/main/switcher/store-database.json";
      const sourceResponse = await fetch(sourceUrl, { signal: AbortSignal.timeout(20000) });
      if (!sourceResponse.ok) return send(res, 502, { ok: false, error: "source_database_unavailable", sourceStatus: sourceResponse.status }, origin);
      const raw = await sourceResponse.text();
      if (Buffer.byteLength(raw) > 1_500_000) return send(res, 413, { ok: false, error: "source_database_too_large" }, origin);
      let database;
      try { database = JSON.parse(raw); } catch { return send(res, 502, { ok: false, error: "source_database_invalid_json" }, origin); }
      if (!Array.isArray(database.records) || database.records.length !== 278 || database.totalCandidates !== 278) {
        return send(res, 409, { ok: false, error: "source_database_validation_failed", totalCandidates: database.totalCandidates ?? null, recordCount: Array.isArray(database.records) ? database.records.length : null }, origin);
      }
      const writeResponse = await fetch(new URL("/v1/data/stores", storageUrl), {
        method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(database), signal: AbortSignal.timeout(20000)
      });
      const write = await writeResponse.json();
      if (!writeResponse.ok || !write.ok) return send(res, 502, { ok: false, error: "store_import_write_failed", upstreamStatus: writeResponse.status, upstreamError: write.error || null }, origin);
      return send(res, 200, { ok: true, imported: true, key: "stores", recordCount: database.records.length, totalCandidates: database.totalCandidates, updatedAt: write.updatedAt, bytes: write.bytes, source: sourceUrl }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "store_import_failed", detail: String(error?.message || error) }, origin);
    }
  }
  // Cloudflare D1 storage bridge. Secrets remain on this server; never expose them to browsers.
  if (pathname === "/api/storage/status" && req.method === "GET") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    try {
      const healthResponse = await fetch(new URL("/health", storageUrl), { signal: AbortSignal.timeout(10000) });
      const health = await healthResponse.json();
      if (!healthResponse.ok || !health.ok) return send(res, 502, { ok: false, error: "storage_unavailable", health }, origin);
      const summaryResponse = await fetch(new URL("/v1/summary", storageUrl), {
        headers: { authorization: `Bearer ${storageToken}` },
        signal: AbortSignal.timeout(10000)
      });
      const summary = await summaryResponse.json();
      if (!summaryResponse.ok || !summary.ok) return send(res, 502, { ok: false, error: "storage_auth_or_summary_failed", upstreamStatus: summaryResponse.status, upstreamError: summary?.error || "summary_failed" }, origin);
      return send(res, 200, { ok: true, service: health.service, database: health.database, storedKeys: summary.records || [] }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "storage_connection_failed", detail: String(error?.message || error) }, origin);
    }
  }
  // Read-only link audit for the saved three-source ranking. Never writes to D1.
  if (pathname === "/api/stores/check-ranking-links" && ["GET", "POST"].includes(req.method)) {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    if (requestUrl.searchParams.get("refresh") === "1") rankingLinkAuditJob = null;
    if (rankingLinkAuditJob?.status === "running") {
      return send(res, 200, { ok: true, mode: "read-only", status: "running", startedAt: rankingLinkAuditJob.startedAt, note: "検査中です。同じURLを後で再読み込みしてください。保存データは変更していません。" }, origin);
    }
    if (rankingLinkAuditJob?.status === "complete") return send(res, 200, rankingLinkAuditJob.result, origin);
    if (rankingLinkAuditJob?.status === "failed") return send(res, 502, { ok: false, status: "failed", error: rankingLinkAuditJob.error, note: "読み取り専用検査に失敗しました。" }, origin);
    rankingLinkAuditJob = { status: "running", startedAt: new Date().toISOString() };
    void (async () => {
    try {
      const stored = await fetch(new URL("/v1/data/ranking_state", storageUrl), {
        headers: { authorization: `Bearer ${storageToken}` },
        signal: AbortSignal.timeout(15000)
      });
      const payload = await stored.json();
      if (!stored.ok || !payload.ok || !payload.found || !payload.value?.sources) {
        throw new Error("ranking_state_unavailable");
      }
      const allowedHosts = {
        salonowa: new Set(["salonowa.jp", "www.salonowa.jp"]),
        mensesthe_rank: new Set(["mensesthe-rank.jp", "www.mensesthe-rank.jp"]),
        menes_note: new Set(["men-esthe-review.com", "www.men-esthe-review.com"])
      };
      const sourceLabels = { salonowa: "salonowa", mensesthe_rank: "mensesthe_rank", menes_note: "menes_note" };
      const queue = [];
      for (const id of Object.keys(allowedHosts)) {
        const source = payload.value.sources[id];
        const records = Array.isArray(source?.records) ? source.records : [];
        for (const record of records) queue.push({ sourceId: id, sourceLabel: sourceLabels[id], name: record.name || "名称未確認", rank: record.rank ?? null, href: record.href || "" });
      }
      const results = new Array(queue.length);
      let cursor = 0;
      // Keep Salonowa requests slow and honor its Retry-After response when rate-limited.
      let salonowaNextStart = 0;
      let salonowaQueue = Promise.resolve();
      const waitForSalonowaSlot = async () => {
        let release;
        const previous = salonowaQueue;
        salonowaQueue = new Promise(resolve => { release = resolve; });
        await previous;
        const waitMs = Math.max(0, salonowaNextStart - Date.now());
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        salonowaNextStart = Date.now() + 5000;
        release();
      };
      const applySalonowaRateLimit = response => {
        const retryAfter = response.headers.get("retry-after");
        let retryMs = 60000;
        if (retryAfter) {
          const seconds = Number(retryAfter);
          const retryDate = Date.parse(retryAfter);
          if (Number.isFinite(seconds) && retryAfter.trim() !== "") retryMs = seconds * 1000;
          else if (Number.isFinite(retryDate)) retryMs = retryDate - Date.now();
        }
        retryMs = Math.max(5000, Math.min(600000, retryMs));
        salonowaNextStart = Math.max(salonowaNextStart, Date.now() + retryMs);
      };
      const worker = async () => {
        while (true) {
          const index = cursor++;
          if (index >= queue.length) return;
          const item = queue[index];
          if (!item.href) { results[index] = { ...item, status: "リンクなし" }; continue; }
          let url;
          try {
            url = new URL(item.href);
            if (url.protocol !== "https:" || !allowedHosts[item.sourceId].has(url.hostname)) {
              results[index] = { ...item, status: "検査対象外", detail: "許可ドメイン外またはHTTPS以外" };
              continue;
            }
          } catch {
            results[index] = { ...item, status: "URL不正" };
            continue;
          }
          try {
            if (item.sourceId === "salonowa") await waitForSalonowaSlot();
            const response = await fetch(url, {
              method: "GET",
              redirect: "follow",
              headers: { "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastLinkAudit/1.0)", "accept": "text/html,application/xhtml+xml,*/*;q=0.8" },
              signal: AbortSignal.timeout(7000)
            });
            const finalUrl = new URL(response.url || url.href);
            const safeFinal = finalUrl.protocol === "https:" && allowedHosts[item.sourceId].has(finalUrl.hostname);
            const statusCode = response.status;
            if (item.sourceId === "salonowa" && statusCode === 429) applySalonowaRateLimit(response);
            try { await response.body?.cancel(); } catch {}
            let status = "応答エラー";
            if (!safeFinal) status = "転送先要確認";
            else if (statusCode >= 200 && statusCode < 400) status = "応答あり";
            else if ([401, 403, 429].includes(statusCode)) status = "アクセス制限";
            else if ([404, 410].includes(statusCode)) status = "リンク切れ";
            results[index] = { ...item, status, httpStatus: statusCode, finalUrl: safeFinal ? finalUrl.href : null };
          } catch (error) {
            results[index] = { ...item, status: "応答未確認", detail: String(error?.name === "TimeoutError" || error?.name === "AbortError" ? "タイムアウト" : error?.message || error).slice(0, 140) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, queue.length) }, () => worker()));
      const groups = Object.keys(allowedHosts).map(id => {
        const rows = results.filter(row => row.sourceId === id);
        const count = status => rows.filter(row => row.status === status).length;
        return {
          sourceId: id, label: sourceLabels[id], total: rows.length,
          linksPresent: rows.filter(row => Boolean(row.href)).length,
          linksMissing: count("リンクなし"),
          reachable: count("応答あり"),
          broken: count("リンク切れ"),
          restricted: count("アクセス制限"),
          unconfirmed: rows.filter(row => ["応答未確認", "応答エラー", "転送先要確認", "検査対象外", "URL不正"].includes(row.status)).length,
          issues: rows.filter(row => row.status !== "応答あり").slice(0, 30).map(({ name, rank, href, status, httpStatus, detail }) => ({ name, rank, href, status, httpStatus: httpStatus ?? null, detail: detail || null }))
        };
      });
      // Emit restricted records one per log line so they can be retrieved safely
      // from Render logs when the full JSON response is not accessible to the operator.
      for (const group of groups) {
        for (const issue of group.issues.filter(item => item.status === "アクセス制限")) {
          console.log(JSON.stringify({
            event: "ranking_link_audit_issue",
            sourceId: group.sourceId,
            name: issue.name,
            rank: issue.rank,
            href: issue.href,
            httpStatus: issue.httpStatus
          }));
        }
      }
      rankingLinkAuditJob = { status: "complete", completedAt: new Date().toISOString(), result: {
        ok: true, mode: "read-only", checkedAt: new Date().toISOString(),
        total: results.length,
        totals: {
          linksPresent: results.filter(row => Boolean(row.href)).length,
          linksMissing: results.filter(row => row.status === "リンクなし").length,
          reachable: results.filter(row => row.status === "応答あり").length,
          broken: results.filter(row => row.status === "リンク切れ").length,
          restricted: results.filter(row => row.status === "アクセス制限").length,
          unconfirmed: results.filter(row => ["応答未確認", "応答エラー", "転送先要確認", "検査対象外", "URL不正"].includes(row.status)).length
        },
        groups,
        note: "読み取り専用検査です。店舗マスター・ランキング保存データは変更していません。アクセス制限はリンク切れと区別しています。"
      }};
    } catch (error) {
      rankingLinkAuditJob = { status: "failed", error: String(error?.message || error) };
    }
    })();
    return send(res, 202, { ok: true, mode: "read-only", status: "started", startedAt: rankingLinkAuditJob.startedAt, note: "検査を開始しました。画面を閉じても構いません。同じURLを後で再読み込みすると結果を表示します。保存データは変更しません。" }, origin);
  }
  // Register a newly detected cast as an unranked candidate without fabricating
  // profile, photo, age, measurements, or review-count data.
  if (pathname === "/api/casts/register-candidate" && req.method === "POST") {
    if (origin !== ALLOWED_ORIGIN) return send(res, 403, { ok: false, error: "allowed_app_origin_required" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 20000) return send(res, 413, { ok: false, error: "payload_too_large" }, origin);
    }
    let input;
    try { input = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: "invalid_json" }, origin); }
    const name = String(input?.name || "").trim();
    const storeName = String(input?.storeName || "").trim();
    if (!name || !storeName || name.length > 60 || storeName.length > 160 ||
        /^(?:不明|未確認|店舗名未確認|所属未確認)$/i.test(storeName)) {
      return send(res, 400, { ok: false, error: "cast_name_and_store_required" }, origin);
    }
    const identityKey = value => String(value || "").normalize("NFKC")
      .replace(/[\s　（）()・～〜☆★!！]/g, "").toLowerCase();
    const registeredAt = new Date().toISOString();
    const candidate = {
      id: "manual:" + identityKey(storeName) + ":" + identityKey(name),
      name, industry: "deli", storeName, storeVerification: "user_confirmed_store",
      profile: null, profileImageUrl: null, age: null, body: null,
      score: null, scoreEligible: false, scoreCoverage: 0, sourceCount: 0,
      evaluatedSourceCount: 0, sourceScores: [], reviewCount: null,
      discoverySources: ["user_candidate_registration"], discoveryCount: 1,
      status: "新規検出・評価データ不足",
      sources: { user_candidate_registration: {
        store: storeName, registeredAt, profile: null, photo: null, reviewCount: null
      }}
    };
    try {
      const headers = { authorization: `Bearer ${storageToken}` };
      const baseUrl = storageUrl;
      const [castsResponse, candidatesResponse] = await Promise.all([
        fetch(new URL("/v1/data/casts", baseUrl), { headers, signal: AbortSignal.timeout(12000) }),
        fetch(new URL("/v1/data/cast_candidates", baseUrl), { headers, signal: AbortSignal.timeout(12000) })
      ]);
      const castsData = await castsResponse.json();
      const candidatesData = await candidatesResponse.json();
      if (!castsResponse.ok || !castsData.ok || !castsData.found || !Array.isArray(castsData.value?.records)) {
        return send(res, 409, { ok: false, error: "cast_snapshot_unavailable_or_invalid" }, origin);
      }
      const currentCandidates = candidatesData?.ok && candidatesData?.found && Array.isArray(candidatesData.value?.records)
        ? candidatesData.value.records : [];
      const sameIdentity = item => identityKey(item?.name) === identityKey(name) &&
        identityKey(item?.storeName || item?.store || item?.shopName) === identityKey(storeName);
      const existing = castsData.value.records.find(sameIdentity);
      const existingCandidate = currentCandidates.find(sameIdentity);
      if (existing || existingCandidate) {
        return send(res, 200, { ok: true, registered: false, alreadyExists: true,
          record: existing || existingCandidate,
          note: "同じキャスト名・店舗名のレコードが既にあるため、重複登録しませんでした。" }, origin);
      }
      const nextCandidates = { records: [...currentCandidates, candidate], updatedAt: registeredAt };
      const candidateWriteResponse = await fetch(new URL("/v1/data/cast_candidates", baseUrl), {
        method: "PUT", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(nextCandidates), signal: AbortSignal.timeout(15000)
      });
      const candidateWrite = await candidateWriteResponse.json();
      if (!candidateWriteResponse.ok || !candidateWrite.ok) {
        return send(res, 502, { ok: false, error: "candidate_list_write_failed" }, origin);
      }
      const nextCasts = { ...castsData.value, records: [...castsData.value.records, candidate],
        savedAt: Date.now(), checkedAt: castsData.value.checkedAt || registeredAt };
      const castsWriteResponse = await fetch(new URL("/v1/data/casts", baseUrl), {
        method: "PUT", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(nextCasts), signal: AbortSignal.timeout(15000)
      });
      const castsWrite = await castsWriteResponse.json();
      if (!castsWriteResponse.ok || !castsWrite.ok) {
        return send(res, 502, { ok: false, error: "cast_snapshot_write_failed",
          candidateListSaved: true, note: "候補一覧には保存済みです。次回ランキング更新時に統合されます。" }, origin);
      }
      if (cachedMultiSourceRanking?.payload && Array.isArray(cachedMultiSourceRanking.payload.records)) {
        cachedMultiSourceRanking.payload.records.push(candidate);
        cachedMultiSourceRanking.payload.candidateCount = cachedMultiSourceRanking.payload.records.length;
      }
      return send(res, 200, { ok: true, registered: true, alreadyExists: false,
        record: candidate, savedAt: castsWrite.updatedAt || registeredAt,
        note: "評価データ不足の候補として保存しました。総合順位には加算していません。" }, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "candidate_registration_failed",
        detail: String(error?.message || error) }, origin);
    }
  }

  // Read/write app datasets through the server-side secret. Browser never receives the D1 token.
  const storageDataPrefix = "/api/storage/data/";
  const storageDataMatch = pathname.startsWith(storageDataPrefix) ? pathname.slice(storageDataPrefix.length).match(/^([a-z_]+)$/) : null;
  if (storageDataMatch && ["GET", "PUT"].includes(req.method)) {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const key = storageDataMatch[1];
    const allowedKeys = new Set(["stores", "casts", "cast_candidates", "source_status", "ranking_state", "refresh_status", "settings", "x_account_links", "bakusai_cache"]);
    if (!allowedKeys.has(key)) return send(res, 400, { ok: false, error: "invalid_key" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    try {
      const options = {
        method: req.method,
        headers: { authorization: `Bearer ${storageToken}` },
        signal: AbortSignal.timeout(15000)
      };
      if (req.method === "PUT") {
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 2_000_000) return send(res, 413, { ok: false, error: "payload_too_large" }, origin);
        }
        try { JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: "invalid_json" }, origin); }
        options.headers["content-type"] = "application/json";
        options.body = raw;
      }
      const response = await fetch(new URL(`/v1/data/${key}`, storageUrl), options);
      const result = await response.json();
      return send(res, response.status, result, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "storage_data_request_failed", detail: String(error?.message || error) }, origin);
    }
  }
  if (pathname === "/api/storage/refresh-runs" && req.method === "POST") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
    const storageUrl = process.env.CAST_STORAGE_URL;
    const storageToken = process.env.CAST_STORAGE_API_TOKEN;
    if (!storageUrl || !storageToken) return send(res, 503, { ok: false, error: "storage_not_configured" }, origin);
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 200000) return send(res, 413, { ok: false, error: "payload_too_large" }, origin);
    }
    let run;
    try { run = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: "invalid_json" }, origin); }
    if (!run || !["completed", "partial", "failed"].includes(run.status)) {
      return send(res, 400, { ok: false, error: "invalid_refresh_status" }, origin);
    }
    try {
      const response = await fetch(new URL("/v1/refresh-runs", storageUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${storageToken}`, "content-type": "application/json" },
        body: JSON.stringify(run),
        signal: AbortSignal.timeout(10000)
      });
      const result = await response.json();
      return send(res, response.status, result, origin);
    } catch (error) {
      return send(res, 502, { ok: false, error: "storage_write_failed", detail: String(error?.message || error) }, origin);
    }
  }
  if (pathname !== "/api/estama/inspect" || req.method !== "GET") {
    return send(res, 404, { ok: false, error: "not_found" }, origin);
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return send(res, 403, { ok: false, error: "origin_not_allowed" }, origin);
  }
  const now = Date.now();
  if (cachedInspection && now - lastFetchAt < 30000) {
    return send(res, 200, { ...cachedInspection, cached: true }, origin);
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(SOURCE_URL, {
        signal: controller.signal,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; HiroshimaCastRefresh/1.0)",
          "accept": "text/html,application/xhtml+xml"
        }
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error("source_http_" + response.status);
    const html = await response.text();
    if (html.length < 10000 || html.length > 5000000) throw new Error("unexpected_html_size");
    const $ = cheerio.load(html);
    const title = $("title").first().text().trim();
    const titleMatched = /セラピスト.*人気ランキング|セラピストの人気ランキング/.test(title);
    const rankingItems = [];
    $("ul.main_ranking_list > li").each((_, li) => {
      const item = $(li);
      const link = item.find('a[href*="/shop/"][href*="/cast/"]').filter((__, a) =>
        /\/shop\/\d+\/cast\/\d+\/?/.test($(a).attr("href") || "")
      ).first();
      if (!link.length) return;
      const href = link.attr("href") || "";
      const text = item.text().replace(/\s+/g, " ").trim();
      const rankClass = (item.find('[class*="therapist_rank_no"]').attr("class") || item.attr("class") || "").match(/therapist_rank_no(\d+)/);
      const rankMatch = text.match(/(?:^|\s)(\d{1,2})\s+(?=[^\d])/);
      const rank = rankClass ? Number(rankClass[1]) : (rankMatch ? Number(rankMatch[1]) : null);
      const cleaned = text.replace(/^[A-I]\s*cup\s+/i, "").replace(/^\d{1,2}\s+/, "");
      const nameMatch = cleaned.match(/^(.+?)(?:\s+T\d{2,3}\b|\s+B\d{2}\b|\s+\(\d{2}\)|\s+広島市|$)/);
      const name = (nameMatch ? nameMatch[1] : "").trim();
      const isPR = /(?:^|\s)PR(?:\s|$)/i.test(text) || /PR/.test(item.attr("class") || "");
      const isHiroshima = /広島市/.test(text) && !/岡山市|山口市|下関市|周南市/.test(text);
      rankingItems.push({ rank, name, href, isPR, isHiroshima });
    });
    const uniqueRanked = rankingItems.filter(x => Number.isInteger(x.rank) && x.rank >= 1 && x.rank <= 30);
    const accepted = uniqueRanked.filter(x => !x.isPR && x.isHiroshima && x.name);
    const uniqueAccepted = [...new Map(accepted.map(x => [x.href, x])).values()];
    const profileLinks = $('a[href*="/shop/"][href*="/cast/"]').filter((_, el) => { const href = $(el).attr("href") || ""; return href.includes("/shop/") && href.includes("/cast/"); });
    const rankTextMatches = uniqueRanked.length;
    const prMarkers = rankingItems.filter(x => x.isPR).length;
    const inspection = {
      ok: titleMatched && uniqueRanked.length >= 20 && uniqueAccepted.length >= 15,
      validation: {
        titleMatched,
        profileLinkCount: profileLinks.length,
        rankingItemCount: rankingItems.length,
        rankedItemCount: uniqueRanked.length,
        acceptedHiroshimaCount: uniqueAccepted.length,
        profileLinkThreshold: 20
      },
      mode: "diagnostic-only",
      source: SOURCE_URL,
      retrievedAt: new Date().toISOString(),
      httpStatus: response.status,
      htmlBytes: Buffer.byteLength(html),
      title,
      candidateProfileLinks: profileLinks.length,
      rankTextMatches,
      prMarkers,
      records: uniqueAccepted.map(({ rank, name, href }) => ({ rank, name, href })),
      samples: rankingItems.slice(0, 8).map(({ rank, name, href, isPR, isHiroshima }) => ({ rank, name, href, isPR, isHiroshima })),
      note: "解析構造の確認専用。順位データの公開・既存データの上書きは行いません。"
    };
    if (inspection.ok) {
      cachedInspection = inspection;
      lastFetchAt = now;
    }
    return send(res, 200, inspection, origin);
  } catch (error) {
    return send(res, 502, {
      ok: false,
      status: "更新未確認",
      source: SOURCE_URL,
      error: String(error?.message || error),
      note: "取得または構造検証に失敗したため、既存データには触れていません。"
    }, origin);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Hiroshima cast refresh API listening on " + PORT);
  // Reuse the shared cast snapshot after deploys/restarts. Only bootstrap a
  // full multi-source scrape when the shared snapshot is missing or older
  // than six hours; otherwise startup would repeatedly hit upstream sites.
  setTimeout(async () => {
    try {
      const storageUrl = process.env.CAST_STORAGE_URL;
      const storageToken = process.env.CAST_STORAGE_API_TOKEN;
      if (storageUrl && storageToken) {
        const storedResponse = await fetch(new URL("/v1/data/casts", storageUrl), {
          headers: { authorization: `Bearer ${storageToken}` },
          signal: AbortSignal.timeout(10000)
        });
        const stored = await storedResponse.json();
        const snapshot = stored?.value;
        const savedAt = Number(snapshot?.savedAt);
        const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
        const recordCount = records.length;
        const ageMs = Date.now() - savedAt;
        if (storedResponse.ok && stored?.ok && stored?.found && recordCount > 0 &&
            Number.isFinite(savedAt) && ageMs >= 0 && ageMs < 30 * 24 * 60 * 60 * 1000) {
          const snapshotPayload = {
            ok: true,
            records,
            sourceStats: Array.isArray(snapshot.sourceStats) ? snapshot.sourceStats : [],
            checkedAt: snapshot.checkedAt || new Date(savedAt).toISOString(),
            sharedSnapshot: true
          };
          cachedMultiSourceRanking = { cachedAtMs: savedAt, payload: snapshotPayload };
          multiSourceProgress = { active: false, completed: 10, total: 10, percent: 100,
            stage: "起動時に共有キャッシュを復元", updatedAt: new Date().toISOString() };
          console.log(JSON.stringify({ event: "startup_cast_cache_hydrated_from_shared_snapshot",
            recordCount, ageMs, savedAt, stale: ageMs >= 6 * 60 * 60 * 1000 }));
          // Keep the shared snapshot visible and refresh only after the normal
          // cache interval; do not repeatedly hit official sources on restarts.
          if (ageMs < 6 * 60 * 60 * 1000) return;
          if (!multiSourceProgress.active) {
            scheduleBackgroundRefresh("multi-source-ranking", "/api/casts/multi-source-ranking?refresh=1");
          }
          return;
        }
      }
      const response = await fetch("http://127.0.0.1:" + PORT + "/api/casts/multi-source-ranking");
      console.log(JSON.stringify({ event: "startup_cast_refresh_finished", status: response.status }));
    } catch (error) {
      console.log(JSON.stringify({ event: "startup_cast_refresh_failed", error: String(error?.message || error) }));
    }
  }, 5000);
});