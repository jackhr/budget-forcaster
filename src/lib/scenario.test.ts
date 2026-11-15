import { describe, expect, it } from 'vitest';
import { parseSnapshot } from './scenario';
import { buildDebtPaymentSchedule, buildExpensePlan } from './forecast';

// Straight from SQLite, the way GET /api/scenarios serves a snapshot.
const raw = {
  accounts: [{ id: 1, name: 'Checking', balance: 1000, is_primary: 1 }],
  expenses: [{ id: 1, name: 'Rent', monthly_amount: 900, frequency: 'monthly', start_date: '2026-01-01', end_date: null,
    funding_allocations: '[{"source_type":"account","source_id":1,"alloc_type":"percent","value":100}]', funding_rules: '[]', budget_categories: '[]' }],
  debts: [{ id: 1, name: 'Card', balance: 500, apr: 20, monthly_payment: 50, debt_type: 'credit_card',
    funding_allocations: '[]', funding_rules: '[{"source_type":"account","source_id":1,"alloc_type":"fixed","value":500,"frequency":"one-time","start_date":"2026-03-01","end_date":null}]' }],
};

describe('parseSnapshot', () => {
  it('turns JSON columns back into arrays', () => {
    const snap = parseSnapshot(raw);
    expect(snap.expenses![0].funding_allocations).toHaveLength(1);
    expect(snap.debts![0].funding_rules![0]).toMatchObject({ frequency: 'one-time', value: 500 });
  });

  it('lets the engine run on a snapshot without throwing', () => {
    const snap = parseSnapshot(raw);
    const now = new Date(2026, 0, 15);
    expect(() => buildExpensePlan(snap.expenses!, snap.accounts!, 6, 0, now)).not.toThrow();
    const schedule = buildDebtPaymentSchedule(snap.debts!, 6, now);
    expect(schedule.get(1)![2]).toBe(500); // the one-time lump lands in March
  });

  it('treats junk as empty rather than crashing', () => {
    const snap = parseSnapshot({ debts: [{ id: 1, funding_rules: 'not json', funding_allocations: 7 }] });
    expect(snap.debts![0].funding_rules).toEqual([]);
    expect(snap.debts![0].funding_allocations).toEqual([]);
    expect(parseSnapshot(null).debts).toEqual([]);
  });
});
