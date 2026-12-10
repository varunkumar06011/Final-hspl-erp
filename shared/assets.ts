/**
 * Asset helpers used by both apps: guessing whether a new item is an asset or a
 * consumable (and its category), the readable name of one asset unit, the date it
 * was bought, straight-line depreciation and the unit's life history.
 */

export type GuessedItemType = 'ASSET' | 'CONSUMABLE';

export interface ItemGuess {
  itemType: GuessedItemType;
  category: string;
}

const RULES: { itemType: GuessedItemType; category: string; words: string[] }[] = [
  {
    itemType: 'CONSUMABLE',
    category: 'Medical Consumables',
    words: ['glove', 'syringe', 'needle', 'mask', 'gauze', 'bandage', 'cotton', 'catheter', 'cannula', 'iv set', 'tubing', 'reagent', 'suture', 'electrode', 'gel', 'sanitizer', 'disinfectant', 'medicine', 'tablet strip', 'injection'],
  },
  {
    itemType: 'CONSUMABLE',
    category: 'Housekeeping',
    words: ['sheet', 'blanket', 'pillow cover', 'towel', 'soap', 'detergent', 'phenyl', 'broom', 'mop', 'garbage bag', 'dustbin liner', 'tissue'],
  },
  {
    itemType: 'CONSUMABLE',
    category: 'Stationery',
    words: ['paper', 'pen', 'pencil', 'file folder', 'register book', 'toner', 'ink', 'cartridge', 'stapler pin', 'envelope'],
  },
  {
    itemType: 'CONSUMABLE',
    category: 'Electrical Material',
    words: ['wire', 'cable', 'switch', 'socket', 'bulb', 'tube light', 'conduit', 'mcb', 'battery cell', 'insulation tape'],
  },
  {
    itemType: 'CONSUMABLE',
    category: 'Plumbing Material',
    words: ['pipe', 'fitting', 'elbow', 'coupler', 'valve', 'tap', 'flange', 'solvent'],
  },
  {
    itemType: 'CONSUMABLE',
    category: 'Construction Material',
    words: ['cement', 'sand', 'steel', 'tmt', 'brick', 'block', 'aggregate', 'metal chips', 'paint', 'primer', 'putty', 'tile', 'adhesive', 'nail', 'screw', 'bolt', 'rod', 'plywood', 'timber', 'concrete', 'rmc', 'gypsum', 'waterproofing', 'diesel', 'petrol', 'oil', 'grease', 'gas refill', 'filter', 'drill bit', 'blade', 'electrode rod'],
  },
  {
    itemType: 'ASSET',
    category: 'Medical Equipment',
    words: ['ventilator', 'x-ray', 'xray', 'x ray', 'ultrasound', 'ecg machine', 'ecg', 'defibrillator', 'patient monitor', 'multipara monitor', 'infusion pump', 'syringe pump', 'autoclave', 'sterilizer', 'anaesthesia', 'anesthesia', 'ct scanner', 'mri', 'dialysis', 'incubator', 'suction machine', 'oxygen concentrator', 'oxygen cylinder', 'nebulizer', 'microscope', 'centrifuge', 'analyzer', 'analyser', 'ot table', 'ot light', 'stethoscope', 'bp apparatus', 'glucometer', 'warmer', 'wheelchair', 'wheel chair', 'stretcher'],
  },
  {
    itemType: 'ASSET',
    category: 'IT Equipment',
    words: ['computer', 'laptop', 'desktop', 'printer', 'scanner', 'server', 'router', 'projector', 'cctv', 'camera', 'ups', 'tablet pc', 'biometric', 'network switch'],
  },
  {
    itemType: 'ASSET',
    category: 'Electrical Appliances',
    words: ['air conditioner', 'ac unit', 'split ac', 'window ac', 'fan', 'refrigerator', 'fridge', 'freezer', 'television', 'tv', 'geyser', 'water cooler', 'water purifier', 'generator', 'transformer', 'inverter', 'lift', 'elevator'],
  },
  {
    itemType: 'ASSET',
    category: 'Furniture',
    words: ['bed', 'cot', 'chair', 'table', 'desk', 'cupboard', 'almirah', 'rack', 'sofa', 'bench', 'locker', 'trolley', 'cabinet', 'stool'],
  },
  {
    itemType: 'ASSET',
    category: 'Machinery & Tools',
    words: ['machine', 'mixer', 'vibrator', 'compressor', 'pump', 'motor', 'drill', 'cutter', 'grinder', 'welding set', 'crane', 'hoist', 'scaffolding', 'total station', 'theodolite', 'auto level'],
  },
  {
    itemType: 'ASSET',
    category: 'Vehicles',
    words: ['ambulance', 'vehicle', 'truck', 'tractor', 'jcb', 'car', 'bike', 'scooter', 'forklift'],
  },
];

