import { randomBytes } from "node:crypto";
import { get, createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { dczMagic, dictionaryFile, entryDictionary, sha256 } from "./static-dictionary.mjs";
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

const dictionarySkip = !zstdDictionarySupported && "zstd dictionary support is unavailable in this Node version";

const prepare = fileURLToPath(new URL("../scripts/prepare-entry-dictionary.mjs", import.meta.url));

function decodeReply(reply) {
  const enc = reply.headers["content-encoding"];
  if (!enc) return reply.body;
  if (enc === "zstd") return zstdDecompressSync(reply.body);
  if (enc === "br") return brotliDecompressSync(reply.body);
  if (enc === "gzip") return gunzipSync(reply.body);
  throw new Error(`unexpected content-encoding: ${enc}`);
}

function httpGet(base, urlPath, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    get(`${base}/${urlPath}`, { method, headers: { "X-Forwarded-Proto": "https", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    }).on("error", reject);
  });
}

test("the entry pilot serves only the supplied predecessor and isolates full responses", { ...loopback, skip: loopback.skip ?? dictionarySkip }, async (t) => {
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
  const request = (headers = {}, method = "GET", url = current.asset) => httpGet(base, url, headers, method);

  const delta = await request(eligible);
  assert.equal(delta.status, 200);
  assert.equal(delta.headers.vary, vary);
  assert.equal(delta.headers["content-encoding"], "dcz");
  assert.match(delta.headers["cache-control"], /^private, .*no-transform$/);
  assert.equal(delta.headers["content-length"], String(delta.body.length));
  assert.equal(delta.body.subarray(0, 8).toString("hex"), "5e2a4d1820000000");
  assert.deepEqual(delta.body.subarray(8, 40), sha256(previous.body));
  assert.deepEqual(zstdDecompressSync(delta.body.subarray(40), { dictionary: previous.body }), current.body);

  const ineligible = await request({ ...eligible, Cookie: "session=example" });
  assert.equal(ineligible.status, 200);
  assert.notEqual(ineligible.headers["content-encoding"], "dcz");
  assert.deepEqual(decodeReply(ineligible), current.body);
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
    assert.deepEqual(decodeReply(fallback), current.body);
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

  // Priming without a previous build replaces the artifact and evicts the delta sidecars.
  await execFileAsync(t, process.execPath, [prepare, current.dist]);
  const manifestDir = path.join(current.dist, ".vite");
  assert.deepEqual((await readdir(manifestDir)).sort(), ["entry-dictionary.json", "manifest.json"]);
  const primed = JSON.parse(await readFile(path.join(current.dist, dictionaryFile), "utf8"));
  assert.deepEqual(primed.assets[current.asset].variants, []);
});

