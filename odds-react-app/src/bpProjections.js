// Weekly median projections from BettingPros consensus props.
//
// Extracted from TotalContainer so other views (e.g. the ESPN lineup import)
// can compute the exact same numbers. It takes the season as a parameter and
// returns results instead of setting state.
//
// Only the FIRST and LAST data file of the week are loaded (a week can have
// well over a hundred snapshots, and loading every one made the page crawl),
// plus the week's CARRY file, which the fetch workflow maintains as the union
// of every prop seen so far this week at its last posted value (see
// scripts/merge-bp-carry.sh):
//   - the last file supplies the current projection,
//   - the first file supplies the baseline for the Δ column,
//   - the carry file supplies the last posted value for any prop missing
//     from the last file; a player who is complete in the carry but not in
//     the last file is kept and flagged `stale` so the table can highlight
//     him. Weeks without a carry file fall back to the first file for this.

import { UNIVERSAL_VIG } from "./constants";
import { americanToDecimal, impliedYards, isFetchable, poissonRate } from "./util";

// Base URL for the BettingPros data files. Defaults to the committed files on
// GitHub; override with REACT_APP_BP_BASE (e.g. "/BettingProsFiles/" served
// from public/) to test locally-generated files before committing them.
export const BP_BASE =
  process.env.REACT_APP_BP_BASE ||
  "https://raw.githubusercontent.com/seoularpro/OddsVis/main/BettingProsFiles/";

// The stale-player and odds-weighted-line markers only apply from this season
// on. Earlier seasons still use the same math and keep the same players, but
// are shown without the markers or their footnotes.
export const MARKERS_FROM_SEASON = 2026;

// Same name cleanup the projection parsers apply to BettingPros names; use it
// on names from other sources (ESPN) before looking up a projection.
export function normalizePlayerName(name) {
  return (name || "")
    .replace(/\./g, "")
    .replace(/ jr/i, "")
    .replace(/ sr/i, "")
    .replace(/ Jr/i, "");
}

const POSITION_CODE = { QB: 0, RB: 1, WR: 2, TE: 3 };

// Prop keys, their BettingPros market ids, and the label used in the
// "missing props" messages.
const PROPS = {
  anyTD: { market: 78, label: "AnyTD" },
  rushYds: { market: 107, label: "RushYds" },
  recYds: { market: 105, label: "RecYds" },
  recs: { market: 104, label: "Recs" },
  passTD: { market: 102, label: "PassTDs" },
  passYds: { market: 103, label: "PassYds" },
  ints: { market: 101, label: "Ints" },
};
const PROP_KEYS = Object.keys(PROPS);

// Props a player must have to appear in the main table, by position filter.
// A player is complete if ANY listed set is fully present.
const QB_SET = ["anyTD", "rushYds", "passTD", "passYds", "ints"];
const RB_SET = ["anyTD", "rushYds", "recYds", "recs"];
const WR_SET = ["anyTD", "recYds", "recs"];
function requiredSetsFor(pos) {
  if (pos == 0) return [QB_SET];
  if (pos == 1) return [RB_SET];
  if (pos == 2 || pos == 3) return [WR_SET];
  if (pos == 98) return [WR_SET]; // FLEX: the RB set is a superset of this
  return [WR_SET, QB_SET]; // SUPERFLEX
}

// Labels of the props `name` lacks in `maps` for the requirement closest to
// being met. Empty array => the player is complete.
function missingProps(name, maps, pos) {
  let best = null;
  for (const set of requiredSetsFor(pos)) {
    const missing = set.filter((k) => !maps[k].has(name));
    if (best === null || missing.length < best.length) best = missing;
    if (best.length === 0) break;
  }
  return best.map((k) => PROPS[k].label);
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

async function fetchBPFile(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const data = await response.json();
    return data && Array.isArray(data.props) ? data : null;
  } catch (e) {
    return null;
  }
}

// The fetch workflow records the index of the newest file for the week in
// `<year>lastIndex<week>.txt` (committed together with the data file).
async function fetchLastIndexHint(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const n = parseInt((await response.text()).trim(), 10);
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch (e) {
    return null;
  }
}

