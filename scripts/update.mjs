// Refreshes data.json for the league page from the Fantasy Premier League API.
// Runs every few minutes from GitHub Actions and only rewrites data.json when a
// kick-off slot has finished (every match with the same kick-off time is over),
// when the gameweek is finalised, or once a day as a safety net.
import { readFile, writeFile } from 'node:fs/promises';

const LEAGUE = process.env.LEAGUE_ID || '1130001';
const API = process.env.API_BASE || 'https://fantasy.premierleague.com/api/';
const WAIT_MS = Number(process.env.WAIT_MS ?? 5 * 60 * 1000);   // wait after the last match of a slot ends
const FORCE = process.env.FORCE === '1';
const OUT = new URL('../data.json', import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path) {
  let err;
  for (let i = 1; i <= 4; i++) {
    try {
      const res = await fetch(API + path, { headers: { 'User-Agent': 'Mozilla/5.0 (league-page refresh)', Accept: 'application/json' } });
      if (res.ok) return await res.json();
      err = new Error(path + ' answered ' + res.status);
    } catch (e) { err = e; }
    await sleep(3000 * i);
  }
  throw err;
}

const boot = await get('bootstrap-static/');
const ev = boot.events.find(e => e.is_current) || boot.events.filter(e => e.finished).pop() || boot.events[0];
const fixtures = await get('fixtures/?event=' + ev.id);
const slots = new Map();
for (const f of fixtures) if (f.kickoff_time) slots.set(f.kickoff_time, [...(slots.get(f.kickoff_time) || []), f]);
const slotsDone = [...slots.values()].filter(fs => fs.every(f => f.finished_provisional || f.finished)).length;
const key = [ev.id, slotsDone, ev.finished, ev.data_checked].join(':');

let old = null;
try { old = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
const stale = !old?.fetchedAt || Date.now() - Date.parse(old.fetchedAt) > 24 * 3600 * 1000;
if (!FORCE && old?.refreshKey === key && !stale) { console.log('Nothing new (' + key + ')'); process.exit(0); }
if (!FORCE && old?.refreshKey && old.refreshKey !== key && slotsDone > 0 && WAIT_MS > 0) {
  console.log('Kick-off slot finished, waiting ' + WAIT_MS / 1000 + 's for scores to settle');
  await sleep(WAIT_MS);
}

let league = '', rows = [];
for (let page = 1; ; page++) {
  const s = await get('leagues-classic/' + LEAGUE + '/standings/?page_standings=' + page);
  league = s.league.name; rows.push(...s.standings.results);
  if (!s.standings.has_next) break;
}
const managers = [];
let gws = 0;
for (const r of rows) {
  const h = await get('entry/' + r.entry + '/history/');
  const byGw = new Map(h.current.map(c => [c.event, c]));
  gws = Math.max(gws, ...byGw.keys());
  managers.push({ r, byGw, chips: Object.fromEntries((h.chips || []).map(c => [c.event, c.name])) });
  await sleep(250);
}
const col = (m, f) => Array.from({ length: gws }, (_, g) => m.byGw.get(g + 1)?.[f] ?? 0);
const out = {
  league, leagueId: Number(LEAGUE),
  liveGw: ev.finished && ev.data_checked ? 0 : ev.id,
  updated: new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date()) + ' Malaysia time',
  fetchedAt: new Date().toISOString(), refreshKey: key,
  managers: managers.map(m => {
    const p = col(m, 'points'), c = col(m, 'event_transfers_cost');
    const net = p.reduce((s, v, g) => s + v - c[g], 0);
    if (net !== m.r.total) console.warn('Check ' + m.r.entry_name + ': net ' + net + ' vs total ' + m.r.total);
    return { id: m.r.entry, team: m.r.entry_name, name: m.r.player_name, rank: m.r.rank, last: m.r.last_rank, total: m.r.total,
      p, t: col(m, 'event_transfers'), c, b: col(m, 'points_on_bench'), chips: m.chips };
  }),
};
if (out.liveGw > gws) out.liveGw = 0;   // gameweek has not started scoring yet

