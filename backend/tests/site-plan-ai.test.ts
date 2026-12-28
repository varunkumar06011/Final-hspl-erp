/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes */
/** The plan assistant: the tool loop, web sources, read-only tool list, model, daily limit (fetch and data mocked). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/config/env', () => ({ env: { OPENAI_API_KEY: 'test-key', ASSISTANT_ENABLED: true, ASSISTANT_DAILY_LIMIT: 3 } }));
vi.mock('../src/config/prisma', () => ({ prisma: { comment: { findMany: vi.fn(async () => []) } } }));
vi.mock('../src/services/site-plan.service', () => ({
  planOverview: vi.fn(async () => ({ forecastOpening: '2027-09-30', openingDate: '2027-10-09' })),
  requirePlan: vi.fn(async () => ({})),
  activityDetail: vi.fn(async () => ({ activity: { id: 'a1', key: 'L', code: 'C1', name: 'Lift install' }, waitsFor: [], unblocks: [], history: [] })),
}));
vi.mock('../src/services/site-plan-extras.service', () => ({ blocking: vi.fn(), findItems: vi.fn(async () => []), lateItems: vi.fn(), listChecks: vi.fn(async () => []), unblockCount: vi.fn(async () => 0) }));
vi.mock('../src/services/site-plan-equipment.service', () => ({
  listEquipment: vi.fn(async () => ({ summary: { total: 1, finalized: 1, withVendors: 1 }, items: [{ code: 'L01', title: 'Lifts', quotes: [{ vendorName: 'Demo Lifts', price: 1200000, leadWeeks: 14, finalized: true }], finalizedQuote: { vendorName: 'Demo Lifts', price: 1200000, leadWeeks: 14, finalizedByName: 'Admin' } }] })),
}));
vi.mock('../src/services/site-plan-warnings.service', () => ({ listWarnings: vi.fn(async () => []) }));
const searchRun = vi.hoisted(() => vi.fn(async () => ({ result: { vendors: ['Demo Lifts'] } })));
vi.mock('../src/services/assistant/tools', () => {
  const read = (name: string, run: any) => ({ kind: 'read', declaration: { name, description: name, parameters: { type: 'OBJECT', properties: { query: { type: 'STRING', description: 'q' } }, required: [] } }, run });
  return { TOOLS_BY_NAME: { search_records: read('search_records', searchRun), list_records: read('list_records', vi.fn()), get_record: read('get_record', vi.fn()), query_data: read('query_data', vi.fn()), describe_data: read('describe_data', vi.fn()), approve_po: { kind: 'write', declaration: { name: 'approve_po' } } } };
});

import { askPlan, checkDailyLimit, resetDailyLimitForTests, toolNames, PLAN_AI_MODEL, type Asker } from '../src/services/site-plan-ai.service';

const who: Asker = { id: 'u1', role: 'ADMIN', extraPermissions: [], projectId: 'p', auth: 'Bearer tok' };
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
beforeEach(() => {
  resetDailyLimitForTests();
  vi.clearAllMocks();
});

describe('plan assistant', () => {
  it('reads the data with tools, then answers with plan and web sources', async () => {
    const calls: any[] = [];
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return json({ output: [{ type: 'reasoning', id: 'r1' }, { type: 'function_call', call_id: 'c1', name: 'plan_equipment', arguments: '{}' }, { type: 'function_call', call_id: 'c2', name: 'search_records', arguments: '{"query":"lift"}' }] });
      return json({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'Because Demo Lifts was the only vendor that met the 14 week lead time.', annotations: [{ type: 'url_citation', url: 'https://example.com/lifts?utm_source=openai', title: 'Lift lead times' }] }] }] });
    });
    const out = await askPlan(who, [{ role: 'user', content: 'Why are we going with Demo Lifts?' }], { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(out.answer).toContain('Demo Lifts');
    expect(out.tools).toEqual(expect.arrayContaining(['plan_equipment', 'search_records', 'web_search']));
    expect(out.sources.map((s) => s.type).sort()).toEqual(['erp', 'plan', 'web']);
    expect(out.sources.find((s) => s.type === 'web')?.url).toBe('https://example.com/lifts');
    expect(searchRun).toHaveBeenCalledWith({ query: 'lift' }, { auth: 'Bearer tok' });
    // first request: current model, web search + our tools, nothing stored at the provider
    expect(calls[0].model).toBe(PLAN_AI_MODEL);
    expect(PLAN_AI_MODEL).not.toMatch(/gpt-5-mini/);
    expect(calls[0].store).toBe(false);
    expect(calls[0].tools[0]).toEqual({ type: 'web_search' });
    // second request carries the tool results back with the same call ids
    const outputs = calls[1].input.filter((i: any) => i.type === 'function_call_output');
    expect(outputs.map((o: any) => o.call_id)).toEqual(['c1', 'c2']);
    expect(outputs[0].output).toContain('Demo Lifts');
  });

  it('is read-only: the tool list is exactly the reviewed one and holds no write tool', () => {
    expect(toolNames()).toEqual(['describe_data', 'get_record', 'list_records', 'plan_blocking', 'plan_equipment', 'plan_find', 'plan_item', 'plan_late', 'plan_overview', 'query_data', 'search_records']);
    expect(toolNames()).not.toContain('approve_po');
  });

  it('a failing tool is shown to the model, not thrown; an unknown tool name is refused', async () => {
    searchRun.mockRejectedValueOnce(new Error('boom'));
    let n = 0;
    const fetchImpl = vi.fn(async (_u: any, init: any) => {
      n++;
      if (n === 1) return json({ output: [{ type: 'function_call', call_id: 'c1', name: 'search_records', arguments: '{bad json' }, { type: 'function_call', call_id: 'c2', name: 'delete_everything', arguments: '{}' }] });
      const outs = JSON.parse(init.body).input.filter((i: any) => i.type === 'function_call_output');
      expect(outs[0].output).toContain('boom');
      expect(outs[1].output).toContain('Unknown tool');
      return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }] });
    });
    expect((await askPlan(who, [{ role: 'user', content: 'x' }], { fetchImpl: fetchImpl as unknown as typeof fetch })).answer).toBe('ok');
  });

  it('keeps the history short, needs a last user question, and stops a loop that never ends', async () => {
    await expect(askPlan(who, [{ role: 'assistant', content: 'hi' }])).rejects.toMatchObject({ status: 400 });
    const loop = vi.fn(async () => json({ output: [{ type: 'function_call', call_id: 'c', name: 'plan_overview', arguments: '{}' }] }));
    await expect(askPlan(who, [{ role: 'user', content: 'x' }], { fetchImpl: loop as unknown as typeof fetch })).rejects.toMatchObject({ status: 504 });
    expect(loop.mock.calls.length).toBe(8);
  });

  it('a provider refusal becomes a short error; 429 says busy', async () => {
    const busy = vi.fn(async () => json({ error: 'x' }, 429));
    await expect(askPlan(who, [{ role: 'user', content: 'x' }], { fetchImpl: busy as unknown as typeof fetch })).rejects.toMatchObject({ status: 429 });
    const bad = vi.fn(async () => json({ error: 'x' }, 500));
    await expect(askPlan(who, [{ role: 'user', content: 'x' }], { fetchImpl: bad as unknown as typeof fetch })).rejects.toMatchObject({ status: 502 });
  });

  it('a person has a daily limit of questions', () => {
    for (let i = 0; i < 3; i++) checkDailyLimit('u9');
    expect(() => checkDailyLimit('u9')).toThrow(/limit/);
    expect(() => checkDailyLimit('someone-else')).not.toThrow();
  });
});
