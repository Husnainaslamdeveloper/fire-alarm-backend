const { initDatabase } = require('./db');

initDatabase(true);
console.log('[SQL] Database reset to clean seed state.');
