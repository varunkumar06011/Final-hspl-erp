import { describe, it, expect } from 'vitest';
import { decidePhoto, derivePhotoPercent, photoCandidates, photoWorkType, resourceNeeds, startingSoon, type PhotoReading, type WorkItem } from '@hospital-erp/shared';

const item = (key: string, name: string, extra: Partial<WorkItem> = {}): WorkItem => ({
  key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', status: 'NOT_STARTED', isRecord: false, critical: false,
  plannedStart: null, plannedFinish: null, forecastStart: null, forecastFinish: null, ...extra,
});
const reading = (over: Partial<PhotoReading> = {}): PhotoReading => ({ photoOk: true, checks: {}, coverage: 'unclear', key: null, ...over });
const rebarYes = { bars_placed: 'yes', bars_tied: 'yes', cover_blocks: 'yes', area_full: 'yes' } as const;
const noOrder = () => false;

describe('photo percent', () => {
  it('scores a stage job from the checklist and returns null when an important answer is unclear', () => {
    const wt = photoWorkType('SHUTTERING')!;
    expect(derivePhotoPercent(wt, reading({ checks: { panels_up: 'yes', props_in_place: 'yes', joints_closed: 'no', area_full: 'yes' } }))).toBe(83);
    expect(derivePhotoPercent(wt, reading({ checks: { panels_up: 'unclear', props_in_place: 'yes', joints_closed: 'yes', area_full: 'yes' } }))).toBeNull();
    // A weight-1 question left unclear counts as "no" but does not stop the reading.
    expect(derivePhotoPercent(wt, reading({ checks: { panels_up: 'yes', props_in_place: 'unclear', joints_closed: 'yes', area_full: 'yes' } }))).toBe(83);
  });
  it('scores an area job by coverage and is null for a bad photo', () => {
    const wt = photoWorkType('PLASTER')!;
    expect(derivePhotoPercent(wt, reading({ checks: { work_visible: 'yes' }, coverage: 'half' }))).toBe(50);
    expect(derivePhotoPercent(wt, reading({ checks: { work_visible: 'no' }, coverage: 'unclear' }))).toBe(0);
    expect(derivePhotoPercent(wt, reading({ checks: { work_visible: 'yes' }, coverage: 'unclear' }))).toBeNull();
    expect(derivePhotoPercent(wt, reading({ photoOk: false, checks: { work_visible: 'yes' }, coverage: 'full' }))).toBeNull();
  });
});

describe('candidates', () => {
  it('keeps open work on that floor that matches the work words; columns belong to the floor below their slab', () => {
    const items = [
      item('C.L2.COL', 'Ground floor column formwork', { floor: 'F1' }),
      item('C.L1.COL', 'Cellar column formwork', { floor: 'GF' }),
      item('P1', 'Plaster internal walls', { floor: 'GF' }),
      item('DONE1', 'Formwork done', { floor: 'GF', status: 'DONE' }),
      item('REC', 'Formwork record', { floor: 'GF', isRecord: true }),
    ];
    expect(photoCandidates(items, 'GF', 'SHUTTERING').map((c) => c.key)).toEqual(['C.L2.COL']);
    expect(photoCandidates(items, 'GF', 'PLASTER').map((c) => c.key)).toEqual(['P1']);
  });
});

