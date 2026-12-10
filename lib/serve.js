import http from 'node:http';
import os from "node:os"
import path from "node:path"
import { stat, writeFile, readFile, mkdir } from "node:fs/promises"
import WebSocket from "faye-websocket"
import chokidar from 'chokidar';
import { styleText } from "node:util"
import fs from "fs"
import mimeTypes from "./mime.js"
import bundler from "./bundle.js"
import cleanupDatabase from "./cleanupDatabase.js"
import { isIgnoredPath } from "./readSources.js"
import { resolveProjectFolder } from "./utils/resolveProjectFolder.js"
import { pageSettingsFolder } from "./utils/index.js"
import { pipeline } from 'node:stream/promises'
import { Writable } from 'node:stream'

/** @import {VotiveConfig, CommandHandler, HandlePreviewRequest, HandlePreviewError} from "./bundle.js" */

function parseURL(url) {
  try {
    return new URL(url)
  } catch (e) {
    try {
      // An http base, not a non-special one such as `thismessage:/`:
      // Bun drops the dot from `/.well-known` against one of those.
      return new URL(url, "http://localhost")
    } catch (e) {
      null
    }
  }
}

async function checkFile(filePath) {
  try {
    return await stat(filePath)
  } catch (e) {
    return false
  }
}

function route(url) {
  const urlInfo = parseURL(url)
  const pathInfo = path.parse(urlInfo.pathname.slice(1))

  delete pathInfo.base

  if (!pathInfo.ext) pathInfo.ext = ".html"
  if (!pathInfo.name) pathInfo.name = "index"

  return pathInfo
}

/**
 * Finds the processor (if any) that both claims `extension` and declares
 * `hook` - multiple processors can share an extension for unrelated
 * build-time reasons, so matching on extension alone isn't enough.
 * @param {VotiveConfig} config
 * @param {string} extension
 * @param {"handlePreviewRequest" | "handlePreviewError"} hook
 */
function findProcessor(config, extension, hook) {
  return config.plugins
    ?.flatMap(plugin => plugin.processors || [])
    .find(processor => processor.extensions?.includes(extension) && processor[hook])
}


/**
 * Finds a registered command by name across every plugin - same
 * flattening findProcessor does for processors, one level up (commands
 * aren't extension-scoped).
 * @param {VotiveConfig} config
 * @param {string} name
 * @returns {CommandHandler | undefined}
 */
function findCommand(config, name) {
  return config.plugins
    ?.flatMap(plugin => plugin.commands ? Object.entries(plugin.commands) : [])
    .find(([commandName]) => commandName === name)
    ?.[1]
}

/**
 * Runs a registered command directly - no server, no WS, no browser
 * required. This is the whole point of commands being "just a function
 * a plugin registered": a CLI entry point can call this directly for a
 * one-shot/CI use (e.g. an automated deploy), reusing the exact same
 * handler a live "Publish" button in a GUI would trigger over WS (see
 * handleCommand below) - two invocation paths, one implementation.
 * @param {VotiveConfig} config
 * @param {string} name
 * @param {any} payload
 * @param {(message: object) => void} [notify]
 */
async function runCommand(config, name, payload, notify = () => {}) {
  const handler = findCommand(config, name)
  if (!handler) throw new Error(`No command registered: "${name}"`)
  return handler(payload, { config, notify })
}

/**
 * Background work the server doesn't wait for - a build's `deferred`
 * promise, the startup sweep. Its rejection is logged rather than left
 * unhandled; it must never reach the request path.
 * @param {Promise<unknown>} work
 * @param {VotiveConfig} config
 */
function runDeferred(work, config) {
  work.catch(e => {
    if (config.logging !== "silent") console.error(e)
  })
}

/** @returns {string[]} every non-internal IPv4 address this machine has */
function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(address => address && address.family === "IPv4" && !address.internal)
    .map(address => address.address)
}

/**
 * The hostname in a Host header or an Origin, or undefined when it does
 * not parse (an `Origin: null` from a sandboxed frame or a file).
 * @param {string | undefined} value - a host (`localhost:8000`) or an origin
 */
function hostnameOf(value) {
  if (!value) return
  // Parsed on its own, never against a base: a value that isn't a host
  // is no hostname, not this machine's.
  const url = URL.parse(value.includes("://") ? value : `http://${value}`)
  return url?.hostname || undefined
}

