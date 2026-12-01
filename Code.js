/**
 * FINPULSE web app
 *  - GET (no action)            : serves index.html
 *  - GET ?action=getFeed         : Google News RSS → JSON (cached per KST day, 30 min)
 *  - GET ?action=getFeed&refresh=true : ignores cache and re-collects immediately
 *  - GET ?action=getKrQuotes     : 국내 대표주 시세 (네이버 증권 → JSON, cached 60 s)
 *  - GET ?action=getKrChart&code=005930&tf=day|week|month : 국내 종목 OHLCV (cached 5 min)
 *  - POST {email, interestIds, timeId, consent}        : subscribe (saved to the "FINPULSE 구독자" sheet) + 확인 메일
 *  - Triggers sendBriefing0730/1200/1830 : 정기 브리핑 메일 (installBriefingTriggers 로 설치)
 *  - POST {action:'unsubscribe', email}                : unsubscribe
 */

var TIME_ZONE = 'Asia/Seoul';
var FEED_CACHE_SECONDS = 1800; // 30 min within the same day
var FEED_PARTIAL_CACHE_SECONDS = 300; // some categories failed: retry those within 5 min
var FEED_FAIL_BACKOFF_SECONDS = 60; // nothing collected: wait 1 min before hitting Google News again
var FEED_FAIL_KEY = 'newsFeed:failBackoff';
var FEED_CACHE_PREFIX = 'newsFeed:v1:';
var MAX_ITEMS_PER_CATEGORY = 12;
// refresh=true is public; allow at most one forced re-collection per this many seconds (shared by all visitors).
var FORCE_REFRESH_MIN_INTERVAL_SECONDS = 60;
var LAST_REFRESH_KEY = 'newsFeed:lastForcedRefresh';

var NEWS_CATEGORIES = [
  { id: 'domestic', label: '국내 (삼성·하이닉스)', tag: '국내', query: '삼성전자+OR+SK하이닉스+when:1d' },
  { id: 'global', label: '글로벌 (빅테크)', tag: '글로벌', query: '애플+OR+구글+OR+테슬라+OR+엔비디아+when:1d' },
  { id: 'macro', label: '환율·지수', tag: '시황', query: '원달러환율+OR+나스닥+OR+코스피+when:1d' },
  { id: 'quantum', label: '양자컴퓨터', tag: '테마', query: '아이온큐+OR+양자컴퓨터+when:2d' }
];

function doGet(e) {
  var params = (e && e.parameter) || {};
  if (params.action === 'unsubscribe') {
    return renderUnsubscribePage_(params.email, params.token);
  }
  if (params.action === 'getFeed') {
    var feed;
    try {
      feed = getNewsFeed(params.refresh === 'true');
    } catch (err) {
      feed = { status: 'error', message: String(err && err.message || err) };
    }
    return ContentService.createTextOutput(JSON.stringify(feed)).setMimeType(ContentService.MimeType.JSON);
  }
  if (params.action === 'getKrQuotes') {
    var quotes;
    try {
      quotes = getKrQuotes();
    } catch (err) {
      quotes = { status: 'error', message: String(err && err.message || err) };
    }
    return ContentService.createTextOutput(JSON.stringify(quotes)).setMimeType(ContentService.MimeType.JSON);
  }
  if (params.action === 'getKrChart') {
    var chart;
    try {
      chart = getKrChart(params.code, params.tf);
    } catch (err) {
      chart = { status: 'error', message: String(err && err.message || err) };
    }
    return ContentService.createTextOutput(JSON.stringify(chart)).setMimeType(ContentService.MimeType.JSON);
  }
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('FINPULSE · 1분 AI 시황 브리핑')
    // The <meta viewport> inside index.html is ignored by HtmlService; without this the page renders at desktop width on phones.
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * Returns the news feed. Also callable from the page via google.script.run.getNewsFeed(refresh).
 * The cache key contains today's KST date, so the first request after midnight always re-collects.
 */
function getNewsFeed(refresh) {
  return getNewsFeed_(refresh, false);
}

function getNewsFeed_(refresh, bypassThrottle) {
  var cache = CacheService.getScriptCache();
  var key = FEED_CACHE_PREFIX + todayKst_();
  var cached = cache.get(key);

  if (refresh && !bypassThrottle) {
    var wait = forcedRefreshWaitSeconds_(cache);
    if (wait > 0 && cached) {
      // Too soon after the last forced collection: answer from cache instead of hitting Google News again.
      var throttled = JSON.parse(cached);
      throttled.cached = true;
      throttled.throttled = true;
      throttled.retryAfter = wait;
      return throttled;
    }
  }

  if (!refresh && cached) {
    var hit = JSON.parse(cached);
    hit.cached = true;
    return hit;
  }

  // One collection at a time: concurrent refreshes wait, then reuse the result the first one cached.
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    if (cached) return JSON.parse(cached);
    throw new Error('뉴스 수집이 진행 중입니다. 잠시 후 다시 시도해 주세요.');
  }
  try {
    var fresh = cache.get(key);
    if (fresh && (!refresh || forcedRefreshWaitSeconds_(cache) > 0) && !bypassThrottle) {
      var shared = JSON.parse(fresh);
      shared.cached = true;
      return shared;
    }
    // Google News failed recently: don't hammer it on every request, retry after the short backoff.
    if (!bypassThrottle && cache.get(FEED_FAIL_KEY)) {
      if (fresh || cached) {
        var kept = JSON.parse(fresh || cached);
        kept.cached = true;
        return kept;
      }
      return { status: 'success', date: todayKst_(), updatedAt: '', news: [], errors: ['수집 재시도 대기 중'], cached: false };
    }
    var feed = collectNews_();
    if (!feed.news.length) {
      // Nothing collected (all categories failed or empty). Never cache this: the next request after the
      // backoff collects again. Keep serving the last good feed for today if there is one.
      cache.put(FEED_FAIL_KEY, '1', FEED_FAIL_BACKOFF_SECONDS);
      console.warn('News collection returned 0 items: ' + feed.errors.join(' | '));
      var previous = fresh || cached;
      if (previous) {
        var last = JSON.parse(previous);
        last.cached = true;
        last.errors = feed.errors;
        return last;
      }
      feed.cached = false;
      return feed;
    }
    // Only fresh collections reach here (never cache hits), so each Google News fetch is archived once.
    // We already hold the script lock, which also serialises subscriber writes to the same spreadsheet.
    try {
      feed.archived = saveNewsToSheet_(feed);
    } catch (err) {
      console.warn('News archive failed: ' + err);
    }
    try {
      // Some categories failed: keep it only briefly so the missing ones are retried soon.
      cache.put(key, JSON.stringify(feed), feed.errors.length ? FEED_PARTIAL_CACHE_SECONDS : FEED_CACHE_SECONDS);
      if (refresh) cache.put(LAST_REFRESH_KEY, String(Date.now()), FORCE_REFRESH_MIN_INTERVAL_SECONDS);
    } catch (err) {
      // Cache values are capped at 100KB; serving uncached is fine.
      console.warn('Feed cache put failed: ' + err);
    }
    feed.cached = false;
    return feed;
  } finally {
    lock.releaseLock();
  }
}

