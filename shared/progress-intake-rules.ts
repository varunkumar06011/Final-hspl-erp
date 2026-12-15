/**
 * What counts as a Construction Progress photo when photos arrive on their own (WhatsApp group,
 * bridge or chat export). Pure and shared so the rules read the same everywhere.
 *
 * KEPT     registers as a progress photo.
 * REVIEW   stored, waits for a manager to keep or ignore it.
 * IGNORED  not stored (only its fingerprint, so the same picture is never judged twice).
 */
export const INTAKE_VERDICTS = ['KEPT', 'REVIEW', 'IGNORED'] as const;
export type IntakeVerdict = (typeof INTAKE_VERDICTS)[number];

export const INTAKE_SOURCES = ['WHATSAPP_API', 'BRIDGE', 'EXPORT'] as const;
export type IntakeSource = (typeof INTAKE_SOURCES)[number];

/** Photo content classes the model reports. */
export const INTAKE_CATEGORIES = [
  'WORK', // construction work visible: structure, steel, shuttering, concrete, brick, plaster, MEP, finishing
  'SITE_VIEW', // an overall or wide view of the building / site
  'MATERIALS', // materials stacked or delivered, no work visible
  'PEOPLE', // selfie, portrait, group photo
  'DOCUMENT', // bill, letter, drawing, whiteboard
  'SCREENSHOT', // phone screenshot or app screen
  'GREETING', // good-morning card, meme, poster, forwarded graphic
  'OTHER', // anything else, including places that are not a construction site
] as const;
export type IntakeCategory = (typeof INTAKE_CATEGORIES)[number];

export const INTAKE_RULES = {
  /** Shortest side in pixels; smaller pictures are thumbnails or forwards, not site photos. */
  minSidePx: 600,
  /** Smallest file; WhatsApp's forwarded, heavily squeezed copies fall below it. */
  minBytes: 25 * 1024,
  maxBytes: 20 * 1024 * 1024,
  mimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
  /** Model confidence needed to keep a photo without a person looking. */
  keepConfidence: 0.7,
  /** Below this the photo is ignored; between this and keepConfidence it goes to review. */
  reviewConfidence: 0.4,
  /** Edge-variance score below which a picture is treated as blurred (see photoSharpness). */
  blurScore: 12,
} as const;

export interface IntakeQuality {
  width: number;
  height: number;
  bytes: number;
  mime: string;
  /** Local sharpness score; higher is sharper. */
  sharpness: number;
}

export interface IntakeAiReading {
  category: IntakeCategory;
  confidence: number; // 0..1, how sure the model is about the category
  sharp: boolean;
  reason: string;
}

export interface IntakeDecision {
  verdict: IntakeVerdict;
  /** Short machine-readable reason; shown to managers through i18n (`intake.reason.<code>`). */
  code: string;
  detail?: string;
}

/** Rules about the file itself, before any model is asked. null = file is acceptable. */
export function checkQuality(q: IntakeQuality): IntakeDecision | null {
  if (!INTAKE_RULES.mimeTypes.includes(q.mime as never)) return { verdict: 'IGNORED', code: 'NOT_A_PHOTO' };
  if (q.bytes > INTAKE_RULES.maxBytes) return { verdict: 'IGNORED', code: 'TOO_LARGE' };
  if (q.bytes < INTAKE_RULES.minBytes) return { verdict: 'IGNORED', code: 'TOO_SMALL' };
  if (Math.min(q.width, q.height) < INTAKE_RULES.minSidePx) return { verdict: 'IGNORED', code: 'LOW_RESOLUTION' };
  if (q.sharpness < INTAKE_RULES.blurScore) return { verdict: 'IGNORED', code: 'BLURRED' };
  return null;
}

/**
 * The decision for a photo that passed the file rules. `ai` is null when no model could be asked
 * (no key, error, timeout): nothing is kept or thrown away on a guess, a person decides.
 */
export function decideVerdict(ai: IntakeAiReading | null): IntakeDecision {
  if (!ai) return { verdict: 'REVIEW', code: 'NO_AI' };
  const detail = ai.reason || undefined;
  switch (ai.category) {
    case 'WORK':
    case 'SITE_VIEW':
      if (ai.confidence >= INTAKE_RULES.keepConfidence) {
        return ai.sharp ? { verdict: 'KEPT', code: ai.category, detail } : { verdict: 'REVIEW', code: 'UNSHARP', detail };
      }
      return ai.confidence >= INTAKE_RULES.reviewConfidence
        ? { verdict: 'REVIEW', code: 'UNSURE', detail }
        : { verdict: 'IGNORED', code: 'OTHER', detail };
    case 'MATERIALS':
      return { verdict: 'REVIEW', code: 'MATERIALS', detail };
    case 'PEOPLE':
    case 'DOCUMENT':
    case 'SCREENSHOT':
    case 'GREETING':
    case 'OTHER':
      // A confident "not a work photo" is dropped; an unsure one is looked at by a person.
      return ai.confidence >= INTAKE_RULES.reviewConfidence
        ? { verdict: 'IGNORED', code: ai.category, detail }
        : { verdict: 'REVIEW', code: 'UNSURE', detail };
  }
}

/** The instruction given to the vision model. */
export const INTAKE_AI_PROMPT = `You sort photos sent to a hospital construction site's WhatsApp group. Decide what the photo shows.
Return ONLY JSON: {"category": one of ${INTAKE_CATEGORIES.map((c) => `"${c}"`).join(', ')}, "confidence": number 0 to 1, "sharp": boolean, "reason": short English phrase}.
WORK = construction work visible (columns, beams, slabs, shuttering, steel, concrete, brickwork, plastering, pipes, wiring, ducting, flooring, painting, ceilings, lifts).
SITE_VIEW = a wide view of the building or site. MATERIALS = stacked or delivered materials with no work in progress.
PEOPLE = selfies, portraits, group photos where people are the subject (workers working on the building are still WORK).
DOCUMENT = bills, letters, drawings, notes. SCREENSHOT = a phone or app screen. GREETING = greeting cards, memes, posters, forwarded graphics.
OTHER = anything else, including places that are not a construction site. confidence is how sure you are of the category. sharp is false when the picture is blurred, shaken or too dark to judge the work.`;