/** Every category the guess can give, so pickers can offer (and show) them. */
export const GUESSED_CATEGORIES: readonly string[] = [...new Set(RULES.map((r) => r.category))];

/** Where the last whole-word match of `word` ends in `name` (-1 when absent); plurals count. */
const matchEnd = (name: string, word: string): { end: number; length: number } => {
  const pattern = new RegExp(`(?<![a-z0-9])${word.replace(/[-\s]+/g, '[-\\s]*')}(?:es|s)?(?![a-z0-9])`, 'g');
  let end = -1;
  let length = 0;
  for (const m of name.matchAll(pattern)) {
    end = m.index! + m[0].length;
    length = m[0].length;
  }
  return { end, length };
};

/**
 * Best guess from the item's name; null when nothing is recognised (the person then chooses).
 * The last thing named decides ("bed sheet" is a sheet, "concrete mixer machine" is a machine);
 * at the same place the longer phrase wins ("syringe pump" over "pump").
 */
export function guessItemType(name: string | null | undefined): ItemGuess | null {
  const text = (name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!text) return null;
  let best: (ItemGuess & { end: number; length: number }) | null = null;
  for (const rule of RULES) {
    for (const word of rule.words) {
      const { end, length } = matchEnd(text, word);
      if (end < 0) continue;
      if (!best || end > best.end || (end === best.end && length > best.length)) {
        best = { itemType: rule.itemType, category: rule.category, end, length };
      }
    }
  }
  return best && { itemType: best.itemType, category: best.category };
}

/** "Ventilator - ICU - 01": what it is, where it is, which one. The asset code stays unchanged. */
export function assetDisplayName(
  itemName: string,
  asset: { unitNo?: number | null; issuedToDept?: string | null; location?: string | null },
): string {
  const place = asset.issuedToDept?.trim() || asset.location?.trim();
  const no = asset.unitNo ? String(asset.unitNo).padStart(2, '0') : '';
  return [itemName.trim(), place, no].filter(Boolean).join(' - ');
}

type DateLike = string | Date | null | undefined;

export interface AssetLifeInput {
  invoiceDate?: DateLike;
  poDate?: DateLike;
  receiptDate?: DateLike;
  createdAt?: DateLike;
  vendorName?: string | null;
  unitPrice?: string | number | null;
  warrantyExpiry?: DateLike;
  amcExpiry?: DateLike;
  movements?: { type: string; timestamp: string | Date; toLocation?: string | null; issuedToDept?: string | null; issuedToPerson?: string | null; reason?: string | null }[];
  maintenances?: { reason: string; sentAt: string | Date; completedAt?: DateLike; cost?: string | number | null; finalCost?: string | number | null }[];
}

/** The day the unit was bought: invoice, else PO, else delivery, else the day it was entered. */
export function assetPurchaseDate(a: AssetLifeInput): Date | null {
  const firstSeen = a.movements?.map((m) => new Date(m.timestamp).getTime()).sort((x, y) => x - y)[0];
  const value = a.invoiceDate || a.poDate || a.receiptDate || a.createdAt || firstSeen;
  return value ? new Date(value) : null;
}

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** Straight line: the same amount is lost every year, from the purchase date, down to the salvage value. */
export function straightLineDepreciation(
  input: { cost: number; salvage?: number; lifeYears: number; from: Date },
  now: Date = new Date(),
): { annual: number; accumulated: number; currentValue: number } | null {
  const { cost, lifeYears, from } = input;
  const salvage = input.salvage ?? 0;
  if (!(cost > 0) || !(lifeYears > 0) || salvage < 0 || salvage > cost || Number.isNaN(from.getTime())) return null;
  const annual = (cost - salvage) / lifeYears;
  const years = Math.max(now.getTime() - from.getTime(), 0) / YEAR_MS;
  const accumulated = Math.min(annual * years, cost - salvage);
  return { annual, accumulated, currentValue: cost - accumulated };
}

