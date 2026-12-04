import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  dczMagic,
  dictionaryAssetInfo,
  dictionaryDirectory,
  dictionaryFile,
  entryAsset,
  maxDictionaryFileBytes,
  maxEntryBytes,
  maxTotalDictionaryBytes,
  maxVariantBytes,
  minDictionaryAssetBytes,
  minRetentionDays,
  sha256,
} from "../server/static-dictionary.mjs";

const DAY_MS = 86_400_000;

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

async function writeAtomic(destination, data) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

function parseArgs(argv) {
  const positional = [];
  let historyDir = process.env.ENTRY_DICTIONARY_HISTORY_DIR || null;
  let retentionDaysRaw = process.env.ENTRY_DICTIONARY_RETENTION_DAYS || String(minRetentionDays);
  let nowRaw = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--history-dir") {
      if (!argv[i + 1]) throw new Error("Missing value for --history-dir.");
      historyDir = argv[++i];
    } else if (arg === "--retention-days") {
      if (!argv[i + 1]) throw new Error("Missing value for --retention-days.");
      retentionDaysRaw = argv[++i];
    } else if (arg === "--now") {
      if (!argv[i + 1]) throw new Error("Missing value for --now.");
      nowRaw = argv[++i];
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const [dist, ...previousDists] = positional;
  if (!dist) {
    throw new Error(
      "Usage: node scripts/prepare-entry-dictionary.mjs DIST [PREVIOUS_DIST...] [--history-dir DIR] [--retention-days N] [--now ISO]",
    );
  }

  if (!/^\d+$/.test(String(retentionDaysRaw))) {
    throw new Error(`--retention-days must be an integer >= ${minRetentionDays}.`);
  }
  const retentionDays = Number(retentionDaysRaw);
  if (!Number.isSafeInteger(retentionDays) || retentionDays < minRetentionDays) {
    throw new Error(`--retention-days must be at least ${minRetentionDays} days.`);
  }

  const nowMs = nowRaw ? Date.parse(nowRaw) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid --now timestamp: ${nowRaw}`);
  }

  return {
    dist,
    previousDists,
    historyDir,
    retentionDays,
    nowMs,
    nowIso: new Date(nowMs).toISOString(),
  };
}

async function readBuildAssets(dist) {
  const manifest = JSON.parse(await readFile(path.join(dist, ".vite", "manifest.json"), "utf8"));
  const entry = manifest["index.html"];
  if (entry?.isEntry !== true || !entryAsset.test(entry.file)) {
    throw new Error("Expected a fingerprinted Vite index.html entry.");
  }

  const candidateAssets = new Set([entry.file]);
  for (const item of Object.values(manifest)) {
    if (!item || typeof item !== "object") continue;
    for (const name of [
      item.file,
      ...(Array.isArray(item.css) ? item.css : []),
      ...(Array.isArray(item.assets) ? item.assets : []),
    ]) {
      if (typeof name === "string" && dictionaryAssetInfo(name)) {
        candidateAssets.add(name);
      }
    }
  }

  const byFamily = new Map();
  for (const asset of [...candidateAssets].sort()) {
    const assetInfo = dictionaryAssetInfo(asset);
    if (!assetInfo) continue;
    const isEntry = asset === entry.file;
    const filename = path.join(dist, asset);
    let info;
    try {
      info = await lstat(filename);
    } catch {
      if (isEntry) throw new Error("Expected an ordinary entry chunk of at most 2 MiB.");
      continue;
    }
    if (!info.isFile() || info.size === 0 || info.size > maxEntryBytes) {
      if (isEntry) throw new Error("Expected an ordinary entry chunk of at most 2 MiB.");
      continue;
    }
    if (!isEntry && info.size < minDictionaryAssetBytes) continue;

    const body = await readFile(filename);
    const hash = sha256(body);
    byFamily.set(assetInfo.family, {
      ...assetInfo,
      asset,
      body,
      hash,
      sha256: hash.toString("hex"),
      isEntry,
    });
  }

  if (!byFamily.has("index.js")) {
    throw new Error("Expected an ordinary entry chunk of at most 2 MiB.");
  }
  return byFamily;
}

async function loadHistory(historyDir) {
  const indexPath = path.join(historyDir, "index.json");
  try {
    const raw = JSON.parse(await readFile(indexPath, "utf8"));
    if (raw?.version === 1 && Array.isArray(raw.entries)) {
      return raw.entries.filter(
        (item) =>
          item &&
          typeof item.family === "string" &&
          typeof item.asset === "string" &&
          typeof item.sha256 === "string" &&
          typeof item.recordedAt === "string" &&
          Number.isFinite(Date.parse(item.recordedAt)),
      );
    }
  } catch {
    // Missing or unreadable history starts fresh.
  }
  return [];
}

async function readHistoryBlob(historyDir, sha256Hex) {
  const blobPath = path.join(historyDir, "blobs", `${sha256Hex}.bin`);
  try {
    const info = await lstat(blobPath);
    if (!info.isFile() || info.size === 0 || info.size > maxEntryBytes) return null;
    const body = await readFile(blobPath);
    const hash = sha256(body);
    if (hash.toString("hex") !== sha256Hex) return null;
    return { body, hash };
  } catch {
    return null;
  }
}

function retainPredecessors(entries, currentSha256, cutoffMs) {
  const distinct = new Map();
  for (const item of entries) {
    if (item.sha256 === currentSha256) continue;
    const existing = distinct.get(item.sha256);
    if (!existing || Date.parse(item.recordedAt) > Date.parse(existing.recordedAt)) {
      distinct.set(item.sha256, item);
    }
  }
  const sorted = [...distinct.values()].sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));
  return sorted.filter((item, index) => index === 0 || Date.parse(item.recordedAt) >= cutoffMs);
}

async function updateHistory(historyDir, retainedEntries, currentAssets, nowIso) {
  const blobsDir = path.join(historyDir, "blobs");
  await mkdir(blobsDir, { recursive: true });

  const merged = new Map();
  for (const item of retainedEntries) {
    merged.set(`${item.family}\0${item.sha256}`, item);
  }
  for (const asset of currentAssets.values()) {
    const blobPath = path.join(blobsDir, `${asset.sha256}.bin`);
    try {
      await lstat(blobPath);
    } catch {
      await writeAtomic(blobPath, asset.body);
    }
    merged.set(`${asset.family}\0${asset.sha256}`, {
      family: asset.family,
      asset: asset.asset,
      sha256: asset.sha256,
      recordedAt: nowIso,
    });
  }

  const finalEntries = [...merged.values()].sort(
    (a, b) => a.family.localeCompare(b.family) || Date.parse(b.recordedAt) - Date.parse(a.recordedAt),
  );
  await writeAtomic(
    path.join(historyDir, "index.json"),
    `${JSON.stringify({ version: 1, entries: finalEntries }, null, 2)}\n`,
  );

  // Prune unreferenced blobs.
  const referenced = new Set(finalEntries.map((item) => `${item.sha256}.bin`));
  for (const name of await readdir(blobsDir)) {
    if (!referenced.has(name)) {
      await rm(path.join(blobsDir, name), { force: true });
    }
  }
}

const { dist, previousDists, historyDir, retentionDays, nowMs, nowIso } = parseArgs(process.argv.slice(2));
const currentAssets = await readBuildAssets(dist);
const cutoffMs = nowMs - retentionDays * DAY_MS;

// Collect predecessors per family from rolling history and any explicit PREVIOUS_DIST args.
const predecessorsByFamily = new Map();
const addPredecessor = (family, item) => {
  if (!predecessorsByFamily.has(family)) predecessorsByFamily.set(family, new Map());
  const bySha = predecessorsByFamily.get(family);
  if (!bySha.has(item.sha256)) bySha.set(item.sha256, item);
};

const retainedHistoryEntries = [];
if (historyDir) {
  const historyEntries = await loadHistory(historyDir);
  const byFamily = new Map();
  for (const item of historyEntries) {
    if (!byFamily.has(item.family)) byFamily.set(item.family, []);
    byFamily.get(item.family).push(item);
  }
  for (const [family, entries] of byFamily) {
    const current = currentAssets.get(family);
    const kept = retainPredecessors(entries, current?.sha256 ?? null, cutoffMs);
    for (const item of kept) {
      const blob = await readHistoryBlob(historyDir, item.sha256);
      if (!blob) continue;
      retainedHistoryEntries.push(item);
      if (current) {
        addPredecessor(family, {
          asset: item.asset,
          sha256: item.sha256,
          hash: blob.hash,
          body: blob.body,
          recordedAt: item.recordedAt,
        });
      }
    }
  }
}

for (const prevDist of previousDists) {
  const prevAssets = await readBuildAssets(prevDist);
  for (const [family, prev] of prevAssets) {
    if (!currentAssets.has(family)) continue;
    addPredecessor(family, {
      asset: prev.asset,
      sha256: prev.sha256,
      hash: prev.hash,
      body: prev.body,
      recordedAt: null,
    });
  }
}

// Generate and fail-closed verify .dcz variants for every retained predecessor of each asset.
const assetsRecord = {};
const stagedVariants = new Map(); // filename -> Buffer
const assetMetrics = [];
let totalVariantBytes = 0;

for (const current of currentAssets.values()) {
  const brotli = brotliCompressSync(current.body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  const minSaving = current.body.length >= 64 * 1024 ? 16 * 1024 : 4 * 1024;
  const variants = [];
  const predecessors = [...(predecessorsByFamily.get(current.family)?.values() ?? [])];

  for (const previous of predecessors) {
    if (previous.asset === current.asset && previous.sha256 !== current.sha256) {
      throw new Error("A fingerprinted URL has different bytes across builds.");
    }
    if (previous.sha256 === current.sha256) continue;
    // These Vite chunks are raw dictionaries. Reject the magic for a trained
    // dictionary so the encoder cannot interpret arbitrary bytes in that format.
    if (previous.body.length >= 4 && previous.body.readUInt32LE(0) === 0xec30a437) {
      throw new Error("Expected a raw dictionary.");
    }

    const compressed = zstdCompressSync(current.body, {
      dictionary: previous.body,
      params: {
        [constants.ZSTD_c_compressionLevel]: 12,
        [constants.ZSTD_c_windowLog]: 22,
      },
    });
    const wire = Buffer.concat([dczMagic, previous.hash, compressed]);
    // Fail closed: publish a variant only when this runtime's zstd really applies the dictionary.
    const verified = dictionaryFrameVerified(compressed, previous.body, current.body);
    if (
      verified &&
      brotli.length - wire.length >= minSaving &&
      wire.length <= brotli.length * 0.85 &&
      wire.length <= maxVariantBytes &&
      totalVariantBytes + wire.length <= maxTotalDictionaryBytes
    ) {
      const wireSha256 = sha256(wire).toString("hex");
      const filename = `${wireSha256}.dcz`;
      const relFile = `${dictionaryDirectory}/${filename}`;
      if (!stagedVariants.has(filename)) {
        stagedVariants.set(filename, wire);
        totalVariantBytes += wire.length;
      }
      variants.push({
        dictionary: `:${previous.hash.toString("base64")}:`,
        file: relFile,
        sha256: wireSha256,
        previousAsset: previous.asset,
        ...(previous.recordedAt ? { recordedAt: previous.recordedAt } : {}),
      });
    }
  }

  assetsRecord[current.asset] = {
    sha256: current.sha256,
    match: current.match,
    matchDest: current.matchDest,
    variants,
  };
  assetMetrics.push({
    asset: current.asset,
    bytes: current.body.length,
    brotliBytes: brotli.length,
    variantsPublished: variants.length,
  });
}

const record = {
  version: 2,
  retentionDays,
  generatedAt: nowIso,
  assets: assetsRecord,
};

const manifestJson = `${JSON.stringify(record)}\n`;
if (Buffer.byteLength(manifestJson) > maxDictionaryFileBytes) {
  throw new Error(`Dictionary manifest exceeds ${maxDictionaryFileBytes} bytes.`);
}

// Write .dcz sidecars first, then atomically replace .vite/entry-dictionary.json,
// then remove any unreferenced .dcz files.
const dictDirPath = path.join(dist, dictionaryDirectory);
if (stagedVariants.size > 0) {
  await mkdir(dictDirPath, { recursive: true });
  for (const [filename, wire] of stagedVariants) {
    await writeAtomic(path.join(dictDirPath, filename), wire);
  }
}

await writeAtomic(path.join(dist, dictionaryFile), manifestJson);

if (stagedVariants.size > 0) {
  for (const existing of await readdir(dictDirPath)) {
    if (!stagedVariants.has(existing)) {
      await rm(path.join(dictDirPath, existing), { force: true });
    }
  }
} else {
  await rm(dictDirPath, { recursive: true, force: true });
}

if (historyDir) {
  await updateHistory(historyDir, retainedHistoryEntries, currentAssets, nowIso);
}

console.log(
  JSON.stringify({
    version: 2,
    retentionDays,
    assets: assetMetrics,
    totalVariants: stagedVariants.size,
    totalVariantBytes,
    variantPublished: stagedVariants.size > 0,
  }),
);
