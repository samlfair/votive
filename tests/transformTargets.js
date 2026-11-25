import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import bundler from "../lib/bundle.js"

/** @param {(sourceFolder: string) => Promise<void>} run */
async function withTempSourceFolder(run) {
  const sourceFolder = await mkdtemp(path.join(tmpdir(), "votive-transform-"))
  try {
    await run(sourceFolder)
  } finally {
    await rm(sourceFolder, { recursive: true, force: true })
  }
}

test("transformTargets: a transformFile processor's result persists to the target", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "content")

    const config = {
      sourceFolder,
      targetFolder: path.join(sourceFolder, "_out"),
      verbose: false,
      plugins: [{
        name: "test-plugin",
        processors: [{
          router: () => ({ dir: [], name: "page", ext: ".html" }),
          extensions: [".md", ".html"],
          format: "text",
          writeFile: () => ({ data: "" }),
          readFile: () => ({ data: "content", metadata: { tag: "p" } }),
          transformFile: (target) => ({ metadata: { ...target.metadata, transformed: "yes" } })
        }]
      }]
    }

    const site = await bundler(config)
    const first = await (await site.build()).deferred

    assert.deepEqual(site.database.target.get("page.html").metadata, {
      tag: "p",
      transformed: "yes"
    })
  })
})

test("transformTargets: multiple transformer processors chain, each seeing the previous one's output", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "content")

    const config = {
      sourceFolder,
      targetFolder: path.join(sourceFolder, "_out"),
      verbose: false,
      plugins: [{
        name: "test-plugin",
        processors: [
          {
            router: () => ({ dir: [], name: "page", ext: ".html" }),
            extensions: [".md", ".html"],
            format: "text",
            writeFile: () => ({ data: "" }),
            readFile: () => ({ data: "content", metadata: { steps: [] } }),
            transformFile: (target) => ({ metadata: { steps: [...target.metadata.steps, "first"] } })
          },
          {
            extensions: [".md", ".html"],
            format: "text",
            transformFile: (target) => ({ metadata: { steps: [...target.metadata.steps, "second"] } })
          }
        ]
      }]
    }

    const site = await bundler(config)
    const first = await (await site.build()).deferred

    assert.deepEqual(site.database.target.get("page.html").metadata.steps, ["first", "second"])
  })
})

test("transformTargets: a transformFile hook can still queue urls alongside transforming the target", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "content")

    const config = {
      sourceFolder,
      targetFolder: path.join(sourceFolder, "_out"),
      verbose: false,
      plugins: [{
        name: "test-plugin",
        processors: [{
          router: () => ({ dir: [], name: "page", ext: ".html" }),
          extensions: [".md", ".html"],
          format: "text",
          writeFile: () => ({ data: "" }),
          readFile: () => ({ data: "content", metadata: { scanned: "no" } }),
          transformFile: () => ({
            metadata: { scanned: "yes" },
            urls: [{ url: "https://example.com", target: "page.html" }]
          })
        }]
      }]
    }

    const site = await bundler(config)
    const first = await (await site.build()).deferred

    assert.deepEqual(site.database.target.get("page.html").metadata, { scanned: "yes" })
  })
})

test("transformTargets: a partial result is merged - keys not returned keep their value and their declared type", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "content")

    const config = {
      sourceFolder,
      targetFolder: path.join(sourceFolder, "_out"),
      verbose: false,
      plugins: [{
        name: "test-plugin",
        processors: [{
          router: () => ({ dir: [], name: "page", ext: ".html" }),
          extensions: [".md", ".html"],
          format: "text",
          writeFile: () => ({ data: "" }),
          readFile: () => ({ data: "content", metadata: { tag: "p", date: { $type: "date", $value: "2026-01-01" } } }),
          transformFile: () => ({ metadata: { transformed: "yes" } })
        }]
      }]
    }

    const site = await bundler(config)
    await (await site.build()).deferred

    const target = site.database.target.get("page.html")
    assert.deepEqual(target.metadata, { tag: "p", date: "2026-01-01", transformed: "yes" })
    assert.equal(target.types.date, "date")
    await site.close()
  })
})

