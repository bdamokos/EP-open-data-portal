import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const dictionaryFile = ".vite/entry-dictionary.json";
export const dictionaryDirectory = ".vite/dictionaries";
export const entryAsset = /^assets\/index-[A-Za-z0-9_-]{8,}\.js$/;
export const dictionaryAsset = /^assets\/([A-Za-z0-9_.+-]+)-[A-Za-z0-9_-]{8,}\.(js|css)$/;
export const minDictionaryAssetBytes = 16 * 1024;
export const maxEntryBytes = 2 * 1024 * 1024;
export const maxDictionaryFileBytes = 256 * 1024;
export const maxVariantBytes = 512 * 1024;
export const maxTotalDictionaryBytes = 16 * 1024 * 1024;
export const minRetentionDays = 7;
export const dczMagic = Buffer.from("5e2a4d1820000000", "hex");
export const sha256 = (body) => createHash("sha256").update(body).digest();

const dictionariesByRoot = new Map();

export function dictionaryAssetInfo(asset) {
  const match = dictionaryAsset.exec(asset);
  if (!match) return null;
  const [, name, ext] = match;
  const matchPattern = `/assets/${name}-*.${ext}`;
  const matchDest = ext === "css" ? "style" : "script";
  return {
    family: `${name}.${ext}`,
    match: matchPattern,
    matchDest,
    useAsDictionary: `match="${matchPattern}", match-dest=("${matchDest}")`,
  };
}

function withinDirectory(candidate, directory) {
  return candidate === directory || candidate.startsWith(`${directory}${path.sep}`);
}

function parseDczWire(wire, expectedSha256) {
  if (
    !Buffer.isBuffer(wire) ||
    wire.length <= 40 ||
    wire.length > maxVariantBytes ||
    !wire.subarray(0, 8).equals(dczMagic) ||
    sha256(wire).toString("hex") !== expectedSha256
  ) {
    return null;
  }
  return { wire, hash: `:${wire.subarray(8, 40).toString("base64")}:` };
}

async function loadVariant(root, variant, remainingBytes) {
  if (!variant || typeof variant !== "object" || typeof variant.sha256 !== "string") return null;
  let wire;
  if (typeof variant.file === "string") {
    const dictRoot = path.resolve(root, dictionaryDirectory);
    const resolved = path.resolve(root, variant.file);
    if (!withinDirectory(resolved, dictRoot) || resolved === dictRoot) return null;
    try {
      const info = await stat(resolved);
      if (!info.isFile() || info.size <= 40 || info.size > maxVariantBytes || info.size > remainingBytes) {
        return null;
      }
      wire = await readFile(resolved);
    } catch {
      return null;
    }
  } else if (typeof variant.body === "string") {
    wire = Buffer.from(variant.body, "base64");
    if (wire.length > remainingBytes) return null;
  } else {
    return null;
  }
  const parsed = parseDczWire(wire, variant.sha256);
  if (!parsed) return null;
  if (typeof variant.dictionary === "string" && variant.dictionary !== parsed.hash) return null;
  return parsed;
}

async function verifyAssetDigest(root, asset, expectedSha256) {
  const resolved = path.resolve(root, asset);
  if (!withinDirectory(resolved, root)) return false;
  try {
    const info = await stat(resolved);
    if (!info.isFile() || info.size === 0 || info.size > maxEntryBytes) return false;
    const body = await readFile(resolved);
    return sha256(body).toString("hex") === expectedSha256;
  } catch {
    return false;
  }
}

async function readDictionaries(root) {
  try {
    const filename = path.join(root, dictionaryFile);
    const info = await stat(filename);
    if (!info.isFile() || info.size > maxDictionaryFileBytes) return null;
    const record = JSON.parse(await readFile(filename, "utf8"));
    if (!record || typeof record !== "object") return null;

    const map = new Map();
    let totalBytes = 0;

    // Backwards-compatible v1 single-asset format ({ asset, sha256, variant? }).
    if (typeof record.asset === "string" && typeof record.sha256 === "string") {
      const assetInfo = dictionaryAssetInfo(record.asset);
      if (!assetInfo) return null;
      if (!await verifyAssetDigest(root, record.asset, record.sha256)) return null;
      const variants = new Map();
      if (record.variant) {
        const parsed = await loadVariant(root, record.variant, maxTotalDictionaryBytes);
        if (parsed) {
          variants.set(parsed.hash, parsed.wire);
          totalBytes += parsed.wire.length;
        }
      }
      map.set(record.asset, { useAsDictionary: assetInfo.useAsDictionary, variants });
      return map;
    }

    // v2 multi-asset, multi-version format ({ version: 2, assets: { [asset]: { sha256, variants } } }).
    if (record.version === 2 && record.assets && typeof record.assets === "object" && !Array.isArray(record.assets)) {
      for (const [asset, entry] of Object.entries(record.assets)) {
        if (!entry || typeof entry !== "object" || typeof entry.sha256 !== "string") continue;
        const assetInfo = dictionaryAssetInfo(asset);
        if (!assetInfo) continue;
        if (!await verifyAssetDigest(root, asset, entry.sha256)) continue;
        const variants = new Map();
        if (Array.isArray(entry.variants)) {
          for (const variant of entry.variants) {
            const remaining = maxTotalDictionaryBytes - totalBytes;
            if (remaining <= 40) break;
            const parsed = await loadVariant(root, variant, remaining);
            if (parsed && !variants.has(parsed.hash)) {
              variants.set(parsed.hash, parsed.wire);
              totalBytes += parsed.wire.length;
            }
          }
        }
        map.set(asset, { useAsDictionary: assetInfo.useAsDictionary, variants });
      }
      return map.size > 0 ? map : null;
    }

    return null;
  } catch {
    return null;
  }
}

function acceptsDcz(value) {
  const offered = String(value ?? "").split(",").map((part) => part.trim())
    .filter((part) => /^dcz(?:[;\s]|$)/i.test(part));
  if (offered.length !== 1) return false;
  const match = /^dcz(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(offered[0]);
  return !!match && (match[1] === undefined || Number(match[1]) > 0);
}

export async function entryDictionary(root, assetFile, request, url, response) {
  const asset = url.pathname.slice(1);
  if (!dictionaryAsset.test(asset)) return undefined;
  if (!dictionariesByRoot.has(root)) {
    // The optional artifact and the build are immutable for this process.
    dictionariesByRoot.set(root, readDictionaries(root));
  }
  const dictionaries = await dictionariesByRoot.get(root);
  const record = dictionaries?.get(asset);
  if (!record || path.resolve(root, asset) !== assetFile.path) return undefined;

  response.setHeader("Vary", "Accept-Encoding, Available-Dictionary");
  response.setHeader("Use-As-Dictionary", record.useAsDictionary);

  const headers = request.headers;
  // The private gateway sets X-Forwarded-Proto from the configured HTTPS origin.
  if (
    (!request.socket?.encrypted && headers["x-forwarded-proto"] !== "https") ||
    url.search ||
    headers.authorization !== undefined ||
    headers.cookie !== undefined ||
    headers.range !== undefined ||
    headers["if-range"] !== undefined ||
    (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin")
  ) {
    return undefined;
  }

  const hash = headers["available-dictionary"];
  if (typeof hash !== "string" || !acceptsDcz(headers["accept-encoding"])) {
    return undefined;
  }
  return record.variants.get(hash.trim());
}
