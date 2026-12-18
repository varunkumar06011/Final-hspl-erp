/**
 * Stage list of the V Grand multi-speciality hospital, worked out from its floor plans
 * (Cellar + Ground + 4 floors, 14,400 sq ft per level, 86,400 sq ft in all). A project with no
 * stages can load it with one click and then edit it. Names use "a / b" alternatives so a
 * description that says either word files the photo (see progress-match.ts).
 */
export interface TemplateItem {
  name: string;
  weight: number;
}
export interface TemplateStage {
  name: string;
  weight: number;
  items: TemplateItem[];
}

const i = (name: string, weight = 1): TemplateItem => ({ name, weight });

/** Work inside one floor of the building, structure first, then services and finishes. */
const floorWork = (): TemplateItem[] => [
  i('Columns / pillars', 3),
  i('Beams', 2),
  i('Slab / shuttering', 3),
  i('Brickwork / block walls', 2),
  i('Staircase / lift core', 1),
  i('Plastering', 2),
  i('Electrical', 2),
  i('Plumbing / drainage', 2),
  i('HVAC / ducting', 2),
  i('Medical gas', 1),
  i('Flooring / tiling', 2),
  i('Doors / windows', 1),
  i('Painting', 2),
  i('False ceiling', 1),
];

export const VGRAND_STAGES: TemplateStage[] = [
  { name: 'Foundation / site preparation', weight: 8, items: [i('Site clearing / marking'), i('Excavation', 2), i('Piling / footings', 3), i('Raft', 3), i('Retaining walls', 2), i('Waterproofing')] },
  {
    name: 'Cellar / parking',
    weight: 14,
    items: [i('Columns / pillars', 3), i('Beams', 2), i('Slab / shuttering', 3), i('Brickwork / block walls', 2), i('Ramp', 2), i('Staircase / lift core'), i('Plastering', 2), i('Electrical', 2), i('Plumbing / drainage', 2), i('Flooring / tiling', 2), i('Painting', 2)],
  },
  { name: 'Ground floor', weight: 13, items: floorWork() },
  { name: '1st floor', weight: 12, items: floorWork() },
  { name: '2nd floor', weight: 12, items: floorWork() },
  { name: '3rd floor', weight: 12, items: floorWork() },
  { name: '4th floor', weight: 12, items: floorWork() },
  { name: 'Terrace / roof', weight: 4, items: [i('Slab / roof slab', 3), i('Waterproofing', 2), i('Parapet'), i('Water tanks / head room', 2)] },
  { name: 'Tanks / STP / generator / external works', weight: 7, items: [i('Fire tank', 2), i('Sump tank', 2), i('STP', 2), i('Generator room'), i('Electrical room'), i('Compound wall / roads', 2)] },
  { name: 'Lifts / handover', weight: 6, items: [i('Lifts', 3), i('Fire fighting', 2), i('Final cleaning / handover')] },
];
