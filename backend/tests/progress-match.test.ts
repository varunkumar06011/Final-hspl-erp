/** Filing a photo by the words written on it: stage and item names are matched with spelling variants and typos; unclear words match nothing. */
import { describe, it, expect } from 'vitest';
import { matchDescription, words, type MatchStage } from '@hospital-erp/shared';

const stages: MatchStage[] = [
  { id: 'cellar', name: 'Cellar / basement', items: [{ id: 'cellar-col', name: 'Columns / pillars' }, { id: 'cellar-slab', name: 'Slab / shuttering and concrete' }] },
  { id: 'gf', name: 'Ground floor', items: [{ id: 'gf-col', name: 'Columns / pillars' }, { id: 'gf-beam', name: 'Beams' }, { id: 'gf-brick', name: 'Brickwork / block walls' }] },
  { id: 'f1', name: '1st floor', items: [{ id: 'f1-col', name: 'Columns / pillars' }, { id: 'f1-slab', name: 'Slab' }] },
  { id: 'f2', name: '2nd floor', items: [{ id: 'f2-col', name: 'Columns / pillars' }] },
  { id: 'found', name: 'Foundation', items: [{ id: 'raft', name: 'Raft concrete' }, { id: 'pile', name: 'Piling' }] },
];
const m = (t: string) => matchDescription(t, stages);

describe('matchDescription', () => {
  it('stage and item from the words', () => {
    expect(m('Ground floor pillars cast')).toEqual({ stageId: 'gf', itemId: 'gf-col' });
    expect(m('columns of the ground floor done')).toEqual({ stageId: 'gf', itemId: 'gf-col' });
    expect(m('2nd floor columns')).toEqual({ stageId: 'f2', itemId: 'f2-col' });
  });

  it('understands first / 1st / 1 and basement / cellar', () => {
    expect(m('first floor slab shuttering')).toEqual({ stageId: 'f1', itemId: 'f1-slab' });
    expect(m('1 floor slab')).toEqual({ stageId: 'f1', itemId: 'f1-slab' });
    expect(m('basement pillars')).toEqual({ stageId: 'cellar', itemId: 'cellar-col' });
  });

  it('files under the stage only when the item is not named or not found', () => {
    expect(m('ground floor work in progress')).toEqual({ stageId: 'gf', itemId: null });
    expect(m('ground floor electrical')).toEqual({ stageId: 'gf', itemId: null });
  });

  it('forgives small typos and plurals', () => {
    expect(m('ground flor beams')).toEqual({ stageId: 'gf', itemId: 'gf-beam' });
    expect(m('grond floor beam')).toEqual({ stageId: 'gf', itemId: 'gf-beam' });
  });

  it('an item that only one stage has is enough on its own', () => {
    expect(m('raft concrete poured')).toEqual({ stageId: 'found', itemId: 'raft' });
    expect(m('piling started')).toEqual({ stageId: 'found', itemId: 'pile' });
  });

  it('unclear words match nothing', () => {
    expect(m('pillars')).toBeNull(); // every floor has pillars
    expect(m('site visit today')).toBeNull();
    expect(m('floor')).toBeNull();
    expect(m('')).toBeNull();
    expect(matchDescription(null, stages)).toBeNull();
    expect(matchDescription('ground floor', [])).toBeNull();
  });

  it('two stages named at once is not guessed', () => {
    expect(m('ground floor and 1st floor pillars')).toBeNull();
  });

  it('Telugu words work for the common ones', () => {
    expect(words('గ్రౌండ్ పిల్లర్లు')).toEqual(['ground', 'column']);
  });
});

import { VGRAND_STAGES, overallPercent } from '@hospital-erp/shared';

describe('V Grand template', () => {
  const tpl: MatchStage[] = VGRAND_STAGES.map((s, n) => ({ id: `s${n}`, name: s.name, items: s.items.map((it, j) => ({ id: `s${n}i${j}`, name: it.name })) }));
  const find = (text: string) => {
    const r = matchDescription(text, tpl);
    if (!r) return null;
    const s = VGRAND_STAGES[Number(r.stageId.slice(1))];
    return [s.name, r.itemId ? s.items[Number(r.itemId.split('i')[1])].name : null];
  };

  it('stage weights add up to 100, names are unique, every stage has items', () => {
    expect(VGRAND_STAGES.reduce((x, s) => x + s.weight, 0)).toBe(100);
    expect(new Set(VGRAND_STAGES.map((s) => s.name)).size).toBe(VGRAND_STAGES.length);
    for (const s of VGRAND_STAGES) {
      expect(s.items.length).toBeGreaterThan(0);
      expect(new Set(s.items.map((i) => i.name)).size, s.name).toBe(s.items.length);
    }
    expect(overallPercent(VGRAND_STAGES.map((s) => ({ weight: s.weight, items: s.items.map((i) => ({ status: 'DONE', weight: i.weight })) })))).toBe(100);
  });

  it('typical site descriptions land in the right stage and item', () => {
    expect(find('Ground floor pillars cast')).toEqual(['Ground floor', 'Columns / pillars']);
    expect(find('first floor slab centering')).toEqual(['1st floor', 'Slab / shuttering']);
    expect(find('3rd floor brick work')).toEqual(['3rd floor', 'Brickwork / block walls']);
    expect(find('4th floor plastering')).toEqual(['4th floor', 'Plastering']);
    expect(find('basement columns')).toEqual(['Cellar / parking', 'Columns / pillars']);
    expect(find('cellar ramp concrete')).toEqual(['Cellar / parking', 'Ramp']);
    expect(find('raft concrete poured')).toEqual(['Foundation / site preparation', 'Raft']);
    expect(find('piling started')).toEqual(['Foundation / site preparation', 'Piling / footings']);
    expect(find('STP tank work')).toEqual(['Tanks / STP / generator / external works', 'STP']);
    expect(find('terrace parapet')).toEqual(['Terrace / roof', 'Parapet']);
    expect(find('2nd floor false ceiling')).toEqual(['2nd floor', 'False ceiling']);
  });

  it('words every floor shares match nothing', () => {
    expect(find('pillars')).toBeNull();
    expect(find('plastering')).toBeNull();
  });
});

describe('loosely worded descriptions', () => {
  it('shortened words, typos and near names still find the closest stage and item', () => {
    expect(m('grnd flor pilars')).toEqual({ stageId: 'gf', itemId: 'gf-col' });
    expect(m('ground floor colum work')).toEqual({ stageId: 'gf', itemId: 'gf-col' });
    expect(m('frst floor slabs')).toEqual({ stageId: 'f1', itemId: 'f1-slab' });
    expect(m('1st flr slab casting')).toEqual({ stageId: 'f1', itemId: 'f1-slab' });
    expect(m('2nd floor lintel')).toEqual({ stageId: 'f2', itemId: null });
    expect(m('foundation raft pouring')).toEqual({ stageId: 'found', itemId: 'raft' });
  });

  it('a close stage with no matching item goes to the stage only', () => {
    expect(m('ground floor tiles laying')).toEqual({ stageId: 'gf', itemId: null });
  });

  it('is still careful: ties and unrelated words match nothing', () => {
    expect(m('pillars')).toBeNull();
    expect(m('site visit today')).toBeNull();
    expect(m('ground floor and 1st floor pillars')).toBeNull();
    expect(m('inspection by the engineer')).toBeNull();
  });
});
