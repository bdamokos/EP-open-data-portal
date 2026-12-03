import { randomBytes } from "node:crypto";
import { get, createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { dictionaryFile, sha256 } from "./static-dictionary.mjs";
import { loopback } from "./test-support/loopback.mjs";
import { execFileAsync, registerSubprocesses } from "./test-support/subprocess.mjs";

beforeEach(registerSubprocesses);

// Runtimes without zstd dictionary support (allowed by engines on Node 22) skip the opt-in pilot.
const zstdDictionarySupported = (() => {
  try {
    const dictionary = Buffer.from("dictionary probe ".repeat(256));
    const body = Buffer.from("dictionary probe ".repeat(256) + "changed");
    const frame = zstdCompressSync(body, { dictionary });
    if (!zstdDecompressSync(frame, { dictionary }).equals(body)) return false;
    try {
      zstdDecompressSync(frame);
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
})();
test("the entry pilot serves only the immediately preceding dictionary and isolates full responses", { ...loopback, skip: loopback.skip ?? (!zstdDictionarySupported && "zstd dictionary support is unavailable in this Node version") }, async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), "static-dictionary-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  async function build(version, suffix, body) {
    const dist = path.join(scratch, version);
    const asset = `assets/index-${suffix}.js`;
    await mkdir(path.join(dist, "assets"), { recursive: true });
    await mkdir(path.join(dist, ".vite"));
    await writeFile(path.join(dist, asset), body);
    await writeFile(path.join(dist, "assets", "other-abcd1234.js"), "ordinary chunk");
    await writeFile(path.join(dist, ".vite", "manifest.json"), JSON.stringify({
      "index.html": { file: asset, isEntry: true },
      "other.js": { file: "assets/other-abcd1234.js" },
    }));
    return { dist, asset, body, hash: `:${sha256(body).toString("base64")}:` };
  }
  const common = Buffer.from(randomBytes(100 * 1024).toString("hex"));
  const older = await build("older", "abcd1234", Buffer.concat([common, Buffer.from("older")]));
  const previous = await build("previous", "abcd1235", Buffer.concat([common, Buffer.from("previous")]));
  const current = await build("current", "abcd1236", Buffer.concat([common, Buffer.from("current")]));
  const prepare = fileURLToPath(new URL("../scripts/prepare-entry-dictionary.mjs", import.meta.url));
  // Stage a prior delta, then replace it. The output must be self-contained.
  await execFileAsync(t, process.execPath, [prepare, current.dist, older.dist]);
  await execFileAsync(t, process.execPath, [prepare, current.dist, previous.dist]);
  await rm(previous.dist, { recursive: true });

  const originalDist = process.env.EXPLORER_DIST_DIR;
  process.env.EXPLORER_DIST_DIR = current.dist;
  const { serveStatic } = await import("./static-files.mjs");
  if (originalDist === undefined) delete process.env.EXPLORER_DIST_DIR;
  else process.env.EXPLORER_DIST_DIR = originalDist;
  const server = createServer(async (request, response) => {
    if (!await serveStatic(request, response, new URL(request.url, "http://localhost"))) {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const vary = "Accept-Encoding, Available-Dictionary";
  const eligible = { "Accept-Encoding": "gzip, br, dcz;q=0.5", "Available-Dictionary": previous.hash };
  function request(headers = {}, method = "GET", url = current.asset) {
    return new Promise((resolve, reject) => {
      get(`${base}/${url}`, { method, headers: { "X-Forwarded-Proto": "https", ...headers } }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }).on("error", reject);
    });
  }

  const delta = await request(eligible);
  assert.equal(delta.status, 200);
  assert.equal(delta.headers.vary, vary);
  assert.equal(delta.headers["content-encoding"], "dcz");
  assert.match(delta.headers["cache-control"], /^private, .*no-transform$/);
  assert.equal(delta.headers["content-length"], String(delta.body.length));
  assert.equal(delta.body.subarray(0, 8).toString("hex"), "5e2a4d1820000000");
  assert.deepEqual(delta.body.subarray(8, 40), sha256(previous.body));
  assert.deepEqual(zstdDecompressSync(delta.body.subarray(40), { dictionary: previous.body }), current.body);

  const decode = (reply) => {
    const enc = reply.headers["content-encoding"];
    if (!enc) return reply.body;
    if (enc === "zstd") return zstdDecompressSync(reply.body);
    if (enc === "br") return brotliDecompressSync(reply.body);
    if (enc === "gzip") return gunzipSync(reply.body);
    throw new Error(`unexpected content-encoding: ${enc}`);
  };

  const ineligible = await request({ ...eligible, Cookie: "session=example" });
  assert.equal(ineligible.status, 200);
  assert.notEqual(ineligible.headers["content-encoding"], "dcz");
  assert.deepEqual(decode(ineligible), current.body);
  assert.match(ineligible.headers["use-as-dictionary"], /match="\/assets\/index-\*\.js"/);
  const notModified = await request({ ...eligible, "If-None-Match": delta.headers.etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers["content-encoding"], undefined);

  for (const headers of [
    {}, { "Accept-Encoding": "dcz" },
    { ...eligible, "Available-Dictionary": older.hash },
    { ...eligible, "Available-Dictionary": `${previous.hash}, ${previous.hash}` },
    ...["br", "dcb", "dcz;q=0", "dcz;q=0, dcz", "*", "dcz;q=2"].map((coding) =>
      ({ ...eligible, "Accept-Encoding": coding })),
    { ...eligible, Cookie: "session=example" },
    { ...eligible, "Sec-Fetch-Site": "cross-site" },
    { ...eligible, "X-Forwarded-Proto": "http" },
  ]) {
    const fallback = await request(headers);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.vary, vary);
    assert.notEqual(fallback.headers["content-encoding"], "dcz");
    assert.equal(fallback.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.deepEqual(decode(fallback), current.body);
  }
  const cold = await request();
  assert.equal(cold.headers["use-as-dictionary"], 'match="/assets/index-*.js", match-dest=("script")');
  assert.equal(delta.headers["use-as-dictionary"], cold.headers["use-as-dictionary"]);
  const head = await request(eligible, "HEAD");
  assert.equal(head.headers["content-encoding"], "dcz");
  assert.equal(head.headers["content-length"], delta.headers["content-length"]);
  assert.equal(head.body.length, 0);
  const revalidated = await request({ ...eligible, "If-None-Match": delta.headers.etag });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.vary, vary);
  const range = await request({ ...eligible, Range: "bytes=0-9" });
  assert.equal(range.status, 206);
  assert.equal(range.headers["content-encoding"], undefined);
  assert.deepEqual(range.body, current.body.subarray(0, 10));
  assert.equal((await request(eligible, "GET", "assets/other-abcd1234.js")).headers.vary, undefined);
  assert.equal((await request(eligible, "GET", dictionaryFile)).status, 404);

  // Priming without a previous build replaces the one artifact and evicts the delta.
  await execFileAsync(t, process.execPath, [prepare, current.dist]);
  const manifestDir = path.join(current.dist, ".vite");
  assert.deepEqual((await readdir(manifestDir)).sort(), ["entry-dictionary.json", "manifest.json"]);
  assert.equal(JSON.parse(await readFile(path.join(current.dist, dictionaryFile), "utf8")).variant, undefined);
});
