import type { Account, AuthUser, Bucket, BudgetCategory, Debt, Expense, Goal, GroupKind, IncomeSource, LineItemGroup, PaidStatus } from '../types';

const BASE = '/api';

/** Thrown when the server rejects the session, so callers can send the user back to sign-in. */
/** A non-2xx response; `body` is the parsed JSON error payload, for callers that branch on it. */
export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  }
}

export class UnauthorizedError extends Error {
  constructor() {
    super('Your session has expired. Please sign in again.');
    this.name = 'UnauthorizedError';
  }
}

// Set by the auth provider so an expired session anywhere in the app lands the
// user on the sign-in screen instead of surfacing a wall of failed requests.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

async function req<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    // The session lives in an httpOnly cookie, which only travels when the
    // request opts in; in dev the client and API are different origins.
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (res.status === 401) {
    onUnauthorized?.();
    throw new UnauthorizedError();
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new ApiError((err as { error?: string }).error ?? `HTTP ${res.status}`, res.status, err);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export const authApi = {
  me: () => req<{ user: AuthUser | null }>('/auth/me'),
  login: (email: string, password: string) =>
    req<{ user: AuthUser }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (email: string, password: string, name?: string) =>
    req<{ user: AuthUser }>('/auth/register', { method: 'POST', body: JSON.stringify({ email, password, name }) }),
  logout: () => req<void>('/auth/logout', { method: 'POST' }),
  changePassword: (current_password: string, new_password: string) =>
    req<{ user: AuthUser }>('/auth/password', { method: 'PUT', body: JSON.stringify({ current_password, new_password }) }),
  updateProfile: (data: { name?: string | null; email?: string }) =>
    req<{ user: AuthUser }>('/auth/profile', { method: 'PUT', body: JSON.stringify(data) }),
};

type GoalInput = Omit<Goal, 'id' | 'start_amount' | 'sort_order' | 'created_at' | 'updated_at'>;

export const goalsApi = {
  getAll: () => req<Goal[]>('/goals'),
  create: (data: GoalInput) => req<Goal>('/goals', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<GoalInput>) =>
    req<Goal>(`/goals/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/goals/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('goals', ids),
};

export type BucketInput = Omit<Bucket, 'id' | 'sort_order' | 'created_at' | 'updated_at'>;

export const bucketsApi = {
  getAll: () => req<Bucket[]>('/buckets'),
  create: (data: BucketInput) => req<Bucket>('/buckets', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<BucketInput>) =>
    req<Bucket>(`/buckets/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/buckets/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('buckets', ids),
};

type IncomeInput = Omit<IncomeSource, 'id' | 'created_at' | 'updated_at' | 'occurrences'>;
type ExpenseInput = Omit<Expense, 'id' | 'created_at' | 'updated_at' | 'spent_this_month'>;

const reorder = (resource: string, ids: number[]) =>
  req<{ ok: boolean }>(`/${resource}/reorder`, { method: 'POST', body: JSON.stringify({ ids }) });

export const incomeApi = {
  getAll: () => req<IncomeSource[]>('/income'),
  create: (data: IncomeInput) =>
    req<IncomeSource>('/income', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<IncomeInput>) =>
    req<IncomeSource>(`/income/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  updateOccurrence: (id: number, scheduledDate: string, data: { occurrence_date: string; status: 'expected' | 'received' | 'skipped' }) =>
    req<IncomeSource>(`/income/${id}/occurrences/${scheduledDate}`, { method: 'PUT', body: JSON.stringify(data) }),
  resetOccurrence: (id: number, scheduledDate: string) =>
    req<IncomeSource>(`/income/${id}/occurrences/${scheduledDate}`, { method: 'DELETE' }),
  delete: (id: number) => req<void>(`/income/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('income', ids),
};

export const expensesApi = {
  getAll: () => req<Expense[]>('/expenses'),
  create: (data: ExpenseInput) =>
    req<Expense>('/expenses', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<ExpenseInput>) =>
    req<Expense>(`/expenses/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/expenses/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('expenses', ids),
  budgetCategories: () => req<BudgetCategory[]>('/expenses/budget-categories'),
};

export const groupsApi = {
  getAll: () => req<LineItemGroup[]>('/groups'),
  create: (data: { name: string; kind: GroupKind }) =>
    req<LineItemGroup>('/groups', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: { name: string }) =>
    req<LineItemGroup>(`/groups/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/groups/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('groups', ids),
};

export interface Scenario {
  id: number;
  name: string;
  /** What the scenario is for, in a sentence or a few lines. */
  description?: string | null;
  snapshot: unknown;
  created_at: string;
  /** When this scenario was last loaded over the plan (UTC, SQLite datetime). */
  loaded_at?: string | null;
}

export const scenariosApi = {
  getAll: () => req<Scenario[]>('/scenarios'),
  save: (name: string, description?: string) =>
    req<Scenario>('/scenarios', { method: 'POST', body: JSON.stringify({ name, description }) }),
  update: (id: number, data: { name?: string; description?: string | null }) =>
    req<Scenario>(`/scenarios/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  /** Loads a scenario over the plan. The plan as it stood comes back as `backup`, or as
   *  `saved_as` when a scenario already held it; `unchanged` when it already matched. */
  restore: (id: number) =>
    req<{ ok: boolean; backup?: Scenario; saved_as?: { id: number; name: string }; unchanged?: boolean }>(`/scenarios/${id}/restore`, { method: 'POST' }),
  delete: (id: number) => req<void>(`/scenarios/${id}`, { method: 'DELETE' }),
};

export const dataApi = {
  export: () => req<{ version: number; exported_at: string; data: unknown }>('/export'),
  import: (data: unknown) =>
    req<{ ok: boolean }>('/import', { method: 'POST', body: JSON.stringify({ data }) }),
};

type DebtInput = Omit<Debt, 'id' | 'created_at' | 'updated_at'>;

type AccountInput = Omit<Account, 'id' | 'created_at' | 'updated_at'>;

export const accountsApi = {
  getAll: () => req<Account[]>('/accounts'),
  create: (data: { name: string; balance: number; is_primary?: 0 | 1 }) =>
    req<Account>('/accounts', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<AccountInput>) =>
    req<Account>(`/accounts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/accounts/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('accounts', ids),
};

export const debtsApi = {
  getAll: () => req<Debt[]>('/debts'),
  create: (data: DebtInput) =>
    req<Debt>('/debts', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: number, data: Partial<DebtInput>) =>
    req<Debt>(`/debts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: number) => req<void>(`/debts/${id}`, { method: 'DELETE' }),
  reorder: (ids: number[]) => reorder('debts', ids),
};

export const paidApi = {
  get: () => req<PaidStatus>('/paid'),
  set: (type: 'debt' | 'expense', id: number, paid: boolean) =>
    req<PaidStatus>(`/paid/${type}/${id}`, { method: 'PUT', body: JSON.stringify({ paid }) }),
  reset: (type: 'debt' | 'expense', id: number) =>
    req<PaidStatus>(`/paid/${type}/${id}`, { method: 'DELETE' }),
};

export const settingsApi = {
  getAll: () => req<Record<string, string>>('/settings'),
  set: (key: string, value: string | number) =>
    req<{ key: string; value: string }>(`/settings/${key}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),
};

// ---- Plaid (sandbox) ----
export interface PlaidItem {
  id: number;
  item_id: string;
  institution_name: string | null;
  liabilities_synced_at: string | null;
  liabilities_consent_required: 0 | 1;
  error_code: string | null; // Plaid ITEM_ERROR (e.g. ITEM_LOGIN_REQUIRED); fixed by reconnecting in update mode
  created_at: string;
}
export interface PlaidStatus { configured: boolean; env: string; items: PlaidItem[] }
export interface PlaidAccount {
  item_id: string;
  institution_name: string | null;
  account_id: string;
  name: string;
  official_name: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  current: number | null;
  available: number | null;
  limit: number | null;
  currency: string | null;
  apr: number | null;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  imported: boolean; // already imported as a local account/debt
  replaced: boolean; // an old card number whose imported row now follows the reissued card
}

export interface PlaidTransaction {
  transaction_id: string;
  account_id: string;
  date: string; // YYYY-MM-DD
  name: string;
  amount: number; // positive = money out (a charge); negative = refund/payment
  currency: string | null;
  pending: boolean;
  category: string | null;
  category_detailed: string | null; // e.g. FOOD_AND_DRINK_GROCERIES
  logo_url: string | null;
}

export const plaidApi = {
  status: () => req<PlaidStatus>('/plaid/status'),
  createLinkToken: () => req<{ link_token: string }>('/plaid/create_link_token', { method: 'POST' }),
  createLiabilitiesLinkToken: (id: number) =>
    req<{ link_token: string }>(`/plaid/items/${id}/liabilities_link_token`, { method: 'POST' }),
  exchange: (publicToken: string) =>
    req<{ ok: boolean; item_id: string; institution_name: string | null; replaced?: boolean }>('/plaid/exchange_public_token', {
      method: 'POST', body: JSON.stringify({ public_token: publicToken }),
    }),
  accounts: () => req<PlaidAccount[]>('/plaid/accounts'),
  transactions: (accountId: string | null, days: number | 'all' = 'all') =>
    req<PlaidTransaction[]>(`/plaid/transactions?days=${days}${accountId ? `&account_id=${encodeURIComponent(accountId)}` : ''}`),
  syncTransactions: (full = false) =>
    req<{ ok: boolean; added: number; modified: number; removed: number }>('/plaid/transactions/sync', { method: 'POST', body: JSON.stringify({ full }) }),
  importAccounts: (accounts: { account_id: string; name: string; balance: number; type: string; mask?: string | null; credit_limit?: number | null }[]) =>
    req<{ ok: boolean; created: number; accountsCreated: number; debtsCreated: number; skipped: number }>('/plaid/import_accounts', { method: 'POST', body: JSON.stringify({ accounts }) }),
  resync: (itemId?: string, forceLiabilities = false) =>
    req<{ ok: boolean; updated: number; reattached: number }>('/plaid/resync', {
      method: 'POST',
      body: JSON.stringify({ ...(itemId ? { item_id: itemId } : {}), ...(forceLiabilities ? { force_liabilities: true } : {}) }),
    }),
  removeItem: (id: number) => req<void>(`/plaid/items/${id}`, { method: 'DELETE' }),
};
