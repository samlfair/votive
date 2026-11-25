import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync, readFileSync, createReadStream } from "node:fs"
import path from "node:path"

/** @import {VotiveConfig} from "./bundle.js" */

/**
 * Bytes a read or a transform returned. A hook may return a Buffer (or
 * any Uint8Array) as `data`, for its own target or an owned one; the
 * bytes are kept on disk, never in the database or in memory between
 * stages, and the target records their hash in its `bytes` column.
 * `target.buffer()` at write reads them back (assetHelpers.js). They are
 * the only bytes a writeFile can get: a source file no hook returned is
 * never written, so a file that was never meant to be read - a
 * `passwords.xml` beside the pages - can't be published by accident.
 *
 * Content-addressed, so the same bytes are stored once whichever
 * target or pass produced them, and a read result replayed from the
 * buffer cache (readBuffers.js) points at bytes already here. Kept in
 * the buffer cache folder, beside the cached read results.
 */

/** The folder the buffer cache and stored bytes live in. @param {VotiveConfig} config */
function cacheDirectoryFor(config) {
  return config.cacheDirectory || path.join(config.sourceFolder, ".cache")
}

/** @param {unknown} value @returns {value is Uint8Array} */
function isBytes(value) {
  return value instanceof Uint8Array
}

/**
 * How stored bytes are named in a hook's result once they are on disk:
 * JSON-safe, so a cached read result carries it, where a Buffer would
 * come back from JSON as `{type: "Buffer", data: [...]}`.
 * @param {unknown} value
 * @returns {value is { $bytes: string }}
 */
function isStoredBytes(value) {
  return Boolean(value) && typeof value === "object" && typeof value.$bytes === "string" && Object.keys(value).length === 1
}

/** @param {string} cacheDirectory @param {string} hash */
function bytesPath(cacheDirectory, hash) {
  return path.join(cacheDirectory, "bytes", hash)
}

/**
 * Stores bytes, if they aren't already, and names them by their hash.
 * Synchronous, because it runs where a hook's result is applied, and
 * that is synchronous database work.
 * @param {string} cacheDirectory
 * @param {Uint8Array} bytes
 * @returns {string} the hash
 */
function storeBytes(cacheDirectory, bytes) {
  const hash = createHash("sha1").update(bytes).digest("hex")
  const file = bytesPath(cacheDirectory, hash)
  if (existsSync(file)) return hash
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  return hash
}

/** @param {unknown} data @param {string} cacheDirectory */
function storedData(data, cacheDirectory) {
  return isBytes(data) ? { $bytes: storeBytes(cacheDirectory, data) } : data
}

/**
 * A hook's result with every Buffer `data` - its own and each owned
 * target's - stored and replaced by `{ $bytes: hash }`. Anything else
 * is left as it is, so this is safe to run on a result twice.
 * @template {{ data?: unknown, targets?: Array<{ data?: unknown }> } | undefined} Result
 * @param {Result} result
 * @param {string} cacheDirectory
 * @returns {Result}
 */
function storeResultBytes(result, cacheDirectory) {
  if (!result || typeof result !== "object") return result
  const targets = Array.isArray(result.targets)
    ? result.targets.map(entry => entry && "data" in entry ? { ...entry, data: storedData(entry.data, cacheDirectory) } : entry)
    : result.targets
  return {
    ...result,
    ...("data" in result ? { data: storedData(result.data, cacheDirectory) } : {}),
    ...(targets !== undefined ? { targets } : {})
  }
}

/** @param {string} cacheDirectory @param {string} hash */
function readBytes(cacheDirectory, hash) {
  return readFileSync(bytesPath(cacheDirectory, hash))
}

/** @param {string} cacheDirectory @param {string} hash */
function streamBytes(cacheDirectory, hash) {
  return createReadStream(bytesPath(cacheDirectory, hash))
}

export { cacheDirectoryFor, isBytes, isStoredBytes, storeBytes, storeResultBytes, readBytes, streamBytes }