/**
 * Load the first and last BettingPros files of the week, plus its carry file.
 * @returns {Promise<{ first: object|null, last: object|null, carry: object|null,
 *   lastIndex: number }>}
 *   `last` is null when the week has a single file; `carry` is null for weeks
 *   the workflow never wrote a carry file for.
 */
export async function loadFirstAndLastFiles({ week, year }) {
  const yearPrefix = year != 2023 ? year : "";
  const fileUrl = (i) => BP_BASE + yearPrefix + "week" + week + "" + i;

  const [first, hint, carry] = await Promise.all([
    fetchBPFile(fileUrl(0)),
    fetchLastIndexHint(BP_BASE + yearPrefix + "lastIndex" + week + ".txt"),
    fetchBPFile(BP_BASE + yearPrefix + "carry" + week + ".json"),
  ]);
  if (!first) return { first: null, last: null, carry: null, lastIndex: -1 };

  // Fast path: the recorded index. Walk backwards in case the newest file is
  // not (yet) served, e.g. a CDN cache lag.
  if (hint !== null) {
    for (let i = hint; i >= 1; i--) {
      const last = await fetchBPFile(fileUrl(i));
      if (last) return { first, last, carry, lastIndex: i };
    }
    return { first, last: null, carry, lastIndex: 0 };
  }

  // No hint (older seasons): probe for existence with HEAD requests, which
  // don't transfer the file bodies, then load only the last one.
  let lastIndex = 0;
  while (await isFetchable(fileUrl(lastIndex + 1), "HEAD")) lastIndex++;
  if (lastIndex === 0) return { first, last: null, carry, lastIndex: 0 };
  const last = await fetchBPFile(fileUrl(lastIndex));
  return last
    ? { first, last, carry, lastIndex }
    : { first, last: null, carry, lastIndex: 0 };
}

// ---------------------------------------------------------------------------
// Parsing one file into a snapshot of per-prop fantasy-point values
// ---------------------------------------------------------------------------

// Players whose yardage line was materially corrected for lopsided odds
// (see impliedYards). Surfaced in the table as a footnote marker.
const YARDAGE_ADJUST_FLAG = 0.05; // relative shift that earns a marker

// Garbled prices. BettingPros occasionally posts a consensus price that
// belongs to a different line (e.g. Goff's over-1.5-TD price of -185 on the
// 2.5 line), an alt-line price on the main line (Zay Flowers 71 rec yds at
// -300), or another market's / a pulled line's price (Sam Darnold's anytime
// TD at -3233, i.e. his odds to throw a TD; Lamar Jackson's 1.5 pass TDs at
// -99900). Any of them inflates the projection badly, so such entries are
// dropped and the prop falls back to an earlier value (see
// projectionsFromFiles).
//   - Consensus vs. best book on the same line: implied over-probabilities
//     this far apart can't both describe that line.
const BOOK_MISMATCH_PROB = 0.2;
//   - Main yardage lines are priced near even; beyond this they're alt lines.
const MAX_YARDAGE_ODDS = 250;
const YARDAGE_KEYS = ["rushYds", "recYds", "passYds"];
//   - Count props (anytime TD, receptions, passing TDs, interceptions) sit on
//     half-integer lines, so a main line can be shaded further (Gibbs'
//     anytime TD runs -400 to -450) but never to a near-certainty: beyond
//     this the over is 80%+ after the vig and the price isn't for that line.
//     Only the short side is checked; a long price just means a small
//     number, and /offers-only entries have no book price to compare.
const MAX_COUNT_ODDS = 600;

const impliedProb = (americanOdds) => 1 / americanToDecimal(americanOdds);

function isGarbledPrice(playerOdds, key) {
  const over = playerOdds.over || {};
  const odds = Number(over.consensus_odds);
  if (!Number.isFinite(odds) || odds === 0) return false;
  if (YARDAGE_KEYS.includes(key)) {
    if (Math.abs(odds) > MAX_YARDAGE_ODDS) return true;
  } else if (odds < -MAX_COUNT_ODDS) {
    return true;
  }
  const bookOdds = Number(over.odds);
  if (
    over.line != null &&
    Number(over.line) === Number(over.consensus_line) &&
    Number.isFinite(bookOdds) &&
    bookOdds !== 0 &&
    Math.abs(impliedProb(odds) - impliedProb(bookOdds)) > BOOK_MISMATCH_PROB
  ) {
    return true;
  }
  return false;
}

