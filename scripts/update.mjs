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
await writeFile(OUT, JSON.stringify(out));
console.log('Wrote data.json for ' + managers.length + ' managers, gameweek ' + gws + ' (' + key + ')');