/**
 * A name that always means this machine: `localhost` and its
 * subdomains, which browsers resolve to loopback by rule, and the
 * loopback addresses.
 * @param {string | undefined} hostname
 */
function isLoopbackHostname(hostname) {
  if (!hostname) return false
  return hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "[::1]"
    || /^127(\.\d{1,3}){3}$/.test(hostname)
}

/**
 * Whether a browser request may change something: the write endpoint
 * and the live-reload socket, which runs commands and streams every
 * page. A browser sends Origin on both, so no Origin is a client that
 * isn't a web page (curl, a test, a proxy's own fetch), which is no
 * cross-site risk. With one, it must be the server itself, or any
 * loopback origin - vowel-desktop's proxy serves from another port.
 * @param {import("node:http").IncomingMessage} req
 */
function isTrustedOrigin(req) {
  const { origin, host } = req.headers
  if (origin === undefined) return true
  const originURL = parseURL(origin)
  if (originURL?.host === host) return true
  return isLoopbackHostname(hostnameOf(origin))
}

/**
 * Why a request is refused, or undefined to serve it. Any website open
 * in the author's browser can send requests to this port, and a page
 * can't be stopped from sending them; it can only be refused here.
 *
 * - The Host must be a loopback name while the server is loopback-only,
 *   which closes DNS rebinding: an attacker's hostname re-pointed at
 *   127.0.0.1 is same-origin with this server but arrives with its own
 *   Host. A network-facing server is meant to be read by any name.
 * - A cross-site request that isn't a navigation is refused: the
 *   security guide's resource isolation policy. A link from elsewhere
 *   still opens the preview.
 * - A POST needs a trusted Origin and a JSON body. JSON makes a
 *   cross-site POST need a preflight, which this server never answers;
 *   `text/plain` would not.
 * @param {import("node:http").IncomingMessage} req
 * @param {boolean} isNetworkFacing
 * @returns {{ status: number, error: string } | undefined}
 */
function refusal(req, isNetworkFacing) {
  if (!isNetworkFacing && !isLoopbackHostname(hostnameOf(req.headers.host))) {
    return { status: 403, error: "this server answers only to localhost" }
  }
  const crossSite = req.headers["sec-fetch-site"] === "cross-site"
  if (crossSite && req.headers["sec-fetch-mode"] !== "navigate") {
    return { status: 403, error: "cross-site requests are refused" }
  }
  if (req.method !== "POST") return
  if (!isTrustedOrigin(req)) return { status: 403, error: "cross-origin writes are refused" }
  const contentType = req.headers["content-type"] ?? ""
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    return { status: 415, error: "the write endpoint takes application/json" }
  }
}

/**
 * Serves an already-existing file with `status`, running its extension's
 * handlePreviewRequest(body, { target, settings, config }) if one is
 * registered. Shared by the normal-response
 * and 404-fallback paths so they can't drift from each other - a
 * fallback page (e.g. 404.html) goes through the exact same handling a
 * normal page would, live-reload script injection included.
 * @param {import("node:http").ServerResponse} res
 * @param {string} filePath
 * @param {string} extension
 * @param {import("node:fs").Stats} stats
 * @param {number} status
 * @param {VotiveConfig} config
 */
