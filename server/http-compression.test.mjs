import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  MIN_COMPRESS_BYTES,
  StaticCompressionCache,
  appendVary,
  decompressBody,
  encodingEtag,
  isCompressibleExtension,
  matchesIfNoneMatch,
  negotiateEncoding,
  zstdSupported,
} from "./http-compression.mjs";
import { loopback } from "./test-support/loopback.mjs";

const staticFixtureDir = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "http-compress-dist-"));
mkdirSync(path.join(staticFixtureDir, "assets", "pdfjs-6.5.438", "wasm"), { recursive: true });
mkdirSync(path.join(staticFixtureDir, ".vite"), { recursive: true });
process.env.EXPLORER_DIST_DIR = staticFixtureDir;
process.env.EXPLORER_SERVE_STATIC = "true";
process.env.ERROR_LOG_DIR = path.join(staticFixtureDir, "diagnostics");

const { sendJson } = await import("./http-utils.mjs");
const { sendResolvedFile, serveStatic } = await import("./static-files.mjs");
const { FrontSnapshots, SNAPSHOT_HEADER } = await import("./front-snapshots.mjs");
const { createFront } = await import("./front.mjs");
test.after(() => rmSync(staticFixtureDir, { recursive: true, force: true }));

function rawRequest(port, target, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: target, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function decodeBody(body, encoding) {
  if (!encoding) return body;
  const decoded = decompressBody(body, encoding);
  assert.ok(decoded, `failed to decompress ${encoding}`);
  return decoded;
}

test("negotiateEncoding respects RFC 9110 q-values, rejection, wildcards and preference order", () => {
  assert.equal(negotiateEncoding(undefined), null);
  assert.equal(negotiateEncoding(""), null);
  assert.equal(negotiateEncoding("   "), null);
  assert.equal(negotiateEncoding("identity"), null);
  assert.equal(negotiateEncoding("deflate"), null);

  assert.equal(negotiateEncoding("gzip, deflate"), "gzip");
  assert.equal(negotiateEncoding("gzip, deflate, br"), "br");
  assert.equal(negotiateEncoding("gzip, deflate, br, zstd"), "br");
  assert.equal(
    negotiateEncoding("gzip, deflate, zstd"),
    zstdSupported ? "zstd" : "gzip",
  );
  assert.equal(negotiateEncoding("gzip, deflate, br, zstd", ["br", "gzip"]), "br");

  // Explicit q-values override server preference.
  assert.equal(negotiateEncoding("br;q=0.5, gzip;q=0.9"), "gzip");
  assert.equal(negotiateEncoding("zstd;q=0.2, br;q=0.8, gzip;q=0.8"), "br");

  // q=0 rejects an encoding, even alongside *.
  assert.equal(negotiateEncoding("gzip;q=0"), null);
  assert.equal(negotiateEncoding("zstd;q=0, br;q=0, gzip;q=0"), null);
  assert.equal(negotiateEncoding("br;q=0, *"), zstdSupported ? "zstd" : "gzip");
  assert.equal(negotiateEncoding("*;q=0"), null);
  assert.equal(negotiateEncoding("*"), "br");

  // Case-insensitivity, whitespace and identity preference.
  assert.equal(negotiateEncoding("  BR ; Q=0.7 , GZIP ; q=0.3 "), "br");
  assert.equal(negotiateEncoding("gzip;q=0.5, identity;q=1.0"), null);
  assert.equal(negotiateEncoding("gzip;q=0.5, identity;q=0.5"), "gzip");

  // Malformed q-values are ignored rather than treated as q=1.
  assert.equal(negotiateEncoding("gzip;q=2"), null);
  assert.equal(negotiateEncoding("gzip;q=abc"), null);
  assert.equal(negotiateEncoding("gzip;q=0.000"), null);
  assert.equal(negotiateEncoding("gzip;q=1.000"), "gzip");
});

test("isCompressibleExtension allows text/wasm/bcmap and rejects pre-compressed binary formats", () => {
  for (const ext of [".html", ".js", ".mjs", ".css", ".json", ".svg", ".xml", ".txt", ".wasm", ".bcmap", ".map", ".vtt", ".srt", ".HTML", ".WASM"]) {
    assert.equal(isCompressibleExtension(ext), true, ext);
  }
  for (const ext of [".webp", ".avif", ".jpg", ".jpeg", ".png", ".woff2", ".mp4", ".mp3", ".pdf", ".gif", ""]) {
    assert.equal(isCompressibleExtension(ext), false, ext);
  }
});

test("encodingEtag, matchesIfNoneMatch and appendVary handle edge cases cleanly", () => {
  assert.equal(encodingEtag('"abc"', null), '"abc"');
  assert.equal(encodingEtag('"abc"', "br"), '"abc-br"');
  assert.equal(encodingEtag('W/"1a-2b"', "zstd"), 'W/"1a-2b-zstd"');

  assert.equal(matchesIfNoneMatch('"abc-br"', '"abc-br"'), true);
  assert.equal(matchesIfNoneMatch('W/"abc-br"', '"abc-br"'), true);
  assert.equal(matchesIfNoneMatch('"other", "abc-br"', '"abc-br"'), true);
  assert.equal(matchesIfNoneMatch("*", '"abc-br"'), true);
  assert.equal(matchesIfNoneMatch('"abc"', '"abc-br"'), false);
  assert.equal(matchesIfNoneMatch(undefined, '"abc"'), false);

  const headers = new Map();
  const mockRes = {
    getHeader: (name) => headers.get(name.toLowerCase()),
    setHeader: (name, value) => headers.set(name.toLowerCase(), value),
  };
  appendVary(mockRes, "Accept-Encoding");
  assert.equal(headers.get("vary"), "Accept-Encoding");
  appendVary(mockRes, "accept-encoding");
  assert.equal(headers.get("vary"), "Accept-Encoding");
  headers.set("vary", "Accept-Encoding, Available-Dictionary");
  appendVary(mockRes, "Accept-Encoding");
  assert.equal(headers.get("vary"), "Accept-Encoding, Available-Dictionary");
  headers.set("vary", "Origin");
  appendVary(mockRes, "Accept-Encoding");
  assert.equal(headers.get("vary"), "Origin, Accept-Encoding");
});

test("StaticCompressionCache bounds memory via LRU and supports pre-compressed sidecars", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "http-compress-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const text = "export const parliament = " + JSON.stringify("a".repeat(2048)) + ";\n";
  const filePath = path.join(dir, "bundle.js");
  await writeFile(filePath, text);
  const fileStat = await stat(filePath);
  const file = { path: filePath, metadata: fileStat };

  // Pre-compressed .gz sidecar is preferred when present and up-to-date.
  const customSidecar = zlib.gzipSync(Buffer.from(text), { level: 1 });
  await writeFile(`${filePath}.gz`, customSidecar);
  const cache = new StaticCompressionCache({ maxBytes: 4096, maxEntryBytes: 2048 });
  const servedSidecar = await cache.getOrCompress(file, "gzip", { extension: ".js" });
  assert.deepEqual(servedSidecar, customSidecar);

  // On-the-fly compression caches once and respects LRU maxBytes.
  const brResult = await cache.getOrCompress(file, "br", { extension: ".js" });
  assert.ok(brResult && brResult.byteLength < fileStat.size);
  assert.deepEqual(zlib.brotliDecompressSync(brResult).toString("utf8"), text);
  assert.ok(cache.bytes <= 4096);
});

