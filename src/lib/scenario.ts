// A scenario snapshot is raw SQLite rows: JSON columns arrive as strings
// ("[]", '[{"source_type":…}]'), not arrays. The engine expects the shapes the
// API serves, so a snapshot is normalised before anything computes on it —
// otherwise `rules.filter` runs on a string and the compare view throws.
import type { Account, Debt, Expense, IncomeSource } from '../types';

export interface Snapshot {
  income_sources?: IncomeSource[];
  expenses?: Expense[];
  debts?: Debt[];
  accounts?: Account[];
  app_settings?: { key: string; value: string }[];
}

function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseSnapshot(raw: unknown): Snapshot {
  const snap = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = <T,>(key: string) => (Array.isArray(snap[key]) ? (snap[key] as T[]) : []);
  return {
    income_sources: rows<IncomeSource>('income_sources'),
    accounts: rows<Account>('accounts'),
    app_settings: rows<{ key: string; value: string }>('app_settings'),
    expenses: rows<Expense>('expenses').map((e) => ({
      ...e,
      funding_allocations: jsonArray(e.funding_allocations) as Expense['funding_allocations'],
      funding_rules: jsonArray(e.funding_rules) as Expense['funding_rules'],
      budget_categories: jsonArray(e.budget_categories) as string[],
    })),
    debts: rows<Debt>('debts').map((d) => ({
      ...d,
      funding_allocations: jsonArray(d.funding_allocations) as Debt['funding_allocations'],
      funding_rules: jsonArray(d.funding_rules) as Debt['funding_rules'],
    })),
  };
}
