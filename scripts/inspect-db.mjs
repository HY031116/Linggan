import initSqlJs from 'sql.js';
import fs from 'node:fs';

const dbPath = 'E:/HY/Linggan/data/linggan.db';
const SQL = await initSqlJs({
  locateFile: (f) => `E:/HY/Linggan/node_modules/sql.js/dist/${f}`,
});
const db = new SQL.Database(fs.readFileSync(dbPath));

const convId = 'conv_f92ce69b6ad24126';
console.log('=== conversation_skills of', convId, '===');
let r = db.exec(`SELECT skill_id FROM conversation_skills WHERE conversation_id='${convId}'`);
console.log(JSON.stringify(r, null, 1));

console.log('=== last 4 messages of conversation ===');
r = db.exec(
  `SELECT role, substr(content,1,120) AS head, created_at FROM messages WHERE conversation_id='${convId}' ORDER BY created_at DESC LIMIT 4`,
);
console.log(JSON.stringify(r, null, 1));

console.log('=== latest conversations ===');
r = db.exec(`SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 3`);
console.log(JSON.stringify(r, null, 1));
db.close();
