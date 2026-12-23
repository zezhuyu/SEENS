import Database from 'better-sqlite3';
import { createEvalStore } from '../src/eval-store.js';
import { evaluationReport } from '../src/eval-metrics.js';

const [path, id] = process.argv.slice(2);
if (!path || !id) {
  console.error('Usage: node scripts/eval-report.js <state.db copy> <session-id>');
  process.exit(1);
}
const db = new Database(path, {fileMustExist:true,readonly:true});
try {
  const store=createEvalStore(db);
  const session=store.get(id);
  if(!session) throw new Error('Session not found');
  console.log(JSON.stringify(evaluationReport(session,store.deliveries()),null,2));
} finally { db.close(); }
