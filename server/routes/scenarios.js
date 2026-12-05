const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { exportData, importData, planFingerprint } = require('../lib/data');

// List scenarios (includes snapshot so the client can compare without a round-trip).
router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM scenarios WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json(rows.map((r) => ({ ...r, snapshot: JSON.parse(r.snapshot) })));
});

function cleanDescription(value) {
  if (value == null) return null;
  const text = String(value).trim().slice(0, 2000);
  return text || null;
}

function saveCurrent(userId, name, description) {
  const snapshot = JSON.stringify(exportData(db, userId));
  const result = db.prepare('INSERT INTO scenarios (user_id, name, description, snapshot) VALUES (?, ?, ?, ?)')
    .run(userId, name, description, snapshot);
  const row = db.prepare('SELECT * FROM scenarios WHERE id = ?').get(result.lastInsertRowid);
  return { ...row, snapshot: JSON.parse(row.snapshot) };
}

// Save the current state as a named scenario.
router.post('/', (req, res) => {
  const { name } = req.body;
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  res.status(201).json(saveCurrent(req.user.id, String(name).trim().slice(0, 200), cleanDescription(req.body.description)));
});

// Rename a scenario or change what it says about itself. The snapshot never changes.
router.put('/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM scenarios WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const name = req.body.name !== undefined ? String(req.body.name).trim().slice(0, 200) : existing.name;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const description = req.body.description !== undefined ? cleanDescription(req.body.description) : existing.description;
  db.prepare('UPDATE scenarios SET name = ?, description = ? WHERE id = ? AND user_id = ?')
    .run(name, description, existing.id, req.user.id);
  const row = db.prepare('SELECT * FROM scenarios WHERE id = ?').get(existing.id);
  res.json({ ...row, snapshot: JSON.parse(row.snapshot) });
});

// Replace current data with a scenario's snapshot. Loading overwrites the whole
// plan, so the plan as it stood is saved first, unless a scenario already holds
// exactly that plan: loading back and forth must not pile up identical backups.
// Loading the scenario the plan already matches changes nothing.
router.post('/:id/restore', (req, res) => {
  const row = db.prepare('SELECT * FROM scenarios WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const userId = req.user.id;
  try {
    const result = db.transaction(() => {
      const current = planFingerprint(exportData(db, userId));
      const markLoaded = () => db.prepare("UPDATE scenarios SET loaded_at = datetime('now') WHERE id = ? AND user_id = ?").run(row.id, userId);
      if (planFingerprint(JSON.parse(row.snapshot)) === current) {
        markLoaded();
        return { ok: true, unchanged: true };
      }
      const saved = db.prepare('SELECT id, name, snapshot FROM scenarios WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(userId)
        .find((s) => planFingerprint(JSON.parse(s.snapshot)) === current);
      let backup;
      if (!saved) {
        const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
        backup = saveCurrent(userId, `Before loading “${row.name}”`.slice(0, 200), `Saved automatically ${stamp} UTC, just before “${row.name}” replaced the plan.`);
      }
      importData(db, JSON.parse(row.snapshot), userId);
      markLoaded();
      return backup ? { ok: true, backup } : { ok: true, saved_as: { id: saved.id, name: saved.name } };
    })();
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: 'Restore failed: ' + e.message });
  }
});

router.delete('/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM scenarios WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM scenarios WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.status(204).end();
});

module.exports = router;
