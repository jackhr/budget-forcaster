import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { reattachReplacedCards, replacedAccountIds, baseName, dropRetiredDuplicates } = require('./plaidAccounts');

// Every row belongs to one tenant; the helpers are user-scoped.
const USER = 1;

let db;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE plaid_accounts (account_id TEXT PRIMARY KEY, user_id INTEGER, item_id TEXT, name TEXT, mask TEXT, type TEXT, current REAL);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, plaid_account_id TEXT, updated_at TEXT);
    CREATE TABLE debts (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, plaid_account_id TEXT, updated_at TEXT);
    INSERT INTO debts VALUES (1, ${USER}, 'Rewards Card ••1111', 'old', NULL), (2, ${USER}, 'Other Card', NULL, NULL);
  `);
});
const addAccount = (id, mask, current, item = 'bank') =>
  db.prepare("INSERT INTO plaid_accounts VALUES (?, ?, ?, 'Rewards Card', ?, 'credit', ?)").run(id, USER, item, mask, current);
const debt = () => db.prepare('SELECT name, plaid_account_id FROM debts WHERE id = 1').get();

describe('reattachReplacedCards', () => {
  it('moves a debt from a $0 retired card to its reissued number, once', () => {
    addAccount('old', '1111', 0);
    addAccount('new', '2222', 3384.32);
    expect(reattachReplacedCards(db, null, USER)).toBe(1);
    expect(debt()).toEqual({ name: 'Rewards Card ••2222', plaid_account_id: 'new' });
    expect(reattachReplacedCards(db, null, USER)).toBe(0); // never flips back
    expect([...replacedAccountIds(db, USER)]).toEqual(['old']);
  });

  it('reattaches when the old card has dropped out of Plaid entirely', () => {
    addAccount('new', '2222', 50);
    expect(reattachReplacedCards(db, null, USER)).toBe(1);
    expect(debt().plaid_account_id).toBe('new');
  });

  it('leaves a card with a balance alone when a same-named card appears', () => {
    addAccount('old', '1111', 900);
    addAccount('new', '2222', 40);
    expect(reattachReplacedCards(db, null, USER)).toBe(0);
    expect(debt().plaid_account_id).toBe('old');
  });

  it('does not move across different logins', () => {
    addAccount('old', '1111', 0, 'bank-a');
    addAccount('new', '2222', 40, 'bank-b');
    expect(reattachReplacedCards(db, null, USER)).toBe(0);
  });

  it('strips only a trailing mask from names', () => {
    expect(baseName('Delta SkyMiles® Gold Card ••2000')).toBe('Delta SkyMiles® Gold Card');
    expect(baseName('Ash Citi')).toBe('Ash Citi');
  });
});

describe('findDuplicateItem', () => {
  const { findDuplicateItem } = require('./plaidAccounts');
  let d;
  beforeEach(() => {
    d = new Database(':memory:');
    d.exec(`
      CREATE TABLE plaid_items (id INTEGER PRIMARY KEY, user_id INTEGER, item_id TEXT, institution_name TEXT);
      CREATE TABLE plaid_accounts (account_id TEXT PRIMARY KEY, user_id INTEGER, item_id TEXT, name TEXT, mask TEXT, type TEXT, subtype TEXT);
      INSERT INTO plaid_items VALUES (8, ${USER}, 'chase-1', 'Big Bank'), (9, 2, 'chase-other-user', 'Big Bank');
      INSERT INTO plaid_accounts VALUES ('a1', ${USER}, 'chase-1', 'CREDIT CARD', '4013', 'credit', 'credit card');
      INSERT INTO plaid_accounts VALUES ('b1', 2, 'chase-other-user', 'CREDIT CARD', '7777', 'credit', 'credit card');
    `);
  });
  const card = (mask) => ({ account_id: 'new', name: 'CREDIT CARD', mask, type: 'credit', subtype: 'credit card' });

  it('flags a relinked login whose card is already linked', () => {
    expect(findDuplicateItem(d, USER, 'Big Bank', 'chase-2', [card('4013')])?.itemRowId).toBe(8);
  });
  it('allows a second login at the same bank with different accounts', () => {
    expect(findDuplicateItem(d, USER, 'Big Bank', 'chase-2', [card('5555')])).toBeNull();
  });
  it('ignores another user\'s accounts and other institutions', () => {
    expect(findDuplicateItem(d, USER, 'Big Bank', 'chase-2', [card('7777')])).toBeNull();
    expect(findDuplicateItem(d, USER, 'Other Bank', 'chase-2', [card('4013')])).toBeNull();
  });
  it('does not match the Item against itself', () => {
    expect(findDuplicateItem(d, USER, 'Big Bank', 'chase-1', [card('4013')])).toBeNull();
  });
});

describe('findDuplicateItem coverage and replaceItem', () => {
  const { findDuplicateItem, replaceItem } = require('./plaidAccounts');
  let d;
  beforeEach(() => {
    d = new Database(':memory:');
    d.exec(`
      CREATE TABLE plaid_items (id INTEGER PRIMARY KEY, user_id INTEGER, item_id TEXT, institution_name TEXT);
      CREATE TABLE plaid_accounts (account_id TEXT PRIMARY KEY, user_id INTEGER, item_id TEXT, name TEXT, mask TEXT, type TEXT, subtype TEXT);
      CREATE TABLE plaid_transactions (transaction_id TEXT PRIMARY KEY, user_id INTEGER, item_id TEXT);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, plaid_account_id TEXT);
      CREATE TABLE debts (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, plaid_account_id TEXT);
      INSERT INTO plaid_items VALUES (4, ${USER}, 'td-old', 'Bank');
      INSERT INTO plaid_accounts VALUES ('chk-old', ${USER}, 'td-old', 'CHECKING', '1555', 'depository', 'checking');
      INSERT INTO plaid_transactions VALUES ('t1', ${USER}, 'td-old');
      INSERT INTO accounts VALUES (1, ${USER}, 'Checking ••1555', 'chk-old');
    `);
  });
  const chk = { account_id: 'chk-new', name: 'CHECKING', mask: '1555', type: 'depository', subtype: 'checking' };
  const cc = { account_id: 'cc-new', name: 'CREDITCARD', mask: '8324', type: 'credit', subtype: 'credit card' };

  it('a relink that adds a card covers the old login and replaces it', () => {
    const dup = findDuplicateItem(d, USER, 'Bank', 'td-new', [chk, cc]);
    expect(dup.coversAll).toBe(true);
    replaceItem(d, USER, dup);
    expect(d.prepare('SELECT plaid_account_id FROM accounts WHERE id = 1').get().plaid_account_id).toBe('chk-new');
    expect(d.prepare('SELECT count(*) n FROM plaid_items').get().n).toBe(0);
    expect(d.prepare('SELECT count(*) n FROM plaid_transactions').get().n).toBe(0);
  });
  it('a relink missing some of the old accounts does not cover it', () => {
    d.exec(`INSERT INTO plaid_accounts VALUES ('sav-old', ${USER}, 'td-old', 'SAVINGS', '9999', 'depository', 'savings')`);
    expect(findDuplicateItem(d, USER, 'Bank', 'td-new', [chk, cc]).coversAll).toBe(false);
  });
});

describe('dropRetiredDuplicates', () => {
  beforeEach(() => {
    db.exec(`CREATE TABLE plaid_transactions (transaction_id TEXT PRIMARY KEY, user_id INTEGER, item_id TEXT, account_id TEXT, date TEXT, name TEXT, amount REAL)`);
  });
  const txn = (id, account, date, name, amount, user = USER, item = 'bank') =>
    db.prepare('INSERT INTO plaid_transactions VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, user, item, account, date, name, amount);
  const ids = () => db.prepare('SELECT transaction_id FROM plaid_transactions ORDER BY transaction_id').all().map((r) => r.transaction_id);

  it("deletes a retired card's transaction only when the current card has its twin", () => {
    addAccount('new', '2222', 100);
    txn('n1', 'new', '2026-03-13', 'INTEREST', 36.1);
    txn('o1', 'old', '2026-03-13', 'INTEREST', 36.1); // twin on the current card
    txn('o2', 'old', '2026-02-01', 'GROCER', 20); // only record of this purchase
    expect(dropRetiredDuplicates(db, USER, 'bank')).toBe(1);
    expect(ids()).toEqual(['n1', 'o2']);
  });

  it('leaves twins on two current accounts, other items, and other users alone', () => {
    addAccount('a', '1111', 1);
    addAccount('b', '2222', 1);
    txn('a1', 'a', '2026-03-13', 'X', 5);
    txn('b1', 'b', '2026-03-13', 'X', 5);
    txn('z1', 'gone', '2026-03-13', 'X', 5, USER, 'other-item');
    txn('u1', 'gone', '2026-03-13', 'X', 5, 2);
    expect(dropRetiredDuplicates(db, USER, 'bank')).toBe(0);
    expect(ids()).toEqual(['a1', 'b1', 'u1', 'z1']);
  });
});