/** Seconds left before another forced refresh is allowed (0 = allowed now). */
function forcedRefreshWaitSeconds_(cache) {
  var last = Number(cache.get(LAST_REFRESH_KEY) || 0);
  if (!last) return 0;
  var left = FORCE_REFRESH_MIN_INTERVAL_SECONDS - Math.floor((Date.now() - last) / 1000);
  return left > 0 ? left : 0;
}

/** Run from a daily time-based trigger (e.g. 06:00–07:00 KST) so the first visitor gets a warm cache. */
function dailyNewsWarmupTrigger() {
  var feed = getNewsFeed_(true, true);
  console.log('News warmup ' + feed.date + ': ' + feed.news.length + ' items, ' + (feed.archived || 0) + ' new rows in 뉴스 sheet' +
    (feed.errors.length ? ', errors: ' + feed.errors.join(' | ') : ''));
}

/** Run once by hand from the editor to install the daily 6 AM (KST) warmup trigger. */
function installDailyNewsTrigger() {
  ScriptApp.newTrigger('dailyNewsWarmupTrigger').timeBased().everyDays(1).atHour(6).inTimezone(TIME_ZONE).create();
}

function collectNews_() {
  var requests = NEWS_CATEGORIES.map(function (cat) {
    return { url: rssUrl_(cat.query), muteHttpExceptions: true, followRedirects: true };
  });
  var responses = UrlFetchApp.fetchAll(requests);
  var errors = [];
  var seen = {};
  var news = [];

  responses.forEach(function (res, i) {
    var cat = NEWS_CATEGORIES[i];
    if (res.getResponseCode() !== 200) {
      errors.push(cat.id + ': HTTP ' + res.getResponseCode());
      return;
    }
    var items;
    try {
      items = parseRss_(res.getContentText('UTF-8'));
    } catch (err) {
      errors.push(cat.id + ': ' + err);
      return;
    }
    var added = 0;
    for (var j = 0; j < items.length && added < MAX_ITEMS_PER_CATEGORY; j++) {
      var item = items[j];
      var dedupeKey = titleKey_(item.title);
      if (!dedupeKey || seen[dedupeKey]) continue;
      seen[dedupeKey] = true;
      news.push({
        categoryId: cat.id,
        category: cat.label,
        tag: cat.tag,
        title: item.title,
        source: item.source,
        url: item.url,
        time: item.time
      });
      added++;
    }
  });

  news.sort(function (a, b) {
    return (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0);
  });

  return {
    status: 'success',
    date: todayKst_(),
    updatedAt: new Date().toISOString(),
    news: news,
    errors: errors
  };
}

/* ───────────────────────── 국내 대표주 시세 (네이버 증권) ───────────────────────── */

// TradingView widgets don't carry KRX data ("TradingView에서만 제공되는 심볼"), and Naver's quote API has no CORS,
// so the page gets Korean quotes through here. Must match the 'kr' tab symbols in index.html.
var KR_STOCK_CODES = ['005930', '000660', '402340', '373220', '207940', '005380', '009150', '105560', '068270', '000270', '006400', '012450'];
var KR_QUOTES_CACHE_KEY = 'krQuotes:v1';
var KR_QUOTES_CACHE_SECONDS = 60;
// Naver's endpoints are meant for its own pages; a matching Referer makes rejected requests less likely.
var NAVER_HEADERS_ = { Referer: 'https://finance.naver.com/' };

/** Current quotes for KR_STOCK_CODES. Also callable via google.script.run.getKrQuotes(). Cached 60 s for all visitors. */
function getKrQuotes() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get(KR_QUOTES_CACHE_KEY);
  if (cached) {
    var hit = JSON.parse(cached);
    hit.cached = true;
    return hit;
  }
  var res = UrlFetchApp.fetch('https://polling.finance.naver.com/api/realtime/domestic/stock/' + KR_STOCK_CODES.join(','), {
    muteHttpExceptions: true,
    headers: NAVER_HEADERS_
  });
  if (res.getResponseCode() !== 200) throw new Error('국내 시세를 불러오지 못했습니다 (HTTP ' + res.getResponseCode() + ').');
  var body = JSON.parse(res.getContentText('UTF-8'));
  var quotes = (body.datas || []).map(function (d) {
    return {
      code: d.itemCode,
      name: d.stockName,
      price: toNumber_(d.closePriceRaw),
      change: toNumber_(d.compareToPreviousClosePriceRaw),
      changePct: toNumber_(d.fluctuationsRatioRaw),
      open: toNumber_(d.openPriceRaw),
      high: toNumber_(d.highPriceRaw),
      low: toNumber_(d.lowPriceRaw),
      volume: toNumber_(d.accumulatedTradingVolumeRaw),
      marketValue: toNumber_(d.marketValueFullRaw),
      marketStatus: d.marketStatus || '',
      tradedAt: d.localTradedAt || ''
    };
  });
  var result = { status: 'success', updatedAt: new Date().toISOString(), quotes: quotes };
  try {
    cache.put(KR_QUOTES_CACHE_KEY, JSON.stringify(result), KR_QUOTES_CACHE_SECONDS);
  } catch (err) {
    console.warn('KR quotes cache put failed: ' + err);
  }
  result.cached = false;
  return result;
}

// Bars per request for each period (일봉 ≈ 2년, 주봉 ≈ 6년, 월봉 = 20년).
var KR_CHART_TIMEFRAMES = { day: 500, week: 300, month: 240 };
var KR_CHART_CACHE_SECONDS = 300;

/**
 * OHLCV bars for one KR_STOCK_CODES stock, oldest first: [['2026-12-01', open, high, low, close, volume], ...].
 * Also callable via google.script.run.getKrChart(code, timeframe). Cached 5 min per stock and period.
 */
