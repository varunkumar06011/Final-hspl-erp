/** Shapes returned by GET /progress-stages. */
export interface StageItem {
  id: string;
  name: string;
  weight: number;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE';
  statusAt: string | null;
  photoCount: number;
}
export interface Stage {
  id: string;
  name: string;
  sortOrder: number;
  weight: number;
  percent: number;
  photoCount: number;
  items: StageItem[];
}
export interface StagesData {
  stages: Stage[];
  overall: number;
  unsorted: number;
}
export interface ProgressPhotoRow {
  id: string;
  caption: string | null;
  takenAt: string;
  stageId: string | null;
  itemId: string | null;
  /** DESCRIPTION = filed from the words written on it (correctable), MANUAL = by a person. */
  fileSource: 'DESCRIPTION' | 'MANUAL' | null;
}