test("rolling >= 7-day history retains multiple versions across JS and CSS chunks and prunes expired ones", { ...loopback, skip: loopback.skip ?? dictionarySkip }, async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), "static-dictionary-history-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const historyDir = path.join(scratch, "history");

  const { sendResolvedFile } = await import("./static-files.mjs");
  const entryCommon = Buffer.from(randomBytes(90 * 1024).toString("hex"));
  const i18nCommon = Buffer.from(randomBytes(24 * 1024).toString("hex"));
  const cssCommon = Buffer.from(randomBytes(20 * 1024).toString("hex"));

  async function buildRelease(label, suffix) {
    const dist = path.join(scratch, label);
    const indexAsset = `assets/index-${suffix}.js`;
    const i18nAsset = `assets/UiI18nReact-${suffix}.js`;
    const cssAsset = `assets/index-${suffix}.css`;
    const tinyAsset = `assets/tiny-${suffix}.js`;
    await mkdir(path.join(dist, "assets"), { recursive: true });
    await mkdir(path.join(dist, ".vite"));

    const indexBody = Buffer.concat([entryCommon, Buffer.from(`/* ${label}-index */`)]);
    const i18nBody = Buffer.concat([i18nCommon, Buffer.from(`/* ${label}-i18n */`)]);
    const cssBody = Buffer.concat([cssCommon, Buffer.from(`/* ${label}-css */`)]);
    await writeFile(path.join(dist, indexAsset), indexBody);
    await writeFile(path.join(dist, i18nAsset), i18nBody);
    await writeFile(path.join(dist, cssAsset), cssBody);
    await writeFile(path.join(dist, tinyAsset), "export const x = 1;");
    await writeFile(path.join(dist, ".vite", "manifest.json"), JSON.stringify({
      "index.html": { file: indexAsset, isEntry: true, css: [cssAsset] },
      "src/UiI18nReact.tsx": { file: i18nAsset, isDynamicEntry: true },
      "src/tiny.ts": { file: tinyAsset },
    }));
    return {
      dist,
      index: { asset: indexAsset, body: indexBody, hash: `:${sha256(indexBody).toString("base64")}:` },
      i18n: { asset: i18nAsset, body: i18nBody, hash: `:${sha256(i18nBody).toString("base64")}:` },
      css: { asset: cssAsset, body: cssBody, hash: `:${sha256(cssBody).toString("base64")}:` },
      tinyAsset,
    };
  }

  const day0 = await buildRelease("day0", "day00001");
  const day1 = await buildRelease("day1", "day00002");
  const day2 = await buildRelease("day2", "day00003");
  const day7 = await buildRelease("day7", "day00004");
  const day8 = await buildRelease("day8", "day00005");

  // Retention < 7 days must be rejected.
  await assert.rejects(
    execFileAsync(t, process.execPath, [prepare, day0.dist, "--history-dir", historyDir, "--retention-days", "6"]),
  );

  // Record releases across 8 days.
  await execFileAsync(t, process.execPath, [prepare, day0.dist, "--history-dir", historyDir, "--now", "2026-12-01T12:00:00Z"]);
  await execFileAsync(t, process.execPath, [prepare, day1.dist, "--history-dir", historyDir, "--now", "2026-12-02T12:00:00Z"]);
  await execFileAsync(t, process.execPath, [prepare, day2.dist, "--history-dir", historyDir, "--now", "2026-12-03T12:00:00Z"]);
  await execFileAsync(t, process.execPath, [prepare, day7.dist, "--history-dir", historyDir, "--now", "2026-12-08T12:00:00Z"]);
  await execFileAsync(t, process.execPath, [prepare, day8.dist, "--history-dir", historyDir, "--now", "2026-12-09T12:00:00Z"]);

  const serveRoot = async (root) => {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, "http://localhost");
      const filePath = path.join(root, url.pathname.slice(1));
      let metadata;
      try {
        metadata = await stat(filePath);
      } catch {
        response.writeHead(404).end();
        return;
      }
      const file = { path: filePath, metadata };
      const dictionaryBody = await entryDictionary(root, file, request, url, response);
      await sendResolvedFile(request, response, file, {
        cacheControl: dictionaryBody
          ? "private, max-age=31536000, immutable, no-transform"
          : "public, max-age=31536000, immutable",
        dictionaryBody,
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };

  const base = await serveRoot(day8.dist);

  // Day 1 (7 days old), Day 2 (6 days old), and Day 7 (1 day old) all serve verified dcz deltas
  // across index-*.js, UiI18nReact-*.js, and index-*.css.
  const specs = [
    { key: "index", expectedUseAs: 'match="/assets/index-*.js", match-dest=("script")' },
    { key: "i18n", expectedUseAs: 'match="/assets/UiI18nReact-*.js", match-dest=("script")' },
    { key: "css", expectedUseAs: 'match="/assets/index-*.css", match-dest=("style")' },
  ];

  for (const { key, expectedUseAs } of specs) {
    const cur = day8[key];
    for (const prevRelease of [day1, day2, day7]) {
      const prev = prevRelease[key];
      const res = await httpGet(base, cur.asset, {
        "Accept-Encoding": "gzip, br, dcz",
        "Available-Dictionary": prev.hash,
      });
      assert.equal(res.status, 200, `${key} from ${prev.asset}`);
      assert.equal(res.headers["content-encoding"], "dcz", `${key} from ${prev.asset}`);
      assert.equal(res.headers["use-as-dictionary"], expectedUseAs);
      assert.equal(res.headers.vary, "Accept-Encoding, Available-Dictionary");
      assert.equal(res.headers["cache-control"], "private, max-age=31536000, immutable, no-transform");
      assert.deepEqual(zstdDecompressSync(res.body.subarray(40), { dictionary: prev.body }), cur.body);
    }

    // Day 0 (8 days old) was pruned and falls back cleanly to br/gzip.
    const expired = await httpGet(base, cur.asset, {
      "Accept-Encoding": "gzip, br, dcz",
      "Available-Dictionary": day0[key].hash,
    });
    assert.equal(expired.status, 200);
    assert.equal(expired.headers["content-encoding"], "br");
    assert.equal(expired.headers["use-as-dictionary"], expectedUseAs);
    assert.equal(expired.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.deepEqual(decodeReply(expired), cur.body);
  }

  // Tiny chunks (< 16 KiB) are not registered as dictionaries.
  const tinyRes = await httpGet(base, day8.tinyAsset, { "Accept-Encoding": "gzip, br, dcz" });
  assert.equal(tinyRes.status, 200);
  assert.equal(tinyRes.headers["use-as-dictionary"], undefined);

  // Immediately preceding distinct version is still retained even after a > 7-day gap.
  const day20 = await buildRelease("day20", "day00020");
  await execFileAsync(t, process.execPath, [prepare, day20.dist, "--history-dir", historyDir, "--now", "2026-12-21T12:00:00Z"]);
  const base20 = await serveRoot(day20.dist);
  const gapRes = await httpGet(base20, day20.index.asset, {
    "Accept-Encoding": "gzip, br, dcz",
    "Available-Dictionary": day8.index.hash,
  });
  assert.equal(gapRes.status, 200);
  assert.equal(gapRes.headers["content-encoding"], "dcz");
  assert.deepEqual(zstdDecompressSync(gapRes.body.subarray(40), { dictionary: day8.index.body }), day20.index.body);
});

