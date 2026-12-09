// The SQLite driver: Node's own (node:sqlite) under Node, Bun's own
// (bun:sqlite) under Bun, so votive runs in either, with no native
// module to build. The rest of votive uses node:sqlite's interface;
// under Node this module hands out node:sqlite itself, and under Bun a
// thin layer that gives Bun's driver the few parts of that interface
// votive uses: prepare (run, get, all), exec, close, location, and
// backup.

const driver = typeof globalThis.Bun === "undefined"
  ? await import("./sqlite/node.js")
  : await import("./sqlite/bun.js")

/** @type {(path: string) => import("node:sqlite").DatabaseSync} */
export const openDatabase = driver.openDatabase

/** @type {(database: import("node:sqlite").DatabaseSync, path: string) => Promise<unknown>} */
export const backupDatabase = driver.backupDatabase