async function respondWithFile(res, filePath, extension, stats, status, config, database) {
  // No extension is text, not bytes: an extension-less file on a website
  // (a well-known file, a bare `robots`) is something to read, and
  // octet-stream forces a download.
  const contentType = mimeTypes[extension.toLowerCase()] || (extension ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  res.writeHead(status, { 'Content-Type': contentType, "cache-control": "no-store" })

  if (stats.size < 1024 * 1024) {
    const file = await readFile(filePath)
    const processor = findProcessor(config, extension, "handlePreviewRequest")
    if (!processor) return res.end(file)

    // The hook gets the target behind the file and the settings its
    // folder sees, untracked - a preview is not a build. That is how an
    // in-page editor learns the page's source path and text without a
    // second endpoint: the plugin puts what it needs into the page.
    const targetPath = path.relative(config.targetFolder, filePath)
    const target = database?.target.get(targetPath)
    const settings = database && target ? database.setting.getByFolder(pageSettingsFolder(target.path)) : undefined
    res.end(processor.handlePreviewRequest(file, { target, settings, config }))
  } else {
    fs.createReadStream(filePath).pipe(res)
  }
}

/**
 * @param {import("node:http").IncomingMessage} req
 */
async function readJSONBody(req) {
  const chunks = []
  await pipeline(req, new Writable({
    write(chunk, _, cb) {
      chunks.push(chunk)
      cb()
    }
  }))
  return JSON.parse(Buffer.concat(chunks).toString())
}

/**
 * Resolves `filePath` against `sourceFolder`, rejecting anything that
 * would escape it - a leading `../`, a `../` buried in the middle, or an
 * absolute path (which `path.resolve` would otherwise happily let
 * override the base entirely).
 * @param {string} sourceFolder
 * @param {string} filePath
 * @returns {string | null}
 */
function resolveSourcePath(sourceFolder, filePath) {
  const root = path.resolve(sourceFolder)
  const resolved = path.resolve(root, filePath)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null
  return resolved
}

/**
 * Generic write endpoint for plugin clients: `{ type: "file" | "folder",
 * filePath: string, data?: string }`. Writes go straight to disk - votive's
 * own sourceFolder watcher (see the chokidar.watch(sourceFolder, ...)
 * below) picks up the result the same way it picks up any other edit, so
 * there's no separate rebuild trigger to call here.
 *
 * Only ever reachable when the server is loopback-only - see
 * isNetworkFacing in startServer(). Writing arbitrary files under
 * sourceFolder with zero auth is fine when the only thing that can reach
 * this port is something already running on the same machine - and a
 * browser is, so every website open in it is refused by refusal()
 * before this runs (tasks/dev-server-cross-site-requests.md); it stops
 * being fine the moment the server is reachable from the LAN. Rather than
 * add real auth, the two capabilities are just mutually exclusive for now
 * (tasks/local-network-serving.md) - network access disables this
 * endpoint entirely instead of leaving it exposed.
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {VotiveConfig} config
 */
async function handleWrite(req, res, config) {
  function fail(status, error) {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error }))
  }

  let payload
  try {
    payload = await readJSONBody(req)
  } catch (e) {
    return fail(400, "invalid JSON body")
  }

  const { type, filePath, data } = payload || {}

  if (type !== "file" && type !== "folder") return fail(400, 'type must be "file" or "folder"')
  if (typeof filePath !== "string" || !filePath) return fail(400, "filePath is required")

  const resolved = resolveSourcePath(config.sourceFolder, filePath)
  if (!resolved) return fail(403, "filePath must stay within sourceFolder")

  try {
    if (type === "folder") {
      await mkdir(resolved, { recursive: true })
    } else {
      await mkdir(path.dirname(resolved), { recursive: true })
      await writeFile(resolved, data ?? "", { encoding: "utf-8" })
    }
  } catch (e) {
    console.error(e)
    return fail(500, "write failed")
  }

  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ path: path.relative(config.sourceFolder, resolved) }))
}

/**
 * Dispatches one `{ action: "command", id, command, payload }` WS message:
 * runs the named command (see runCommand) and streams the result back
 * over the same socket, `id` threaded through every frame so a client
 * with more than one command in flight (or just several clicks) can tell
 * which response belongs to which request.
 *
 * Same caution as handleWrite, arguably more: a command can do anything
 * a plugin author wired it to do, including something as consequential
 * as a production deploy - disabled while network-facing for the exact
 * same reason (tasks/local-network-serving.md, tasks/deploy-hook.md).
 *
 * No concurrency handling here on purpose - if the same command (or two
 * different ones) can't safely run at once, that's the command's own
 * problem to guard against, not something votive assumes on a
 * plugin author's behalf.
 * @param {import("faye-websocket").WebSocket} ws
 * @param {{ id: any, command: string, payload: any }} envelope
 * @param {VotiveConfig} config
 * @param {boolean} isNetworkFacing
 */
async function handleCommand(ws, envelope, config, isNetworkFacing) {
  const { id, command, payload } = envelope

  function send(frame) {
    ws.send(JSON.stringify({ id, ...frame }))
  }

  if (isNetworkFacing) {
    send({ status: "error", message: "commands are disabled while serving on the network" })
    return
  }

  try {
    const data = await runCommand(config, command, payload, send)
    send({ status: "ok", data })
  } catch (e) {
    send({ status: "error", message: e?.message || String(e) })
  }
}