function getKrChart(code, timeframe) {
  code = String(code || '');
  timeframe = String(timeframe || 'day');
  if (KR_STOCK_CODES.indexOf(code) === -1) throw new Error('지원하지 않는 국내 종목입니다: ' + code);
  if (!KR_CHART_TIMEFRAMES.hasOwnProperty(timeframe)) throw new Error('지원하지 않는 차트 주기입니다: ' + timeframe);
  var cache = CacheService.getScriptCache();
  var key = 'krChart:v1:' + code + ':' + timeframe;
  var cached = cache.get(key);
  if (cached) return JSON.parse(cached);
  var url = 'https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=' + timeframe +
    '&count=' + KR_CHART_TIMEFRAMES[timeframe] + '&requestType=0';
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: NAVER_HEADERS_ });
  if (res.getResponseCode() !== 200) throw new Error('국내 차트를 불러오지 못했습니다 (HTTP ' + res.getResponseCode() + ').');
  var xml = res.getContentText('EUC-KR');
  var bars = [];
  var re = /data="([^"]+)"/g;
  var m;
  while ((m = re.exec(xml))) {
    var p = m[1].split('|');
    var o = toNumber_(p[1]), h = toNumber_(p[2]), l = toNumber_(p[3]), c = toNumber_(p[4]);
    if (!/^\d{8}$/.test(p[0]) || o == null || h == null || l == null || c == null) continue;
    bars.push([p[0].slice(0, 4) + '-' + p[0].slice(4, 6) + '-' + p[0].slice(6, 8), o, h, l, c, toNumber_(p[5]) || 0]);
  }
  var result = { status: 'success', code: code, timeframe: timeframe, bars: bars };
  try {
    cache.put(key, JSON.stringify(result), KR_CHART_CACHE_SECONDS);
  } catch (err) {
    console.warn('KR chart cache put failed: ' + err);
  }
  return result;
}

