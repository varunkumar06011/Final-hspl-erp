/**
 * Files Construction Progress photos by what the uploader wrote ("ground floor pillars cast"),
 * with no AI: the words are compared with the project's own stage and work-item names, and
 * loosely worded descriptions still find the closest one.
 *
 * - Words are compared forgivingly: spelling variants (1st / first / 1, pillars / columns,
 *   basement / cellar), typos and shortened words (grnd flor, pilars) count as the same word.
 * - A stage name matches when at least two thirds of its words are in the description (all of them
 *   for a one- or two-word name); inside a matched stage half of an item name's words is enough. A name written "a / b" is several alternatives: the best counts.
 * - The stage that matched the most words wins; the work item inside it is picked the same
 *   way, and when no item is close enough the photo goes to the stage only.
 * - A real tie (the description names two stages, or only a word every floor shares) or no
 *   close name returns null: the photo stays "not sorted" for a person.
 */
export interface MatchItem {
  id: string;
  name: string;
}
export interface MatchStage {
  id: string;
  name: string;
  items: MatchItem[];
}
export interface MatchResult {
  stageId: string;
  itemId: string | null;
}

/** Words that carry no meaning on their own. */
const FILLER = new Set(['floor', 'level', 'work', 'works', 'and', 'of', 'the', 'a', 'in', 'at', 'for', 'to', 'on', 'with', 'is', 'are', 'was', 'were', 'done', 'new']);

/** Spelling variants and a few Telugu words (written in Telugu script) mapped to one canonical word. */
const SYNONYMS: Record<string, string> = {
  first: '1', frst: '1', frist: '1', fisrt: '1', scnd: '2', secnd: '2', thrd: '3', forth: '4', frth: '4', '1st': '1', one: '1', second: '2', '2nd': '2', two: '2', third: '3', '3rd': '3', three: '3', fourth: '4', '4th': '4', four: '4',
  fifth: '5', '5th': '5', five: '5', sixth: '6', '6th': '6', seven: '7', seventh: '7', '7th': '7',
  gf: 'ground', g: 'ground', basement: 'cellar', cellars: 'cellar', b1: 'cellar', stilt: 'cellar',
  roof: 'terrace', rooftop: 'terrace', top: 'terrace',
  pillar: 'column', pillars: 'column', columns: 'column', column: 'column', coloumn: 'column',
  beams: 'beam', slabs: 'slab', slab: 'slab', roofing: 'slab', shuttering: 'shuttering', centering: 'shuttering',
  rebar: 'steel', reinforcement: 'steel', bars: 'steel', brick: 'brickwork', bricks: 'brickwork', blockwork: 'brickwork', masonry: 'brickwork',
  plastering: 'plaster', painting: 'paint', tiling: 'tile', tiles: 'tile', flooring: 'tile', electrical: 'electric', plumbing: 'plumb',
  stairs: 'staircase', stair: 'staircase', staircase: 'staircase', foundations: 'foundation', footing: 'foundation', footings: 'foundation',
  lintel: 'beam', lintels: 'beam', formwork: 'shuttering', centring: 'shuttering', marble: 'tile', granite: 'tile', vitrified: 'tile',
  putty: 'paint', primer: 'paint', emulsion: 'paint', wiring: 'electric', cable: 'electric', cables: 'electric', conduit: 'electric', conduits: 'electric',
  pipe: 'plumb', pipes: 'plumb', pipeline: 'plumb', sanitary: 'plumb', drains: 'drainage', drain: 'drainage', door: 'door', window: 'window', lifts: 'lift', elevator: 'lift', elevators: 'lift',
  excavation: 'excavate', waterproof: 'waterproofing', hvac: 'ac', ducting: 'ac',
  'గ్రౌండ్': 'ground', 'సెల్లార్': 'cellar', 'బేస్‌మెంట్': 'cellar', 'పిల్లర్': 'column', 'పిల్లర్లు': 'column', 'కాలమ్': 'column', 'కాలమ్స్': 'column',
  'బీమ్': 'beam', 'బీమ్స్': 'beam', 'స్లాబ్': 'slab', 'మొదటి': '1', 'రెండవ': '2', 'మూడవ': '3', 'నాలుగవ': '4', 'టెర్రేస్': 'terrace', 'ఫ్లోర్': 'floor',
};

const clean = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);

const SYNONYM_KEYS = Object.keys(SYNONYMS);

/** Canonical words of a text; plural 's' dropped from long English words, ordinal words turned into numbers. */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const raw of clean(text)) {
    const plain = raw.length > 3 && raw.endsWith('s') && /^[a-z]+$/.test(raw) ? raw.slice(0, -1) : raw;
    let w = SYNONYMS[raw] ?? SYNONYMS[plain];
    // A misspelt synonym ("pilars") still maps to its word.
    if (!w && raw.length >= 6 && /^[a-z]+$/.test(raw)) {
      const key = SYNONYM_KEYS.find((k) => k.length >= 6 && k[0] === raw[0] && /^[a-z]+$/.test(k) && distance(raw, k) <= 1);
      if (key) w = SYNONYMS[key];
    }
    w = w ?? plain;
    if (!FILLER.has(w)) out.push(w);
  }
  return out;
}

/** Edit distance with swapped neighbours counted as one edit. */
function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** True when two words are the same, a shortened form of each other, or a typo apart (more edits allowed in longer words). */
function same(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d/.test(a) || /^\d/.test(b)) return false;
  const short = Math.min(a.length, b.length);
  const long = Math.max(a.length, b.length);
  if (short >= 5 && (a.startsWith(b) || b.startsWith(a))) return true;
  if (short < 4 || a[0] !== b[0]) return false;
  return distance(a, b) <= (long >= 6 ? 2 : 1);
}

/** Share of a stage's (or unplaced item's) words a description must contain. */
const MIN_COVERAGE = 2 / 3;
/** Inside a stage that already matched, half of an item's words is enough. */
const MIN_ITEM_COVERAGE = 0.5;

/**
 * How well the description covers the name: (words found) * 10 + share found, or 0 when too few
 * are there. A name written with "/" or "," ("Columns / pillars") is several alternative names:
 * the best one counts.
 */
function score(name: string, desc: string[], min = MIN_COVERAGE): number {
  let top = 0;
  for (const alt of name.split(/[/,]/)) {
    const need = words(alt);
    if (!need.length) continue;
    const found = need.filter((n) => desc.some((d) => same(n, d))).length;
    const coverage = found / need.length;
    if (found >= 1 && coverage >= min) top = Math.max(top, found * 10 + coverage);
  }
  return top;
}

function best<T>(candidates: { value: T; score: number }[]): T | null {
  const top = Math.max(0, ...candidates.map((c) => c.score));
  if (!top) return null;
  const winners = candidates.filter((c) => c.score === top);
  return winners.length === 1 ? winners[0].value : null;
}

export function matchDescription(description: string | null | undefined, stages: MatchStage[]): MatchResult | null {
  const desc = words(description ?? '');
  if (!desc.length) return null;

  const stage = best(stages.map((s) => ({ value: s, score: score(s.name, desc) })));
  if (stage) {
    const item = best(stage.items.map((i) => ({ value: i, score: score(i.name, desc, MIN_ITEM_COVERAGE) })));
    return { stageId: stage.id, itemId: item?.id ?? null };
  }
  // No stage named: an item that only one stage has ("raft", "false ceiling") is enough.
  const all = stages.flatMap((s) => s.items.map((i) => ({ value: { s, i }, score: score(i.name, desc) })));
  const hit = best(all);
  return hit ? { stageId: hit.s.id, itemId: hit.i.id } : null;
}
