/**
 * Today's work: the decision rules, with the model mocked. The first block uses a small invented plan. The second
 * runs every row of the private match_examples.json on the real programme when the pack is on disk (skipped otherwise).
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  applyAction,
  buildShortlist,
  decideAll,
  decideEntry,
  floorsMentioned,
  isDue,
  looksFuture,
  reportDateError,
  scheduleFromFile,
  suggestAction,
  type DecideContext,
  type ModelEntry,
  type PlanFile,
  type WorkItem,
  type WorkLink,
} from '@hospital-erp/shared';

const TODAY = '2026-12-28';
const item = (key: string, name: string, extra: Partial<WorkItem> = {}): WorkItem => ({
  key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', status: 'NOT_STARTED', isRecord: false, critical: false,
  plannedStart: null, plannedFinish: null, forecastStart: '2026-12-29', forecastFinish: '2026-12-30', ...extra,
});
const entry = (e: Partial<ModelEntry> & { phrase: string }): ModelEntry => ({ key: null, others: [], action: 'DONE', percent: null, reason: null, sure: true, ...e });
const ctxFor = (items: WorkItem[], links: WorkLink[] = [], text = ''): DecideContext => ({ items, links, today: TODAY, shortlist: buildShortlist(items, text, TODAY) });

describe('words and dates', () => {
  it('reads floors, including "cellar roof" and Telugu', () => {
    expect(floorsMentioned('cellar roof shuttering')).toEqual([{ floor: 'GF', explicit: true }]);
    expect(floorsMentioned('GF slab rod work done')).toEqual([{ floor: 'GF', explicit: false }]);
    expect(floorsMentioned('1st floor columns')).toEqual([{ floor: 'F1', explicit: false }]);
    expect(floorsMentioned('గ్రౌండ్ ఫ్లోర్ స్లాబ్').map((m) => m.floor)).toEqual(['GF']);
    expect(floorsMentioned('3 lorry sand came')).toEqual([]);
  });
  it('plans and later wording are not work done', () => {
    expect(looksFuture('tomorrow we will pour slab')).toBe(true);
    expect(looksFuture('రేపు స్లాబ్ వేస్తాం')).toBe(true);
    expect(looksFuture('slab pour done')).toBe(false);
  });
  it('guesses an action only to prefill a button', () => {
    expect(suggestAction('slab not done, pump not come')).toBe('NOT_DONE');
    expect(suggestAction('sleeves half done')).toBe('PROGRESS');
    expect(suggestAction('columns started')).toBe('STARTED');
    expect(suggestAction('rod work done')).toBe('DONE');
  });
  it('report date: today or up to 7 days back', () => {
    expect(reportDateError('2026-12-28', TODAY)).toBeNull();
    expect(reportDateError('2026-12-21', TODAY)).toBeNull();
    expect(reportDateError('2026-12-20', TODAY)).toMatch(/7 days/);
    expect(reportDateError('2026-12-29', TODAY)).toMatch(/future/);
  });
  it('effects: done sets the actual finish to the report date; part done stays in progress; not done changes nothing', () => {
    const cur = { status: 'IN_PROGRESS', actualStart: '2026-12-20', actualFinish: null, remainingDays: 3, percent: 40 };
    expect(applyAction(cur, 'DONE', '2026-12-27', null)).toMatchObject({ status: 'DONE', actualFinish: '2026-12-27', actualStart: '2026-12-20', percent: 100, remainingDays: null });
    expect(applyAction(cur, 'PROGRESS', '2026-12-27', 60)).toMatchObject({ status: 'IN_PROGRESS', percent: 60, remainingDays: 3 });
    expect(applyAction(cur, 'NOT_DONE', '2026-12-27', null)).toBeNull();
    expect(applyAction({ ...cur, status: 'NOT_STARTED', actualStart: null }, 'STARTED', '2026-12-27', null)).toMatchObject({ status: 'IN_PROGRESS', actualStart: '2026-12-27' });
  });
});

describe('decision rules (invented plan)', () => {
  const items = [
    item('C.L1.RBR', 'Ground floor slab: reinforcement', { status: 'IN_PROGRESS' }),
    item('C.L2.RBR', 'First floor slab: reinforcement', { floor: 'F1', forecastStart: '2027-03-01', forecastFinish: '2027-03-05' }),
    item('C.L1.SHT', 'Ground floor slab: shuttering', { status: 'IN_PROGRESS' }),
    item('C.L1.PCK', 'Ground floor slab: pour checklist'),
    item('C.L1.POUR', 'Ground floor slab: pour'),
    item('MS.START', 'Site start', { kind: 'milestone' }),
    item('R.CEMENT', 'Cement PO placed', { isRecord: true }),
  ];
  const links: WorkLink[] = [
    { predKey: 'C.L1.SHT', succKey: 'C.L1.RBR', type: 'FS' },
    { predKey: 'C.L1.RBR', succKey: 'C.L1.PCK', type: 'FS' },
    { predKey: 'C.L1.PCK', succKey: 'C.L1.POUR', type: 'FS' },
    { predKey: 'MS.START', succKey: 'C.L1.SHT', type: 'FS' },
    { predKey: 'R.CEMENT', succKey: 'C.L1.POUR', type: 'FS' },
  ];
  const ctx = (text: string) => ctxFor(items, links, text);

  it('marks at once only when one item, sure, floor fits and the words say it happened', () => {
    const d = decideEntry(entry({ phrase: 'GF slab rod work done', key: 'C.L1.RBR' }), ctx('GF slab rod work done'));
    expect(d).toMatchObject({ mode: 'AUTO', key: 'C.L1.RBR', action: 'DONE' });
  });
  it('asks when the model is not sure, or names other possibilities', () => {
    expect(decideEntry(entry({ phrase: 'rod work done', key: 'C.L1.RBR', sure: false }), ctx('rod work done')).mode).toBe('ASK');
    const d = decideEntry(entry({ phrase: 'slab work done', key: 'C.L1.RBR', others: ['C.L1.SHT'] }), ctx('slab work done'));
    expect(d).toMatchObject({ mode: 'ASK', askKind: 'CHOOSE' });
    expect(d.choices).toEqual(['C.L1.RBR', 'C.L1.SHT']);
  });
  it('a key the model made up is dropped, never applied', () => {
    const d = decideEntry(entry({ phrase: 'rod work done', key: 'ZZ.NOPE' }), ctx('rod work done'));
    expect(d.mode).toBe('UNMATCHED');
    expect(d.key).toBeNull();
  });
  it('a record row can never be named', () => {
    const d = decideEntry(entry({ phrase: 'cement done', key: 'R.CEMENT' }), ctx('cement'));
    expect(d.key).toBeNull();
    expect(d.mode).toBe('UNMATCHED');
  });
  it('floor in the words that does not fit the item asks', () => {
    const d = decideEntry(entry({ phrase: '1st floor rod work done', key: 'C.L1.RBR' }), ctx('1st floor rod work done'));
    expect(d.mode).toBe('ASK');
    expect(d.note).toBe('floor_conflict');
  });
  it('the slab trap: "ground floor slab" with two live slabs asks; with one it takes that one', () => {
    const both = items.map((i) => (i.key === 'C.L2.RBR' ? { ...i, status: 'IN_PROGRESS' } : i));
    const d = decideEntry(entry({ phrase: 'GF slab rod work done', key: 'C.L1.RBR' }), ctxFor(both, links, 'GF slab rod work done'));
    expect(d).toMatchObject({ mode: 'ASK', note: 'slab_trap' });
    expect(d.choices.sort()).toEqual(['C.L1.RBR', 'C.L2.RBR']);
  });
  it('no floor in the words: asks unless exactly one of that kind is in progress or due', () => {
    const two = items.map((i) => (i.key === 'C.L2.RBR' ? { ...i, status: 'IN_PROGRESS' } : i));
    const d = decideEntry(entry({ phrase: 'rod work done', key: 'C.L1.RBR' }), ctxFor(two, links, 'rod work done'));
    expect(d).toMatchObject({ mode: 'ASK', askKind: 'FLOOR' });
  });
  it('warns, with what it waits for, when a pour is reported before its checklist; never blocks', () => {
    const d = decideEntry(entry({ phrase: 'GF slab concrete done', key: 'C.L1.POUR' }), ctx('GF slab concrete done'));
    expect(d).toMatchObject({ mode: 'ASK', askKind: 'WARN', key: 'C.L1.POUR' });
    expect(d.waiting.map((w) => w.key)).toEqual(['C.L1.PCK']);
  });
  it('work already under way does not stop its successor; milestones and records never count', () => {
    const d = decideEntry(entry({ phrase: 'GF slab rod work done', key: 'C.L1.RBR' }), ctx('GF slab rod work done'));
    expect(d.mode).toBe('AUTO');
  });
  it('a finished earlier line in the same entry counts for the next', () => {
    const lines = decideAll(
      [entry({ phrase: 'GF shuttering done', key: 'C.L1.SHT' }), entry({ phrase: 'GF rod work started', key: 'C.L1.RBR', action: 'PROGRESS', percent: 50 })],
      ctx('GF shuttering done GF rod work'),
    );
    expect(lines.map((l) => l.mode)).toEqual(['AUTO', 'AUTO']);
  });
  it('plans for later and unmatched words mark nothing', () => {
    expect(decideEntry(entry({ phrase: 'tomorrow we will pour slab', key: 'C.L1.POUR', action: 'PLAN' }), ctx('tomorrow slab')).mode).toBe('UNMATCHED');
    expect(decideEntry(entry({ phrase: 'slab pour done tomorrow', key: 'C.L1.POUR', action: 'DONE' }), ctx('slab pour')).mode).toBe('UNMATCHED');
    expect(decideEntry(entry({ phrase: '3 lorry sand came', action: 'PROGRESS', sure: false }), ctx('sand')).mode).toBe('UNMATCHED');
  });
  it('work that is not in progress or due soon is asked, never marked on a guess', () => {
    const d = decideEntry(entry({ phrase: '1st floor rod work done', key: 'C.L2.RBR' }), ctx('1st floor rod work done'));
    expect(d).toMatchObject({ mode: 'ASK', note: 'not_due' });
  });
  it('a floor conflict offers the items on the floor that was named, not only the model\'s pick', () => {
    const cols = [
      item('C.L1.COL', 'Cellar columns up to the ground floor slab', { status: 'DONE' }),
      item('C.L2.COL', 'Ground floor columns and shear walls', { floor: 'F1' }),
    ];
    const d = decideEntry(entry({ phrase: 'ground floor columns started', key: 'C.L1.COL', action: 'STARTED' }), ctxFor(cols, [], 'ground floor columns started'));
    expect(d).toMatchObject({ mode: 'ASK', note: 'floor_conflict' });
    expect(d.choices[0]).toBe('C.L2.COL');
    expect(d.choices).not.toContain('C.L1.COL'); // already done: not offered
  });
  it('two due items that fit the words about equally: asks even when the model is sure', () => {
    const two = [
      item('GF.SHAFT', 'Vertical shaft openings left in the slab: ducts, risers'),
      item('GF.CELLAR', 'Cellar openings in the slab: exhaust shafts, ventilation'),
      item('GF.LIFT', 'Lift shafts and stair openings marked in the slab'),
    ];
    const d = decideEntry(entry({ phrase: 'duct holes left in slab', key: 'GF.SHAFT' }), ctxFor(two, [], 'duct holes left in slab'));
    expect(d).toMatchObject({ mode: 'ASK', note: 'ambiguous' });
    expect(d.choices).toEqual(expect.arrayContaining(['GF.SHAFT', 'GF.CELLAR']));
    // a clearly better match is not ambiguous
    expect(decideEntry(entry({ phrase: 'lift opening marked in slab', key: 'GF.LIFT' }), ctxFor(two, [], 'lift opening marked in slab')).mode).toBe('AUTO');
  });
  it('the shortlist never contains record rows and always holds what is in progress', () => {
    const list = buildShortlist(items, 'cement', TODAY);
    expect(list.map((c) => c.key)).not.toContain('R.CEMENT');
    expect(list.map((c) => c.key)).toContain('C.L1.RBR');
    expect(isDue(items[1], TODAY)).toBe(false);
  });
});

const packDir = path.resolve(__dirname, '../../plan-context/data');
const havePack = fs.existsSync(path.join(packDir, 'plan.json')) && fs.existsSync(path.join(packDir, 'match_examples.json'));

type Expect = { keys: string[]; action: string; mode: 'AUTO' | 'ASK' | 'UNMATCHED'; percent?: number; reason?: string };
type Example = { entry: string; expect: Expect[] };

/** What a correct model would return for each example (the model is mocked; the rules are what is under test). */
const MOCK: Record<string, ModelEntry[]> = {
  'GF slab rod work done': [entry({ phrase: 'GF slab rod work done', key: 'C.L1.RBR' })],
  'cellar roof shuttering complete': [entry({ phrase: 'cellar roof shuttering complete', key: 'C.L1.SHT' })],
  'lift opening marked in slab': [entry({ phrase: 'lift opening marked in slab', key: 'GF.LIFT' })],
  // the model may be over-sure here: the server still asks, because a second item fits almost as well
  'duct holes left in slab': [entry({ phrase: 'duct holes left in slab', key: 'GF.SHAFT' })],
  'sleeves and conduit half done': [entry({ phrase: 'sleeves and conduit half done', key: 'GF.EMBED', action: 'PROGRESS', percent: 50 })],
  'slab concrete not done, pump not come': [entry({ phrase: 'slab concrete not done, pump not come', key: 'C.L1.POUR', action: 'NOT_DONE', reason: 'pump did not come' })],
  'GF slab concrete done': [entry({ phrase: 'GF slab concrete done', key: 'C.L1.POUR' })],
  'స్లాబ్ కాంక్రీట్ అయిపోయింది': [entry({ phrase: 'స్లాబ్ కాంక్రీట్ అయిపోయింది', key: 'C.L1.POUR' })],
  'ground floor columns started': [entry({ phrase: 'ground floor columns started', key: 'C.L2.COL', action: 'STARTED' })],
  'columns done': [entry({ phrase: 'columns done', key: null, others: ['C.L2.COL', 'C.L3.COL', 'C.L4.COL'], sure: false })],
  done: [entry({ phrase: 'done', key: null, sure: false })],
  'no work today, rain': [entry({ phrase: 'no work today, rain', key: null, action: 'BLOCKED', reason: 'rain', sure: false })],
  '3 lorry sand came': [entry({ phrase: '3 lorry sand came', key: null, action: 'PROGRESS', sure: false })],
  'shuttering done and rod work half': [
    entry({ phrase: 'shuttering done', key: 'C.L1.SHT' }),
    entry({ phrase: 'rod work half', key: 'C.L1.RBR', action: 'PROGRESS', percent: 50 }),
  ],
  'tomorrow we will pour slab': [entry({ phrase: 'tomorrow we will pour slab', key: 'C.L1.POUR', action: 'PLAN' })],
};

