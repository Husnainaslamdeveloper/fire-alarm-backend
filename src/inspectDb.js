// ============================================================================
// Smart Fire Alarm System — SQL Database & Table Inspector CLI
// Run: node backend/src/inspectDb.js
// ============================================================================

const path = require('node:path');
const { db, initDatabase } = require('./db');

initDatabase(false);

const dbFilePath = path.join(__dirname, '..', 'data', 'firealarm.sqlite');
console.log('============================================================================');
console.log('🗄️  SMART FIRE ALARM SYSTEM — SQL DATABASE & TABLES OVERVIEW');
console.log('============================================================================');
console.log('Database Name   : firealarm.sqlite');
console.log('Database Path   :', dbFilePath);
console.log('Schema DDL File :', path.join(__dirname, '..', 'sql', 'schema.sql'));
console.log('Seed Data File  :', path.join(__dirname, '..', 'sql', 'seed.sql'));
console.log('SQL Engine      : SQLite 3 (Node.js native node:sqlite)');
console.log('----------------------------------------------------------------------------');

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid ASC")
  .all();

console.log(`Total SQL Tables: ${tables.length}\n`);

for (const t of tables) {
  const cols = db.prepare(`PRAGMA table_info(${t.name})`).all();
  const count = db.prepare(`SELECT COUNT(*) AS cnt FROM ${t.name}`).get().cnt;
  const colSummary = cols
    .map((c) => `${c.name}:${c.type}${c.pk ? '[PK]' : ''}`)
    .join(', ');
  console.log(`• ${t.name.padEnd(22)} | Rows: ${String(count).padStart(2)} | Columns: ${colSummary}`);
}

const triggers = db
  .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='trigger'")
  .all();

console.log('\n----------------------------------------------------------------------------');
console.log(`SQL Immutability Triggers (${triggers.length}):`);
for (const tr of triggers) {
  console.log(`• ${tr.name} (on table "${tr.tbl_name}")`);
}
console.log('============================================================================');