// Thin markets. When a player's status turns uncertain (an injury, an MRI)
// the mainstream books pull his props and the consensus is left to one or
// two fringe books that shade both sides instead of moving the line: Michael
// Penix Jr.'s 1.5 pass TDs went to -234 over / -134 under after a Friday
// back injury, from two books where every other QB had 14+. The price looks
// plausible on its own; the giveaway is an over and under that add up far
// past the usual vig. Healthy props sit near UNIVERSAL_VIG (across the 2026
// snapshots the median is 1.065, the 99th percentile 1.09).
//
// Unlike a garbled price, a thin one isn't dropped outright: it's replaced
// by an earlier healthy price this week when there is one (the carry's, or
// the first file's once the carry has picked up the thin price too), and the
// player is flagged stale, since the real market is gone from the latest
// odds. Otherwise it's used as before, so a backup who only ever drew a thin
// market keeps his projection. See projectionsFromFiles. Needs both sides on
// the same line, so /offers-only entries are never thin.
const MAX_OVERROUND = 1.12;

function isThinMarket(playerOdds) {
  const over = playerOdds.over || {};
  const under = playerOdds.under || {};
  const overOdds = Number(over.consensus_odds);
  const underOdds = Number(under.consensus_odds);
  return (
    over.consensus_line != null &&
    under.consensus_line != null &&
    Number(under.consensus_line) === Number(over.consensus_line) &&
    Number.isFinite(overOdds) &&
    overOdds !== 0 &&
    Number.isFinite(underOdds) &&
    underOdds !== 0 &&
    impliedProb(overOdds) + impliedProb(underOdds) > MAX_OVERROUND
  );
}

/**
 * @returns {{ anyTD: Map, rushYds: Map, recYds: Map, recs: Map, passTD: Map,
 *   passYds: Map, ints: Map, adjusted: Map<string, string[]>,
 *   seenIn: Object<string, Map<string, number>>,
 *   garbled: Object<string, Set<string>>, thin: Object<string, Map> }}
 *   Every prop map is player name -> fantasy points contributed by that prop.
 *   `seenIn[prop]` is player name -> index of the snapshot the value came
 *   from (only present for carry files, via `carry_index`). Garbled prices
 *   are left out (names in `garbled[prop]`); thin-market prices are kept
 *   apart in `thin[prop]` (see isThinMarket).
 */
