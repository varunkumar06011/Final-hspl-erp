import { describe, it, expect } from 'vitest';
import { visibleStages } from '../src/services/pending.service';

describe('who sees which pending stage', () => {
  it('shows an admin everything', () => {
    expect(visibleStages({ role: 'ADMIN' }).size).toBe(3);
  });

  it('hides payments and POs from a role without finance access', () => {
    const stages = visibleStages({ role: 'SITE_SUPERVISOR' });
    expect(stages.has('PAYMENT')).toBe(false);
    expect(stages.has('PO_APPROVAL')).toBe(false);
  });

  it('respects a module switched off for the user', () => {
    expect(visibleStages({ role: 'ACCOUNTANT', moduleAccess: { payments: false } }).has('PAYMENT')).toBe(false);
  });
});