/** A site of `.md` pages, routed to `.html`, each page's text its data; plus whatever processors a test adds. */
function pagesConfig(sourceFolder, extra = []) {
  return {
    sourceFolder,
    targetFolder: path.join(sourceFolder, "_out"),
    cacheDirectory: path.join(sourceFolder, "_cache"),
    databasePath: ":memory:",
    logging: "silent",
    plugins: [{
      name: "pages",
      processors: [{
        router: ({ dir, name }) => ({ dir, name, ext: ".html" }),
        extensions: [".md", ".html"],
        format: "text",
        readFile: (source) => ({ data: source.text, metadata: { title: source.text.trim() } }),
        // From metadata, not `data`: after the first write a target's
        // data is what its writeFile produced.
        writeFile: (target) => ({ data: `${target.metadata.title}|${target.metadata.label ?? ""}` })
      }, ...extra]
    }]
  }
}

test("transformTargets: a transform may be async, and the write sees its result", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "Hello")
    const site = await bundler(pagesConfig(sourceFolder, [{
      extensions: [".html"],
      format: "text",
      transformFile: async (target) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        return { metadata: { label: `async ${target.metadata.title}` } }
      }
    }]))
    await (await site.build()).deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "page.html"), "utf-8"), "Hello|async Hello")
    await site.close()
  })
})

test("transformTargets: a transform runs again when its target goes stale, not only when its file is read", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "Page")
    await writeFile(path.join(sourceFolder, "other.md"), "First")
    const runs = []
    const site = await bundler(pagesConfig(sourceFolder, [{
      extensions: [".html"],
      format: "text",
      transformFile: (target, { api }) => {
        if (target.path !== "page.html") return undefined
        runs.push(target.path)
        return { metadata: { label: `beside ${api.target("other.html").metadata.title}` } }
      }
    }]))
    await (await site.build()).deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "page.html"), "utf-8"), "Page|beside First")

    // Only other.md changes. page.html read its title through the
    // tracked api, so it goes stale, and its transform runs again.
    await writeFile(path.join(sourceFolder, "other.md"), "Second")
    await (await site.build({ changed: ["other.md"] })).deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "page.html"), "utf-8"), "Page|beside Second")
    assert.equal(runs.length, 2)

    // Nothing changed: nothing stale, no transform.
    await (await site.build({ changed: [] })).deferred
    assert.equal(runs.length, 2)
    await site.close()
  })
})

test("transformTargets: a transform's result leaves the source's settings alone unless it returns some", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "page.md"), "Page")
    const site = await bundler({
      ...pagesConfig(sourceFolder),
      plugins: [{
        name: "pages",
        processors: [{
          router: ({ dir, name }) => ({ dir, name, ext: ".html" }),
          extensions: [".md", ".html"],
          format: "text",
          readFile: (source) => ({ data: source.text, settings: { theme: "dark" } }),
          transformFile: () => ({ metadata: { label: "transformed" } }),
          writeFile: (target) => ({ data: target.data })
        }]
      }]
    })
    await (await site.build()).deferred
    assert.deepEqual(site.database.setting.getByFolder("").theme, [["dark"]])
    await site.close()
  })
})

/** A `.pic` file read for its bytes, and a deferred transform that makes the published bytes from them. */
function pictureConfig(sourceFolder, calls) {
  return pagesConfig(sourceFolder, [{
    router: ({ dir, name, ext }) => ({ dir, name, ext }),
    extensions: [".pic"],
    format: "buffer",
    readFile: (source) => ({ data: source.buffer(), metadata: { kind: "picture" } }),
    transformFile: (target, { api }) => {
      calls.push(target.path)
      const caption = api.target("caption.html")?.metadata.title ?? "none"
      return { data: Buffer.from(`${target.buffer().toString().trim()} captioned ${caption}`), metadata: { rendered: true } }
    },
    writeFile: (target) => ({ data: target.buffer() })
  }])
}

test("transformTargets: a format: buffer transform is deferred, and its bytes are what is written", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "photo.pic"), "pixels")
    await writeFile(path.join(sourceFolder, "caption.md"), "Sunset")
    const calls = []
    const site = await bundler(pictureConfig(sourceFolder, calls))
    const { deferred } = await site.build()

    // The read is deferred, so is the transform: nothing has run yet.
    assert.equal(calls.length, 0)
    await deferred

    // One `deferred`: the read, then the transform its follow-up build
    // found, then the write.
    assert.equal(calls.length, 1)
    assert.equal(await readFile(path.join(sourceFolder, "_out", "photo.pic"), "utf-8"), "pixels captioned Sunset")
    assert.equal(site.database.target.get("photo.pic").metadata.rendered, true)
    await site.close()
  })
})

