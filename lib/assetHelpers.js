import fs from "node:fs"
import path from "node:path"
import { readBytes, streamBytes } from "./bytes.js"

/** @import {TargetOutput} from "./createDatabase.js" */
/** @import {SourceInput} from "./bundle.js" */

/**
 * Every path votive stores or hands to a plugin is relative to
 * `sourceFolder`. This module is the one place that resolves a source's
 * path back to a real filesystem path, for a read hook, and it does it
 * lazily, at the moment bytes are actually read - so a plugin never
 * touches `node:fs` and an absolute path never reaches the database or
 * the cache.
 *
 * @param {string} sourceFolder
 * @param {string | null} relativePath
 */
function readers(sourceFolder, relativePath) {
  const resolve = () => path.resolve(sourceFolder, relativePath)
  return {
    buffer: () => fs.readFileSync(resolve()),
    stream: () => fs.createReadStream(resolve())
  }
}

/**
 * Wraps a target with lazy `buffer()`/`stream()` reads of the bytes a
 * read or a transform returned for it (bytes.js), so a writeFile that
 * publishes them is one line:
 *
 *   readFile: (source) => ({ data: source.buffer() }),
 *   writeFile: (target) => ({ data: target.buffer() })
 *
 * Never the source file. A file is written only when a hook read it
 * and returned it: a source no plugin returned can't reach the output,
 * so a file that was never meant to be read - a `passwords.xml` beside
 * the pages - can't be published by a writeFile that assumed it could.
 * A target with no bytes throws, naming it.
 *
 * @param {TargetOutput} target
 * @param {string} cacheDirectory - where stored bytes are kept
 * @returns {TargetOutput & { buffer: () => Buffer, stream: () => import("node:fs").ReadStream }}
 */
function withAssetHelpers(target, cacheDirectory) {
  const hash = () => {
    if (target.bytes) return target.bytes
    throw new Error(`"${target.path}" has no bytes: no readFile or transformFile returned any for it. Return them as \`data\` (a Buffer) from the hook that reads or makes it.`)
  }
  return {
    ...target,
    buffer: () => readBytes(cacheDirectory, hash()),
    stream: () => streamBytes(cacheDirectory, hash())
  }
}

/**
 * Builds the `source` a `readFile` hook receives - the read-side mirror
 * of withAssetHelpers. `path` and `target` are both project-relative, so
 * a plugin can answer routing-shaped questions ("is this the root
 * settings file", "which folder is this in") directly, and `buffer()`
 * covers the case where it wants the raw bytes instead.
 *
 * @param {{path: string, target: string, text?: string}} source
 * @param {string} sourceFolder
 * @returns {SourceInput}
 */
function withSourceHelpers(source, sourceFolder) {
  return { ...source, ...readers(sourceFolder, source.path) }
}

export default withAssetHelpers
export { withAssetHelpers, withSourceHelpers }
