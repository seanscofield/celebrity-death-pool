/*
 * Celebrity Death Pool Tracker
 * Vanilla JS, no build step, no backend.
 *
 * Flow: load draft.csv -> look up each Wikipedia title on Wikidata (birth/death
 * claims P569 / P570) and its lead image on Wikipedia -> score = 100 - age at
 * death -> render standings and tables.
 *
 * CORS rule: do NOT add custom headers to fetch() calls to Wikipedia/Wikidata.
 * Plain anonymous GET requests with origin=* only.
 */
(function () {
  'use strict';

  const CSV_URL = 'draft.csv';
  const CACHE_KEY = 'celebDeathPool.cache.v2';
  const DAY = 24 * 60 * 60 * 1000;
  const BIRTH_TTL = 90 * DAY;    // birth dates almost never change
  const IMAGE_TTL = 30 * DAY;    // photos change rarely
  const LIVING_DEATH_TTL = DAY;  // re-check living people's death status daily
  const CONCURRENCY = 4;         // a few requests at a time, to stay polite
  const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
  const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
  const VIEWS = ['standings', 'all', 'players'];

  const els = {
    status: document.getElementById('status'),
    standings: document.getElementById('standings'),
    refresh: document.getElementById('refresh-btn'),
    chips: document.getElementById('player-chips'),
    playerTitle: document.getElementById('player-title'),
    playerSummary: document.getElementById('player-summary'),
    tabs: document.querySelectorAll('.tab'),
  };

  const state = {
    picks: [],
    results: [],
    selectedPlayer: null,
    view: 'standings',
    busy: false,
  };

  /* ---------- Small helpers ---------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function setStatus(text, isError) {
    els.status.textContent = text;
    els.status.className = 'status' + (isError ? ' error' : '');
  }

  // Run fn, retrying network errors and 429/5xx with growing delays.
  async function withRetry(fn, attempts = 4) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (err.retryable === false) break;
        if (i < attempts - 1) await sleep(1000 * Math.pow(2, i) + Math.random() * 500);
      }
    }
    throw lastErr;
  }

  async function getJSON(url) {
    const res = await fetch(url); // plain GET, no custom headers
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }
    return res.json();
  }

  // Run fn over items with at most `limit` in flight at once.
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }

  /* ---------- CSV ---------- */

  // Minimal RFC-4180-ish parser: handles quoted fields, escaped quotes, CRLF.
  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else { inQuotes = false; }
        } else {
          field += c;
        }
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(field);
        field = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += c;
      }
    }
    if (field.length || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => r.some((v) => v.trim() !== ''));
  }

  function parsePicks(text) {
    const rows = parseCSV(text.replace(/^\uFEFF/, ''));
    if (!rows.length) return [];

    const header = rows[0].map((h) => h.trim().toLowerCase());
    const iPlayer = header.indexOf('player');
    const iCeleb = header.indexOf('celebrity');
    const iTitle = header.indexOf('wikipedia_title');
    const iOverride = header.indexOf('override_death_date');

    if (iPlayer < 0 || iCeleb < 0 || iTitle < 0) {
      throw new Error('draft.csv needs columns: player, celebrity, wikipedia_title, override_death_date');
    }

    return rows.slice(1)
      .map((r) => ({
        player: (r[iPlayer] || '').trim(),
        celebrity: (r[iCeleb] || '').trim() || (r[iTitle] || '').trim(),
        title: (r[iTitle] || '').trim().replace(/ /g, '_'),
        override: iOverride >= 0 ? (r[iOverride] || '').trim() : '',
      }))
      .filter((p) => p.player && p.title);
  }

  async function loadPicks() {
    const text = await withRetry(async () => {
      const res = await fetch(CSV_URL, { cache: 'no-cache' });
      if (!res.ok) {
        const err = new Error('Could not load ' + CSV_URL + ' (HTTP ' + res.status + ')');
        err.retryable = false;
        throw err;
      }
      return res.text();
    });
    return parsePicks(text);
  }

  /* ---------- Wikidata / Wikipedia ---------- */

  // Wikidata time strings look like "+1937-06-01T00:00:00Z" with a precision code.
  // precision 11 = day, 10 = month, 9 = year. Missing parts are stored as 00.
  function parseWikidataTime(time, precision) {
    const m = /^([+-]?\d+)-(\d{2})-(\d{2})/.exec(time || '');
    if (!m) return null;
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) || 1;
    const day = parseInt(m[3], 10) || 1;
    const iso = String(year).padStart(4, '0') + '-' +
      String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    return { iso: iso, precision: precision || 11 };
  }

  // Pick the first non-deprecated claim with a time value.
  function claimDate(claimList) {
    if (!claimList) return null;
    for (const c of claimList) {
      if (c.rank === 'deprecated') continue;
      const v = c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value;
      if (v && v.time) return parseWikidataTime(v.time, v.precision);
    }
    return null;
  }

  // One request per celebrity: birth and death claims for the enwiki title.
  async function fetchWikidata(title) {
    const url = WIKIDATA_API +
      '?action=wbgetentities&sites=enwiki&props=claims&format=json&origin=*' +
      '&titles=' + encodeURIComponent(title);

    const data = await getJSON(url);
    if (data.error) throw new Error(data.error.info || 'Wikidata API error');

    const entities = data.entities || {};
    const qid = Object.keys(entities)[0];
    if (!qid || qid === '-1' || entities[qid].missing !== undefined) {
      const err = new Error('No Wikipedia page found for "' + title + '"');
      err.retryable = false;
      throw err;
    }

    const claims = entities[qid].claims || {};
    return {
      qid: qid,
      birth: claimDate(claims.P569),
      death: claimDate(claims.P570),
    };
  }

  // Lead image thumbnail from the enwiki page (MediaWiki pageimages, origin=*).
  async function fetchImage(title) {
    const url = WIKIPEDIA_API + '?action=query&prop=pageimages' +
      '&pithumbsize=120&redirects=1&format=json&origin=*' +
      '&titles=' + encodeURIComponent(title);
    const data = await getJSON(url);
    const page = Object.values((data.query && data.query.pages) || {})[0];
    return (page && page.thumbnail && page.thumbnail.source) || null;
  }

  /* ---------- Cache (localStorage) ----------
   * Per title: { qid, birth, birthAt, death, deathCheckedAt, imageUrl, imageAt }
   * - birth: kept 90 days
   * - image: kept 30 days
   * - death: kept forever once found; living people re-checked daily
   */

  function readCache() {
    try {
      return JSON.parse(localStorage.getItem(CACHE_KEY)) || {};
    } catch (e) {
      return {};
    }
  }

  function writeCache(cache) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch (e) {
      /* storage full or disabled: just skip caching */
    }
  }

  const isBirthFresh = (entry, now) => !!entry.birthAt && now - entry.birthAt < BIRTH_TTL;
  const isImageFresh = (entry, now) => !!entry.imageAt && now - entry.imageAt < IMAGE_TTL;
  const isDeathFresh = (entry, now) =>
    !!entry.death || (!!entry.deathCheckedAt && now - entry.deathCheckedAt < LIVING_DEATH_TTL);

  /* ---------- Date math ---------- */

  function toUTCDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(0);
    dt.setUTCFullYear(y, m - 1, d);
    dt.setUTCHours(0, 0, 0, 0);
    return dt;
  }

  // Whole years between two UTC dates.
  function ageBetween(birth, death) {
    let age = death.getUTCFullYear() - birth.getUTCFullYear();
    const monthDiff = death.getUTCMonth() - birth.getUTCMonth();
    if (monthDiff < 0 || (monthDiff === 0 && death.getUTCDate() < birth.getUTCDate())) age--;
    return age;
  }

  function formatDate(d) {
    if (!d) return '—';
    const approx = d.precision < 11 ? '≈ ' : '';
    return approx + d.iso;
  }

  /* ---------- Resolve each celebrity ---------- */

  async function resolveCelebrity(pick, cache, force) {
    const result = {
      player: pick.player,
      celebrity: pick.celebrity,
      title: pick.title,
      status: 'error',   // 'dead' | 'alive' | 'error'
      birth: null,
      death: null,
      deathSource: null, // 'override' | 'wikidata'
      age: null,
      score: 0,
      image: null,
      error: null,
    };

    const now = Date.now();
    const entry = cache[pick.title] || {};

    try {
      // Force refresh only re-checks people who are not yet known to be dead.
      const needsWikidata = force
        ? !entry.death
        : !(isBirthFresh(entry, now) && isDeathFresh(entry, now));

      if (needsWikidata) {
        const wd = await withRetry(() => fetchWikidata(pick.title));
        entry.qid = wd.qid;
        entry.birth = wd.birth;
        entry.birthAt = now;
        entry.death = wd.death;
        entry.deathCheckedAt = now;
        cache[pick.title] = entry;
      }

      if (!isImageFresh(entry, now)) {
        try {
          entry.imageUrl = await withRetry(() => fetchImage(pick.title));
          entry.imageAt = now;
          cache[pick.title] = entry;
        } catch (e) {
          // Keep any older image and try again on the next visit.
        }
      }
      result.image = entry.imageUrl || null;

      result.birth = entry.birth;
      if (!result.birth) throw new Error('No birth date on Wikidata for ' + pick.title);

      // Override wins and skips the death lookup entirely.
      if (pick.override) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(pick.override)) {
          throw new Error('override_death_date must be YYYY-MM-DD, got "' + pick.override + '"');
        }
        result.death = { iso: pick.override, precision: 11 };
        result.deathSource = 'override';
      } else if (entry.death) {
        result.death = entry.death;
        result.deathSource = 'wikidata';
      }

      if (result.death) {
        result.status = 'dead';
        result.age = ageBetween(toUTCDate(result.birth.iso), toUTCDate(result.death.iso));
        result.score = 100 - result.age;
      } else {
        result.status = 'alive';
        const t = new Date(now);
        const today = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
        result.age = ageBetween(toUTCDate(result.birth.iso), today); // current age, not scored
      }
    } catch (err) {
      result.status = 'error';
      result.error = err.message || String(err);
    }
    return result;
  }

  /* ---------- Rendering ---------- */

  function playerNames() {
    const names = [];
    for (const p of state.picks) {
      if (!names.includes(p.player)) names.push(p.player);
    }
    return names;
  }

  /* ---------- Sortable tables ---------- */

  const COLUMNS = {
    celebrity: { label: 'Celebrity', value: (r) => r.celebrity.toLowerCase() },
    players: { label: 'Players', sortable: false, value: (r) => r.players.join(', ').toLowerCase() },
    born: { label: 'Born', value: (r) => (r.birth ? r.birth.iso : null) },
    died: { label: 'Died', value: (r) => (r.death ? r.death.iso : null) },
    age: { label: 'Age', value: (r) => r.age },
    score: { label: 'Score', value: (r) => (r.status === 'dead' ? r.score : null) },
  };

  const tables = {
    all: {
      el: document.getElementById('all-table'),
      keys: ['celebrity', 'players', 'born', 'died', 'age', 'score'],
      sort: { key: 'celebrity', dir: 'asc' },
      linkNames: false,
      rows: [],
    },
    roster: {
      el: document.getElementById('player-table'),
      keys: ['celebrity', 'born', 'died', 'age', 'score'],
      sort: { key: 'score', dir: 'desc' },
      linkNames: true,
      rows: [],
    },
  };

  function celebrityNode(r, linkName) {
    const wrap = el('div', 'celeb');
    if (r.image) {
      const img = el('img', 'thumb');
      img.src = r.image;
      img.alt = '';
      img.loading = 'lazy';
      img.width = 40;
      img.height = 40;
      wrap.appendChild(img);
    } else {
      wrap.appendChild(el('span', 'thumb thumb-empty'));
    }
    if (linkName) {
      // On Player Rosters the name opens the celebrity's row on All celebrities.
      const name = el('button', 'link-btn', r.celebrity);
      name.type = 'button';
      name.title = 'Show in All celebrities';
      name.addEventListener('click', () => showCelebrity(r.title));
      wrap.appendChild(name);
    } else {
      // Already on All celebrities, so the name is plain text.
      wrap.appendChild(el('span', 'celeb-name', r.celebrity));
    }

    // Small icon opens the Wikipedia page in a new tab.
    const wiki = el('a', 'wiki-link', '↗');
    wiki.href = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(r.title);
    wiki.target = '_blank';
    wiki.rel = 'noopener';
    wiki.title = 'Open Wikipedia page';
    wiki.setAttribute('aria-label', 'Open ' + r.celebrity + ' on Wikipedia');
    wrap.appendChild(wiki);
    return wrap;
  }

  function makeCell(key, r, linkName) {
    switch (key) {
      case 'celebrity': {
        const td = el('td');
        td.appendChild(celebrityNode(r, linkName));
        return td;
      }
      case 'players': {
        const td = el('td', 'wrap');
        r.players.forEach((name, i) => {
          if (i > 0) td.appendChild(document.createTextNode(', '));
          const b = el('button', 'link-btn', name);
          b.type = 'button';
          b.addEventListener('click', () => selectPlayer(name));
          td.appendChild(b);
        });
        return td;
      }
      case 'born':
        return el('td', 'num', r.birth ? formatDate(r.birth) : '—');
      case 'died':
        return el('td', 'num', r.death
          ? formatDate(r.death) + (r.deathSource === 'override' ? ' (manual)' : '')
          : '—');
      case 'age': {
        let text = '—';
        if (r.age !== null) text = r.status === 'alive' ? r.age + ' (current)' : String(r.age);
        return el('td', 'num', text);
      }
      case 'score': {
        const td = el('td', 'num');
        if (r.status === 'dead') {
          td.textContent = String(r.score);
        } else if (r.status === 'alive') {
          td.appendChild(el('span', 'badge alive', 'alive'));
        } else {
          const badge = el('span', 'badge err', 'error');
          badge.title = r.error || '';
          td.appendChild(badge);
        }
        return td;
      }
      default:
        return el('td');
    }
  }

  // Draws a table's header (with sort buttons) and body from t.rows and t.sort.
  function renderTable(t) {
    const table = t.el;
    const sort = t.sort;

    const thead = table.querySelector('thead');
    thead.textContent = '';
    const headRow = el('tr');
    for (const key of t.keys) {
      const th = el('th');
      if (COLUMNS[key].sortable === false) {
        th.textContent = COLUMNS[key].label;
        headRow.appendChild(th);
        continue;
      }
      const active = sort.key === key;
      th.setAttribute('aria-sort', active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      const btn = el('button', 'sort-btn', COLUMNS[key].label);
      btn.type = 'button';
      btn.appendChild(el('span', 'arrow', active ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ' ↕'));
      btn.addEventListener('click', () => {
        t.sort = active
          ? { key: key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
          : { key: key, dir: 'asc' };
        renderTable(t);
      });
      th.appendChild(btn);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);

    const value = COLUMNS[sort.key].value;
    const sorted = [...t.rows].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      if (x === null && y === null) return a.celebrity.localeCompare(b.celebrity);
      if (x === null) return 1;   // missing values always sort last
      if (y === null) return -1;
      let c = x < y ? -1 : x > y ? 1 : 0;
      if (sort.dir === 'desc') c = -c;
      return c || a.celebrity.localeCompare(b.celebrity);
    });

    const tbody = table.querySelector('tbody');
    tbody.textContent = '';
    for (const r of sorted) {
      const tr = el('tr');
      tr.dataset.title = r.title;
      for (const key of t.keys) tr.appendChild(makeCell(key, r, t.linkNames));
      tbody.appendChild(tr);
    }
  }

  // One row per celebrity, with every player who holds them.
  function buildCelebs() {
    const byTitle = new Map();
    for (const r of state.results) {
      if (!byTitle.has(r.title)) byTitle.set(r.title, { ...r, players: [] });
      byTitle.get(r.title).players.push(r.player);
    }
    return [...byTitle.values()];
  }

  // Players with totals, ranked. Ties share a rank.
  function computeStandings() {
    const players = new Map();
    for (const name of playerNames()) {
      players.set(name, { name: name, total: 0, deaths: 0, celebs: [] });
    }
    for (const r of state.results) {
      const s = players.get(r.player);
      s.celebs.push(r);
      if (r.status === 'dead') {
        s.total += r.score;
        s.deaths++;
      }
    }
    return [...players.values()].sort(
      (a, b) => b.total - a.total || a.name.localeCompare(b.name)
    );
  }

  function renderStandings() {
    const ranked = computeStandings();
    els.standings.textContent = '';
    let rank = 0;
    let prevTotal = null;
    ranked.forEach((s, i) => {
      if (s.total !== prevTotal) { rank = i + 1; prevTotal = s.total; }

      const li = el('li', 'clickable');
      li.tabIndex = 0;
      li.addEventListener('click', () => selectPlayer(s.name));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectPlayer(s.name); });

      li.appendChild(el('div', 'rank rank-' + rank, '#' + rank));

      const info = el('div');
      info.appendChild(el('div', 'player-name', s.name));
      // Only dead celebrities score, so only they are listed here.
      const scoring = s.celebs.filter((c) => c.status === 'dead');
      const detail = scoring.length
        ? scoring.map((c) => c.celebrity + ' (' + c.score + ')').join(' · ')
        : 'No deaths yet';
      info.appendChild(el('div', 'player-detail', detail));
      li.appendChild(info);

      li.appendChild(el('div', 'player-score', String(s.total)));
      els.standings.appendChild(li);
    });
  }

  function ordinal(n) {
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 13) return n + 'th';
    const suffix = { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
    return n + suffix;
  }

  // "Tied for 2nd place" or "1st place". Players with equal totals share a place.
  function placeLabel(name) {
    const ranked = computeStandings();
    const player = ranked.find((s) => s.name === name);
    if (!player) return '';
    const place = 1 + ranked.filter((s) => s.total > player.total).length;
    const tied = ranked.filter((s) => s.total === player.total).length > 1;
    return (tied ? 'Tied for ' : '') + ordinal(place) + ' place';
  }

  function renderPlayerView() {
    const players = playerNames();
    if (!players.length) return;
    if (!state.selectedPlayer || !players.includes(state.selectedPlayer)) {
      state.selectedPlayer = players[0];
    }

    els.chips.textContent = '';
    for (const name of players) {
      const chip = el('button', 'chip', name);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(name === state.selectedPlayer));
      chip.addEventListener('click', () => {
        state.selectedPlayer = name;
        renderPlayerView();
      });
      els.chips.appendChild(chip);
    }

    const rows = state.results.filter((r) => r.player === state.selectedPlayer);
    const dead = rows.filter((r) => r.status === 'dead');
    const total = dead.reduce((sum, r) => sum + r.score, 0);
    els.playerTitle.textContent = state.selectedPlayer;
    els.playerSummary.textContent = placeLabel(state.selectedPlayer) + ' · ' + total +
      ' points · ' + dead.length + ' of ' + rows.length + ' celebrities have died';
    tables.roster.rows = rows;
    renderTable(tables.roster);
  }

  function renderAll() {
    renderStandings();
    tables.all.rows = buildCelebs();
    renderTable(tables.all);
    renderPlayerView();
  }

  /* ---------- Views (tabs) ---------- */

  function setView(name, updateHash) {
    if (!VIEWS.includes(name)) name = 'standings';
    state.view = name;
    for (const v of VIEWS) {
      document.getElementById('view-' + v).hidden = v !== name;
    }
    els.tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.view === name)));
    if (updateHash) history.replaceState(null, '', '#' + name);
  }

  // Opens All celebrities, scrolls to the celebrity's row and briefly highlights it.
  function showCelebrity(title) {
    setView('all', true);
    const row = [...tables.all.el.querySelectorAll('tbody tr')].find((tr) => tr.dataset.title === title);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('flash');
    void row.offsetWidth; // restart the animation if it is already playing
    row.classList.add('flash');
  }

  function selectPlayer(name) {
    state.selectedPlayer = name;
    renderPlayerView();
    setView('players', true);
  }

  els.tabs.forEach((t) => t.addEventListener('click', () => setView(t.dataset.view, true)));
  window.addEventListener('hashchange', () => setView(location.hash.slice(1), false));

  /* ---------- Main ---------- */

  async function run(force) {
    if (state.busy) return;
    state.busy = true;
    els.refresh.disabled = true;
    try {
      setStatus('Loading draft…');
      state.picks = await loadPicks();
      if (!state.picks.length) {
        state.results = [];
        setStatus('draft.csv has no picks yet.', true);
        els.standings.textContent = '';
        tables.all.rows = [];
        renderTable(tables.all);
        return;
      }

      const cache = readCache();
      let done = 0;
      setStatus('Checking celebrities… 0 / ' + state.picks.length);
      state.results = await mapLimit(state.picks, CONCURRENCY, async (pick) => {
        const r = await resolveCelebrity(pick, cache, force);
        done++;
        setStatus('Checking celebrities… ' + done + ' / ' + state.picks.length);
        writeCache(cache);
        return r;
      });
      writeCache(cache);

      renderAll();

      const dead = state.results.filter((r) => r.status === 'dead').length;
      const errors = state.results.filter((r) => r.status === 'error');
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      let msg = 'Updated ' + time + ' · ' + dead + ' of ' + state.results.length + ' celebrities have died.';
      if (errors.length) {
        msg += ' ' + errors.length + ' lookup(s) failed: ' +
          errors.map((e) => e.celebrity + ' – ' + e.error).join('; ');
        setStatus(msg, true);
      } else {
        setStatus(msg);
      }
    } catch (err) {
      setStatus('Error: ' + (err.message || err), true);
    } finally {
      state.busy = false;
      els.refresh.disabled = false;
    }
  }

  els.refresh.addEventListener('click', () => run(true));

  const initial = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'standings';
  setView(initial, false);
  run(false);
})();
