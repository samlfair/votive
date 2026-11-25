import path from "node:path"
import pLimit from "p-limit"
import { pageSettingsFolder } from "./utils/index.js"
import createPluginAPI from "./pluginAPI.js"
import applyReadResult from "./applyReadResult.js"
import { settingsFolderFor } from "./router.js"
import { reportFailure } from "./attempt.js"
import { withAssetHelpers } from "./assetHelpers.js"
import { cacheDirectoryFor, isBytes, isStoredBytes } from "./bytes.js"

/** @import {VotiveConfig, FlatProcessors} from "./bundle.js" */
/** @import {Database} from "./createDatabase.js" */
/** @import {ReadSourceFilesResult} from "./readSources.js" */

/**
 * Runs every matching processor's `transformFile` hook over the targets
 * that need it: those read this pass, and every stale one. A transform
 * is an operation on the target, so it runs again whenever the target
 * goes stale - a page whose dependency changed, not only a page whose
 * file did - with its `api` and `settings` reads tracked, the target
 * the dependent. Matched on the target's extension, or on the extension
 * of the source that made it: a stub of its own source type
 * (`.previewimage`) has its transform run on its own targets only, not
 * on every `.png`. Processors that match one target all apply, in
 * order, each seeing the previous one's output.
 *
 * The hook receives the target as stored, with `buffer()` and `stream()`
 * over the bytes its read returned - or, for a transform chained after
 * another on the same target, the bytes that one returned this run -
 * and the standard context. Never its own last output: run again on a
 * stale target, a transform that made bytes from bytes starts from the
 * read's again, so it doesn't, say, resize its own resized copy. It may be async, and may return `data` (text or bytes)
 * and/or `metadata` to change the target: the result is merged, so
 * keys it doesn't name keep their values. `target.create`'s
 * selective-update logic decides whether anything actually changed.
 *
 * A transform on a processor with `format: "buffer"` is deferred, as
 * that processor's reads are: it runs in the deferred pass, not this
 * one, five at a time, and the follow-up build writes its target. The
 * target isn't written this pass, since its content isn't ready.
 * Transforms on any other processor run here, before the write.
 *
 * @param {ReadSourceFilesResult} files - the sources read this pass
 * @param {VotiveConfig} config
 * @param {Database} database
 * @param {FlatProcessors} processors
 * @returns {Promise<{ runTransforms: (() => Promise<void>) | null, deferred: Set<string> }>}
 *   the deferred transforms, if any, and the targets they are for, which
 *   this pass must not write
 */