test("legacy v1 single-variant entry-dictionary.json remains supported", { ...loopback, skip: loopback.skip ?? dictionarySkip }, async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), "static-dictionary-v1-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const { sendResolvedFile } = await import("./static-files.mjs");

  const common = Buffer.from(randomBytes(64 * 1024).toString("hex"));
  const prevBody = Buffer.concat([common, Buffer.from("v1-prev")]);
  const currBody = Buffer.concat([common, Buffer.from("v1-curr")]);
  const prevHash = sha256(prevBody);
  const asset = "assets/index-v1legacy1.js";
  await mkdir(path.join(scratch, "assets"), { recursive: true });
  await mkdir(path.join(scratch, ".vite"), { recursive: true });
  await writeFile(path.join(scratch, asset), currBody);

  const compressed = zstdCompressSync(currBody, { dictionary: prevBody });
  const wire = Buffer.concat([dczMagic, prevHash, compressed]);
  await writeFile(path.join(scratch, dictionaryFile), JSON.stringify({
    asset,
    sha256: sha256(currBody).toString("hex"),
    variant: { body: wire.toString("base64"), sha256: sha256(wire).toString("hex") },
  }));

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const filePath = path.join(scratch, url.pathname.slice(1));
    const file = { path: filePath, metadata: await stat(filePath) };
    const dictionaryBody = await entryDictionary(scratch, file, request, url, response);
    await sendResolvedFile(request, response, file, {
      cacheControl: dictionaryBody
        ? "private, max-age=31536000, immutable, no-transform"
        : "public, max-age=31536000, immutable",
      dictionaryBody,
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await httpGet(`http://127.0.0.1:${server.address().port}`, asset, {
    "Accept-Encoding": "gzip, br, dcz",
    "Available-Dictionary": `:${prevHash.toString("base64")}:`,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "dcz");
  assert.equal(res.headers["use-as-dictionary"], 'match="/assets/index-*.js", match-dest=("script")');
  assert.deepEqual(zstdDecompressSync(res.body.subarray(40), { dictionary: prevBody }), currBody);
});
