/**
 * Finalized documents (approved POs, finalized quotations, posted goods receipts) keep the
 * material wording they were approved with. The line's materialName / specification follow the
 * item catalog (so quantities keep matching across the chain); the approved wording is saved in
 * recordedName / recordedSpecification and is what these documents show on screen and in PDFs.
 */
export interface RecordedLine {
  materialName: string;
  specification?: string | null;
  recordedName?: string | null;
  recordedSpecification?: string | null;
}

/** The line as the document should show it. Lines without recorded wording are returned as they are. */
export function recordedLine<T>(line: T): T {
  const l = line as Partial<RecordedLine> | null;
  if (!l || typeof l !== 'object' || typeof l.recordedName !== 'string') return line;
  const { recordedName, recordedSpecification, ...rest } = l;
  return { ...rest, materialName: recordedName, specification: recordedSpecification ?? null } as T;
}
