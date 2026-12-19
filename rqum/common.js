// Shared helpers for RQUM content scripts (loaded first).
globalThis.RQUM = globalThis.RQUM || {};

RQUM.send = (type, payload = {}) =>
  new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type, ...payload }, (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(res || { ok: false, error: 'No response' });
      });
    } catch (err) {
      // Happens when the extension was reloaded while the page stayed open.
      resolve({ ok: false, error: String(err?.message || err) });
    }
  });

// Nothing of RQUM runs on a page (capture, eye buttons, green buttons...) until the member
// is signed in (in-game name + personal key, RQUM window) AND that name is the player
// logged in to the game here. Asked once per page. -> { ok, name, playing, reason }
// Names are compared on their letters and digits only, as the database does: "👤 Jom" is Jom.
const nameKey = (name) => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
let signedInHere = null;
RQUM.whenSignedIn = () => {
  signedInHere ??= RQUM.send('getStatus').then(async (res) => {
    const name = res.ok ? res.data.signedIn : null;
    const link = document.querySelector('.game-header .user-name');
    const playing = link ? RQUM.parsers.playerName(link) : null;
    if (!name) return { ok: false, name: null, playing, reason: 'signed-out' };
    if (playing && nameKey(playing) !== nameKey(name)) {
      // Renamed in the game? The database moves the key to the new name, else refuses it.
      const again = await RQUM.send('relogin', { name: playing });
      if (again.ok) return { ok: true, name: again.data.name, playing };
      return { ok: false, name, playing, reason: 'other-player' };
    }
    return { ok: true, name, playing };
  });
  return signedInHere;
};

RQUM.getConfig = async () => {
  const { rqumConfig } = await chrome.storage.local.get('rqumConfig');
  return { captureEnabled: true, shareOwnStats: true, greenAttack: true, compactAttack: true, hideClanRecent: false, fortAlert: true, tierCosts: true, eyeButtons: true, attackFilters: true, ffaMarks: true, gearCheck: true, statRatio: true, dashboardPlus: true, voteInBar: true, dashAttackList: true, dashAssassinate: true, mercReminder: true, summaryHistory: true, buildingCosts: true, profileTiles: true, goldWatch: true, battleTotals: true, collapseCards: true, resultWindow: true, ...rqumConfig };
};

// Fort alert (option fortAlert, on by default): the clan's members, me included, whose fort is at
// or under THEIR threshold: the one they set for their own fort, else the alliance's (the admin
// sets it). Readings older than FORT_MAX_AGE_H are left out (repaired since?).
// players: rows of rqum_alliance; shared: rqum_member_settings ({ fort_alliance, fort: { id: pct } })
// -> [{ id, name, pct, at, max }], lowest fort first.
RQUM.FORT_THRESHOLD = 25; // when the alliance's cannot be read
const FORT_MAX_AGE_H = 24;
// A member of the clan: in the [RQUM] clan, or using RQUM (rows of rqum_alliance).
RQUM.isClanMember = (p) => !!p.uses_rqum || RQUM.clanTag(p.stats?.clan?.v).toUpperCase() === '[RQUM]';
RQUM.lowForts = (players, shared) => players
  .map((p) => ({ p, max: Number(shared?.fort?.[p.player_id]) || Number(shared?.fort_alliance) || RQUM.FORT_THRESHOLD }))
  .filter(({ p, max }) => {
    const fort = p.stats?.fort_pct;
    return RQUM.isClanMember(p) && typeof fort?.v === 'number' && fort.v <= max
      && Date.now() - new Date(fort.at).getTime() < FORT_MAX_AGE_H * 3600000;
  })
  .map(({ p, max }) => ({ id: p.player_id, name: RQUM.cleanName(p.player_name) || `#${p.player_id}`, pct: p.stats.fort_pct.v, at: p.stats.fort_pct.at, max }))
  .sort((a, b) => a.pct - b.pct);
// "Fort at or under the alert threshold:\nKrijkes 32% ≤ 40% (2h ago)\nJio 45% ≤ 50% (10m ago)"
RQUM.lowFortsText = (low) => ['Fort at or under the alert threshold:',
  ...low.map((f) => `${f.name} ${f.pct}% ≤ ${f.max}% (${RQUM.formatAge(f.at)} ago)`)].join('\n');

// Favourite players, kept in this browser: chrome.storage in the extension, localStorage on
// the web page. -> { "<id>": "<name>" }
const FAVORITES_KEY = 'rqumFavorites';
RQUM.favorites = {
  async all() {
    try {
      if (globalThis.chrome?.storage?.local) return (await chrome.storage.local.get(FAVORITES_KEY))[FAVORITES_KEY] || {};
      return JSON.parse(localStorage.getItem(FAVORITES_KEY) || '{}');
    } catch (_) { return {}; }
  },
  // -> true when the player is now a favourite.
  async toggle(id, name) {
    const all = await RQUM.favorites.all();
    if (all[id] !== undefined) delete all[id];
    else all[id] = name || `#${id}`;
    try {
      if (globalThis.chrome?.storage?.local) await chrome.storage.local.set({ [FAVORITES_KEY]: all });
      else localStorage.setItem(FAVORITES_KEY, JSON.stringify(all));
    } catch (_) { /* private mode: kept for this visit only */ }
    return all[id] !== undefined;
  },
};

// ☆ / ★ in a player row: a tap adds or removes the favourite (without opening the row).
RQUM.favStar = (id, name) => {
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'rqum-fav';
  const show = (on) => {
    star.textContent = on ? '★' : '☆';
    star.classList.toggle('is-on', on);
    star.title = on ? 'Remove from favourites' : 'Add to favourites';
  };
  show(false);
  RQUM.favorites.all().then((all) => show(all[id] !== undefined));
  star.addEventListener('click', async (e) => {
    e.stopPropagation();
    show(await RQUM.favorites.toggle(String(id), name));
  });
  return star;
};

// Search tab, empty box: the favourites, by name. playerItem(id, name, meta) makes a row.
RQUM.favoritesList = async (playerItem) => {
  const all = Object.entries(await RQUM.favorites.all())
    .sort(([, a], [, b]) => String(a).localeCompare(String(b)));
  const box = document.createElement('div');
  const title = document.createElement('p');
  title.className = 'rqum-muted';
  title.textContent = all.length ? '★ Favourites' : 'Type a player name or id, or a clan tag or name. Tap ☆ next to a player to add a favourite.';
  const list = document.createElement('ul');
  list.className = 'rqum-list';
  for (const [id, name] of all) list.appendChild(playerItem(id, name, 'favourite'));
  box.append(title, list);
  return box;
};

// Clan search results (rqum_search_clan rows): one folding row per clan, its players inside.
RQUM.clanGroups = (rows, playerItem) => {
  const clans = new Map();
  for (const r of rows) {
    if (!clans.has(r.clan_tag)) clans.set(r.clan_tag, { name: r.clan_name, players: [] });
    clans.get(r.clan_tag).players.push(r);
  }
  return [...clans].map(([tag, clan]) => {
    const item = document.createElement('li');
    item.className = 'rqum-list__item rqum-clan-result';
    const row = document.createElement('div');
    row.className = 'rqum-list__row';
    const name = document.createElement('span');
    name.className = 'rqum-list__name';
    name.textContent = `🛡️ ${tag}${clan.name ? ` ${clan.name}` : ''}`;
    const meta = document.createElement('span');
    meta.className = 'rqum-list__meta';
    meta.textContent = `${clan.players.length} known player${clan.players.length === 1 ? '' : 's'}`;
    row.append(name, meta);
    const list = document.createElement('ul');
    list.className = 'rqum-list rqum-list__detail';
    list.hidden = clans.size > 1; // a single clan opens at once
    for (const p of clan.players) {
      const age = p.updated_at ? ` · ${RQUM.formatAge(p.updated_at)} ago` : '';
      list.appendChild(playerItem(p.player_id, p.player_name, `${p.level != null ? `Lv ${p.level}` : 'Lv ?'}${age}`, tag));
    }
    row.addEventListener('click', () => { list.hidden = !list.hidden; });
    item.append(row, list);
    return item;
  });
};

RQUM.toast = (text, isError = false, durationMs = 3500) => {
  const el = document.createElement('div');
  el.className = `rqum-toast${isError ? ' rqum-toast--error' : ''}`;
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
};

// Exact figure ("1,234,567"): for form fields and tooltips.
RQUM.formatExact = (v) => (typeof v === 'number' ? v.toLocaleString('en-US') : String(v ?? '?'));
// Display: from 1 million on, in M / B like the game ("1.31M", "1.14B"); below, exact.
RQUM.formatNumber = (v) => {
  if (typeof v !== 'number') return RQUM.formatExact(v);
  const millions = +(v / 1e6).toFixed(2);
  if (Math.abs(millions) >= 1000) return `${+(v / 1e9).toFixed(2)}B`; // 999,999,999 -> 1B, not 1000M
  if (Math.abs(v) >= 1e6) return `${millions}M`;
  return RQUM.formatExact(v);
};

// Gold typed by a member: "5M", "800k", "1.2B", "1 234 567" -> a number, NaN if not one.
RQUM.parseGold = (text) => {
  const m = String(text).trim().replace(/[\s, ]/g, '').toLowerCase().match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  return m ? Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1)) : NaN;
};

// How fresh a stat is: under 6 h green, 6 to 12 h orange, over 12 h red (rqum.css).
const AGE_FRESH_HOURS = 6;
const AGE_STALE_HOURS = 12;
RQUM.ageClass = (iso) => {
  const hours = (Date.now() - new Date(iso).getTime()) / 3600000;
  if (!(hours < AGE_STALE_HOURS)) return 'rqum-age--old'; // also when the date is unknown
  return hours < AGE_FRESH_HOURS ? 'rqum-age--fresh' : 'rqum-age--aging';
};

// "👤 Vorlayn" -> "Vorlayn": the game's default-avatar placeholder can stick to a captured name.
RQUM.cleanName = (name) => String(name ?? '').replace(/^[^\p{L}\p{N}]+/u, '')
  .replace(/(?:\s+[^\p{L}\p{N}\s]*\s*(?:on vacation|hidden|online|offline|friend))+\s*$/iu, '').trim() || name; // + the game's status badges

// Renamed in the game (stats.former_name, set by the database): "✏️ was Deadly" next to the
// name. Lists show it for RENAMED_DAYS; the intel card (always: true) keeps it, as a ✏️ alone
// (compact: the old name on hover or tap).
const RENAMED_DAYS = 7;
RQUM.renamedTag = (former, always = false, compact = false) => {
  if (!former?.v) return null;
  const days = (Date.now() - new Date(former.at).getTime()) / 86400000;
  if (!always && !(days < RENAMED_DAYS)) return null;
  const tag = el('span', `rqum-renamed${compact ? ' is-compact' : ''}`, compact ? '✏️' : `✏️ was ${RQUM.cleanName(former.v)}`);
  tag.title = `Renamed in the game: was "${RQUM.cleanName(former.v)}" (name change seen ${RQUM.formatAge(former.at)} ago)`;
  return tag;
};

// On vacation in the game (stats.vacation, read from the game's "🏖 On Vacation" badge in its
// lists): 🏖 after the name while it is the last thing seen (up to 14 days old).
RQUM.vacationTag = (vac) => {
  if (vac?.v !== true || !((Date.now() - new Date(vac.at).getTime()) / 86400000 < 14)) return null;
  const tag = el('span', 'rqum-vacation', ' 🏖');
  tag.title = `On vacation in the game (seen ${RQUM.formatAge(vac.at)} ago)`;
  return tag;
};

// Recent tab line (rqum_recent_changes): "2h ago · Def · by JT", "all 4" when every combat stat changed.
const CHANGE_LABELS = { total_offense: 'Off', total_defense: 'Def', spy_offense: 'Spy Off', spy_defense: 'Spy Def' };
// "Def 511K (+62K)", "Off 2.03M (−730), Spy Def 110K (+13.4K)"; a first sighting has no change.
// p.changes (rqum_recent_changes): { stat: { v, prev } }.
RQUM.changeWhat = (p) => {
  const stats = (p.changed_stats || []).filter((k) => CHANGE_LABELS[k]);
  return stats.map((k) => {
    const c = p.changes?.[k];
    if (typeof c?.v !== 'number') return CHANGE_LABELS[k];
    const diff = typeof c.prev === 'number' ? c.v - c.prev : null;
    const signed = diff === null ? '' : ` (${diff >= 0 ? '+' : '−'}${RQUM.formatNumber(Math.abs(diff))})`;
    return `${CHANGE_LABELS[k]} ${RQUM.formatNumber(c.v)}${signed}`;
  }).join(', ');
};

// Recent tab, small window: the age and who in the row ("2h ago · by JT"), and under it one
// chip per figure that changed, in the game's colours with its icon: "🛡 Def 1.53M −2.35K".
const CHANGE_KINDS = { total_offense: 'offense', total_defense: 'defense', spy_offense: 'spy-offense', spy_defense: 'spy-defense' };
RQUM.changeAge = (p) => [`${RQUM.formatAge(p.changed_at)} ago`, p.changed_by ? `by ${RQUM.cleanName(p.changed_by)}` : null].filter(Boolean).join(' · ');
RQUM.changeChips = (p) => {
  const box = el('div', 'rqum-chips');
  for (const k of Object.keys(CHANGE_LABELS)) {
    if (!(p.changed_stats || []).includes(k)) continue;
    const c = p.changes?.[k];
    const chip = el('span', `rqum-chip rqum-card__row--${CHANGE_KINDS[k]}`);
    const icon = el('img', 'rqum-chip__icon');
    icon.src = RQUM.assetUrl(`icons/stats/${CHANGE_KINDS[k]}.png`);
    icon.alt = '';
    chip.append(icon, `${CHANGE_LABELS[k]} ${typeof c?.v === 'number' ? RQUM.formatNumber(c.v) : ''}`);
    if (typeof c?.v === 'number' && typeof c.prev === 'number') {
      const d = c.v - c.prev;
      chip.appendChild(el('span', `rqum-chip__diff ${d >= 0 ? 'is-up' : 'is-down'}`, `${d >= 0 ? '+' : '−'}${RQUM.formatNumber(Math.abs(d))}`));
      chip.title = `${RQUM.formatExact(c.prev)} → ${RQUM.formatExact(c.v)}`;
    } else if (typeof c?.v === 'number') chip.title = `${RQUM.formatExact(c.v)}, first time seen`;
    box.appendChild(chip);
  }
  return box;
};

// The game's Overall rank known for a player ("#21"), from the leaderboards, a profile, the
// Attack list (DarkThrone Enhancer's 👑) or, for a member, their own leaderboards page.
RQUM.rankText = (stats) => (typeof stats?.rank_overall?.v === 'number' ? `#${stats.rank_overall.v}` : null);

// The clan tag shown before a name ("[TGO] Tripinhas"); none for "No Clan" / "None".
RQUM.clanTag = (clan) => String(clan ?? '').match(/\[[^\]]+\]/)?.[0] || '';
RQUM.withClan = (name, clan) => {
  const tag = RQUM.clanTag(clan);
  name = RQUM.cleanName(name); // without the avatar icon ("👤 Jom")
  return tag ? `${tag} ${name}` : name;
};
RQUM.changeMeta = (p) => [`${RQUM.formatAge(p.changed_at)} ago`, RQUM.changeWhat(p) || null, p.changed_by ? `by ${RQUM.cleanName(p.changed_by)}` : null]
  .filter(Boolean).join(' · ');

RQUM.formatAge = (iso) => {
  const minutes = Math.max(0, (Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
};

// attack: seen in a battle report of someone who attacked this player; defense: in the
// report of someone this player attacked.
RQUM.SOURCE_LABELS = { profile: 'profile', recon: 'spy report', attack: 'attack report', defense: 'defense report', list: 'player list', rankings: 'rankings', manual: 'manual entry', self: 'their own RQUM', caught: 'spy caught', protection: 'gold protection (tick)', computed: 'plundered ÷ lost' };

// Stats shown first in a card, in this order; any other stat follows.
const STAT_ORDER = [
  // The ranks right after the main figures: a member's card has more stats than
  // CARD_MAX_STATS, and ranks placed at the end were cut off.
  'level', 'total_offense', 'total_defense', 'spy_offense', 'spy_defense', 'gold_per_turn',
  'rank_overall', 'rank_offense', 'rank_defense', 'rank_level', 'rank_gold_stolen', 'rank_net_worth',
  'rank_attack_wins', 'rank_total_kills', 'rank_defense_wins', 'rank_fort_damage', 'rank_richest', 'rank_gold_spent',
  'wealth', 'gold_plundered', 'gold_lost', 'gold_ratio', 'units_killed', 'units_lost', 'kd_ratio', 'attack_wins', 'sabotages', 'assassin_kills',
  'best_hit_gold', 'best_hit_kills', 'best_assassination',
  'gold_on_hand', 'army', 'population', 'fort_pct', 'clan',
];
// Stats with an hourly history (supabase/schema.sql, rqum_history): a tap shows their graph.
RQUM.ALLIANCE_STATS = [
  'level', 'total_offense', 'total_defense', 'spy_offense', 'spy_defense', 'wealth', 'gold_per_turn', 'gold_plundered',
  'gold_lost', 'gold_ratio', 'units_killed', 'units_lost', 'kd_ratio', 'attack_wins', 'sabotages', 'assassin_kills',
];
// What the Alliance tab shows of each member (above); all of them have a graph.
// The game's ranks have their graph too (one point an hour for members, when seen for others).
RQUM.RANK_STATS = ['rank_overall', 'rank_offense', 'rank_defense', 'rank_level', 'rank_gold_stolen', 'rank_net_worth',
  'rank_attack_wins', 'rank_total_kills', 'rank_defense_wins', 'rank_fort_damage', 'rank_richest', 'rank_gold_spent'];
RQUM.HISTORY_STATS = new Set([...RQUM.ALLIANCE_STATS, ...RQUM.RANK_STATS]);
// Current game season: the "S" period of the graphs starts here. Update it each new season.
const SEASON_START = new Date(2026, 9, 1); // 1 October 2026, local time
const daysSinceSeason = () => Math.max(1, Math.ceil((Date.now() - SEASON_START.getTime()) / 86400000));
// Graph periods: label -> number of days (the season's is computed when clicked).
const HISTORY_PERIODS = [['6h', () => 6 / 24], ['12h', () => 12 / 24], ['1d', () => 1], ['7d', () => 7], ['1m', () => 30], ['S', daysSinceSeason]];
const HISTORY_DEFAULT_PERIOD = '7d';

// -> [{ hour, v }] oldest first. The extension asks background.js; the web page replaces it.
// A clan's figure (Clans tab), same shape; also replaced by the web page.
RQUM.fetchClanHistory = async (clanId, stat, days) => {
  const res = await RQUM.send('getClanHistory', { clanId, stat, days });
  if (!res.ok) throw new Error(res.error);
  return res.data || [];
};

RQUM.deleteHistoryPoint = async (point) => {
  const res = await RQUM.send('deleteHistoryPoint', point);
  if (!res.ok) throw new Error(res.error);
  return res.data;
};

RQUM.fetchHistory = async (playerId, stat, days) => {
  const res = await RQUM.send('getHistory', { playerId, stat, days });
  if (!res.ok) throw new Error(res.error);
  return res.data || [];
};
const CARD_MAX_STATS = 18;
// Labels that "key with spaces" would get wrong.
const STAT_LABELS = {
  kd_ratio: 'K/D Ratio', gold_plundered: 'Total Gold Plundered', gold_lost: 'Total Gold Loss', gold_ratio: 'Gold Ratio', gold_per_turn: 'Gold per Turn',
  sabotages: 'Sabotages', assassin_kills: 'Units Assassinated', best_hit_gold: 'Best Hit (gold)', best_hit_kills: 'Best Hit (kills)', best_assassination: 'Best Assassination', attack_wins: 'Attack Wins', fort_pct: 'Fort',
};
// The 4 combat stats get the game's colours (rqum.css) and the game's own icons
// (copies of darkthronegame.com/images/icons/sidebar/hntc/hntc-*-icon.png in icons/stats).
const STAT_STYLES = {
  total_offense: 'offense',
  total_defense: 'defense',
  spy_offense: 'spy-offense',
  spy_defense: 'spy-defense',
};

// Extension file URL in the extension; plain relative path on the web page (web/), whose
// build copies src/icons next to it.
RQUM.assetUrl = (path) => (globalThis.chrome?.runtime?.id ? chrome.runtime.getURL(path) : path);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
RQUM.el = el;

// ---- Tooltips on touch screens --------------------------------------------------------------
// A phone shows no title on hover: RQUM's tooltips (title attributes of what RQUM draws: its
// window, the Dashboard tiles, the chips on the game's pages) open in a small floating box sized
// to their text. A tap on something that does nothing else opens it; on what a tap already uses
// (a button, a link, a name opening a card, a clickable tile) a long press (half a second) does,
// and that tap then does nothing. The next tap (the same one again: closed), or a scroll, closes it.
(() => {
  if (globalThis.__rqumTips || !globalThis.matchMedia?.('(hover: none)').matches) return;
  globalThis.__rqumTips = true;
  const RQUM_UI = '[class*="rqum"], [id^="rqum"], [data-part]';
  let tip = null;
  let owner = null; // the element whose tooltip is open
  let swallow = false;
  let timer = null;
  const close = () => { tip?.remove(); tip = null; owner = null; };
  // The element with a tooltip under a touch, in what RQUM draws.
  const titled = (target) => {
    const t = target?.closest?.('[title]');
    return t && t.title.trim() && t.closest(RQUM_UI) ? t : null;
  };
  const used = (t, target) => !!target.closest('a, button, input, select, textarea, summary, label, [onclick]')
    || getComputedStyle(t).cursor === 'pointer' || getComputedStyle(target).cursor === 'pointer';
  const open = (t, x, y) => {
    close();
    owner = t;
    tip = el('div', 'rqum-tip', t.title);
    document.body.appendChild(tip);
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    tip.style.left = `${Math.max(8, Math.min(vw - w - 8, x - w / 2))}px`;
    tip.style.top = `${y + 16 + h < vh - 8 ? y + 16 : Math.max(8, y - h - 16)}px`;
  };
  document.addEventListener('touchstart', (e) => {
    clearTimeout(timer);
    const t = titled(e.target);
    if (!t) return;
    const { clientX: x, clientY: y } = e.touches[0];
    timer = setTimeout(() => { swallow = true; open(t, x, y); }, 500);
  }, { passive: true, capture: true });
  for (const type of ['touchmove', 'touchend', 'touchcancel']) {
    document.addEventListener(type, () => clearTimeout(timer), { passive: true, capture: true });
  }
  document.addEventListener('click', (e) => {
    // The tap ending a long press: only the tooltip.
    if (swallow) {
      swallow = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const was = owner;
    close();
    const t = titled(e.target);
    // A second tap on the same one closes it.
    if (!t || used(t, e.target) || t === was) return;
    open(t, e.clientX, e.clientY);
  }, true);
  addEventListener('scroll', close, { passive: true, capture: true });
  // A long press would also open the phone's own menu (copy, open in a new tab…): not over a tooltip.
  document.addEventListener('contextmenu', (e) => { if (titled(e.target)) e.preventDefault(); }, true);
})();

// Shown at the top of the card instead of as rows: race and class (with their bonus), the
// proficiency points under them (former_proficiency), and the clan (already before the name); the
// fort's % is not shown.
const CARD_TOP = new Set(['race', 'class', 'clan', 'fort_pct']);
// The bonus each race and class gives (the game's Race & Class page).
const RACE_BONUS = {
  human: '+6% income', goblin: '+6% defense', undead: '+6% offense', elf: '+6% spy',
  giants: '+6% offense', ents: '+6% defense', dwarves: '+6% income', halflings: '+6% spy',
};
// A profile says "Dwarf" where the Race & Class page says "Dwarves": both forms.
Object.assign(RACE_BONUS, { humans: RACE_BONUS.human, goblins: RACE_BONUS.goblin, elves: RACE_BONUS.elf, giant: RACE_BONUS.giants,
  ent: RACE_BONUS.ents, dwarf: RACE_BONUS.dwarves, halfling: RACE_BONUS.halflings });
const CLASS_BONUS = { fighter: '+4% offense', cleric: '+4% defense', thief: '+4% income', assassin: '+4% spy' };
// "🧬 Undead (+5% offense) · ⚔️ Fighter (+5% offense)", and a ✏️ in orange after a race,
// class or clan that changed (stats.former_*, set by the database; "was Human" on hover or tap).
function identityLine(stats) {
  const race = stats.race?.v ?? stats.report_info?.v?.race;
  const cls = stats.class?.v ?? stats.report_info?.v?.class;
  const changes = ['race', 'class', 'clan'].map((k) => [k, stats[`former_${k}`]]).filter(([, f]) => f?.v != null);
  if (!race && !cls && !changes.length) return null;
  const line = el('div', 'rqum-card__identity');
  const part = (icon, value, bonus, key) => {
    if (!value) return;
    if (line.childElementCount) line.append(' · ');
    const span = el('span', 'rqum-card__ident', `${icon} ${value}`);
    if (bonus) span.appendChild(el('span', 'rqum-card__bonus', ` (${bonus})`));
    line.appendChild(span);
    const former = stats[`former_${key}`];
    if (former?.v != null) line.appendChild(changedTag(key, former));
  };
  part('🧬', race, RACE_BONUS[String(race).toLowerCase()], 'race');
  part('🎓', cls, CLASS_BONUS[String(cls).toLowerCase()], 'class');
  // The clan is in the title: only its change is said here.
  if (stats.former_clan?.v != null) {
    if (line.childElementCount) line.append(' · ');
    line.appendChild(changedTag('clan', stats.former_clan));
  }
  return line;
}
function changedTag(key, former) {
  const was = String(former.v || '').trim() || 'no clan';
  const tag = el('span', 'rqum-renamed is-compact', '✏️');
  tag.title = `${key[0].toUpperCase()}${key.slice(1)} changed in the game: was "${was}" (change seen ${RQUM.formatAge(former.at)} ago)`;
  return tag;
}

// "🏅 STR 20 · CON 9 · DEX 0 · VIG 7 · WLT 0 · CHA 20": the proficiency points worked out from
// their last spy report (stats.former_proficiency, set by the database: rqum_private.proficiency;
// a former_* key so that the cards before 1.4.1 do not show it as a row).
// "?" not known; several unknown: the points they share ("CON + CHA = 21"); "+1 free": points
// not spent. The how on hover or tap. A member using RQUM 1.4.3: their real points instead,
// read from their own Proficiency page every hour (src 'self').
const PROF_KEYS = [['str', 'STR', 'Strength', 'offense'], ['con', 'CON', 'Constitution', 'defense'], ['dex', 'DEX', 'Dexterity', 'spy offense'],
  ['vig', 'VIG', 'Vigilance', 'spy defense'], ['wlt', 'WLT', 'Wealth', 'income'], ['cha', 'CHA', 'Charisma', 'price reduction']];
function proficiencyLine(stats) {
  const p = stats.former_proficiency?.v;
  if (!p || typeof p !== 'object' || PROF_KEYS.every(([k]) => p[k] == null)) return null;
  const deduced = new Set(Array.isArray(p.deduced) ? p.deduced : []);
  const line = el('div', 'rqum-card__prof');
  line.append('🏅 ');
  PROF_KEYS.forEach(([k, short, long], i) => {
    if (i) line.append(' · ');
    const known = p[k] != null;
    const part = el('span', `rqum-card__prof-pt${known ? '' : ' is-unknown'}`, `${short} ${known ? p[k] : '?'}`);
    part.title = known ? `${long}: ${p[k]} point${p[k] === 1 ? '' : 's'}${deduced.has(k) ? ` (the rest of the level's ${p.lvl} points)` : ''}` : `${long}: not known`;
    line.appendChild(part);
  });
  const unknown = PROF_KEYS.filter(([k]) => p[k] == null).map(([, short]) => short);
  if (unknown.length > 1 && p.rest != null) line.append(el('span', 'rqum-card__bonus', ` (${unknown.join(' + ')} = ${p.rest})`));
  if (p.free > 0) line.append(el('span', 'rqum-card__bonus', ` · +${p.free} free`));
  // A report of a lower level than theirs now: the points of then (they have more since).
  const now = Number(stats.level?.v);
  if (p.lvl && now > p.lvl) line.append(el('span', 'rqum-card__bonus', ` · at level ${p.lvl}`));
  const at = p.at || stats.former_proficiency.at;
  // A member's own Proficiency page (src self, from 1.4.3): their real points.
  if (stats.former_proficiency.src === 'self') {
    line.title = `Their real proficiency points: read from their own Proficiency page by their RQUM ${RQUM.formatAge(at)} ago.`;
    return line;
  }
  line.title = [
    `Proficiency points worked out from their spy report of ${RQUM.formatAge(at)} ago${p.lvl ? ` (level ${p.lvl}: ${p.lvl} points)` : ''}.`,
    'Each stat: total ÷ the base of the units and what they hold (one weapon, armor and battle upgrade each) gives its bonus in %; minus race, class, Spy Academy (spy) or Mine (income), the rest is the points (1 % a point, 20 at most).',
    'Charisma, or one stat not known: the rest of the level\'s points.',
  ].join('\n');
  return line;
}

// Latest known stats of one player (a row from rqum_get_players), each with its own age.
// Used by the floating panel and every list; the same card wherever it is opened.
// Gold ratio (gold plundered ÷ gold lost) worked out from the two figures when both are known,
// so it shows for every player, RQUM or not; the newer of the two dates it.
RQUM.withGoldRatio = (stats = {}) => {
  const pl = Number(stats.gold_plundered?.v);
  const lo = Number(stats.gold_lost?.v);
  if (!(pl > 0 && lo > 0)) return stats;
  const at = [stats.gold_plundered.at, stats.gold_lost.at].filter(Boolean).sort().pop();
  if (stats.gold_ratio?.at && at && stats.gold_ratio.at >= at) return stats;
  return { ...stats, gold_ratio: { ...stats.gold_plundered, v: Math.round(pl / lo * 100) / 100, at, src: 'computed' } };
};

// My own figures (offense, defense), for the ratios of a player's card:
// in the game, my player's line in the database (kept 5 minutes); the web page replaces it.
let myFiguresCache = null;
RQUM.myFigures = async () => {
  if (myFiguresCache && Date.now() - myFiguresCache.at < 5 * 60000) return myFiguresCache.stats;
  const me = RQUM.parsers?.myPlayerId?.(document);
  if (!me || !RQUM.send) return null;
  const res = await RQUM.send('getIntel', { playerIds: [String(me)] }).catch(() => null);
  const stats = res?.ok ? res.data?.[me]?.stats || null : null;
  myFiguresCache = { at: Date.now(), stats, id: String(me) };
  return stats;
};

// A player's card: my ratios with them, both ways. Attack: my offense ÷ their defense (above 1, I
// win); Defense: their offense ÷ my defense (below 1, they lose against me). Their figure may be a floor ("> X": a ratio at most). Not on my own card.
function ratioLine(card, player) {
  const box = el('div', 'rqum-card__ratios');
  box.hidden = true;
  card.appendChild(box);
  RQUM.myFigures().then((mine) => {
    if (!mine || String(player.player_id) === myFiguresCache?.id) return box.remove();
    const st = player.stats || {};
    const val = (o, k) => {
      const fl = RQUM.floorOf?.(o, k);
      if (fl) return { v: fl.v, floor: true };
      return typeof o?.[k]?.v === 'number' ? { v: o[k].v, floor: false } : null;
    };
    const chip = (label, a, b, good, title) => {
      const c = el('span', 'rqum-card__ratio');
      if (!a || !b || !b.v) {
        c.append(`${label} ?`);
        c.title = `${title}: not known`;
        return c;
      }
      const r = a.v / b.v;
      // A floor on their side: my ratio is at most this (Attack) or at least this (Defense).
      const approx = (a.floor || b.floor) ? (good === 'high' ? '≤' : '≥') : '×';
      const ok = good === 'high' ? r > 1 : r < 1;
      c.append(`${label} `, el('strong', ok ? 'is-win' : 'is-loss', `${approx}${r < 10 ? r.toFixed(2) : r.toFixed(1)}`));
      c.title = `${title}: ${RQUM.formatExact(a.v)} ÷ ${RQUM.formatExact(b.v)}${ok ? (good === 'high' ? ' (you win)' : ' (they lose)') : (good === 'high' ? ' (you lose)' : ' (they win)')}${a.floor || b.floor ? ' — one figure is only a minimum' : ''}`;
      return c;
    };
    box.append(
      chip('⚔️ Atk', val(mine, 'total_offense'), val(st, 'total_defense'), 'high', 'My offense ÷ their defense'),
      chip('🛡️ Def', val(st, 'total_offense'), val(mine, 'total_defense'), 'low', 'Their offense ÷ my defense'),
    );
    box.hidden = false;
  }, () => box.remove());
}

RQUM.intelCard = (player, options = {}) => {
  const card = el('div', 'rqum-card');
  const title = el('div', 'rqum-card__title', RQUM.withClan(player.player_name || `#${player.player_id}`, player.stats?.clan?.v));
  const renamed = RQUM.renamedTag(player.stats?.former_name, true, true);
  if (renamed) title.appendChild(renamed);
  const away = RQUM.vacationTag(player.stats?.vacation);
  if (away) title.appendChild(away);
  // ⟳: this player only, asked again from the database (the figures are otherwise kept 2 minutes).
  if (player.player_id != null && RQUM.fetchPlayer) {
    const again = el('button', 'rqum-card__refresh', '⟳');
    again.type = 'button';
    again.title = 'Refresh this card';
    again.addEventListener('click', async (e) => {
      e.stopPropagation();
      again.disabled = true;
      again.classList.add('is-busy');
      try {
        if (globalThis.chrome?.runtime?.id) await RQUM.send('refreshPlayer', { id: String(player.player_id) });
        const fresh = await RQUM.fetchPlayer(player.player_id);
        if (fresh) card.replaceWith(RQUM.intelCard(fresh, options));
      } catch (_) { /* kept as it was */ }
      again.disabled = false;
      again.classList.remove('is-busy');
    });
    title.appendChild(again);
  }
  card.appendChild(title);
  const identity = identityLine(player.stats || {});
  if (identity) card.appendChild(identity);
  const prof = proficiencyLine(player.stats || {});
  if (prof) card.appendChild(prof);
  card.appendChild(el('div', 'rqum-card__head',
    `Updated ${RQUM.formatAge(player.updated_at)} ago${player.updated_by ? ` by ${player.updated_by}` : ''}`));
  ratioLine(card, player);
  battleFold(card, player.player_id);

  // The same card everywhere (RQUM, Players, Ranking, big window...): options.only is ignored.
  const order = STAT_ORDER;
  const rank = (k) => (order.includes(k) ? order.indexOf(k) : order.length);
  const stats = withFloors(RQUM.withGoldRatio(player.stats || {}));
  // Ignored stats saved by an older version stay hidden.
  const entries = Object.entries(stats)
    .filter(([k, st]) => showRank(k, st))
    .filter(([k]) => !RQUM.parsers.IGNORED_STATS.has(k) && !k.startsWith('fort_hp') && !k.startsWith('former_') && !CARD_TOP.has(k) && !REPORT_FOLDS.some(([, keys]) => keys.includes(k))
)
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .slice(0, CARD_MAX_STATS);
  if (!entries.length) card.appendChild(el('div', 'rqum-card__empty', 'No stats yet'));

  for (const [key, stat] of entries) {
    const kind = STAT_STYLES[key];
    const line = el('div', `rqum-card__row${kind ? ` rqum-card__row--${kind}` : ''}`);
    const origin = statOrigin(stat);
    line.title = origin; // mouse hover
    // Touch screens have no hover: a tap shows the same origin under the row (tap again to hide).
    line.tabIndex = 0;
    line.setAttribute('role', 'button');
    line.setAttribute('aria-expanded', 'false');
    // The detail: where the value comes from, and the graph of its evolution when it has one.
    const detail = el('div', `rqum-card__detail${kind ? ` rqum-card__row--${kind}` : ''}`);
    detail.appendChild(el('div', '', origin));
    detail.hidden = true;
    const hasGraph = RQUM.HISTORY_STATS.has(key) && player.player_id != null;
    if (hasGraph) line.classList.add('rqum-card__row--graph');
    const toggle = () => {
      detail.hidden = !detail.hidden;
      line.setAttribute('aria-expanded', String(!detail.hidden));
      if (!detail.hidden && hasGraph && !detail.querySelector('.rqum-chart')) {
        detail.appendChild(historyPanel((days) => RQUM.fetchHistory(player.player_id, key, days),
          (hour) => RQUM.deleteHistoryPoint({ playerId: player.player_id, stat: key, hour })));
      }
    };
    line.addEventListener('click', toggle);
    line.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    const label = el('span', 'rqum-card__label', STAT_LABELS[key] || key.replace(/_/g, ' '));
    if (kind) {
      const icon = el('img', 'rqum-card__icon');
      icon.src = RQUM.assetUrl(`icons/stats/${kind}.png`);
      icon.alt = '';
      label.prepend(icon);
    }
    line.append(
      label,
      stat.floor ? floorSpan(stat) : stat.ceiling ? ceilingSpan(stat) : key === 'fort_pct' ? el('span', 'rqum-card__value', `${stat.v}%`) : valueSpan(stat.v),
      el('span', `rqum-card__age ${RQUM.ageClass(stat.at)}`, RQUM.formatAge(stat.at)),
    );
    card.append(line, detail);
  }
  reportFolds(card, player.stats || {});
  return card;
};

// The rest of the last spy report, each part folded under its title: what a Full
// Reconnaissance shows besides the combat stats.
const REPORT_FOLDS = [
  ['🕵️ Spy report', ['report_info']],
  ['💰 Resources', ['gold_in_bank', 'citizens']],
  ['🪖 Army composition', ['report_army']],
  ['⚒️ Armory', ['report_armory']],
  ['🏰 Buildings', ['report_buildings']],
  ['⚙️ Battle upgrades', ['report_upgrades']],
];
const REPORT_INFO_LABELS = {
  operation: 'Operation', your_spy_offense: 'Spy offense of the spy', target_spy_defense: 'Their spy defense',
  race: 'Race', class: 'Class', fort_hp: 'Fort HP',
};
const REPORT_COLUMNS = ['tier', 'unit', 'item', 'upgrade', 'building', 'type', 'category', 'quantity', 'level', 'bonus', 'total'];
// Short forms so the tables fit the window; the full words show on hover.
const REPORT_HEADS = { quantity: 'Qty', bonus: 'Bns', total: 'Tot', category: 'Cat', level: 'Lvl' };
const REPORT_WORDS = [
  [/^Battle Upgrades - /, ''], [/Spy Offense/g, 'SO'], [/Spy Defense/g, 'SD'],
  [/Offensive Military|Offense/g, 'Off'], [/Defensive Military|Defense/g, 'Def'],
  [/Weapons/g, 'Wpn'], [/Armor/g, 'Arm'], [/Workers/g, 'Work'],
];
const shortWords = (text) => REPORT_WORDS.reduce((t, [re, to]) => t.replace(re, to), String(text));

function reportFolds(card, stats) {
  for (const [title, keys] of REPORT_FOLDS) {
    const present = keys.filter((k) => stats[k]?.v != null);
    if (!present.length) continue;
    const fold = el('details', 'rqum-fold');
    const at = stats[present[0]].at;
    const summary = el('summary', 'rqum-fold__title', title);
    summary.appendChild(el('span', `rqum-card__age ${RQUM.ageClass(at)}`, RQUM.formatAge(at)));
    summary.title = statOrigin(stats[present[0]]);
    fold.appendChild(summary);
    for (const key of present) {
      const v = stats[key].v;
      if (Array.isArray(v)) fold.appendChild(reportTable(v));
      else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) fold.appendChild(foldRow(REPORT_INFO_LABELS[k] || k.replace(/_/g, ' '), x));
      } else fold.appendChild(foldRow(STAT_LABELS[key] || key.replace(/_/g, ' '), v));
    }
    card.appendChild(fold);
  }
}

function foldRow(label, value) {
  const row = el('div', 'rqum-fold__row');
  row.append(el('span', 'rqum-card__label', label), valueSpan(value));
  return row;
}

// Rows of one report table: same columns for every row, in a readable order.
function reportTable(rows) {
  const cols = REPORT_COLUMNS.filter((c) => rows.some((r) => r[c] != null))
    .concat(Object.keys(rows[0] || {}).filter((c) => !REPORT_COLUMNS.includes(c)));
  const table = el('table', 'rqum-fold__table');
  const head = el('tr');
  for (const c of cols) {
    const th = el('th', '', c === 'tier' ? '' : REPORT_HEADS[c] || c);
    if (REPORT_HEADS[c]) th.title = c;
    head.appendChild(th);
  }
  table.appendChild(head);
  for (const r of rows) {
    const tr = el('tr');
    for (const c of cols) {
      const v = r[c];
      const short = v == null ? '' : typeof v === 'number' ? RQUM.formatNumber(v) : (c === 'type' || c === 'category') ? shortWords(v) : String(v);
      const td = el('td', typeof v === 'number' ? 'is-num' : '', short);
      const full = typeof v === 'number' ? RQUM.formatExact(v) : String(v ?? '');
      if (short !== full) td.title = full;
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  return table;
}

// A card value; when shortened (1.31M), the exact figure shows on hover.
function valueSpan(v) {
  const span = el('span', 'rqum-card__value', RQUM.formatNumber(v));
  if (span.textContent !== RQUM.formatExact(v)) span.title = RQUM.formatExact(v);
  return span;
}

// ---- Alliance tab (rows from rqum_alliance) ---------------------------------------
// Members, highest level first; a tap opens their Level / Off / Def / SO / SD / Wealth /
// Gold Plundered, each with its graph. profileLink(id) -> <a> to their game profile.
RQUM.allianceList = (players, profileLink) => {
  if (!players.length) {
    return el('p', 'rqum-muted', 'No member yet: members appear once they play with RQUM 0.7.7 or later.');
  }
  const level = (p) => Number(p.stats?.level?.v) || 0;
  const list = el('ul', 'rqum-list');
  for (const p of [...players].sort((a, b) => level(b) - level(a) || String(a.player_name).localeCompare(String(b.player_name)))) {
    const item = el('li', 'rqum-list__item');
    const row = el('div', 'rqum-list__row');
    const name = el('span', 'rqum-list__name', RQUM.withClan(p.player_name || `#${p.player_id}`, p.stats?.clan?.v));
    const renamed = RQUM.renamedTag(p.stats?.former_name);
    if (renamed) name.appendChild(renamed);
    const away = RQUM.vacationTag(p.stats?.vacation);
    if (away) name.appendChild(away);
    if (p.uses_rqum) {
      const eye = el('img', 'rqum-list__badge');
      eye.src = RQUM.assetUrl('icons/header-eye.png');
      eye.alt = '';
      eye.title = 'Plays with RQUM: their own stats are shared';
      name.appendChild(eye);
    }
    const meta = [RQUM.rankText(p.stats), level(p) ? `Lv ${level(p)}` : null, p.updated_at ? `${RQUM.formatAge(p.updated_at)} ago` : null].filter(Boolean).join(' · ');
    row.append(name, el('span', 'rqum-list__meta', meta));
    const detail = el('div', 'rqum-list__detail');
    detail.hidden = true;
    row.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      if (detail.hidden || detail.childElementCount) return;
      detail.append(RQUM.intelCard(p, { only: RQUM.ALLIANCE_STATS }), profileLink(p.player_id));
    });
    item.append(row, detail);
    list.appendChild(item);
  }
  const wrap = el('div');
  wrap.append(el('p', 'rqum-muted', 'Tap a member, then a value to see its graph.'), list);
  return wrap;
};

// ---- Ranking tab (rows from rqum_alliance) -----------------------------------------
// Members ranked on one figure, a sub-tab per category, the top three on a podium, each
// value with its change over the last 24 h.
// [stat, sub-tab, unit (hover text), note under the list, decimals].
const RANKINGS = [
  ['assassin_kills', '🗡️ Assassinations', 'units assassinated', 'Total units assassinated since each member installed RQUM 0.7.12.'],
  ['sabotages', '💥 Sabotages', 'successful sabotages', 'Total successful sabotages since each member installed RQUM 0.7.12.'],
  ['units_killed', '⚔️ Units killed', 'units killed in battles', 'Units killed in attacks and defenses (the game\'s Battle Logs); assassinations not counted.'],
  ['attack_wins', '🏹 Attack wins', 'attacks won', 'Attacks won (the game\'s Battle Logs), read from RQUM 0.7.17 on.'],
  ['kd_ratio', '📈 Best K/D', 'K/D ratio', 'Units killed ÷ units lost in battles (the game\'s Battle Logs).', 2],
  ['gold_plundered', '💰 Gold plundered', 'gold plundered this season', 'Gold plundered this season (the game\'s Daily Summary).'],
  ['best_hit_gold', '💎 Best hit (gold)', 'gold taken in one attack', 'The most gold taken in a single attack (each member\'s Battle Logs read by RQUM).'],
  ['best_hit_kills', '🪓 Best hit (kills)', 'units killed in one attack', 'The most units killed in a single attack (each member\'s Battle Logs read by RQUM).'],
  ['best_assassination', '🎯 Best assassination', 'units killed in one assassination', 'The most units killed in a single assassination (each member\'s outgoing spy log).'],
  ['gold_ratio', '⚖️ Gold ratio', 'gold plundered ÷ gold lost', 'Gold plundered ÷ gold lost to attacks this season (the game\'s Daily Summary).', 2],
];
RQUM.RANKING_STATS = RANKINGS.map(([k]) => k);
// rqum_day_before rows [{ player_id, stat, v }] -> { id: { stat: v } }.
RQUM.dayBeforeMap = (rows) => {
  const out = {};
  for (const r of rows || []) (out[r.player_id] ??= {})[r.stat] = Number(r.v);
  return out;
};
let rankingTab = RANKINGS[0][0];
// dayBefore: { "<player id>": { "<stat>": value about 24 h ago } } (rqum_day_before).
RQUM.rankingView = (players, dayBefore = {}) => {
  const wrap = el('div', 'rqum-ranking');
  const tabs = el('div', 'rqum-ranking__tabs');
  const content = el('div');
  const show = (key) => {
    rankingTab = key;
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.key === key));
    const [, , unit, note, decimals = 0] = RANKINGS.find(([k]) => k === key);
    const value = (p) => Number(RQUM.withGoldRatio(p.stats || {})[key]?.v) || 0;
    const fmt = (v) => (decimals ? v.toFixed(decimals) : RQUM.formatNumber(v));
    // Gold ratio: the two figures it is worked out from.
    const calc = (p) => (key === 'gold_ratio' && p.stats?.gold_plundered && p.stats?.gold_lost
      ? `\n${RQUM.formatExact(Number(p.stats.gold_plundered.v))} plundered ÷ ${RQUM.formatExact(Number(p.stats.gold_lost.v))} lost` : '');
    // "+12" since about 24 h ago; nothing when there is no figure that old.
    const diff = (p) => {
      const before = Number(dayBefore[p.player_id]?.[key]);
      const span = el('span', 'rqum-ranking__diff');
      if (!Number.isFinite(before) || dayBefore[p.player_id]?.[key] == null) return span;
      const d = +(value(p) - before).toFixed(decimals);
      span.textContent = d > 0 ? `+${fmt(d)}` : d < 0 ? `−${fmt(-d)}` : '±0';
      span.classList.add(d > 0 ? 'is-up' : d < 0 ? 'is-down' : 'is-flat');
      span.title = `Change over the last 24 h (was ${decimals ? before.toFixed(decimals) : RQUM.formatExact(before)})`;
      return span;
    };
    const ranked = players.filter((p) => value(p) > 0)
      .sort((a, b) => value(b) - value(a) || String(a.player_name).localeCompare(String(b.player_name)));
    if (!ranked.length) {
      content.replaceChildren(el('p', 'rqum-muted', 'Nobody yet: figures come from members playing with RQUM.'));
      return;
    }
    const name = (p) => RQUM.withClan(p.player_name || `#${p.player_id}`, p.stats?.clan?.v);
    // Podium: 2nd, 1st, 3rd side by side, the winner in the middle and highest.
    const podium = el('div', 'rqum-podium');
    for (const place of [2, 1, 3]) {
      const p = ranked[place - 1];
      const step = el('div', `rqum-podium__step rqum-podium__step--${place}`);
      if (p) {
        step.append(
          el('span', 'rqum-podium__medal', ['🥇', '🥈', '🥉'][place - 1]),
          el('span', 'rqum-podium__name', name(p)),
          el('span', 'rqum-podium__value', fmt(value(p))),
          diff(p),
        );
        step.title = `${decimals ? fmt(value(p)) : RQUM.formatExact(value(p))} ${unit}${calc(p)}\n${statOrigin(RQUM.withGoldRatio(p.stats || {})[key])}`;
      }
      step.appendChild(el('span', 'rqum-podium__block', String(place)));
      podium.appendChild(step);
    }
    const list = el('ol', 'rqum-ranking__list');
    ranked.slice(3).forEach((p, i) => {
      const row = el('li', 'rqum-ranking__row');
      row.append(el('span', 'rqum-ranking__place', `${i + 4}`), el('span', 'rqum-list__name', name(p)),
        el('span', 'rqum-ranking__value', fmt(value(p))), diff(p));
      row.title = `${decimals ? fmt(value(p)) : RQUM.formatExact(value(p))} ${unit}${calc(p)}\n${statOrigin(RQUM.withGoldRatio(p.stats || {})[key])}`;
      list.appendChild(row);
    });
    content.replaceChildren(podium, list, el('p', 'rqum-muted', `${note} +/− = change over the last 24 h.`));
  };
  for (const [key, label] of RANKINGS) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', () => show(key));
    tabs.appendChild(b);
  }
  wrap.append(tabs, content);
  show(rankingTab);
  return wrap;
};

// ---- Hit List tab ------------------------------------------------------------------
// The game's Hit List (read from the clan page by a member's extension and shared through the
// database, with the game's own figures) and the targets added in RQUM by hand, in one list.
// RQUM.hitListGame(doc) reads the clan page -> entries; RQUM.hitListView(data, opts) draws.

// The game's clan page (/clan, its Hit List tab) -> [{ id, name, level, game, added, by, tot,
// attackers, intel }].
RQUM.hitListGame = (doc) => {
  const txt = (n) => (n?.textContent || '').replace(/\s+/g, ' ').trim();
  const idOf = (a) => (String(a?.getAttribute('href') || '').match(/\/game\/player\/(\d+)/) || [])[1];
  const num = (n) => Number(String(n?.querySelector('[data-full]')?.getAttribute('data-full') || txt(n)).replace(/[^\d]/g, '')) || 0;
  const out = [];
  for (const row of doc.querySelectorAll('.hitlist-entries .hitlist-row')) {
    const link = row.querySelector('.hitlist-target-name');
    const id = idOf(link);
    if (!id) continue;
    const tot = { attacks: 0, wins: 0, gold: 0, killed: 0, ops: 0, opsWon: 0 };
    let added = '';
    let by = '';
    // "12W / 12 hits", "27.23M gold", "682 kills", "11W / 11 spy ops", then when it was added.
    row.querySelectorAll('.hitlist-stats .hitlist-stat').forEach((st) => {
      const label = txt(st.querySelector('.hitlist-stat-label')).toLowerCase();
      const v = [...st.querySelectorAll('.hitlist-stat-value')].map(num);
      if (!v.length) { added = txt(st.querySelector('.hitlist-stat-label')); by = (st.querySelector('[title]')?.getAttribute('title') || '').replace(/^by\s+/i, ''); return; }
      if (label === 'hits') { tot.wins = v[0]; tot.attacks = v[1] ?? v[0]; } else if (label === 'gold') tot.gold = v[0];
      else if (label === 'kills') tot.killed = v[0]; else if (label === 'spy ops') { tot.opsWon = v[0]; tot.ops = v[1] ?? v[0]; }
    });
    // Two tables: "Attackers who hit …" (rows with an Attacker cell) and "Spies who hit …" (Spy).
    const attackers = [...row.querySelectorAll('.hitlist-detail-table tbody tr')].filter((tr) => tr.querySelector('td[data-label="Attacker"]')).map((tr) => {
      const cell = (l) => tr.querySelector(`td[data-label="${l}"]`);
      const wl = [...(cell('W/L')?.querySelectorAll('span') || [])].map(num);
      return { id: idOf(cell('Attacker')?.querySelector('a')), name: txt(cell('Attacker')), attacks: num(cell('Attacks')), wins: wl[0] || 0, losses: wl[1] || 0,
        killed: num(cell('Kills')), gold: num(cell('Gold Stolen')), xp: num(cell('XP Gained')), fort: num(cell('Fort Dmg')), last: txt(cell('Last Hit')) };
    });
    const spies = [...row.querySelectorAll('.hitlist-detail-table tbody tr')].filter((tr) => tr.querySelector('td[data-label="Spy"]')).map((tr) => {
      const cell = (l) => tr.querySelector(`td[data-label="${l}"]`);
      const wl = [...(cell('W/L')?.querySelectorAll('span') || [])].map(num);
      return { id: idOf(cell('Spy')?.querySelector('a')), name: txt(cell('Spy')), ops: num(cell('Ops')), wins: wl[0] || 0, losses: wl[1] || 0, recon: num(cell('Recon')),
        sabotage: num(cell('Sabotage')), assassin: num(cell('Assassin.')), killed: num(cell('Kills')), fort: num(cell('Fort Dmg')), last: txt(cell('Last Op')) };
    });
    out.push({ id, name: RQUM.parsers?.playerName(link) || txt(link), level: txt(row.querySelector('.hitlist-level')), game: true, added, by, tot, attackers, spies,
      intel: row.querySelector('.hitlist-actions a[href*="/intel/"]')?.getAttribute('href') || null });
  }
  return out;
};

// data: { game: entries | null (RQUM.hitListGame), gameAt: when the game's list was read,
//         rqum: rows of rqum_hitlist, members: rows of rqum_war_clan, me: rqum_me, known: { id: player } }.
// opts: { big, external (web page), pick(id, name), profileHref(id), gameHref(path), search(query) -> rows,
//         add(id, name, note), remove(id), reload(), error(message) }.
// How fresh the clan's war statistics are, at the top of the tabs that use them: when this
// browser's copy was taken (⟳ takes it again at once), and how old each member's figures are
// (their RQUM sends them every 30 minutes while their game is open): orange past 1 h, red past 6 h.
// rows: rqum_war_clan rows (updated_at, and copy_at in the extension); reload(): the tab again.
RQUM.freshLine = (rows, reload) => {
  const box = el('div', 'rqum-fresh');
  const at = (rows || []).map((r) => r.copy_at).find(Boolean);
  const head = el('span', 'rqum-fresh__head', `🕒 Figures as of ${new Date(at || Date.now()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`);
  head.title = 'Kept in this browser and asked again at most every 15 minutes; each member\'s RQUM sends theirs every 30 minutes while their game is open';
  box.appendChild(head);
  if (reload && globalThis.chrome?.runtime?.id) {
    const again = el('button', 'rqum-card__refresh', '⟳');
    again.type = 'button';
    again.title = 'Ask the database again now';
    again.addEventListener('click', async () => {
      again.disabled = true;
      await RQUM.send('refreshAll');
      reload();
    });
    box.appendChild(again);
  }
  const ages = (rows || []).filter((r) => r.updated_at).map((r) => ({ name: r.name || `#${r.player_id}`, ms: Date.now() - Date.parse(r.updated_at), at: r.updated_at }))
    .sort((a, b) => a.ms - b.ms);
  const list = el('span', 'rqum-fresh__members');
  for (const a of ages) {
    const chip = el('span', `rqum-fresh__chip${a.ms > 6 * 3600000 ? ' is-old' : a.ms > 3600000 ? ' is-late' : ''}`, `${a.name} ${RQUM.formatAge(a.at)}`);
    chip.title = `${a.name}'s figures sent ${RQUM.formatAge(a.at)} ago (${new Date(a.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })})`;
    list.appendChild(chip);
  }
  box.appendChild(list);
  return box;
};

RQUM.hitListView = (data, opts) => {
  const members = data.members || [];
  const myName = String(data.me?.name || '').toLowerCase();
  const leader = !!data.me?.officer;
  const known = data.known || {};
  const hourOf = (iso) => new Date(iso).toISOString().slice(0, 13);
  const zero = () => ({ attacks: 0, wins: 0, gold: 0, killed: 0, ops: 0, opsWon: 0 });
  const entries = new Map((data.game || []).map((e) => [String(e.id), { ...e, id: String(e.id), attackers: [...(e.attackers || [])] }]));

  // An RQUM target: a member's hits on it since an hour, from their hourly figures.
  function since(m, id, from) {
    const out = { ...zero(), last: null };
    for (const [h, v] of Object.entries(m.stats?.attacked?.[id]?.hours || {})) {
      if (h < from) continue;
      out.attacks += v.attacks || 0; out.wins += v.wins || 0; out.gold += v.gold || 0; out.killed += v.killed || 0;
      if (v.attacks && (!out.last || h > out.last)) out.last = h;
    }
    for (const [h, v] of Object.entries(m.stats?.spies?.[id]?.hours || {})) {
      if (h < from) continue;
      out.opsWon += (v.reconWon || 0) + (v.opsWon || 0);
      out.ops += (v.reconWon || 0) + (v.opsWon || 0) + (v.reconLost || 0) + (v.opsLost || 0);
    }
    return out;
  }
  for (const t of data.rqum || []) {
    const id = String(t.target_id);
    const mine = { rqum: true, note: t.note, rqumBy: t.added_by, removable: leader || String(t.added_by || '').toLowerCase() === myName };
    const e = entries.get(id);
    // Also on the game's list: the game's figures, RQUM's note and ✕.
    if (e) { Object.assign(e, mine); continue; }
    const from = hourOf(t.added_at);
    const rows = members.map((m) => ({ m, s: since(m, id, from) })).filter((r) => r.s.attacks || r.s.ops);
    const tot = rows.reduce((a, { s }) => { for (const k of Object.keys(a)) a[k] += s[k]; return a; }, zero());
    entries.set(id, { id, name: t.target_name || `#${id}`, game: false, ...mine, added: `${RQUM.formatAge(t.added_at)} ago`, by: t.added_by, tot,
      attackers: rows.map(({ m, s }) => ({ id: String(m.player_id), name: m.name, attacks: s.attacks, wins: s.wins, losses: s.attacks - s.wins, killed: s.killed, gold: s.gold,
        ops: `${s.opsWon} / ${s.ops}`, last: s.last ? `${RQUM.formatAge(`${s.last}:00:00Z`)} ago` : '—', readAgo: RQUM.formatAge(m.updated_at) })) });
  }
  const targets = [...entries.values()].sort((a, b) => b.tot.gold - a.tot.gold);
  targets.forEach((t) => t.attackers.sort((a, b) => b.gold - a.gold || b.attacks - a.attacks));

  const wrap = el('div', `rqum-hit${opts.big ? ' rqum-hit--big' : ''}`);
  wrap.appendChild(RQUM.freshLine(data.members, opts.reload));
  const head = el('div', 'rqum-hit__head');
  const reload = el('button', 'rqum-link-btn', '🔄');
  reload.type = 'button';
  reload.title = 'Read again';
  reload.addEventListener('click', () => opts.reload());
  head.append(el('strong', '', `🎯 Hit List · ${targets.length} target${targets.length === 1 ? '' : 's'}`), reload);
  const manage = el('a', '', 'Game\'s list →');
  manage.href = opts.gameHref('/clan#hitlist');
  manage.title = 'The game\'s Hit List (its targets are added and removed there)';
  if (opts.external) { manage.target = '_blank'; manage.rel = 'noopener'; }
  head.appendChild(manage);
  wrap.appendChild(head);
  if (!data.game) wrap.appendChild(el('p', 'rqum-muted', 'The game\'s Hit List is not known yet (a member opens this tab in the game): RQUM\'s targets only.'));
  else if (data.gameAt) wrap.appendChild(el('p', 'rqum-muted rqum-hit__read', `Game's list read ${RQUM.formatAge(data.gameAt)} ago${data.gameBy ? ` by ${data.gameBy}` : ''}.`));

  // Add a target in RQUM: a name, then a player of the database.
  const add = el('form', 'rqum-hit__add');
  const input = el('input');
  input.placeholder = 'Add a target in RQUM: player name';
  input.autocomplete = 'off';
  const note = el('input', 'rqum-hit__note');
  note.placeholder = 'Note (optional)';
  note.maxLength = 200;
  const found = el('ul', 'rqum-list rqum-hit__found');
  let ticket = 0;
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const query = input.value.trim();
      const mine = ++ticket;
      found.replaceChildren();
      if (query.length < 2) return;
      const rows = await opts.search(query).catch(() => []);
      if (mine !== ticket) return;
      for (const p of (rows || []).slice(0, 8)) {
        const li = el('li', 'rqum-list__item');
        const b = el('button', 'rqum-link-btn', RQUM.withClan(p.player_name || `#${p.player_id}`, p.clan));
        b.type = 'button';
        b.addEventListener('click', async () => {
          try { await opts.add(p.player_id, p.player_name, note.value); } catch (err) { return opts.error(err.message); }
          RQUM.toast?.(`🎯 ${p.player_name} added to the Hit List`);
          opts.reload();
        });
        li.appendChild(b);
        found.appendChild(li);
      }
      if (!found.children.length) found.appendChild(el('li', 'rqum-muted', 'Nobody found in the RQUM database.'));
    }, 300);
  });
  add.addEventListener('submit', (e) => e.preventDefault());
  add.append(input, note);
  wrap.append(add, found);

  if (opts.big && targets.length) wrap.appendChild(hitOverview(targets, members));
  if (!targets.length) wrap.appendChild(el('p', 'rqum-muted', 'No target yet: add one above (or on the game\'s clan page).'));

  // Sort: the clan's figures on them, or the target's own (RQUM database); remembered.
  const statOf = (t, k) => known[t.id]?.stats?.[k]?.v;
  const levelOf = (t) => statOf(t, 'level') ?? (Number(String(t.level || '').replace(/\D/g, '')) || null);
  const HIT_SORTS = [
    ['gold', '💰 Gold stolen', (t) => t.tot.gold],
    ['attacks', '⚔️ Attacks', (t) => t.tot.attacks],
    ['wins', '🏆 Attacks won', (t) => t.tot.wins],
    ['killed', '☠️ Kills', (t) => t.tot.killed],
    ['ops', '🕵️ Spy operations', (t) => t.tot.ops],
    ['onhand', '🪙 Gold on hand', (t) => statOf(t, 'gold_on_hand')],
    ['defense', '🛡️ Defense (lowest first)', (t) => statOf(t, 'total_defense'), true],
    ['level', '⭐ Level', levelOf],
    ['name', '🔤 Name', (t) => String(t.name || '').toLowerCase(), true],
    ['order', '🎮 Game\'s order', null],
  ];
  const SORT_KEY = 'rqumHitListSort';
  let sortBy = 'gold';
  try { sortBy = localStorage.getItem(SORT_KEY) || 'gold'; } catch (_) { /* storage off */ }
  if (!HIT_SORTS.some(([k]) => k === sortBy)) sortBy = 'gold';
  const gameOrder = [...entries.keys()];
  const list = el('div', 'rqum-hit__list');
  if (targets.length > 1) {
    const bar = el('label', 'rqum-hit__sort', 'Sort by ');
    const select = el('select');
    for (const [k, label] of HIT_SORTS) {
      const o = el('option', '', label);
      o.value = k;
      select.appendChild(o);
    }
    select.value = sortBy;
    select.addEventListener('change', () => {
      sortBy = select.value;
      try { localStorage.setItem(SORT_KEY, sortBy); } catch (_) { /* storage off */ }
      drawList();
    });
    bar.appendChild(select);
    wrap.appendChild(bar);
  }
  wrap.appendChild(list);

  // Unknown values last, whatever the direction; ties: most gold stolen first.
  function sorted() {
    const [, , get, asc] = HIT_SORTS.find(([k]) => k === sortBy);
    if (!get) return [...targets].sort((x, y) => gameOrder.indexOf(x.id) - gameOrder.indexOf(y.id));
    const none = (v) => v == null || v === '';
    return [...targets].sort((x, y) => {
      const a = get(x);
      const b = get(y);
      if (none(a) || none(b)) return none(a) - none(b) || y.tot.gold - x.tot.gold;
      const d = typeof a === 'string' ? a.localeCompare(b) : a - b;
      return (asc ? d : -d) || y.tot.gold - x.tot.gold;
    });
  }

  drawList();
  function drawList() {
  list.replaceChildren();
  for (const t of sorted()) {
    const st = known[t.id]?.stats || {};
    const item = el('details', 'rqum-hit__item');
    const sum = el('summary', 'rqum-hit__sum');
    const who = el('span', 'rqum-hit__name rqum-link-btn', RQUM.withClan(t.name, st.clan?.v));
    who.title = 'RQUM card';
    who.addEventListener('click', (e) => { e.preventDefault(); opts.pick(t.id, t.name); });
    const src = el('span', 'rqum-hit__src', t.game && t.rqum ? '🎮+RQUM' : t.game ? '🎮' : 'RQUM');
    src.title = t.game ? 'On the game\'s Hit List (its figures)' : 'Added in RQUM (the clan\'s hits since then, from the members\' RQUM)';
    const level = t.level || (st.level?.v ? `Lvl ${st.level.v}` : '');
    const meta = el('span', 'rqum-muted rqum-hit__meta', [level, t.added].filter(Boolean).join(' · '));
    meta.title = [t.by ? `Added by ${t.by}` : '', t.rqumBy && t.rqumBy !== t.by ? `in RQUM by ${t.rqumBy}` : ''].filter(Boolean).join(', ');
    const acts = el('span', 'rqum-hit__acts');
    const profile = el('a', 'rqum-btn rqum-btn--inline', 'Profile');
    profile.href = opts.profileHref(t.id);
    acts.appendChild(profile);
    if (t.intel) {
      const a = el('a', 'rqum-btn rqum-btn--inline', 'Intel');
      a.href = opts.gameHref(new URL(t.intel, 'https://x').pathname);
      acts.appendChild(a);
    }
    // On the web page the game opens in another tab.
    if (opts.external) acts.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
    if (t.removable) {
      const rm = el('button', 'rqum-btn rqum-btn--inline', '✕');
      rm.type = 'button';
      rm.title = t.game ? 'Remove from RQUM\'s list (the game\'s list is changed on the clan page)' : 'Remove from the Hit List';
      rm.addEventListener('click', async (e) => {
        e.preventDefault();
        if (!confirm(`Remove ${t.name} from RQUM's Hit List?`)) return;
        try { await opts.remove(t.id); } catch (err) { return opts.error(err.message); }
        opts.reload();
      });
      acts.appendChild(rm);
    }
    const chips = el('span', 'rqum-hit__stats');
    for (const [text, title] of [
      [`⚔️ ${t.tot.wins}W / ${t.tot.attacks}`, 'Clan attacks won / total'],
      [`💰 ${RQUM.formatNumber(t.tot.gold)}`, `Gold stolen by the clan: ${RQUM.formatExact(t.tot.gold)}`],
      [`☠️ ${RQUM.formatNumber(t.tot.killed)}`, 'Units killed by the clan'],
      [`🕵️ ${t.tot.opsWon}W / ${t.tot.ops}`, 'Clan spy operations won / total'],
    ]) {
      const c = el('span', 'rqum-hit__chip', text);
      c.title = title;
      chips.appendChild(c);
    }
    sum.append(who, src, meta, acts, chips);
    if (t.note) sum.appendChild(el('span', 'rqum-hit__notetext', `📝 ${t.note}`));
    item.appendChild(sum);
    const tables = [];
    if (t.attackers.length) {
      const cols = t.game
        ? [['Attacker'], ['Attacks', 'attacks'], ['W/L'], ['Kills', 'killed'], ['Gold', 'gold'], ['XP', 'xp'], ['Fort', 'fort'], ['Last hit', 'last']]
        : [['Attacker'], ['Attacks', 'attacks'], ['W/L'], ['Kills', 'killed'], ['Gold', 'gold'], ['Spy ops', 'ops'], ['Last hit', 'last']];
      const table = el('table', 'rqum-hit__table');
      const tr0 = el('tr');
      cols.forEach(([h]) => tr0.appendChild(el('th', '', h)));
      table.appendChild(el('thead')).appendChild(tr0);
      const tb = table.appendChild(el('tbody'));
      for (const a of t.attackers) {
        const tr = el('tr');
        for (const [h, k] of cols) {
          const td = el('td');
          if (h === 'Attacker') {
            const b = el('button', 'rqum-link-btn', a.name || '?');
            b.type = 'button';
            if (a.readAgo) b.title = `Their figures read ${a.readAgo} ago`;
            if (a.id) b.addEventListener('click', () => opts.pick(a.id, a.name));
            td.appendChild(b);
          } else if (h === 'W/L') td.textContent = `${a.wins} / ${a.losses}`;
          else {
            const v = a[k];
            td.textContent = typeof v === 'number' ? RQUM.formatNumber(v) : v ?? '';
            if (typeof v === 'number' && v >= 1e4) td.title = RQUM.formatExact(v);
          }
          tr.appendChild(td);
        }
        tb.appendChild(tr);
      }
      tables.push(['Attackers', table]);
    }
    // The game's "Spies who hit …".
    if (t.spies?.length) {
      const cols = [['Spy'], ['Ops', 'ops'], ['W/L'], ['Recon', 'recon'], ['Sabotage', 'sabotage'], ['Assassin.', 'assassin'], ['Kills', 'killed'], ['Fort', 'fort'], ['Last op', 'last']];
      const table = el('table', 'rqum-hit__table');
      const tr0 = el('tr');
      cols.forEach(([h]) => tr0.appendChild(el('th', '', h)));
      table.appendChild(el('thead')).appendChild(tr0);
      const tb = table.appendChild(el('tbody'));
      for (const a of t.spies) {
        const tr = el('tr');
        for (const [h, k] of cols) {
          const td = el('td');
          if (h === 'Spy') {
            const b = el('button', 'rqum-link-btn', a.name || '?');
            b.type = 'button';
            if (a.id) b.addEventListener('click', () => opts.pick(a.id, a.name));
            td.appendChild(b);
          } else if (h === 'W/L') td.textContent = `${a.wins} / ${a.losses}`;
          else td.textContent = typeof a[k] === 'number' ? RQUM.formatNumber(a[k]) : a[k] ?? '';
          tr.appendChild(td);
        }
        tb.appendChild(tr);
      }
      tables.push(['Spies', table]);
    }
    for (const [title, table] of tables) {
      const scroll = el('div', 'rqum-hit__scroll');
      if (tables.length > 1) scroll.appendChild(el('div', 'rqum-hit__chart-title', title));
      scroll.appendChild(table);
      item.appendChild(scroll);
    }
    if (!tables.length) item.appendChild(el('p', 'rqum-muted rqum-hit__none', 'No hit by the clan yet.'));
    list.appendChild(item);
  }
  }
  wrap.appendChild(el('p', 'rqum-muted', 'RQUM targets: hits counted from each member\'s Battle Logs and spy logs read by their RQUM (Stats tab), to the hour, since the target was added.'));
  return wrap;
};

// Big window: totals, the clan's gold from the targets over 30 days, best targets and hitters.
function hitOverview(all, members) {
  const zero = () => ({ attacks: 0, wins: 0, gold: 0, killed: 0, ops: 0, opsWon: 0 });
  const box = el('div', 'rqum-hit__overview');
  const tot = all.reduce((a, t) => { for (const k of Object.keys(a)) a[k] += t.tot[k]; return a; }, zero());
  const tiles = el('div', 'rqum-hit__tiles');
  for (const [label, value, title] of [
    ['Targets', String(all.length), `${all.filter((t) => t.game).length} from the game, ${all.filter((t) => !t.game).length} added in RQUM`],
    ['Attacks', `${tot.wins}W / ${tot.attacks}`, 'Clan attacks on the targets, won / total'],
    ['Gold stolen', RQUM.formatNumber(tot.gold), RQUM.formatExact(tot.gold)],
    ['Kills', RQUM.formatNumber(tot.killed), 'Units killed on the targets'],
    ['Spy ops', `${tot.opsWon}W / ${tot.ops}`, 'Spy operations on the targets, won / total'],
    ['Win rate', tot.attacks ? `${Math.round((tot.wins / tot.attacks) * 100)}%` : '—', 'Attacks won ÷ attacks'],
  ]) {
    const tile = el('div', 'rqum-hit__tile');
    tile.title = title;
    tile.append(el('span', 'rqum-hit__tile-label', label), el('strong', '', value));
    tiles.appendChild(tile);
  }
  box.appendChild(tiles);
  // The chart and the two rankings over a period: Day (24 h), Week, Month (30 days) or the
  // Season, from the members' hourly figures (members with RQUM); remembered.
  const PERIODS = [['day', 'Day', 'last 24 hours', () => 1], ['week', 'Week', 'last 7 days', () => 7],
    ['month', 'Month', 'last 30 days', () => 30], ['season', 'Season', 'this season', daysSinceSeason]];
  const PERIOD_KEY = 'rqumHitListPeriod';
  let period = 'month';
  try { period = localStorage.getItem(PERIOD_KEY) || 'month'; } catch (_) { /* storage off */ }
  if (!PERIODS.some(([k]) => k === period)) period = 'month';
  const tabs = el('div', 'rqum-hit__periods');
  const view = el('div');
  for (const [k, label, , days] of PERIODS) {
    const b = el('button', 'rqum-hit__period', label);
    b.type = 'button';
    b.dataset.p = k;
    b.title = k === 'season' ? `Since ${SEASON_START.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : `Last ${Math.round(days())} day${days() > 1 ? 's' : ''}`;
    b.addEventListener('click', () => {
      period = k;
      try { localStorage.setItem(PERIOD_KEY, k); } catch (_) { /* storage off */ }
      drawPeriod();
    });
    tabs.appendChild(b);
  }
  // Where the figures come from, for everyone reading the window.
  const about = el('details', 'rqum-hit__about');
  about.appendChild(el('summary', '', 'ℹ️ Where do these figures come from?'));
  for (const line of [
    "🎮 Game targets: the list's figures (attacks, gold, kills, spy ops) are the game's own Hit List, counted since the target was added to it, by every clan member (RQUM or not).",
    "RQUM targets (added in RQUM only): counted from the Battle Logs and spy logs of the members who play with RQUM, since the target was added.",
    "🎯 Most gold given: each target's gold as shown in its line (the period buttons do not change it: the game gives no history).",
    "🏆 Best hitters: the attackers tables of the targets added up. The game counts each attacker's gold over all time, so it can be higher than the targets' totals.",
    "💰 The chart and its Day / Week / Month / Season: the only figures over time, read from the Battle Logs of the members with RQUM (members without RQUM are missing).",
  ]) about.appendChild(el('p', '', line));
  box.append(tabs, view, about);
  const ids = new Set(all.map((t) => t.id));
  const nameOf = Object.fromEntries(all.map((t) => [t.id, t.name]));
  function drawPeriod() {
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b.dataset.p === period));
    const [, , label, days] = PERIODS.find(([k]) => k === period);
    const fromHour = new Date(Date.now() - days() * 86400000).toISOString().slice(0, 13);
    const perHour = {};
    for (const m of members) {
      for (const [pid, p] of Object.entries(m.stats?.attacked || {})) {
        if (!ids.has(pid)) continue;
        for (const [h, v] of Object.entries(p.hours || {})) {
          if (h < fromHour || !v.gold) continue;
          perHour[h] = (perHour[h] || 0) + v.gold;
        }
      }
    }
    let run = 0;
    const series = Object.keys(perHour).sort().map((h) => ({ hour: `${h}:00:00Z`, v: (run += perHour[h]) }));
    const chart = el('div', 'rqum-hit__chart');
    chart.append(el('div', 'rqum-hit__chart-title', `💰 Gold taken from the targets, ${label} (added up, members with RQUM)`), RQUM.historyChart(series));
    const top = (o, name) => Object.entries(o).map(([k, v]) => ({ name: name(k), v })).filter((r) => r.v).sort((a, b) => b.v - a.v).slice(0, 10);
    // The rankings: the same figures as the list (the game's for its targets, since added; RQUM's
    // for RQUM-only targets), whatever the period (the game gives no history).
    const given = {};
    const hitters = {};
    for (const t of all) {
      given[t.id] = t.tot.gold;
      for (const a of t.attackers) { const who = RQUM.cleanName(a.name) || '?'; hitters[who] = (hitters[who] || 0) + (a.gold || 0); }
    }
    const two = el('div', 'rqum-hit__two');
    two.append(
      bars('🎯 Most gold given (top 10 targets, since added)', top(given, (id) => nameOf[id] || `#${id}`)),
      bars('🏆 Best hitters (gold on the targets, as in the list)', top(hitters, (n) => n)),
    );
    view.replaceChildren(chart, two);
  }
  // Bars: the targets that gave the most gold, the members who took the most.
  const bars = (title, rows) => {
    const b = el('div', 'rqum-hit__bars');
    b.appendChild(el('div', 'rqum-hit__chart-title', title));
    const max = Math.max(1, ...rows.map((r) => r.v));
    for (const r of rows) {
      const line = el('div', 'rqum-hit__bar');
      const track = el('span', 'rqum-hit__bar-track');
      const fill = el('span', 'rqum-hit__bar-fill');
      fill.style.width = `${Math.max(2, (r.v / max) * 100)}%`;
      track.appendChild(fill);
      line.title = `${r.name}: ${RQUM.formatExact(r.v)}`;
      line.append(el('span', 'rqum-hit__bar-name', r.name), track, el('span', 'rqum-hit__bar-v', RQUM.formatNumber(r.v)));
      b.appendChild(line);
    }
    if (!rows.length) b.appendChild(el('p', 'rqum-muted', 'Nothing yet.'));
    return b;
  };
  drawPeriod();
  return box;
}

// ---- 24h tab: the last 24 hours or today (since midnight) --------------------------------
// From the members' war statistics (rqum_war_clan: each member's Battle Logs and spy logs read
// by their RQUM, by the hour): gold plundered / lost, units killed / lost in battle, units
// assassinated (by me / on me), fort damage dealt / taken. One member or the whole clan; TGO only.
// data: { members: rows of rqum_war_clan, tgo: Set of TGO player ids, me: my name }.
const DAILY_METRICS = [
  ['plundered', '💰 Gold plundered', '#facc15', 'Gold looted in attacks'],
  ['goldLost', '🩸 Gold lost', '#ef4444', 'Gold looted by the attacks on us'],
  ['killed', '☠️ Units killed', '#22c55e', 'Enemy units killed in battle (attacking and defending)'],
  ['lost', '💀 Units lost', '#ef4444', 'Our units lost in battle (attacking and defending)'],
  ['assassinated', '🗡️ Units assassinated', '#a855f7', 'Enemy units killed by our assassinations'],
  ['assassinatedMe', '🩻 Units assassinated on {us}', '#ef4444', 'Our units killed by enemy assassinations (anonymous: never "TGO only")'],
  ['sabotages', '💥 Sabotages done', '#f59e0b', 'Our successful sabotages'],
  ['sabotagedMe', '🔥 Sabotages on {us}', '#ef4444', 'Enemy sabotages that got through (anonymous: never "TGO only")'],
  ['fortDealt', '🏰 Fort damage dealt', '#22c55e', 'Damage to the forts we attacked (from the battle reports)'],
  ['fortTaken', '🧱 Fort damage taken', '#ef4444', 'Damage to our forts (from the battle reports)'],
];
const DAILY_KEY = 'rqumDailyView';
RQUM.dailyView = (data, opts = {}) => {
  let state = { range: '24h', who: '', tgo: false, metric: 'plundered' };
  try { state = { ...state, ...JSON.parse(localStorage.getItem(DAILY_KEY) || '{}') }; } catch (_) { /* storage off */ }
  const members = [...(data.members || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  if (state.who && !members.some((m) => String(m.player_id) === state.who)) state.who = '';
  const wrap = el('div', 'rqum-daily');
  wrap.appendChild(RQUM.freshLine(data.members, opts.reload));
  const bar = el('div', 'rqum-daily__bar');
  const range = el('div', 'rqum-hit__periods');
  for (const [k, label, title] of [['24h', 'Last 24h', 'The last 24 hours, hour by hour'], ['today', 'Today', 'Since midnight (your time)']]) {
    const b = el('button', 'rqum-hit__period', label);
    b.type = 'button';
    b.dataset.r = k;
    b.title = title;
    b.addEventListener('click', () => { state.range = k; draw(); });
    range.appendChild(b);
  }
  const who = el('select', 'rqum-daily__who');
  who.appendChild(new Option('👥 Whole clan', ''));
  for (const m of members) who.appendChild(new Option(m.name || `#${m.player_id}`, String(m.player_id)));
  who.addEventListener('change', () => { state.who = who.value; draw(); });
  const tgo = el('label', 'rqum-daily__tgo');
  const tgoBox = el('input');
  tgoBox.type = 'checkbox';
  tgoBox.addEventListener('change', () => { state.tgo = tgoBox.checked; draw(); });
  tgo.append(tgoBox, ' TGO only');
  tgo.title = 'Only the battles and spy operations with TGO players';
  bar.append(range, who, tgo);
  const view = el('div');
  wrap.append(bar, view);
  wrap.appendChild(el('p', 'rqum-muted rqum-daily__note', 'From each member\'s Battle Logs and spy logs, read by their RQUM (every 30 min while the game is open), to the hour: members without RQUM are missing. Fort damage and the units assassinated on us are counted from RQUM 1.1.5 on; the latter are anonymous in the game, so never "TGO only".'));

  function draw() {
    try { localStorage.setItem(DAILY_KEY, JSON.stringify(state)); } catch (_) { /* storage off */ }
    range.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b.dataset.r === state.range));
    who.value = state.who;
    tgoBox.checked = state.tgo;
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const from = (state.range === 'today' ? midnight : new Date(Date.now() - 24 * 3600000)).toISOString().slice(0, 13);
    const ok = (pid) => !state.tgo || data.tgo?.has(String(pid));
    const chosen = state.who ? members.filter((m) => String(m.player_id) === state.who) : members;
    const totals = Object.fromEntries(DAILY_METRICS.map(([k]) => [k, 0]));
    const perHour = {}; // metric -> hour -> value
    const perMember = {}; // metric -> member name -> value
    const put = (k, h, v, m) => {
      if (!v) return;
      totals[k] += v;
      ((perHour[k] ??= {})[h] = (perHour[k][h] || 0) + v);
      const name = m.name || `#${m.player_id}`;
      ((perMember[k] ??= {})[name] = (perMember[k][name] || 0) + v);
    };
    for (const m of chosen) {
      for (const [pid, p] of Object.entries(m.stats?.attacked || {})) {
        if (!ok(pid)) continue;
        for (const [h, v] of Object.entries(p.hours || {})) {
          if (h < from) continue;
          put('plundered', h, v.gold, m); put('killed', h, v.killed, m); put('lost', h, v.lost, m);
          put('assassinated', h, v.assassinated, m); put('sabotages', h, v.sabotages, m); put('fortDealt', h, v.fort, m);
        }
      }
      // Their attacks on us: "killed" = our units they killed, "lost" = theirs we killed.
      for (const [pid, p] of Object.entries(m.stats?.attackers || {})) {
        if (!ok(pid)) continue;
        for (const [h, v] of Object.entries(p.hours || {})) {
          if (h < from) continue;
          put('goldLost', h, v.gold, m); put('lost', h, v.killed, m); put('killed', h, v.lost, m); put('fortTaken', h, v.fort, m);
        }
      }
      if (!state.tgo) {
        for (const [h, v] of Object.entries(m.stats?.anonIn?.hours || {})) {
          if (h >= from) { put('assassinatedMe', h, v.assassinated, m); put('sabotagedMe', h, v.sabotages, m); }
        }
      }
    }
    // "on us" for the whole clan, "on me" for my own figures, "on Krijkes" for another member.
    const mine = chosen.length === 1 && String(chosen[0].name || '').toLowerCase() === String(data.me || '').toLowerCase();
    const named = (s) => s.replace('{us}', !state.who ? 'us' : mine ? 'me' : (chosen[0]?.name || 'them'));
    const tiles = el('div', 'rqum-hit__tiles');
    for (const [k, rawTileLabel, color, title] of DAILY_METRICS) {
      const label = named(rawTileLabel);
      const t = el('button', `rqum-hit__tile rqum-daily__tile${k === state.metric ? ' is-on' : ''}`);
      t.type = 'button';
      t.title = `${title}: ${RQUM.formatExact(totals[k])}`;
      const v = el('strong', '', state.tgo && (k === 'assassinatedMe' || k === 'sabotagedMe') ? '?' : RQUM.formatNumber(totals[k]));
      v.style.color = color;
      t.append(el('span', 'rqum-hit__tile-label', label), v);
      t.addEventListener('click', () => { state.metric = k; draw(); });
      tiles.appendChild(t);
    }
    const [, rawLabel] = DAILY_METRICS.find(([k]) => k === state.metric);
    const label = named(rawLabel);
    // The chosen figure hour by hour, added up from the start of the range.
    const hours = [];
    for (let t = new Date(`${from}:00:00Z`).getTime(); t <= Date.now(); t += 3600000) hours.push(new Date(t).toISOString().slice(0, 13));
    let run = 0;
    const series = hours.map((h) => ({ hour: `${h}:00:00Z`, v: (run += perHour[state.metric]?.[h] || 0) }));
    const chart = el('div', 'rqum-hit__chart');
    chart.append(el('div', 'rqum-hit__chart-title', `${label}, added up hour by hour`), RQUM.historyChart(series));
    const parts = [tiles, chart];
    // Whole clan: who made it.
    if (!state.who) {
      const rows = Object.entries(perMember[state.metric] || {}).map(([name, v]) => ({ name, v })).sort((a, b) => b.v - a.v);
      const bars = el('div', 'rqum-hit__bars');
      bars.appendChild(el('div', 'rqum-hit__chart-title', `${label}, by member`));
      const max = Math.max(1, ...rows.map((r) => r.v));
      for (const r of rows) {
        const line = el('div', 'rqum-hit__bar');
        const track = el('span', 'rqum-hit__bar-track');
        const fill = el('span', 'rqum-hit__bar-fill');
        fill.style.width = `${Math.max(2, (r.v / max) * 100)}%`;
        track.appendChild(fill);
        line.title = `${r.name}: ${RQUM.formatExact(r.v)}`;
        line.append(el('span', 'rqum-hit__bar-name', r.name), track, el('span', 'rqum-hit__bar-v', RQUM.formatNumber(r.v)));
        bars.appendChild(line);
      }
      if (!rows.length) bars.appendChild(el('p', 'rqum-muted', 'Nothing in this period.'));
      parts.push(bars);
    } else {
      const m = chosen[0];
      if (m?.updated_at) parts.push(el('p', 'rqum-muted rqum-daily__note', `${m.name}'s logs read ${RQUM.formatAge(m.updated_at)} ago.`));
    }
    view.replaceChildren(...parts);
  }
  draw();
  return wrap;
};

// ---- Mass tab: which TGO player a group attack would hurt most --------------------------------
// For each TGO player known to RQUM: the RQUM members in range (10 levels either way), those whose
// offense beats their defense (ratio), those whose spy offense beats their spy defense
// (assassinate, sabotage: once a day each), and the units a mass would kill: every member in
// range making their 5 attacks (10 turns) and one assassination, by the game's own formulas,
// capped at 5 % of their army and 1,269 units a day (all attackers and assassinations together).
// The game's formulas (its in-game assistant, Nov 2026):
//   attacker wins: losses = pool × 0.01 × dominance × turn bonus × protection ÷ 3.17,
//     dominance = 1 + 4 (r − 1) ÷ (r + 3), r = offense ÷ defense, turn bonus = 1 + 0.01 (turns − 1),
//     protection 0.05 (fort full), 0.10 (half), 0.25 (fort at 0);
//   attacker loses, closeness above 0.6: 0.003 × (closeness − 0.6) ÷ 0.4 × turn bonus × protection;
//   assassination: 6 to 11 units (a big spy academy: a % of the category, up to 100), × 80 %.
// pool: the target's army (defense, workers, offense, spies; not the untrained citizens).
const MASS_TURNS = 10;
const MASS_ATTACKS = 5;
const MASS_ASSASSIN = 8.5 * 0.8; // average of 6–11 units, at the base 80 % intensity
// The game's tables (its in-game assistant, Nov 2026): a sabotage with a Siege Workshop hits the
// fort for at least this share of its maximum HP; an assassination with a Spy Academy kills at
// least this share of the chosen category (level 1: none).
const MASS_SABO_PCT = [0, 0.10, 0.11, 0.13, 0.14, 0.16, 0.18, 0.21, 0.24, 0.27, 0.30];
const MASS_ACADEMY_PCT = [0, 0, 0.0004, 0.0007, 0.0011, 0.0015, 0.0015, 0.0015, 0.0015, 0.0015, 0.0015];
const MASS_INTENSITY = 0.8; // 80 %, + the member's Dexterity − the target's Vigilance (not known: 0)
const MASS_DAY_CAP = 1269;
const MASS_SABO = (400 + 750) / 2; // a sabotage's fort damage without a siege workshop
function massProtection(fortPct) {
  if (typeof fortPct !== 'number') return 0.05;
  const f = Math.max(0, Math.min(100, fortPct)) / 100;
  // Between the game's three points (full 0.05, half 0.10, empty 0.25), in straight lines.
  return f >= 0.5 ? 0.10 - (f - 0.5) * 0.10 : 0.25 - f * 0.30;
}
function massLossShare(off, def, protection) {
  const turnBonus = 1 + 0.01 * (MASS_TURNS - 1);
  if (off > def) {
    const r = off / def;
    const dominance = 1 + (4 * (r - 1)) / (r + 3);
    return (0.01 * dominance * turnBonus * protection) / 3.17;
  }
  const closeness = off / def;
  return closeness > 0.6 ? 0.003 * ((closeness - 0.6) / 0.4) * turnBonus * protection : 0;
}
// The units each won attack killed once their cap was reached, as seen in our past mass reports on
// them (📜 Masses): their last won hits (3 or more) all killing the same few (30 at most), far fewer
// than before (the game's minimum, about 1 per unit row). 0: never seen.
function massAfterCapSeen(masses, tid) {
  let seen = 0;
  for (const m of Array.isArray(masses) ? masses : []) {
    if (String(m.target_id) !== String(tid) || !Array.isArray(m.report?.hits)) continue;
    const won = m.report.hits.filter((h) => h.won).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map((h) => Number(h.killed) || 0);
    if (won.length < 4) continue;
    const last = won[won.length - 1];
    let tail = 0;
    while (tail < won.length && won[won.length - 1 - tail] === last) tail += 1;
    if (tail >= 3 && last > 0 && last <= 30 && won.slice(0, won.length - tail).some((k) => k > last * 1.5)) seen = Math.max(seen, last);
  }
  return seen;
}
// data: { targets: TGO rows and the players added to them (rqum_mass_targets), members: RQUM rows (rqum_alliance) }; opts.pick(id, name).
// A mass's hits: was their daily cap reached? The game's kills collapse once it is: a won hit
// killing under 40 % of the best of the 3 won hits before it (20 or more), and every won hit
// after it as low. -> { at, who, bonus: the units killed from that hit on } or null.
// Same rule as the database's Discord report (rqum_private.mass_embed): keep both in step.
RQUM.massCapReached = (hits) => {
  const won = (Array.isArray(hits) ? hits : []).filter((h) => h.won === true || h.won === 'true')
    .map((h) => ({ at: h.at, who: h.who, k: Number(h.killed) || 0 })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (let i = 1; i < won.length; i++) {
    const best = Math.max(...won.slice(Math.max(0, i - 3), i).map((h) => h.k));
    if (best < 20 || won[i].k >= 0.4 * best) continue;
    const rest = won.slice(i);
    if (rest.every((h) => h.k < 0.4 * best)) return { at: won[i].at, who: won[i].who, bonus: rest.reduce((sum, h) => sum + h.k, 0) };
  }
  return null;
};

// The answers to a scheduled mass's ✅ / ❌ / ❔ buttons on Discord (rqum_masses.rsvp: [{ name,
// answer, member }]) in one line, with the members of its plan who have not answered (⏳).
// "" for a mass not scheduled.
const massRsvpKey = (s) => String(s || '').replace(/^[^\p{L}\p{N}]+/u, '').trim().toLowerCase();
function massRsvpText(m) {
  if (!m?.scheduled || m.ended) return '';
  const answers = Array.isArray(m.rsvp) ? m.rsvp : [];
  const said = new Set(answers.map((a) => massRsvpKey(a.name)));
  const waiting = (Array.isArray(m.plan?.members) ? m.plan.members : []).filter((n) => !said.has(massRsvpKey(n)));
  const of = (k) => answers.filter((a) => a.answer === k).map((a) => a.name);
  const parts = [['✅', of('yes')], ['❌', of('no')], ['❔', of('maybe')], ['⏳', waiting]].filter(([, l]) => l.length).map(([e, l]) => `${e} ${l.join(', ')}`);
  return `🗳️ ${parts.join(' · ') || 'No answer yet'}`;
}
// "in 3h 25m" / "in 2d 4h" / "now" (a mass's time).
RQUM.massLeft = (iso) => {
  const mins = Math.round((Date.parse(iso) - Date.now()) / 60000);
  if (mins <= 0) return 'now';
  return `in ${mins >= 1440 ? `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`
    : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`}`;
};

// 📅 A scheduled mass whose plan has me (rqum_mass_mine): its popup, in the extension
// (mass-ask.js: asked until answered, and the Dashboard's button) and on the web page.
// m.mine: my answer so far ('yes' | 'no' | 'maybe' | null; shown, and changeable).
// answer('yes' | 'no' | 'maybe') -> { ok, error }; the same answers as the buttons under its
// Discord messages, which are redrawn with it. later(): its last button (laterLabel, "Later").
RQUM.massAskForm = (m, { answer, later, onDone, laterLabel } = {}) => {
  const box = el('div', 'rqum-ffa-ask__box rqum-mass-ask');
  const at = new Date(m.started_at);
  const left = RQUM.massLeft(m.started_at);
  const name = m.target_name || `#${m.target_id}`;
  box.appendChild(el('h3', '', `📅 RQUM: a mass is scheduled on ${name}`));
  const facts = el('ul', 'rqum-mass-ask__facts');
  const when = el('li');
  when.append('🕐 ', el('b', '', at.toLocaleString([], { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })),
    ` (your time) · ${left}`);
  const target = el('li');
  const link = el('a', '', name);
  link.href = `https://darkthronegame.com/game/player/${m.target_id}`;
  link.target = '_blank';
  target.append('🎯 ', link);
  facts.append(when, target);
  const members = Array.isArray(m.plan?.members) ? m.plan.members : [];
  if (members.length) facts.appendChild(el('li', '', `👥 ${members.join(', ')}`));
  if (typeof m.plan?.total === 'number') {
    const cap = Number(m.plan.cap) || 0;
    facts.appendChild(el('li', '', `💀 Expected: ~${Math.round(m.plan.total).toLocaleString('en-US')} units killed${cap ? ` · cap ${Math.round(cap).toLocaleString('en-US')}` : ''}`));
  }
  if (m.started_by) facts.appendChild(el('li', 'rqum-muted', `Scheduled by ${m.started_by}`));
  box.appendChild(facts);
  box.appendChild(el('p', 'rqum-muted', 'Keep your 5 attacks, your assassination and your sabotage on them until then, and get your turns ready (10 per attack).'));
  const said = massRsvpText({ scheduled: true, ended: false, rsvp: m.rsvp, plan: m.plan });
  if (said) box.appendChild(el('p', 'rqum-mass-ask__said', said));
  const LABELS = { yes: '✅ Present', no: '❌ Absent', maybe: '❔ Not sure' };
  box.appendChild(el('p', '', m.mine ? `Your answer: ${LABELS[m.mine]} (click another to change it).` : 'Will you be there?'));
  const row = el('div', 'rqum-mass-ask__buttons');
  const msg = el('p', 'rqum-muted');
  const buttons = [['yes', '✅ Present'], ['no', '❌ Absent'], ['maybe', '❔ Not sure']].map(([k, label]) => {
    const b = el('button', `rqum-btn rqum-mass-ask__${k}${m.mine === k ? ' is-picked' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', async () => {
      buttons.forEach((x) => { x.disabled = true; });
      msg.textContent = 'Saving…';
      const res = await answer(k).catch((err) => ({ ok: false, error: err.message }));
      if (res?.ok) { onDone?.(k); return; }
      buttons.forEach((x) => { x.disabled = false; });
      msg.textContent = `Not saved: ${res?.error || 'try again'}`;
    });
    return b;
  });
  const wait = el('button', 'rqum-btn rqum-btn--ghost', laterLabel || 'Later');
  wait.type = 'button';
  wait.addEventListener('click', () => later?.());
  row.append(...buttons, wait);
  box.append(row, msg, el('p', 'rqum-muted', 'Your answer also shows under the mass\'s messages on Discord (their ✅ / ❌ / ❔ buttons change it).'));
  return box;
};

const MASS_RSVP_TITLE = 'Answers to the ✅ / ❌ / ❔ buttons under the mass\'s Discord messages (⏳: in its plan, no answer yet). Those who answered ❌ are unticked once in the target\'s table: tick them again to count them.';

RQUM.massView = (data, opts = {}) => {
  const num = (st, k) => (typeof st?.[k]?.v === 'number' ? st[k].v : null);
  // A figure, or its floor when newer and above it ("> X" after a failed attack / spy operation).
  const fig = (st, k) => {
    const fl = RQUM.floorOf?.(st, k);
    return fl ? { v: fl.v, floor: true } : num(st, k) != null ? { v: num(st, k), floor: false } : null;
  };
  const allMembers = (data.members || []).map((m) => ({ id: String(m.player_id), name: m.player_name, level: num(m.stats, 'level'), off: num(m.stats, 'total_offense'), spy: num(m.stats, 'spy_offense'), siege: num(m.stats, 'siege_bonus') || 0, workshop: num(m.stats, 'siege_workshop') || 0, academy: num(m.stats, 'spy_academy') || 0, turns: num(m.stats, 'turns'), war: null }));
  // Each member's war statistics (rqum_war_clan): what they already did to a target in 24 h.
  const warOf = new Map((data.war || []).map((w) => [String(w.player_id), w.stats || {}]));
  allMembers.forEach((m) => { m.war = warOf.get(m.id) || null; });
  const from24 = new Date(Date.now() - 24 * 3600000).toISOString().slice(0, 13);
  const dayOf = (m, tid) => {
    const out = { attacks: 0, killed: 0, assassinations: 0, assassinated: 0, sabotages: 0 };
    for (const [h, v] of Object.entries(m.war?.attacked?.[tid]?.hours || {})) {
      if (h < from24) continue;
      for (const k of Object.keys(out)) out[k] += v[k] || 0;
    }
    return out;
  };

  // Who takes part in each target's mass: every member in range by default; a box per member in
  // the target's table leaves them out of that target's figures and orders (remembered in this
  // browser, per target: { targetId: [memberIds] }).
  const OUT_KEY = 'rqumMassOutBy';
  let outBy = {};
  try { outBy = JSON.parse(localStorage.getItem(OUT_KEY) || '{}') || {}; } catch (_) { /* none */ }
  const isOut = (tid, mid) => (outBy[tid] || []).includes(mid);
  // Never in the mass simulations (the leaders' call): left out of every target's figures and orders,
  // their boxes locked. What they already did on a target still counts in its day.
  const MASS_NEVER = new Set(['mungus', 'ctrlaltdefeat']);
  const neverIn = (m) => MASS_NEVER.has(nameKey(m.name));
  const setOut = (tid, ids) => {
    if (ids.length) outBy[tid] = ids; else delete outBy[tid];
    try { localStorage.setItem(OUT_KEY, JSON.stringify(outBy)); } catch (_) { /* not kept */ }
    draw();
  };
  // A ❌ to a scheduled mass on Discord (rqum_masses.rsvp): that member unticked for its target,
  // once per answer (ticked again here, they stay in). The answers seen: "massId|name", in this browser.
  const RSVP_SEEN_KEY = 'rqumMassRsvpSeen';
  let rsvpSeen = [];
  try { rsvpSeen = JSON.parse(localStorage.getItem(RSVP_SEEN_KEY) || '[]') || []; } catch (_) { /* none */ }
  const rsvpNew = [];
  for (const m of data.masses || []) {
    if (m.ended || !Array.isArray(m.rsvp)) continue;
    const tid = String(m.target_id);
    for (const a of m.rsvp) {
      const seen = `${m.id}|${massRsvpKey(a.name)}`;
      if (a.answer !== 'no' || rsvpSeen.includes(seen)) continue;
      const member = allMembers.find((x) => massRsvpKey(x.name) === massRsvpKey(a.name));
      if (!member) continue;
      rsvpNew.push(seen);
      outBy[tid] = [...new Set([...(outBy[tid] || []), member.id])];
    }
  }
  if (rsvpNew.length) {
    try {
      localStorage.setItem(RSVP_SEEN_KEY, JSON.stringify([...rsvpSeen, ...rsvpNew].slice(-300)));
      localStorage.setItem(OUT_KEY, JSON.stringify(outBy));
    } catch (_) { /* not kept */ }
  }
  // What each member in a target's mass does: everything (default) or the spy ops only ('spy':
  // sabotage, assassination). Remembered in this browser: { targetId: { memberId: 'spy' } }.
  const ROLE_KEY = 'rqumMassRoleBy';
  let roleBy = {};
  try { roleBy = JSON.parse(localStorage.getItem(ROLE_KEY) || '{}') || {}; } catch (_) { /* none */ }
  const roleOf = (tid, mid) => (roleBy[tid]?.[mid] === 'spy' ? 'spy' : '');
  // "📅 Schedule mass" (leaders and the admin): the forms open (kept while the tab redraws, as when
  // a member is ticked) with their day and time.
  const schedOpen = new Map();
  const scheduleForm = (r, tid) => {
    const st = schedOpen.get(tid);
    const pad = (n) => String(n).padStart(2, '0');
    const fmt = (v) => RQUM.formatNumber(Math.round(Number(v) || 0));
    if (!st.date) {
      // By default: when everyone has everything back on them (Best), an hour ahead at least, on a quarter.
      const q = 15 * 60000;
      const d = new Date(Math.ceil(Math.max(r.readyAt || 0, Date.now() + 3600000) / q) * q);
      st.date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      st.time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    const box = el('div', 'rqum-mass__sched');
    box.appendChild(el('p', 'rqum-mass__sched-title', `📅 Schedule a mass on ${r.t.player_name || `#${tid}`}`));
    const when = el('div', 'rqum-mass__sched-when');
    const date = el('input');
    date.type = 'date';
    date.value = st.date;
    date.addEventListener('input', () => { st.date = date.value; });
    const hour = el('input');
    hour.type = 'time';
    hour.value = st.time;
    hour.addEventListener('input', () => { st.time = hour.value; });
    when.append(el('span', '', 'Day'), date, el('span', '', 'Time'), hour);
    if (r.readyAt > Date.now() + 60000) when.appendChild(el('span', 'rqum-muted', `everything back on them from ${new Date(r.readyAt).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`));
    box.appendChild(when);
    // Who: the members who can hit them (their offense beats the defense, or their spies get
    // through); the same boxes as the table's.
    const can = r.everyone.filter((a) => a.beats || a.spyOk);
    const cannot = r.everyone.length - can.length;
    box.appendChild(el('p', 'rqum-muted', `Members who can hit them (⚔️ attack, 🗡️💥 assassinate and sabotage)${cannot ? `; ${cannot} more in range cannot` : ''}:`));
    const who = el('div', 'rqum-mass__sched-who');
    for (const a of can) {
      const lab = el('label');
      const tick = el('input');
      tick.type = 'checkbox';
      tick.checked = !a.out;
      tick.disabled = a.never;
      tick.addEventListener('change', () => {
        const out = new Set(outBy[tid] || []);
        if (tick.checked) out.delete(a.id); else out.add(a.id);
        setOut(tid, [...out]);
      });
      lab.append(tick, document.createTextNode(` ${a.name} ${a.beats ? '⚔️' : ''}${a.spyOk ? '🗡️💥' : ''}`));
      who.appendChild(lab);
    }
    if (!can.length) who.appendChild(el('span', 'rqum-muted', 'Nobody can hit them now (their defense is above every offense).'));
    box.appendChild(who);
    const picked = can.filter((a) => !a.out);
    const best = r.lean?.best || r.full;
    if (best && picked.length) {
      const reach = best.fromAttacks + best.fromAssassins;
      box.appendChild(el('p', '', `💀 Expected (Best: everyone with their ${MASS_ATTACKS} attacks, assassination and sabotage): ~${fmt(best.total)} killed · ${reach >= best.cap ? '🎯 cap reached' : `${Math.round((reach / Math.max(1, best.cap)) * 100)} % of their cap (${fmt(best.cap)})`}. Its order goes on Discord.`));
    }
    const bar = el('div', 'rqum-mass__start');
    const ok = el('button', 'rqum-mass__start-btn', '✅ Schedule');
    ok.type = 'button';
    ok.addEventListener('click', async () => {
      const at = new Date(`${st.date}T${st.time}`);
      if (!st.date || !st.time || Number.isNaN(at.getTime())) return opts.error?.('Pick a day and a time');
      if (at.getTime() < Date.now() + 5 * 60000) return opts.error?.('Pick a time at least 5 minutes ahead');
      if (!picked.length) return opts.error?.('Tick at least one member');
      const whenText = at.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      if (!confirm(`Schedule a mass on ${r.t.player_name} on ${whenText} with ${picked.map((a) => a.name).join(', ')}? It is posted on Discord (a reminder 30 minutes before) and ${r.t.player_name} is hidden from everyone's attack and spy lists from 24 hours before.`)) return;
      const plan = {
        scheduled: true, best: true, fewestTurns: !!r.lean?.best,
        total: best ? Math.round(best.total) : null, reach: best ? Math.round(best.fromAttacks + best.fromAssassins) : null, cap: best ? Math.round(best.cap) : null,
        fortStart: best?.fortSim ? Math.round(best.fortSim.startHp) : null, fortEnd: best?.fortSim ? Math.round(best.fortSim.endHp) : null, fortMax: r.fortMax || null,
        members: picked.map((a) => a.name),
        steps: (best?.steps || []).map((s) => ({ who: s.who, act: s.act, n: s.n, kills: Math.round(s.kills || 0), to: s.to != null ? Math.round(s.to) : null })),
      };
      ok.disabled = true;
      try { await opts.massSchedule(tid, r.t.player_name, at.toISOString(), plan); } catch (err) {
        ok.disabled = false;
        return opts.error?.(err.message);
      }
      schedOpen.delete(tid);
      RQUM.toast?.(`📅 Mass on ${r.t.player_name} scheduled: posted on Discord`);
      opts.reload?.();
    });
    const no = el('button', 'rqum-link-btn', 'Cancel');
    no.type = 'button';
    no.addEventListener('click', () => { schedOpen.delete(tid); draw(); });
    bar.append(ok, no);
    box.appendChild(bar);
    return box;
  };
  const wrap = el('div', 'rqum-mass');
  wrap.appendChild(RQUM.freshLine(data.war, opts.reload));
  // Two sub-tabs (the choice remembered in this browser): 🎯 Mass on TGO (our masses on them, as
  // before) and 🛡️ Mass on us (what a TGO mass would cost each of our players, and the masses on
  // us found in our logs).
  const TAB_KEY = 'rqumMassTab';
  let sub = 'tgo';
  try { sub = ({ us: 'us', hours: 'hours' })[localStorage.getItem(TAB_KEY)] || 'tgo'; } catch (_) { /* default */ }
  const subTabs = el('div', 'rqum-ranking__tabs');
  const tgoPane = el('div');
  const usPane = el('div');
  // 🕐 Availability: when each member can join a mass (mass-hours.js), drawn when first opened.
  const hoursPane = el('div');
  let hoursDrawn = false;
  const myHoursId = (() => {
    const me = (data.members || []).find((m) => opts.myName && nameKey(m.player_name) === nameKey(opts.myName));
    return me ? String(me.player_id) : null;
  })();
  const drawHours = () => {
    hoursDrawn = true;
    hoursPane.replaceChildren(RQUM.massHoursView(data.hours, data.members || [], { myId: myHoursId, save: opts.hoursSave, reload: opts.reload }));
  };
  wrap.append(subTabs, tgoPane, usPane, hoursPane);
  usPane.appendChild(el('p', 'rqum-muted rqum-mass__intro', `Our players (the alliance) and what a mass by TGO would cost them: the TGO players in range whose offense beats their defense, those whose spies get through, and the units a full TGO mass would kill (everyone of TGO in range with their ${MASS_ATTACKS} attacks of ${MASS_TURNS} turns, an assassination and a sabotage; worked out as our own masses, the other way). Raise the defense of those on top, or keep their units low.`));
  const usHolder = el('div', 'rqum-mass__body');
  usPane.appendChild(usHolder);
  tgoPane.appendChild(el('p', 'rqum-muted rqum-mass__intro', `TGO players known to RQUM (and the players added to the mass targets): who among us can hit them, and the units a mass would kill: Now (the attacks each member has left) and Best (everyone with ${MASS_ATTACKS} attacks of ${MASS_TURNS} turns, an assassination and a sabotage, and from when). Click a line for the details; untick a member there to leave them out of that mass.`));
  // "🛡️ Mass on me?" sits in "🛡️ Masses on us" (on its own when that list could not be had).
  if (opts.massOnMe && !Array.isArray(data.taken)) usPane.appendChild(RQUM.massOnMeView(opts));
  if (Array.isArray(data.taken)) usPane.appendChild(RQUM.massesTakenView(data.taken, opts));
  if (Array.isArray(data.masses)) tgoPane.appendChild(RQUM.massReportsView(data.masses, opts));
  // "⏱️ Fewest turns": each order (and the plan "🚀 Start mass" keeps) has only the attacks needed
  // to reach their cap, the fewest possible (remembered in this browser).
  const TURNS_KEY = 'rqumMassFewTurns';
  let fewTurns = false;
  try { fewTurns = localStorage.getItem(TURNS_KEY) === '1'; } catch (_) { /* off */ }
  const mode = el('label', 'rqum-mass__mode');
  const modeBox = el('input');
  modeBox.type = 'checkbox';
  modeBox.checked = fewTurns;
  modeBox.addEventListener('change', () => {
    fewTurns = modeBox.checked;
    try { localStorage.setItem(TURNS_KEY, fewTurns ? '1' : '0'); } catch (_) { /* not kept */ }
    draw();
  });
  mode.append(modeBox, el('span', '', ' ⏱️ Fewest turns: the orders stop at their cap'));
  mode.title = 'Off: everyone makes all their attacks. On: the fewest attacks (10 turns each) whose mass still reaches their daily cap; the assassinations and sabotages are all kept (not counted in the turns). When their cap cannot be reached, every attack is needed.';
  tgoPane.appendChild(mode);
  const holder = el('div', 'rqum-mass__body');
  tgoPane.appendChild(holder);
  // The detail lines and orders left open, kept open when the figures are worked out again.
  const openRows = new Set();
  const openPlans = new Set();
  const fewCache = new Map();

  // 🛡️ Mass on us: the TGO players as the attackers (as our members are on the other tab), from
  // their figures known to RQUM (turns not known: 5 attacks each; their siege bonus not known: 0).
  const isTgo = (t) => /^\W*tgo\W*$/i.test(String(t.stats?.clan?.v || ''));
  const tgoAttackers = (data.targets || []).filter(isTgo).map((t) => ({ id: String(t.player_id), name: t.player_name,
    level: num(t.stats, 'level'), off: num(t.stats, 'total_offense'), spy: num(t.stats, 'spy_offense'), siege: num(t.stats, 'siege_bonus') || 0,
    workshop: num(t.stats, 'siege_workshop') || 0, academy: num(t.stats, 'spy_academy') || 0, turns: null, war: null }));
  function paintTabs() {
    const answered = Array.isArray(data.hours) ? (data.members || []).filter((m) => data.hours.some((a) => String(a.player_id) === String(m.player_id))).length : null;
    subTabs.replaceChildren(...[['tgo', `🎯 Mass on TGO (${(data.targets || []).length})`], ['us', `🛡️ Mass on us (${(data.members || []).length})`],
      ['hours', `🕐 Availability${answered == null ? '' : ` (${answered}/${(data.members || []).length})`}`]].map(([k, label]) => {
      const b = el('button', k === sub ? 'is-active' : '', label);
      b.type = 'button';
      b.addEventListener('click', () => {
        if (sub === k) return;
        sub = k;
        try { localStorage.setItem(TAB_KEY, k); } catch (_) { /* not kept */ }
        draw();
      });
      return b;
    }));
    tgoPane.hidden = sub !== 'tgo';
    usPane.hidden = sub !== 'us';
    hoursPane.hidden = sub !== 'hours';
    if (sub === 'hours' && !hoursDrawn) drawHours();
  }
  // Each of our players as the target of a full TGO mass (rowOf's Best), the most units lost first.
  function drawUs(rowOf) {
    usHolder.textContent = '';
    const short = (v) => RQUM.formatNumber(v);
    const rows = (data.members || []).map((t) => rowOf(t, tgoAttackers, true))
      .sort((a, b) => (b.army && b.def ? b.full.total : -1) - (a.army && a.def ? a.full.total : -1) || b.winners.length - a.winners.length);
    const table = el('table', 'rqum-mass__table');
    const head = el('tr');
    for (const [h, title] of [['Player'], ['Def', 'Their defense as last seen by RQUM, and how old'], ['TGO ⚔️', 'TGO players whose offense beats their defense / TGO players in range (10 levels)'], ['Ratio', 'Best TGO offense ÷ their defense'],
      ['🗡️💥', 'TGO players whose spy offense beats their spy defense (each can assassinate and sabotage once a day)'], ['Units', 'Their units (army)'], ['Can lose', `Units a full TGO mass would kill: everyone of TGO in range with their ${MASS_ATTACKS} attacks, assassination and sabotage (capped: 5 % of their units, ${MASS_DAY_CAP} a day)`]]) {
      const th = el('th', '', h);
      if (title) th.title = title;
      head.appendChild(th);
    }
    table.appendChild(el('thead')).appendChild(head);
    const body = table.appendChild(el('tbody'));
    for (const r of rows) {
      const tr = el('tr', 'rqum-mass__row');
      const name = el('td', 'rqum-mass__name');
      const b = el('button', 'rqum-link-btn', r.t.player_name || `#${r.t.player_id}`);
      b.type = 'button';
      b.addEventListener('click', () => opts.pick?.(String(r.t.player_id), r.t.player_name));
      name.append(b, el('span', 'rqum-muted', r.level != null ? ` Lv ${r.level}` : ''));
      const def = el('td', '', r.def ? `${r.def.floor ? '> ' : ''}${short(r.def.v)}` : '?');
      if (r.seen) def.appendChild(el('span', `rqum-mass__age${Date.now() - Date.parse(r.seen) > 24 * 3600000 ? ' is-old' : ''}`, ` ${RQUM.formatAge(r.seen)}`));
      const atk = el('td', r.winners.length ? 'is-lose' : '', r.def ? `${r.winners.length} / ${r.inRange.length}` : `? / ${r.inRange.length}`);
      atk.title = r.winners.map((a) => `${a.name}: ×${a.ratio.toFixed(2)}`).join('\n') || (r.def ? 'No TGO player in range beats their defense' : 'Their defense is not known to RQUM');
      const best = el('td', '', r.attackers[0]?.ratio ? `×${r.attackers[0].ratio.toFixed(2)}` : '—');
      const spy = el('td', r.spies.length ? 'is-lose' : '', r.sdef ? `${r.spies.length}` : '?');
      spy.title = r.sdef ? (r.spies.map((a) => a.name).join('\n') || 'No TGO spy in range gets through') : 'Their spy defense is not known to RQUM';
      const units = el('td', '', r.army ? short(r.army) : '?');
      const m = r.full;
      const lose = el('td', `rqum-mass__kills${r.army && r.def && r.full.total >= 1 ? ' is-lose' : ''}`, r.army && r.def ? `${m.capped ? '≈' : ''}${Math.round(m.total)}` : '?');
      if (r.army && r.def) {
        const pct = m.cap ? Math.min(100, ((m.fromAttacks + m.fromAssassins) / m.cap) * 100) : 100;
        const gauge = el('span', `rqum-mass__gauge${pct >= 100 ? ' is-full' : pct >= 70 ? ' is-near' : ''}`);
        const fill = el('span', 'rqum-mass__gauge-fill');
        fill.style.width = `${pct}%`;
        gauge.appendChild(fill);
        lose.append(gauge, el('span', 'rqum-mass__gauge-text', `${Math.round(pct)} % of cap (${Math.round(m.cap)})`));
        lose.title = `A full TGO mass on them: ${r.winners.length} attacker${r.winners.length === 1 ? '' : 's'} winning, ${m.assassins} assassin${m.assassins === 1 ? '' : 's'}\nAttacks: ${Math.round(m.fromAttacks)} · assassinations: ${Math.round(m.fromAssassins)}\nCap: ${Math.round(m.cap)} (5 % of ${RQUM.formatExact(r.army)} units, at most ${MASS_DAY_CAP})${m.capped ? ': reached' : ''}${m.afterCapKills ? `\nAfter the cap: ${Math.round(m.afterCapKills)} more` : ''}${m.fortSim ? `\nFort: ${Math.round(m.fortSim.startHp)} → ${Math.round(m.fortSim.endHp)} / ${RQUM.formatExact(r.fortMax)} HP` : ''}`
          + `${m.steps.length ? `\n\nTheir order:\n${m.steps.map((s) => `${s.who}: ${s.act === 'attack' ? `attack ×${s.n}` : s.act} (${Math.round(s.kills || 0)})`).join('\n')}` : ''}`;
      } else lose.title = r.def ? 'Their units are not known to RQUM' : 'Their defense is not known to RQUM';
      tr.append(name, def, atk, best, spy, units, lose);
      body.appendChild(tr);
    }
    if (!rows.length) body.appendChild(el('tr')).appendChild(el('td', 'rqum-muted', 'No player of ours known to RQUM.'));
    if (!tgoAttackers.length) usHolder.appendChild(el('p', 'rqum-muted', 'No TGO player known to RQUM: nobody to mass us.'));
    const scroll = el('div', 'rqum-hit__scroll');
    scroll.appendChild(table);
    usHolder.appendChild(scroll);
  }

  function draw() {
    holder.textContent = '';
    paintTabs();
    // One target's figures with these attackers (side: our members, or TGO for 🛡️ Mass on us;
    // light: Best and Now only, not the fewest-turns and fewest-members searches).
    const rowOf = (t, side, light) => {
      const st = t.stats || {};
      const tid = String(t.player_id);
      const level = num(st, 'level');
      const def = fig(st, 'total_defense');
      const sdef = fig(st, 'spy_defense');
      // The loss pool: the units of their last spy report (defense, workers, offense, spies), else
      // their army. By category too, for the assassinations.
      const cats = {};
      for (const u of Array.isArray(st.report_army?.v) ? st.report_army.v : []) {
        if (typeof u.quantity === 'number') cats[u.type || '?'] = (cats[u.type || '?'] || 0) + u.quantity;
      }
      const pool = Object.values(cats).reduce((s, q) => s + q, 0);
      const army = pool || num(st, 'army');
      const fortMax = num(st, 'fort_max');
      const protection = massProtection(num(st, 'fort_pct'));
      // Once their cap is reached, each won attack still kills about 1 unit per unit row (one type of
      // one tier; the game's assistant): the rows of their last spy report, or more if a past mass's
      // report on them saw more (MASS_AFTER_CAP_SEEN: its last hits all killing the same few).
      const unitRows = (Array.isArray(st.report_army?.v) ? st.report_army.v : []).filter((u) => u.quantity > 0).length;
      const afterCap = Math.max(unitRows, massAfterCapSeen(data.masses, tid));
      const inRange = side.filter((m) => level != null && m.level != null && Math.abs(m.level - level) <= 10);
      // Already done in 24 h by each member (their logs): attacks used, assassination / sabotage used,
      // and when everything is back (each attack's slot frees 24 h after it, to the second from their
      // last battles; a spy operation to the hour).
      const done = { attacks: 0, killed: 0, sabotages: 0 };
      const now = Date.now();
      let readyAt = now;
      // Everyone in range (what was already done counts whoever did it); the mass: those ticked.
      const everyone = inRange.map((m) => {
        const day = dayOf(m, tid);
        done.attacks += day.attacks; done.killed += day.killed + day.assassinated; done.sabotages += day.sabotages;
        let back = now;
        for (const ev of m.war?.attacked?.[tid]?.recent || []) {
          const at = Date.parse(ev.at);
          if (at > now - 24 * 3600000) back = Math.max(back, at + 24 * 3600000);
        }
        for (const [h, v] of Object.entries(m.war?.attacked?.[tid]?.hours || {})) {
          if (h >= from24 && (v.assassinations || v.sabotages)) back = Math.max(back, Date.parse(`${h}:00:00Z`) + 25 * 3600000);
        }
        readyAt = Math.max(readyAt, back);
        // Attacks left now: 5 a day on a target, and the turns they have (10 an attack) when known.
        const left = Math.max(0, MASS_ATTACKS - day.attacks);
        const role = roleOf(tid, m.id);
        const hits = role === 'spy' || role === 'sabo' ? 0 : left;
        const attacks = m.turns != null ? Math.min(hits, Math.floor(m.turns / MASS_TURNS)) : hits;
        // Their role in this mass (attacks only, spy ops only, sabotage only): what they may do.
        const mayHit = role !== 'spy' && role !== 'sabo';
        const mayAssa = role === '' || role === 'spy';
        const maySabo = role !== 'atk';
        // A floor: their defense is above it, so beating it is not sure.
        const beats = def && m.off != null ? m.off > def.v : null;
        const spyOk = sdef && m.spy != null ? m.spy > sdef.v : null;
        return { ...m, day, back, attacks, ratio: def && m.off != null ? m.off / def.v : null, beats, sure: beats && !def.floor,
          spyOk, canAssassinate: spyOk && mayAssa && !day.assassinations, canSabotage: spyOk && maySabo && !day.sabotages, out: neverIn(m) || isOut(tid, m.id), never: neverIn(m),
          role, mayHit, mayAssa, maySabo };
      }).sort((a, b) => (b.ratio || 0) - (a.ratio || 0));
      const attackers = everyone.filter((a) => !a.out);
      const winners = attackers.filter((a) => a.beats);
      const spies = attackers.filter((a) => a.spyOk);
      const biggestCat = Math.max(0, ...Object.values(cats));
      // Each assassin on the category where they kill the most: max(6–11, their Spy Academy's % of
      // that category), at most 100, × 80 % intensity.
      const assassinKills = (a) => Math.min(100, Math.max(8.5, Math.floor(biggestCat * (MASS_ACADEMY_PCT[a.academy] || 0)))) * MASS_INTENSITY;
      const fullCap = army ? Math.min(MASS_DAY_CAP, army * 0.05) : MASS_DAY_CAP;

      // One mass: attacks per member (attacksOf), who assassinates / sabotages, what was already done.
      // Played hit by hit in the best order, kept as the plan (steps): 1. the sabotages, biggest Siege
      // Workshops first (each next one does less); 2. the assassinations (they do not depend on the
      // fort, and once the cap is reached one kills only 1 unit: so before the attacks); 3. the
      // attacks that win, ordered below. (The Discord bot's /mass does the same:
      // supabase/functions/rqum-discord/mass.ts, keep both in step.)
      // group: the members in the mass; canA / canS: who of them assassinates / sabotages.
      function simulate(group, attacksOf, canA, canS, before) {
        const assassins = group.filter(canA);
        const saboteurs = group.filter(canS);
        const steps = [];
        let hp = fortMax ? fortMax * ((num(st, 'fort_pct') ?? 100) / 100) : null;
        const startHp = hp;
        if (hp != null) {
          [...saboteurs].sort((a, b) => b.workshop - a.workshop).forEach((a, i) => {
            const dmg = Math.min(2000, Math.max(MASS_SABO, (MASS_SABO_PCT[a.workshop] || 0) * fortMax)) / (1 + before.sabotages + i);
            steps.push({ who: a.name, act: 'sabotage', n: 1, from: hp, to: Math.max(0, hp - dmg), kills: 0 });
            hp = Math.max(0, hp - dmg);
          });
        } else saboteurs.forEach((a) => steps.push({ who: a.name, act: 'sabotage', n: 1, kills: 0 }));
        const afterSabo = hp;
        // Their daily cap, less what we already killed of theirs in 24 h (others' kills are not known).
        const cap = Math.max(0, fullCap - before.killed);
        // fromAssassins / fromAttacks: what the assassinations and attacks kill up to their cap;
        // afterCapKills: what comes after it (an assassination 1 unit, a won attack about 1 per unit row).
        let fromAssassins = 0;
        let fromAttacks = 0;
        let afterCapKills = 0;
        for (const a of assassins) {
          const capLeft = cap - fromAssassins;
          const k = capLeft <= 0 ? 1 : Math.min(assassinKills(a), capLeft);
          if (capLeft <= 0) afterCapKills += k; else fromAssassins += k;
          steps.push({ who: a.name, act: 'assassinate', n: 1, kills: k });
        }
        if (def && army) {
          // The fort damage of an attack stops growing at offense ÷ defense = 2, the units it kills keep
          // growing with the ratio (dominance) and with the protection (the fort going down). So first
          // those who hit the fort hard for the units they kill (ratio near 2), the biggest ratios last,
          // once the fort is down. (Without the fort's maximum HP the order changes nothing.)
          const fortHit = (a) => Math.min(2, a.off / def.v) * (1 + a.siege / 100);
          const killShare = (a) => massLossShare(a.off, def.v, 1) || 1e-9;
          // Not the attacks lost in advance (offense not above their defense): they kill almost nothing
          // and cost the attacker units and turns (their sabotage / assassination still count).
          const order = group.filter((a) => a.off != null && a.beats !== false && attacksOf(a) > 0)
            .sort((a, b) => (hp != null ? fortHit(b) / killShare(b) - fortHit(a) / killShare(a) : 0) || b.off - a.off);
          let hits = before.attacks;
          for (const a of order) {
            const r = a.off / def.v;
            const step = { who: a.name, act: 'attack', n: attacksOf(a), from: hp, kills: 0, wins: a.beats };
            for (let k = 0; k < attacksOf(a); k++) {
              const prot = hp != null ? massProtection((hp / fortMax) * 100) : protection;
              let kill = massLossShare(a.off, def.v, prot) * army;
              if (a.beats && hp === 0) kill += 0.0005 * army; // a fort at 0 HP: 0.05 % of the army more
              // Up to their cap, then about 1 per unit row (a won attack).
              const capLeft = cap - fromAssassins - fromAttacks;
              if (capLeft <= 0) {
                kill = a.beats ? afterCap : 0;
                afterCapKills += kill;
              } else {
                kill = Math.min(kill, capLeft);
                fromAttacks += kill;
              }
              step.kills += kill;
              if (hp != null) hp = Math.max(0, hp - Math.floor(10 * MASS_TURNS * Math.min(2, r) * (1 + a.siege / 100)) * Math.max(0.5, 1 / (1 + 0.15 * hits)));
              hits += 1;
            }
            step.to = hp;
            steps.push(step);
          }
        }
        const fortSim = fortMax && def && army ? { startHp, afterSabo, endHp: hp, saboteurs: saboteurs.length } : null;
        return { fortSim, steps, fromAttacks, fromAssassins, afterCapKills, afterCap, assassins: assassins.length, cap,
          total: Math.min(cap, fromAttacks + fromAssassins) + afterCapKills, capped: fromAttacks + fromAssassins >= cap && cap > 0 };
      }
      // Full: everyone with their 5 attacks, assassination and sabotage (once the last 24 h are over).
      const FULL = [(a) => (a.mayHit ? MASS_ATTACKS : 0), (a) => a.spyOk && a.mayAssa, (a) => a.spyOk && a.maySabo, { attacks: 0, killed: 0, sabotages: 0 }];
      const full = simulate(attackers, ...FULL);
      // Now: the attacks each one has left (and their turns), what is left of the cap.
      const NOW = [(a) => a.attacks, (a) => a.canAssassinate, (a) => a.canSabotage, done];
      const nowSim = simulate(attackers, ...NOW);
      // "⏱️ Fewest turns": the fewest attacks of the ticked members whose mass still reaches their
      // cap (every assassination and sabotage kept). One attack at a time, the one adding the most
      // units; then any attack the cap does without is taken back, and two attacks are swapped for
      // one while that still reaches it. -> the mass (simulate's), or null when the cap is out of reach.
      function leastTurns(args) {
        const [attacksOf, ...rest] = args;
        const reach = (s) => s.fromAttacks + s.fromAssassins;
        if (!def || !army) return null;
        const all = simulate(attackers, ...args);
        if (all.cap <= 0 || reach(all) < all.cap) return null;
        const can = attackers.filter((a) => a.off != null && a.beats !== false && attacksOf(a) > 0);
        const n = new Map();
        const get = (a) => n.get(a.id) || 0;
        const add = (a, d) => n.set(a.id, get(a) + d);
        const run = () => simulate(attackers, get, ...rest);
        const ok = (s) => reach(s) >= s.cap;
        let sim = run();
        while (!ok(sim)) {
          let next = null;
          for (const a of can) {
            if (get(a) >= attacksOf(a)) continue;
            add(a, 1);
            const s = run();
            add(a, -1);
            if (!next || reach(s) > reach(next.s)) next = { a, s };
          }
          if (!next) return all;
          add(next.a, 1);
          sim = next.s;
        }
        for (let better = true; better;) {
          better = false;
          for (const a of can) {
            if (!get(a)) continue;
            add(a, -1);
            const s = run();
            if (ok(s)) { sim = s; better = true; } else add(a, 1);
          }
          for (let i = 0; i < can.length && !better; i++) {
            for (let j = i; j < can.length && !better; j++) {
              const [a, b] = [can[i], can[j]];
              if (get(a) < 1 || get(b) < (a === b ? 2 : 1)) continue;
              add(a, -1); add(b, -1);
              for (const c of can) {
                if (get(c) >= attacksOf(c)) continue;
                add(c, 1);
                const s = run();
                if (ok(s)) { sim = s; better = true; break; }
                add(c, -1);
              }
              if (!better) { add(a, 1); add(b, 1); }
            }
          }
        }
        return sim;
      }
      // The fewest members in range (ticked or not) whose mass reaches their cap: every group of 1,
      // then of 2... (the one killing the most among the smallest); past ~4,000 groups to try, one
      // member at a time, the one adding the most. -> { group, sim } | { none, sim (everyone) } | null.
      function fewest(args) {
        if (!def || !army) return null;
        const useful = everyone.filter((a) => (a.off != null && a.beats !== false && args[0](a) > 0) || args[1](a) || args[2](a));
        const reach = (s) => s.fromAttacks + s.fromAssassins;
        const all = simulate(useful, ...args);
        if (all.cap <= 0) return null;
        if (!useful.length || reach(all) < all.cap) return { none: true, sim: all };
        const n = useful.length;
        let tried = 0;
        for (let k = 1; k <= n; k++) {
          let best = null;
          const pick = [];
          const walk = (from) => {
            if (tried > 4000) return;
            if (pick.length === k) {
              tried += 1;
              const sim = simulate(pick.map((i) => useful[i]), ...args);
              if (reach(sim) >= sim.cap && (!best || reach(sim) > reach(best.sim))) best = { group: pick.map((i) => useful[i]), sim };
              return;
            }
            for (let i = from; i <= n - (k - pick.length); i++) { pick.push(i); walk(i + 1); pick.pop(); }
          };
          walk(0);
          if (best) return best;
          if (tried > 4000) break;
        }
        // Too many groups: add the member who adds the most, until the cap.
        const group = [];
        let sim = simulate(group, ...args);
        while (reach(sim) < sim.cap) {
          let next = null;
          for (const a of useful.filter((x) => !group.includes(x))) {
            const s = simulate([...group, a], ...args);
            if (!next || reach(s) > reach(next.sim)) next = { a, sim: s };
          }
          group.push(next.a);
          sim = next.sim;
        }
        return { group, sim };
      }
      // How old their figures are: the defense's sighting (the report the mass relies on).
      const seen = st.total_defense?.at || st.report_army?.at || null;
      if (light) return { t, st, level, def, sdef, army, protection, fortMax, inRange: attackers, everyone, attackers, winners, spies, done, fullCap, seen, readyAt, full, now: nowSim, total: full.total };
      return { t, st, level, def, sdef, army, protection, fortMax, inRange: attackers, everyone, attackers, winners, spies, done, fullCap, seen, readyAt, full, now: nowSim, total: full.total,
        lean: fewTurns ? { now: leastTurns(NOW), best: leastTurns(FULL) } : null,
        // Whatever is ticked: worked out once per target.
        fewestNow: fewCache.get(`${tid}|now`) ?? fewCache.set(`${tid}|now`, fewest(NOW)).get(`${tid}|now`),
        fewestBest: fewCache.get(`${tid}|best`) ?? fewCache.set(`${tid}|best`, fewest(FULL)).get(`${tid}|best`) };
    };
    if (sub === 'us') return drawUs(rowOf);
    const rows = (data.targets || []).map((t) => rowOf(t, allMembers)).sort((a, b) => b.total - a.total || b.winners.length - a.winners.length);

    const table = el('table', 'rqum-mass__table');
    const head = el('tr');
    for (const [h, title] of [['Target'], ['Def', 'Their defense ("> X": only a minimum is known)'], ['Attack', 'Members whose offense beats their defense / members in range (10 levels)'], ['Ratio', 'Best offense ÷ defense among us'], ['🗡️ / 💥', 'Members who can still assassinate / sabotage them today (spy offense above their spy defense; once a day each)'], ['Now', 'Units a mass right now would kill: the attacks each member has left (capped: 5 % of their army, 1,269 a day, less what we already killed)'], ['Best', 'Units a mass in the best conditions would kill: everyone with their 5 attacks, assassination and sabotage, and when that is possible']]) {
      const th = el('th', '', h);
      if (title) th.title = title;
      head.appendChild(th);
    }
    table.appendChild(el('thead')).appendChild(head);
    const body = table.appendChild(el('tbody'));
    const short = (v) => RQUM.formatNumber(v);
    for (const r of rows) {
      const tr = el('tr', 'rqum-mass__row');
      const name = el('td', 'rqum-mass__name');
      const b = el('button', 'rqum-link-btn', r.t.player_name || `#${r.t.player_id}`);
      b.type = 'button';
      b.addEventListener('click', (e) => { e.stopPropagation(); opts.pick?.(String(r.t.player_id), r.t.player_name); });
      name.append(b, el('span', 'rqum-muted', r.level != null ? ` Lv ${r.level}` : ''));
      const def = el('td', '', r.def ? `${r.def.floor ? '> ' : ''}${short(r.def.v)}` : '?');
      if (!r.def) def.title = 'Defense not known to RQUM: spy them first';
      // Older than 24 h: in orange, spy them again before the mass.
      if (r.seen) {
        const old = Date.now() - Date.parse(r.seen) > 24 * 3600000;
        def.appendChild(el('span', `rqum-mass__age${old ? ' is-old' : ''}`, ` ${RQUM.formatAge(r.seen)}`));
        def.title = `Seen ${RQUM.formatAge(r.seen)} ago${old ? ': spy them again before the mass' : ''}`;
      }
      const atk = el('td', r.winners.length ? 'is-win' : '', r.def ? `${r.winners.length} / ${r.inRange.length}` : `? / ${r.inRange.length}`);
      atk.title = r.winners.map((a) => `${a.name}: ×${a.ratio.toFixed(2)}${a.sure ? '' : ' (their defense may be higher)'}`).join('\n') || 'Nobody beats their defense';
      const best = el('td', '', r.attackers[0]?.ratio ? `×${r.attackers[0].ratio.toFixed(2)}` : '—');
      const spy = el('td', '', r.sdef ? `${r.attackers.filter((a) => a.canAssassinate).length} / ${r.attackers.filter((a) => a.canSabotage).length}` : '?');
      spy.title = r.sdef ? (r.spies.map((a) => `${a.name}${a.canAssassinate ? '' : ' (assassination used today)'}${a.canSabotage ? '' : ' (sabotage used today)'}`).join('\n') || 'Nobody beats their spy defense') : 'Spy defense not known to RQUM';
      // A mass's estimate: units, "≈" at their daily cap; its detail on hover.
      const killCell = (m, label) => {
        const td = el('td', 'rqum-mass__kills', r.army && r.def ? `${m.capped ? '≈' : ''}${Math.round(m.total)}` : '?');
        td.title = r.army && r.def
          ? `${label}\nAttacks: ${Math.round(m.fromAttacks)} · assassinations: ${Math.round(m.fromAssassins)} (${m.assassins} assassin${m.assassins === 1 ? '' : 's'})\nCap: ${Math.round(m.cap)} (5 % of ${RQUM.formatExact(r.army)} units, at most ${MASS_DAY_CAP}${m.cap < r.fullCap ? `, less ${Math.round(r.fullCap - m.cap)} we already killed in 24 h` : ''})${m.capped ? ': reached' : ''}${m.afterCapKills ? `\nAfter the cap: ${Math.round(m.afterCapKills)} more (about ${m.afterCap} for each attack won after it, 1 per unit row)` : ''}\n${m.fortSim ? `Fort: ${Math.round(m.fortSim.startHp)} → ${Math.round(m.fortSim.afterSabo)} HP after ${m.fortSim.saboteurs} sabotage${m.fortSim.saboteurs === 1 ? '' : 's'} → ${Math.round(m.fortSim.endHp)} / ${RQUM.formatExact(r.fortMax)} HP after the attacks (protection ${r.protection.toFixed(2)} → ${massProtection((m.fortSim.endHp / r.fortMax) * 100).toFixed(2)})` : `Fort protection used: ${r.protection.toFixed(2)} (their fort's maximum HP is not known: spy them or open their profile)`}`
          : (r.def ? 'Their army is not known to RQUM' : 'Their defense is not known to RQUM');
        // How close to their daily cap (the goal of a mass: reach it), as a gauge.
        if (r.army && r.def) {
          const pct = m.cap ? Math.min(100, ((m.fromAttacks + m.fromAssassins) / m.cap) * 100) : 100;
          const gauge = el('span', `rqum-mass__gauge${pct >= 100 ? ' is-full' : pct >= 70 ? ' is-near' : ''}`);
          const fill = el('span', 'rqum-mass__gauge-fill');
          fill.style.width = `${pct}%`;
          gauge.appendChild(fill);
          td.append(gauge, el('span', 'rqum-mass__gauge-text', m.cap ? `${Math.round(pct)} % of cap (${Math.round(m.cap)})` : 'cap reached today'));
        }
        return td;
      };
      const readyLabel = r.readyAt > Date.now() + 60000
        ? new Date(r.readyAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
        : 'now';
      const nowCell = killCell(r.now, `Now: each member's attacks left (5 a day on a target, and their turns), the assassinations and sabotages not used today${r.done.attacks ? `\nAlready today: ${r.done.attacks} of our attacks${r.done.sabotages ? `, ${r.done.sabotages} sabotage${r.done.sabotages === 1 ? '' : 's'}` : ''} on them` : ''}`);
      const bestCell = killCell(r.full, `Best: everyone in range with their 5 attacks, assassination and sabotage, possible ${readyLabel === 'now' ? 'now' : `from ${readyLabel}`} (enough turns assumed)`);
      bestCell.appendChild(el('span', 'rqum-mass__ready', readyLabel === 'now' ? ' now' : ` ${readyLabel}`));
      tr.append(name, def, atk, best, spy, nowCell, bestCell);
      // Details: every member in range.
      const det = el('tr', 'rqum-mass__detail');
      const tid = String(r.t.player_id);
      det.hidden = !openRows.has(tid);
      const cell = el('td');
      cell.colSpan = 7;
      // What this target's estimate lacks, and how to get it.
      const missing = [];
      const old = r.seen && Date.now() - Date.parse(r.seen) > 24 * 3600000;
      if (!r.def) missing.push('their defense (spy them)');
      else if (r.def.floor) missing.push('their real defense: only a minimum is known (spy them)');
      else if (old) missing.push(`fresh figures: seen ${RQUM.formatAge(r.seen)} ago (spy them again)`);
      if (!r.sdef) missing.push('their spy defense (spy them): assassinations and sabotages not counted');
      if (!Array.isArray(r.st.report_army?.v)) missing.push(r.army ? 'their units by category (a spy report): the profile\'s army is used, assassinations at the base 6–11' : 'their units (a spy report)');
      if (!r.fortMax) missing.push('their fort\'s maximum HP (a spy report or their profile): the fort is not played hit by hit, the order changes nothing');
      const noOff = r.inRange.filter((m) => m.off == null).map((m) => m.name);
      if (noOff.length) missing.push(`the offense of ${noOff.join(', ')} (their RQUM has not sent it)`);
      const noLogs = r.inRange.filter((m) => !m.war).map((m) => m.name);
      if (noLogs.length) missing.push(`the logs of ${noLogs.join(', ')} (their attacks of today are not known)`);
      if (missing.length) {
        const box = el('div', 'rqum-mass__missing');
        box.appendChild(el('strong', '', '🔎 To be more precise on this target:'));
        const ul = el('ul');
        for (const m of missing) ul.appendChild(el('li', '', m));
        box.appendChild(ul);
        cell.appendChild(box);
        const warn = el('span', 'rqum-mass__warn', `⚠️ ${missing.length}`);
        warn.title = `To be more precise on this target:\n• ${missing.join('\n• ')}\n(click the line)`;
        name.appendChild(warn);
      }
      if (!r.everyone.length) cell.appendChild(el('p', 'rqum-muted', 'Nobody of ours in range (10 levels).'));
      else {
        const t2 = el('table', 'rqum-hit__table rqum-mass__members');
        const h2 = el('tr');
        const allIn = el('input');
        allIn.type = 'checkbox';
        allIn.checked = r.everyone.every((a) => !a.out);
        allIn.indeterminate = !allIn.checked && r.everyone.some((a) => !a.out);
        allIn.title = 'Everyone in this mass / nobody';
        allIn.addEventListener('change', () => {
          delete roleBy[tid];
          try { localStorage.setItem(ROLE_KEY, JSON.stringify(roleBy)); } catch (_) { /* not kept */ }
          fewCache.clear();
          setOut(tid, allIn.checked ? [] : r.everyone.map((a) => a.id));
        });
        const th0 = el('th');
        th0.appendChild(allIn);
        h2.appendChild(th0);
        const thSpy = el('th', '', '🕵️');
        thSpy.title = 'Spy ops only (sabotage, assassination): untick the first box, keep this one';
        h2.appendChild(thSpy);
        ['Member', 'Lv', 'Offense', 'Ratio', 'Wins?', 'Attacks left', 'Spy'].forEach((h) => h2.appendChild(el('th', '', h)));
        t2.appendChild(el('thead')).appendChild(h2);
        const b2 = t2.appendChild(el('tbody'));
        for (const a of r.everyone) {
          const row = el('tr', a.out ? 'is-out' : '');
          // In this target's mass or not (untick: left out of its figures and orders).
          // Two boxes: everything (attacks and spy ops), or the spy ops only (sabotage, assassination);
          // both unticked: left out of this mass.
          const box = el('input');
          box.type = 'checkbox';
          box.checked = !a.out && a.role !== 'spy';
          box.title = box.checked ? `${a.name} does everything: untick for the spy ops only` : `Tick: ${a.name} does everything (attacks and spy ops)`;
          const spyBox = el('input');
          spyBox.type = 'checkbox';
          spyBox.checked = !a.out;
          spyBox.disabled = box.checked || a.never;
          spyBox.title = box.checked ? 'Untick the first box for the spy ops only' : spyBox.checked ? `${a.name} does the spy ops only (sabotage, assassination): untick to leave them out` : `Tick: ${a.name} does the spy ops only (sabotage, assassination)`;
          if (a.never) { box.disabled = true; box.title = spyBox.title = `${a.name} is never in the mass simulations`; }
          const apply = (out, role) => {
            const ids = new Set(outBy[tid] || []);
            if (out) ids.add(a.id); else ids.delete(a.id);
            const m = { ...(roleBy[tid] || {}) };
            if (role) m[a.id] = role; else delete m[a.id];
            if (Object.keys(m).length) roleBy[tid] = m; else delete roleBy[tid];
            try { localStorage.setItem(ROLE_KEY, JSON.stringify(roleBy)); } catch (_) { /* not kept */ }
            fewCache.clear();
            setOut(tid, [...ids]);
          };
          box.addEventListener('change', () => apply(false, box.checked ? '' : 'spy'));
          spyBox.addEventListener('change', () => apply(!spyBox.checked, 'spy'));
          const c0 = el('td');
          c0.appendChild(box);
          const c1 = el('td');
          c1.appendChild(spyBox);
          row.append(c0, c1, el('td', '', a.name), el('td', '', a.level ?? '?'), el('td', '', a.off != null ? short(a.off) : '?'),
            el('td', '', a.ratio ? `×${a.ratio.toFixed(2)}` : '?'),
            el('td', a.beats ? 'is-win' : a.beats === false ? 'is-loss' : '', a.beats == null ? '?' : a.beats ? (a.sure ? '✓' : '✓?') : '✗'),
            el('td', '', `${a.attacks}${a.day.attacks ? ` (${a.day.attacks} used, all back ${new Date(a.back).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })})` : ''}${a.turns != null && a.turns < MASS_TURNS * MASS_ATTACKS ? ` · ${a.turns} turns` : ''}`),
            el('td', a.spyOk ? 'is-win' : '', a.spyOk == null ? '?' : a.spyOk ? `${a.canAssassinate ? '🗡️' : '·'}${a.canSabotage ? '💥' : '·'}` : '✗'));
          b2.appendChild(row);
        }
        cell.appendChild(t2);
        const left = r.everyone.filter((a) => a.out).length;
        if (left) cell.appendChild(el('p', 'rqum-muted rqum-mass__left', `${left} member${left === 1 ? '' : 's'} left out of this mass: the figures and orders count only the ${r.attackers.length} ticked.`));
        // The fewest members whose mass reaches their cap, now and at best ("Keep only them" ticks them alone).
        const few = el('div', 'rqum-mass__fewest');
        few.appendChild(el('strong', '', '🎯 Fewest members to reach their cap'));
        for (const [label, f] of [['Now', r.fewestNow], [`Best (${readyLabel === 'now' ? 'now' : `from ${readyLabel}`})`, r.fewestBest]]) {
          const line = el('div', 'rqum-mass__fewest-line');
          if (!f) line.textContent = `${label}: ${r.def && r.army ? 'their cap is already reached today' : 'not known (their defense or units are missing)'}`;
          else if (f.none) line.textContent = `${label}: not even with everyone in range (${Math.round(((f.sim.fromAttacks + f.sim.fromAssassins) / Math.max(1, f.sim.cap)) * 100)} % of their cap of ${Math.round(f.sim.cap)})`;
          else {
            line.append(el('span', '', `${label}: `), el('b', '', f.group.map((a) => a.name).join(', ')),
              el('span', 'rqum-muted', ` (${f.group.length} member${f.group.length === 1 ? '' : 's'}, ~${Math.round(f.sim.fromAttacks + f.sim.fromAssassins)} units for a cap of ${Math.round(f.sim.cap)}) `));
            const only = el('button', 'rqum-mass__only', 'Keep only them');
            only.type = 'button';
            only.title = 'Tick only them in this mass (the order below then shows their mass)';
            only.addEventListener('click', () => {
              const keep = new Set(f.group.map((a) => a.id));
              setOut(tid, r.everyone.filter((a) => !keep.has(a.id)).map((a) => a.id));
            });
            line.appendChild(only);
          }
          few.appendChild(line);
        }
        cell.appendChild(few);
        // The best order of each mass, step by step (sabotages, attacks, assassinations).
        // With "⏱️ Fewest turns", the fewest attacks reaching their cap (when it can be reached).
        const attacksIn = (m) => m.steps.reduce((s, x) => s + (x.act === 'attack' ? x.n : 0), 0);
        for (const [title, all, kind] of [['mass now', r.now, 'now'], [`best mass, ${readyLabel === 'now' ? 'now' : `from ${readyLabel}`}`, r.full, 'best']]) {
          const lean = r.lean?.[kind] || null;
          const m = lean || all;
          const hits = attacksIn(m);
          const plan = el('details', 'rqum-mass__plan');
          const planKey = `${tid}|${kind}`;
          plan.open = openPlans.has(planKey);
          plan.addEventListener('toggle', () => { if (plan.open) openPlans.add(planKey); else openPlans.delete(planKey); });
          plan.appendChild(el('summary', '', `📋 Order${lean ? ' ⏱️' : ''}: ${title} (${Math.round(m.total)} units · ${hits} attack${hits === 1 ? '' : 's'}, ${hits * MASS_TURNS} turns)`));
          if (lean) {
            const saved = attacksIn(all) - hits;
            plan.appendChild(el('p', 'rqum-muted rqum-mass__plan-end', saved > 0
              ? `⏱️ Fewest turns: ${hits} attacks (${hits * MASS_TURNS} turns) reach their cap, ${saved} attack${saved === 1 ? '' : 's'} (${saved * MASS_TURNS} turns) fewer than everyone making all theirs.`
              : '⏱️ Fewest turns: every attack is needed to reach their cap.'));
          } else if (fewTurns && r.def && r.army) {
            plan.appendChild(el('p', 'rqum-muted rqum-mass__plan-end', '⏱️ Fewest turns: their cap cannot be reached (or is already reached today), so this order keeps every attack.'));
          }
          if (!r.fortMax) plan.appendChild(el('p', 'rqum-muted rqum-mass__plan-end', 'Their fort\'s maximum HP is not known (spy them or open their profile): the order of the attacks changes nothing here. With it, the attackers who hit the fort hard for the units they kill go first and the biggest ratios last, once the fort is down.'));
          const ol = el('ol');
          let sum = 0;
          let capShown = false;
          for (const st2 of m.steps) {
            const fort = st2.from != null && st2.to != null ? ` · fort ${Math.round(st2.from)} → ${Math.round(st2.to)} HP` : '';
            const what = st2.act === 'sabotage' ? '💥 sabotage' : st2.act === 'assassinate' ? '🗡️ assassinate (biggest unit category)' : `⚔️ attack ×${st2.n}${st2.wins === false ? ' (loses)' : ''}`;
            sum += st2.kills;
            const li = el('li', '', `${st2.who}: ${what}${fort}${st2.kills ? ` · ~${Math.round(st2.kills)} killed · cap ${Math.min(100, Math.round((sum / Math.max(1, m.cap)) * 100))} %` : ''}`);
            if (!capShown && m.cap > 0 && sum >= m.cap - 0.5) {
              li.appendChild(el('span', 'rqum-mass__cap', m.afterCap
                ? ` (cap of ${Math.round(m.cap)} reached: each attack won after it kills about ${m.afterCap}, 1 per unit row)`
                : ` (cap of ${Math.round(m.cap)} reached: the next hits kill about 1 unit per unit row; spy them to know how many)`));
              capShown = true;
            }
            ol.appendChild(li);
          }
          if (!m.steps.length) ol.appendChild(el('li', 'rqum-muted', 'Nothing possible.'));
          plan.appendChild(ol);
          // 📋 Copy: the order in short, to paste on Discord (who, what, how many attacks, units killed).
          if (m.steps.length) {
            const copy = el('button', 'rqum-link-btn rqum-mass__copy', '📋 Copy the order');
            copy.type = 'button';
            copy.title = 'Copies the order in short (name, operation, attacks, units killed) to paste on Discord';
            copy.addEventListener('click', () => {
              const text = RQUM.massOrderText(r.t.player_name || `#${tid}`, m);
              const done = () => RQUM.toast?.('📋 Order copied');
              (navigator.clipboard?.writeText(text) || Promise.reject()).then(done).catch(() => {
                const area = el('textarea');
                area.value = text;
                document.body.appendChild(area);
                area.select();
                try { document.execCommand('copy'); done(); } catch (_) { /* nothing */ }
                area.remove();
              });
            });
            plan.appendChild(copy);
          }
          const reach = m.fromAttacks + m.fromAssassins;
          plan.appendChild(el('p', `rqum-mass__plan-end${reach >= m.cap ? ' is-full' : ''}`, reach >= m.cap
            ? `🎯 Their daily cap (${Math.round(m.cap)} units) is reached.`
            : `${Math.round(m.cap - reach)} units short of their daily cap (${Math.round(m.cap)}): ${Math.round((reach / Math.max(1, m.cap)) * 100)} % of it.`));
          cell.appendChild(plan);
        }
        // "🚀 Start mass": the mass of the ticked members (its order now) kept as the plan; the report
        // comes once their hits are read (📜 Masses, and on Discord).
        if (opts.massStart && Array.isArray(data.masses)) {
          const running = data.masses.find((x) => !x.ended && String(x.target_id) === tid);
          const bar = el('div', 'rqum-mass__start');
          const ahead = running?.scheduled && Date.parse(running.started_at) > Date.now();
          if (ahead) {
            const at = new Date(running.started_at);
            bar.appendChild(el('span', 'rqum-muted', `📅 Mass scheduled by ${running.started_by || '?'} for ${at.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}: hidden from the attack and spy lists from 24 hours before (📜 Masses, above). `));
            const said = massRsvpText(running);
            if (said) {
              const rs = el('span', 'rqum-mass__rsvp', said);
              rs.title = MASS_RSVP_TITLE;
              bar.appendChild(rs);
            }
          }
          // A scheduled mass whose time is past (not done): it can still take the order now as its plan.
          const late = running?.scheduled && !ahead && !running.done_at;
          if (running && !ahead) {
            bar.appendChild(el('span', 'rqum-muted', `${late ? '📅 Scheduled mass' : '⏳ Mass'} started by ${running.started_by || '?'} ${RQUM.formatAge(running.started_at)} ago: its report comes about 45 min after the last hit (📜 Masses, above). `));
          }
          if (!running || ahead || late) {
            const go = el('button', 'rqum-mass__start-btn', late ? '🚀 Start with the order now' : `🚀 Start mass on ${r.t.player_name || `#${tid}`}${ahead ? ' now' : ''}`);
            go.type = 'button';
            go.title = `Keeps this mass (the ticked members, what each does and the order now) to compare with what is done: a detailed report comes once the hits are read from everyone's logs, here and on Discord${ahead ? '. The scheduled mass starts now instead, with this order' : late ? '. The scheduled mass keeps its start and takes this order instead of the one it was scheduled with' : ''}`;
            go.addEventListener('click', async () => {
              if (!confirm(ahead
                ? `Start the mass on ${r.t.player_name} now, instead of at its scheduled time? Its order becomes the order now of the ticked members.`
                : late ? `Give the mass on ${r.t.player_name} the order now of the ticked members (its report is compared with it)?`
                : `Start a mass on ${r.t.player_name}? Its report (each member's hits, units killed, fort, cap) comes once the hits are read.`)) return;
              const n = r.lean?.now || r.now;
              const plan = {
                fewestTurns: !!r.lean?.now,
                total: Math.round(n.total), reach: Math.round(n.fromAttacks + n.fromAssassins), cap: Math.round(n.cap),
                fortStart: n.fortSim ? Math.round(n.fortSim.startHp) : null, fortEnd: n.fortSim ? Math.round(n.fortSim.endHp) : null, fortMax: r.fortMax || null,
                members: r.attackers.map((a) => a.name),
                roles: Object.fromEntries(r.attackers.filter((a) => a.role).map((a) => [a.name, a.role])),
                steps: n.steps.map((s) => ({ who: s.who, act: s.act, n: s.n, kills: Math.round(s.kills || 0), to: s.to != null ? Math.round(s.to) : null })),
              };
              go.disabled = true;
              try { await opts.massStart(tid, r.t.player_name, plan); } catch (err) { go.disabled = false; return opts.error?.(err.message); }
              RQUM.toast?.(`🚀 Mass on ${r.t.player_name} started: its report comes once the hits are read`);
              opts.reload?.();
            });
            bar.appendChild(go);
            // "📅 Schedule mass" (leaders and the admin): a day and time, the members who can hit them.
            if (opts.massSchedule && !running) {
              const sch = el('button', 'rqum-mass__sched-btn', schedOpen.has(tid) ? '📅 Schedule mass ▴' : '📅 Schedule mass');
              sch.type = 'button';
              sch.title = 'Pick a day, a time and the members: posted on Discord with a reminder 30 minutes before; the target is hidden from everyone\'s attack and spy lists from 24 hours before';
              sch.addEventListener('click', (e) => {
                e.stopPropagation();
                if (schedOpen.has(tid)) schedOpen.delete(tid); else schedOpen.set(tid, {});
                draw();
              });
              bar.appendChild(sch);
            }
          }
          cell.appendChild(bar);
          if (!running && opts.massSchedule && schedOpen.has(tid)) cell.appendChild(scheduleForm(r, tid));
        }
      }
      det.appendChild(cell);
      tr.addEventListener('click', () => {
        det.hidden = !det.hidden;
        if (det.hidden) openRows.delete(tid); else openRows.add(tid);
      });
      body.append(tr, det);
    }
    if (!rows.length) body.appendChild(el('tr')).appendChild(el('td', 'rqum-muted', 'No TGO player known to RQUM yet.'));
    const scroll = el('div', 'rqum-hit__scroll');
    scroll.appendChild(table);
    holder.appendChild(scroll);
  }
  draw();
  const about = el('details', 'rqum-hit__about');
  about.appendChild(el('summary', '', 'ℹ️ How is it worked out?'));
  for (const line of [
    'Only the attacks that win are in the masses (offense strictly above their defense): a lost attack kills almost nothing and costs the attacker units and turns. Such a member still counts for their sabotage and assassination.',
    'Columns. Def: their defense ("> X": only a minimum is known) and how old it is (orange past 24 h: spy them again). Attack: members whose offense beats it / members in range (10 levels either way). Ratio: the best offense ÷ defense among us. 🗡️ / 💥: members who can still assassinate / sabotage them today (spy offense strictly above their spy defense; once a day each, per member).',
    'Now: a mass right away. Each member makes the attacks they have left (5 a day on one target, less those of the last 24 h, from their logs; and only as many as their turns allow, 10 an attack), the assassinations and sabotages not used today; their cap is what is left of it after the units we already killed in 24 h; our hits of the last 24 h already wear their fort.',
    'Best: everyone in range with their 5 attacks, assassination and sabotage, their full cap and a fresh fort, from the time shown (24 h after our last hit on them; enough turns assumed). It is the column the list is sorted by.',
    `⏱️ Fewest turns (the box above the list): each order makes only the attacks needed to reach their cap. RQUM adds one attack at a time, the one killing the most at that point (the fort going down counts), until the cap; then takes back any attack the cap does without, and swaps two attacks for one while that still reaches it. Every assassination and sabotage is kept (not counted in the turns: ${MASS_TURNS} an attack). When the cap cannot be reached, every attack is needed and the order is the usual one.`,
    `Kills per attack (the game's formula): units × 0.01 × dominance × turn bonus (10 turns: 1.09) × fort protection ÷ 3.17, dominance = 1 + 4 (r − 1) ÷ (r + 3) with r = offense ÷ defense. A lost attack still kills a little when the offense is above 60 % of the defense.`,
    `Fort protection: 0.05 with a full fort, 0.10 at half, 0.25 at 0 HP (in straight lines between): the lower their fort, the more each attack kills. With their fort's maximum HP (a spy report or their profile), the mass is played hit by hit. Each attack hits the fort for 10 × turns × min(2, offense ÷ defense) × (1 + the member's Siege Workshop bonus), less after each hit on it in 24 h (÷ (1 + 0.15 × hits), at least half); a fort at 0 HP adds 0.05 % of their units per won attack. Without the maximum HP, the fort stays as it is now.`,
    `Assassination: the most of 6 to 11 units and the assassin's Spy Academy share of the target's biggest unit category (level 2: 0.04 %, 3: 0.07 %, 4: 0.11 %, 5+: 0.15 %; from their last spy report), at most 100, × 80 % intensity (Dexterity and Vigilance not known). Sabotage kills no unit: it hits the fort for the most of 400–750 and the saboteur's Siege Workshop share of its maximum HP (level 1: 10 % … 10: 30 %), ÷ (1 + the sabotages before in 24 h), at most 2,000, and blocks the next tick's income.`,
    `Cap: a defender loses at most 5 % of their units and ${MASS_DAY_CAP} in 24 h, all attacks and assassinations together: the goal of a mass is to reach it. After it, each attack won still kills about 1 unit per unit row of theirs (one type of one tier: the rows of their last spy report, or what a past mass report on them saw). The gauge shows how close each mass gets (orange from 70 %, green when reached; "≈": reached). Losses others gave them today are not known: their cap may be reached sooner.`,
    '📋 Order (under each target): the sabotages first, biggest Siege Workshops first (each next one does less); then the assassinations (they do not depend on the fort, and once their cap is reached one kills only 1 unit); then the attacks, first those who hit the fort hard for the units they kill (an attack\'s fort damage stops growing at a ratio of 2, its kills do not), the biggest ratios last, once the fort is down and their protection up. 📋 Copy puts the order in short (who, what, attacks, units) to paste on Discord. Each step shows the fort and the share of their cap reached. Without their fort\'s maximum HP the order changes nothing.',
    'To be more precise: a fresh spy report on them (their defense, spy defense, units, fort and its maximum HP: each target lists what it lacks under its line); every member playing with RQUM and opening the game now and then (their offense, turns, buildings and logs reach the database by themselves); our members\' Dexterity (not read yet). Never known: their Vigilance, the losses and fort hits other clans gave them today, the exact protection between the game\'s three points.',
    'Figures from RQUM: their defense, spy defense, fort and units from spy reports and profiles; our offense, spy offense, turns, Siege Workshop and Spy Academy from each member\'s own RQUM (every hour); what we did in 24 h from each member\'s Battle Logs and spy logs (every 30 minutes). The units counted are those of their last spy report (their army when there is none).',
  ]) about.appendChild(el('p', '', line));
  tgoPane.appendChild(about);
  return wrap;
};

// ---- Mass reports (Mass tab, 📜 Masses) --------------------------------------------------------
// The masses started and not settled yet (⏳, cancel), and the last reports worked out by the
// database from the members' logs (rqum_masses; supabase/schema.sql, mass_report): the totals,
// the cap reached, the plan against what was done, each member's figures, every hit in time.
// masses: rows of rqum_masses; opts.massCancel(id), opts.reload(), opts.error(message).
RQUM.massReportsView = (masses, opts = {}) => {
  const box = el('details', 'rqum-mass__reports');
  const running = masses.filter((m) => !m.ended);
  const done = masses.filter((m) => m.ended && m.report);
  box.open = running.length > 0;
  const ahead = running.filter((m) => m.scheduled && Date.parse(m.started_at) > Date.now()).length;
  box.appendChild(el('summary', '', `📜 Masses: ${ahead ? `📅 ${ahead} scheduled · ` : ''}${running.length - ahead ? `${running.length - ahead} running · ` : ''}${done.length} report${done.length === 1 ? '' : 's'}`));
  const k = (v) => RQUM.formatNumber(Math.round(Number(v) || 0));
  const time = (iso, sec = true) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) });
  const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const dur = (a, b) => {
    const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
    return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
  };
  if (!masses.length) box.appendChild(el('p', 'rqum-muted', 'No mass yet. "🚀 Start mass" under a target keeps its plan; a mass made without it (3 members or more, 8 attacks or more on one player) is found in the logs by itself. Its report comes about 45 minutes after the last hit.'));
  for (const m of running) {
    const line = el('div', 'rqum-mass__running');
    if (m.done_at) {
      // "✅ Mass done": the report as soon as every member of its plan had their logs read since.
      const waiting = Array.isArray(m.waiting) ? m.waiting : [];
      line.appendChild(el('span', '', `✅ ${m.target_name || `#${m.target_id}`}: done (${m.done_by || '?'}, ${RQUM.formatAge(m.done_at)} ago). Its report comes as soon as everyone's logs are read${waiting.length ? `: waiting for ${waiting.join(', ')} (their RQUM reads them within a minute while their game is open, from RQUM 1.4.4; ⟳ at the top of their RQUM window reads them now)` : ''}; on Discord 1 hour after the last hit at the latest.`));
    } else if (m.scheduled && Date.parse(m.started_at) > Date.now()) {
      // 📅 Scheduled: its time, who with; the target held out of the attack and spy lists from 24 h before.
      const at = new Date(m.started_at);
      const members = m.plan?.members || [];
      const holdAt = at.getTime() - 24 * 3600000;
      const hold = holdAt > Date.now()
        ? `In everyone's attack and spy lists until ${day(new Date(holdAt).toISOString())}, ${time(new Date(holdAt).toISOString(), false)} (24 h before), hidden from then`
        : 'Hidden from everyone\'s attack and spy lists until then';
      line.appendChild(el('span', '', `📅 ${m.target_name || `#${m.target_id}`}: ${day(m.started_at)}, ${time(m.started_at, false)} (in ${RQUM.formatAge(new Date(Date.now() - (at - Date.now())).toISOString())}), scheduled by ${m.started_by || '?'}${members.length ? ` · ${members.length} member${members.length === 1 ? '' : 's'}: ${members.join(', ')}` : ''}. ${hold}; a reminder on Discord 30 minutes before.`));
      const said = massRsvpText(m);
      if (said) {
        const rs = el('span', 'rqum-mass__rsvp', said);
        rs.title = MASS_RSVP_TITLE;
        line.appendChild(rs);
      }
    } else {
      line.appendChild(el('span', '', `⏳ ${m.target_name || `#${m.target_id}`}: started by ${m.started_by || '?'} ${RQUM.formatAge(m.started_at)} ago. Its report comes about 45 min after the last hit, once everyone's logs are read (no hit within 3 h: closed).`));
      if (opts.massDone) {
        const ok = el('button', 'rqum-mass__done-btn', '✅ Mass done');
        ok.type = 'button';
        ok.title = 'The mass is over: reads your logs now, and its report comes as soon as every member of it had their logs read, instead of 45 minutes after the last hit';
        const finish = async (absent) => {
          ok.disabled = true;
          ok.textContent = '⏳ Reading your logs…';
          try { await opts.massDone(m.id, absent); } catch (err) {
            ok.disabled = false;
            ok.textContent = '✅ Mass done';
            return opts.error?.(err.message);
          }
          opts.reload?.();
        };
        ok.addEventListener('click', () => {
          const members = Array.isArray(m.plan?.members) ? m.plan.members : [];
          if (!members.length) {
            if (confirm(`Is the mass on ${m.target_name} over? Your logs are read now and its report comes as soon as everyone's are.`)) finish([]);
            return;
          }
          // Who took part (all ticked): the report waits only for their logs.
          if (line.querySelector('.rqum-mass__who')) return;
          const who = el('div', 'rqum-mass__who');
          who.appendChild(el('span', 'rqum-muted', 'Who took part? Untick those who did not hit: the report will not wait for their logs. '));
          const boxes = members.map((n) => {
            const label = el('label', 'rqum-mass__who-one');
            const box = el('input');
            box.type = 'checkbox';
            box.checked = true;
            box.value = n;
            label.append(box, ` ${n}`);
            who.appendChild(label);
            return box;
          });
          const go = el('button', 'rqum-mass__done-btn', '✅ Confirm');
          go.type = 'button';
          go.addEventListener('click', () => { who.remove(); finish(boxes.filter((b) => !b.checked).map((b) => b.value)); });
          const back = el('button', 'rqum-link-btn', 'Cancel');
          back.type = 'button';
          back.addEventListener('click', () => who.remove());
          who.append(go, back);
          line.appendChild(who);
        });
        line.appendChild(ok);
      }
    }
    if (opts.massCancel) {
      const x = el('button', 'rqum-link-btn', '✕');
      x.type = 'button';
      x.title = 'Cancel this mass (who started it, a leader or the admin)';
      x.addEventListener('click', async () => {
        if (!confirm(`Cancel the mass on ${m.target_name}?`)) return;
        try { await opts.massCancel(m.id); } catch (err) { return opts.error?.(err.message); }
        opts.reload?.();
      });
      line.appendChild(x);
    }
    box.appendChild(line);
  }
  for (const m of done) {
    const r = m.report;
    const t = r.totals || {};
    const kills = (Number(t.killed) || 0) + (Number(t.assassinated) || 0);
    const cap = Math.max(0, (Number(r.cap) || 0) - (Number(r.before) || 0));
    // The cap seen reached in the hits (their kills collapsing): 100 %, whatever the estimate.
    const reached = RQUM.massCapReached(r.hits);
    const pct = reached ? 100 : cap ? Math.min(100, Math.round((kills / cap) * 100)) : 100;
    const one = el('details', 'rqum-mass__report');
    one.appendChild(el('summary', '', `💣 ${m.target_name || `#${m.target_id}`} · ${day(r.from)} ${time(r.from, false)} · ${t.attacks || 0} attacks · ${k(kills)} killed · cap ${reached ? 'reached ✅' : `${pct} %`}${m.auto ? ' · found in the logs' : ` · started by ${m.started_by}`}`));
    // The headline: when, who, how many; then what it did.
    one.appendChild(el('p', 'rqum-mass__report-when', `${day(r.from)}, ${time(r.from)} → ${time(r.to)} (${dur(r.from, r.to)}) · ${t.members || 0} member${t.members === 1 ? '' : 's'} · ${t.attacks || 0} attacks (${t.wins || 0} won)${t.sabotages ? ` · 💥 ${t.sabotages} sabotage${t.sabotages === 1 ? '' : 's'}` : ''}${t.assassinations ? ` · 🗡️ ${t.assassinations} assassination${t.assassinations === 1 ? '' : 's'}` : ''}`));
    const tiles = el('div', 'rqum-mass__report-tiles');
    const tile = (label, value, sub, cls = '') => {
      const d = el('div', `rqum-mass__tile ${cls}`);
      d.append(el('span', 'rqum-mass__tile-label', label), el('b', '', value));
      if (sub) d.appendChild(el('span', 'rqum-muted', sub));
      tiles.appendChild(d);
    };
    // Cap reached or not, the units killed, those after the cap, the sabotages, the units assassinated.
    tile('🎯 Their cap', reached ? 'reached ✅' : 'not reached', reached
      ? `at ${time(reached.at)} (${reached.who})${Number(r.before) ? ` · ${k(r.before)} killed before the mass` : ''}`
      : `${pct} % of ≈ ${k(cap)} (5 % of their units)${Number(r.before) ? ` · ${k(r.before)} killed before` : ''}`, reached ? 'is-full' : pct >= 70 ? 'is-near' : '');
    tile('⚔️ Units killed', k(kills), t.assassinated ? `${k(t.killed)} in attacks · ${k(t.assassinated)} assassinated` : '');
    tile('➕ Killed after cap', reached ? k(reached.bonus) : '—', reached ? 'the bonus once the cap is reached' : '');
    tile('💥 Sabotages', k(t.sabotages || 0), '');
    tile('🗡️ Assassinated', k(t.assassinated || 0), t.assassinations ? `in ${k(t.assassinations)} assassination${t.assassinations === 1 ? '' : 's'}` : '');
    // Their population on their profile before the first hit and after the last (rqum_masses' pop):
    // a first idea of their losses, from anyone, less the citizens they gained meanwhile.
    const pop = m.pop || {};
    if (pop.before && pop.after) {
      const lost = Number(pop.before.v) - Number(pop.after.v);
      tile('👥 Population', `${lost >= 0 ? '−' : '+'}${k(Math.abs(lost))}`, `${k(pop.before.v)} at ${time(pop.before.at, false)} → ${k(pop.after.v)} at ${time(pop.after.at, false)}`);
    } else {
      tile('👥 Population', '?', pop.before ? `${k(pop.before.v)} at ${time(pop.before.at, false)}: open their profile to see it after` : pop.after ? `${k(pop.after.v)} after, not seen before the mass` : 'not seen around the mass (their profile)');
    }
    one.appendChild(tiles);
    // 📣 Post to Discord again (a message lost, or the report changed since): who started it, a
    // leader or the admin (the database checks); once every 10 minutes.
    if (opts.massRepost) {
      const post = el('button', 'rqum-btn rqum-btn--inline', '📣 Post to Discord');
      post.type = 'button';
      post.title = 'Post this report on Discord again (who started it, a leader or the admin; once every 10 minutes)';
      post.addEventListener('click', async () => {
        if (!confirm(`Post the report of the mass on ${m.target_name} on Discord again?`)) return;
        post.disabled = true;
        try { await opts.massRepost(m.id); post.textContent = '📣 Posted ✓'; } catch (err) { post.disabled = false; opts.error?.(err.message); }
      });
      one.appendChild(post);
    }
    // Compared with its order: only a mass started with "🚀 Start mass" (its order now, of the ticked
    // members); a scheduled one's plan is the order as scheduled, which changes before the mass.
    const planned = new Map();
    const steps = !m.auto && !m.plan?.scheduled && Array.isArray(m.plan?.steps) ? m.plan.steps : null;
    for (const s of steps || []) {
      const p = planned.get(s.who) || { attacks: 0, sabo: 0, assa: 0, kills: 0 };
      if (s.act === 'attack') p.attacks += Number(s.n) || 0;
      else if (s.act === 'sabotage') p.sabo += 1;
      else if (s.act === 'assassinate') p.assa += 1;
      p.kills += Number(s.kills) || 0;
      planned.set(s.who, p);
    }
    if (steps) {
      const want = Number(m.plan.reach ?? m.plan.total) || 0;
      tiles.appendChild((() => {
        const d = el('div', `rqum-mass__tile ${kills >= want ? 'is-full' : ''}`);
        d.append(el('span', 'rqum-mass__tile-label', '📋 Vs the order'), el('b', '', `${k(kills)} / ~${k(want)}`),
          el('span', 'rqum-muted', `${want ? Math.round((kills / want) * 100) : 100} % of the units its order planned`));
        return d;
      })());
    }
    // Each member's figures (and what the order planned for them).
    const tbl = el('table', 'rqum-hit__table rqum-mass__report-table');
    const hr = el('tr');
    ['Member', 'Attacks', 'Killed', 'Lost', 'Gold', 'Fort', '💥', '🗡️', ...(steps ? ['📋 Planned'] : [])].forEach((h) => hr.appendChild(el('th', '', h)));
    tbl.appendChild(el('thead')).appendChild(hr);
    const tb = tbl.appendChild(el('tbody'));
    const planText = (p) => (p ? [p.attacks ? `⚔️ ${p.attacks}` : '', p.sabo ? '💥' : '', p.assa ? '🗡️' : '', p.kills ? `~${k(p.kills)}` : ''].filter(Boolean).join(' ') : '—');
    const shown = new Set();
    for (const x of r.members || []) {
      const row = el('tr');
      shown.add(x.name);
      const p = planned.get(x.name);
      const short = p && ((Number(x.attacks) || 0) < p.attacks || (Number(x.sabotages) || 0) < p.sabo || (Number(x.assassinations) || 0) < p.assa);
      row.append(el('td', '', x.name), el('td', '', x.attacks ? `${x.attacks} (${x.wins} W)` : '—'),
        el('td', '', k((Number(x.killed) || 0) + (Number(x.assassinated) || 0))), el('td', '', k(x.lost)), el('td', '', k(x.gold)),
        el('td', '', x.fort ? `−${k(x.fort)}${x.fort_approx ? '≈' : ''}` : '—'),
        el('td', '', x.sabotages ? String(x.sabotages) : ''), el('td', '', x.assassinations ? `${x.assassinations} (${k(x.assassinated)})` : ''));
      if (steps) row.appendChild(el('td', short ? 'is-loss' : '', planText(p)));
      tb.appendChild(row);
    }
    // In the order but nothing of theirs read.
    for (const [who, p] of planned) {
      if (shown.has(who)) continue;
      const row = el('tr', 'is-out');
      row.append(el('td', '', who), el('td', '', '—'), el('td', '', '—'), el('td', '', ''), el('td', '', ''), el('td', '', ''), el('td', '', ''), el('td', '', ''), el('td', 'is-loss', planText(p)));
      row.title = 'In the order, but no hit or spy operation of theirs read';
      tb.appendChild(row);
    }
    const scroll = el('div', 'rqum-hit__scroll');
    scroll.appendChild(tbl);
    one.appendChild(scroll);
    // Every hit and spy operation, in time.
    const events = [
      ...(r.hits || []).map((h) => ({ at: h.at, text: `${h.who}: ⚔️ ${h.won ? 'won' : 'lost'} · ${k(h.killed)} killed · ${k(h.lost)} lost${Number(h.gold) ? ` · ${k(h.gold)} gold` : ''}${h.fort != null ? ` · fort −${k(h.fort)}` : ''}`, won: h.won })),
      ...(r.ops || []).map((o) => ({ at: o.at, text: `${o.who}: ${o.kind === 'sabotage' ? '💥 sabotage' : `🗡️ assassination · ${k(o.units)} units`}`, won: true })),
    ].sort((a, b) => (a.at < b.at ? -1 : 1));
    if (events.length) {
      const tl = el('details', 'rqum-mass__timeline');
      tl.appendChild(el('summary', '', `⏱️ Hit by hit (${events.length})`));
      const ol = el('ol');
      let prev = null;
      for (const e of events) {
        const gap = prev ? Math.round((Date.parse(e.at) - Date.parse(prev)) / 1000) : 0;
        const li = el('li', e.won ? '' : 'is-loss', `${time(e.at)}${gap >= 60 ? ` (+${Math.floor(gap / 60)} min)` : ''} · ${e.text}`);
        ol.appendChild(li);
        prev = e.at;
      }
      tl.appendChild(ol);
      if (!(r.ops || []).length && (t.sabotages || t.assassinations)) tl.appendChild(el('p', 'rqum-muted', 'Sabotages and assassinations are counted by the hour for members on RQUM before 1.3.1: not in this list.'));
      one.appendChild(tl);
    }
    if ((r.stale || []).length) one.appendChild(el('p', 'rqum-mass__report-warn', `⚠️ Logs not read since the mass: ${r.stale.join(', ')} (their hits may be missing). Members without RQUM are never in a report.`));
    box.appendChild(one);
  }
  return box;
};

// ---- Mass tab: a mass on me -------------------------------------------------------------------
// "🛡️ Mass on me": the latest mass on the member, read from their logs (RQUM.warStats.massOnMe,
// game pages only), summed up here and posted to Discord on request.
// r: { from, to, hits: [{ at, who, player, held, gold, lost, killed, fort }],
//      ops: [{ at, who, kind, ok, units, of, fort }] }.
RQUM.massOnMeSummary = (r) => {
  const sum = (a, k) => a.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const sabos = r.ops.filter((o) => o.ok && o.kind === 'sabotage');
  const assas = r.ops.filter((o) => o.ok && o.kind === 'assassinate');
  const failed = r.ops.filter((o) => !o.ok && o.kind !== 'recon');
  const recons = r.ops.filter((o) => o.kind === 'recon');
  const by = new Map();
  for (const h of r.hits) {
    const a = by.get(h.player) || { who: h.who, attacks: 0, held: 0, gold: 0, lost: 0, killed: 0, fort: 0, first: h.at, last: h.at };
    a.attacks += 1; a.held += h.held ? 1 : 0; a.gold += h.gold || 0; a.lost += h.lost || 0; a.killed += h.killed || 0; a.fort += h.fort || 0; a.last = h.at;
    by.set(h.player, a);
  }
  const attackers = [...by.values()].sort((a, b) => b.gold - a.gold || b.lost - a.lost);
  const t = {
    attacks: r.hits.length, held: r.hits.filter((h) => h.held).length, attackers: attackers.length,
    gold: sum(r.hits, 'gold'), lost: sum(r.hits, 'lost'), killed: sum(r.hits, 'killed'),
    fortHits: sum(r.hits, 'fort'), fortUnknown: r.hits.filter((h) => h.fort == null).length,
    fortSabo: sum(sabos, 'fort'), assassinated: sum(assas, 'units'),
  };
  // Found by the database for a member on RQUM before 1.3.2: their sabotages and assassinations by
  // the hour only (no time, no fort damage).
  t.hourly = !!r.ops_hours && !r.ops?.length;
  if (t.hourly) t.assassinated += Number(r.ops_hours.assassinated) || 0;
  t.sabotages = t.hourly ? Number(r.ops_hours.sabotages) || 0 : sabos.length;
  t.assassinations = assas.length;
  t.unitsLost = t.lost + t.assassinated;
  t.fort = t.fortHits + t.fortSabo;
  const s = Math.max(0, Math.round((Date.parse(r.to) - Date.parse(r.from)) / 1000));
  t.duration = s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
  // The biggest single hit on the gold.
  t.topHit = [...r.hits].sort((a, b) => b.gold - a.gold)[0] || null;
  return { attackers, sabos, assas, failed, recons, t };
};

// The Discord text (description of the embed; the title comes from the server: "Mass on <member>").
RQUM.massOnMeText = (r) => {
  const { attackers, sabos, assas, failed, recons, t } = RQUM.massOnMeSummary(r);
  const k = (v) => RQUM.formatNumber(Math.round(Number(v) || 0));
  const ts = (iso, f) => `<t:${Math.floor(Date.parse(iso) / 1000)}:${f}>`;
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const lines = [
    `${ts(r.from, 'f')} → ${ts(r.to, 'T')} (${t.duration}) · ${pl(t.attackers, 'attacker')} · **${t.attacks}** attacks (${t.held} held)${sabos.length ? ` · 💥 ${pl(sabos.length, 'sabotage')}` : ''}${assas.length ? ` · 🗡️ ${pl(assas.length, 'assassination')}` : ''}`,
    `💀 **${k(t.unitsLost)}** units lost${t.assassinated ? ` (${k(t.lost)} in attacks · ${k(t.assassinated)} assassinated)` : ''} · ⚔️ ${k(t.killed)} of theirs killed`,
    `💰 **${k(t.gold)}** gold taken${t.topHit?.gold ? ` (biggest hit: ${t.topHit.who}, ${k(t.topHit.gold)})` : ''}`,
    `🏰 Fort −**${k(t.fort)}** HP${t.fortSabo ? ` (${k(t.fortHits)} from attacks · ${k(t.fortSabo)} from sabotages)` : ''}${t.fortUnknown ? ` (${t.fortUnknown} report${t.fortUnknown === 1 ? '' : 's'} not read)` : ''}`,
    '',
    ...attackers.map((a) => `**${a.who}**: ${a.attacks} atk${a.held ? ` (${a.held} held)` : ''} · ${k(a.gold)} gold · ${k(a.lost)} of mine killed · ${k(a.killed)} lost${a.fort ? ` · fort −${k(a.fort)}` : ''}`),
  ];
  const ops = [...sabos, ...assas, ...failed].sort((a, b) => (a.at < b.at ? -1 : 1));
  if (ops.length) {
    lines.push('', '🕵️ **Spy operations**');
    for (const o of ops) {
      lines.push(`${ts(o.at, 'T')} · ${o.who} · ${o.kind === 'sabotage' ? '💥 sabotage' : o.kind === 'assassinate' ? '🗡️ assassination' : o.kind}${o.ok
        ? (o.kind === 'sabotage' ? ` · fort −${k(o.fort)} HP, income blocked` : o.units ? ` · −${k(o.units)} units${o.of ? ` (${o.of})` : ''}` : '')
        : ' · stopped'}`);
    }
  }
  if (recons.length) lines.push(`👁️ ${pl(recons.length, 'recon')} on me around it`);
  return lines.join('\n');
};

// The button and the summary. opts.massOnMe() -> report or null; opts.massOnMePost(from, text);
// opts.error(message).
RQUM.massOnMeView = (opts = {}) => {
  const box = el('div', 'rqum-mass__onme');
  const btn = el('button', 'rqum-mass__onme-btn', '🛡️ Mass on me?');
  btn.type = 'button';
  btn.title = 'Reads your battle and spy logs of the last 24 hours and sums up the latest mass on you (8 attacks or more by 2 attackers or more hitting twice or more, no 15-minute gap)';
  const out = el('div', 'rqum-mass__onme-body');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    out.replaceChildren(el('p', 'rqum-muted', 'Reading your logs…'));
    let r;
    try { r = await opts.massOnMe(); } catch (err) {
      btn.disabled = false;
      out.replaceChildren();
      return opts.error?.(err.message);
    }
    btn.disabled = false;
    out.replaceChildren(r ? RQUM.massOnMeReport(r, opts) : el('p', 'rqum-muted', 'No mass on you in the last 24 hours (8 attacks or more by 2 attackers or more hitting twice or more, no 15-minute gap).'));
  });
  box.append(btn, out);
  return box;
};

RQUM.massOnMeReport = (r, opts = {}) => {
  const { attackers, sabos, assas, failed, recons, t } = RQUM.massOnMeSummary(r);
  const k = (v) => RQUM.formatNumber(Math.round(Number(v) || 0));
  const time = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const one = el('div', 'rqum-mass__report rqum-mass__onme-report');
  one.appendChild(el('p', 'rqum-mass__report-when', `🛡️ ${opts.member ? `${opts.member} massed` : 'Massed'}: ${day(r.from)}, ${time(r.from)} → ${time(r.to)} (${t.duration}) · ${pl(t.attackers, 'attacker')} · ${t.attacks} attacks (${t.held} held)${t.sabotages ? ` · 💥 ${pl(t.sabotages, 'sabotage')}` : ''}${assas.length ? ` · 🗡️ ${pl(assas.length, 'assassination')}` : ''}`));
  const tiles = el('div', 'rqum-mass__report-tiles');
  const tile = (label, value, sub) => {
    const d = el('div', 'rqum-mass__tile');
    d.append(el('span', 'rqum-mass__tile-label', label), el('b', '', value));
    if (sub) d.appendChild(el('span', 'rqum-muted', sub));
    tiles.appendChild(d);
  };
  tile('💀 Units lost', k(t.unitsLost), t.assassinated ? `${k(t.lost)} in attacks · ${k(t.assassinated)} assassinated` : '');
  tile('💰 Gold taken', k(t.gold), t.topHit?.gold ? `biggest: ${t.topHit.who}, ${k(t.topHit.gold)}` : '');
  tile('🏰 Fort', `−${k(t.fort)} HP`, `${t.fortSabo ? `${k(t.fortHits)} attacks · ${k(t.fortSabo)} sabotages` : ''}${t.fortUnknown ? ` (${t.fortUnknown} report${t.fortUnknown === 1 ? '' : 's'} not read)` : ''}`);
  tile('⚔️ Theirs killed', k(t.killed), `${t.held} of ${t.attacks} held`);
  one.appendChild(tiles);
  // Each attacker.
  const tbl = el('table', 'rqum-hit__table rqum-mass__report-table');
  const hr = el('tr');
  ['Attacker', 'Attacks', 'Gold', 'Mine killed', 'Theirs lost', 'Fort', 'When'].forEach((h) => hr.appendChild(el('th', '', h)));
  tbl.appendChild(el('thead')).appendChild(hr);
  const tb = tbl.appendChild(el('tbody'));
  for (const a of attackers) {
    const row = el('tr');
    row.append(el('td', '', a.who), el('td', '', a.held ? `${a.attacks} (${a.held} held)` : String(a.attacks)), el('td', '', k(a.gold)),
      el('td', '', k(a.lost)), el('td', '', k(a.killed)), el('td', '', a.fort ? `−${k(a.fort)}` : '—'),
      el('td', '', a.first === a.last ? time(a.first) : `${time(a.first)} → ${time(a.last)}`));
    tb.appendChild(row);
  }
  const scroll = el('div', 'rqum-hit__scroll');
  scroll.appendChild(tbl);
  one.appendChild(scroll);
  if (recons.length) one.appendChild(el('p', 'rqum-muted', `👁️ ${pl(recons.length, 'recon')} on you around it (${recons.map((o) => time(o.at)).join(', ')}).`));
  // Every hit and spy operation, in time.
  const events = [
    ...r.hits.map((h) => ({ at: h.at, loss: !h.held, text: `${h.who}: ⚔️ ${h.held ? 'held' : 'lost'} · ${k(h.lost)} of mine killed · ${k(h.killed)} of theirs${h.gold ? ` · ${k(h.gold)} gold` : ''}${h.fort ? ` · fort −${k(h.fort)}` : ''}` })),
    ...[...sabos, ...assas, ...failed].map((o) => ({ at: o.at, loss: o.ok, text: `${o.who}: ${o.kind === 'sabotage' ? '💥 sabotage' : o.kind === 'assassinate' ? '🗡️ assassination' : o.kind}${o.ok ? (o.kind === 'sabotage' ? ` · fort −${k(o.fort)} HP, income blocked` : o.units ? ` · −${k(o.units)} units${o.of ? ` (${o.of})` : ''}` : '') : ' · stopped'}` })),
  ].sort((a, b) => (a.at < b.at ? -1 : 1));
  const tl = el('details', 'rqum-mass__timeline');
  tl.appendChild(el('summary', '', `⏱️ Hit by hit (${events.length})`));
  const ol = el('ol');
  for (const e of events) ol.appendChild(el('li', e.loss ? 'is-loss' : '', `${time(e.at)} · ${e.text}`));
  tl.appendChild(ol);
  one.appendChild(tl);
  if (t.hourly && (t.sabotages || t.assassinated)) tl.appendChild(el('p', 'rqum-muted', `Their sabotages and assassinations are known by the hour only (RQUM before 1.3.2): ${t.sabotages} sabotage${t.sabotages === 1 ? '' : 's'}, ${k(r.ops_hours.assassinated)} units assassinated in the hours of the mass, not in this list.`));
  // 📣 Post to Discord: the text above (Discord shows the times in each reader's own time).
  if (opts.massOnMePost) {
    const bar = el('div', 'rqum-mass__start');
    const post = el('button', 'rqum-mass__start-btn', '📣 Post to Discord');
    post.type = 'button';
    post.title = 'Posts this summary in the RQUM Discord channel (once per mass)';
    post.addEventListener('click', async () => {
      if (!confirm('Post this summary of the mass on you to the RQUM Discord?')) return;
      post.disabled = true;
      try { await opts.massOnMePost(r.from, RQUM.massOnMeText(r)); } catch (err) {
        post.disabled = false;
        return opts.error?.(err.message);
      }
      post.textContent = '✅ Posted to Discord';
      RQUM.toast?.('📣 Mass summary posted to Discord');
    });
    bar.appendChild(post);
    one.appendChild(bar);
  }
  return one;
};

// "🛡️ Masses on us": the masses on our members the database found in their logs (rows of
// rqum_masses_taken: { member, first_hit, last_hit, settled, report }), newest first. One box: the
// totals, then three views (remembered in this browser): 📋 each mass (a click opens its
// summary), ⚔️ each attacker's totals, 🛡️ each member's. The "🛡️ Mass on me?" button in it too.
RQUM.massesTakenView = (rows, opts = {}) => {
  const box = el('details', 'rqum-mass__reports rqum-mass__taken');
  const k = (v) => RQUM.formatNumber(Math.round(Number(v) || 0));
  const when = (iso) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const masses = rows.filter((row) => Array.isArray(row.report?.hits)).map((row) => {
    const r = { ...row.report, ops: row.report.ops || [] };
    return { row, r, ...RQUM.massOnMeSummary(r) };
  });
  box.appendChild(el('summary', '', `🛡️ Masses on us: ${rows.length}${rows.length ? `, last on ${rows[0].member || '?'} ${RQUM.formatAge(rows[0].last_hit)} ago` : ''}`));
  if (opts.massOnMe) box.appendChild(RQUM.massOnMeView(opts));
  if (!masses.length) {
    box.appendChild(el('p', 'rqum-muted', 'None yet. A mass on a member (8 attacks or more by 2 attackers or more hitting twice or more, no gap over 15 minutes) is found in their logs by itself, once their RQUM read them (every 30 minutes while their game is open). Members without RQUM are never in it.'));
    return box;
  }
  // The totals of every mass listed.
  const all = masses.reduce((s, m) => ({ attacks: s.attacks + m.t.attacks, units: s.units + m.t.unitsLost, gold: s.gold + m.t.gold, fort: s.fort + m.t.fort, killed: s.killed + m.t.killed }),
    { attacks: 0, units: 0, gold: 0, fort: 0, killed: 0 });
  const oldest = masses[masses.length - 1].r.from;
  box.appendChild(el('p', 'rqum-mass__taken-total', `Since ${day(oldest)}: ${masses.length} mass${masses.length === 1 ? '' : 'es'} · ${k(all.attacks)} attacks · 💀 ${k(all.units)} units lost · 💰 ${k(all.gold)} gold · 🏰 −${k(all.fort)} HP · ⚔️ ${k(all.killed)} of theirs killed`));

  const VIEW_KEY = 'rqumMassTakenView';
  let view = 'masses';
  try { view = localStorage.getItem(VIEW_KEY) || 'masses'; } catch (_) { /* default */ }
  const tabs = el('div', 'rqum-mass__views');
  const body = el('div');
  const table = (heads, lines) => {
    const tbl = el('table', 'rqum-hit__table rqum-mass__report-table');
    const hr = el('tr');
    heads.forEach((h) => hr.appendChild(el('th', '', h)));
    tbl.appendChild(el('thead')).appendChild(hr);
    const tb = tbl.appendChild(el('tbody'));
    for (const cells of lines) {
      const tr = el('tr');
      cells.forEach((c) => tr.appendChild(el('td', '', c)));
      tb.appendChild(tr);
    }
    const scroll = el('div', 'rqum-hit__scroll');
    scroll.appendChild(tbl);
    return scroll;
  };
  const draw = () => {
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
    body.replaceChildren();
    if (view === 'attackers') {
      // Each attacker over every mass: in how many, their hits, what they took and killed.
      const by = new Map();
      for (const m of masses) {
        for (const h of m.r.hits) {
          const a = by.get(h.player) || { who: h.who, masses: new Set(), attacks: 0, held: 0, gold: 0, lost: 0, killed: 0, fort: 0, last: h.at };
          a.masses.add(m.row.id ?? m.r.from); a.attacks += 1; a.held += h.held ? 1 : 0; a.gold += h.gold || 0; a.lost += h.lost || 0; a.killed += h.killed || 0; a.fort += h.fort || 0;
          if (h.at > a.last) { a.last = h.at; a.who = h.who; }
          by.set(h.player, a);
        }
      }
      const list = [...by.values()].sort((a, b) => b.lost - a.lost || b.gold - a.gold);
      body.appendChild(table(['Attacker', 'Masses', 'Attacks', 'Mine killed', 'Gold', 'Theirs lost', 'Fort', 'Last'],
        list.map((a) => [a.who, String(a.masses.size), a.held ? `${a.attacks} (${a.held} held)` : String(a.attacks), k(a.lost), k(a.gold), k(a.killed), a.fort ? `−${k(a.fort)}` : '—', day(a.last)])));
    } else if (view === 'members') {
      // Each member massed: how often and what it cost them.
      const by = new Map();
      for (const m of masses) {
        const name = m.row.member || '?';
        const a = by.get(name) || { name, masses: 0, attacks: 0, units: 0, gold: 0, fort: 0, killed: 0, last: m.r.from };
        a.masses += 1; a.attacks += m.t.attacks; a.units += m.t.unitsLost; a.gold += m.t.gold; a.fort += m.t.fort; a.killed += m.t.killed;
        if (m.r.from > a.last) a.last = m.r.from;
        by.set(name, a);
      }
      const list = [...by.values()].sort((a, b) => b.masses - a.masses || b.units - a.units);
      body.appendChild(table(['Member', 'Masses', 'Attacks', 'Units lost', 'Gold lost', 'Fort', 'Theirs killed', 'Last'],
        list.map((a) => [a.name, String(a.masses), String(a.attacks), k(a.units), k(a.gold), a.fort ? `−${k(a.fort)}` : '—', k(a.killed), day(a.last)])));
    } else {
      for (const { row, r, t } of masses) {
        const one = el('details', 'rqum-mass__report');
        one.appendChild(el('summary', '', `🛡️ ${row.member || '?'} · ${when(r.from)} · ${t.attacks} attacks by ${t.attackers} · ${k(t.unitsLost)} units lost · ${k(t.gold)} gold${row.settled ? '' : ' · ⏳ may still grow'}`));
        // Drawn when opened.
        one.addEventListener('toggle', () => {
          if (!one.open || one.dataset.drawn) return;
          one.dataset.drawn = '1';
          // 📣 Post to Discord on my own masses only (the database posts as the key's owner).
          const mine = opts.massOnMePost && opts.myName && nameKey(row.member) === nameKey(opts.myName);
          one.appendChild(RQUM.massOnMeReport(r, { member: row.member, ...(mine ? { massOnMePost: opts.massOnMePost, error: opts.error } : {}) }));
        });
        body.appendChild(one);
      }
    }
  };
  for (const [key, label] of [['masses', '📋 Masses'], ['attackers', '⚔️ By attacker'], ['members', '🛡️ By member']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.view = key;
    b.addEventListener('click', () => {
      view = key;
      try { localStorage.setItem(VIEW_KEY, key); } catch (_) { /* not kept */ }
      draw();
    });
    tabs.appendChild(b);
  }
  box.append(tabs, body);
  draw();
  return box;
};

// ---- Active Time tab: when players play ------------------------------------------------------
// Every action RQUM knows with its hour, from the members' war statistics (rqum_war_clan):
// an enemy's attacks on any member (their activity), a member's own attacks, assassinations,
// sabotages and spy operations (theirs). Shown in my own time: a list with a 24-hour strip per
// player (darker = more actions), a click opens their week × hour heatmap and their usual hours.
// data: { members: rows of rqum_war_clan, tgo: Set of TGO ids, clan: Set of RQUM member ids }.
const ACTIVE_KEY = 'rqumActiveView';
// ---- Threats and Targets tabs ---------------------------------------------------------
// Threats: the players outside RQUM who can attack me: in range (10 levels either way) and their
// offense above my defense. Targets: the other way, those I can attack: in range and their
// defense under my offense. A button shows the others in range too (not enough, or not known).
// For each: the attacks in the last 24 h (theirs on me / mine on them: my Battle Logs, to the
// second) and when the next one is possible (5 a day on a target, each slot back 24 h after its
// attack).
// data: { players: rqum_players_table rows, me: { id, level, off, def }, attackers / attacked: my
// war stats' sections ({ id: { recent: [{ at }] } }) }; opts.pick(id, name) opens a card.
const RANGE_VIEWS = {
  threats: {
    mine: 'def', mineLabel: 'defense', theirs: 'total_offense', theirsLabel: 'Offense', hits: 'attackers',
    beats: (theirs, mine) => theirs > mine, ratio: (theirs, mine) => theirs / mine,
    head: (n, me, fmt) => `${n} player${n === 1 ? '' : 's'} outside RQUM can attack you: in range (levels ${me.level - 10} to ${me.level + 10}) and their offense above your defense of ${fmt}.`,
    none: 'Nobody: no player known to RQUM outside the alliance beats your defense.',
    unknown: 'Your level and defense are not known yet: open your Dashboard and your Battle Logs once with RQUM on.',
    others: 'offense too low or not known',
    titles: ['Their offense as last seen by RQUM', 'Their offense ÷ your defense', 'Their attacks on you in the last 24 hours (your Battle Logs), of 5', 'When their next attack on you is possible (5 a day on a target, each one back 24 h after it)',
      'Gold they took from you in the last 24 hours', 'Units in their attacks on you in the last 24 hours: theirs you killed / yours you lost'],
    goldSign: '−',
    total: (g, k, l) => `In the last 24 h, those in range took ${g} gold from you; you killed ${k} of their units and lost ${l}.`,
    note: 'Offense as last seen by RQUM (spy reports, profiles, battles): it may have grown since. Attacks on you from your own Battle Logs, read by RQUM every 30 minutes (⟳ reads them now).',
  },
  targets: {
    mine: 'off', mineLabel: 'offense', theirs: 'total_defense', theirsLabel: 'Defense', hits: 'attacked',
    beats: (theirs, mine) => mine > theirs, ratio: (theirs, mine) => mine / theirs,
    head: (n, me, fmt) => `${n} player${n === 1 ? '' : 's'} outside RQUM you can attack: in range (levels ${me.level - 10} to ${me.level + 10}) and their defense under your offense of ${fmt}.`,
    none: 'Nobody: no player known to RQUM outside the alliance has a defense under your offense.',
    unknown: 'Your level and offense are not known yet: open your Dashboard and the Attack page once with RQUM on.',
    others: 'defense too high or not known',
    titles: ['Their defense as last seen by RQUM ("> X": only a minimum is known)', 'Your offense ÷ their defense', 'Your attacks on them in the last 24 hours (your Battle Logs), of 5', 'When your next attack on them is possible (5 a day on a target, each one back 24 h after it)',
      'Gold you took from them in the last 24 hours', 'Units in your attacks on them in the last 24 hours: theirs you killed / yours you lost'],
    goldSign: '+',
    total: (g, k, l) => `In the last 24 h, you took ${g} gold from those in range; you killed ${k} of their units and lost ${l}.`,
    note: 'Defense as last seen by RQUM (spy reports, battles): it may have changed since; spy them before a big hit. Your attacks from your own Battle Logs, read by RQUM every 30 minutes (⟳ reads them now).',
  },
};
// The same for the spy operations (assassination, sabotage, recon): their spy offense against my spy
// defense, my spy offense against theirs. Spy operations on me are anonymous: no 24 h figures on
// that side; on mine, whether today's assassination and sabotage on them are still to do.
RANGE_VIEWS.spyThreats = {
  spy: true, mine: 'sdef', theirs: 'spy_offense', theirsLabel: 'Spy off',
  beats: (theirs, mine) => theirs > mine, ratio: (theirs, mine) => theirs / mine,
  head: (n, me, fmt) => `${n} player${n === 1 ? '' : 's'} outside RQUM can make spy operations on you (assassinate, sabotage, recon): in range and their spy offense above your spy defense of ${fmt}.`,
  none: 'Nobody: no player known to RQUM outside the alliance beats your spy defense.',
  unknown: 'Your level and spy defense are not known yet: open your Dashboard once with RQUM on.',
  others: 'spy offense too low or not known',
  titles: ['Their spy offense as last seen by RQUM', 'Their spy offense ÷ your spy defense'],
  note: 'Spy offense as last seen by RQUM (spy reports, profiles): it may have grown since. Spy operations on you are anonymous: who made them is not known.',
};
RANGE_VIEWS.spyTargets = {
  spy: true, mine: 'soff', theirs: 'spy_defense', theirsLabel: 'Spy def',
  beats: (theirs, mine) => mine > theirs, ratio: (theirs, mine) => mine / theirs,
  head: (n, me, fmt) => `${n} player${n === 1 ? '' : 's'} outside RQUM you can make spy operations on: in range and their spy defense under your spy offense of ${fmt}.`,
  none: 'Nobody: no player known to RQUM outside the alliance has a spy defense under your spy offense.',
  unknown: 'Your level and spy offense are not known yet: open your Dashboard once with RQUM on.',
  others: 'spy defense too high or not known',
  titles: ['Their spy defense as last seen by RQUM ("> X": only a minimum is known)', 'Your spy offense ÷ their spy defense', 'Your assassination (🗡️) and sabotage (💥) on them in the last 24 hours (once a day each): ✓ done, – still to do'],
  note: 'Spy defense as last seen by RQUM (spy reports, spy operations): it may have changed since. Your operations from your own spy logs, by the hour.',
};
const rangeShowAll = {};
function rangeView(kind, data, opts = {}) {
  const cfg = RANGE_VIEWS[kind];
  const wrap = el('div', 'rqum-threats');
  const { me } = data;
  const mine = me?.[cfg.mine];
  if (!me?.level || !mine) {
    wrap.appendChild(el('p', 'rqum-muted', cfg.unknown));
    return wrap;
  }
  const now = Date.now();
  const v = (s, k) => (s?.[k]?.v == null ? null : Number(s[k].v));
  const rows = [];
  for (const p of data.players || []) {
    const id = String(p.player_id);
    if (id === String(me.id)) continue;
    const st = p.stats || {};
    if (/rqum/i.test(String(st.clan?.v || ''))) continue;
    const level = v(st, 'level');
    if (level == null || Math.abs(level - me.level) > 10) continue;
    const theirs = v(st, cfg.theirs);
    // Only a minimum known ("> X", a defense from lost battles): never counted as beaten.
    const floor = theirs == null ? v(st, `${cfg.theirs}_floor`) : null;
    // The attacks in the last 24 h (theirs on me / mine on them), oldest first.
    const day = (data[cfg.hits]?.[id]?.recent || []).filter((e) => Date.parse(e.at) > now - 24 * 3600000);
    const hits = day.map((e) => Date.parse(e.at)).sort((a, b) => a - b);
    // Their gold, and the units, in these battles: an entry's gold is what its attacker took,
    // killed / lost the attacker's (attacks on me: they killed mine, lost theirs).
    const sum = (k) => day.reduce((s, e) => s + (Number(e[k]) || 0), 0);
    const gold = sum('gold');
    const myKills = kind === 'threats' ? sum('lost') : sum('killed');
    const myLosses = kind === 'threats' ? sum('killed') : sum('lost');
    const used = Math.min(hits.length, MASS_ATTACKS);
    // Next attack possible: now while attacks are left; else when the oldest of the last 5 is 24 h old.
    const next = hits.length < MASS_ATTACKS ? now : hits[hits.length - MASS_ATTACKS] + 24 * 3600000;
    const ratio = theirs ? cfg.ratio(theirs, mine) : null;
    // Spy targets: my assassination / sabotage on them in the last 24 h (by the hour).
    const ops = { assassinations: 0, sabotages: 0 };
    if (kind === 'spyTargets') {
      const from = new Date(now - 24 * 3600000).toISOString().slice(0, 13);
      for (const [h, x] of Object.entries(data.attacked?.[id]?.hours || {})) if (h >= from) { ops.assassinations += x.assassinations || 0; ops.sabotages += x.sabotages || 0; }
    }
    rows.push({ id, name: p.player_name || `#${id}`, clan: st.clan?.v, level, theirs, floor, ratio, can: theirs != null && cfg.beats(theirs, mine), hits, used, next, gold, myKills, myLosses, ops, seen: st[cfg.theirs]?.at || st[`${cfg.theirs}_floor`]?.at });
  }
  // Best ratio first (the strongest threats, the easiest targets).
  const byRatio = (a, b) => (b.ratio ?? -1) - (a.ratio ?? -1);
  const can = rows.filter((r) => r.can).sort(byRatio);
  const others = rows.filter((r) => !r.can).sort(byRatio);
  const time = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const inTime = (ms) => { const m = Math.ceil(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m}m`; };
  const head = el('p', 'rqum-muted', cfg.head(can.length, me, RQUM.formatNumber(mine)));
  const tot = (k) => rows.reduce((s, r) => s + r[k], 0);
  const dayTotal = tot('gold') || tot('myKills') || tot('myLosses')
    ? el('p', 'rqum-threats__total', cfg.total(RQUM.formatNumber(tot('gold')), RQUM.formatExact(tot('myKills')), RQUM.formatExact(tot('myLosses')))) : null;
  const table = (list) => {
    const t = el('table', 'rqum-table rqum-threats__table');
    const hr = el('tr');
    const cols = cfg.spy
      ? [['Player'], ['Lvl'], [cfg.theirsLabel, cfg.titles[0]], ['Ratio', cfg.titles[1]], ...(kind === 'spyTargets' ? [['Today', cfg.titles[2]]] : [])]
      : [['Player'], ['Lvl'], [cfg.theirsLabel, cfg.titles[0]], ['Ratio', cfg.titles[1]], ['24h', cfg.titles[2]], ['Gold', cfg.titles[4]], ['Units', cfg.titles[5]], ['Next', cfg.titles[3]]];
    for (const [h, title] of cols) {
      const th = el('th', '', h);
      if (title) th.title = title;
      hr.appendChild(th);
    }
    t.appendChild(hr);
    for (const r of list) {
      const tr = el('tr', r.can ? 'is-threat' : '');
      const name = el('td', 'rqum-list__name', RQUM.withClan(r.name, r.clan));
      name.style.cursor = 'pointer';
      name.addEventListener('click', () => opts.pick?.(r.id, r.name));
      const fig = el('td', '', r.theirs != null ? RQUM.formatNumber(r.theirs) : r.floor != null ? `> ${RQUM.formatNumber(r.floor)}` : '?');
      if (r.seen) fig.title = `Seen ${RQUM.formatAge(r.seen)} ago`;
      const ratio = el('td', r.can ? 'is-win' : '', r.ratio == null ? '–' : r.ratio.toFixed(2));
      if (cfg.spy) {
        tr.append(name, el('td', '', String(r.level)), fig, ratio);
        if (kind === 'spyTargets') tr.appendChild(el('td', '', `🗡️ ${r.ops.assassinations ? '✓' : '–'}  💥 ${r.ops.sabotages ? '✓' : '–'}`));
        t.appendChild(tr);
        continue;
      }
      const used = el('td', r.used >= MASS_ATTACKS ? 'is-full' : '', `${r.used}/${MASS_ATTACKS}`);
      if (r.hits.length) used.title = r.hits.map(time).join(', ');
      const next = el('td', '', r.next <= now ? 'now' : `${time(r.next)} (in ${inTime(r.next - now)})`);
      // Gold taken (red: from me, green: by me) and units killed / lost, in the last 24 h.
      const gold = el('td', r.gold ? (kind === 'threats' ? 'is-loss' : 'is-gain') : 'rqum-muted', r.gold ? `${cfg.goldSign}${RQUM.formatNumber(r.gold)}` : '–');
      const units = el('td', '', '');
      if (r.myKills || r.myLosses) units.append(el('span', 'is-gain', RQUM.formatExact(r.myKills)), ' / ', el('span', 'is-loss', RQUM.formatExact(r.myLosses)));
      else units.append(el('span', 'rqum-muted', '–'));
      units.title = `${RQUM.formatExact(r.myKills)} of theirs killed / ${RQUM.formatExact(r.myLosses)} of yours lost`;
      tr.append(name, el('td', '', String(r.level)), fig, ratio, used, gold, units, next);
      t.appendChild(tr);
    }
    return t;
  };
  const toggle = el('button', 'rqum-btn rqum-btn--inline', '');
  toggle.type = 'button';
  const othersBox = el('div');
  const draw = () => {
    toggle.textContent = rangeShowAll[kind] ? `Hide the ${others.length} others in range` : `Show the ${others.length} others in range (${cfg.others})`;
    othersBox.replaceChildren(...(rangeShowAll[kind] && others.length ? [table(others)] : []));
  };
  toggle.addEventListener('click', () => { rangeShowAll[kind] = !rangeShowAll[kind]; draw(); });
  draw();
  wrap.append(head, ...(dayTotal ? [dayTotal] : []), can.length ? table(can) : el('p', 'rqum-muted', cfg.none), toggle, othersBox, el('p', 'rqum-muted', cfg.note));
  wrap.dataset.count = String(can.length);
  return wrap;
}
RQUM.threatsView = (data, opts) => rangeView('threats', data, opts);

// FFA / 💰 Open members: who outside RQUM can still attack each of them now (as the Threats tab:
// in range, offense above their defense, fewer than 5 attacks on them in the last 24 h from
// their own Battle Logs). Being open is to give the gold to the clan rather than to an enemy:
// nobody outside left, nobody of the clan needs to take it. ids: member ids.
// -> Map id -> { known, hitters: [names] } (known false: their level or defense not known).
RQUM.ffaOutsideHitters = async (ids) => {
  const out = new Map();
  if (!ids.length) return out;
  const [players, clan, war] = await Promise.all([RQUM.send('playersTable'), RQUM.send('alliance'), RQUM.send('warClan')]);
  const all = players.ok ? players.data || [] : [];
  const members = new Map((clan.ok ? clan.data || [] : []).map((p) => [String(p.player_id), p.stats || {}]));
  const wars = new Map((war.ok ? war.data || [] : []).map((w) => [String(w.player_id), w.stats || {}]));
  const v = (s, k) => (s?.[k]?.v == null ? null : Number(s[k].v));
  const now = Date.now();
  for (const id of ids) {
    const st = members.get(String(id)) || all.find((p) => String(p.player_id) === String(id))?.stats || {};
    const level = v(st, 'level');
    const def = v(st, 'total_defense');
    if (level == null || def == null) { out.set(String(id), { known: false, hitters: [] }); continue; }
    const attackers = wars.get(String(id))?.attackers || {};
    const hitters = [];
    for (const p of all) {
      const ps = p.stats || {};
      if (/rqum/i.test(String(ps.clan?.v || ''))) continue;
      const lv = v(ps, 'level');
      const off = v(ps, 'total_offense');
      if (lv == null || Math.abs(lv - level) > 10 || off == null || off <= def) continue;
      const used = (attackers[String(p.player_id)]?.recent || []).filter((e) => Date.parse(e.at) > now - 24 * 3600000).length;
      if (used < MASS_ATTACKS) hitters.push(`${p.player_name} (${used}/${MASS_ATTACKS})`);
    }
    out.set(String(id), { known: true, hitters });
  }
  return out;
};
RQUM.targetsView = (data, opts) => rangeView('targets', data, opts);
RQUM.spyThreatsView = (data, opts) => rangeView('spyThreats', data, opts);
RQUM.spyTargetsView = (data, opts) => rangeView('spyTargets', data, opts);

RQUM.activeView = (data, opts = {}) => {
  let state = { who: 'tgo', days: 30, q: '' };
  try { state = { ...state, ...JSON.parse(localStorage.getItem(ACTIVE_KEY) || '{}') }; } catch (_) { /* storage off */ }
  // player id -> { name, hours: { "2026-11-15T18": n } }
  const players = new Map();
  const add = (id, name, h, n) => {
    if (!n) return;
    const p = players.get(id) || { id, name, hours: {} };
    if (name) p.name = name;
    p.hours[h] = (p.hours[h] || 0) + n;
    players.set(id, p);
  };
  for (const m of data.members || []) {
    const me = String(m.player_id);
    for (const [pid, p] of Object.entries(m.stats?.attackers || {})) {
      if (pid.startsWith('name:')) continue;
      for (const [h, v] of Object.entries(p.hours || {})) add(pid, p.name, h, v.attacks || 0);
    }
    for (const p of Object.values(m.stats?.attacked || {})) {
      for (const [h, v] of Object.entries(p.hours || {})) add(me, m.name, h, (v.attacks || 0) + (v.assassinations || 0) + (v.sabotages || 0));
    }
    // Spy operations: mine (recons, sabotages, assassinations) for me; their spies, caught (their
    // name is known) for them.
    for (const [pid, p] of Object.entries(m.stats?.spies || {})) {
      for (const [h, v] of Object.entries(p.hours || {})) {
        add(me, m.name, h, (v.reconWon || 0) + (v.reconLost || 0) + (v.opsWon || 0) + (v.opsLost || 0));
        if (!pid.startsWith('name:')) add(pid, p.name, h, (v.caught || 0) + (v.spiedMe || 0));
      }
    }
  }
  const wrap = el('div', 'rqum-active');
  wrap.appendChild(RQUM.freshLine(data.members, opts.reload));
  const bar = el('div', 'rqum-daily__bar');
  const who = el('select');
  for (const [k, label] of [['tgo', 'TGO'], ['clan', 'RQUM members'], ['all', 'Everyone known']]) who.appendChild(new Option(label, k));
  who.addEventListener('change', () => { state.who = who.value; draw(); });
  const days = el('select');
  for (const d of [7, 30, 90]) days.appendChild(new Option(`Last ${d} days`, String(d)));
  days.addEventListener('change', () => { state.days = Number(days.value); draw(); });
  const search = el('input');
  search.placeholder = 'Search a player';
  search.addEventListener('input', () => { state.q = search.value; draw(); });
  bar.append(who, days, search);
  const legend = el('div', 'rqum-active__hours');
  for (let h = 0; h < 24; h++) legend.appendChild(el('span', '', h % 3 === 0 ? String(h) : ''));
  const list = el('div', 'rqum-active__list');
  const detail = el('div', 'rqum-active__detail');
  wrap.append(bar, detail, list);
  wrap.appendChild(el('p', 'rqum-muted rqum-daily__note', 'Hours in your own time. From the members\' Battle Logs and spy logs read by their RQUM: an enemy\'s activity is their attacks on us and their spies we caught (a spy who gets through is anonymous; what they do to other clans is not seen), a member\'s is their own attacks and spy operations. The more actions, the darker. A few actions say little: the number of actions is shown on each line.'));

  // One player's actions over the period: by hour of the day (24) and by weekday × hour (7 × 24).
  function profile(p) {
    const from = new Date(Date.now() - state.days * 86400000).toISOString().slice(0, 13);
    const byHour = new Array(24).fill(0);
    const byDay = Array.from({ length: 7 }, () => new Array(24).fill(0));
    let total = 0;
    let last = null;
    for (const [h, n] of Object.entries(p.hours)) {
      if (h < from) continue;
      const d = new Date(`${h}:00:00Z`);
      byHour[d.getHours()] += n;
      byDay[(d.getDay() + 6) % 7][d.getHours()] += n;
      total += n;
      if (!last || h > last) last = h;
    }
    return { byHour, byDay, total, last };
  }
  // Their usual hours: the hours holding most of their actions, as ranges ("18:00–23:00").
  function usual(byHour) {
    const total = byHour.reduce((a, b) => a + b, 0);
    if (!total) return '';
    const sorted = byHour.map((n, h) => [h, n]).sort((a, b) => b[1] - a[1]);
    const keep = new Set();
    let sum = 0;
    for (const [h, n] of sorted) { if (sum >= total * 0.7 || !n) break; keep.add(h); sum += n; }
    // A single quiet hour between two busy ones is part of the same stretch.
    for (let h = 0; h < 24; h++) if (!keep.has(h) && keep.has((h + 23) % 24) && keep.has((h + 1) % 24)) keep.add(h);
    // Runs of kept hours; one running past midnight joins its two ends.
    const segs = [];
    let start = null;
    for (let h = 0; h <= 24; h++) {
      const on = h < 24 && keep.has(h);
      if (on && start == null) start = h;
      if (!on && start != null) { segs.push([start, h]); start = null; }
    }
    if (segs.length > 1 && segs[0][0] === 0 && segs[segs.length - 1][1] === 24) segs[segs.length - 1][1] = 24 + segs.shift()[1];
    const t = (h) => `${String(h % 24).padStart(2, '0')}:00`;
    return segs.map(([a, b]) => `${t(a)}–${t(b)}`).join(', ');
  }
  const shade = (n, max) => (n ? `rgba(212,162,76,${(0.15 + 0.85 * (n / max)).toFixed(2)})` : 'rgba(255,255,255,.04)');

  function showDetail(p) {
    const pr = profile(p);
    const max = Math.max(1, ...pr.byDay.flat());
    const box = el('div', 'rqum-active__card');
    const close = el('button', 'rqum-link-btn', '✕');
    close.type = 'button';
    close.addEventListener('click', () => detail.replaceChildren());
    const name = el('button', 'rqum-link-btn rqum-active__name', p.name || `#${p.id}`);
    name.type = 'button';
    name.addEventListener('click', () => opts.pick?.(p.id, p.name));
    const head = el('div', 'rqum-active__head');
    head.append(name, el('span', 'rqum-muted', ` ${pr.total} action${pr.total === 1 ? '' : 's'}${pr.last ? ` · last ${RQUM.formatAge(`${pr.last}:00:00Z`)} ago` : ''}`), close);
    box.appendChild(head);
    if (pr.total) box.appendChild(el('p', 'rqum-active__usual', `🕒 Usually active: ${usual(pr.byHour)}`));
    const grid = el('div', 'rqum-active__grid');
    grid.appendChild(el('span'));
    for (let h = 0; h < 24; h++) grid.appendChild(el('span', 'rqum-active__hlabel', h % 3 === 0 ? String(h) : ''));
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach((d, i) => {
      grid.appendChild(el('span', 'rqum-active__dlabel', d));
      for (let h = 0; h < 24; h++) {
        const n = pr.byDay[i][h];
        const c = el('span', 'rqum-active__cell');
        c.style.background = shade(n, max);
        c.title = `${d} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00: ${n} action${n === 1 ? '' : 's'}`;
        grid.appendChild(c);
      }
    });
    box.appendChild(grid);
    detail.replaceChildren(box);
  }

  function draw() {
    try { localStorage.setItem(ACTIVE_KEY, JSON.stringify(state)); } catch (_) { /* storage off */ }
    who.value = state.who;
    days.value = String(state.days);
    if (search.value !== state.q) search.value = state.q;
    const q = state.q.trim().toLowerCase();
    const rows = [...players.values()]
      .filter((p) => state.who === 'all' || (state.who === 'tgo' ? data.tgo?.has(p.id) : data.clan?.has(p.id)))
      .filter((p) => !q || String(p.name || '').toLowerCase().includes(q))
      .map((p) => ({ p, pr: profile(p) }))
      .filter((r) => r.pr.total)
      .sort((a, b) => b.pr.total - a.pr.total);
    list.replaceChildren(el('div', 'rqum-active__row rqum-active__legend'));
    list.firstChild.append(el('span'), legend.cloneNode(true), el('span'));
    for (const { p, pr } of rows) {
      const row = el('div', 'rqum-active__row');
      const max = Math.max(1, ...pr.byHour);
      const strip = el('span', 'rqum-active__strip');
      pr.byHour.forEach((n, h) => {
        const c = el('span', 'rqum-active__cell');
        c.style.background = shade(n, max);
        c.title = `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00: ${n} action${n === 1 ? '' : 's'}`;
        strip.appendChild(c);
      });
      const name = el('span', 'rqum-active__label', p.name || `#${p.id}`);
      name.title = `Usually active: ${usual(pr.byHour)}`;
      row.append(name, strip, el('span', 'rqum-active__count', String(pr.total)));
      row.addEventListener('click', () => showDetail(p));
      list.appendChild(row);
    }
    if (!rows.length) list.appendChild(el('p', 'rqum-muted', 'No action known for these players in this period.'));
  }
  draw();
  return wrap;
};

// ---- War Room tab: the TGO tally of the day, records, who gets farmed ------------------------
// From the members' war statistics (rqum_war_clan: each member's Battle Logs and spy logs read by
// their RQUM, by the hour; their best single battles). Days are the viewer's own days.
// data: { members: rows of rqum_war_clan, tgo: Set of TGO ids, clan: Set of RQUM member ids }.
const WAR_KEY = 'rqumWarRoom2';
RQUM.warRoomView = (data, opts = {}) => {
  let state = { part: 'tally', tgo: true, days: 1 };
  try { state = { ...state, ...JSON.parse(localStorage.getItem(WAR_KEY) || '{}') }; } catch (_) { /* storage off */ }
  const members = data.members || [];
  const isTgo = (pid) => data.tgo?.has(String(pid));
  const localDay = (h) => {
    const d = new Date(`${h}:00:00Z`);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const todayKey = localDay(new Date().toISOString().slice(0, 13));
  const n = (v) => RQUM.formatNumber(Math.round(v || 0));
  const x = (v) => RQUM.formatExact(Math.round(v || 0));
  const name = (m) => m.name || `#${m.player_id}`;
  const bars = (title, rows, fmt = n) => {
    const b = el('div', 'rqum-hit__bars');
    b.appendChild(el('div', 'rqum-hit__chart-title', title));
    const max = Math.max(1, ...rows.map((r) => r.v));
    for (const r of rows) {
      const line = el('div', 'rqum-hit__bar');
      const track = el('span', 'rqum-hit__bar-track');
      const fill = el('span', 'rqum-hit__bar-fill');
      fill.style.width = `${Math.max(2, (r.v / max) * 100)}%`;
      track.appendChild(fill);
      line.title = r.title || `${r.name}: ${x(r.v)}`;
      line.append(el('span', 'rqum-hit__bar-name', r.name), track, el('span', 'rqum-hit__bar-v', fmt(r.v)));
      b.appendChild(line);
    }
    if (!rows.length) b.appendChild(el('p', 'rqum-muted', 'Nothing yet.'));
    return b;
  };
  const tiles = (items) => {
    const t = el('div', 'rqum-hit__tiles');
    for (const [label, value, title, color] of items) {
      const tile = el('div', 'rqum-hit__tile');
      tile.title = title || '';
      const v = el('strong', '', value);
      if (color) v.style.color = color;
      tile.append(el('span', 'rqum-hit__tile-label', label), v);
      t.appendChild(tile);
    }
    return t;
  };

  // Each member's figures by local day: what they did (attacked) and what they took (attackers).
  // opponent filter: TGO only or everyone.
  function byDay(m, onlyTgo) {
    const days = {};
    const day = (d) => (days[d] ??= { attacks: 0, wins: 0, gold: 0, killed: 0, lost: 0, assassinated: 0, sabotages: 0, hitsIn: 0, goldLost: 0, lostIn: 0, killedIn: 0 });
    for (const [pid, p] of Object.entries(m.stats?.attacked || {})) {
      if (onlyTgo && !isTgo(pid)) continue;
      for (const [h, v] of Object.entries(p.hours || {})) {
        const o = day(localDay(h));
        o.attacks += v.attacks || 0; o.wins += v.wins || 0; o.gold += v.gold || 0; o.killed += v.killed || 0; o.lost += v.lost || 0;
        o.assassinated += v.assassinated || 0; o.sabotages += v.sabotages || 0;
      }
    }
    // Their attacks on us: "killed" = our units they killed, "lost" = theirs we killed defending.
    for (const [pid, p] of Object.entries(m.stats?.attackers || {})) {
      if (onlyTgo && !isTgo(pid)) continue;
      for (const [h, v] of Object.entries(p.hours || {})) {
        const o = day(localDay(h));
        o.hitsIn += v.attacks || 0; o.goldLost += v.gold || 0; o.lostIn += v.killed || 0; o.killedIn += v.lost || 0;
      }
    }
    return days;
  }

  const wrap = el('div', 'rqum-war-room');
  wrap.appendChild(RQUM.freshLine(data.members, opts.reload));
  // The parts and the periods as the Ranking tab's buttons.
  const bar = el('div', 'rqum-war-room__bar');
  const parts = el('div', 'rqum-ranking__tabs');
  for (const [k, label] of [['tally', '⚔️ TGO today'], ['bounties', '🎯 Bounties'], ['records', '🏆 Records'], ['farmed', '🌾 Farmed']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.p = k;
    b.addEventListener('click', () => { state.part = k; draw(); });
    parts.appendChild(b);
  }
  const tgoBox = el('input');
  tgoBox.type = 'checkbox';
  tgoBox.addEventListener('change', () => { state.tgo = tgoBox.checked; draw(); });
  const tgoLabel = el('label', 'rqum-daily__tgo');
  tgoLabel.append(tgoBox, ' TGO only');
  const days = el('div', 'rqum-ranking__tabs rqum-war-room__days');
  for (const [d, label] of [[1, '1 day'], [7, '7 days'], [30, '30 days'], [0, 'All time']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.d = String(d);
    b.title = d ? `The last ${d === 1 ? '24 hours' : `${d} days`}` : 'Everything RQUM has read';
    b.addEventListener('click', () => { state.days = d; draw(); });
    days.appendChild(b);
  }
  bar.append(parts, days, tgoLabel);
  const view = el('div');
  wrap.append(bar, view);
  wrap.appendChild(el('p', 'rqum-muted rqum-daily__note', 'From each member\'s Battle Logs and spy logs, read by their RQUM (every 30 min while the game is open): members without RQUM are missing. Days are your own days (midnight to midnight).'));

  // ⚔️ The TGO tally of the day, the days before as a chart, and today's members.
  function tally() {
    const perDay = {};
    const today = [];
    for (const m of members) {
      const d = byDay(m, true);
      for (const [k, o] of Object.entries(d)) {
        const t = (perDay[k] ??= { attacks: 0, wins: 0, gold: 0, killed: 0, lost: 0, assassinated: 0, sabotages: 0, hitsIn: 0, goldLost: 0, lostIn: 0, killedIn: 0 });
        for (const f of Object.keys(t)) t[f] += o[f];
      }
      if (d[todayKey]) today.push({ m, o: d[todayKey] });
    }
    const t = perDay[todayKey] || { attacks: 0, wins: 0, gold: 0, killed: 0, lost: 0, assassinated: 0, sabotages: 0, hitsIn: 0, goldLost: 0, lostIn: 0, killedIn: 0 };
    const kills = t.killed + t.killedIn + t.assassinated;
    const losses = t.lost + t.lostIn;
    const out = [el('div', 'rqum-hit__chart-title', `⚔️ Against TGO today (${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' })})`)];
    out.push(tiles([
      ['Attacks', `${t.wins}W / ${t.attacks}`, 'Our attacks on TGO, won / total'],
      ['TGO units killed', n(kills), `${x(t.killed)} in our attacks, ${x(t.killedIn)} defending, ${x(t.assassinated)} assassinated`, '#22c55e'],
      ['Our units lost', n(losses), `${x(t.lost)} in our attacks, ${x(t.lostIn)} in theirs`, '#ef4444'],
      ['K/D', losses ? (kills / losses).toFixed(2) : kills ? '∞' : '—', 'TGO units killed ÷ our units lost', kills >= losses ? '#22c55e' : '#ef4444'],
      ['Gold taken', n(t.gold), `Gold we looted from TGO: ${x(t.gold)}`, '#facc15'],
      ['Gold lost', n(t.goldLost), `Gold TGO looted from us: ${x(t.goldLost)}`, '#ef4444'],
      ['Their attacks', String(t.hitsIn), 'TGO attacks on us today'],
      ['Sabotages', String(t.sabotages), 'Our successful sabotages on TGO today'],
    ]));
    // Day by day: TGO units killed (our attacks, defending, assassinations), the last 30 days.
    let run = 0;
    const keys = Object.keys(perDay).sort().slice(-30);
    const series = keys.map((k) => ({ hour: `${k}T12:00:00`, v: (run += perDay[k].killed + perDay[k].killedIn + perDay[k].assassinated) }));
    const chart = el('div', 'rqum-hit__chart');
    chart.append(el('div', 'rqum-hit__chart-title', 'TGO units killed, day by day (added up)'), RQUM.historyChart(series));
    out.push(chart);
    out.push(bars('🏅 Today against TGO: units killed by member', today.map(({ m, o }) => ({ name: name(m), v: o.killed + o.killedIn + o.assassinated, title: `${name(m)}: ${x(o.killed)} in attacks, ${x(o.killedIn)} defending, ${x(o.assassinated)} assassinated; ${o.wins}W / ${o.attacks} attacks, ${x(o.gold)} gold` })).filter((r) => r.v).sort((a, b) => b.v - a.v)));
    return out;
  }

  // 🎯 Bounties: running ones (live ranking, time left) and the last ones; a leader or the admin
  // sets one (a player, 6 / 12 / 24 h, a note) and may cancel a running one.
  function bounties() {
    const out = [];
    if (data.canSet && opts.bountyCreate) {
      const form = el('form', 'rqum-hit__add');
      const input = el('input');
      input.placeholder = 'Set a bounty: player name';
      input.autocomplete = 'off';
      const hours = el('select');
      for (const h of [6, 12, 24]) hours.appendChild(new Option(`${h} h`, String(h)));
      hours.value = '12';
      const note = el('input', 'rqum-hit__note');
      note.placeholder = 'Note (optional)';
      note.maxLength = 200;
      const found = el('ul', 'rqum-list rqum-hit__found');
      let ticket = 0;
      let timer = null;
      input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const q = input.value.trim();
          const mine = ++ticket;
          found.replaceChildren();
          if (q.length < 2) return;
          const rows = await opts.search(q).catch(() => []);
          if (mine !== ticket) return;
          for (const p of (rows || []).slice(0, 8)) {
            const li = el('li', 'rqum-list__item');
            const b = el('button', 'rqum-link-btn', RQUM.withClan(p.player_name || `#${p.player_id}`, p.clan));
            b.type = 'button';
            b.addEventListener('click', async () => {
              if (!confirm(`Set a ${hours.value} h bounty on ${p.player_name}? It is announced on Discord.`)) return;
              try { await opts.bountyCreate(p.player_id, p.player_name, Number(hours.value), note.value); } catch (err) { return opts.error?.(err.message); }
              RQUM.toast?.(`🎯 Bounty on ${p.player_name} for ${hours.value} h`);
              opts.reload?.();
            });
            li.appendChild(b);
            found.appendChild(li);
          }
          if (!found.children.length) found.appendChild(el('li', 'rqum-muted', 'Nobody found in the RQUM database.'));
        }, 300);
      });
      form.addEventListener('submit', (e) => e.preventDefault());
      form.append(input, hours, note);
      out.push(form, found);
    }
    const list = data.bounties || [];
    if (!list.length) out.push(el('p', 'rqum-muted', data.canSet ? 'No bounty yet: set one above.' : 'No bounty yet: the leaders set them.'));
    for (const b of list) {
      const box = el('div', `rqum-bounty${b.ended ? ' is-ended' : ''}`);
      const head = el('div', 'rqum-bounty__head');
      const who = el('strong', '', `🎯 ${b.target_name || `#${b.target_id}`}`);
      const left = Date.parse(b.ends_at) - Date.now();
      const time = b.ended
        ? `ended ${new Date(b.ends_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
        : left > 0 ? `${Math.floor(left / 3600000)}h${String(Math.floor((left % 3600000) / 60000)).padStart(2, '0')} left` : 'ending (final ranking soon)';
      head.append(who, el('span', 'rqum-muted', ` · ${time} · set by ${b.created_by || '?'}`));
      if (!b.ended && data.canSet && opts.bountyCancel) {
        const x = el('button', 'rqum-link-btn', '✕');
        x.type = 'button';
        x.title = 'Cancel this bounty';
        x.addEventListener('click', async () => {
          if (!confirm(`Cancel the bounty on ${b.target_name}?`)) return;
          try { await opts.bountyCancel(b.id); } catch (err) { return opts.error?.(err.message); }
          opts.reload?.();
        });
        head.appendChild(x);
      }
      box.appendChild(head);
      if (b.note) box.appendChild(el('div', 'rqum-hit__notetext', `📝 ${b.note}`));
      const res = Array.isArray(b.results) ? b.results : [];
      if (!res.length) box.appendChild(el('p', 'rqum-muted', 'No hit yet (members\' logs are read every 30 minutes).'));
      else {
        const t = el('table', 'rqum-hit__table');
        const h = el('tr');
        ['', 'Member', 'Killed', 'Gold', 'Attacks'].forEach((c) => h.appendChild(el('th', '', c)));
        t.appendChild(el('thead')).appendChild(h);
        const tb = t.appendChild(el('tbody'));
        res.forEach((r, i) => {
          const tr = el('tr');
          tr.append(el('td', '', ['🥇', '🥈', '🥉'][i] || String(i + 1)), el('td', '', r.name || `#${r.player_id}`), el('td', '', n(r.killed)), el('td', '', n(r.gold)), el('td', '', `${r.wins ?? 0}W / ${r.attacks ?? 0}`));
          tb.appendChild(tr);
        });
        box.appendChild(t);
      }
      out.push(box);
    }
    out.push(el('p', 'rqum-muted rqum-daily__note', 'Most units killed wins (then gold), from the members\' Battle Logs read by their RQUM, to the hour. Announced on Discord when it starts and when it ends (about 35 minutes after, once everyone\'s last hits are read).'));
    return out;
  }

  // 🏆 Records: the best day of each member (K/D, gold, kills) and the best single battles.
  function records() {
    const from = state.days ? new Date(Date.now() - state.days * 86400000) : null;
    const fromKey = from ? `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}` : '';
    const dayRec = { kd: [], gold: [], kills: [] };
    const battleRec = { kills: [], gold: [] };
    for (const m of members) {
      for (const [k, o] of Object.entries(byDay(m, state.tgo))) {
        if (k < fromKey) continue;
        const kills = o.killed + o.killedIn;
        const losses = o.lost + o.lostIn;
        const label = new Date(`${k}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        // A K/D needs some fighting to mean something: 5 attacks or more that day.
        if (o.attacks >= 5) dayRec.kd.push({ name: `${name(m)} · ${label}`, v: losses ? kills / losses : kills, title: `${name(m)}, ${label}: ${x(kills)} killed / ${x(losses)} lost in ${o.attacks} attacks` });
        dayRec.gold.push({ name: `${name(m)} · ${label}`, v: o.gold, title: `${name(m)}, ${label}: ${x(o.gold)} gold in ${o.attacks} attacks` });
        dayRec.kills.push({ name: `${name(m)} · ${label}`, v: kills, title: `${name(m)}, ${label}: ${x(kills)} units killed` });
      }
      // Single battles: the last ones kept with each opponent (their 10 latest), and the best ones
      // kept since 1.2.1 (stats.best, from 1.3.0).
      const seen = new Set();
      const consider = (pid, pname, ev) => {
        if (!ev?.at || (state.tgo && !isTgo(pid)) || (from && Date.parse(ev.at) < from.getTime())) return;
        const key = `${pid}|${ev.at}`;
        if (seen.has(key)) return;
        seen.add(key);
        const when = new Date(ev.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        battleRec.kills.push({ name: `${name(m)} → ${pname}`, v: ev.killed || 0, title: `${name(m)} attacked ${pname} on ${when}: ${x(ev.killed)} units killed, ${x(ev.gold)} gold` });
        battleRec.gold.push({ name: `${name(m)} → ${pname}`, v: ev.gold || 0, title: `${name(m)} attacked ${pname} on ${when}: ${x(ev.gold)} gold, ${x(ev.killed)} units killed` });
      };
      for (const [pid, p] of Object.entries(m.stats?.attacked || {})) for (const ev of p.recent || []) consider(pid, p.name || `#${pid}`, ev);
      for (const b of Object.values(m.stats?.best || {})) consider(b.player, b.name || `#${b.player}`, b);
    }
    const top = (list) => list.filter((r) => r.v).sort((a, b) => b.v - a.v).slice(0, 10);
    const two = el('div', 'rqum-hit__two');
    two.append(
      bars('📈 Best K/D in a day (5 attacks or more)', top(dayRec.kd), (v) => v.toFixed(2)),
      bars('💰 Most gold stolen in a day', top(dayRec.gold)),
      bars('☠️ Most units killed in a day', top(dayRec.kills)),
      bars('⚔️ Most kills in a single battle', top(battleRec.kills)),
      bars('🪙 Most gold in a single battle', top(battleRec.gold)),
    );
    return [two, el('p', 'rqum-muted rqum-daily__note', 'Single battles: each member\'s latest battles with each opponent, and their best battles kept by RQUM from 1.3.0 on.')];
  }

  // 🌾 Farmed: the members attacked the most and by whom; the players we farm the most.
  function farmed() {
    const from = state.days ? new Date(Date.now() - state.days * 86400000).toISOString().slice(0, 13) : '';
    const victims = [];
    const farmedByUs = {};
    for (const m of members) {
      const by = {};
      let hits = 0;
      let gold = 0;
      let lost = 0;
      for (const [pid, p] of Object.entries(m.stats?.attackers || {})) {
        if (state.tgo && !isTgo(pid)) continue;
        for (const [h, v] of Object.entries(p.hours || {})) {
          if (h < from) continue;
          hits += v.attacks || 0; gold += v.gold || 0; lost += v.killed || 0;
          const o = (by[pid] ??= { name: p.name || `#${pid}`, hits: 0, gold: 0 });
          o.hits += v.attacks || 0; o.gold += v.gold || 0;
        }
      }
      if (hits) {
        const worst = Object.values(by).sort((a, b) => b.hits - a.hits).slice(0, 3);
        victims.push({ name: name(m), v: hits, title: `${name(m)}: ${hits} attacks taken, ${x(gold)} gold lost, ${x(lost)} units lost\nBy: ${worst.map((w) => `${w.name} (${w.hits}, ${n(w.gold)} gold)`).join(', ')}` });
      }
      for (const [pid, p] of Object.entries(m.stats?.attacked || {})) {
        if (state.tgo && !isTgo(pid)) continue;
        for (const [h, v] of Object.entries(p.hours || {})) {
          if (h < from) continue;
          const o = (farmedByUs[pid] ??= { name: p.name || `#${pid}`, v: 0, gold: 0, by: {} });
          o.v += v.attacks || 0; o.gold += v.gold || 0;
          o.by[name(m)] = (o.by[name(m)] || 0) + (v.attacks || 0);
        }
      }
    }
    const ours = Object.values(farmedByUs).filter((r) => r.v).sort((a, b) => b.v - a.v).slice(0, 15)
      .map((r) => ({ name: r.name, v: r.v, title: `${r.name}: ${r.v} of our attacks, ${x(r.gold)} gold\nBy: ${Object.entries(r.by).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => `${k} (${c})`).join(', ')}` }));
    const two = el('div', 'rqum-hit__two');
    two.append(
      bars('🌾 Our members farmed the most (attacks taken; hover: by whom)', victims.sort((a, b) => b.v - a.v).slice(0, 15), (v) => String(v)),
      bars('🚜 The players we farm the most (our attacks; hover: by whom)', ours, (v) => String(v)),
    );
    return [two];
  }

  function draw() {
    try { localStorage.setItem(WAR_KEY, JSON.stringify(state)); } catch (_) { /* storage off */ }
    parts.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.p === state.part));
    days.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.d === String(state.days)));
    tgoBox.checked = state.tgo;
    // The TGO tally is always TGO and today; the bounties have their own times.
    tgoLabel.hidden = state.part === 'tally' || state.part === 'bounties';
    days.hidden = state.part === 'tally' || state.part === 'bounties';
    view.replaceChildren(...(state.part === 'tally' ? tally() : state.part === 'bounties' ? bounties() : state.part === 'records' ? records() : farmed()));
  }
  draw();
  return wrap;
};

// A mass's order in short, to paste on Discord: one line per step (name, operation, attacks,
// units killed), the total on top. m: a simulated mass (RQUM.massView's steps, total).
RQUM.massOrderText = (target, m) => {
  const attacks = m.steps.reduce((s, x) => s + (x.act === 'attack' ? x.n : 0), 0);
  const lines = m.steps.map((s, i) => {
    const what = s.act === 'sabotage' ? '💥 Sabotage' : s.act === 'assassinate' ? '🗡️ Assassinate' : `⚔️ Attack x${s.n}`;
    return `${i + 1}. ${s.who}: ${what}${s.kills ? ` (~${Math.round(s.kills)} killed)` : ''}`;
  });
  return [`💣 Mass on ${target}: ~${Math.round(m.total)} units, ${attacks} attack${attacks === 1 ? '' : 's'}`, ...lines].join('\n');
};

// ---- FFA tab ----------------------------------------------------------------------
const clock = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// The FFA tab: the members who let RQUM members attack them while they hold at least some
// gold (their ⚙ Settings), me included. opts.open = [{ player_id, player_name, stats,
// min_gold, is_me }] (RQUM.ffaOpenRows), the most gold on hand first. (rows: no longer used.)
RQUM.ffaView = (rows, opts) => {
  const wrap = el('div', 'rqum-ffa');
  const open = opts.open || [];
  if (opts.setFor) wrap.appendChild(ffaAddForm(open, opts));
  // Every member with their state (opts.shared: rqum_member_settings, opts.players: the alliance).
  if (opts.shared && opts.players) {
    const all = RQUM.ffaStatusRows(opts.shared, opts.players, opts.me || {});
    const n = (k) => all.filter((r) => r.state === k).length;
    wrap.appendChild(el('p', 'rqum-muted', `🟢 open now: ${n('open')} · 💰 not enough gold: ${n('gold')} · 🕐 outside their hours: ${n('hours')} · 🏰 fort too low: ${n('fort')} · 🚫 never: ${n('never')} · ❓ not answered: ${n('none')}. Only 🟢 appear in your Attack list.`));
    wrap.appendChild(ffaList(all, opts));
    return wrap;
  }
  wrap.appendChild(el('p', 'rqum-muted', 'Members open to the clan right now: inside their hours, fort above their threshold, holding at least the gold shown. ✓: they hold it, as last seen.'));
  if (!open.length) wrap.appendChild(el('p', 'rqum-muted', 'Nobody is open right now.'));
  else wrap.appendChild(ffaList(open, opts));
  return wrap;
};

// Each member of the alliance and their FFA state, from their 3 answers and their last known
// figures: state open | gold | hours | fort | never | none (not answered), and a short text.
RQUM.ffaStatusRows = (sh, players, me = {}) => {
  const now = new Date();
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const local = (min) => { const d = new Date(now); d.setUTCHours(Math.floor(min / 60), min % 60, 0, 0); return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
  const inWin = (f, t) => f === t || (f < t ? m >= f && m < t : m >= f || m < t);
  const ORDER = { open: 0, gold: 1, hours: 2, fort: 3, never: 4, none: 5 };
  return players.map((p) => {
    const id = String(p.player_id);
    const v = (k) => p.stats?.[k]?.v;
    const base = { player_id: p.player_id, player_name: RQUM.cleanName(p.player_name), stats: p.stats, set_by: sh.attack_set_by?.[id] || null,
      is_me: id === String(me.id ?? '') || Boolean(me.name && nameKey(p.player_name) === nameKey(me.name)) };
    const gpt = sh.attack_gpt?.[id];
    const goldSet = sh.attack_gold_set?.[id];
    const need = gpt != null && typeof v('gold_per_turn') === 'number' ? Math.round(gpt * v('gold_per_turn')) : goldSet;
    const w = sh.open_window?.[id];
    const fortMin = Number(sh.open_fort?.[id]) || 0;
    let state; let text;
    if (!sh.ffa_answered?.[id] && gpt == null && goldSet == null) { state = 'none'; text = '❓ has not answered yet'; }
    else if (gpt == null && goldSet == null) { state = 'never'; text = '🚫 never'; }
    else if (w && !inWin(w[0], w[1])) { state = 'hours'; text = `🕐 closed, open ${local(w[0])} → ${local(w[1])}`; }
    else if (fortMin && typeof v('fort_pct') === 'number' && v('fort_pct') < fortMin) { state = 'fort'; text = `🏰 fort ${v('fort_pct')}% under their ${fortMin}%`; }
    else if (typeof v('gold_on_hand') === 'number' && need != null && v('gold_on_hand') < need) {
      state = 'gold'; text = `💰 needs ${RQUM.formatNumber(need)}${gpt != null ? ` (${gpt}x GPT)` : ''}, holds ${RQUM.formatNumber(v('gold_on_hand'))}`;
    } else { state = 'open'; text = `🟢 open${need ? ` from ${RQUM.formatNumber(need)}` : ''}${typeof v('gold_on_hand') === 'number' ? `, holds ${RQUM.formatNumber(v('gold_on_hand'))}` : ''}`; }
    if (w && state !== 'hours' && state !== 'never' && state !== 'none' && w[0] !== w[1]) text += ` · ${local(w[0])} → ${local(w[1])}`;
    return { ...base, min_gold: need || 0, state, status: text };
  }).sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.stats?.gold_on_hand?.v || 0) - (a.stats?.gold_on_hand?.v || 0));
};


// ---- Mass hours (mass-hours.js popup, Mass tab 🕐 Availability) --------------------------------
// Each member ticks the hours they can usually join a mass, in their own time zone: one row for
// Mon-Fri, one for Sat-Sun (local hours 0-23), saved with their offset to UTC (minutes east).
const MH_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
RQUM.myTimeZone = () => {
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { /* unknown */ }
  const offset = -new Date().getTimezoneOffset();
  const sign = offset < 0 ? '−' : '+';
  const a = Math.abs(offset);
  const utc = `UTC${sign}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
  return { tz, offset, utc, label: tz ? `${tz.replace(/_/g, ' ')} (${utc})` : utc };
};
// Hours set -> "18h–24h, 2h–4h" (runs of consecutive hours; 24h = midnight).
RQUM.hourRuns = (hours) => {
  const hs = [...new Set((hours || []).map(Number))].sort((a, b) => a - b);
  const runs = [];
  for (const h of hs) {
    const last = runs[runs.length - 1];
    if (last && h === last[1] + 1) last[1] = h; else runs.push([h, h]);
  }
  return runs.map(([a, b]) => `${a}h–${b + 1}h`).join(', ');
};
// One answer -> the hours of the week in the viewer's time: Set of 0..167 (0 = Monday 0h, here).
RQUM.massHoursSlots = (a) => {
  const here = -new Date().getTimezoneOffset();
  const out = new Set();
  for (let d = 0; d < 7; d += 1) {
    for (const h of (d < 5 ? a.weekday : a.weekend) || []) {
      const min = d * 1440 + Number(h) * 60 - Number(a.tz_offset || 0) + here;
      out.add(Math.floor((((min % 10080) + 10080) % 10080) / 60));
    }
  }
  return out;
};

// The form: a.weekday / a.weekend (my answer or null); save({ tz, offset, weekday, weekend, note })
// -> { ok, error }; onSaved(); cancel: () => void or null (with cancelLabel).
RQUM.massHoursForm = (a, { save, onSaved, cancel, cancelLabel, note } = {}) => {
  const zone = RQUM.myTimeZone();
  const box = el('form', 'rqum-ffa-ask__box rqum-hours');
  const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const intro = el('p', 'rqum-muted');
  intro.append('Tick every hour you can usually be online for a mass, in ', el('b', '', 'your own time'), `: ${zone.label}, it is ${now} for you now. Click or drag over the hours.`);
  box.append(el('h3', '', '🕐 RQUM: when can you join a mass?'), intro);
  const rows = { weekday: new Set((a?.weekday || []).map(Number)), weekend: new Set((a?.weekend || []).map(Number)) };
  let paint = null; // while the mouse is down: true = ticking, false = unticking
  let last = null; // the last cell painted: [row, hour]
  const cells = { weekday: [], weekend: [] };
  const paintCell = (k, h, on) => {
    if (on) rows[k].add(h); else rows[k].delete(h);
    cells[k][h].classList.toggle('is-on', on);
  };
  const grid = el('div', 'rqum-hours__grid');
  const head = el('div', 'rqum-hours__row');
  head.appendChild(el('span', 'rqum-hours__lbl', ''));
  for (let h = 0; h < 24; h += 1) head.appendChild(el('span', 'rqum-hours__hd', String(h)));
  grid.appendChild(head);
  for (const [k, label] of [['weekday', 'Mon–Fri'], ['weekend', 'Sat–Sun']]) {
    const row = el('div', 'rqum-hours__row');
    row.appendChild(el('span', 'rqum-hours__lbl', label));
    for (let h = 0; h < 24; h += 1) {
      const c = el('button', `rqum-hours__cell${rows[k].has(h) ? ' is-on' : ''}`);
      c.type = 'button';
      c.title = `${label} ${h}:00 – ${h + 1}:00 (your time)`;
      c.addEventListener('mousedown', (e) => { e.preventDefault(); paint = !rows[k].has(h); last = [k, h]; paintCell(k, h, paint); });
      // A fast drag skips cells: fill from the last one (same row) to this one.
      c.addEventListener('mouseenter', () => {
        if (paint === null) return;
        const from = last && last[0] === k ? last[1] : h;
        for (let x = Math.min(from, h); x <= Math.max(from, h); x += 1) paintCell(k, x, paint);
        last = [k, h];
      });
      c.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); paintCell(k, h, !rows[k].has(h)); } });
      cells[k].push(c);
      row.appendChild(c);
    }
    grid.appendChild(row);
  }
  const stop = () => { paint = null; };
  document.addEventListener('mouseup', stop);
  const tools = el('div', 'rqum-hours__tools');
  const copy = el('button', 'rqum-link-btn', 'Sat–Sun = Mon–Fri');
  copy.type = 'button';
  copy.addEventListener('click', () => { for (let h = 0; h < 24; h += 1) paintCell('weekend', h, rows.weekday.has(h)); });
  const clear = el('button', 'rqum-link-btn', 'Clear');
  clear.type = 'button';
  clear.addEventListener('click', () => { for (const k of ['weekday', 'weekend']) for (let h = 0; h < 24; h += 1) paintCell(k, h, false); });
  tools.append(copy, ' · ', clear);
  const extra = el('input', 'rqum-hours__note');
  extra.maxLength = 200;
  extra.placeholder = 'Anything else? (e.g. not on Wednesdays, later on Fridays)';
  extra.value = a?.note || '';
  const ok = el('button', 'rqum-btn', 'Save');
  ok.type = 'submit';
  const actions = el('div', 'rqum-ffa-ask__actions');
  actions.appendChild(ok);
  if (cancel) {
    const c = el('button', 'rqum-btn rqum-btn--ghost', cancelLabel || 'Cancel');
    c.type = 'button';
    c.addEventListener('click', () => { document.removeEventListener('mouseup', stop); cancel(); });
    actions.appendChild(c);
  }
  if (note) actions.appendChild(el('span', 'rqum-muted', note));
  box.append(grid, tools, extra, actions);
  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!rows.weekday.size && !rows.weekend.size && !window.confirm('No hour ticked: save that you can hardly join masses?')) return;
    ok.disabled = true;
    const r = await save({ tz: zone.tz, offset: zone.offset, weekday: [...rows.weekday].sort((x, y) => x - y), weekend: [...rows.weekend].sort((x, y) => x - y), note: extra.value.trim() });
    ok.disabled = false;
    if (!r?.ok) return RQUM.toast(r?.error || 'Not saved', true);
    document.removeEventListener('mouseup', stop);
    RQUM.toast('Saved: your mass hours');
    onSaved?.();
  });
  return box;
};

// 🕐 Availability (Mass tab): who answered, the week in the viewer's time (how many members can
// join each hour; names on hover), the best hours, and each answer.
// answers: rqum_mass_hours; members: the alliance; opts.myId, opts.save, opts.reload.
RQUM.massHoursView = (answers, members, opts = {}) => {
  const wrap = el('div', 'rqum-hours-view');
  const zone = RQUM.myTimeZone();
  if (!Array.isArray(answers)) {
    wrap.appendChild(el('p', 'rqum-muted', 'The answers could not be had.'));
    return wrap;
  }
  const byId = new Map(answers.map((a) => [String(a.player_id), a]));
  const missing = (members || []).filter((m) => !byId.has(String(m.player_id))).map((m) => RQUM.cleanName(m.player_name)).sort((x, y) => x.localeCompare(y));
  const total = (members || []).length;
  const done = (members || []).length - missing.length;
  const head = el('p', '');
  head.append(el('b', '', `✅ ${done} / ${total} members answered`), missing.length ? ` · ⏳ not yet: ${missing.join(', ')}` : ' · everyone answered 🎉');
  wrap.append(head, el('p', 'rqum-muted', `Hours in your time (${zone.label}). Each member answered in their own time zone; a square is how many can join a mass in that hour (names on hover).`));

  const mine = opts.myId ? byId.get(String(opts.myId)) : null;
  if (opts.save && opts.myId) {
    const d = el('details', 'rqum-ffa-web');
    d.open = !mine;
    d.appendChild(el('summary', '', mine ? '✏️ My mass hours' : '⚠️ Answer: when can you join a mass?'));
    d.appendChild(RQUM.massHoursForm(mine, { save: opts.save, onSaved: () => opts.reload?.() }));
    wrap.appendChild(d);
  }
  if (!answers.length) {
    wrap.appendChild(el('p', 'rqum-muted', 'No answer yet.'));
    return wrap;
  }
  const who = Array.from({ length: 168 }, () => []);
  for (const a of answers) for (const s of RQUM.massHoursSlots(a)) who[s].push(RQUM.cleanName(a.name));
  const max = Math.max(1, ...who.map((w) => w.length));
  const table = el('table', 'rqum-hours__week');
  const hr = el('tr');
  hr.appendChild(el('th', '', ''));
  for (let h = 0; h < 24; h += 1) hr.appendChild(el('th', '', String(h)));
  table.appendChild(hr);
  for (let d = 0; d < 7; d += 1) {
    const tr = el('tr');
    tr.appendChild(el('th', '', MH_DAYS[d]));
    for (let h = 0; h < 24; h += 1) {
      const w = who[d * 24 + h];
      const td = el('td', '', w.length ? String(w.length) : '');
      td.style.background = w.length ? `rgba(74, 222, 128, ${(0.12 + 0.78 * (w.length / max)).toFixed(2)})` : '';
      if (w.length === max) td.classList.add('is-best');
      td.title = `${MH_DAYS[d]} ${h}:00 – ${h + 1}:00: ${w.length} member${w.length === 1 ? '' : 's'}${w.length ? `\n${w.sort((x, y) => x.localeCompare(y)).join(', ')}` : ''}`;
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  wrap.appendChild(table);

  // The best hours: consecutive hours of a day with the same members as one range; the most
  // members first, then the longest, then the earliest in the week.
  const ranges = [];
  for (let s = 0; s < 168; s += 1) {
    const w = who[s];
    if (!w.length) continue;
    const key = [...w].sort().join('|');
    const last = ranges[ranges.length - 1];
    if (last && last.end === s && last.key === key && Math.floor(s / 24) === Math.floor(last.start / 24)) last.end = s + 1;
    else ranges.push({ start: s, end: s + 1, key, w: [...w].sort((x, y) => x.localeCompare(y)) });
  }
  const best = ranges.sort((x, y) => y.w.length - x.w.length || (y.end - y.start) - (x.end - x.start) || x.start - y.start).slice(0, 8);
  const ul = el('ul', 'rqum-hours__best');
  for (const r of best) {
    const li = el('li');
    li.append(el('b', '', `${MH_DAYS[Math.floor(r.start / 24)]} ${r.start % 24}h–${((r.end - 1) % 24) + 1}h`), ` · ${r.w.length} member${r.w.length === 1 ? '' : 's'}: ${r.w.join(', ')}`);
    ul.appendChild(li);
  }
  wrap.append(el('h4', '', '🏆 Best hours'), ul);

  // Each answer, its hours moved to the viewer's time.
  const here = zone.offset;
  const shift = (hours, off) => (hours || []).map((h) => ((Math.round(Number(h) + (here - Number(off || 0)) / 60) % 24) + 24) % 24);
  const list = el('table', 'rqum-mass__table');
  const th = el('tr');
  for (const h of ['Player', 'Their time zone', 'Mon–Fri (your time)', 'Sat–Sun (your time)', 'Note', 'Answered']) th.appendChild(el('th', '', h));
  list.appendChild(th);
  for (const a of [...answers].sort((x, y) => RQUM.cleanName(x.name).localeCompare(RQUM.cleanName(y.name)))) {
    const tr = el('tr');
    const o = Number(a.tz_offset || 0);
    const utc = `UTC${o < 0 ? '−' : '+'}${Math.floor(Math.abs(o) / 60)}${Math.abs(o) % 60 ? `:${String(Math.abs(o) % 60).padStart(2, '0')}` : ''}`;
    tr.append(el('td', '', RQUM.cleanName(a.name)), el('td', 'rqum-muted', `${(a.tz || '').replace(/_/g, ' ')} ${utc}`.trim()),
      el('td', '', RQUM.hourRuns(shift(a.weekday, o)) || '—'), el('td', '', RQUM.hourRuns(shift(a.weekend, o)) || '—'),
      el('td', 'rqum-muted', a.note || ''), el('td', 'rqum-muted', a.answered_at ? new Date(a.answered_at).toLocaleDateString() : ''));
    list.appendChild(tr);
  }
  wrap.append(el('h4', '', '📋 Answers'), list);
  return wrap;
};
// "5M", "800k", "0" -> { gold }; "3x" -> { gpt: 300 } (hundredths of the gold per turn); else null.
function ffaGoldInput(text) {
  const raw = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  const times = raw.match(/^x?(\d+(?:[.,]\d+)?)(?:x|gpt|xgpt)$|^x(\d+(?:[.,]\d+)?)$/);
  if (times) return { gpt: Math.round(Number((times[1] || times[2]).replace(',', '.')) * 100) };
  const gold = raw === '' ? NaN : RQUM.parseGold(raw);
  return Number.isNaN(gold) || gold == null || gold < 0 ? null : { gold };
}

// Leaders and the admin: put a member of the alliance (opts.players, rows of rqum_alliance) in
// the list by hand, from some gold on hand or a multiple of their GPT.
function ffaAddForm(open, opts) {
  const form = el('form', 'rqum-ffa__add');
  const listId = `rqum-ffa-names-${Math.random().toString(36).slice(2, 8)}`;
  const names = el('datalist');
  names.id = listId;
  const openIds = new Set(open.map((r) => String(r.player_id)));
  for (const p of opts.players || []) {
    if (openIds.has(String(p.player_id))) continue;
    const o = el('option');
    o.value = RQUM.cleanName(p.player_name);
    names.appendChild(o);
  }
  const who = el('input', 'rqum-ffa__who');
  who.setAttribute('list', listId);
  who.placeholder = 'Member';
  who.autocomplete = 'off';
  const gold = el('input', 'rqum-ffa__gold');
  gold.inputMode = 'decimal';
  gold.placeholder = '0';
  gold.title = 'A number like 5M, 800k or 0 (any gold), or "3x" for 3 times their gold per turn';
  const add = el('button', 'rqum-btn', 'Add');
  add.type = 'submit';
  form.append(el('span', 'rqum-muted', '★ Add: '), who, el('span', 'rqum-muted', ' from '), gold, el('span', 'rqum-muted', ' gold'), add, names);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = nameKey(who.value);
    const player = (opts.players || []).find((p) => nameKey(p.player_name) === key);
    if (!player) return RQUM.toast(`No member named "${who.value.trim()}" in the alliance`, true);
    const amount = gold.value.trim() === '' ? { gold: 0 } : ffaGoldInput(gold.value);
    if (!amount) return RQUM.toast('Gold: a number like 5M, 800k or 0, or 3x (times their GPT)', true);
    add.disabled = true;
    const res = await opts.setFor(player.player_id, amount.gold ?? null, amount.gpt ?? null);
    add.disabled = false;
    if (!res.ok) return RQUM.toast(res.error || 'Could not add them', true);
    RQUM.toast(`${RQUM.cleanName(player.player_name)} is in the FFA list`);
    opts.reload();
  });
  return form;
}

function ffaList(rows, opts) {
  const list = el('ul', 'rqum-list');
  for (const r of rows) {
    const item = el('li', 'rqum-list__item');
    const row = el('div', 'rqum-list__row');
    const v = (k) => r.stats?.[k]?.v;
    // Members open from some gold (no until): their gold on hand, ✓ when it is enough.
    const gold = typeof v('gold_on_hand') === 'number' && !r.until
      ? `holds ${RQUM.formatNumber(v('gold_on_hand'))}${v('gold_on_hand') >= r.min_gold ? ' ✓' : ''}` : null;
    const meta = r.status ? [v('level') ? `Lv ${v('level')}` : null, r.status, r.set_by ? `set by ${r.set_by}` : null].filter(Boolean).join(' · ')
      : [v('level') ? `Lv ${v('level')}` : null, r.min_gold > 0 ? `from ${RQUM.formatNumber(r.min_gold)} gold` : r.until ? null : 'any gold',
      gold, r.until ? `until ${clock(r.until)}` : null, r.set_by ? `added by ${r.set_by}` : null].filter(Boolean).join(' · ');
    const name = el('span', 'rqum-list__name', RQUM.withClan(r.player_name || `#${r.player_id}`, r.stats?.clan?.v));
    const renamed = RQUM.renamedTag(r.stats?.former_name);
    if (renamed) name.appendChild(renamed);
    const away = RQUM.vacationTag(r.stats?.vacation);
    if (away) name.appendChild(away);
    if (r.is_me) name.appendChild(el('span', 'rqum-muted', ' (you)'));
    row.append(name, el('span', 'rqum-list__meta', meta));
    if (opts.setFor && (!r.state || ['open', 'gold', 'hours', 'fort'].includes(r.state))) {
      const remove = el('button', 'rqum-link-btn', 'Remove');
      remove.type = 'button';
      remove.title = `Take ${r.player_name} out of the FFA list (as their own ⚙ Settings left empty)`;
      remove.addEventListener('click', async (e) => {
        e.stopPropagation();
        remove.disabled = true;
        const res = await opts.setFor(r.player_id, null, null);
        if (!res.ok) { remove.disabled = false; return RQUM.toast(res.error || 'Could not remove them', true); }
        opts.reload();
      });
      row.appendChild(remove);
    }
    const detail = el('div', 'rqum-list__detail');
    detail.hidden = true;
    row.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      if (detail.hidden || detail.childElementCount) return;
      detail.append(RQUM.intelCard({ player_id: r.player_id, player_name: r.player_name, stats: r.stats },
        { only: ['level', 'total_offense', 'total_defense', 'spy_offense', 'spy_defense', 'gold_on_hand', 'gold_per_turn', 'army'] }),
        opts.profileLink(r.player_id));
    });
    item.append(row, detail);
    list.appendChild(item);
  }
  return list;
}

// opts.open of RQUM.ffaView: the members open from some gold (rqum_member_settings'
// attack_gold) with their stats (rows of rqum_alliance), me ({ id } or { name }) marked is_me;
// setBy (attack_set_by): the leader who added them, when not the member themselves.
RQUM.ffaOpenRows = (attackGold, players, me = {}, setBy = {}) => players
  .filter((p) => attackGold?.[p.player_id] != null)
  .map((p) => ({ player_id: p.player_id, player_name: RQUM.cleanName(p.player_name), stats: p.stats, min_gold: Number(attackGold[p.player_id]) || 0,
    set_by: setBy?.[p.player_id] || null,
    is_me: String(p.player_id) === String(me.id ?? '') || Boolean(me.name && nameKey(p.player_name) === nameKey(me.name)) }))
  .sort((a, b) => (b.stats?.gold_on_hand?.v || 0) - (a.stats?.gold_on_hand?.v || 0));

// ---- Clans tab (rows from rqum_clans_list) -----------------------------------------
// [key, default label, style of the matching player stat]. The label shown is the game's
// own tab name when captured ("Overall (avg)", "Attack"...).
const CLAN_STATS = [
  ['overall', 'Overall'], ['offense', 'Offense', 'offense'], ['defense', 'Defense', 'defense'],
  ['spy_offense', 'Spy Offense', 'spy-offense'], ['spy_defense', 'Spy Defense', 'spy-defense'],
  ['level', 'Clan Level'], ['xp', 'Clan XP'], ['warfare', 'Warfare'], ['treasury', 'Treasury'], ['members', 'Members'],
];
// A change over 24 h at least this big is a spike (highlighted).
const CLAN_SPIKE_PCT = 10;

// % change over 24 h, or null when there is no value a day earlier.
function dayChange(clan, key) {
  const now = Number(clan.stats?.[key]?.v);
  const before = Number(clan.day_before?.[key]);
  if (!Number.isFinite(now) || !Number.isFinite(before) || !before) return null;
  return ((now - before) / before) * 100;
}

function changeSpan(pct) {
  if (pct === null) return el('span', 'rqum-change rqum-change--none', '—');
  const text = `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct) < 10 ? Math.abs(pct).toFixed(1) : Math.round(Math.abs(pct))}%`;
  const span = el('span', `rqum-change${pct >= 0 ? ' is-up' : ' is-down'}${Math.abs(pct) >= CLAN_SPIKE_PCT ? ' is-spike' : ''}`, text);
  span.title = 'Change over 24 hours';
  return span;
}

// One clan: each figure with its 24 h change; a tap shows its graph.
function clanCard(clan) {
  const card = el('div', 'rqum-card');
  card.appendChild(el('div', 'rqum-card__head', `${clan.members ? `${clan.members} members · ` : ''}updated ${RQUM.formatAge(clan.updated_at)} ago`));
  for (const [key, fallback, kind] of CLAN_STATS) {
    const stat = clan.stats?.[key];
    if (!stat) continue;
    const line = el('div', `rqum-card__row rqum-card__row--graph${kind ? ` rqum-card__row--${kind}` : ''}`);
    line.tabIndex = 0;
    line.setAttribute('role', 'button');
    line.setAttribute('aria-expanded', 'false');
    const label = el('span', 'rqum-card__label rqum-card__label--as-is', stat.label || fallback);
    if (kind) {
      const icon = el('img', 'rqum-card__icon');
      icon.src = RQUM.assetUrl(`icons/stats/${kind}.png`);
      icon.alt = '';
      label.prepend(icon);
    }
    line.append(label, valueSpan(Number(stat.v)), changeSpan(dayChange(clan, key)));
    const detail = el('div', `rqum-card__detail${kind ? ` rqum-card__row--${kind}` : ''}`);
    detail.hidden = true;
    const toggle = () => {
      detail.hidden = !detail.hidden;
      line.setAttribute('aria-expanded', String(!detail.hidden));
      if (!detail.hidden && !detail.childElementCount) {
        detail.appendChild(historyPanel((days) => RQUM.fetchClanHistory(clan.clan_id, key, days),
          (hour) => RQUM.deleteHistoryPoint({ clanId: clan.clan_id, stat: key, hour })));
      }
    };
    line.addEventListener('click', toggle);
    line.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    card.append(line, detail);
  }
  return card;
}

// The known members of a clan (rqum_search_clan rows), and one player's full figures. The
// extension asks background.js; the web page replaces both.
RQUM.fetchClanMembers = async (tag) => {
  const res = await RQUM.send('searchClan', { query: tag });
  if (!res.ok) throw new Error(res.error);
  return res.data || [];
};
RQUM.fetchPlayer = async (id) => {
  const res = await RQUM.send('getIntel', { playerIds: [String(id)] });
  if (!res.ok) throw new Error(res.error);
  return res.data[id] || null;
};

// A clan's members, highest level first; a tap on one opens their card.
RQUM.clanMembers = (tag) => {
  const box = el('div', 'rqum-clan-members');
  box.appendChild(el('h4', 'rqum-section-title', `Members of ${tag || 'this clan'}`));
  const list = el('ul', 'rqum-list');
  list.appendChild(el('li', 'rqum-muted', 'Loading the members…'));
  box.appendChild(list);
  if (!tag) { list.replaceChildren(el('li', 'rqum-muted', 'No clan tag known.')); return box; }
  RQUM.fetchClanMembers(tag).then((rows) => {
    const members = rows.filter((r) => RQUM.clanTag(r.clan_tag).toUpperCase() === RQUM.clanTag(tag).toUpperCase());
    list.replaceChildren();
    if (!members.length) return list.appendChild(el('li', 'rqum-muted', 'No member known yet: they appear as RQUM sees their profile or the clan page.'));
    for (const m of members) {
      const item = el('li', 'rqum-list__item');
      const row = el('div', 'rqum-list__row');
      row.append(RQUM.favStar(m.player_id, m.player_name), el('span', 'rqum-list__name', RQUM.withClan(m.player_name || `#${m.player_id}`, tag)),
        el('span', 'rqum-list__meta', [m.level != null ? `Lv ${m.level}` : null, m.updated_at ? `${RQUM.formatAge(m.updated_at)} ago` : null].filter(Boolean).join(' · ')));
      const detail = el('div', 'rqum-list__detail');
      detail.hidden = true;
      row.addEventListener('click', async (e) => {
        e.stopPropagation();
        detail.hidden = !detail.hidden;
        if (detail.hidden || detail.childElementCount) return;
        detail.appendChild(el('p', 'rqum-muted', 'Loading…'));
        try {
          const player = await RQUM.fetchPlayer(m.player_id);
          detail.replaceChildren(player ? RQUM.intelCard(player) : el('p', 'rqum-muted', 'No stats yet.'));
        } catch (err) { detail.replaceChildren(el('p', 'rqum-muted', err.message)); }
      });
      item.append(row, detail);
      list.appendChild(item);
    }
  }).catch((err) => list.replaceChildren(el('li', 'rqum-muted', err.message)));
  box.addEventListener('click', (e) => e.stopPropagation());
  return box;
};

// Also used by the big window (bigview.js).
RQUM.clanCard = clanCard;
RQUM.clanDayChange = dayChange;
RQUM.changeSpan = changeSpan;

// Every clan, strongest overall first. Each row shows the biggest 24 h change among the
// four combat figures, highlighted when it is a spike.
RQUM.clanList = (clans) => {
  if (!clans.length) {
    return el('p', 'rqum-muted', 'No clan yet: open the game\'s Clan Rankings once, or wait for the hourly reading (RQUM 0.7.12 or later).');
  }
  const list = el('ul', 'rqum-list');
  for (const clan of clans) {
    const item = el('li', 'rqum-list__item');
    const row = el('div', 'rqum-list__row');
    const name = el('span', 'rqum-list__name', `${clan.tag ? `${clan.tag} ` : ''}${clan.name || `#${clan.clan_id}`}`);
    // The combat figure that moved the most over 24 h.
    let biggest = null;
    for (const [key, fallback] of CLAN_STATS.slice(1, 5)) {
      const pct = dayChange(clan, key);
      if (pct !== null && (!biggest || Math.abs(pct) > Math.abs(biggest.pct))) biggest = { pct, label: fallback.replace('Offense', 'Off').replace('Defense', 'Def') };
    }
    const meta = el('span', 'rqum-list__meta');
    if (biggest) meta.append(`${biggest.label} `, changeSpan(biggest.pct));
    else meta.textContent = clan.members ? `${clan.members} members` : '';
    row.append(name, meta);
    const detail = el('div', 'rqum-list__detail');
    detail.hidden = true;
    row.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      if (!detail.hidden && !detail.childElementCount) detail.append(clanCard(clan), RQUM.clanMembers(clan.tag));
    });
    item.append(row, detail);
    list.appendChild(item);
  }
  const wrap = el('div');
  wrap.append(el('p', 'rqum-muted', `From the game's Clan Rankings, read every hour. ▲▼ = change over 24 h, highlighted from ${CLAN_SPIKE_PCT} %. Tap a clan for its figures and members, then a figure for its graph.`), list);
  return wrap;
};

// ---- Graphs (like the game's Daily Summary charts) ---------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART = { w: 300, h: 96, top: 8, bottom: 16, left: 2, right: 2 };

function svg(tag, attrs = {}, className) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (className) node.setAttribute('class', className);
  return node;
}

const shortDate = (d) => d.toLocaleString('en-GB', { day: 'numeric', month: 'short' });
const pointDate = (d) => d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
// Axis labels, shorter still: M / B as everywhere, and k from 10,000.
function compact(v) {
  const a = Math.abs(v);
  if (a >= 1e4 && a < 1e6) return `${+(v / 1e3).toFixed(1)}k`;
  return RQUM.formatNumber(v);
}

// Line + area + points over time; points are placed by their real time (a gap with no
// sighting is a longer straight segment, not squeezed away).
// Moving over the graph (or tapping it) shows the nearest point.
// onDelete(hour): a click on a point deletes it (after a confirmation).
RQUM.historyChart = (rows, onDelete = null) => {
  const pts = rows.map((r) => ({ t: new Date(r.hour).getTime(), v: Number(r.v), hour: r.hour }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
  const wrap = el('div', 'rqum-chart');
  if (pts.length < 2) {
    wrap.appendChild(el('p', 'rqum-muted', pts.length
      ? `Only one point so far (${pointDate(new Date(pts[0].t))}): the graph fills in as the stat is seen again.`
      : 'No history yet: the graph fills in as the stat is seen.'));
    return wrap;
  }
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  let lo = Math.min(...pts.map((p) => p.v));
  let hi = Math.max(...pts.map((p) => p.v));
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;
  const x = (t) => CHART.left + ((t - t0) / (t1 - t0)) * (CHART.w - CHART.left - CHART.right);
  const y = (v) => CHART.top + (1 - (v - lo) / (hi - lo)) * (CHART.h - CHART.top - CHART.bottom);
  const base = CHART.h - CHART.bottom;

  const chart = svg('svg', { viewBox: `0 0 ${CHART.w} ${CHART.h}`, role: 'img' }, 'rqum-chart__svg');
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  chart.append(
    svg('line', { x1: 0, y1: base, x2: CHART.w, y2: base }, 'rqum-chart__axis'),
    svg('path', { d: `${line}L${x(t1).toFixed(1)},${base}L${x(t0).toFixed(1)},${base}Z` }, 'rqum-chart__area'),
    svg('path', { d: line, 'vector-effect': 'non-scaling-stroke' }, 'rqum-chart__line'),
  );
  if (pts.length <= 60) {
    for (const p of pts) chart.appendChild(svg('circle', { cx: x(p.t), cy: y(p.v), r: 1.8 }, 'rqum-chart__dot'));
  }
  const cursor = svg('circle', { r: 3.2, cx: -10, cy: -10 }, 'rqum-chart__cursor');
  chart.appendChild(cursor);

  const values = pts.map((p) => p.v);
  const [vMin, vMax] = [Math.min(...values), Math.max(...values)];
  // Close values ("1.31M – 1.31M" says nothing): then the exact figures.
  const range = compact(vMin) === compact(vMax) && vMin !== vMax
    ? `${RQUM.formatExact(vMin)} – ${RQUM.formatExact(vMax)}`
    : `${compact(vMin)} – ${compact(vMax)}`;
  const labels = el('div', 'rqum-chart__labels');
  // Under two days, the hours ("26 Oct, 14:00"): the day alone would read the same at both ends.
  const edge = (t) => (t1 - t0 < 2 * 86400000 ? pointDate(new Date(t)) : shortDate(new Date(t)));
  labels.append(el('span', '', edge(t0)), el('span', '', range), el('span', '', edge(t1)));
  const readout = el('div', 'rqum-chart__readout', `${pts.length} points · hover or tap the graph${onDelete ? ' · click a point to delete it' : ''}`);

  // A bubble next to the nearest point: its date and exact value.
  const plot = el('div', 'rqum-chart__plot');
  const tip = el('div', 'rqum-chart__tip');
  tip.hidden = true;
  const nearest = (clientX) => {
    const box = chart.getBoundingClientRect();
    const t = t0 + ((clientX - box.left) / box.width) * (t1 - t0);
    return pts.reduce((best, q) => (Math.abs(q.t - t) < Math.abs(best.t - t) ? q : best));
  };
  const show = (clientX) => {
    const box = chart.getBoundingClientRect();
    const p = nearest(clientX);
    cursor.setAttribute('cx', x(p.t));
    cursor.setAttribute('cy', y(p.v));
    tip.replaceChildren(el('div', 'rqum-chart__tip-date', pointDate(new Date(p.t))), el('div', 'rqum-chart__tip-value', RQUM.formatExact(p.v)));
    tip.hidden = false;
    const scale = box.width / CHART.w;
    const px = x(p.t) * scale;
    // Kept inside the graph: flipped to the left of the point near the right edge.
    tip.style.left = `${Math.round(px)}px`;
    tip.style.top = `${Math.round(y(p.v) * scale)}px`;
    tip.classList.toggle('is-left', px > box.width / 2);
  };
  chart.addEventListener('pointermove', (e) => show(e.clientX));
  // A wrong point: deleted for everyone, once confirmed.
  if (onDelete) chart.addEventListener('click', async (e) => {
    const p = nearest(e.clientX);
    if (!confirm(`Delete the point of ${pointDate(new Date(p.t))} (${RQUM.formatExact(p.v)}) for everyone?`)) return;
    try { await onDelete(p.hour); } catch (err) { alert(String(err?.message || err)); }
  });
  chart.addEventListener('pointerdown', (e) => show(e.clientX));
  chart.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return; // a finger lifting keeps the bubble
    tip.hidden = true;
    cursor.setAttribute('cx', -10);
  });
  // The card row toggles on click: a tap on the graph must not close it.
  wrap.addEventListener('click', (e) => e.stopPropagation());
  plot.append(chart, tip);
  wrap.append(readout, plot, labels);
  return wrap;
};

// The graph of one stat with its period buttons (1 day, 7 days, 1 month, season).
// fetchRows(days) -> [{ hour, v }]: a player's stat, or a clan's (Clans tab).
// deleteRow(hour): deletes one point (a click on it), then the graph is read again; leaders and
// the admin only (asked once: this member's leader rank, or the admin key in this browser).
let canDeletePoints = null;
const mayDeletePoints = () => (canDeletePoints ??= (async () => {
  try {
    const [me, admin] = await Promise.all([RQUM.send('me'), RQUM.send('isAdmin')]);
    return Boolean(me?.data?.officer || admin?.data);
  } catch { return false; }
})());
function historyPanel(fetchRows, deleteRow = null) {
  const panel = el('div', 'rqum-chart-panel');
  const periods = el('div', 'rqum-chart__periods');
  const holder = el('div');
  let ticket = 0;
  const load = async (label) => {
    const mine = ++ticket;
    const days = HISTORY_PERIODS.find(([l]) => l === label)[1]();
    periods.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.period === label));
    holder.replaceChildren(el('p', 'rqum-muted', 'Loading the graph…'));
    try {
      // The database counts in whole days: under a day, the last day is asked and cut here.
      // One point per hour: the hour before the period is kept too (the change from it).
      let rows = await fetchRows(Math.max(1, Math.ceil(days)));
      if (days < 1) {
        const from = Date.now() - days * 86400000 - 3600000;
        rows = rows.filter((r) => new Date(r.hour).getTime() >= from);
      }
      const onDelete = deleteRow && (await mayDeletePoints()) && (async (hour) => { await deleteRow(hour); load(label); });
      if (mine === ticket) holder.replaceChildren(RQUM.historyChart(rows, onDelete));
    } catch (err) {
      if (mine === ticket) holder.replaceChildren(el('p', 'rqum-muted', String(err?.message || err)));
    }
  };
  for (const [label] of HISTORY_PERIODS) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.period = label;
    if (label === 'S') b.title = `Season, since ${SEASON_START.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`;
    b.addEventListener('click', (e) => { e.stopPropagation(); load(label); });
    periods.appendChild(b);
  }
  panel.addEventListener('click', (e) => e.stopPropagation());
  panel.append(periods, holder);
  load(HISTORY_DEFAULT_PERIOD);
  return panel;
}

// The game ranks on a card: an enemy's Overall rank and only the top 10s of the other
// leaderboards; a member's own ranks (read from their leaderboards pages) for Overall,
// Offense, Defense, Gold Stolen and Net Worth.
const MEMBER_RANKS = new Set(['rank_overall', 'rank_offense', 'rank_defense', 'rank_gold_stolen', 'rank_net_worth']);
function showRank(key, stat) {
  if (!key.startsWith('rank_')) return true;
  if (key === 'rank_overall') return true;
  if (stat?.src === 'self') return MEMBER_RANKS.has(key);
  return typeof stat?.v === 'number' && stat.v <= 10;
}

// A failed attack (or spy operation) shows the target's figure was above the attacker's: a
// floor, saved as <stat>_floor. When it is newer and higher than the last known value it is
// shown instead, as "> X"; a real value seen later takes over again.
const FLOORS = { total_defense: 'total_defense_floor', spy_defense: 'spy_defense_floor', total_offense: 'total_offense_floor' };

// The floor of a figure when it is shown instead of it (newer, and above the figure), else null.
RQUM.floorOf = (stats, key) => {
  const floor = stats?.[FLOORS[key]];
  if (typeof floor?.v !== 'number') return null;
  const known = stats[key];
  const newer = !known?.at || new Date(floor.at) >= new Date(known.at);
  return newer && !(Number(known?.v) >= floor.v) ? floor : null;
};

// A successful spy operation (assassination) shows their spy defense was under my spy offense:
// a ceiling, saved as <stat>_ceiling, shown as "< X" when newer than and under the last known
// figure (that figure is then out of date).
const CEILINGS = { spy_defense: 'spy_defense_ceiling' };
RQUM.ceilingOf = (stats, key) => {
  const ceil = stats?.[CEILINGS[key]];
  if (typeof ceil?.v !== 'number') return null;
  const known = stats[key];
  if (typeof known?.v !== 'number') return ceil;
  return new Date(ceil.at) >= new Date(known.at) && known.v > ceil.v ? ceil : null;
};

function withFloors(stats) {
  const out = { ...stats };
  for (const [key, ceilKey] of Object.entries(CEILINGS)) {
    delete out[ceilKey];
    const ceil = RQUM.ceilingOf(stats, key);
    if (ceil && !RQUM.floorOf(stats, key)) out[key] = { ...ceil, ceiling: true, known: stats[key] };
  }
  for (const [key, floorKey] of Object.entries(FLOORS)) {
    const floor = stats[floorKey];
    delete out[floorKey];
    if (typeof floor?.v !== 'number') continue;
    const known = stats[key];
    const newer = !known?.at || new Date(floor.at) >= new Date(known.at);
    if (newer && !(Number(known?.v) >= floor.v)) out[key] = { ...floor, floor: true, known };
  }
  return out;
}

function ceilingSpan(stat) {
  const span = el('span', 'rqum-card__value rqum-card__value--floor', `< ${RQUM.formatNumber(stat.v)}`);
  span.title = `An assassination got through with a spy offense of ${RQUM.formatExact(stat.v)}: it is lower than that`
    + (stat.known ? ` (last known: ${RQUM.formatExact(stat.known.v)}, ${RQUM.formatAge(stat.known.at)} ago)` : '');
  return span;
}

function floorSpan(stat) {
  const span = el('span', 'rqum-card__value rqum-card__value--floor', `> ${RQUM.formatNumber(stat.v)}`);
  const what = stat.src === 'attack' ? 'An attack failed with' : stat.src === 'defense' ? 'They won an attack against a defense of' : 'A spy operation failed with';
  span.title = `${what} ${RQUM.formatExact(stat.v)}: it is higher than that`
    + (stat.known ? ` (last known: ${RQUM.formatExact(stat.known.v)}, ${RQUM.formatAge(stat.known.at)} ago)` : '');
  return span;
}

// "Spy report · by Jio · 22 Oct, 00:37" (in the viewer's own time zone).
RQUM.statOrigin = (stat) => statOrigin(stat);
function statOrigin(stat) {
  const source = RQUM.SOURCE_LABELS[stat.src] || stat.src || 'unknown source';
  const when = stat.at && !Number.isNaN(new Date(stat.at).getTime())
    ? new Date(stat.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : null;
  return [source.charAt(0).toUpperCase() + source.slice(1), stat.by ? `by ${stat.by}` : null, when].filter(Boolean).join(' · ');
}

// ---- Leaderboards tab (rows from rqum_players_table) -------------------------------------
// The game's global leaderboards rebuilt from every player RQUM knows, one category at a
// time: rank, player (clan tag), figure and its age. Only the players whose figure is known
// are ranked (the count says how many); a minimum ("> X") is not a figure. 100 rows at a
// time; the box filters by name or clan; my row and the alliance's are marked.
// opts: { myName, pick(id, name) }
// [figure, label, the game's own rank for it]. A player whose game rank is known (the
// leaderboards' top 10, a profile's ranks: rank_*, under 3 days old) is placed at that rank;
// the places left are filled with the known figures, highest first. "Overall" has no figure:
// game ranks only.
const LEADERBOARDS = [
  ['rank_overall', 'Overall', 'rank_overall'], ['level', 'Level', 'rank_level'],
  ['total_offense', 'Offense', 'rank_offense'], ['total_defense', 'Defense', 'rank_defense'],
  ['spy_offense', 'Spy Off'], ['spy_defense', 'Spy Def'], ['gold_per_turn', 'Gold/turn'],
];
const GAME_RANK_MAX_AGE_MS = 3 * 24 * 3600e3;

// Players in leaderboard order: [{ p, rank, game }], game = placed by the game's own rank.
function leaderboardOrder(players, key, rankKey) {
  const gameRank = (p) => {
    const r = p.stats?.[rankKey];
    return rankKey && typeof r?.v === 'number' && Date.now() - new Date(r.at).getTime() < GAME_RANK_MAX_AGE_MS ? r : null;
  };
  // One player per game rank: the most recently seen one.
  const fixed = new Map();
  for (const p of players) {
    const r = gameRank(p);
    if (!r) continue;
    const other = fixed.get(r.v);
    if (!other || new Date(r.at) > new Date(gameRank(other).at)) fixed.set(r.v, p);
  }
  const placed = new Set(fixed.values());
  const value = (p) => p.stats?.[key]?.v;
  const rest = key === rankKey ? [] : players.filter((p) => !placed.has(p) && typeof value(p) === 'number')
    .sort((a, b) => value(b) - value(a) || String(a.player_name).localeCompare(String(b.player_name)));
  const out = [];
  const lastFixed = Math.max(0, ...fixed.keys());
  for (let rank = 1; rank <= lastFixed || rest.length; rank++) {
    if (fixed.has(rank)) out.push({ p: fixed.get(rank), rank, game: true });
    else if (rest.length) out.push({ p: rest.shift(), rank, game: false });
  }
  return out;
}
let leaderboardTab = LEADERBOARDS[0][0];
const LEADERBOARD_PAGE = 100;

RQUM.leaderboardView = (players, opts = {}) => {
  const wrap = el('div', 'rqum-lb');
  const tabs = el('div', 'rqum-ranking__tabs');
  const search = el('input', 'rqum-lb__search');
  search.type = 'search';
  search.placeholder = 'Filter: name or clan tag';
  const content = el('div');
  const me = String(opts.myName ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const isMe = (p) => me && String(p.player_name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === me;
  let shown = LEADERBOARD_PAGE;

  const show = () => {
    const key = leaderboardTab;
    const rankKey = LEADERBOARDS.find(([k]) => k === key)?.[2];
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.key === key));
    // Ranked among every known player; the filter only hides rows.
    const ranked = leaderboardOrder(players, key, rankKey);
    const q = search.value.trim().toLowerCase();
    const rows = ranked.filter(({ p }) => !q || String(p.player_name ?? '').toLowerCase().includes(q)
      || String(p.stats?.clan?.v ?? '').toLowerCase().includes(q));
    const mine = ranked.find(({ p }) => isMe(p));
    const kind = STAT_STYLES[key];
    const table = el('table', 'rqum-lb__table');
    for (const { p, rank, game } of rows.slice(0, shown)) {
      // The figure, else (a game rank without a known figure) a dash; the age of what is shown.
      const s = key === rankKey ? null : p.stats[key];
      const shownStat = s || p.stats[rankKey];
      const tr = el('tr', `${isMe(p) ? 'is-me' : ''} ${/\[RQUM\]/i.test(String(p.stats?.clan?.v ?? '')) ? 'is-ally' : ''}`.trim());
      const name = el('td', 'rqum-lb__name', RQUM.withClan(RQUM.cleanName(p.player_name) || `#${p.player_id}`, p.stats?.clan?.v));
      const renamed = RQUM.renamedTag(p.stats?.former_name);
      if (renamed) name.appendChild(renamed);
      const away = RQUM.vacationTag(p.stats?.vacation);
      if (away) name.appendChild(away);
      const v = el('td', `rqum-lb__value${kind ? ` rqum-card__row--${kind}` : ''}`, s ? RQUM.formatNumber(s.v) : '—');
      v.title = s ? `${RQUM.formatExact(s.v)} · ${statOrigin(s)}` : 'Figure unknown: placed by its rank in the game';
      const r = el('td', `rqum-lb__rank${game ? ' is-game' : ''}`, `#${rank}`);
      r.title = game ? `The game's own rank (${statOrigin(p.stats[rankKey])})` : 'Placed by its known figure among the players RQUM knows';
      tr.append(r, name, v, el('td', `rqum-card__age ${RQUM.ageClass(shownStat.at)}`, RQUM.formatAge(shownStat.at)));
      if (opts.pick) tr.addEventListener('click', () => opts.pick(p.player_id, p.player_name));
      table.appendChild(tr);
    }
    const gameCount = ranked.filter((x) => x.game).length;
    const head = `${ranked.length} of ${players.length} known players`
      + (gameCount ? ` · ${gameCount} by their game rank (gold #)` : '')
      + (mine ? ` · you: #${mine.rank}` : '');
    content.replaceChildren(el('p', 'rqum-muted', head), table);
    if (rows.length > shown) {
      const more = el('button', 'rqum-btn rqum-lb__more', `Show more (${rows.length - shown} left)`);
      more.type = 'button';
      more.addEventListener('click', () => { shown += LEADERBOARD_PAGE; show(); });
      content.appendChild(more);
    }
    if (!rows.length) content.appendChild(el('p', 'rqum-muted', 'Nobody matches.'));
  };

  for (const [key, label] of LEADERBOARDS) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', () => { leaderboardTab = key; shown = LEADERBOARD_PAGE; show(); });
    tabs.appendChild(b);
  }
  search.addEventListener('input', () => { shown = LEADERBOARD_PAGE; show(); });
  wrap.append(tabs, search, content);
  show();
  return wrap;
};

// ---- Accent colour (⚙ Settings): the "gold" of RQUM's own window, tabs and lists ---------
// Kept with the prefs (accentColor, "#rrggbb"); applied as --rqum-accent, which rqum.css uses
// on RQUM's elements only. Follows a change made in another tab at once.
RQUM.DEFAULT_ACCENT = '#d4af37';
RQUM.applyAccent = (color) => {
  const ok = /^#[0-9a-f]{6}$/i.test(String(color ?? ''));
  document.documentElement.style.setProperty('--rqum-accent', ok ? color : RQUM.DEFAULT_ACCENT);
};
if (globalThis.chrome?.storage?.local && globalThis.chrome?.runtime?.id) {
  RQUM.getConfig().then((c) => RQUM.applyAccent(c.accentColor)).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.rqumConfig) RQUM.applyAccent(changes.rqumConfig.newValue?.accentColor);
  });
}

// ---- Battle totals with one player (from DarkThrone Enhancer): my Stats readings (stats.js) as
//      tiles. att: my figures on them (stats.attacked[id]), def: theirs on me (stats.attackers[id]),
//      spy: the spy operations both ways (stats.spies[id]). Profile page and Stats tab card. ----
// opts.compact (a player's card): K / M / B with two decimals, short labels, no sub-lines.
RQUM.battleTotals = (att = {}, def = {}, spy = null) => {
  // One compact table, both ways: what I did to them, what they did to me. Hover a value for
  // its detail. (Their successful spy operations are anonymous in my log: not known.)
  att = att || {};
  def = def || {};
  spy = spy || {};
  const n = (v) => {
    v = v || 0;
    const a = Math.abs(v);
    for (const [d, u] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (+(a / d).toFixed(2) >= 1 && a >= 1e4) return `${(v / d).toFixed(2)}${u}`;
    return RQUM.formatExact(v);
  };
  const x = (v) => RQUM.formatExact(v || 0);
  const wl = (w, l) => { const s = el('span'); s.append(el('span', 'is-win', `${x(w)}W`), ' · ', el('span', 'is-loss', `${x(l)}L`)); return s; };
  const cell = (value, title, cls) => {
    const td = el('td', cls || '');
    td.append(value);
    if (title) td.title = title;
    return td;
  };
  const myAtk = att.attacks || 0;
  const theirAtk = def.attacks || 0;
  const theirWins = def.wins || 0; // their attacks that broke through
  const net = (att.gold || 0) - (def.gold || 0);
  const killedByMe = (att.killed || 0) + (def.lost || 0);
  const killedByThem = (def.killed || 0) + (att.lost || 0);
  const unknown = 'Not known: a successful spy operation on you is anonymous in your spy log';
  const rows = [
    ['⚔️ Attacks', cell(wl(att.wins, myAtk - (att.wins || 0)), `My attacks on them: ${x(myAtk)} (won · lost)`),
      cell(wl(theirWins, theirAtk - theirWins), `Their attacks on me: ${x(theirAtk)} (won · lost, from their side)`)],
    ['💰 Gold', cell(`+${n(att.gold)}`, `Gold I looted from them: ${x(att.gold)}`, 'is-win'),
      cell(`−${n(def.gold)}`, `Gold they looted from me: ${x(def.gold)}`, 'is-loss')],
    ['☠️ Units killed', cell(n(killedByMe), `${x(killedByMe)} of their units killed: ${x(att.killed)} in my attacks, ${x(def.lost)} defending`),
      cell(n(killedByThem), `${x(killedByThem)} of my units killed: ${x(def.killed)} in their attacks, ${x(att.lost)} in my attacks`)],
    ['🗡️ Assassinated', cell(n(att.assassinated), `${x(att.assassinated)} units assassinated in ${x(att.assassinations)} successful assassination${att.assassinations === 1 ? '' : 's'}`),
      cell('?', unknown, 'rqum-bt__unknown')],
    ['💥 Sabotages', cell(x(att.sabotages), `${x(att.sabotages)} successful sabotage${att.sabotages === 1 ? '' : 's'} on them`),
      cell('?', unknown, 'rqum-bt__unknown')],
    ['🕵️ Spies', cell(wl(spy.reconWon, spy.reconLost), `My recons on them (won · lost); other operations ${x(spy.opsWon)}W · ${x(spy.opsLost)}L`),
      cell(`${x(spy.caught)} caught`, `Their spies caught by my defense: ${x(spy.caught)} (${x(spy.spiedMe)} got through, anonymous)`)],
  ];
  const table = el('table', 'rqum-bt');
  const head = el('tr');
  head.append(el('th', ''), el('th', '', 'Me → them'), el('th', '', 'Them → me'));
  table.appendChild(el('thead')).appendChild(head);
  const body = table.appendChild(el('tbody'));
  for (const [label, mine, theirs] of rows) {
    const tr = el('tr');
    tr.append(el('th', '', label), mine, theirs);
    body.appendChild(tr);
  }
  const foot = el('tr', 'rqum-bt__net');
  foot.append(el('th', '', '📊 Net gold'), cell(`${net >= 0 ? '+' : '−'}${n(Math.abs(net))}`, `Gold I looted − gold they looted: ${net >= 0 ? '+' : '−'}${x(Math.abs(net))}`, net >= 0 ? 'is-win' : 'is-loss'));
  foot.lastChild.colSpan = 2;
  body.appendChild(foot);
  return table;
};

// ---- A player's card: my battles with them (the profile page's Battle totals) -----------------
// Only what my RQUM already read from my Battle Logs and spy logs (stats.js, kept in this
// browser): nothing is read from the game here. Shown only when there was a battle either way;
// not on the web page (no logs there). A fold under the card's header, open; the summary keeps
// the W / L when folded (remembered for every card).
const BT_FOLD_KEY = 'rqumCardBattlesFolded';
function battleFold(card, id) {
  if (id == null || !RQUM.warStats?.load) return;
  const box = el('details', 'rqum-card__bt');
  box.hidden = true;
  card.appendChild(box);
  RQUM.warStats.load().then((stats) => {
    const att = stats?.attacked?.[id];
    const def = stats?.attackers?.[id];
    const spy = stats?.spies?.[id];
    if (!att?.attacks && !def?.attacks && !spy) return box.remove();
    let folded = false;
    try { folded = localStorage.getItem(BT_FOLD_KEY) === '1'; } catch (_) { /* storage off */ }
    box.open = !folded;
    const n = (v) => RQUM.formatExact(v || 0);
    const sum = el('summary', 'rqum-card__bt-sum', '⚔️ My battles with them');
    const short = el('span', 'rqum-card__bt-short');
    if (att?.attacks) short.append(el('span', 'is-win', `${n(att.wins)}W`), '·', el('span', 'is-loss', `${n(att.attacks - (att.wins || 0))}L`));
    if (def?.attacks) short.append(att?.attacks ? ' / ' : '', '🛡️ ', el('span', 'is-win', `${n(def.attacks - (def.wins || 0))}W`), '·', el('span', 'is-loss', `${n(def.wins)}L`));
    sum.appendChild(short);
    box.append(sum, RQUM.battleTotals(att, def, spy || {}));
    if (stats.updatedAt) box.appendChild(el('div', 'rqum-card__bt-note', `From your Battle Logs and spy logs, read ${RQUM.formatAge(stats.updatedAt)} ago`));
    box.addEventListener('toggle', () => { try { localStorage.setItem(BT_FOLD_KEY, box.open ? '0' : '1'); } catch (_) { /* storage off */ } });
    box.hidden = false;
  }, () => box.remove());
}

// ---- Stats tab (stats.js): my war statistics --------------------------------------------
// Two tables: the players I attacked (attacks, wins, gold plundered, units killed, and my
// assassinations / units assassinated / sabotages on them) and the players who attacked me
// (attacks, their wins, gold they took, my units they killed). Click a column title to sort.
// opts: { update(onPage) -> Promise<stats>, pick(id, name) }
// [key, short title, full title (hover)]: short titles keep the tables narrow.
const WAR_TABLES = [
  ['attacked', '⚔️ I attacked', [
    ['attacks', 'Atk', 'Attacks'], ['wins', 'Won', 'Attacks won'], ['gold', 'Gold', 'Gold plundered'], ['killed', 'Kills', 'Units killed in attacks'],
    ['assassinations', 'Assn', 'Assassinations'], ['assassinated', 'Assn units', 'Units assassinated'], ['sabotages', 'Sabo', 'Sabotages'],
  ]],
  ['attackers', '🛡️ Attacked me', [
    ['attacks', 'Atk', 'Their attacks on me'], ['wins', 'Won', 'Their attacks won'], ['gold', 'Gold', 'Gold they took'],
    ['killed', 'My losses', 'My units they killed'], ['lost', 'Kills', 'Units I killed defending'],
  ]],
];

let warTab = 'attacked';
let warScope = 'me'; // 'me', 'clan' (every member's statistics added up) or 'm:<player id>' (one member's)

// Every member's statistics (rqum_war_clan rows) added up into one, as if one player.
function mergeWarStats(rows) {
  const out = { attacked: {}, attackers: {}, daily: {}, members: rows.length };
  const NUM = ['attacks', 'wins', 'gold', 'killed', 'lost', 'assassinations', 'assassinated', 'sabotages'];
  for (const r of rows) {
    const by = RQUM.cleanName(r.name);
    for (const key of ['attacked', 'attackers']) {
      for (const [id, p] of Object.entries(r.stats?.[key] || {})) {
        const q = out[key][id] ??= { name: p.name, recent: [], days: {} };
        for (const k of NUM) q[k] = (q[k] || 0) + (p[k] || 0);
        q.recent = [...q.recent, ...(p.recent || []).map((b) => ({ ...b, by }))].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 10);
        for (const [h, g] of Object.entries(p.days || {})) q.days[h] = (q.days[h] || 0) + g;
        for (const [h, f] of Object.entries(p.hours || {})) {
          const t = (q.hours ??= {})[h] ??= {};
          for (const [k, v] of Object.entries(f)) t[k] = (t[k] || 0) + v;
        }
      }
    }
    for (const [feed, byHour] of Object.entries(r.stats?.daily || {})) {
      const into = out.daily[feed] ??= {};
      for (const [h, d] of Object.entries(byHour)) {
        const t = into[h] ??= { attacks: 0, gold: 0, killed: 0 };
        t.attacks += d.attacks; t.gold += d.gold; t.killed += d.killed;
      }
    }
  }
  return out;
}

// The last battles with one player (Stats tab ▸), newest first.
function battleList(p, key) {
  const list = (p.recent || []);
  if (!list.length) return [el('p', 'rqum-muted', 'No battle date known yet (assassinations and sabotages only).')];
  const mine = key === 'attacked';
  const clan = list.some((b) => b.by);
  // No percentage widths: inside the main table they make Chrome stretch it to 1,000,000 px.
  const cols = [...(clan ? [['Member']] : []), ['When'], ['Result'],
    [mine ? 'Gold' : 'Gold taken', 18, 1], [mine ? 'Kills' : 'My losses', 14, 1], [mine ? 'My losses' : 'Kills', 14, 1]];
  const table = el('table', 'rqum-war__battles');
  const head = el('tr');
  cols.forEach(([h, , num]) => head.appendChild(el('th', num ? 'is-num' : '', h)));
  table.append(head);
  for (const b of list) {
    const tr = el('tr');
    const when = new Date(b.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    if (clan) tr.appendChild(el('td', '', b.by || ''));
    tr.append(el('td', '', when), el('td', b.won ? 'is-win' : 'is-loss', b.won ? 'Win' : 'Loss'),
      el('td', 'is-num', b.gold ? RQUM.formatNumber(b.gold) : '—'), el('td', 'is-num', RQUM.formatExact(b.killed || 0)),
      el('td', 'is-num', RQUM.formatExact(b.lost || 0)));
    table.appendChild(tr);
  }
  return [table];
}
let warQuery = ''; // the Stats tab's search
let warHidden = {}; // table -> hidden column keys (⚙), kept in this browser
globalThis.chrome?.storage?.local?.get('rqumWarHidden').then((r) => { warHidden = r.rqumWarHidden || {}; }).catch(() => {});

RQUM.warStatsView = (stats, opts) => {
  const wrap = el('div', 'rqum-war');
  const top = el('div', 'rqum-war__top');
  const note = el('span', 'rqum-muted', stats?.updatedAt ? `Updated ${RQUM.formatAge(stats.updatedAt)} ago` : 'First reading: your whole history, page by page…');
  // ⟳ Update: a small button next to ⚙ (on top until the first reading).
  const go = el('button', 'rqum-war__gear rqum-war__update', '⟳');
  go.type = 'button';
  go.title = 'Update: read the new reports';
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const fresh = await opts.update((feed, page, last) => { note.textContent = `Reading ${feed} reports, page ${page} / ${last}…`; });
      wrap.replaceWith(RQUM.warStatsView(fresh, opts));
    } catch (err) {
      note.textContent = err.message;
      go.disabled = false;
    }
  });
  // 👤 a menu: my statistics (default) or one member's, among those who sent theirs; 👥 the
  // whole clan's (every member's, added up).
  const clanRows = opts.clan ? (opts.clanRows ??= opts.clan().catch(() => [])) : Promise.resolve([]);
  const scope = el('div', 'rqum-ranking__tabs rqum-war__scope');
  const who = el('select', `rqum-war__who${warScope !== 'clan' ? ' is-active' : ''}`);
  // "Whole clan" on: the menu shows "👤 Who?" so that choosing Me is a change too.
  if (warScope === 'clan') { const o = el('option', '', '👤 Who?'); o.value = ''; o.hidden = true; who.appendChild(o); }
  const meOption = el('option', '', '👤 Me');
  meOption.value = 'me';
  who.appendChild(meOption);
  const myId = String(RQUM.parsers?.myPlayerId?.(document) ?? '');
  clanRows.then((rows) => {
    rows.filter((r) => String(r.player_id) !== myId)
      .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }))
      .forEach((r) => { const o = el('option', '', `👤 ${RQUM.cleanName(r.name)}`); o.value = `m:${r.player_id}`; who.appendChild(o); });
    who.value = warScope === 'clan' ? '' : warScope;
    if (who.value !== warScope && warScope !== 'clan') who.value = 'me';
  });
  who.addEventListener('change', () => { warScope = who.value; wrap.replaceWith(RQUM.warStatsView(stats, opts)); });
  const all = el('button', warScope === 'clan' ? 'is-active' : '', '👥 Whole clan');
  all.type = 'button';
  all.addEventListener('click', () => { warScope = 'clan'; wrap.replaceWith(RQUM.warStatsView(stats, opts)); });
  scope.append(who, all);
  top.append(note);
  if (!stats) top.prepend(go);
  wrap.append(top);
  if (opts.clan) wrap.appendChild(scope);
  if (!stats) return wrap;
  // Reports read against the totals the game shows ("of 488 battles"): any gap is said.
  const LABELS = { outgoing: 'attacks', incoming: 'attacks on me', assassinate: 'assassinations', sabotage: 'sabotages', spyOut: 'my spy ops', spyIn: 'spy ops on me (the anonymous ones not counted)' };
  const check = Object.entries(stats.expected || {}).map(([f, n]) => {
    const got = stats.read?.[f] || 0;
    return `${LABELS[f] || f}: ${got}${got === n ? ' ✓' : ` of ${n}`}`;
  });
  if (check.length) top.appendChild(el('span', 'rqum-muted', `· Reports read — ${check.join(' · ')}`));

  // Two sub-tabs (players I attacked / who attacked me), and ⚙ to choose the columns shown
  // (kept in this browser, per table).
  const tabs = el('div', 'rqum-ranking__tabs rqum-war__tabs');
  const gear = el('button', 'rqum-war__gear', '⚙');
  gear.type = 'button';
  gear.title = 'Choose the figures shown';
  const picker = el('div', 'rqum-war__picker');
  picker.hidden = true;
  gear.addEventListener('click', () => { picker.hidden = !picker.hidden; });
  const content = el('div');
  // "Whole clan": "We attacked" / "Attacked us".
  const CLAN_TITLES = { attacked: '⚔️ We attacked', attackers: '🛡️ Attacked us' };
  for (const [key, title] of WAR_TABLES) {
    const b = el('button', '', warScope === 'clan' ? CLAN_TITLES[key] : title);
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', () => { warTab = key; show(); });
    tabs.appendChild(b);
  }
  tabs.append(go, gear);
  wrap.append(tabs, picker, content);

  const hidden = (key) => new Set(warHidden[key] || []);
  const saveHidden = () => globalThis.chrome?.storage?.local?.set({ rqumWarHidden: warHidden })?.catch?.(() => {});

  // The figures shown: mine, or the clan's (loaded once); the clan tags of the players.
  let data = stats;
  let clanTags = {};
  async function loadExtras() {
    if (warScope === 'clan' && opts.clan) {
      content.replaceChildren(el('p', 'rqum-muted', 'Loading the clan…'));
      const rows = await clanRows;
      data = mergeWarStats(rows);
      note.textContent = `${rows.length} member${rows.length === 1 ? '' : 's'} with RQUM ${rows.length ? '(their figures as of their last Stats reading)' : ''}`;
    } else if (warScope.startsWith('m:') && opts.clan) {
      content.replaceChildren(el('p', 'rqum-muted', 'Loading…'));
      const row = (await clanRows).find((r) => `m:${r.player_id}` === warScope);
      if (!row) { warScope = 'me'; return; }
      data = { ...row.stats, attacked: row.stats?.attacked || {}, attackers: row.stats?.attackers || {} };
      const memberName = RQUM.cleanName(row.name);
      // "⚔️ Rage attacked" / "🛡️ Attacked Rage".
      const titles = { attacked: `⚔️ ${memberName} attacked`, attackers: `🛡️ Attacked ${memberName}` };
      tabs.querySelectorAll('button[data-key]').forEach((b) => { b.textContent = titles[b.dataset.key] || b.textContent; });
      note.textContent = `${memberName}'s figures, as of their last Stats reading (${RQUM.formatAge(row.updated_at)} ago)`;
    }
    const ids = [...new Set(['attacked', 'attackers'].flatMap((k) => Object.keys(data[k] || {})))].filter((id) => /^\d+$/.test(id));
    clanTags = opts.clanOf ? await opts.clanOf(ids).catch(() => ({})) : {};
  }

  function show() {
    if (!WAR_TABLES.some(([k]) => k === warTab)) warTab = WAR_TABLES[0][0];
    gear.hidden = false;
    const [key, , allCols] = WAR_TABLES.find(([k]) => k === warTab) || WAR_TABLES[0];
    tabs.querySelectorAll('button[data-key]').forEach((b) => b.classList.toggle('is-active', b.dataset.key === key));
    // The column picker of this table.
    picker.replaceChildren(...allCols.map(([k, , full]) => {
      const label = el('label', 'rqum-war__pick');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = !hidden(key).has(k);
      box.addEventListener('change', () => {
        const h = hidden(key);
        if (box.checked) h.delete(k); else h.add(k);
        warHidden[key] = [...h];
        saveHidden();
        drawTable();
      });
      label.append(box, ` ${full}`);
      return label;
    }));
    const rows = Object.entries(data[key] || {}).map(([id, p]) => ({ id, ...p }))
      .filter((p) => allCols.some(([k]) => p[k]));
    let sortKey = allCols.find(([k]) => k === 'gold') ? 'gold' : allCols[0][0];
    const table = el('table', 'rqum-war__table');
    // 🔍 Filter by name or clan tag (kept when the sub-tab changes).
    const search = el('input', 'rqum-lb__search rqum-war__search');
    search.type = 'search';
    search.placeholder = 'Search: name or clan tag';
    search.value = warQuery;
    search.addEventListener('input', () => { warQuery = search.value; drawTable(); });
    const count = el('p', 'rqum-muted');
    function drawTable() {
      const q = warQuery.trim().toLowerCase();
      const shown = q ? rows.filter((p) => `${p.name || ''} ${clanTags[p.id] || ''}`.toLowerCase().includes(q)) : rows;
      count.textContent = q ? `${shown.length} of ${rows.length} players` : `${rows.length} player${rows.length === 1 ? '' : 's'}`;
      const cols = allCols.filter(([k]) => !hidden(key).has(k));
      if (!cols.some(([k]) => k === sortKey) && cols.length) sortKey = cols[0][0];
      rows.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0) || String(a.name).localeCompare(String(b.name)));
      const head = el('tr');
      head.appendChild(el('th', '', 'Player'));
      for (const [k, label, full] of cols) {
        const th = el('th', `is-num${k === sortKey ? ' is-sorted' : ''}`, label);
        th.title = `${full} (click: sort)`;
        th.addEventListener('click', () => { sortKey = k; drawTable(); });
        head.appendChild(th);
      }
      const sum = el('tr', 'rqum-war__total');
      sum.appendChild(el('td', '', 'Total'));
      for (const [k] of cols) sum.appendChild(el('td', 'is-num', RQUM.formatNumber(shown.reduce((t, p) => t + (p[k] || 0), 0))));
      const body = shown.flatMap((p) => {
        const tr = el('tr');
        // In the small window, names cut after 5 characters ("Charm…"), whole on hover.
        const full = p.name || `#${p.id}`;
        const short = opts.compact && [...full].length > 5 ? `${[...full].slice(0, 5).join('')}…` : full;
        // The clan tag before the name, as in the other tabs ("[TGO] Charm…").
        const name = el('td', 'rqum-war__name', RQUM.withClan(short, clanTags[p.id]));
        name.title = RQUM.withClan(full, clanTags[p.id]);
        // ▸: the last 10 battles with this player, and the gold over time.
        const fold = el('button', 'rqum-war__fold', '▸');
        fold.type = 'button';
        fold.title = 'Last battles with this player';
        name.prepend(fold);
        tr.appendChild(name);
        for (const [k] of cols) {
          const td = el('td', 'is-num', p[k] ? RQUM.formatNumber(p[k]) : '');
          if (p[k] && td.textContent !== RQUM.formatExact(p[k])) td.title = RQUM.formatExact(p[k]);
          tr.appendChild(td);
        }
        const detail = el('tr', 'rqum-war__detail');
        detail.hidden = true;
        const cell = el('td');
        cell.colSpan = cols.length + 1;
        detail.appendChild(cell);
        fold.addEventListener('click', (e) => {
          e.stopPropagation();
          detail.hidden = !detail.hidden;
          fold.textContent = detail.hidden ? '▸' : '▾';
          if (!detail.hidden && !cell.childElementCount) cell.append(...battleList(p, key));
        });
        tr.addEventListener('click', () => select(p, key, tr));
        if (selected?.id === p.id && selected.key === key) tr.classList.add('is-selected');
        return [tr, detail];
      });
      table.replaceChildren(head, sum, ...body);
    }
    drawTable();
    const scroll = el('div', 'rqum-war__scroll');
    scroll.appendChild(table);
    const layout = el('div', `rqum-war__layout${opts.compact ? ' is-compact' : ''}`);
    const left = el('div', 'rqum-war__left');
    left.append(...(rows.length ? [search, count, scroll] : [el('p', 'rqum-muted', 'Nobody.')]));
    layout.append(left, side);
    content.replaceChildren(layout);
    // The first player of the table is chosen at first, and when the sub-tab changes; in the
    // small window nobody until a player is clicked (the card and its graph take room there).
    if (opts.compact && selected?.key !== key) { selected = null; side.replaceChildren(); }
    else if ((!selected || selected.key !== key) && rows[0]) select(rows[0], key, table.querySelector('tr:nth-child(3)'));
    else paintSide();
  }

  // ---- The side panel: the chosen player, a graph of the figure chosen ----------------
  const side = el('div', 'rqum-war__side');
  let selected = null;
  let sideStat = 'gold';
  const SIDE_STATS = {
    attacked: [['gold', '💰 Gold'], ['attacks', '⚔️ Attacks'], ['killed', '💀 Kills'], ['lost', '🩸 Losses'], ['assassinated', '🗡️ Assassinated'], ['sabotages', '💥 Sabotages']],
    attackers: [['gold', '💰 Gold taken'], ['attacks', '⚔️ Attacks'], ['killed', '🩸 My losses'], ['lost', '💀 Kills']],
  };
  function select(p, key, tr) {
    selected = { ...p, key };
    content.querySelectorAll('.rqum-war__table tr.is-selected').forEach((r) => r.classList.remove('is-selected'));
    tr?.classList.add('is-selected');
    paintSide();
  }
  // Same look as the RQUM tab's card: one line per figure (label, value); a tap on a line opens
  // its graph (added up over time) right under it.
  function paintSide() {
    if (!selected) { side.replaceChildren(); return; }
    const choices = SIDE_STATS[selected.key] || SIDE_STATS.attacked;
    if (sideStat !== null && !choices.some(([k]) => k === sideStat)) sideStat = choices[0][0];
    const card = el('div', 'rqum-card');
    card.appendChild(el('div', 'rqum-card__title', RQUM.withClan(selected.name || `#${selected.id}`, clanTags[selected.id])));
    const last = selected.recent?.[0]?.at;
    card.appendChild(el('div', 'rqum-card__head', last ? `Last battle ${RQUM.formatAge(last)} ago` : ' '));
    // Battle totals with them (both ways) on top of the card.
    card.appendChild(RQUM.battleTotals(data.attacked?.[selected.id], data.attackers?.[selected.id], data.spies?.[selected.id] || null));
    for (const [k, label] of choices) {
      const line = el('div', 'rqum-card__row rqum-card__row--graph');
      line.tabIndex = 0;
      line.append(el('span', 'rqum-card__label', label), el('span', 'rqum-card__value', RQUM.formatNumber(selected[k] || 0)), el('span', 'rqum-card__age', ''));
      const detail = el('div', 'rqum-card__detail');
      detail.hidden = k !== sideStat;
      if (!detail.hidden) {
        let total = 0;
        const series = Object.keys(selected.hours || {}).sort()
          .map((h) => ({ hour: `${h}:00:00Z`, v: (total += selected.hours[h][k] || 0) }));
        detail.append(el('div', '', `${label}, added up over time`), RQUM.historyChart(series));
      }
      line.addEventListener('click', () => { sideStat = k === sideStat ? null : k; paintSide(); });
      card.append(line, detail);
    }
    const profile = el('a', 'rqum-war__side-link', 'Open card →');
    profile.href = '#';
    profile.addEventListener('click', (e) => { e.preventDefault(); opts.pick?.(selected.id, selected.name); });
    card.appendChild(profile);
    side.replaceChildren(card);
  }

  loadExtras().then(show, show);
  return wrap;
};

// The game's bell: how many notifications are unread (its own /api/notifications, read only;
// marking them read is a separate call RQUM never makes). 0 when it cannot be read.
RQUM.unreadNotifications = async () => {
  try {
    const res = await fetch('/api/notifications', { credentials: 'include', headers: { Accept: 'application/json' } });
    if (!res.ok) return 0;
    const d = await res.json();
    const byCat = d?.unread_by_category;
    if (byCat && typeof byCat === 'object') return Object.values(byCat).reduce((n, v) => n + (Number(v) || 0), 0);
    return Number(d?.unread_notifications) || 0;
  } catch (_) { return 0; }
};

// ---- Offline banner: Supabase not reachable, RQUM shows its last copies (background.js) ----
(() => {
  if (window.top !== window || typeof chrome === 'undefined' || !chrome.storage?.local) return; // (the web page has no extension storage)
  const KEY = 'rqumOffline';
  let bar = null;
  const show = (o) => {
    if (!o) { bar?.remove(); bar = null; return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'rqum-offline-bar';
      document.body.appendChild(bar);
    }
    const mins = Math.max(1, Math.round((Date.now() - (o.dataAt || o.since)) / 60000));
    const age = mins >= 120 ? `${Math.round(mins / 60)} h` : `${mins} min`;
    bar.textContent = `⚠️ RQUM offline: database not reachable, showing data from ${age} ago`;
    bar.title = `Since ${new Date(o.since).toLocaleTimeString()}. RQUM tries again by itself; this goes away once the database answers.`;
  };
  chrome.storage.local.get(KEY).then((r) => show(r?.[KEY])).catch(() => {});
  chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[KEY]) show(ch[KEY].newValue); });
})();

// ---- FFA answers form (ffa-ask.js popup, the web page's FFA tab) --------------------------
// The 3 questions: gold from (a value, "3x" GPT, or never), hours (local time, saved in UTC
// minutes), fort threshold (%). s: rqum_member_settings' answer; myId: my player id;
// save({ gold, gpt, from, to, fort }) -> { ok, error }; onSaved(); cancel: () => void or null.
RQUM.ffaAnswerForm = (s, myId, { save, onSaved, cancel, note } = {}) => {
  const pad = (n) => String(n).padStart(2, '0');
  const off = () => new Date().getTimezoneOffset();
  const toUtc = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return (((h * 60 + m + off()) % 1440) + 1440) % 1440; };
  const toLocal = (min) => { const v = (((min - off()) % 1440) + 1440) % 1440; return `${pad(Math.floor(v / 60))}:${pad(v % 60)}`; };
  s = s || {};
  const answered = !!s.ffa_answered?.[myId];
  const box = el('form', 'rqum-ffa-ask__box');
  box.append(el('h3', '', '⚔️ RQUM FFA: when may the clan attack you?'),
    el('p', 'rqum-muted', 'Members see you in their Attack lists only when all 3 answers allow it.'));

  const never = el('input'); never.type = 'checkbox';
  const gold = el('input', 'rqum-ffa-ask__gold');
  gold.placeholder = '5M, 800k, 0 or 3x';
  gold.title = 'A number like 5M, 800k or 0 (any gold), or "3x" for 3 times your gold per turn';
  if (s.attack_gpt?.[myId] != null) gold.value = `${Number(s.attack_gpt[myId])}x`;
  else if (s.attack_gold_set?.[myId] != null) gold.value = RQUM.formatNumber(s.attack_gold_set[myId]);
  else if (answered) never.checked = true;
  const syncNever = () => { gold.disabled = never.checked; };
  never.addEventListener('change', syncNever);
  syncNever();
  const q1 = el('div', 'rqum-ffa-ask__q');
  const neverLbl = el('label', 'rqum-muted');
  neverLbl.append(never, ' never attack me');
  q1.append(el('b', '', '1. From how much gold on hand? '), gold, ' ', neverLbl,
    el('div', 'rqum-muted', 'A value (5M, 800k, 0 = any) or times your gold per turn (3x).'));

  const from = el('input'); from.type = 'time'; from.required = true;
  const to = el('input'); to.type = 'time'; to.required = true;
  const w = s.open_window?.[myId];
  from.value = w ? toLocal(w[0]) : '00:00';
  to.value = w ? toLocal(w[1]) : '00:00';
  const q2 = el('div', 'rqum-ffa-ask__q');
  q2.append(el('b', '', '2. Between which hours? '), 'from ', from, ' to ', to,
    el('div', 'rqum-muted', 'Your local time. The same hour twice (00:00 to 00:00) = all day; 23:00 to 08:00 goes across midnight.'));

  const fort = el('input'); fort.type = 'number'; fort.min = '0'; fort.max = '100'; fort.required = true;
  fort.value = s.open_fort?.[myId] ?? 50;
  const q3 = el('div', 'rqum-ffa-ask__q');
  q3.append(el('b', '', '3. Not attacked any more when my fort is under '), fort, ' %', el('div', 'rqum-muted', '0 = whatever my fort.'));

  const ok = el('button', 'rqum-btn', 'Save');
  ok.type = 'submit';
  const actions = el('div', 'rqum-ffa-ask__actions');
  actions.appendChild(ok);
  if (cancel) {
    const c = el('button', 'rqum-btn rqum-btn--ghost', 'Cancel');
    c.type = 'button';
    c.addEventListener('click', cancel);
    actions.appendChild(c);
  }
  if (note) actions.appendChild(el('span', 'rqum-muted', note));
  box.append(q1, q2, q3, actions);

  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    let g = null; let x = null;
    if (!never.checked) {
      const raw = gold.value.trim().toLowerCase().replace(/\s+/g, '');
      const times = raw.match(/^(\d+(?:[.,]\d+)?)x$|^x(\d+(?:[.,]\d+)?)$/);
      if (times) x = Math.round(Number((times[1] || times[2]).replace(',', '.')) * 100);
      else {
        g = raw === '' ? NaN : RQUM.parseGold(gold.value);
        if (g == null || Number.isNaN(g)) return RQUM.toast('Gold: a number like 5M, 800k or 0, or 3x; or tick "never"', true);
      }
    }
    const f = Number(fort.value);
    if (!(f >= 0 && f <= 100)) return RQUM.toast('Fort: from 0 to 100 %', true);
    ok.disabled = true;
    const r = await save({ gold: g, gpt: x, from: toUtc(from.value), to: toUtc(to.value), fort: Math.round(f) });
    ok.disabled = false;
    if (!r?.ok) return RQUM.toast(r?.error || 'Not saved', true);
    RQUM.toast('Saved: your FFA answers');
    onSaved?.();
  });
  return box;
};
