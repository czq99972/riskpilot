/** 用法：bun run import:evidence /绝对路径/evidence.json；DB_PATH 可指定目标数据库。 */
import { readFileSync } from 'node:fs';
import { openDatabase, Store } from '../server/db';
import { seed } from '../server/seed';
import { importEvidence } from '../server/investigation/import';

const path = process.argv[2];
if (!path) {
  throw new Error('请提供证据JSON文件路径');
}
const input = JSON.parse(readFileSync(path, 'utf8'));
const db = openDatabase();
try {
  seed(db);
  console.log(JSON.stringify(importEvidence(new Store(db), input), null, 2));
} finally {
  db.close();
}