test("transformTargets: a deferred transform runs again when what it read changes, and settles", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "photo.pic"), "pixels")
    await writeFile(path.join(sourceFolder, "caption.md"), "Sunset")
    const calls = []
    const site = await bundler(pictureConfig(sourceFolder, calls))
    await (await site.build()).deferred
    assert.equal(calls.length, 1)

    // The page's own write isn't held up: caption.html is written in the
    // foreground pass, the picture after, in the deferred one (which is
    // already under way when build() returns, so its file can't be
    // checked in between).
    await writeFile(path.join(sourceFolder, "caption.md"), "Dawn")
    const { deferred } = await site.build({ changed: ["caption.md"] })
    assert.equal(await readFile(path.join(sourceFolder, "_out", "caption.html"), "utf-8"), "Dawn|")
    await deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "photo.pic"), "utf-8"), "pixels captioned Dawn")
    assert.equal(calls.length, 2)

    // Settled: another build transforms nothing.
    await (await site.build({ changed: [] })).deferred
    assert.equal(calls.length, 2)
    await site.close()
  })
})

test("transformTargets: a deferred transform can make bytes its read never had, and a buffer edit transforms from the new bytes", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "title.card"), "Hello")
    await writeFile(path.join(sourceFolder, "photo.pic"), "pixels")
    await writeFile(path.join(sourceFolder, "caption.md"), "Sunset")
    const calls = []
    const config = pictureConfig(sourceFolder, calls)
    config.plugins[0].processors.push({
      router: ({ dir, name }) => ({ dir, name, ext: ".png" }),
      extensions: [".card", ".png"],
      format: "buffer",
      // Like a preview image: the read says what the target is, and the
      // transform makes every byte of it.
      readFile: (source) => ({ metadata: { title: source.buffer().toString() } }),
      transformFile: (target) => ({ data: Buffer.from(`card for ${target.metadata.title}`) }),
      writeFile: (target) => ({ data: target.buffer() })
    })
    const site = await bundler(config)
    await (await site.build()).deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "title.png"), "utf-8"), "card for Hello")

    // The picture's file changes: its transform waits for the new read,
    // and runs once, from the new bytes.
    await writeFile(path.join(sourceFolder, "photo.pic"), "new pixels")
    await (await site.build({ changed: ["photo.pic"] })).deferred
    assert.equal(await readFile(path.join(sourceFolder, "_out", "photo.pic"), "utf-8"), "new pixels captioned Sunset")
    assert.equal(calls.length, 2)
    await site.close()
  })
})

test("transformTargets: a transform is matched on the source's extension too, so a stub type's transform runs on its own targets only", async () => {
  await withTempSourceFolder(async (sourceFolder) => {
    await writeFile(path.join(sourceFolder, "plain.pic"), "pixels")
    await writeFile(path.join(sourceFolder, "title.card"), "Hello")
    const seen = []
    const config = pagesConfig(sourceFolder, [{
      router: ({ dir, name, ext }) => ({ dir, name, ext }),
      extensions: [".pic"],
      format: "buffer",
      readFile: (source) => ({ data: source.buffer() }),
      writeFile: (target) => ({ data: target.buffer() })
    }, {
      // Its targets are .pic, like plain.pic's; its transform names only
      // its own source type.
      router: ({ dir, name }) => ({ dir, name, ext: ".pic" }),
      extensions: [".card"],
      format: "buffer",
      readFile: (source) => ({ metadata: { title: source.buffer().toString() } }),
      transformFile: (target) => {
        seen.push(target.path)
        return { data: Buffer.from(`card for ${target.metadata.title}`) }
      }
    }])
    const site = await bundler(config)
    await (await site.build()).deferred
    assert.deepEqual(seen, ["title.pic"])
    assert.equal(await readFile(path.join(sourceFolder, "_out", "title.pic"), "utf-8"), "card for Hello")
    assert.equal(await readFile(path.join(sourceFolder, "_out", "plain.pic"), "utf-8"), "pixels")
    await site.close()
  })
})