async function transformTargets(files, config, database, processors) {
  const transformers = (processors ?? []).filter(({ processor }) => processor.transformFile)
  const cacheDirectory = cacheDirectoryFor(config)

  // A deferred transform ran on these since the last pass: they're stale
  // because of it, and are written now rather than transformed again.
  const transformed = new Set(database.target.takeTransformed())

  if (!transformers.length) return { runTransforms: null, deferred: new Set() }

  // Each target once: read this pass, stale, or both. A buffer source
  // whose read is still pending (its `readBuffer`) is left for the pass
  // after that read lands; transformed now, it would start from the
  // bytes it had before.
  const read = files
    .filter(file => file && file.targetFilePath && !file.readBuffer)
    .map(file => ({ path: database.target.get(file.targetFilePath)?.path, sourcePath: file.sourcePath }))
    .filter(entry => entry.path)
  const stale = database.target.getStale().map(target => ({ path: target.path, sourcePath: target.source }))
  const candidates = [...new Map([...read, ...stale].map(entry => [entry.path, entry])).values()]
    .filter(entry => !transformed.has(entry.path))

  const jobs = candidates
    .map(entry => {
      const target = database.target.get(entry.path)
      const sourceExtension = target?.source ? path.extname(String(target.source)) : undefined
      const matching = transformers.filter(({ processor }) => {
        const extensions = processor.extensions ?? []
        return extensions.includes(target?.extension) || (sourceExtension !== undefined && extensions.includes(sourceExtension))
      })
      return { ...entry, matching }
    })
    .filter(job => job.matching.length)

  /**
   * One processor's transform of one target, its result applied. The
   * target is read again for each, so a chained transform sees the one
   * before it. A transform that throws leaves the target as it was
   * (attempt.js).
   * @param {string | null} input - the bytes it starts from
   * @returns {Promise<{ ok: boolean, bytes: string | null, made: boolean }>}
   *   whether it ran without throwing, the bytes the next transform
   *   starts from, and whether it made them
   */
  const transformOne = async (job, processor, input) => {
    const target = database.target.get(job.path)
    if (!target) return { ok: false, bytes: input, made: false }
    const settings = database.setting.getByFolder(pageSettingsFolder(target.path), target.path)
    const api = createPluginAPI(database, target.path, processor)
    try {
      const result = await processor.transformFile(withAssetHelpers({ ...target, bytes: input }, cacheDirectory), { api, settings, config })
      if (!result) return { ok: true, bytes: input, made: false }
      applyReadResult(result, {
        database,
        targetPath: target.path,
        sourcePath: job.sourcePath ?? undefined,
        settingsFolder: settingsFolderFor(config, job.sourcePath ?? "", target.path),
        merge: true,
        cacheDirectory
      })
      // What the next transform in the chain starts from: these bytes if
      // this one returned some, else what this one was given.
      const made = isBytes(result.data) || isStoredBytes(result.data)
      return { ok: true, bytes: made ? database.target.get(target.path)?.bytes ?? input : input, made }
    } catch (error) {
      reportFailure(config, `transformFile for "${target.path}"`, error)
      return { ok: false, bytes: input, made: false }
    }
  }

  /**
   * Runs a job's transforms in order, the first given the read's bytes
   * and each the bytes the one before it returned, and says whether all
   * of them ran.
   * @param {string | null | undefined} readBytes - where the chain starts
   */
  const runJob = (job, matching, readBytes) => matching.reduce(async (previous, { processor }) => {
    const sofar = await previous
    const outcome = await transformOne(job, processor, sofar.bytes)
    return { ok: sofar.ok && outcome.ok, bytes: outcome.bytes, made: sofar.made || outcome.made }
  }, Promise.resolve({ ok: true, bytes: readBytes ?? null, made: false }))

  const isDeferred = ({ processor }) => processor.format === "buffer"

  // The foreground transforms, in order, each target's chain starting
  // from its read's bytes.
  const foreground = await jobs.reduce(async (previous, job) => {
    const done = await previous
    const readBytes = database.target.get(job.path)?.read_bytes
    return [...done, await runJob(job, job.matching.filter(entry => !isDeferred(entry)), readBytes)]
  }, Promise.resolve([]))

  // The deferred ones continue from the bytes a foreground transform
  // made, if one did; otherwise from the read's, taken when they run.
  const deferredJobs = jobs
    .map((job, index) => ({ ...job, matching: job.matching.filter(isDeferred), made: foreground[index].made ? foreground[index].bytes : undefined }))
    .filter(job => job.matching.length)
  const deferred = new Set(deferredJobs.map(job => job.path))

  if (!deferredJobs.length) return { runTransforms: null, deferred }

  // Outside the build, like runBuffers. A target whose transforms all
  // ran is recorded, so the follow-up build writes it; one that threw
  // stays stale and is tried again next pass.
  const runTransforms = async () => {
    const limit = pLimit(5)
    await Promise.all(deferredJobs.map(job => limit(async () => {
      const readBytes = job.made ?? database.target.get(job.path)?.read_bytes
      const { ok } = await runJob(job, job.matching, readBytes)
      if (ok) database.target.markTransformed(job.path)
    })))
  }

  return { runTransforms, deferred }
}

export default transformTargets
