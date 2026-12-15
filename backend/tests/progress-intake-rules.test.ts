import { describe, it, expect } from 'vitest';
import { checkQuality, decideVerdict, INTAKE_RULES, type IntakeAiReading, type IntakeCategory } from '@hospital-erp/shared';

const good = { width: 1600, height: 1200, bytes: 400_000, mime: 'image/jpeg', sharpness: 80 };
const ai = (category: IntakeCategory, confidence = 0.9, sharp = true): IntakeAiReading => ({ category, confidence, sharp, reason: 'r' });

describe('intake file rules', () => {
  it('accepts a normal camera photo', () => expect(checkQuality(good)).toBeNull());

  it('ignores files that cannot be a site photo', () => {
    expect(checkQuality({ ...good, mime: 'image/gif' })?.code).toBe('NOT_A_PHOTO');
    expect(checkQuality({ ...good, bytes: INTAKE_RULES.maxBytes + 1 })?.code).toBe('TOO_LARGE');
    expect(checkQuality({ ...good, bytes: 5_000 })?.code).toBe('TOO_SMALL');
    expect(checkQuality({ ...good, width: 1600, height: 500 })?.code).toBe('LOW_RESOLUTION');
    expect(checkQuality({ ...good, sharpness: 3 })?.code).toBe('BLURRED');
  });
});

describe('intake verdict', () => {
  it('keeps a confident, sharp work or site photo', () => {
    expect(decideVerdict(ai('WORK')).verdict).toBe('KEPT');
    expect(decideVerdict(ai('SITE_VIEW', 0.75)).verdict).toBe('KEPT');
  });

  it('sends doubtful work photos to review, not to the bin', () => {
    expect(decideVerdict(ai('WORK', 0.55)).verdict).toBe('REVIEW');
    expect(decideVerdict(ai('WORK', 0.9, false))).toMatchObject({ verdict: 'REVIEW', code: 'UNSHARP' });
    expect(decideVerdict(ai('MATERIALS'))).toMatchObject({ verdict: 'REVIEW', code: 'MATERIALS' });
    expect(decideVerdict(ai('WORK', 0.2)).verdict).toBe('IGNORED');
  });

  it('drops confident non-work pictures', () => {
    for (const c of ['PEOPLE', 'DOCUMENT', 'SCREENSHOT', 'GREETING', 'OTHER'] as const) {
      expect(decideVerdict(ai(c)), c).toMatchObject({ verdict: 'IGNORED', code: c });
    }
  });

  it('lets a person look when the model is unsure it is not work', () => {
    expect(decideVerdict(ai('PEOPLE', 0.3)).verdict).toBe('REVIEW');
  });

  it('never keeps or drops on a guess when no model answered', () => {
    expect(decideVerdict(null)).toMatchObject({ verdict: 'REVIEW', code: 'NO_AI' });
  });
});