/**
 * Tries `port`, and if it's already in use, retries on `port + 1` -
 * repeating until a free port is found. `onListening` runs once, with
 * whichever port actually ended up bound.
 * @param {import("node:http").Server} server
 * @param {number} port
 * @param {string} host
 * @param {(port: number) => void} onListening
 */
function listenOnAvailablePort(server, port, host, onListening) {
  const handleError = (err) => {
    if (err.code !== 'EADDRINUSE') throw err
    server.removeListener('listening', handleListening)
    listenOnAvailablePort(server, port + 1, host, onListening)
  }

  const handleListening = () => {
    server.removeListener('error', handleError)
    onListening(port)
  }

  server.once('error', handleError)
  server.once('listening', handleListening)

  server.listen(port, host)
}

/**
 * `host`: which interface to bind - defaults to loopback-only
 * ("127.0.0.1"). Passing anything else (most commonly "0.0.0.0", all
 * interfaces) opts into serving the LAN, and disables the write endpoint
 * for as long as the server runs - see handleWrite's doc comment and
 * isNetworkFacing below.
 * @param {VotiveConfig & { handlePreviewRequest: HandlePreviewRequest, host?: string }} config
 */
async function startServer(rawConfig) {

  // Resolved here, not left to bundle() to reject - the server is the
  // outermost edge for anyone using it directly (bypassing vowel's own
  // createConfig, which already resolves), so a plain relative/~-prefixed
  // sourceFolder (the natural thing to type running a dev server from
  // inside your project directory) still works. See
  // tasks/desktop-app-architecture.md.
  const config = { ...rawConfig, sourceFolder: resolveProjectFolder(rawConfig.sourceFolder) }

  const host = config.host || "127.0.0.1"
  const isNetworkFacing = host !== "127.0.0.1" && host !== "localhost"

  // The server maps its own `logging` levels onto votive's logger rather
  // than the two having separate notions of verbosity.
  const site = await bundler({
    ...config,
    verbose: config.logging === "verbose",
    log: (level, message) => {
      if (config.logging === "silent") return
      if (level === "info" && config.logging !== "verbose") return
      console.info(`${styleText("dim", "build:")} ${styleText("magenta", message)}`)
    }
  })

  // Not awaiting `deferred`: the server wants the site listening
  // immediately, with buffers and fetches finishing in the background
  // (see the note on the watcher below). Its rejection is logged rather
  // than left unhandled.
  runDeferred((await site.build()).deferred, config)
  const cache = site.database

  // A full stat() pass over every target and a readdir of the output
  // folder - unlike runBuffers()/runFetches(), its cost doesn't shrink
  // to ~0 when nothing changed, so it runs once at startup rather than
  // on every edit. After the first build, so rows-against-disk sees the
  // output that build just wrote and disk-against-rows removes only
  // what nothing claims any more. Measured (tasks/re-enable-cleanup-
  // sweep.md): ~1.5ms for a 43-target site, so it runs inline here; it
  // is synchronous, and there is no critical path it could be off.
  runDeferred(Promise.resolve().then(() => cleanupDatabase(config, cache)), config)

  const { sourceFolder, targetFolder } = config
  const server = http.createServer(async (req, res) => {
    const refused = refusal(req, isNetworkFacing)
    if (refused) {
      res.writeHead(refused.status, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: refused.error }))
      return
    }

    if (req.method === 'POST') {
      if (isNetworkFacing) {
        res.writeHead(403, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "the write endpoint is disabled while serving on the network" }))
        return
      }
      return handleWrite(req, res, config)
    }

    // One url per page: `/about` is canonical and `/about/` redirects
    // to it, permanently, the way a static host (Cloudflare Pages,
    // Netlify) canonicalizes a trailing slash. Serving both would be
    // duplicate content; a 404 for one would be a guess many people
    // make. The root is its own canonical form.
    // A url no base makes sense of (`//`) is the client's mistake, and
    // destructuring it took the whole server down.
    const requested = parseURL(req.url)
    if (!requested) {
      res.writeHead(400)
      res.end()
      return
    }
    const { pathname, search } = requested
    if (pathname.length > 1 && pathname.endsWith("/")) {
      res.writeHead(301, { Location: pathname.replace(/\/+$/, "") + (search ?? "") })
      res.end()
      return
    }

    // A url with no extension is a page (`/about` -> about.html) unless
    // a file exists at exactly that path - `/.well-known/atproto-did`,
    // `/robots` - in which case it is that file, served as text. That is
    // what a static host does, and what a well-known file needs.
    const exactPath = path.join(targetFolder, pathname.slice(1))
    const exactStats = !path.extname(exactPath) && await checkFile(exactPath)
    if (exactStats && exactStats.isFile()) return respondWithFile(res, exactPath, "", exactStats, 200, config, cache)

    const pathInfo = route(req.url)

    const filePath = path.join(targetFolder, path.format(pathInfo))
    const stats = await checkFile(filePath)

    if (stats) return respondWithFile(res, filePath, pathInfo.ext, stats, 200, config, cache)

    const errorProcessor = findProcessor(config, pathInfo.ext, "handlePreviewError")
    const fallbackPath = errorProcessor?.handlePreviewError(pathInfo)
    const fallbackFilePath = fallbackPath && path.join(targetFolder, fallbackPath)
    const fallbackStats = fallbackFilePath && await checkFile(fallbackFilePath)

    if (fallbackStats) return respondWithFile(res, fallbackFilePath, path.extname(fallbackPath), fallbackStats, 404, config, cache)

    res.writeHead(404)
    res.end()
  });

  // Awaited (not fire-and-forget) so a caller embedding the server - a desktop
  // app pointing a native window at this server, an iOS host, anything
  // that isn't a human reading stdout - can learn which port actually
  // got bound. listenOnAvailablePort can walk past `port` if it's taken,
  // so a caller can't just assume 8000; see tasks/desktop-app-architecture.md.
  const port = await new Promise(resolve => {
    listenOnAvailablePort(server, 8000, host, (boundPort) => {
      if (config.logging !== "silent") {
        console.info(`${styleText("dim", "preview:")} ${styleText("cyan", `running on http://localhost:${boundPort}`)}`)
        if (isNetworkFacing) {
          for (const address of lanAddresses()) {
            console.info(`${styleText("dim", "preview:")} ${styleText("cyan", `also on http://${address}:${boundPort}`)}`)
          }
          console.info(`${styleText("dim", "preview:")} ${styleText("yellow", "write endpoint disabled while serving on the network")}`)
        }
      }
      resolve(boundPort)
    })
  });

  // Every open preview, one socket each. A single shared socket served
  // only the newest tab, and any tab's close emptied it, so a reload whose
  // old socket closed after the new one opened left every tab without
  // frames.
  const sockets = new Set()

  server.on('upgrade', (req, socket, body) => {
    // WebSockets are outside CORS: without this, any website could open
    // one, run a command (a deploy) and read every page as it is built.
    const refused = refusal(req, isNetworkFacing) ?? (isTrustedOrigin(req) ? undefined : { status: 403 })
    if (refused) {
      socket.end(`HTTP/1.1 ${refused.status} ${http.STATUS_CODES[refused.status]}\r\nConnection: close\r\n\r\n`)
      return
    }

    const ws = new WebSocket(req, socket, body)

    if (WebSocket.isWebSocket(req)) {
      sockets.add(ws)
      ws.on('message', (e) => {
        let envelope
        try {
          envelope = JSON.parse(e.data)
        } catch (err) {
          envelope = null
        }

        if (envelope && envelope.action === "command") {
          handleCommand(ws, envelope, config, isNetworkFacing)
          return
        }

        if (e.data === "opened") {
          if (config.logging === "verbose") console.info(`${styleText("dim", "preview: ")} ${styleText("cyan", "connection opened")}`)
        } else {
          ws.send("Message received")
        }
      })

      ws.on('close', (e) => {
        if (config.logging === "verbose") console.info(`${styleText("dim", "preview: ")} ${styleText("cyan", "connection closed")}`)
        sockets.delete(ws)
      })
    }
  })

  // ignoreInitial on both: the startup build has already read every
  // source and written every target, so chokidar's `add` for each
  // existing file would only queue a pointless incremental build per
  // file - and those are the events that used to arrive after close().
  // A watcher's `error` (a symlink loop, a folder the process may not
  // watch) is logged, never left to end the process as an unhandled
  // emitter event - the site keeps serving what it can see (attempt.js).
  const watcherError = (which) => (error) => {
    if (config.logging !== "silent") console.error(`${styleText("dim", "watching:")} ${styleText("red", `${which} watcher: ${error.message}`)}`)
  }
  const targetWatcher = chokidar.watch(targetFolder, { ignoreInitial: true })
  targetWatcher.on("error", watcherError("target"))
  // A frame for a file written for the first time as well as one
  // rewritten: a page can be written before the image files it names
  // (an image's derivatives are encoded after it), and the client needs
  // to hear when they land to ask for them again.
  const pushTarget = (event) => async (filePath) => {
    if (config.logging === "verbose") console.info(`${styleText("dim", `watching:`)} ${styleText("yellow", event + " " + filePath)}`)
    if (!sockets.size) return

    const targetPath = path.relative(targetFolder, filePath)
    const target = cache.target.get(targetPath)
    if (!target) return

    // The file, not target.data. This message means "this file on disk
    // changed, here is what it now contains", and the file is the only
    // thing that is unambiguously that.
    //
    // target.data is not: for an HTML page it alternates between the
    // markdown readFile stored and the rendered HTML writeTargets stores
    // back (hook-shape-unification decision 5), and a file-change event
    // can catch either. Preferring it sent the browser raw markdown,
    // whose <head> could never match the page it had loaded - so the
    // live-reload client fell back to a full reload on every edit.
    //
    // It stays the fallback for a target with no readable file: too large
    // to ship over the socket, or already gone.
    //
    // A target with no data (an image, a font: copied through or made
    // from bytes) sends its row alone. Its file is bytes, and read as
    // text it was garbage the client never used.
    const hasText = target.data !== null && target.data !== undefined
    const fileStats = hasText && await checkFile(filePath)
    const data = hasText
      ? (fileStats && fileStats.size < 1024 * 1024 ? await readFile(filePath, "utf-8").catch(() => null) : null) ?? target.data
      : null

    const frame = JSON.stringify({ ...target, data })
    for (const ws of sockets) ws.send(frame)
  }
  targetWatcher.on("add", pushTarget("add"))
  targetWatcher.on("change", pushTarget("change"))

  const sourceWatcher = chokidar.watch(sourceFolder, {
    ignoreInitial: true,
    // The scan's rule (readSources.js): it compared absolute paths with
    // "node_modules" and /^\.\w/, which never matched, so .git and
    // node_modules were watched.
    ignored: (filePath) => isIgnoredPath(config, filePath)
  })
  sourceWatcher.on("error", watcherError("source"))
  sourceWatcher.on('all', async (event, filePath) => {
    if (config.logging === "verbose") console.info(`${styleText("dim", `watching:`)} ${styleText("yellow", event + " " + filePath)}`)

    // The watcher already knows the event and the path, so hand them over
    // rather than making readSources rediscover them with a recursive
    // scan. addDir/unlinkDir change the folder set, which an incremental
    // pass can't derive, so those force a full scan.
    const relativePath = path.relative(sourceFolder, filePath)
    // An unlinked file is deleted, not changed: listing it under
    // `changed` too had the build stat a file that no longer existed,
    // and the rejection took the server down on every rm.
    const scope = (event === "addDir" || event === "unlinkDir")
      ? {}
      : event === "unlink"
        ? { changed: [], deleted: [relativePath] }
        : { changed: [relativePath], deleted: [] }

    // Awaited: this is the foreground rebuild for the file that just
    // changed, and the whole point is to write its output promptly. Its
    // deferred work is not: any buffer/fetch work this edit turned up
    // (a newly-added video, a bare URL) must not delay the *next* edit's
    // own build() call - see runDeferred above and
    // tasks/3-in-review/voot-unawaited-deferred-race.md (historical name).
    runDeferred((await site.build(scope)).deferred, config)
  });

  /**
   * Releases everything this server holds open: both file watchers, the
   * live-reload socket, and the listener itself. Needed by a host that
   * outlives a single project - vowel-desktop switches the open project
   * in-process, and without this the previous project's chokidar
   * watchers would keep rebuilding into a database nothing reads any
   * more (see tasks/desktop-project-launcher.md). The CLI never calls
   * it: there, the process ending is the close.
   * @returns {Promise<void>}
   */
  async function close() {
    await Promise.all([targetWatcher.close(), sourceWatcher.close()])
    for (const ws of sockets) ws.close()

    // Idle keep-alive connections keep server.close()'s callback from
    // ever firing - the live-reload page holds one open by design.
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))

    // Last: releases the database file, which is what lets a host switch
    // projects in-process.
    await site.close()
  }

  return { port, server, close }
}


export default startServer
export { runCommand }
