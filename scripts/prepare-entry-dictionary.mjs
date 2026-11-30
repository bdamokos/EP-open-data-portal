import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { dczMagic, dictionaryFile, entryAsset, maxDictionaryFileBytes, maxEntryBytes, sha256 } from "../server/static-dictionary.mjs";

// The frame must decode to the current bytes with the previous dictionary and must not decode without it.
// Runtimes that silently ignore the zstd dictionary option therefore never publish a variant.
function dictionaryFrameVerified(frame, dictionary, body) {
  try {
    if (!zstdDecompressSync(frame, { dictionary }).equals(body)) return false;
  } catch {
    return false;
  }
  try {
    zstdDecompressSync(frame);
    return false;
  } catch {
    return true;
  }
}

async function readEntry(dist) {
  const manifest = JSON.parse(await readFile(path.join(dist, ".vite", "manifest.json"), "utf8"));
  const entry = manifest["index.html"];
  if (entry?.isEntry !== true || !entryAsset.test(entry.file)) {
    throw new Error("Expected a fingerprinted Vite index.html entry.");
  }
  const filename = path.join(dist, entry.file);
  const info = await lstat(filename);
  if (!info.isFile() || info.size === 0 || info.size > maxEntryBytes) {
    throw new Error("Expected an ordinary entry chunk of at most 2 MiB.");
  }
  const body = await readFile(filename);
  return { asset: entry.file, body, hash: sha256(body) };
}

const [dist, previousDist, ...extra] = process.argv.slice(2);
if (!dist || extra.length) throw new Error("Usage: node scripts/prepare-entry-dictionary.mjs DIST [PREVIOUS_DIST]");
const current = await readEntry(dist);
const record = { asset: current.asset, sha256: current.hash.toString("hex") };
const metrics = { asset: current.asset, bytes: current.body.length, sha256: record.sha256 };
if (previousDist) {
  const previous = await readEntry(previousDist);
  if (previous.asset === current.asset && !previous.hash.equals(current.hash)) {
    throw new Error("A fingerprinted URL has different bytes across builds.");
  }
  if (previous.asset !== current.asset && !previous.hash.equals(current.hash)) {
    // These Vite chunks are raw dictionaries. Reject the magic for a trained
    // dictionary so the encoder cannot interpret arbitrary bytes in that format.
    if (previous.body.length >= 4 && previous.body.readUInt32LE(0) === 0xec30a437) {
      throw new Error("Expected a raw dictionary.");
    }
    const compressed = zstdCompressSync(current.body, { dictionary: previous.body, params: {
      [constants.ZSTD_c_compressionLevel]: 12,
      [constants.ZSTD_c_windowLog]: 22,
    } });
    const wire = Buffer.concat([dczMagic, previous.hash, compressed]);
    // Fail closed: publish a variant only when this runtime's zstd really applies the dictionary.
    const verified = dictionaryFrameVerified(compressed, previous.body, current.body);
    metrics.dictionaryFrameVerified = verified;
    const brotli = brotliCompressSync(current.body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
    Object.assign(metrics, { previous: previous.asset, dictionary: `:${previous.hash.toString("base64")}:`,
      brotliBytes: brotli.length, dczBytes: wire.length });
    // Require a material saving against the stronger local Brotli baseline.
    if (verified && brotli.length - wire.length >= 16 * 1024 && wire.length <= brotli.length * 0.85) {
      record.variant = { body: wire.toString("base64"), sha256: sha256(wire).toString("hex") };
      if (Buffer.byteLength(JSON.stringify(record)) + 1 > maxDictionaryFileBytes) delete record.variant;
    }
  }
}

// The release owner supplies only the immediately preceding successful build.
// Replace the sidecar as a unit, including when the new build only registers a
// dictionary. This retires the prior variant without touching release backups.
const destination = path.join(dist, dictionaryFile);
const temporary = `${destination}.${randomUUID()}.tmp`;
try {
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: "wx" });
  await rename(temporary, destination);
} finally {
  await rm(temporary, { force: true });
}
console.log(JSON.stringify({ ...metrics, variantPublished: !!record.variant }));