test("sendJson compresses >= 512 B responses, preserves identity, handles 304 and HEAD", loopback, async (t) => {
  const smallPayload = { ok: true, small: "yes" };
  const largePayload = {
    ok: true,
    items: Array.from({ length: 40 }, (_, i) => ({ id: i, label: `Member ${i} parliamentary activity` })),
  };
  const largeRaw = Buffer.from(`${JSON.stringify(largePayload)}\n`, "utf8");
  assert.ok(largeRaw.byteLength >= MIN_COMPRESS_BYTES);
  const expectedBaseEtag = `"${createHash("sha256").update(largeRaw).digest("base64url")}"`;

  const server = http.createServer((request, response) => {
    if (request.url === "/small") {
      sendJson(request, response, 200, smallPayload);
    } else {
      sendJson(request, response, 200, largePayload, { cacheControl: "public, max-age=0" });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;

  // Identity client gets exact base ETag and uncompressed body.
  const identity = await rawRequest(port, "/large");
  assert.equal(identity.status, 200);
  assert.equal(identity.headers["content-encoding"], undefined);
  assert.equal(identity.headers.vary, "Origin, Accept-Encoding");
  assert.equal(identity.headers.etag, expectedBaseEtag);
  assert.equal(identity.headers["content-length"], String(largeRaw.byteLength));
  assert.deepEqual(identity.body, largeRaw);

  // Small payload is not compressed even when client accepts all encodings.
  const small = await rawRequest(port, "/small", { headers: { "Accept-Encoding": "zstd, br, gzip" } });
  assert.equal(small.status, 200);
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(small.headers.vary, "Origin, Accept-Encoding");
  assert.deepEqual(JSON.parse(small.body.toString("utf8")), smallPayload);

  // Test each supported encoding.
  const encodingsToTest = zstdSupported ? ["zstd", "br", "gzip"] : ["br", "gzip"];
  for (const enc of encodingsToTest) {
    const res = await rawRequest(port, "/large", { headers: { "Accept-Encoding": enc } });
    assert.equal(res.status, 200, enc);
    assert.equal(res.headers["content-encoding"], enc);
    assert.equal(res.headers.vary, "Origin, Accept-Encoding");
    assert.equal(res.headers.etag, encodingEtag(expectedBaseEtag, enc));
    assert.equal(res.headers["content-length"], String(res.body.byteLength));
    assert.ok(res.body.byteLength < largeRaw.byteLength, `${enc} should shrink payload`);
    assert.deepEqual(decodeBody(res.body, enc), largeRaw);

    // 304 Not Modified with matching encoded ETag.
    const revalidated = await rawRequest(port, "/large", {
      headers: { "Accept-Encoding": enc, "If-None-Match": res.headers.etag },
    });
    assert.equal(revalidated.status, 304, enc);
    assert.equal(revalidated.headers.etag, res.headers.etag);
    assert.equal(revalidated.body.byteLength, 0);

    // Identity ETag does not falsely match encoded request.
    const mismatch = await rawRequest(port, "/large", {
      headers: { "Accept-Encoding": enc, "If-None-Match": expectedBaseEtag },
    });
    assert.equal(mismatch.status, 200, enc);
    assert.equal(mismatch.headers["content-encoding"], enc);

    // HEAD sets exact compressed Content-Encoding and Content-Length with empty body.
    const head = await rawRequest(port, "/large", {
      method: "HEAD",
      headers: { "Accept-Encoding": enc },
    });
    assert.equal(head.status, 200, enc);
    assert.equal(head.headers["content-encoding"], enc);
    assert.equal(head.headers["content-length"], res.headers["content-length"]);
    assert.equal(head.body.byteLength, 0);
  }
});

test("serveStatic and sendResolvedFile compress text/wasm, skip Range/binary, prioritize dcz, and cache pdfjs as immutable", loopback, async (t) => {
  const dir = staticFixtureDir;

  const jsContent = Buffer.from(`// bundle\n${"console.log('parliament-explorer');\n".repeat(100)}`);
  const wasmContent = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), Buffer.alloc(2048, 0x41)]);
  const webpContent = Buffer.alloc(2048, 0x55);

  const jsPath = path.join(dir, "assets", "app-AbCdEf12.js");
  const wasmPath = path.join(dir, "assets", "pdfjs-6.5.438", "wasm", "openjpeg.wasm");
  const webpPath = path.join(dir, "assets", "photo.webp");

  await writeFile(jsPath, jsContent);
  await writeFile(wasmPath, wasmContent);
  await writeFile(webpPath, webpContent);
  await writeFile(
    path.join(dir, ".vite", "manifest.json"),
    JSON.stringify({ "index.html": { file: "assets/app-AbCdEf12.js", isEntry: true } }),
  );

  const jsStat = await stat(jsPath);
  const wasmStat = await stat(wasmPath);
  const webpStat = await stat(webpPath);
  const fakeDcz = Buffer.from("dcz-wire-bytes");

  const server = http.createServer(async (request, response) => {
    if (request.url === "/dcz") {
      response.setHeader("Vary", "Accept-Encoding, Available-Dictionary");
      await sendResolvedFile(request, response, { path: jsPath, metadata: jsStat }, {
        cacheControl: "private, max-age=31536000, immutable, no-transform",
        dictionaryBody: fakeDcz,
      });
      return;
    }
    if (request.url === "/js") {
      await sendResolvedFile(request, response, { path: jsPath, metadata: jsStat }, {
        cacheControl: "public, max-age=31536000, immutable",
      });
      return;
    }
    if (request.url === "/wasm") {
      await sendResolvedFile(request, response, { path: wasmPath, metadata: wasmStat });
      return;
    }
    if (request.url === "/webp") {
      await sendResolvedFile(request, response, { path: webpPath, metadata: webpStat });
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;

  // 1. Compressible JS file with br & 304 & HEAD.
  const brJs = await rawRequest(port, "/js", { headers: { "Accept-Encoding": "br, gzip" } });
  assert.equal(brJs.status, 200);
  assert.equal(brJs.headers["content-encoding"], "br");
  assert.equal(brJs.headers.vary, "Accept-Encoding");
  assert.match(brJs.headers.etag, /^W\/"[0-9a-f]+-[0-9a-f]+-br"$/);
  assert.deepEqual(decodeBody(brJs.body, "br"), jsContent);

  const revalidatedJs = await rawRequest(port, "/js", {
    headers: { "Accept-Encoding": "br, gzip", "If-None-Match": brJs.headers.etag },
  });
  assert.equal(revalidatedJs.status, 304);
  assert.equal(revalidatedJs.headers.etag, brJs.headers.etag);

  const headJs = await rawRequest(port, "/js", { method: "HEAD", headers: { "Accept-Encoding": "br" } });
  assert.equal(headJs.status, 200);
  assert.equal(headJs.headers["content-encoding"], "br");
  assert.equal(headJs.headers["content-length"], brJs.headers["content-length"]);
  assert.equal(headJs.body.byteLength, 0);

  // 2. Identity JS file keeps original ETag format.
  const idJs = await rawRequest(port, "/js");
  assert.equal(idJs.status, 200);
  assert.equal(idJs.headers["content-encoding"], undefined);
  assert.match(idJs.headers.etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.deepEqual(idJs.body, jsContent);

  // 3. Range request (206) is NEVER compressed.
  const ranged = await rawRequest(port, "/js", {
    headers: { "Accept-Encoding": "zstd, br, gzip", Range: "bytes=0-15" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers["content-encoding"], undefined);
  assert.equal(ranged.headers["cache-control"], "no-store");
  assert.deepEqual(ranged.body, jsContent.subarray(0, 16));

  // 4. dcz takes priority over zstd/br/gzip and preserves Vary.
  const dcz = await rawRequest(port, "/dcz", { headers: { "Accept-Encoding": "zstd, br, gzip, dcz" } });
  assert.equal(dcz.status, 200);
  assert.equal(dcz.headers["content-encoding"], "dcz");
  assert.equal(dcz.headers.vary, "Accept-Encoding, Available-Dictionary");
  assert.deepEqual(dcz.body, fakeDcz);

  // 5. .wasm compresses; .webp is NEVER compressed.
  const wasmRes = await rawRequest(port, "/wasm", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers["content-encoding"], "gzip");
  assert.deepEqual(decodeBody(wasmRes.body, "gzip"), wasmContent);

  const webpRes = await rawRequest(port, "/webp", { headers: { "Accept-Encoding": "zstd, br, gzip" } });
  assert.equal(webpRes.status, 200);
  assert.equal(webpRes.headers["content-encoding"], undefined);
  assert.equal(webpRes.headers.vary, undefined);
  assert.deepEqual(webpRes.body, webpContent);

  // 6. serveStatic marks assets/pdfjs-6.5.438/* as immutable and compresses its .wasm assets.
  const staticServer = http.createServer(async (request, response) => {
    if (!await serveStatic(request, response, new URL(request.url, "http://localhost"))) {
      response.writeHead(404).end();
    }
  });
  staticServer.listen(0, "127.0.0.1");
  await once(staticServer, "listening");
  t.after(() => {
    staticServer.closeAllConnections();
    staticServer.close();
  });
  const pdfjsRes = await rawRequest(staticServer.address().port, "/assets/pdfjs-6.5.438/wasm/openjpeg.wasm", {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(pdfjsRes.status, 200);
  assert.equal(pdfjsRes.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(pdfjsRes.headers["content-encoding"], "br");
  assert.deepEqual(decodeBody(pdfjsRes.body, "br"), wasmContent);
});

test("FrontSnapshots captures compressed API responses, replays per Accept-Encoding, and renews on compressed 304", loopback, async (t) => {
  const version = "abcdef012345";
  const now = Date.parse("2026-11-04T10:00:00Z");
  let clockNow = now;
  const clock = () => clockNow;

  const payload = {
    index: { complete: true },
    members: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `Representative ${i + 1}` })),
  };
  const rawJson = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  assert.ok(rawJson.byteLength >= MIN_COMPRESS_BYTES);
  const baseEtag = `"${createHash("sha256").update(rawJson).digest("base64url")}"`;

  const api = http.createServer((request, response) => {
    sendJson(request, response, 200, payload, {
      cacheControl: "public, max-age=0",
      cdnCacheControl: "public, max-age=21600, stale-if-error=0",
    });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");

  const state = { ready: true, port: api.address().port };
  const supervisor = {
    get ready() { return state.ready; },
    wake() {},
    acquire: async () => ({ port: state.port, release() {} }),
  };
  const snapshots = new FrontSnapshots({ currentVersion: () => version, clock });
  const { server, agent } = createFront({ supervisor, snapshots });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await snapshots.close();
    agent.destroy();
    server.closeAllConnections();
    server.close();
    api.closeAllConnections();
    api.close();
  });
  const port = server.address().port;

  // 1. Warm the snapshot via a compressed br request to the API child.
  const warm = await rawRequest(port, `/api/directory?v=${version}`, {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(warm.status, 200);
  assert.equal(warm.headers["content-encoding"], "br");
  assert.equal(warm.headers.etag, encodingEtag(baseEtag, "br"));
  assert.deepEqual(decodeBody(warm.body, "br"), rawJson);
  assert.equal(snapshots.entries.size, 1, "compressed API response should be captured");

  // 2. API goes down; snapshot answers gzip, br, identity and 304 cleanly.
  state.ready = false;
  clockNow += 60_000;

  const snapGzip = await rawRequest(port, `/api/directory?v=${version}`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(snapGzip.status, 200);
  assert.equal(snapGzip.headers[SNAPSHOT_HEADER.toLowerCase()], "stored; age=60");
  assert.equal(snapGzip.headers["content-encoding"], "gzip");
  assert.equal(snapGzip.headers.etag, encodingEtag(baseEtag, "gzip"));
  assert.deepEqual(decodeBody(snapGzip.body, "gzip"), rawJson);

  const snapIdentity = await rawRequest(port, `/api/directory?v=${version}`);
  assert.equal(snapIdentity.status, 200);
  assert.equal(snapIdentity.headers[SNAPSHOT_HEADER.toLowerCase()], "stored; age=60");
  assert.equal(snapIdentity.headers["content-encoding"], undefined);
  assert.equal(snapIdentity.headers.etag, baseEtag);
  assert.deepEqual(snapIdentity.body, rawJson);

  const snap304 = await rawRequest(port, `/api/directory?v=${version}`, {
    headers: { "Accept-Encoding": "br", "If-None-Match": warm.headers.etag },
  });
  assert.equal(snap304.status, 304);
  assert.equal(snap304.headers.etag, warm.headers.etag);

  // 3. API returns 304 with encoded ETag -> renews snapshot timestamp.
  state.ready = true;
  clockNow += 5 * 3600_000;
  const api304 = await rawRequest(port, `/api/directory?v=${version}`, {
    headers: { "Accept-Encoding": "br", "If-None-Match": warm.headers.etag },
  });
  assert.equal(api304.status, 304);
  assert.equal(snapshots.entries.get(`/api/directory?v=${version}`).meta.storedAt, clockNow);
});

test("large response compression does not block concurrent requests", loopback, async (t) => {
  let seed = 1;
  const noisy = Array.from({ length: 400000 }, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed.toString(36) + seed.toString(16);
  });
  const server = http.createServer((request, response) => {
    if (request.url === "/big") {
      sendJson(request, response, 200, { items: noisy }, { responseLimitBytes: 64 * 1024 * 1024 });
    } else {
      sendJson(request, response, 200, { ok: true });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;

  const big = rawRequest(port, "/big", { headers: { "Accept-Encoding": "br" } });
  const startedAt = performance.now();
  let smallDoneAt = 0;
  const small = rawRequest(port, "/small").then((result) => {
    smallDoneAt = performance.now();
    return result;
  });
  const [bigResponse, smallResponse] = await Promise.all([big, small]);
  const bigDoneAt = performance.now();
  assert.equal(bigResponse.status, 200);
  assert.equal(bigResponse.headers["content-encoding"], "br");
  assert.equal(smallResponse.status, 200);
  assert.ok(decodeBody(bigResponse.body, "br").byteLength > 4 * 1024 * 1024);
  assert.ok(
    smallDoneAt < bigDoneAt,
    `small request finished at ${(smallDoneAt - startedAt).toFixed(0)} ms, after the large one at ${(bigDoneAt - startedAt).toFixed(0)} ms`,
  );
});