describe('decidePhoto', () => {
  const one = [item('C.L2.RBR', 'Ground floor slab reinforcement', { floor: 'GF' })];
  it('applies a clear small step at once', () => {
    const d = decidePhoto('SHUTTERING', reading({ checks: { panels_up: 'yes', props_in_place: 'no', joints_closed: 'no', area_full: 'no' } }), [item('F', 'Slab formwork', { percent: 10, status: 'IN_PROGRESS' })], noOrder);
    expect(d).toMatchObject({ mode: 'AUTO', action: 'PROGRESS', key: 'F' });
    expect(d.percent).toBe(33);
  });
  it('sends a jump of more than 25 points to a person', () => {
    const d = decidePhoto('REBAR', reading({ checks: { ...rebarYes } }), one, noOrder);
    expect(d.mode).toBe('REVIEW');
    expect(d.reason).toBe('big_jump');
    expect(d.percent).toBe(90); // capped: reinforcement is never done from photos
    expect(d.needsSignoff).toBe(true);
  });
  it('never marks a pour, rebar or waterproofing job done, even from an item already well advanced', () => {
    const adv = [item('C.L2.RBR', 'Ground floor slab reinforcement', { floor: 'GF', percent: 80, status: 'IN_PROGRESS' })];
    const d = decidePhoto('REBAR', reading({ checks: { ...rebarYes } }), adv, noOrder);
    expect(d).toMatchObject({ mode: 'AUTO', action: 'PROGRESS', percent: 90, needsSignoff: true });
    const w = decidePhoto('WATERPROOFING', reading({ checks: { work_visible: 'yes' }, coverage: 'full' }), [item('W', 'Waterproofing cellar', { floor: 'GF', percent: 80, status: 'IN_PROGRESS' })], noOrder);
    expect(w.action).toBe('PROGRESS');
    expect(w.percent).toBe(90);
  });
  it('can mark a non-gated job done', () => {
    const d = decidePhoto('PLASTER', reading({ checks: { work_visible: 'yes' }, coverage: 'full' }), [item('P', 'Plaster walls', { percent: 80, status: 'IN_PROGRESS' })], noOrder);
    expect(d).toMatchObject({ mode: 'AUTO', action: 'DONE', percent: 100 });
  });
  it('changes nothing when nothing new is visible or progress would go backwards', () => {
    expect(decidePhoto('PLASTER', reading({ checks: { work_visible: 'no' } }), [item('P', 'Plaster walls')], noOrder).mode).toBe('NO_CHANGE');
    expect(decidePhoto('PLASTER', reading({ checks: { work_visible: 'yes' }, coverage: 'quarter' }), [item('P', 'Plaster walls', { percent: 60, status: 'IN_PROGRESS' })], noOrder).mode).toBe('NO_CHANGE');
  });
  it('queues unclear photos, several candidates, no candidate and out-of-order work', () => {
    const ok = reading({ checks: { work_visible: 'yes' }, coverage: 'quarter' });
    expect(decidePhoto('PLASTER', reading({ photoOk: false }), [item('P', 'Plaster walls')], noOrder).reason).toBe('unclear_photo');
    expect(decidePhoto('PLASTER', { ...ok, key: 'B' }, [item('A', 'Plaster A'), item('B', 'Plaster B')], noOrder)).toMatchObject({ mode: 'REVIEW', reason: 'which_task', key: 'B' });
    expect(decidePhoto('PLASTER', ok, [], noOrder).reason).toBe('no_task');
    expect(decidePhoto('PLASTER', ok, [item('P', 'Plaster walls')], () => true).reason).toBe('out_of_order');
  });
  it('ignores a key the model invented', () => {
    const ok = reading({ checks: { work_visible: 'yes' }, coverage: 'half', key: 'NOPE' });
    expect(decidePhoto('PLASTER', ok, [item('A', 'Plaster A'), item('B', 'Plaster B')], noOrder).key).toBeNull();
  });
});

describe('look-ahead', () => {
  const today = '2027-01-04';
  const items = [
    item('X1', 'Excavation for cellar', { forecastStart: '2027-01-10' }),
    item('X2', 'Excavation shoring', { forecastStart: '2027-03-30' }),
    item('K1', 'Ground floor column casting', { forecastStart: '2027-02-01' }),
    item('K2', 'Done slab', { status: 'DONE', forecastStart: '2027-01-05' }),
    item('K3', 'Slab pour in progress', { status: 'IN_PROGRESS', actualStart: '2027-01-03', forecastStart: '2027-01-03' }),
    item('R1', 'Record of cubes', { isRecord: true, forecastStart: '2027-01-08' }),
  ];
  it('books a machine start minus its lead time and ranks overdue first', () => {
    const n = resourceNeeds(items, today, 42);
    const exc = n.find((x) => x.resource === 'EXCAVATOR' && x.activityKey === 'X1')!;
    expect(exc.bookBy).toBe('2026-12-31'); // 10 days before 10 Jan
    expect(exc.state).toBe('OVERDUE');
    expect(n[0].state).toBe('OVERDUE');
  });
  it('skips done work and records, shows work under way as in use, and drops what is beyond the window', () => {
    const n = resourceNeeds(items, today, 42);
    expect(n.find((x) => x.activityKey === 'K2')).toBeUndefined();
    expect(n.find((x) => x.activityKey === 'R1')).toBeUndefined();
    expect(n.find((x) => x.activityKey === 'K3' && x.resource === 'CONCRETE_PUMP')!.state).toBe('IN_USE');
    expect(n.find((x) => x.activityKey === 'X2' && x.resource === 'EXCAVATOR')).toBeUndefined();
  });
  it('uses an admin override for the lead time', () => {
    const n = resourceNeeds(items, today, 42, { EXCAVATOR: 2 });
    expect(n.find((x) => x.activityKey === 'X1' && x.resource === 'EXCAVATOR')!.bookBy).toBe('2027-01-08');
  });
  it('lists work starting in the window, earliest first', () => {
    const s = startingSoon(items, today, 42);
    expect(s.map((x) => x.key)).toEqual(['X1', 'K1']);
  });
});
