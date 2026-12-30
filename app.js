/*
 * Celebrity Death Pool Tracker
 * Vanilla JS, no build step, no backend.
 *
 * Flow: load draft.csv -> look up each Wikipedia title on Wikidata (birth/death
 * claims P569 / P570) -> score = 100 - age at death -> render standings.
 *
 * CORS rule: do NOT add custom headers to fetch() calls to Wikipedia/Wikidata.
 * Plain anonymous GET requests with origin=* only.
 */
(function () {
  'use strict';

  const CSV_URL = 'draft.csv';
  const CACHE_KEY = 'celebDeathPool.cache.v1';
  const LIVE_TTL_MS = 24 * 60 * 60 * 1000; // re-check living people every 24h
  const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

  const els = {
    status: document.getElementById('status'),
    standings: document.getElementById('standings'),
    tbody: document.querySelector('#celebs tbody'),
    refresh: document.getElementById('refresh-btn'),
  };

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
    const res = await fetch(CSV_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('Could not load ' + CSV_URL + ' (HTTP ' + res.status + ')');
    return parsePicks(await res.text());
  }

  /* ---------- Wikidata ---------- */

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

  // One request per celebrity: look up the Wikidata entity via its enwiki title.
  async function fetchWikidata(title) {
    const url = WIKIDATA_API +
      '?action=wbgetentities&sites=enwiki&props=claims&format=json&origin=*' +
      '&titles=' + encodeURIComponent(title);

    const res = await fetch(url);
    if (!res.ok) throw new Error('Wikidata HTTP ' + res.status);
    const data = await res.json();
    if (data.error) throw new Error(data.error.info || 'Wikidata API error');

    const entities = data.entities || {};
    const qid = Object.keys(entities)[0];
    if (!qid || qid === '-1' || entities[qid].missing !== undefined) {
      throw new Error('No Wikipedia page found for "' + title + '"');
    }

    const claims = entities[qid].claims || {};
    return {
      qid: qid,
      birth: claimDate(claims.P569),
      death: claimDate(claims.P570),
      fetchedAt: Date.now(),
    };
  }

  // Lead image thumbnail from the enwiki page (MediaWiki pageimages, origin=*).
  async function fetchImage(title) {
    const url = 'https://en.wikipedia.org/w/api.php?action=query&prop=pageimages' +
      '&pithumbsize=120&redirects=1&format=json&origin=*' +
      '&titles=' + encodeURIComponent(title);
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    const page = Object.values((data.query && data.query.pages) || {})[0];
    return (page && page.thumbnail && page.thumbnail.source) || null;
  }

  /* ---------- Cache (localStorage) ---------- */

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

  // Deaths are permanent, so cached death data never expires.
  // Living people are re-checked after LIVE_TTL_MS.
  function isFresh(entry) {
    if (!entry) return false;
    if (entry.death) return true;
    return Date.now() - entry.fetchedAt < LIVE_TTL_MS;
  }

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
      error: null,
    };

    try {
      let entry = cache[pick.title];
      if (force || !isFresh(entry)) {
        const wd = await fetchWikidata(pick.title);
        const image = entry ? entry.image : undefined; // keep an already-fetched image
        entry = { qid: wd.qid, birth: wd.birth, death: wd.death, fetchedAt: wd.fetchedAt, image: image };
        cache[pick.title] = entry;
        writeCache(cache);
      }

      if (entry.image === undefined) {
        entry.image = await fetchImage(pick.title).catch(() => null);
        cache[pick.title] = entry;
        writeCache(cache);
      }
      result.image = entry.image;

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
      }
    } catch (err) {
      result.status = 'error';
      result.error = err.message || String(err);
    }
    return result;
  }

  /* ---------- Rendering ---------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function renderTable(results) {
    els.tbody.textContent = '';
    for (const r of results) {
      const tr = el('tr');
      tr.appendChild(el('td', '', r.player));

      const nameCell = el('td');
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
      const link = el('a', '', r.celebrity);
      link.href = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(r.title);
      link.target = '_blank';
      link.rel = 'noopener';
      wrap.appendChild(link);
      nameCell.appendChild(wrap);
      tr.appendChild(nameCell);

      tr.appendChild(el('td', 'num', r.birth ? formatDate(r.birth) : '—'));

      const diedCell = el('td', 'num');
      if (r.death) {
        diedCell.textContent = formatDate(r.death) + (r.deathSource === 'override' ? ' (manual)' : '');
      } else {
        diedCell.textContent = '—';
      }
      tr.appendChild(diedCell);

      tr.appendChild(el('td', 'num', r.age !== null ? String(r.age) : '—'));

      const scoreCell = el('td', 'num');
      if (r.status === 'dead') {
        scoreCell.textContent = String(r.score);
      } else if (r.status === 'alive') {
        scoreCell.appendChild(el('span', 'badge alive', 'alive'));
      } else {
        const badge = el('span', 'badge err', 'error');
        badge.title = r.error || '';
        scoreCell.appendChild(badge);
      }
      tr.appendChild(scoreCell);

      els.tbody.appendChild(tr);
    }
  }

  function renderStandings(results, picks) {
    const players = new Map();
    for (const p of picks) {
      if (!players.has(p.player)) {
        players.set(p.player, { name: p.player, total: 0, deaths: 0, celebs: [] });
      }
    }
    for (const r of results) {
      const s = players.get(r.player);
      s.celebs.push(r);
      if (r.status === 'dead') {
        s.total += r.score;
        s.deaths++;
      }
    }

    const ranked = [...players.values()].sort(
      (a, b) => b.total - a.total || a.name.localeCompare(b.name)
    );

    els.standings.textContent = '';
    let rank = 0;
    let prevTotal = null;
    ranked.forEach((s, i) => {
      if (s.total !== prevTotal) { rank = i + 1; prevTotal = s.total; } // ties share a rank

      const li = el('li');
      li.appendChild(el('div', 'rank rank-' + rank, '#' + rank));

      const info = el('div');
      info.appendChild(el('div', 'player-name', s.name));
      const detail = s.celebs.map((c) => {
        if (c.status === 'dead') return c.celebrity + ' (' + c.score + ')';
        if (c.status === 'alive') return c.celebrity + ' (alive)';
        return c.celebrity + ' (error)';
      }).join(' · ');
      info.appendChild(el('div', 'player-detail', detail));
      li.appendChild(info);

      li.appendChild(el('div', 'player-score', String(s.total)));
      els.standings.appendChild(li);
    });
  }

  function setStatus(text, isError) {
    els.status.textContent = text;
    els.status.className = 'status' + (isError ? ' error' : '');
  }

  /* ---------- Main ---------- */

  async function run(force) {
    els.refresh.disabled = true;
    setStatus('Loading draft and checking Wikidata…');
    try {
      const picks = await loadPicks();
      if (!picks.length) {
        setStatus('draft.csv has no picks yet.', true);
        els.standings.textContent = '';
        els.tbody.textContent = '';
        return;
      }

      const cache = readCache();
      const results = await Promise.all(picks.map((p) => resolveCelebrity(p, cache, force)));

      renderStandings(results, picks);
      renderTable(results);

      const dead = results.filter((r) => r.status === 'dead').length;
      const errors = results.filter((r) => r.status === 'error');
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      let msg = 'Updated ' + time + ' · ' + dead + ' of ' + results.length + ' celebrities have died.';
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
      els.refresh.disabled = false;
    }
  }

  els.refresh.addEventListener('click', () => run(true));
  run(false);
})();
