import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import startServer from "../lib/serve.js"

/**
 * Any website open in the author's browser can send requests to the dev
 * server's port. The server refuses what a page on another site could
 * use: a write, a socket (commands, every page as it is built), and any
 * request under a Host that isn't loopback (DNS rebinding).
 * tasks/dev-server-cross-site-requests.md.
 */

/**
 * One request with exactly the headers given (fetch won't set Host).
 * @param {number} port
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} options
 * @returns {Promise<{ status: number, body: string }>}
 */
function request(port, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: "/", headers }, (res) => {
      const chunks = []
      res.on("data", chunk => chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

/**
 * A WebSocket handshake: "upgraded", or the status it was refused with.
 * @param {number} port
 * @param {Record<string, string>} headers
 * @returns {Promise<"upgraded" | number>}
 */
function upgrade(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: "/",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers
      }
    })
    req.on("upgrade", (res, socket) => {
      socket.destroy()
      resolve("upgraded")
    })
    req.on("response", (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on("error", reject)
    req.end()
  })
}

async function withServer(run) {
  const sourceFolder = await mkdtemp(path.join(tmpdir(), "votive-cross-site-"))
  let server
  try {
    await writeFile(path.join(sourceFolder, "page.md"), "page")
    server = await startServer({
      sourceFolder,
      targetFolder: path.join(sourceFolder, "_out"),
      databasePath: path.join(sourceFolder, ".votive.db"),
      logging: "silent",
      plugins: [{
        name: "test-plugin",
        processors: [{
          router: ({ dir, name }) => ({ dir, name, ext: ".html" }),
          extensions: [".md", ".html"],
          format: "text",
          readFile: (source) => ({ data: source.text, metadata: {} }),
          writeFile: (target) => ({ data: target.data })
        }]
      }]
    })
    await run(server.port, sourceFolder)
  } finally {
    if (server) await server.close()
    await rm(sourceFolder, { recursive: true, force: true })
  }
}

const write = (filePath) => JSON.stringify({ type: "file", filePath, data: "written" })

test("serve: a write from another site is refused and writes nothing", async () => {
  await withServer(async (port, sourceFolder) => {
    const json = { "Content-Type": "application/json" }

    const foreign = await request(port, { method: "POST", headers: { ...json, Origin: "https://evil.example" }, body: write("foreign.md") })
    assert.equal(foreign.status, 403)

    const crossSite = await request(port, { method: "POST", headers: { ...json, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors" }, body: write("cross-site.md") })
    assert.equal(crossSite.status, 403, "Sec-Fetch-Site: cross-site is refused even without an Origin")

    const plain = await request(port, { method: "POST", headers: { "Content-Type": "text/plain" }, body: write("plain.md") })
    assert.equal(plain.status, 415, "text/plain would skip the preflight, so it is refused")

    for (const name of ["foreign.md", "cross-site.md", "plain.md"]) {
      await assert.rejects(() => access(path.join(sourceFolder, name)), `${name} must not be written`)
    }
  })
})

test("serve: the editor's own write, and one from another loopback port, still work", async () => {
  await withServer(async (port, sourceFolder) => {
    const json = { "Content-Type": "application/json; charset=utf-8" }

    const sameOrigin = await request(port, { method: "POST", headers: { ...json, Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" }, body: write("same.md") })
    assert.equal(sameOrigin.status, 200)
    assert.equal(await readFile(path.join(sourceFolder, "same.md"), "utf-8"), "written")

    // vowel-desktop serves the app from its own port and proxies here.
    const desktop = await request(port, { method: "POST", headers: { ...json, Origin: "http://localhost:4321", "Sec-Fetch-Site": "same-site" }, body: write("desktop.md") })
    assert.equal(desktop.status, 200)

    const noOrigin = await request(port, { method: "POST", headers: json, body: write("tool.md") })
    assert.equal(noOrigin.status, 200, "a client that isn't a web page sends no Origin")
  })
})

test("serve: a socket from another site is refused; the page's own opens", async () => {
  await withServer(async (port) => {
    assert.equal(await upgrade(port, { Origin: "https://evil.example" }), 403)
    assert.equal(await upgrade(port, { Origin: "null" }), 403, "a sandboxed frame or a file")
    assert.equal(await upgrade(port, { Origin: `http://localhost:${port}`, Host: `localhost:${port}` }), "upgraded")
    assert.equal(await upgrade(port, { Origin: `http://127.0.0.1:${port}` }), "upgraded")
  })
})

test("serve: a Host that isn't loopback is refused (DNS rebinding)", async () => {
  await withServer(async (port) => {
    assert.equal((await request(port, { headers: { Host: `evil.example:${port}` } })).status, 403)
    assert.equal(await upgrade(port, { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` }), 403)
    assert.notEqual((await request(port, { headers: { Host: `localhost:${port}` } })).status, 403)
    assert.notEqual((await request(port, { headers: { Host: `[::1]:${port}` } })).status, 403)
  })
})

test("serve: a link from another site still opens the preview", async () => {
  await withServer(async (port) => {
    const navigation = await request(port, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" } })
    assert.notEqual(navigation.status, 403)
    const subresource = await request(port, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors" } })
    assert.equal(subresource.status, 403)
  })
})