function toNumber_(value) {
  var n = Number(String(value == null ? '' : value).replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

/* ───────────────────────── Subscriptions (POST) ───────────────────────── */

// Must match INTERESTS / TIME_SLOTS ids in index.html.
var SUBSCRIBE_INTERESTS = {
  macro: '달러 환율 · 나스닥 · 코스피 · QQQ · S&P500',
  krSemi: '삼성전자 · SK하이닉스',
  bigtech: '애플 · 구글 · 테슬라 · X',
  quantum: '양자컴퓨터 (아이온큐·리게티·디웨이브)'
};
var SUBSCRIBE_TIME_SLOTS = {
  '0730': '출근길 (07:30)',
  '1200': '점심시간 (12:00)',
  '1830': '퇴근길 (18:30)'
};
var SUBSCRIBERS_SHEET_PROP = 'SUBSCRIBERS_SHEET_ID';
// The spreadsheet that holds the 구독자 and 뉴스 tabs (from its URL: /spreadsheets/d/<ID>/edit).
// Leave '' to let the script create and remember its own "FINPULSE 데이터" spreadsheet.
var APP_SPREADSHEET_ID = '1QaHM96C0uO1lPEeZrv5DcolP_6PoqF6VLFFvlFeLO-I';
var SUBSCRIBERS_SHEET_NAME = '구독자';
var SUBSCRIBERS_HEADER = ['이메일', '관심 분야', '관심 분야 ID', '발송 시각', '발송 시각 ID', '상태', '동의', '최초 신청', '최근 변경', '최근 발송'];
// subscribe() writes columns 1–9; column 10 (최근 발송) is written only by the briefing sender.
var SUBSCRIBER_FORM_COLUMNS = 9;
var SUBSCRIBER_LAST_SENT_COL = 10;

/**
 * POST body (JSON, sent as text/plain to avoid a CORS preflight):
 *   { action?: 'subscribe', email, interestIds: [...], timeId, consent: true }
 *   { action: 'unsubscribe', email, token }   ← token comes from buildUnsubscribeUrl(email)
 */
function doPost(e) {
  var result;
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    result = body.action === 'unsubscribe' ? unsubscribe(body) : subscribe(body);
  } catch (err) {
    result = { status: 'error', message: err && err.message ? err.message : '요청을 처리하지 못했습니다.' };
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

/** Adds or updates a subscriber (one row per email). Also callable via google.script.run.subscribe(payload). */
function subscribe(payload) {
  var data = validateSubscription_(payload || {});
  var result = withSubscriberSheet_(function (sheet) {
    var now = new Date();
    var row = findSubscriberRow_(sheet, data.email);
    var values = [data.email, data.interestLabels.join(', '), data.interestIds.join(','), data.timeLabel, data.timeId, '구독', 'Y'];
    if (row) {
      var firstAt = sheet.getRange(row, 8).getValue() || now;
      sheet.getRange(row, 1, 1, SUBSCRIBER_FORM_COLUMNS).setValues([values.concat([firstAt, now])]);
      return { status: 'success', updated: true, message: '구독 설정을 변경했습니다. 다음 ' + data.timeLabel + ' 발송부터 반영됩니다.' };
    }
    sheet.appendRow(values.concat([now, now]));
    return { status: 'success', updated: false, message: '브리핑 구독이 접수되었습니다. ' + data.timeLabel + '에 메일을 보내 드립니다.' };
  });
  // Same link the real briefing mails carry, so the page preview can show a working one.
  result.unsubscribeUrl = buildUnsubscribeUrl(data.email);
  // Confirmation mail goes out after the sheet write; a mail failure must not undo the subscription.
  var mail = sendWelcomeMail_(data, result.unsubscribeUrl, result.updated);
  if (mail.sent) result.message += ' 확인 메일을 ' + data.email + '(으)로 보냈습니다.';
  else if (mail.error) result.message += ' (확인 메일은 보내지 못했습니다: ' + mail.error + ')';
  return result;
}

/**
 * Marks a subscriber as unsubscribed (row is kept for the record).
 * Requires the signed token from the mail link, so nobody can unsubscribe someone else's address.
 */
function unsubscribe(payload) {
  var p = payload || {};
  var email = normalizeEmail_(p.email);
  if (!email || !isValidUnsubscribeToken_(email, p.token)) {
    throw new Error('수신 거부 링크가 올바르지 않습니다. 받으신 메일의 링크를 다시 눌러 주세요.');
  }
  return withSubscriberSheet_(function (sheet) {
    var row = findSubscriberRow_(sheet, email);
    if (row) {
      sheet.getRange(row, 6).setValue('수신 거부');
      sheet.getRange(row, 9).setValue(new Date());
    }
    return { status: 'success', message: '수신 거부가 접수되었습니다. 다음 발송부터 메일이 중단됩니다.' };
  });
}

/* ───────────────────────── Unsubscribe link ───────────────────────── */

var UNSUBSCRIBE_SECRET_PROP = 'UNSUBSCRIBE_SECRET';

/**
 * Link to put in every briefing mail (and in a List-Unsubscribe header):
 *   <web app /exec URL>?action=unsubscribe&email=...&token=...
 */
function buildUnsubscribeUrl(email) {
  var normalized = normalizeEmail_(email);
  if (!normalized) throw new Error('올바른 이메일 주소가 아닙니다: ' + email);
  return webAppUrl_() +
    '?action=unsubscribe&email=' + encodeURIComponent(normalized) +
    '&token=' + unsubscribeToken_(normalized);
}

/** HMAC-SHA256(email) with a per-project secret, base64url. Stable per email, so old mails keep working. */
function unsubscribeToken_(email) {
  var bytes = Utilities.computeHmacSha256Signature(email, getUnsubscribeSecret_(), Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function isValidUnsubscribeToken_(email, token) {
  var expected = unsubscribeToken_(email);
  var given = String(token || '');
  if (given.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

/** Created on first use. Changing it invalidates every unsubscribe link already sent. */
function getUnsubscribeSecret_() {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty(UNSUBSCRIBE_SECRET_PROP);
  if (!secret) {
    secret = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty(UNSUBSCRIBE_SECRET_PROP, secret);
  }
  return secret;
}

/**
 * GET ?action=unsubscribe → confirmation page. Unsubscribing happens only when the reader presses the button,
 * so mail scanners that pre-open links can't unsubscribe people by accident.
 */
function renderUnsubscribePage_(rawEmail, token) {
  var email = normalizeEmail_(rawEmail);
  var valid = !!email && isValidUnsubscribeToken_(email, token);
  var t = HtmlService.createTemplate(UNSUBSCRIBE_PAGE_HTML_);
  t.valid = valid;
  t.email = valid ? email : '';
  t.token = valid ? String(token) : '';
  t.home = webAppUrl_();
  return t.evaluate()
    .setTitle('FINPULSE · 수신 거부')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Called by the confirmation page's button via google.script.run. */
function confirmUnsubscribe(email, token) {
  return unsubscribe({ email: email, token: token });
}

// <?= ?> HTML-escapes, so the email/token are safe to print; the script reads them back from data-* attributes.
var UNSUBSCRIBE_PAGE_HTML_ = [
  '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">',
  '<style>',
  '  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#0f172a;',
  '    font-family:"Pretendard Variable",Pretendard,system-ui,-apple-system,"Malgun Gothic",sans-serif}',
  '  .card{width:min(420px,calc(100% - 32px));background:#fff;border:1px solid #e2e8f0;border-radius:16px;',
  '    box-shadow:0 10px 28px rgba(15,23,42,.06);padding:28px 24px;text-align:center}',
  '  .brand{font-size:12px;font-weight:800;letter-spacing:.14em;color:#2563eb}',
  '  h1{font-size:20px;margin:10px 0 8px} p{font-size:14px;line-height:1.6;color:#475569;margin:0}',
  '  .email{font-weight:700;color:#0f172a;word-break:break-all}',
  '  button{margin-top:20px;width:100%;border:0;border-radius:10px;padding:12px;font-size:15px;font-weight:700;',
  '    background:#2563eb;color:#fff;cursor:pointer} button:disabled{opacity:.6;cursor:default}',
  '  a{display:inline-block;margin-top:14px;font-size:13px;color:#64748b}',
  '  .msg{margin-top:14px;font-size:13px} .ok{color:#047857} .err{color:#b91c1c}',
  '</style></head><body>',
  '<main class="card" id="card" data-email="<?= email ?>" data-token="<?= token ?>">',
  '  <p class="brand">FINPULSE</p>',
  '  <? if (valid) { ?>',
  '    <h1>브리핑 수신을 거부할까요?</h1>',
  '    <p><span class="email"><?= email ?></span><br>주소로 보내는 1분 AI 브리핑을 더 이상 보내지 않습니다.</p>',
  '    <button id="confirm" type="button">수신 거부하기</button>',
  '    <p id="msg" class="msg" role="status" aria-live="polite"></p>',
  '  <? } else { ?>',
  '    <h1>링크를 확인할 수 없습니다</h1>',
  '    <p>링크가 잘렸거나 만료되었습니다. 받으신 메일 하단의 수신 거부 링크를 다시 눌러 주세요.</p>',
  '  <? } ?>',
  '  <a href="<?= home ?>" target="_top">FINPULSE 홈으로</a>',
  '</main>',
  '<script>',
  '  (function () {',
  '    var button = document.getElementById("confirm");',
  '    if (!button) return;',
  '    var card = document.getElementById("card"), msg = document.getElementById("msg");',
  '    button.addEventListener("click", function () {',
  '      button.disabled = true; button.textContent = "처리 중…"; msg.textContent = ""; msg.className = "msg";',
  '      google.script.run',
  '        .withSuccessHandler(function (res) {',
  '          button.textContent = "수신 거부 완료";',
  '          msg.className = "msg ok"; msg.textContent = res.message;',
  '        })',
  '        .withFailureHandler(function (err) {',
  '          button.disabled = false; button.textContent = "다시 시도";',
  '          msg.className = "msg err"; msg.textContent = (err && err.message) || "처리하지 못했습니다.";',
  '        })',
  '        .confirmUnsubscribe(card.dataset.email, card.dataset.token);',
  '    });',
  '  })();',
  '</script></body></html>'
].join('\n');

function validateSubscription_(p) {
  var email = normalizeEmail_(p.email);
  if (!email) throw new Error('올바른 이메일 주소를 입력해 주세요.');
  if (p.consent !== true) throw new Error('이메일 수집 및 뉴스레터 수신 동의가 필요합니다.');
  var ids = Array.isArray(p.interestIds) ? p.interestIds : [];
  var interestIds = ids.filter(function (id, i) {
    return SUBSCRIBE_INTERESTS.hasOwnProperty(id) && ids.indexOf(id) === i;
  });
  if (!interestIds.length) throw new Error('관심 분야를 하나 이상 선택해 주세요.');
  var timeId = String(p.timeId || '');
  if (!SUBSCRIBE_TIME_SLOTS.hasOwnProperty(timeId)) throw new Error('발송 시각을 선택해 주세요.');
  return {
    email: email,
    interestIds: interestIds,
    interestLabels: interestIds.map(function (id) { return SUBSCRIBE_INTERESTS[id]; }),
    timeId: timeId,
    timeLabel: SUBSCRIBE_TIME_SLOTS[timeId]
  };
}

function normalizeEmail_(value) {
  var email = String(value || '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : '';
}

/** Runs fn(sheet) under a script lock so simultaneous sign-ups can't create duplicate rows. */
function withSubscriberSheet_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('요청이 많아 잠시 후 다시 시도해 주세요.');
  try {
    return fn(getSubscriberSheet_());
  } finally {
    lock.releaseLock();
  }
}

/** The project's spreadsheet (구독자 + 뉴스 sheets), created on first use; its id is kept in script properties. */
function getAppSpreadsheet_() {
  if (APP_SPREADSHEET_ID) {
    try {
      return SpreadsheetApp.openById(APP_SPREADSHEET_ID);
    } catch (err) {
      throw new Error('APP_SPREADSHEET_ID 시트를 열 수 없습니다. 시트 주소의 ID가 맞는지, 이 스크립트 계정이 편집 권한을 가졌는지 확인하세요. (' + err.message + ')');
    }
  }
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(SUBSCRIBERS_SHEET_PROP);
  var ss = null;
  if (id) {
    try { ss = SpreadsheetApp.openById(id); } catch (err) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('FINPULSE 데이터');
    props.setProperty(SUBSCRIBERS_SHEET_PROP, ss.getId());
  }
  return ss;
}

/**
 * Run once from the editor after setting APP_SPREADSHEET_ID: copies the 구독자 and 뉴스 rows saved so far in the
 * auto-created "FINPULSE 데이터" spreadsheet into APP_SPREADSHEET_ID. Rows already there are skipped
 * (구독자 by email, 뉴스 by link), so running it twice is safe. The old spreadsheet is left untouched.
 */
function copyDataToAppSpreadsheet() {
  if (!APP_SPREADSHEET_ID) throw new Error('먼저 APP_SPREADSHEET_ID에 옮길 시트의 ID를 넣어 주세요.');
  var props = PropertiesService.getScriptProperties();
  var oldId = props.getProperty(SUBSCRIBERS_SHEET_PROP);
  var target = getAppSpreadsheet_();
  if (!oldId || oldId === APP_SPREADSHEET_ID) {
    getOrCreateSheet_(SUBSCRIBERS_SHEET_NAME, SUBSCRIBERS_HEADER);
    getOrCreateSheet_(NEWS_SHEET_NAME, NEWS_HEADER);
    console.log('옮길 이전 시트가 없습니다. 탭만 준비했습니다: ' + target.getUrl());
    return;
  }
  var source = SpreadsheetApp.openById(oldId);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('다른 작업이 진행 중입니다. 잠시 후 다시 실행해 주세요.');
  try {
    var subs = copySheetRows_(source, SUBSCRIBERS_SHEET_NAME, SUBSCRIBERS_HEADER, 1, function (v) {
      return String(v).toLowerCase();
    });
    var news = copySheetRows_(source, NEWS_SHEET_NAME, NEWS_HEADER, NEWS_LINK_COL, String);
    if (news.added) {
      var sheet = target.getSheetByName(NEWS_SHEET_NAME);
      sheet.getRange(news.start, 5, news.added, 1).setNumberFormat('yyyy-mm-dd hh:mm');
      sheet.getRange(news.start, 7, news.added, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    }
    console.log('구독자 ' + subs.added + '줄, 뉴스 ' + news.added + '줄을 옮겼습니다 (이미 있던 ' +
      (subs.skipped + news.skipped) + '줄은 건너뜀): ' + target.getUrl());
  } finally {
    lock.releaseLock();
  }
}

/** Appends source rows whose key column isn't already in the target sheet. */
function copySheetRows_(source, name, header, keyCol, keyOf) {
  var from = source.getSheetByName(name);
  var to = getOrCreateSheet_(name, header);
  var result = { added: 0, skipped: 0, start: to.getLastRow() + 1 };
  if (!from || from.getLastRow() < 2) return result;
  var rows = from.getRange(2, 1, from.getLastRow() - 1, header.length).getValues();
  var seen = {};
  if (to.getLastRow() >= 2) {
    to.getRange(2, keyCol, to.getLastRow() - 1, 1).getValues().forEach(function (r) { seen[keyOf(r[0])] = true; });
  }
  var fresh = rows.filter(function (r) {
    var key = keyOf(r[keyCol - 1]);
    if (!key || seen[key]) { result.skipped++; return false; }
    seen[key] = true;
    return true;
  });
  if (fresh.length) to.getRange(result.start, 1, fresh.length, header.length).setValues(fresh);
  result.added = fresh.length;
  return result;
}

/** Returns the named sheet, creating it (and its bold, frozen header row) if missing. */
function getOrCreateSheet_(name, header) {
  var ss = getAppSpreadsheet_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    // A brand-new spreadsheet comes with one empty "Sheet1"; reuse it instead of leaving it behind.
    var first = ss.getSheets()[0];
    var reusable = ss.getSheets().length === 1 && first.getLastRow() === 0 && !/^(구독자|뉴스)$/.test(first.getName());
    sheet = reusable ? first : ss.insertSheet(name);
    if (reusable) sheet.setName(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, header.length).setFontWeight('bold');
  }
  return sheet;
}

function getSubscriberSheet_() {
  var sheet = getOrCreateSheet_(SUBSCRIBERS_SHEET_NAME, SUBSCRIBERS_HEADER);
  // Sheets created before the 최근 발송 column existed: add its header once.
  var lastSentHeader = sheet.getRange(1, SUBSCRIBER_LAST_SENT_COL);
  if (!lastSentHeader.getValue()) lastSentHeader.setValue(SUBSCRIBERS_HEADER[SUBSCRIBER_LAST_SENT_COL - 1]).setFontWeight('bold');
  return sheet;
}

/* ───────────────────────── News archive (뉴스 sheet) ───────────────────────── */

var NEWS_SHEET_NAME = '뉴스';
var NEWS_HEADER = ['수집 날짜', '카테고리', '제목', '언론사', '게시 시각', '기사 링크', '수집 시각'];
var NEWS_LINK_COL = 6;
// Duplicates are always recent, so only the last N rows are checked (keeps writes fast as the sheet grows).
var NEWS_DEDUPE_LOOKBACK_ROWS = 3000;

/**
 * Appends this collection's articles to the 뉴스 sheet, skipping links already saved.
 * Returns the number of rows added. Caller must hold the script lock.
 */
function saveNewsToSheet_(feed) {
  if (!feed || !feed.news || !feed.news.length) return 0;
  var sheet = getOrCreateSheet_(NEWS_SHEET_NAME, NEWS_HEADER);
  var last = sheet.getLastRow();
  var seen = {};
  if (last >= 2) {
    var from = Math.max(2, last - NEWS_DEDUPE_LOOKBACK_ROWS + 1);
    sheet.getRange(from, NEWS_LINK_COL, last - from + 1, 1).getValues().forEach(function (r) {
      seen[String(r[0])] = true;
    });
  }
  var collectedAt = new Date(feed.updatedAt || Date.now());
  // Oldest first, so the sheet reads top-to-bottom in time order.
  var rows = feed.news.slice().reverse().filter(function (item) {
    if (!item.url || seen[item.url]) return false;
    seen[item.url] = true;
    return true;
  }).map(function (item) {
    return [
      feed.date,
      item.category,
      item.title,
      item.source,
      item.time ? new Date(item.time) : '',
      item.url,
      collectedAt
    ];
  });
  if (!rows.length) return 0;
  var start = last + 1;
  sheet.getRange(start, 1, rows.length, NEWS_HEADER.length).setValues(rows);
  sheet.getRange(start, 5, rows.length, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  sheet.getRange(start, 7, rows.length, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  return rows.length;
}

/** Run from the editor: collects news now (ignoring the 1-minute limit) and saves it to the 뉴스 sheet. */
function saveNewsNow() {
  var feed = getNewsFeed_(true, true);
  console.log(feed.news.length + '건 수집, 뉴스 시트에 ' + (feed.archived || 0) + '건 추가: ' + getAppSpreadsheet_().getUrl());
}

/** 1-based row of the email, or 0. */
function findSubscriberRow_(sheet, email) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var emails = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < emails.length; i++) {
    if (String(emails[i][0]).toLowerCase() === email) return i + 2;
  }
  return 0;
}

/** Run once from the editor: creates the spreadsheet with 구독자 and 뉴스 sheets (authorising Sheets access) and logs its URL. */
function setupSubscriberSheet() {
  getSubscriberSheet_();
  getOrCreateSheet_(NEWS_SHEET_NAME, NEWS_HEADER);
  console.log('FINPULSE 데이터 시트: ' + getAppSpreadsheet_().getUrl());
}

/* ───────────────────────── Mail: 구독 확인 + 정기 브리핑 ─────────────────────────
 * 처음 한 번, 편집기에서 installBriefingTriggers 를 실행하세요. 메일 발송 권한을 승인하고
 * 07:30 / 12:00 / 18:30(KST, Apps Script 특성상 ±15분) 발송 트리거 3개를 설치합니다.
 * 바로 확인하려면 sendTestBriefing 을 실행하면 스크립트 계정 주소로 브리핑이 한 통 갑니다.
 * 발송 기록은 편집기 왼쪽 "실행" 메뉴의 로그와 구독자 시트의 '최근 발송' 열에서 볼 수 있습니다.
 */

// Public /exec URL (same as GAS_WEB_APP_URL in index.html). ScriptApp.getService().getUrl() can return the /dev
// URL or another deployment, especially inside triggers, so mail links use this.
var WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbxnmgwGfg2gcr3hLQwIPzsxnR1h2xnjNQZbCL-cU5u4OoP3AIBTy90R6My_SSoJuLGp/exec';
var MAIL_SENDER_NAME = 'FINPULSE';
// The subscribe form is public: at most one confirmation mail per address per this many seconds.
var WELCOME_MAIL_COOLDOWN_SECONDS = 600;
var BRIEFING_HEADLINES_PER_SECTION = 5;
// Which news category (NEWS_CATEGORIES id) feeds each subscription interest.
var BRIEFING_SECTIONS = {
  macro: { newsCategory: 'macro', title: '환율 · 지수' },
  krSemi: { newsCategory: 'domestic', title: '국내 반도체', quoteCodes: ['005930', '000660'] },
  bigtech: { newsCategory: 'global', title: '미국 빅테크' },
  quantum: { newsCategory: 'quantum', title: '양자컴퓨터' }
};
var BRIEFING_SLOT_HOURS = { '0730': [7, 30], '1200': [12, 0], '1830': [18, 30] };

function webAppUrl_() {
  return WEB_APP_URL || ScriptApp.getService().getUrl();
}

function sendBriefing0730() { sendBriefingsForSlot_('0730'); }
function sendBriefing1200() { sendBriefingsForSlot_('1200'); }
function sendBriefing1830() { sendBriefingsForSlot_('1830'); }

/** Run once from the editor: authorises MailApp and (re)installs the three daily briefing triggers. */
function installBriefingTriggers() {
  var handlers = ['sendBriefing0730', 'sendBriefing1200', 'sendBriefing1830'];
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (handlers.indexOf(trigger.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(trigger);
  });
  Object.keys(BRIEFING_SLOT_HOURS).forEach(function (timeId) {
    var hm = BRIEFING_SLOT_HOURS[timeId];
    ScriptApp.newTrigger('sendBriefing' + timeId).timeBased().everyDays(1).atHour(hm[0]).nearMinute(hm[1]).inTimezone(TIME_ZONE).create();
  });
  console.log('브리핑 트리거 3개 설치 완료. 오늘 남은 메일 발송 한도: ' + MailApp.getRemainingDailyQuota() + '통');
}

/** Run from the editor: sends a briefing with every section to the script owner's address, right now. */
function sendTestBriefing() {
  var email = Session.getEffectiveUser().getEmail();
  var feed = getNewsFeed(false);
  sendBriefingMail_({ email: email, interestIds: Object.keys(BRIEFING_SECTIONS), timeId: '0730' }, feed, loadBriefingQuotes_());
  console.log('테스트 브리핑을 ' + email + '(으)로 보냈습니다. 뉴스 ' + feed.news.length + '건 기준.');
}

/** Sends the confirmation mail. Never throws: returns { sent, error } so subscribe() still succeeds. */
function sendWelcomeMail_(data, unsubscribeUrl, updated) {
  var cache = CacheService.getScriptCache();
  var cooldownKey = 'welcomeMail:' + data.email;
  if (cache.get(cooldownKey)) {
    console.log('확인 메일 생략 (최근 ' + WELCOME_MAIL_COOLDOWN_SECONDS / 60 + '분 안에 보냄): ' + data.email);
    return { sent: false, error: '' };
  }
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('오늘 메일 발송 한도를 모두 썼습니다');
    var subject = '[FINPULSE] ' + (updated ? '브리핑 구독 설정이 변경되었습니다' : '1분 AI 브리핑 구독을 환영합니다');
    var intro = updated
      ? '구독 설정이 아래와 같이 변경되었습니다. 다음 발송부터 반영됩니다.'
      : '구독이 완료되었습니다. 매일 아래 시각에 관심 분야만 담은 브리핑을 보내 드립니다.';
    var rows = [
      ['받는 주소', data.email],
      ['관심 분야', data.interestLabels.join(', ')],
      ['발송 시각', data.timeLabel + ' · 매일']
    ];
    var html = mailLayout_(
      updated ? '구독 설정 변경' : '구독 완료',
      '<p style="margin:0 0 16px;font-size:14px;line-height:1.7;color:#334155">' + esc_(intro) + '</p>' +
      '<table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px">' +
        rows.map(function (r) {
          return '<tr><td style="padding:8px 0;color:#64748b;width:84px;vertical-align:top">' + esc_(r[0]) + '</td>' +
            '<td style="padding:8px 0;color:#0f172a;font-weight:600">' + esc_(r[1]) + '</td></tr>';
        }).join('') +
      '</table>',
      unsubscribeUrl
    );
    var text = intro + '\n\n' + rows.map(function (r) { return r[0] + ': ' + r[1]; }).join('\n') +
      '\n\n수신 거부: ' + unsubscribeUrl;
    MailApp.sendEmail({ to: data.email, subject: subject, body: text, htmlBody: html, name: MAIL_SENDER_NAME });
    cache.put(cooldownKey, '1', WELCOME_MAIL_COOLDOWN_SECONDS);
    console.log('확인 메일 발송: ' + data.email);
    return { sent: true, error: '' };
  } catch (err) {
    console.error('확인 메일 발송 실패 (' + data.email + '): ' + (err && err.stack || err));
    return { sent: false, error: String(err && err.message || err) };
  }
}

/**
 * Active (상태 = 구독) subscribers. Read as displayed text: Sheets turns '0730' into 730 and a hand-typed '15:00'
 * into a time value, so the 발송 시각 ID is normalised to 4 digits ('0730', '1500').
 */
function readActiveSubscribers_() {
  return withSubscriberSheet_(function (sheet) {
    var last = sheet.getLastRow();
    if (last < 2) return [];
    return sheet.getRange(2, 1, last - 1, SUBSCRIBERS_HEADER.length).getDisplayValues().map(function (r, i) {
      return {
        row: i + 2,
        email: normalizeEmail_(r[0]),
        interestIds: String(r[2]).split(',').map(function (id) { return id.trim(); }).filter(Boolean),
        timeId: ('0000' + String(r[4]).replace(/\D/g, '')).slice(-4),
        status: String(r[5]).trim(),
        lastSent: String(r[9]).trim()
      };
    }).filter(function (s) {
      if (!s.email) return false;
      if (s.status !== '구독') {
        console.log('제외 (상태: ' + (s.status || '빈칸') + '): ' + s.email);
        return false;
      }
      return true;
    });
  });
}

/**
 * Run from the editor to test: sends the briefing to every active subscriber right now, whatever their 발송 시각.
 * Doesn't touch '최근 발송', so the scheduled mail still goes out later today.
 */
function sendBriefingNow() {
  var subscribers = readActiveSubscribers_();
  console.log('즉시 발송 대상 ' + subscribers.length + '명: ' + subscribers.map(function (s) { return s.email; }).join(', '));
  if (!subscribers.length) return;
  var feed = getNewsFeed(false);
  var quotes = loadBriefingQuotes_();
  subscribers.forEach(function (s) {
    try {
      sendBriefingMail_(s, feed, quotes);
      console.log('발송 완료: ' + s.email);
    } catch (err) {
      console.error('발송 실패 (' + s.email + '): ' + (err && err.stack || err));
    }
  });
  console.log('남은 하루 발송 한도: ' + MailApp.getRemainingDailyQuota() + '통');
}

/** Trigger body: sends today's briefing to every active subscriber of this slot who hasn't received it yet. */
function sendBriefingsForSlot_(timeId) {
  var stamp = todayKst_() + ' ' + timeId;
  var all = readActiveSubscribers_();
  var subscribers = all.filter(function (s) { return s.timeId === timeId && s.lastSent !== stamp; });
  console.log(stamp + ' 브리핑 대상 ' + subscribers.length + '명 (구독 중 ' + all.length + '명, 발송 시각 ' +
    all.map(function (s) { return s.timeId; }).join(',') + ')');
  if (!subscribers.length) return;

  var feed = getNewsFeed(false);
  if (!feed.news.length) console.warn('뉴스가 비어 있습니다: ' + (feed.errors || []).join(' | '));
  var quotes = loadBriefingQuotes_();
  var sent = 0;
  var failed = 0;
  for (var i = 0; i < subscribers.length; i++) {
    var s = subscribers[i];
    if (MailApp.getRemainingDailyQuota() < 1) {
      console.error('메일 발송 한도 초과로 ' + (subscribers.length - i) + '명에게 보내지 못했습니다.');
      break;
    }
    try {
      sendBriefingMail_(s, feed, quotes);
      // Record per row right away so a re-run (or a trigger that fires twice) never double-sends.
      // Leading ' keeps Sheets from turning the stamp into a date; getValues() returns it without the quote.
      getSubscriberSheet_().getRange(s.row, SUBSCRIBER_LAST_SENT_COL).setValue("'" + stamp);
      sent++;
    } catch (err) {
      failed++;
      console.error('브리핑 발송 실패 (' + s.email + '): ' + (err && err.stack || err));
    }
  }
  console.log(stamp + ' 브리핑 발송 완료: 성공 ' + sent + ', 실패 ' + failed + ', 남은 한도 ' + MailApp.getRemainingDailyQuota());
}

function loadBriefingQuotes_() {
  try {
    var byCode = {};
    getKrQuotes().quotes.forEach(function (q) { byCode[q.code] = q; });
    return byCode;
  } catch (err) {
    console.warn('브리핑 시세 조회 실패: ' + err);
    return {};
  }
}

function sendBriefingMail_(subscriber, feed, quotes) {
  var tid = String(subscriber.timeId || '');
  var slot = SUBSCRIBE_TIME_SLOTS[tid] || (tid.length === 4 ? tid.slice(0, 2) + ':' + tid.slice(2) : '');
  var dateLabel = Utilities.formatDate(new Date(), TIME_ZONE, 'M월 d일');
  var ids = subscriber.interestIds.filter(function (id) { return BRIEFING_SECTIONS.hasOwnProperty(id); });
  if (!ids.length) ids = Object.keys(BRIEFING_SECTIONS);
  var textParts = [];
  var sectionsHtml = ids.map(function (id) {
    var section = BRIEFING_SECTIONS[id];
    var items = feed.news.filter(function (n) { return n.categoryId === section.newsCategory; }).slice(0, BRIEFING_HEADLINES_PER_SECTION);
    var quoteHtml = '';
    var quoteText = [];
    (section.quoteCodes || []).forEach(function (code) {
      var q = quotes[code];
      if (!q || q.price == null) return;
      var color = q.change > 0 ? '#e11d48' : q.change < 0 ? '#2563eb' : '#64748b';
      var sign = q.change > 0 ? '▲' : q.change < 0 ? '▼' : '';
      var pct = (q.changePct > 0 ? '+' : '') + Number(q.changePct).toFixed(2) + '%';
      quoteHtml += '<span style="display:inline-block;margin:0 14px 6px 0;font-size:13px;color:#0f172a"><b>' + esc_(q.name) + '</b> ' +
        Number(q.price).toLocaleString('ko-KR') + '원 <span style="color:' + color + '">' + sign + ' ' + pct + '</span></span>';
      quoteText.push(q.name + ' ' + Number(q.price).toLocaleString('ko-KR') + '원 ' + pct);
    });
    textParts.push('■ ' + section.title + (quoteText.length ? '\n' + quoteText.join(' / ') : '') + '\n' +
      (items.length ? items.map(function (n) { return '- ' + n.title + ' (' + n.source + ')\n  ' + n.url; }).join('\n') : '- 오늘 수집된 기사가 없습니다.'));
    return '<div style="padding:18px 0;border-top:1px solid #e2e8f0">' +
      '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#0f172a">' + esc_(section.title) + '</p>' +
      (quoteHtml ? '<p style="margin:0 0 6px">' + quoteHtml + '</p>' : '') +
      (items.length
        ? '<ul style="margin:0;padding-left:18px">' + items.map(function (n) {
            return '<li style="margin:0 0 8px;font-size:14px;line-height:1.55"><a href="' + esc_(n.url) + '" style="color:#0f172a;text-decoration:none">' + esc_(n.title) + '</a>' +
              ' <span style="font-size:12px;color:#94a3b8">' + esc_(n.source) + '</span></li>';
          }).join('') + '</ul>'
        : '<p style="margin:0;font-size:13px;color:#94a3b8">오늘 수집된 기사가 없습니다.</p>') +
    '</div>';
  }).join('');
  var unsubscribeUrl = buildUnsubscribeUrl(subscriber.email);
  var subject = '[FINPULSE] ' + dateLabel + ' ' + slot + ' AI 브리핑';
  var html = mailLayout_(dateLabel + ' · ' + slot,
    '<p style="margin:0 0 4px;font-size:14px;line-height:1.7;color:#334155">선택하신 관심 분야의 오늘 주요 소식입니다.</p>' + sectionsHtml +
    '<p style="margin:16px 0 0;font-size:12px;line-height:1.6;color:#94a3b8">본 메일은 투자 권유가 아니며, 시장을 짧게 이해하기 위한 정보 요약입니다. 거래 판단과 그 결과는 수신자에게 있습니다.</p>',
    unsubscribeUrl);
  var text = subject + '\n\n' + textParts.join('\n\n') + '\n\n전체 보기: ' + webAppUrl_() + '\n수신 거부: ' + unsubscribeUrl;
  MailApp.sendEmail({ to: subscriber.email, subject: subject, body: text, htmlBody: html, name: MAIL_SENDER_NAME });
}

/** Shared mail frame (inline styles only: mail clients drop <style> blocks). */
function mailLayout_(heading, bodyHtml, unsubscribeUrl) {
  return '<div style="background:#f8fafc;padding:24px 12px;font-family:\'Pretendard\',\'Apple SD Gothic Neo\',\'Malgun Gothic\',sans-serif">' +
    '<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden">' +
      '<div style="background:#2563eb;color:#ffffff;padding:22px 24px">' +
        '<p style="margin:0;font-size:12px;font-weight:800;letter-spacing:.14em;opacity:.85">FINPULSE</p>' +
        '<p style="margin:6px 0 0;font-size:20px;font-weight:700">1분 AI 브리핑</p>' +
        '<p style="margin:4px 0 0;font-size:13px;opacity:.9">' + esc_(heading) + '</p>' +
      '</div>' +
      '<div style="padding:22px 24px">' + bodyHtml +
        '<p style="margin:20px 0 0"><a href="' + esc_(webAppUrl_()) + '" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:10px 18px;border-radius:10px">FINPULSE에서 시세 보기</a></p>' +
        '<p style="margin:20px 0 0;padding-top:14px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b">더 이상 브리핑을 받지 않으려면 ' +
          '<a href="' + esc_(unsubscribeUrl) + '" style="color:#2563eb;font-weight:700">수신 거부</a>를 눌러 주세요.</p>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function esc_(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ───────────────────────── RSS helpers ───────────────────────── */

function rssUrl_(query) {
  // Keep the "+" separators from the query spec, encode everything else (Korean, ":").
  var q = encodeURIComponent(query).replace(/%2B/g, '+');
  return 'https://news.google.com/rss/search?q=' + q + '&hl=ko&gl=KR&ceid=KR:ko';
}

function parseRss_(xml) {
  var channel = XmlService.parse(xml).getRootElement().getChild('channel');
  if (!channel) return [];
  return channel.getChildren('item').map(function (el) {
    var sourceEl = el.getChild('source');
    var source = sourceEl ? sourceEl.getText().trim() : '';
    var pub = new Date(el.getChildText('pubDate'));
    return {
      title: cleanTitle_(el.getChildText('title') || '', source),
      source: source || 'Google 뉴스',
      url: (el.getChildText('link') || '').trim(),
      time: isNaN(pub.getTime()) ? '' : pub.toISOString()
    };
  }).filter(function (item) {
    return item.title && item.url;
  });
}

/** Removes the trailing " - 언론사명" Google News appends to every title. */
function cleanTitle_(title, source) {
  var t = String(title).replace(/\s+/g, ' ').trim();
  if (source) {
    var suffix = ' - ' + source;
    if (t.slice(-suffix.length) === suffix) return t.slice(0, -suffix.length).trim();
  }
  return t.replace(/\s+[-–—|]\s+[^-–—|]{1,40}$/, '').trim();
}

/** Normalised title for duplicate detection (case, spacing and punctuation ignored). */
function titleKey_(title) {
  return String(title).toLowerCase().replace(/[\s"'“”‘’.,·…!?\[\]()<>「」『』-]/g, '');
}

function todayKst_() {
  return Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd');
}
