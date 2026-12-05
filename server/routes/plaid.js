const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { getClient, isConfigured, PLAID_ENV } = require('../lib/plaid');
const { importName, reattachReplacedCards, replacedAccountIds, findDuplicateItem, replaceItem, dropRetiredDuplicates } = require('../lib/plaidAccounts');
const { encrypt, decrypt } = require('../lib/secrets');

function requireClient(res) {
  const client = getClient();
  if (!client) {
    const secretVar = PLAID_ENV === 'production' ? 'PLAID_PROD_SECRET' : 'PLAID_SANDBOX_SECRET';
    res.status(503).json({ error: `Plaid is not configured for the '${PLAID_ENV}' environment. Set PLAID_CLIENT_ID and ${secretVar} in .env, then restart the server.` });
    return null;
  }
  return client;
}

// Whether Plaid is configured + which institutions are linked (no secrets exposed).
router.get('/status', (req, res) => {
  const items = db.prepare(
    'SELECT id, item_id, institution_name, liabilities_synced_at, liabilities_consent_required, error_code, created_at FROM plaid_items WHERE user_id = ? ORDER BY created_at ASC'
  ).all(req.user.id);
  res.json({ configured: isConfigured(), env: PLAID_ENV, items });
});

// Create a link_token to open Plaid Link on the client.
router.post('/create_link_token', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  try {
    const resp = await client.linkTokenCreate({
      user: { client_user_id: 'local-user' },
      client_name: 'Budget Forecaster',
      products: ['transactions'],
      additional_consented_products: ['liabilities'],
      transactions: { days_requested: MAX_TRANSACTION_HISTORY_DAYS },
      country_codes: ['US'],
      language: 'en',
    });
    res.json({ link_token: resp.data.link_token });
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Exchange a public_token (from Link) for an access_token; store the item.
router.post('/exchange_public_token', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  const { public_token } = req.body;
  if (!public_token) return res.status(400).json({ error: 'public_token is required' });
  try {
    const exchange = await client.itemPublicTokenExchange({ public_token });
    const access_token = exchange.data.access_token;
    const item_id = exchange.data.item_id;

    let institution_name = null;
    try {
      const item = await client.itemGet({ access_token });
      const instId = item.data.item.institution_id;
      if (instId) {
        const inst = await client.institutionsGetById({ institution_id: instId, country_codes: ['US'] });
        institution_name = inst.data.institution.name;
      }
    } catch { /* institution lookup is best-effort */ }

    // A login that's already linked would cache every account twice. If the new Item
    // shares all of the old one's accounts (relinked to add a card, or to fix a broken
    // login), it replaces the old Item. If it only shares some, it's refused and removed
    // at Plaid, and the client opens the old Item's account picker instead.
    let newAccounts = [];
    try {
      newAccounts = (await client.accountsGet({ access_token })).data.accounts;
    } catch { /* if accounts can't be read, fall through and keep the Item */ }
    const dup = findDuplicateItem(db, req.user.id, institution_name, item_id, newAccounts);
    if (dup && !dup.coversAll) {
      try { await client.itemRemove({ access_token }); } catch { /* best effort */ }
      return res.status(409).json({
        error: `${institution_name} is already linked with accounts this login didn't include. Opening it so you can add accounts there.`,
        duplicate_of: dup.itemRowId,
      });
    }

    let oldToken = null;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO plaid_items (user_id, item_id, access_token, institution_name) VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET access_token = excluded.access_token, institution_name = excluded.institution_name`
      ).run(req.user.id, item_id, encrypt(access_token), institution_name);
      if (dup) {
        oldToken = db.prepare('SELECT access_token FROM plaid_items WHERE id = ? AND user_id = ?').get(dup.itemRowId, req.user.id)?.access_token;
        replaceItem(db, req.user.id, dup);
      }
    })();
    if (oldToken) {
      try { await client.itemRemove({ access_token: decrypt(oldToken) }); } catch { /* best effort */ }
    }

    res.json({ ok: true, item_id, institution_name, replaced: !!dup });
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Link update mode for an existing Item. One token covers three jobs: collecting
// Liabilities consent, repairing an Item in an error state (ITEM_LOGIN_REQUIRED), and
// letting the user share accounts the Item doesn't have yet. The last matters when a
// bank reissues a card with a new number: the new card is a new Plaid account that
// was never shared, so the old one keeps reporting $0 until it's selected here.
router.post('/items/:id/liabilities_link_token', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  const item = db.prepare('SELECT * FROM plaid_items WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  try {
    const resp = await client.linkTokenCreate({
      user: { client_user_id: 'local-user' },
      client_name: 'Budget Forecaster',
      access_token: decrypt(item.access_token),
      additional_consented_products: ['liabilities'],
      update: { account_selection_enabled: true },
      country_codes: ['US'],
      language: 'en',
    });
    res.json({ link_token: resp.data.link_token });
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Account balances are cached and refreshed from Plaid at most every 5 minutes,
// in the background — the request serves the cache and never blocks on Plaid
// (except the very first time, when there's nothing cached yet).
const ACCOUNTS_TTL_MS = 5 * 60 * 1000;
const LIABILITIES_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSACTION_HISTORY_DAYS = 730;

const upsertAccount = db.prepare(`
  INSERT INTO plaid_accounts
    (user_id, account_id, item_id, institution_name, name, official_name, mask, type, subtype, current, available, credit_limit, currency,
     apr, minimum_payment_amount, last_statement_balance, last_statement_issue_date, next_payment_due_date,
     last_payment_amount, last_payment_date, is_overdue, aprs, updated_at)
  VALUES (@user_id, @account_id, @item_id, @institution_name, @name, @official_name, @mask, @type, @subtype, @current, @available, @credit_limit, @currency,
          @apr, @minimum_payment_amount, @last_statement_balance, @last_statement_issue_date, @next_payment_due_date,
          @last_payment_amount, @last_payment_date, @is_overdue, @aprs, datetime('now'))
  ON CONFLICT(account_id) DO UPDATE SET
    item_id = excluded.item_id, institution_name = excluded.institution_name, name = excluded.name,
    official_name = excluded.official_name, mask = excluded.mask, type = excluded.type, subtype = excluded.subtype,
    current = excluded.current, available = excluded.available, credit_limit = excluded.credit_limit,
    currency = excluded.currency, apr = excluded.apr, minimum_payment_amount = excluded.minimum_payment_amount,
    last_statement_balance = excluded.last_statement_balance, last_statement_issue_date = excluded.last_statement_issue_date,
    next_payment_due_date = excluded.next_payment_due_date, last_payment_amount = excluded.last_payment_amount,
    last_payment_date = excluded.last_payment_date, is_overdue = excluded.is_overdue, aprs = excluded.aprs,
    updated_at = datetime('now')
`);

function numberOrNull(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function preferredApr(aprs) {
  if (!Array.isArray(aprs) || aprs.length === 0) return null;
  const purchase = aprs.find((a) => a.apr_type === 'purchase_apr');
  return numberOrNull((purchase ?? aprs[0]).apr_percentage);
}

function liabilityDetails(data) {
  const map = new Map();
  const put = (accountId, details) => { if (accountId) map.set(accountId, { ...emptyLiability(), ...details }); };
  for (const c of data?.liabilities?.credit ?? []) {
    put(c.account_id, {
      apr: preferredApr(c.aprs),
      minimum_payment_amount: numberOrNull(c.minimum_payment_amount),
      last_statement_balance: numberOrNull(c.last_statement_balance),
      last_statement_issue_date: c.last_statement_issue_date ?? null,
      next_payment_due_date: c.next_payment_due_date ?? null,
      last_payment_amount: numberOrNull(c.last_payment_amount),
      last_payment_date: c.last_payment_date ?? null,
      is_overdue: c.is_overdue == null ? null : (c.is_overdue ? 1 : 0),
      aprs: JSON.stringify(c.aprs ?? []),
    });
  }
  for (const s of data?.liabilities?.student ?? []) {
    put(s.account_id, {
      apr: numberOrNull(s.interest_rate_percentage),
      minimum_payment_amount: numberOrNull(s.minimum_payment_amount),
      next_payment_due_date: s.next_payment_due_date ?? null,
      last_payment_amount: numberOrNull(s.last_payment_amount),
      last_payment_date: s.last_payment_date ?? null,
      last_statement_issue_date: s.last_statement_issue_date ?? null,
      is_overdue: s.is_overdue == null ? null : (s.is_overdue ? 1 : 0),
      aprs: '[]',
    });
  }
  for (const m of data?.liabilities?.mortgage ?? []) {
    put(m.account_id, {
      apr: numberOrNull(m.interest_rate?.percentage),
      minimum_payment_amount: numberOrNull(m.next_monthly_payment),
      next_payment_due_date: m.next_payment_due_date ?? null,
      last_payment_amount: numberOrNull(m.last_payment_amount),
      last_payment_date: m.last_payment_date ?? null,
      aprs: '[]',
    });
  }
  return map;
}

function emptyLiability() {
  return {
    apr: null, minimum_payment_amount: null, last_statement_balance: null, last_statement_issue_date: null,
    next_payment_due_date: null, last_payment_amount: null, last_payment_date: null, is_overdue: null, aprs: '[]',
  };
}

async function fetchLiabilities(client, item) {
  try {
    const resp = await client.liabilitiesGet({ access_token: decrypt(item.access_token) });
    db.prepare(
      "UPDATE plaid_items SET liabilities_synced_at = datetime('now'), liabilities_consent_required = 0 WHERE id = ?"
    ).run(item.id);
    return liabilityDetails(resp.data);
  } catch (e) {
    const code = e?.response?.data?.error_code;
    if (code === 'ADDITIONAL_CONSENT_REQUIRED') {
      db.prepare('UPDATE plaid_items SET liabilities_consent_required = 1 WHERE id = ?').run(item.id);
    } else if (!['PRODUCT_NOT_ENABLED', 'PRODUCTS_NOT_SUPPORTED', 'PRODUCT_NOT_READY'].includes(code)) {
      console.error(`Plaid liabilities refresh failed for ${item.item_id}:`, plaidError(e));
    }
    return null;
  }
}

function serializeAccount(r, imported = false, replaced = false) {
  return {
    item_id: r.item_id,
    institution_name: r.institution_name,
    account_id: r.account_id,
    name: r.name,
    official_name: r.official_name,
    mask: r.mask,
    type: r.type,
    subtype: r.subtype,
    current: r.current,
    available: r.available,
    limit: r.credit_limit,
    currency: r.currency,
    apr: r.apr,
    minimum_payment_amount: r.minimum_payment_amount,
    next_payment_due_date: r.next_payment_due_date,
    imported,
    replaced, // an older card number whose imported row now follows the reissued card
  };
}

// Sets of what's already imported: by Plaid account id (exact link) and by the
// local row name (covers rows imported before the link column existed).
function importedSets(userId) {
  const rows = [
    ...db.prepare('SELECT plaid_account_id, name FROM accounts WHERE user_id = ?').all(userId),
    ...db.prepare('SELECT plaid_account_id, name FROM debts WHERE user_id = ?').all(userId),
  ];
  return {
    byId: new Set(rows.map((r) => r.plaid_account_id).filter(Boolean)),
    byName: new Set(rows.map((r) => r.name)),
  };
}

// Plaid ITEM_ERRORs (ITEM_LOGIN_REQUIRED, …) only clear after the user reconnects
// through Link update mode. Remember the code so the UI can prompt for that.
function recordItemError(item, e, what) {
  const data = e?.response?.data;
  if (data?.error_type === 'ITEM_ERROR' && data.error_code) {
    db.prepare('UPDATE plaid_items SET error_code = ? WHERE id = ?').run(data.error_code, item.id);
  }
  console.error(`Plaid ${what} refresh failed for ${item.institution_name ?? item.item_id}:`, plaidError(e));
}

function clearItemError(item) {
  if (item.error_code) db.prepare('UPDATE plaid_items SET error_code = NULL WHERE id = ?').run(item.id);
}

// Cache is stale if any healthy linked item has never synced or is older than the TTL.
// Items in an error state are excluded, or they'd keep the cache permanently stale.
function accountsStale(userId) {
  const items = db.prepare('SELECT accounts_synced_at FROM plaid_items WHERE error_code IS NULL AND user_id = ?').all(userId);
  if (items.length === 0) return false;
  const now = Date.now();
  return items.some((it) => {
    if (!it.accounts_synced_at) return true;
    const t = new Date(it.accounts_synced_at.replace(' ', 'T') + 'Z').getTime();
    return now - t > ACCOUNTS_TTL_MS;
  });
}

function liabilitiesStale(item) {
  if (!item.liabilities_synced_at) return true;
  const t = new Date(item.liabilities_synced_at.replace(' ', 'T') + 'Z').getTime();
  return Date.now() - t > LIABILITIES_TTL_MS;
}

// One refresh at a time. A background refresh is skipped while one is running;
// an explicit refresh (resync) waits for it and then runs its own, so it never
// copies a cache that is mid-update.
let accountsRefresh = null;
async function refreshAccountsCache(client, itemId = null, forceLiabilities = false, { background = false } = {}, userId) {
  if (accountsRefresh && background) return;
  while (accountsRefresh) await accountsRefresh;
  accountsRefresh = runAccountsRefresh(client, itemId, forceLiabilities, userId);
  try {
    await accountsRefresh;
  } finally {
    accountsRefresh = null;
  }
}

async function runAccountsRefresh(client, itemId, forceLiabilities, userId) {
  try {
    const items = itemId
      ? db.prepare('SELECT * FROM plaid_items WHERE item_id = ? AND user_id = ?').all(itemId, userId)
      : db.prepare('SELECT * FROM plaid_items WHERE user_id = ?').all(userId);
    for (const item of items) {
      let resp;
      try {
        resp = await client.accountsBalanceGet({ access_token: decrypt(item.access_token) });
      } catch (e) {
        // One broken login must not stop the remaining items from refreshing.
        recordItemError(item, e, 'accounts');
        continue;
      }
      clearItemError(item);
      const shouldFetchLiabilities = liabilitiesStale(item)
        && (forceLiabilities || !item.liabilities_consent_required);
      const liabilities = shouldFetchLiabilities ? await fetchLiabilities(client, item) : null;
      const existingLiabilities = new Map(
        db.prepare('SELECT * FROM plaid_accounts WHERE item_id = ?').all(item.item_id).map((a) => [a.account_id, {
          apr: a.apr,
          minimum_payment_amount: a.minimum_payment_amount,
          last_statement_balance: a.last_statement_balance,
          last_statement_issue_date: a.last_statement_issue_date,
          next_payment_due_date: a.next_payment_due_date,
          last_payment_amount: a.last_payment_amount,
          last_payment_date: a.last_payment_date,
          is_overdue: a.is_overdue,
          aprs: a.aprs ?? '[]',
        }]),
      );
      const apply = db.transaction(() => {
        // Replace this item's rows so removed accounts drop out of the cache.
        db.prepare('DELETE FROM plaid_accounts WHERE item_id = ?').run(item.item_id);
        for (const a of resp.data.accounts) {
          const liability = liabilities
            ? (liabilities.get(a.account_id) ?? emptyLiability())
            : (existingLiabilities.get(a.account_id) ?? emptyLiability());
          upsertAccount.run({
            user_id: item.user_id,
            account_id: a.account_id,
            item_id: item.item_id,
            institution_name: item.institution_name,
            name: a.name,
            official_name: a.official_name ?? null,
            mask: a.mask ?? null,
            type: a.type ?? null,
            subtype: a.subtype ?? null,
            current: a.balances.current ?? null,
            available: a.balances.available ?? null,
            credit_limit: a.balances.limit ?? null,
            currency: a.balances.iso_currency_code ?? null,
            ...liability,
          });
        }
      });
      apply();
      dropRetiredDuplicates(db, item.user_id, item.item_id);
      db.prepare("UPDATE plaid_items SET accounts_synced_at = datetime('now') WHERE id = ?").run(item.id);
    }
  } catch (e) {
    console.error('Plaid accounts refresh failed:', plaidError(e));
  }
}

router.get('/accounts', async (req, res) => {
  try {
    const client = getClient();
    const cached = db.prepare('SELECT COUNT(*) AS c FROM plaid_accounts WHERE user_id = ?').get(req.user.id).c;
    if (client) {
      if (cached === 0) {
        await refreshAccountsCache(client, null, false, {}, req.user.id); // nothing to show yet — populate once
      } else if (accountsStale(req.user.id)) {
        refreshAccountsCache(client, null, false, { background: true }, req.user.id); // serve cache now, refresh in the background
      }
    }
    const rows = db.prepare('SELECT * FROM plaid_accounts WHERE user_id = ? ORDER BY type, name').all(req.user.id);
    const { byId, byName } = importedSets(req.user.id);
    const isImported = (pa) => byId.has(pa.account_id) || byName.has(importName(pa.name, pa.mask));
    const replaced = replacedAccountIds(db, req.user.id);
    res.json(rows.map((r) => serializeAccount(r, isImported(r), replaced.has(r.account_id))));
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Past transactions for a single linked account (or all accounts if none given).
// Transactions are cached in SQLite and kept current with /transactions/sync
// (cursor-based deltas), so the page loads instantly from cache and only the
// first sync (or an explicit refresh) hits Plaid.
const upsertTxn = db.prepare(`
  INSERT INTO plaid_transactions
    (user_id, transaction_id, item_id, account_id, date, name, amount, currency, pending, category, category_detailed, logo_url, updated_at)
  VALUES (@user_id, @transaction_id, @item_id, @account_id, @date, @name, @amount, @currency, @pending, @category, @category_detailed, @logo_url, datetime('now'))
  ON CONFLICT(transaction_id) DO UPDATE SET
    account_id = excluded.account_id, date = excluded.date, name = excluded.name, amount = excluded.amount,
    currency = excluded.currency, pending = excluded.pending, category = excluded.category,
    category_detailed = excluded.category_detailed, logo_url = excluded.logo_url,
    updated_at = datetime('now')
`);
const deleteTxn = db.prepare('DELETE FROM plaid_transactions WHERE transaction_id = ?');

function txnRow(item_id, t, userId) {
  return {
    user_id: userId,
    transaction_id: t.transaction_id,
    item_id,
    account_id: t.account_id,
    date: t.date,
    name: t.merchant_name || t.name,
    amount: t.amount, // Plaid: positive = money out (a charge), negative = refund/payment
    currency: t.iso_currency_code,
    pending: t.pending ? 1 : 0,
    category: t.personal_finance_category?.primary || (t.category && t.category[0]) || null,
    category_detailed: t.personal_finance_category?.detailed || null,
    logo_url: t.logo_url || (t.counterparties && t.counterparties[0]?.logo_url) || null,
  };
}

function serializeTxn(r) {
  return {
    transaction_id: r.transaction_id,
    account_id: r.account_id,
    date: r.date,
    name: r.name,
    amount: r.amount,
    currency: r.currency,
    pending: Boolean(r.pending),
    category: r.category,
    category_detailed: r.category_detailed,
    logo_url: r.logo_url,
  };
}

// Pull a single item's deltas into the cache, advancing its cursor.
async function syncItem(client, item) {
  let cursor = item.cursor || undefined;
  const totals = { added: 0, modified: 0, removed: 0 };
  // First sync (no cursor) returns history in pages; loop until caught up.
  for (;;) {
    const { data } = await client.transactionsSync({
      access_token: decrypt(item.access_token),
      cursor,
      count: 500,
      options: cursor ? undefined : { days_requested: MAX_TRANSACTION_HISTORY_DAYS },
    });
    const apply = db.transaction(() => {
      for (const t of data.added) upsertTxn.run(txnRow(item.item_id, t, item.user_id));
      for (const t of data.modified) upsertTxn.run(txnRow(item.item_id, t, item.user_id));
      for (const r of data.removed) deleteTxn.run(r.transaction_id);
    });
    apply();
    totals.added += data.added.length;
    totals.modified += data.modified.length;
    totals.removed += data.removed.length;
    cursor = data.next_cursor;
    if (!data.has_more) break;
  }
  db.prepare("UPDATE plaid_items SET cursor = ?, transactions_synced_at = datetime('now') WHERE id = ?").run(cursor, item.id);
  dropRetiredDuplicates(db, item.user_id, item.item_id);
  return totals;
}

async function syncItems(client, items) {
  const totals = { added: 0, modified: 0, removed: 0, failed: 0 };
  for (const item of items) {
    let r;
    try {
      r = await syncItem(client, item);
    } catch (e) {
      recordItemError(item, e, 'transactions');
      totals.failed++;
      continue;
    }
    clearItemError(item);
    totals.added += r.added; totals.modified += r.modified; totals.removed += r.removed;
  }
  return totals;
}

// Past transactions for one account (or all) from the local cache. The very
// first request for a freshly-linked item syncs it; afterwards it's instant.
router.get('/transactions', async (req, res) => {
  const accountId = req.query.account_id ? String(req.query.account_id) : null;
  const daysParam = req.query.days == null ? 'all' : String(req.query.days);
  const days = daysParam === 'all' ? null : Math.min(MAX_TRANSACTION_HISTORY_DAYS, Math.max(1, Number(daysParam) || 90));
  const sinceStr = days == null ? null : (() => {
    const since = new Date();
    since.setDate(since.getDate() - days);
    return since.toISOString().slice(0, 10);
  })();
  try {
    const client = getClient();
    if (client) {
      const fresh = db.prepare('SELECT * FROM plaid_items WHERE transactions_synced_at IS NULL AND error_code IS NULL AND user_id = ?').all(req.user.id);
      if (fresh.length) await syncItems(client, fresh);
    }
    const rows = accountId
      ? sinceStr
        ? db.prepare('SELECT * FROM plaid_transactions WHERE user_id = ? AND account_id = ? AND date >= ? ORDER BY date DESC, transaction_id DESC').all(req.user.id, accountId, sinceStr)
        : db.prepare('SELECT * FROM plaid_transactions WHERE user_id = ? AND account_id = ? ORDER BY date DESC, transaction_id DESC').all(req.user.id, accountId)
      : sinceStr
        ? db.prepare('SELECT * FROM plaid_transactions WHERE user_id = ? AND date >= ? ORDER BY date DESC, transaction_id DESC').all(req.user.id, sinceStr)
        : db.prepare('SELECT * FROM plaid_transactions WHERE user_id = ? ORDER BY date DESC, transaction_id DESC').all(req.user.id);
    res.json(rows.map(serializeTxn));
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Force a refresh of the cache from Plaid (pull deltas for every linked item).
// `full: true` restarts each healthy item's cursor to re-pull its whole history,
// which backfills fields added to the cache later (e.g. category_detailed).
router.post('/transactions/sync', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  try {
    if (req.body?.full === true) db.prepare('UPDATE plaid_items SET cursor = NULL WHERE error_code IS NULL AND user_id = ?').run(req.user.id);
    const items = db.prepare('SELECT * FROM plaid_items WHERE user_id = ?').all(req.user.id);
    const totals = await syncItems(client, items);
    res.json({ ok: true, ...totals });
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Where a Plaid account type lands in our model.
//   credit / loan -> a debt (credit card vs installment loan)
//   everything else (depository, investment, other) -> a cash account
function destinationFor(type) {
  if (type === 'credit') return 'credit_card';
  if (type === 'loan') return 'loan';
  return 'account';
}

// Plaid often reports a $0 minimum (statement paid, or no statement yet). Fall back
// to the last payment actually made; 0 remains only when nothing is known, and the
// debt row then shows "never pays off" until the user sets a payment.
function importPayment(liability) {
  const min = Number(liability?.minimum_payment_amount);
  if (Number.isFinite(min) && min > 0) return min;
  const last = Number(liability?.last_payment_amount);
  return Number.isFinite(last) && last > 0 ? last : 0;
}

function dueDay(date) {
  if (!date) return null;
  const day = Number(String(date).slice(8, 10));
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

// Import selected Plaid accounts, routing each by its type:
// depository/investment -> accounts (cash); credit/loan -> debts.
router.post('/import_accounts', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  const selections = Array.isArray(req.body.accounts) ? req.body.accounts : [];
  if (selections.length === 0) return res.status(400).json({ error: 'No accounts selected' });
  try {
    const hasPrimary = db.prepare('SELECT COUNT(*) AS c FROM accounts WHERE is_primary = 1 AND user_id = ?').get(req.user.id).c > 0;
    const insertAccount = db.prepare('INSERT INTO accounts (user_id, name, balance, is_primary, plaid_account_id) VALUES (?, ?, ?, ?, ?)');
    const insertDebt = db.prepare(
      `INSERT INTO debts
       (user_id, name, balance, apr, credit_limit, monthly_payment, debt_type, payment_day, plaid_account_id,
        last_statement_balance, last_statement_issue_date, next_payment_due_date, last_payment_amount,
        last_payment_date, is_overdue, plaid_aprs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const { byId, byName } = importedSets(req.user.id);
    const replaced = replacedAccountIds(db, req.user.id);
    let madePrimary = hasPrimary;
    let accountsCreated = 0;
    let debtsCreated = 0;
    let skipped = 0;
    for (const s of selections) {
      const name = String(s.name || 'Account').slice(0, 60);
      const plaidId = s.account_id ? String(s.account_id) : null;
      // Never import the same Plaid account twice — resync updates it instead.
      if ((plaidId && byId.has(plaidId)) || byName.has(name) || (plaidId && replaced.has(plaidId))) { skipped++; continue; }
      const dest = destinationFor(s.type);
      if (dest === 'account') {
        const balance = Number(s.balance) || 0;
        const primary = madePrimary ? 0 : 1;
        madePrimary = true;
        insertAccount.run(req.user.id, name, balance, primary, plaidId);
        accountsCreated++;
      } else {
        // Plaid reports the owed amount as a positive `current` for credit/loan.
        const balance = Math.max(0, Number(s.balance) || 0);
        const limit = dest === 'credit_card' && Number.isFinite(Number(s.credit_limit)) ? Number(s.credit_limit) : null;
        const liability = plaidId ? db.prepare('SELECT * FROM plaid_accounts WHERE account_id = ? AND user_id = ?').get(plaidId, req.user.id) : null;
        insertDebt.run(
          req.user.id, name, balance, liability?.apr ?? 0, limit, importPayment(liability), dest,
          dueDay(liability?.next_payment_due_date), plaidId,
          liability?.last_statement_balance ?? null, liability?.last_statement_issue_date ?? null,
          liability?.next_payment_due_date ?? null, liability?.last_payment_amount ?? null,
          liability?.last_payment_date ?? null, liability?.is_overdue ?? null, liability?.aprs ?? '[]',
        );
        debtsCreated++;
      }
    }
    res.status(201).json({ ok: true, accountsCreated, debtsCreated, skipped, created: accountsCreated + debtsCreated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Resync: pull fresh balances and Liabilities data into already-imported rows.
router.post('/resync', async (req, res) => {
  const client = requireClient(res);
  if (!client) return;
  const itemId = req.body?.item_id ? String(req.body.item_id) : null;
  const forceLiabilities = req.body?.force_liabilities === true;
  try {
    await refreshAccountsCache(client, itemId, forceLiabilities, {}, req.user.id);
    const cached = itemId
      ? db.prepare('SELECT * FROM plaid_accounts WHERE item_id = ? AND user_id = ?').all(itemId, req.user.id)
      : db.prepare('SELECT * FROM plaid_accounts WHERE user_id = ?').all(req.user.id);
    const setAcctById = db.prepare('UPDATE accounts SET balance = ? WHERE plaid_account_id = ? AND user_id = ?');
    // A stored link can be orphaned when an institution is unlinked and relinked (Plaid issues
    // new account ids), so the name fallback also reclaims rows whose link no longer resolves.
    const unlinked = '(plaid_account_id IS NULL OR plaid_account_id NOT IN (SELECT account_id FROM plaid_accounts))';
    const setAcctByName = db.prepare(`UPDATE accounts SET balance = ?, plaid_account_id = ? WHERE ${unlinked} AND name = ? AND user_id = ?`);
    const setDebtById = db.prepare(
      `UPDATE debts SET
       balance = ?, credit_limit = COALESCE(?, credit_limit), apr = COALESCE(?, apr),
       monthly_payment = CASE
         WHEN COALESCE(?, 0) <= 0 THEN monthly_payment
         ELSE ?
       END,
       payment_day = COALESCE(?, payment_day),
       last_statement_balance = ?, last_statement_issue_date = ?, next_payment_due_date = ?,
       last_payment_amount = ?, last_payment_date = ?, is_overdue = ?, plaid_aprs = ?
       WHERE plaid_account_id = ? AND user_id = ?`
    );
    const setDebtByName = db.prepare(
      `UPDATE debts SET
       balance = ?, credit_limit = COALESCE(?, credit_limit), apr = COALESCE(?, apr),
       monthly_payment = CASE
         WHEN COALESCE(?, 0) <= 0 THEN monthly_payment
         ELSE ?
       END,
       payment_day = COALESCE(?, payment_day),
       last_statement_balance = ?, last_statement_issue_date = ?, next_payment_due_date = ?,
       last_payment_amount = ?, last_payment_date = ?, is_overdue = ?, plaid_aprs = ?, plaid_account_id = ?
       WHERE ${unlinked} AND name = ? AND user_id = ?`
    );
    let updated = 0;
    let reattached = 0;
    const tx = db.transaction(() => {
      reattached = reattachReplacedCards(db, itemId, req.user.id);
      for (const pa of cached) {
        const label = importName(pa.name, pa.mask);
        const current = pa.current ?? 0;
        const owed = Math.max(0, current);
        // Try the linked row first, then fall back to a name match (legacy imports),
        // backfilling the link so future resyncs are exact.
        let n = setAcctById.run(current, pa.account_id, req.user.id).changes;
        if (!n) n = setAcctByName.run(current, pa.account_id, label, req.user.id).changes;
        const liabilityArgs = [
          owed, pa.credit_limit, pa.apr,
          pa.minimum_payment_amount, pa.minimum_payment_amount,
          dueDay(pa.next_payment_due_date),
          pa.last_statement_balance, pa.last_statement_issue_date, pa.next_payment_due_date,
          pa.last_payment_amount, pa.last_payment_date, pa.is_overdue, pa.aprs ?? '[]',
        ];
        let d = setDebtById.run(...liabilityArgs, pa.account_id, req.user.id).changes;
        if (!d) d = setDebtByName.run(...liabilityArgs, pa.account_id, label, req.user.id).changes;
        updated += n + d;
      }
    });
    tx();
    res.json({ ok: true, updated, reattached });
  } catch (e) {
    res.status(502).json({ error: plaidError(e) });
  }
});

// Unlink an item (best-effort remove at Plaid, then delete locally).
router.delete('/items/:id', async (req, res) => {
  const item = db.prepare('SELECT * FROM plaid_items WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const client = getClient();
  if (client) {
    try { await client.itemRemove({ access_token: decrypt(item.access_token) }); } catch { /* ignore */ }
  }
  db.prepare('DELETE FROM plaid_transactions WHERE item_id = ?').run(item.item_id);
  // Detach imported rows so relinking the institution reattaches them by name on resync.
  for (const table of ['accounts', 'debts']) {
    db.prepare(`UPDATE ${table} SET plaid_account_id = NULL WHERE user_id = ? AND plaid_account_id IN (SELECT account_id FROM plaid_accounts WHERE item_id = ?)`).run(req.user.id, item.item_id);
  }
  db.prepare('DELETE FROM plaid_accounts WHERE item_id = ?').run(item.item_id);
  db.prepare('DELETE FROM plaid_items WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.status(204).end();
});

function plaidError(e) {
  const d = e?.response?.data;
  if (d?.error_message) return `${d.error_code}: ${d.error_message}`;
  return e?.message || 'Plaid request failed';
}

module.exports = router;