// ---- captain picks (optional extra: a failure here never blocks the score refresh)
try {
  const clubs = new Map((boot.teams || []).map(c => [c.id, c.short_name])), POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
  const els = new Map((boot.elements || []).map(e => [e.id, { n: e.web_name, t: POS[e.element_type] || '', c: clubs.get(e.team) || '' }])), names = new Map([...els].map(([id, e]) => [id, e.n])), livePts = new Map(), oldById = new Map((old?.managers || []).map(m => [m.id, m]));
  const soft = async path => { for (let i = 0; i < 2; i++) { try { const r = await fetch(API + path, { headers: { 'User-Agent': 'Mozilla/5.0 (league-page refresh)', Accept: 'application/json' } }); if (r.ok) return await r.json(); if (r.status === 404) return null; } catch {} await sleep(2000); } return null; };
  let misses = 0;
  for (const m of out.managers) {
    const prev = oldById.get(m.id)?.cap || []; m.cap = [];
    for (let g = 1; g <= gws; g++) {
      if (g < ev.id && prev[g - 1]) { m.cap.push(prev[g - 1]); continue; }       // finished weeks never change
      if (misses > 15) { m.cap.push(null); continue; }
      const pk = await soft('entry/' + m.id + '/event/' + g + '/picks/'), c = pk?.picks?.find(x => x.is_captain && x.multiplier > 0) || pk?.picks?.find(x => x.multiplier > 1);
      if (pk?.picks && !livePts.has(g)) { const lv = await soft('event/' + g + '/live/'); livePts.set(g, new Map((lv?.elements || []).map(e => [e.id, e.stats.total_points]))); }
      if (pk?.picks && g === gws) m.squad = { gw: g, picks: pk.picks.slice().sort((a, b) => a.position - b.position).map(x => ({ ...(els.get(x.element) || { n: 'Unknown', t: '', c: '' }), p: livePts.get(g).get(x.element) ?? 0, x: x.multiplier,
        ...(x.is_captain ? { cap: 1 } : {}), ...(x.is_vice_captain ? { vice: 1 } : {}), ...(x.position > 11 ? { b: 1 } : {}) })) };
      if (!c) { if (!pk) misses++; m.cap.push(null); await sleep(150); continue; }
      if (!livePts.has(g)) { const lv = await soft('event/' + g + '/live/'); livePts.set(g, new Map((lv?.elements || []).map(e => [e.id, e.stats.total_points]))); }
      m.cap.push({ n: names.get(c.element) || 'Unknown', p: livePts.get(g).get(c.element) ?? 0, x: c.multiplier });
      await sleep(150);
    }
  }
  if (misses > 15) console.warn('Captain picks: too many failed lookups, some weeks left blank');
  // latest transfers: every move in the most recent gameweek each manager made one
  for (const m of out.managers) {
    const prevM = oldById.get(m.id); if (prevM?.squad && !m.squad) m.squad = prevM.squad;
    const list = await soft('entry/' + m.id + '/transfers/');
    if (!Array.isArray(list)) { if (prevM?.tr) m.tr = prevM.tr; continue; }
    const last = Math.max(0, ...list.map(x => x.event));
    m.tr = { gw: last, moves: list.filter(x => x.event === last).map(x => ({ i: els.get(x.element_in)?.n || 'Unknown', ic: els.get(x.element_in)?.c || '', o: els.get(x.element_out)?.n || 'Unknown', oc: els.get(x.element_out)?.c || '' })) };
    await sleep(150);
  }
} catch (e) { console.warn('Captain picks skipped: ' + e.message); }

// ---- AI-written gameweek report (optional: needs the ANTHROPIC_API_KEY secret; written once per finished gameweek)
out.report = old?.report || null;
try {
  const apiKey = process.env.ANTHROPIC_API_KEY, done = out.liveGw ? out.liveGw - 1 : gws;
  if (apiKey && done > 0 && (FORCE || out.report?.gw !== done)) {
    const g = done - 1, M = out.managers, net = (m, k) => m.p[k] - m.c[k], cum = (m, k) => m.p.slice(0, k + 1).reduce((s, v, i) => s + v - m.c[i], 0);
    const pos = (m, k) => 1 + M.filter(o => cum(o, k) > cum(m, k)).length, top = k => Math.max(...M.map(m => net(m, k)));
    const facts = {
      league: out.league, gameweek: done, managers: M.length, leagueAverageNet: +(M.reduce((s, m) => s + net(m, g), 0) / M.length).toFixed(1),
      recentWinners: Array.from({ length: Math.min(5, done) }, (_, i) => ({ gameweek: done - i, score: top(g - i), teams: M.filter(m => net(m, g - i) === top(g - i)).map(m => m.team) })),
      table: M.map(m => ({ position: pos(m, g), placesMoved: g ? pos(m, g - 1) - pos(m, g) : 0, team: m.team, manager: m.name, total: cum(m, g), points: m.p[g], transferHit: m.c[g], net: net(m, g),
        benchPoints: m.b[g], chip: m.chips[done] || null, captain: m.cap?.[g] ? m.cap[g].n + ' (' + m.cap[g].p * m.cap[g].x + ' pts)' : null,
        gameweekWins: Array.from({ length: done }, (_, k) => k).filter(k => net(m, k) === top(k)).length, lastFiveNet: m.p.slice(Math.max(0, done - 5), done).map((_, i) => net(m, Math.max(0, done - 5) + i)) })).sort((a, b) => a.position - b.position),
    };
    const prompt = 'You write the weekly report for a private Fantasy Premier League mini-league of friends (a mixed group, so no "lads" or "gents"). ' +
      'The weekly winner is the highest NET score: points minus transfer hits. Use only the facts in the JSON below; never invent scores, names, injuries or events. ' +
      'Tone: a warm, witty match report with light banter, never mean. Reply with JSON only, in this shape: ' +
      '{"headline": "max 12 words", "summary": "2 or 3 sentences on who won the week and the state of the title race", "stories": [{"title": "max 6 words", "text": "1 or 2 sentences"}]} ' +
      'with exactly 3 stories about the most interesting things in the data (streaks, climbs and falls, chips, hits, captain picks, the wooden spoon). Keep it under 170 words in total.\n\n' + JSON.stringify(facts);
    const res = await fetch((process.env.ANTHROPIC_BASE || 'https://api.anthropic.com') + '/v1/messages', { method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.REPORT_MODEL || 'claude-sonnet-5-6', max_tokens: 800, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) throw new Error('API answered ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const text = ((await res.json()).content || []).filter(b => b.type === 'text').map(b => b.text).join(''), j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    if (!j.headline || !j.summary) throw new Error('reply was not in the expected shape');
    out.report = { gw: done, headline: String(j.headline), summary: String(j.summary), stories: (Array.isArray(j.stories) ? j.stories : []).slice(0, 4).map(x => ({ title: String(x.title || ''), text: String(x.text || '') })), at: new Date().toISOString() };
    console.log('Wrote the Gameweek ' + done + ' report');
  }
} catch (e) { console.warn('Report skipped: ' + e.message); }
await writeFile(OUT, JSON.stringify(out));
console.log('Wrote data.json for ' + managers.length + ' managers, gameweek ' + gws + ' (' + key + ')');
