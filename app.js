// Grain bids TV display.
//   /<location-id>/      -> full-screen board for one location (e.g. /schuyler/)
//   /?loc=<location-id>  -> same thing
//   /                    -> directory of location links (for setting up PosterBooking)
(function () {
  'use strict';

  var REFRESH_MS = 600000;                 // re-fetch data every 10 minutes
  var RELOAD_MS = 6 * 60 * 60 * 1000;      // full reload every 6 hours to pick up code changes
  // The scraper saves on every run (~10 min); this allows for a couple of missed or late runs.
  var STALE_MINUTES = 30;
  var TZ = 'America/Chicago';
  var FS_MIN = 0.5;
  var FS_MAX = 1.8;

  var cropClassMap = {
    corn: 'crop-corn', soy: 'crop-soy', wheat: 'crop-wheat', milo: 'crop-milo',
    oats: 'crop-oats', barley: 'crop-barley', beans: 'crop-beans'
  };
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Resolve data/ relative to this script so location subfolders work too.
  var scriptSrc = document.currentScript && document.currentScript.src;
  var DATA_URL = new URL('data/grain-bids.json', scriptSrc || location.href).href;
  var SITE_ROOT = new URL('./', scriptSrc || location.href).href;

  var locationId = document.body.getAttribute('data-location') ||
    new URLSearchParams(location.search).get('loc') || '';

  var lastPayload = null;
  var fetchFailed = false;
  var ui = {};

  // ---------- Helpers ----------
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '—';
    var time = d.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
    var day = d.toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
    return time + ' CT · ' + day;
  }

  function ym(s) {
    var m = /^(\d{4})-(\d{2})/.exec(s || '');
    return m ? { y: m[1].slice(2), m: MONTHS[parseInt(m[2], 10) - 1] } : null;
  }

  // "2026-10-01".."2026-10-31" -> "Oct '26";  "2026-10-01".."2026-11-30" -> "Oct–Nov '26"
  function fmtDelivery(start, end) {
    var a = ym(start), b = ym(end);
    if (!a) return '—';
    if (!b || (a.y === b.y && a.m === b.m)) return a.m + " '" + a.y;
    if (a.y === b.y) return a.m + '–' + b.m + " '" + a.y;
    return a.m + " '" + a.y + '–' + b.m + " '" + b.y;
  }

  // Futures change in $/bu -> cents: 0.03 -> "▲ 3¢", -0.0675 -> "▼ 6.75¢"
  function fmtChange(v) {
    if (typeof v !== 'number' || !isFinite(v)) return { text: '—', cls: '' };
    var s = String(Math.round(Math.abs(v) * 10000) / 100) + '¢';
    if (v > 0) return { text: '▲ ' + s, cls: 'up' };
    if (v < 0) return { text: '▼ ' + s, cls: 'down' };
    return { text: 'UNCH', cls: '' };
  }

  function fmtBasis(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '—';
    return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2);
  }

  function fmtCash(v, fallback) {
    return typeof v === 'number' && isFinite(v) ? '$' + v.toFixed(2) : (fallback || '—');
  }

  // ---------- Stage (fixed 1920x1080, scaled to the screen) ----------
  function buildStage() {
    var stage = el('div');
    stage.id = 'stage';

    var top = el('header', 'top-bar');
    // Reversed (white) logo from the brand guide, for the dark bar. Hidden on non-Frontier pages.
    var logo = el('img', 'brand-logo');
    logo.src = new URL('assets/frontier-logo-reversed.svg', SITE_ROOT).href;
    logo.alt = 'Frontier Cooperative';
    top.appendChild(logo);
    var title = el('div', 'title');
    ui.locName = el('span', 'title-main', 'Grain Bids');
    title.appendChild(ui.locName);
    title.appendChild(el('span', 'title-sub', 'Cash Bids'));
    top.appendChild(title);
    var upd = el('div', 'updated');
    upd.appendChild(el('span', 'updated-label', 'Bids updated'));
    ui.updatedTime = el('span', 'updated-time', 'Loading…');
    upd.appendChild(ui.updatedTime);
    var status = el('span', 'status-line');
    ui.marketStatus = el('span', 'market-status');
    status.appendChild(ui.marketStatus);
    ui.checkedTime = el('span', 'checked-time');
    status.appendChild(ui.checkedTime);
    upd.appendChild(status);
    top.appendChild(upd);

    ui.board = el('main', 'board');
    var bottom = el('footer', 'bottom-bar');
    ui.notices = el('div', 'notices');
    bottom.appendChild(ui.notices);
    bottom.appendChild(el('div', 'tagline', 'Experience the Difference'));

    stage.appendChild(top);
    stage.appendChild(ui.board);
    stage.appendChild(bottom);
    document.body.appendChild(stage);
    ui.stage = stage;
    ui.topBar = top;
  }

  // The stage itself is sized by CSS (rem tied to vw/vh). This only re-fits table text
  // when the screen size changes, since some players settle their size after loading.
  var lastSize = '';
  function refit() {
    var size = window.innerWidth + 'x' + window.innerHeight;
    if (size === lastSize) return;
    lastSize = size;
    if (ui.board.querySelector('.crop-panel')) fitBoard();
    if (ui.debug) renderDebug();
  }

  // Add ?debug to any URL to see what the screen reports (useful for TV players).
  function renderDebug() {
    var de = document.documentElement;
    ui.debug.textContent = 'inner ' + window.innerWidth + 'x' + window.innerHeight +
      ' · client ' + de.clientWidth + 'x' + de.clientHeight +
      ' · screen ' + screen.width + 'x' + screen.height +
      ' · dpr ' + window.devicePixelRatio +
      ' · 1rem=' + getComputedStyle(de).fontSize +
      ' · fs ' + (ui.stage.style.getPropertyValue('--fs') || '1') +
      '\n' + navigator.userAgent;
  }

  // Largest text scale at which no panel overflows (binary search).
  function fitBoard() {
    var panels = ui.board.querySelectorAll('.crop-panel');
    function fits() {
      for (var i = 0; i < panels.length; i++) {
        var p = panels[i];
        if (p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1) return false;
      }
      return true;
    }
    ui.stage.style.removeProperty('--row-h');
    var lo = FS_MIN, hi = FS_MAX;
    for (var i = 0; i < 12; i++) {
      var mid = (lo + hi) / 2;
      ui.stage.style.setProperty('--fs', mid);
      if (fits()) lo = mid; else hi = mid;
    }
    ui.stage.style.setProperty('--fs', lo);

    // Text is usually width-bound; spread rows over the leftover height so panels don't end half-empty.
    // Same row height in every panel so the delivery months line up across crops.
    var maxRows = 0, avail = Infinity;
    for (var j = 0; j < panels.length; j++) {
      var p = panels[j];
      var rows = p.querySelectorAll('tbody tr').length;
      maxRows = Math.max(maxRows, rows);
      var used = p.querySelector('.crop-head').offsetHeight + p.querySelector('thead').offsetHeight;
      avail = Math.min(avail, p.clientHeight - used);
    }
    if (maxRows && isFinite(avail)) {
      ui.stage.style.setProperty('--row-h', Math.floor(avail / maxRows) + 'px');
    }
  }

  // ---------- Location board ----------
  function cropRows(c) {
    if (c.bids && c.bids.length) return c.bids;
    // Older payloads without the full list: show the single summary price.
    return [{ deliveryStart: c.deliveryStart, deliveryEnd: c.deliveryEnd, basisMonth: c.basisMonth,
      futuresChange: c.futuresChange, basis: c.basis, cash: c.cash, price: c.price }];
  }

  function renderPanel(c) {
    var panel = el('section', 'crop-panel ' + (cropClassMap[c.color] || 'crop-other'));
    var head = el('h2', 'crop-head');
    head.appendChild(el('span', null, c.name));
    if (c.location) head.appendChild(el('span', 'crop-location', c.location));
    panel.appendChild(head);

    var table = el('table', 'bids');
    var thead = el('thead');
    var hr = el('tr');
    ['Delivery', 'Futures', 'Change', 'Basis', 'Cash'].forEach(function (h) { hr.appendChild(el('th', null, h)); });
    thead.appendChild(hr);
    table.appendChild(thead);

    var tbody = el('tbody');
    cropRows(c).forEach(function (b) {
      var tr = el('tr');
      tr.appendChild(el('td', 'c-delivery', fmtDelivery(b.deliveryStart, b.deliveryEnd)));
      tr.appendChild(el('td', 'c-futures', b.basisMonth || '—'));
      var chg = fmtChange(b.futuresChange);
      tr.appendChild(el('td', 'c-change ' + chg.cls, chg.text));
      tr.appendChild(el('td', 'c-basis', fmtBasis(b.basis)));
      tr.appendChild(el('td', 'c-cash', fmtCash(b.cash, b.price)));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    panel.appendChild(table);
    return panel;
  }

  function renderLocation(payload, loc) {
    document.title = loc.label + ' · Grain Bids';
    ui.locName.textContent = loc.label;
    document.body.classList.toggle('brand-none', loc.brand === 'none');
    ui.board.innerHTML = '';

    var crops = loc.crops || [];
    var cols = Math.min(Math.max(crops.length, 1), 3);
    ui.board.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    ui.board.style.gridTemplateRows = 'repeat(' + Math.max(Math.ceil(crops.length / cols), 1) + ', minmax(0, 1fr))';
    crops.forEach(function (c) { ui.board.appendChild(renderPanel(c)); });
    if (!crops.length) ui.board.appendChild(el('div', 'board-message', 'No bids posted for this location.'));

    ui.currentLoc = loc;
    renderUpdated(payload, loc);
    var notices = (loc.notices || []).filter(function (n) { return n && n !== 'Waiting for update'; });
    if (!notices.length) notices = ['Data provided by StoneX. All prices delayed 10 minutes.'];
    var warn = [];
    if (fetchFailed) warn.push('Connection issue — showing last loaded prices');
    if (loc.ok === false) warn.push(loc.lastSuccessAt ? 'Showing last known prices' : 'Prices unavailable');
    renderNotices(warn, notices);
    fitBoard();
    lastSize = window.innerWidth + 'x' + window.innerHeight;
    if (ui.debug) renderDebug();
  }

  // ---------- Directory (site root) ----------
  function renderDirectory(payload) {
    document.body.classList.add('directory-mode');
    ui.locName.textContent = 'Grain Bids';
    ui.board.innerHTML = '';
    var locs = payload.locations || [];
    var cols = locs.length > 24 ? 6 : 4;
    ui.board.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    ui.board.style.gridTemplateRows = 'repeat(' + Math.max(Math.ceil(locs.length / cols), 1) + ', minmax(0, 1fr))';
    locs.forEach(function (l) {
      var a = el('a', 'dir-link');
      a.href = SITE_ROOT + l.id + '/';
      a.title = SITE_ROOT + l.id + '/';
      a.appendChild(el('span', 'dir-name', l.label));
      ui.board.appendChild(a);
    });
    renderUpdated(payload);
    renderNotices(fetchFailed ? ['Connection issue'] : [],
      ['Each location has its own TV URL: ' + SITE_ROOT + '<location>/']);
  }

  function renderNotFound(payload) {
    ui.locName.textContent = 'Unknown location';
    ui.board.innerHTML = '';
    ui.board.style.gridTemplateColumns = '1fr';
    ui.board.appendChild(el('div', 'board-message', 'No location "' + locationId + '" in the feed.'));
    renderUpdated(payload);
    renderNotices([], []);
  }

  // ---------- Shared bars ----------
  // StoneX's own timestamp, already Central time: "10/12/26 01:25 PM" -> "1:25 PM CT · Mon, Oct 12"
  function fmtSourceTime(s) {
    var m = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(s || '');
    if (!m) return null;
    var y = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
    var day = new Date(Date.UTC(y, parseInt(m[1], 10) - 1, parseInt(m[2], 10)))
      .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
    return parseInt(m[4], 10) + ':' + m[5] + ' ' + m[6].toUpperCase() + ' CT · ' + day;
  }

  // ---------- Market hours ----------
  // CME grain futures hours (Central): overnight 7:00 PM–7:45 AM ahead of each trading day
  // and the day session 8:30 AM–1:20 PM. Bids don't change while futures are closed, so say so
  // instead of letting an old "Bids updated" time look like a broken screen.
  // Holidays are worked out from the rules below, so no list needs updating each year. CME
  // publishes the final hours about two weeks ahead of each holiday:
  // https://www.cmegroup.com/tools-information/holiday-calendar.html
  var DAY_MS = 86400000;
  var DAY_OPEN = 8 * 60 + 30, DAY_CLOSE = 13 * 60 + 20, EARLY_CLOSE = 12 * 60 + 5;
  var NIGHT_OPEN = 19 * 60, NIGHT_CLOSE = 7 * 60 + 45;
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var holidayCache = {};

  function utcDay(y, m, d) { return Date.UTC(y, m, d); }      // a calendar date (m is 0-based)

  // Day of month of the nth `dow` in month m; n = -1 for the last one.
  function nthDow(y, m, dow, n) {
    if (n > 0) return 1 + (dow - new Date(utcDay(y, m, 1)).getUTCDay() + 7) % 7 + (n - 1) * 7;
    var last = new Date(utcDay(y, m + 1, 0));
    return last.getUTCDate() - (last.getUTCDay() - dow + 7) % 7;
  }

  function easter(y) {                                          // Gregorian Easter Sunday
    var a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
    var f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
    var h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
    var l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    var month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
    return utcDay(y, month - 1, day);
  }

  // Fixed-date holidays on a weekend move to Friday or Monday (except New Year's on a Saturday).
  function observed(y, m, d, skipSaturday) {
    var t = utcDay(y, m, d), dow = new Date(t).getUTCDay();
    if (dow === 6) return skipSaturday ? null : t - DAY_MS;
    if (dow === 0) return t + DAY_MS;
    return t;
  }

  function grainCalendar(y) {
    if (holidayCache[y]) return holidayCache[y];
    var closed = {}, early = {};
    function add(t, name) { if (t != null) closed[t] = name; }
    add(observed(y, 0, 1, true), "New Year's Day");
    add(utcDay(y, 0, nthDow(y, 0, 1, 3)), 'MLK Day');
    add(utcDay(y, 1, nthDow(y, 1, 1, 3)), "Presidents' Day");
    add(easter(y) - 2 * DAY_MS, 'Good Friday');
    add(utcDay(y, 4, nthDow(y, 4, 1, -1)), 'Memorial Day');
    add(observed(y, 5, 19), 'Juneteenth');
    add(observed(y, 6, 4), 'Independence Day');
    add(utcDay(y, 8, nthDow(y, 8, 1, 1)), 'Labor Day');
    var thanksgiving = utcDay(y, 10, nthDow(y, 10, 4, 4));
    add(thanksgiving, 'Thanksgiving');
    add(observed(y, 11, 25), 'Christmas');
    // Early 12:05 PM close: the day after Thanksgiving, and Christmas Eve on a weekday.
    early[thanksgiving + DAY_MS] = true;
    var eve = utcDay(y, 11, 24), eveDow = new Date(eve).getUTCDay();
    if (eveDow >= 1 && eveDow <= 5 && !closed[eve]) early[eve] = true;
    return (holidayCache[y] = { closed: closed, early: early });
  }

  function tradingDay(t) {
    var dow = new Date(t).getUTCDay();
    var cal = grainCalendar(new Date(t).getUTCFullYear());
    var holiday = cal.closed[t] || null;
    return {
      trading: dow >= 1 && dow <= 5 && !holiday,
      holiday: holiday,
      close: cal.early[t] ? EARLY_CLOSE : DAY_CLOSE
    };
  }

  function fmtMinutes(min) {
    var h = Math.floor(min / 60), m = min % 60;
    return ((h + 11) % 12 + 1) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM');
  }

  function marketStatus(now) {
    var p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(now || new Date()).forEach(function (x) { p[x.type] = x.value; });
    var today = utcDay(+p.year, +p.month - 1, +p.day);
    var t = (parseInt(p.hour, 10) % 24) * 60 + parseInt(p.minute, 10);
    var day = tradingDay(today);
    var tomorrow = tradingDay(today + DAY_MS);
    // Offices are mostly empty overnight, so every non-day state points to the 8:30 AM open.
    var overnight = { open: true, text: 'Overnight session · Day session 8:30 AM' };

    if (day.trading && t >= DAY_OPEN && t < day.close) {
      return { open: true, text: day.close === DAY_CLOSE ? 'Day session open' : 'Day session open · Early close ' + fmtMinutes(day.close) };
    }
    if (day.trading && t < NIGHT_CLOSE) return overnight;
    if (tomorrow.trading && t >= NIGHT_OPEN) return overnight;
    if (day.trading && t < DAY_OPEN) return { open: false, text: 'Day session opens 8:30 AM' };

    var next = today + DAY_MS;
    while (!tradingDay(next).trading) next += DAY_MS;
    var when = next === today + DAY_MS ? '' : DOW[new Date(next).getUTCDay()] + ' ';
    var lead = day.holiday ? 'Closed for ' + day.holiday : 'Market closed';
    return { open: false, text: lead + ' · Opens ' + when + '8:30 AM' };
  }

  function renderUpdated(payload, loc) {
    var ts = payload && payload.generatedAt;
    var source = fmtSourceTime((loc && loc.sourceUpdated) || (payload && payload.sourceUpdated));
    // Prefer when Frontier last changed the bids; fall back to when we last checked.
    ui.updatedTime.textContent = source || (ts ? fmtTime(ts) : '—');
    var mkt = marketStatus();
    ui.marketStatus.textContent = mkt.text;
    ui.marketStatus.className = 'market-status ' + (mkt.open ? 'is-open' : 'is-closed');
    ui.checkedTime.textContent = ts ? 'Checked ' + fmtTime(ts).split(' · ')[0] : '';
    var ageMin = ts ? (Date.now() - Date.parse(ts)) / 60000 : Infinity;
    ui.topBar.classList.toggle('is-stale', !(ageMin < STALE_MINUTES));
  }

  function renderNotices(warnings, notices) {
    ui.notices.innerHTML = '';
    warnings.forEach(function (n) { ui.notices.appendChild(el('span', 'notice warn', n)); });
    notices.forEach(function (n) { ui.notices.appendChild(el('span', 'notice', n)); });
  }

  function render(payload) {
    if (!locationId) return renderDirectory(payload);
    var loc = (payload.locations || []).filter(function (l) { return l.id === locationId; })[0];
    if (!loc) return renderNotFound(payload);
    renderLocation(payload, loc);
  }

  // ---------- Data ----------
  function loadData() {
    // Cache-buster: GitHub Pages serves JSON with a 10-minute max-age.
    fetch(DATA_URL + '?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (payload) {
        fetchFailed = false;
        lastPayload = payload;
        render(payload);
      })
      .catch(function (err) {
        console.error('Failed to load grain bids:', err);
        fetchFailed = true;
        if (lastPayload) return render(lastPayload);
        ui.board.innerHTML = '';
        ui.board.appendChild(el('div', 'board-message', 'Unable to load grain bids. Retrying…'));
        renderUpdated(null);
        renderNotices(['Connection issue'], []);
      });
  }

  buildStage();
  if (/[?&]debug\b/.test(location.search)) {
    ui.debug = el('pre', 'debug');
    document.body.appendChild(ui.debug);
  }
  window.addEventListener('resize', refit);
  window.addEventListener('orientationchange', refit);
  // Brand web fonts change text widths when they arrive; re-fit then.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () { lastSize = ''; refit(); });
  }
  setInterval(refit, 2000);
  loadData();
  setInterval(loadData, REFRESH_MS);
  // Re-check staleness every minute even between fetches.
  setInterval(function () { if (lastPayload) renderUpdated(lastPayload, ui.currentLoc); }, 60000);
  setTimeout(function () { location.reload(); }, RELOAD_MS);
})();
