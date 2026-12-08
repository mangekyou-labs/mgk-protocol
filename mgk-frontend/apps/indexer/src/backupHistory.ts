import { open, rm } from 'node:fs/promises';
import Database from 'better-sqlite3';

const source = process.env.DB_PATH;
const destination = process.argv[2];
if (!source || !destination) throw new Error('Set DB_PATH and pass a new SQLite backup file path');

const db = new Database(source, {readonly: true, fileMustExist: true});
try {
  const file = await open(destination, 'wx');
  await file.close();
  try {
    await db.backup(destination);
  } catch (error) {
    await rm(destination, {force: true});
    throw error;
  }
} finally {
  db.close();
}
