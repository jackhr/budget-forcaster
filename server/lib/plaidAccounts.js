// Matching between cached Plaid accounts and the local accounts/debts rows they were
// imported into. Pure functions over a better-sqlite3 handle, so they're testable.

// The local name we give an imported row, matching the client's import label.
function importName(name, mask) {
  return `${name || 'Account'}${mask ? ` ••${mask}` : ''}`.slice(0, 60);
}

// A local row name without its trailing " ••1234" mask.
function baseName(name) {
  return String(name || '').replace(/\s*••\w+$/, '');
}

const kindOf = (plaidType) => (plaidType === 'credit' || plaidType === 'loan' ? 'debts' : 'accounts');

// When a bank reissues a card, Plaid reports the new card as a new account with the
// same name and a new mask. Move an imported row onto that new account when exactly
// one row is a match: same base name, same table, and its current link is either
// dangling, or a same-named $0 account of the same Item with a different mask while
// the new account carries a balance.
// Returns the number of rows moved.
function reattachReplacedCards(db, itemId = null, userId) {
  const cached = itemId
    ? db.prepare('SELECT * FROM plaid_accounts WHERE item_id = ? AND user_id = ?').all(itemId, userId)
    : db.prepare('SELECT * FROM plaid_accounts WHERE user_id = ?').all(userId);
  const byId = new Map(db.prepare('SELECT * FROM plaid_accounts WHERE user_id = ?').all(userId).map((a) => [a.account_id, a]));
  let moved = 0;
  for (const next of cached) {
    const table = kindOf(next.type);
    const rows = db.prepare(`SELECT id, name, plaid_account_id FROM ${table} WHERE user_id = ?`).all(userId);
    if (rows.some((r) => r.plaid_account_id === next.account_id || r.name === importName(next.name, next.mask))) continue;
    const candidates = rows.filter((r) => {
      if (baseName(r.name) !== baseName(importName(next.name, next.mask))) return false;
      const linked = r.plaid_account_id ? byId.get(r.plaid_account_id) : null;
      if (r.plaid_account_id && !linked) return true; // dangling link
      // Still-present old card: only move off it when it reports $0 and the new card
      // carries a balance, so the row never flips back to the retired number.
      return !!linked && linked.item_id === next.item_id && linked.mask !== next.mask
        && !(Math.abs(linked.current ?? 0) > 0.005) && Math.abs(next.current ?? 0) > 0.005;
    });
    if (candidates.length !== 1) continue;
    db.prepare(`UPDATE ${table} SET plaid_account_id = ?, name = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`)
      .run(next.account_id, importName(next.name, next.mask), candidates[0].id, userId);
    moved++;
  }
  return moved;
}

// Cached accounts that an imported row has moved off of (the old card after a reissue).
function replacedAccountIds(db, userId) {
  const linked = new Set([
    ...db.prepare('SELECT plaid_account_id FROM accounts WHERE user_id = ?').all(userId),
    ...db.prepare('SELECT plaid_account_id FROM debts WHERE user_id = ?').all(userId),
  ].map((r) => r.plaid_account_id).filter(Boolean));
  const all = db.prepare('SELECT * FROM plaid_accounts WHERE user_id = ?').all(userId);
  return new Set(all.filter((a) => !linked.has(a.account_id) && all.some((b) =>
    b.account_id !== a.account_id && linked.has(b.account_id) && b.item_id === a.item_id && b.name === a.name && b.mask !== a.mask,
  )).map((a) => a.account_id));
}

// Plaid gives no shared id across Items: relinking a login yields new account_ids for
// the same accounts. An account at the same institution with the same mask, type and
// subtype is the same account.
const sameAccount = (a, b) => a.type === b.type && (a.subtype ?? null) === (b.subtype ?? null)
  && (a.mask ? a.mask === b.mask : !b.mask && a.name === b.name);

// Linking the same login again creates a second Item that would cache every account
// twice. Returns null when the new Item overlaps no other Item, else
// { itemRowId, itemId, coversAll, accountMap }: the overlapped Item, whether the new
// Item shares every one of its accounts (so it can replace it outright: someone
// relinked to add a card or fix a broken login), and old→new account_id pairs.
function findDuplicateItem(db, userId, institutionName, newItemId, newAccounts) {
  if (!institutionName) return null;
  const existing = db.prepare(
    `SELECT a.account_id, a.mask, a.type, a.subtype, a.name, i.id AS item_row_id, i.item_id
       FROM plaid_accounts a JOIN plaid_items i ON i.item_id = a.item_id AND i.user_id = a.user_id
      WHERE a.user_id = ? AND i.institution_name = ? AND a.item_id != ?`
  ).all(userId, institutionName, newItemId);
  const hit = existing.find((e) => newAccounts.some((n) => sameAccount(n, e)));
  if (!hit) return null;
  const olds = existing.filter((e) => e.item_row_id === hit.item_row_id);
  const accountMap = new Map();
  for (const o of olds) {
    const n = newAccounts.find((x) => sameAccount(x, o));
    if (n) accountMap.set(o.account_id, n.account_id);
  }
  return { itemRowId: hit.item_row_id, itemId: hit.item_id, coversAll: accountMap.size === olds.length, accountMap };
}

// Swap a superseded Item for its replacement: imported rows follow their accounts to
// the new account_ids, and the old Item's cache is dropped (the new Item syncs its
// own transactions, so keeping the old ones would double them).
function replaceItem(db, userId, dup) {
  for (const table of ['accounts', 'debts']) {
    const stmt = db.prepare(`UPDATE ${table} SET plaid_account_id = ? WHERE user_id = ? AND plaid_account_id = ?`);
    for (const [oldId, newId] of dup.accountMap) stmt.run(newId, userId, oldId);
  }
  db.prepare('DELETE FROM plaid_transactions WHERE item_id = ? AND user_id = ?').run(dup.itemId, userId);
  db.prepare('DELETE FROM plaid_accounts WHERE item_id = ? AND user_id = ?').run(dup.itemId, userId);
  db.prepare('DELETE FROM plaid_items WHERE id = ? AND user_id = ?').run(dup.itemRowId, userId);
}

// When a card is reissued, Plaid drops the old account but its transactions stay in
// the cache, and the new account's history often repeats them, so the same purchase
// shows twice. Delete a retired account's transaction only when an identical one
// (date, amount, name) sits on a current account of the same Item; anything with no
// twin is the only record of that spending and stays. Returns rows deleted.
function dropRetiredDuplicates(db, userId, itemId) {
  return db.prepare(
    `DELETE FROM plaid_transactions
      WHERE user_id = ? AND item_id = ?
        AND account_id NOT IN (SELECT account_id FROM plaid_accounts WHERE user_id = ? AND item_id = ?)
        AND EXISTS (
          SELECT 1 FROM plaid_transactions t2
            JOIN plaid_accounts a ON a.account_id = t2.account_id AND a.user_id = t2.user_id
           WHERE t2.user_id = plaid_transactions.user_id AND t2.item_id = plaid_transactions.item_id
             AND t2.date = plaid_transactions.date AND t2.amount = plaid_transactions.amount
             AND t2.name = plaid_transactions.name)`
  ).run(userId, itemId, userId, itemId).changes;
}

module.exports = { importName, baseName, reattachReplacedCards, replacedAccountIds, findDuplicateItem, replaceItem, dropRetiredDuplicates };