describe.skipIf(!havePack)('every row of match_examples.json on the real programme (model mocked)', () => {
  const plan = (havePack ? JSON.parse(fs.readFileSync(path.join(packDir, 'plan.json'), 'utf8')) : null) as PlanFile;
  const examples = (havePack ? JSON.parse(fs.readFileSync(path.join(packDir, 'match_examples.json'), 'utf8')).examples : []) as Example[];
  const sched = havePack ? scheduleFromFile(plan, TODAY) : null;
  const rows = sched && !('cycle' in sched) ? sched.rows : new Map();
  const items: WorkItem[] = (plan?.activities ?? []).map((a) => ({
    key: a.key, code: a.code, name: a.name, floor: a.floor, department: a.department, kind: a.kind, status: a.status, isRecord: a.is_record, critical: !!rows.get(a.key)?.critical,
    plannedStart: null, plannedFinish: null, forecastStart: rows.get(a.key)?.forecastStart ?? null, forecastFinish: rows.get(a.key)?.forecastFinish ?? null,
  }));
  const links: WorkLink[] = (plan?.activities ?? []).flatMap((a) => a.preds.map((p) => ({ predKey: p.key, succKey: a.key, type: p.type })));

  it('has a mocked model answer for every example', () => {
    expect(examples.length).toBe(15);
    for (const ex of examples) expect(MOCK[ex.entry], ex.entry).toBeTruthy();
  });

  for (const ex of havePack ? examples : []) {
    it(`"${ex.entry}"`, () => {
      const shortlist = buildShortlist(items, ex.entry, TODAY);
      // The shortlist must hold every item the answer needs.
      for (const want of ex.expect.flatMap((x) => x.keys)) expect(shortlist.map((c) => c.key), `shortlist for ${want}`).toContain(want);
      const lines = decideAll(MOCK[ex.entry], { items, links, today: TODAY, shortlist });
      expect(lines.length).toBe(ex.expect.length);
      ex.expect.forEach((want, i) => {
        const got = lines[i];
        expect(got.mode, `${ex.entry} mode`).toBe(want.mode);
        if (want.mode === 'AUTO') {
          expect(got.key).toBe(want.keys[0]);
          expect(got.action).toBe(want.action);
          if (want.percent != null) expect(got.percent).toBe(want.percent);
          if (want.reason) expect(got.reason).toBe(want.reason);
        } else if (want.mode === 'ASK') {
          // Nothing marked; every expected key is offered (as a choice or as the item being warned about).
          for (const k of want.keys) expect([got.key, ...got.choices]).toContain(k);
        } else {
          expect(got.key).toBeNull();
          expect(got.choices).toEqual([]);
        }
      });
    });
  }
});