export function parseSnapshot(
  data,
  { receptionMultiplier, passTdPoints, playerToPosition }
) {
  const snap = { adjusted: new Map(), seenIn: {}, garbled: {}, thin: {} };
  PROP_KEYS.forEach((k) => {
    snap[k] = new Map();
    snap.seenIn[k] = new Map();
    snap.garbled[k] = new Set();
    snap.thin[k] = new Map();
  });
  if (!data || !Array.isArray(data.props)) return snap;

  const flagAdjusted = (playerName, label, line, implied) => {
    const l = Number(line);
    if (!(l > 0) || !Number.isFinite(implied)) return;
    if (Math.abs(implied - l) / l > YARDAGE_ADJUST_FLAG) {
      const list = snap.adjusted.get(playerName) || [];
      if (!list.includes(label)) list.push(label);
      snap.adjusted.set(playerName, list);
    }
  };

  let allMarkets = data.props.slice();

  // Fallback: /props is missing consensus lines for some players
  // (e.g. QB anytime-TD / interceptions), but /offers still has them.
  // For any (market, player) absent from /props, synthesize a
  // props-shaped entry from the distilled /offers data so the same
  // parsing loops below pick it up. See BettingProFetch.yml.
  if (Array.isArray(data.offers)) {
    const present = new Set(
      allMarkets.map(
        (m) => m.market_id + "|" + normalizePlayerName(m.participant?.name)
      )
    );
    for (const o of data.offers) {
      const key = o.market_id + "|" + normalizePlayerName(o.name);
      if (present.has(key)) continue;
      present.add(key);
      allMarkets.push({
        market_id: o.market_id,
        participant: {
          name: o.name,
          player: { position: o.position || "" },
        },
        over: { consensus_odds: o.odds, consensus_line: o.line },
        carry_index: o.carry_index,
      });
    }
  }

  // The anytime-TD market is the authoritative position source (it always
  // overwrites); the other markets only fill in players it didn't cover.
  const recordPosition = (name, playerOdds, overwrite) => {
    const position = (playerOdds.participant.player.position || "").slice();
    const code = POSITION_CODE[position];
    if (code === undefined) return;
    if (overwrite || !playerToPosition.has(name)) {
      playerToPosition.set(name, code);
    }
  };

  // De-vigged probability of the over, clamped so extreme prices stay
  // finite (see impliedYards for the same treatment of yardage).
  const overProbability = (playerOdds) =>
    Math.min(
      0.95,
      Math.max(
        0.05,
        1 / americanToDecimal(playerOdds.over.consensus_odds) / UNIVERSAL_VIG
      )
    );

  // Expected count for a count-style prop (receptions, passing TDs,
  // interceptions): the Poisson rate whose P(X >= line + 0.5) matches the
  // de-vigged over price. See poissonRate for why not `line - 0.5 + pOver`.
  const impliedCount = (playerOdds) =>
    poissonRate(
      overProbability(playerOdds),
      Number(playerOdds.over.consensus_line) + 0.5
    );

  // Expected touchdowns behind an anytime-TD price: -ln(1 - p), which counts
  // the multi-TD games that P(>= 1) alone leaves out. Prices beyond
  // MAX_COUNT_ODDS never get here (see isGarbledPrice).
  const impliedTouchdowns = (playerOdds) =>
    poissonRate(overProbability(playerOdds), 1);

  for (const key of PROP_KEYS) {
    const market = allMarkets.filter(
      (m) => m.market_id == PROPS[key].market
    );
    for (const playerOdds of market) {
      const name = normalizePlayerName(playerOdds.participant.name.slice());
      recordPosition(name, playerOdds, key === "anyTD");
      if (isGarbledPrice(playerOdds, key)) {
        snap.garbled[key].add(name);
        continue;
      }
      const thin = isThinMarket(playerOdds);

      let value;
      if (key === "anyTD") {
        value = impliedTouchdowns(playerOdds) * 6;
      } else if (key === "rushYds" || key === "recYds" || key === "passYds") {
        const implied = impliedYards(
          playerOdds.over.consensus_line,
          playerOdds.over.consensus_odds
        );
        if (!thin) {
          flagAdjusted(
            name,
            PROPS[key].label,
            playerOdds.over.consensus_line,
            implied
          );
        }
        value = implied / (key === "passYds" ? 25 : 10);
      } else if (key === "recs") {
        value = impliedCount(playerOdds) * receptionMultiplier;
      } else if (key === "passTD") {
        value = impliedCount(playerOdds) * passTdPoints;
      } else if (key === "ints") {
        value = impliedCount(playerOdds) * -2;
      }
      if (thin) {
        snap.thin[key].set(name, value);
        continue;
      }
      snap[key].set(name, value);
      if (Number.isInteger(playerOdds.carry_index)) {
        snap.seenIn[key].set(name, playerOdds.carry_index);
      }
    }
  }
  return snap;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

/**
 * @param {{ pos: number, mode: number, week: number, year: number, passTdPoints?: number }} opts
 *   pos: 0 QB, 1 RB, 2 WR, 3 TE, 98 FLEX, 99 SUPERFLEX (all positions)
 *   mode: 0 Half PPR, 1 Standard, 2 Full PPR
 *   passTdPoints: fantasy points per passing TD (4 default, or 6)
 * @returns {Promise<{
 *   finalList: [string, { ev: number, change: number, pos: number,
 *     adjustedProps: string[], stale: boolean, missingLatest: string[],
 *     lastSeen: Object<string, number> }][],
 *   missingList: [string, string, string][],
 *   lastIndex: number, lastFetched: string|null }>}
 *   `lastFetched` is the UTC timestamp the newest snapshot was taken (from
 *   the carry file), or null when the week has no carry file or the carry
 *   is out of step with the snapshot that was actually loaded.
 *   `change` is the projection delta between the first and last file of the
 *   week. `stale` players were complete earlier in the week but lack
 *   `missingLatest` props in the last file; those props use their last
 *   posted value, and `lastSeen[label]` is the snapshot index it came from
 *   (when known). `stale`/`missingLatest`/`lastSeen`/`adjustedProps` are only
 *   populated for seasons from MARKERS_FROM_SEASON on.
 */
export async function computeBPProjections({
  pos,
  mode,
  week,
  year,
  passTdPoints = 4,
}) {
  const files = await loadFirstAndLastFiles({ week, year });
  return projectionsFromFiles(files, { pos, mode, year, passTdPoints });
}

/**
 * Same as computeBPProjections for several position filters at once, loading
 * the week's files a single time. Used by views that show every position
 * together but still want each position ranked exactly as its own page
 * would (e.g. the trade value chart).
 * @returns {Promise<{ byPosition: Map<number, { finalList, missingList }>,
 *   lastIndex: number, lastFetched: string|null }>}
 */
export async function computeBPProjectionsByPosition({
  positions = [0, 1, 2, 3],
  mode,
  week,
  year,
  passTdPoints = 4,
}) {
  const files = await loadFirstAndLastFiles({ week, year });
  const byPosition = new Map();
  for (const pos of positions) {
    const { finalList, missingList } = projectionsFromFiles(files, {
      pos,
      mode,
      year,
      passTdPoints,
    });
    byPosition.set(pos, { finalList, missingList });
  }
  return {
    byPosition,
    lastIndex: files.lastIndex,
    lastFetched: lastFetchedFrom(files),
  };
}

// When the carry file describes the snapshot that was actually loaded, its
// `fetched_at` says when those odds were pulled.
function lastFetchedFrom({ carry, lastIndex }) {
  if (!carry || carry.last_index !== lastIndex) return null;
  return typeof carry.fetched_at === "string" ? carry.fetched_at : null;
}

// The projection pipeline for one position filter, given the week's already
// loaded files (see loadFirstAndLastFiles).
export function projectionsFromFiles(
  { first, last, carry, lastIndex },
  { pos, mode, year, passTdPoints = 4 }
) {
  let receptionMultiplier = 0.5;
  if (mode == 0) receptionMultiplier = 0.5;
  else if (mode == 1) receptionMultiplier = 0;
  else if (mode == 2) receptionMultiplier = 1;

  const playerToPosition = new Map();
  const ctx = { receptionMultiplier, passTdPoints, playerToPosition };
  // Parse order matters for positions: the carry and first file seed them,
  // the last file (parsed last) gets the final say.
  const carrySnap = carry ? parseSnapshot(carry, ctx) : null;
  const firstSnap = parseSnapshot(first, ctx);
  const lastSnap = last ? parseSnapshot(last, ctx) : firstSnap;
  const singleFile = lastSnap === firstSnap;
  // Last posted value of every prop seen this week. The carry file is the
  // authoritative source; without one, the first file is all we have.
  const baseSnap = carrySnap || firstSnap;

  // Current value per prop: the last file, falling back to the base for
  // props that dropped out, and to the first file for props whose price was
  // garbled or thin everywhere since (the carry repeats the last file's
  // price). A thin-market price is the last resort, used only when the week
  // has no healthy price for the prop (`fromThin`). Δ per prop: last - first
  // when both exist.
  const current = {};
  const change = {};
  const fromThin = {};
  for (const key of PROP_KEYS) {
    current[key] = new Map([...firstSnap[key], ...baseSnap[key]]);
    change[key] = new Map();
    fromThin[key] = new Set();
    lastSnap[key].forEach((value, name) => {
      current[key].set(name, value);
      if (!singleFile && firstSnap[key].has(name)) {
        change[key].set(name, value - firstSnap[key].get(name));
      }
    });
    const thinPrices = new Map([
      ...firstSnap.thin[key],
      ...baseSnap.thin[key],
      ...lastSnap.thin[key],
    ]);
    thinPrices.forEach((value, name) => {
      if (current[key].has(name)) return;
      current[key].set(name, value);
      fromThin[key].add(name);
    });
  }

  const playerToEV = new Map();
  const playerToChange = new Map();
  for (const key of PROP_KEYS) {
    current[key].forEach((value, name) => {
      playerToEV.set(name, (playerToEV.get(name) || 0) + value);
    });
    change[key].forEach((value, name) => {
      playerToChange.set(name, (playerToChange.get(name) || 0) + value);
    });
  }

  // Odds-adjusted markers, taken from whichever file supplied the value.
  const YARD_PROP_BY_LABEL = { RushYds: "rushYds", RecYds: "recYds", PassYds: "passYds" };
  const adjustedFor = (name) => {
    const labels = (lastSnap.adjusted.get(name) || []).slice();
    for (const label of baseSnap.adjusted.get(name) || []) {
      const key = YARD_PROP_BY_LABEL[label];
      if (!lastSnap[key].has(name) && !labels.includes(label)) labels.push(label);
    }
    return labels;
  };
  const PROP_KEY_BY_LABEL = {};
  PROP_KEYS.forEach((k) => (PROP_KEY_BY_LABEL[PROPS[k].label] = k));

  const mapEntries = Array.from(playerToEV.entries());
  mapEntries.sort((a, b) => b[1] - a[1]);

  let finalList = mapEntries.filter(
    (x) =>
      playerToPosition.get(x[0]) == pos ||
      pos == 99 ||
      (pos == 98 && playerToPosition.get(x[0]) != 0 && x[1] > 1)
  );

  const missingList = [];
  const staleProps = new Map();
  finalList = finalList.filter((d) => {
    const name = d[0];
    const missingNow = missingProps(name, current, pos);
    if (missingNow.length > 0) {
      // Never had every required prop this week (only reported for the
      // single-position views, as before).
      if (pos == 0 || pos == 1 || pos == 2 || pos == 3) {
        missingList.push([
          name,
          missingNow.map((l) => " " + l + " ").join(""),
          d[1].toFixed(2),
        ]);
      }
      return false;
    }
    // Complete with carried values but not in the latest snapshot. A prop
    // the latest snapshot did post, just at a garbled price, isn't flagged,
    // nor is one it posted in a thin market when no healthy price exists to
    // replace it (that thin price is what the projection uses). A thin price
    // that was replaced by an earlier healthy one is flagged.
    const missingLatest = missingProps(name, lastSnap, pos).filter((label) => {
      const key = PROP_KEY_BY_LABEL[label];
      if (lastSnap.garbled[key].has(name)) return false;
      if (lastSnap.thin[key].has(name) && fromThin[key].has(name)) return false;
      return true;
    });
    if (missingLatest.length > 0) staleProps.set(name, missingLatest);
    return true;
  });
  const lastSeenFor = (name) => {
    const seen = {};
    for (const label of staleProps.get(name) || []) {
      const idx = baseSnap.seenIn[PROP_KEY_BY_LABEL[label]].get(name);
      if (idx !== undefined) seen[label] = idx;
    }
    return seen;
  };

  const showMarkers = Number(year) >= MARKERS_FROM_SEASON;
  finalList = finalList
    .slice()
    .sort((a, b) => b[1] - a[1])
    .filter((elem) => elem[1] > 5)
    .map((elem) => [
      elem[0],
      {
        ev: elem[1],
        change: playerToChange.get(elem[0]) || 0,
        pos: playerToPosition.get(elem[0]),
        adjustedProps: showMarkers ? adjustedFor(elem[0]) : [],
        stale: showMarkers && staleProps.has(elem[0]),
        missingLatest: showMarkers ? staleProps.get(elem[0]) || [] : [],
        lastSeen: showMarkers ? lastSeenFor(elem[0]) : {},
      },
    ]);
  return {
    finalList,
    missingList,
    lastIndex,
    lastFetched: lastFetchedFrom({ carry, lastIndex }),
  };
}
