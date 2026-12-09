import { DatabaseSync, backup } from "node:sqlite"

/** @param {string} path */
export function openDatabase(path) {
  return new DatabaseSync(path)
}

/**
 * @param {DatabaseSync} database
 * @param {string} path
 */
export function backupDatabase(database, path) {
  return backup(database, path)
}