export type AssetEventKind =
  | 'PURCHASED'
  | 'RECEIVED'
  | 'ADDED'
  | 'ISSUED'
  | 'RETURNED'
  | 'RELOCATED'
  | 'REPAIR_SENT'
  | 'REPAIR_DONE'
  | 'RETIRED'
  | 'WARRANTY_END'
  | 'AMC_END';

export interface AssetEvent {
  date: Date;
  kind: AssetEventKind;
  detail: string;
  amount?: number;
  /** Not happened yet (a warranty or AMC still running). */
  upcoming: boolean;
}

const MOVEMENT_KINDS: Record<string, AssetEventKind> = {
  CREATED: 'ADDED',
  ISSUED: 'ISSUED',
  RETURNED: 'RETURNED',
  RELOCATED: 'RELOCATED',
  RETIRED: 'RETIRED',
};

/** Everything that happened to one unit, oldest first. QR scans are left out (they have their own tab). */
export function assetTimeline(a: AssetLifeInput, now: Date = new Date()): AssetEvent[] {
  const events: AssetEvent[] = [];
  const add = (value: DateLike, kind: AssetEventKind, detail = '', amount?: string | number | null) => {
    if (!value) return;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return;
    events.push({ date, kind, detail, upcoming: date.getTime() > now.getTime(), ...(amount ? { amount: Number(amount) } : {}) });
  };

  add(a.invoiceDate || a.poDate, 'PURCHASED', a.vendorName ?? '', a.unitPrice);
  add(a.receiptDate, 'RECEIVED');
  for (const m of a.movements ?? []) {
    const kind = MOVEMENT_KINDS[m.type];
    if (!kind) continue; // repairs come from the repair records (they carry the cost)
    const to = [m.issuedToDept, m.issuedToPerson].filter(Boolean).join(' / ') || m.toLocation || '';
    add(m.timestamp, kind, kind === 'RETIRED' ? m.reason ?? '' : to);
  }
  for (const r of a.maintenances ?? []) {
    add(r.sentAt, 'REPAIR_SENT', r.reason, r.completedAt ? null : r.cost);
    add(r.completedAt, 'REPAIR_DONE', r.reason, r.finalCost ?? r.cost);
  }
  add(a.warrantyExpiry, 'WARRANTY_END');
  add(a.amcExpiry, 'AMC_END');
  return events.sort((x, y) => x.date.getTime() - y.date.getTime());
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days since the unit was bought, and how many of them it was in use: the time
 * between being issued and being returned or retired, without the days out for repair.
 */
export function assetUsage(a: AssetLifeInput, now: Date = new Date()): { daysSinceBought: number | null; daysInUse: number } {
  const bought = assetPurchaseDate(a);
  const moves = (a.movements ?? [])
    .map((m) => ({ type: m.type, at: new Date(m.timestamp).getTime() }))
    .sort((x, y) => x.at - y.at);

  const issued: [number, number][] = [];
  let since: number | null = null;
  for (const m of moves) {
    if (m.type === 'ISSUED' && since === null) since = m.at;
    if ((m.type === 'RETURNED' || m.type === 'RETIRED') && since !== null) {
      issued.push([since, m.at]);
      since = null;
    }
  }
  if (since !== null) issued.push([since, now.getTime()]);

  const repairs = (a.maintenances ?? []).map(
    (r) => [new Date(r.sentAt).getTime(), r.completedAt ? new Date(r.completedAt).getTime() : now.getTime()] as const,
  );
  let ms = 0;
  for (const [start, end] of issued) {
    ms += Math.max(end - start, 0);
    for (const [out, back] of repairs) ms -= Math.max(Math.min(end, back) - Math.max(start, out), 0);
  }

  return {
    daysSinceBought: bought ? Math.max(Math.floor((now.getTime() - bought.getTime()) / DAY_MS), 0) : null,
    daysInUse: Math.max(Math.floor(ms / DAY_MS), 0),
  };
}
