import { writeFile } from "node:fs/promises"
// @ts-ignore: Bun's own module, only loaded under Bun.
import { Database } from "bun:sqlite"

/**
 * Bun's driver behind the parts of node:sqlite votive uses. Two things
 * differ: Bun binds `{url}` to `:url` only in strict mode, which is
 * node:sqlite's default; and a `get()` that finds no row is null in Bun
 * and undefined in Node.
 * @param {string} path
 */
export function openDatabase(path) {
  const database = new Database(path, { strict: true })
  return {
    exec: (sql) => database.exec(sql),
    prepare(sql) {
      const statement = database.prepare(sql)
      return {
        run: (...values) => statement.run(...values),
        get: (...values) => statement.get(...values) ?? undefined,
        all: (...values) => statement.all(...values)
      }
    },
    close: () => database.close(),
    // node:sqlite's location() is null for an in-memory database.
    location: () => (path === ":memory:" ? null : database.filename),
    serialize: () => database.serialize()
  }
}

/**
 * node:sqlite's backup(), for an in-memory database (a test's): its
 * whole file, written at once.
 * @param {ReturnType<typeof openDatabase>} database
 * @param {string} path
 */
export function backupDatabase(database, path) {
  return writeFile(path, database.serialize())
}
