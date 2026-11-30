import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const dictionaryFile = ".vite/entry-dictionary.json";
export const entryAsset = /^assets\/index-[A-Za-z0-9_-]{8,}\.js$/;
export const maxEntryBytes = 2 * 1024 * 1024;
export const maxDictionaryFileBytes = 256 * 1024;
export const dczMagic = Buffer.from("5e2a4d1820000000", "hex");
export const sha256 = (body) => createHash("sha256").update(body).digest();

const dictionaries = new Map();

async function readDictionary(root, asset, assetFile) {
  try {
    const filename = path.join(root, dictionaryFile);
    const info = await stat(filename);
    if (!info.isFile() || info.size > maxDictionaryFileBytes || assetFile.metadata.size > maxEntryBytes) return null;
    const record = JSON.parse(await readFile(filename, "utf8"));
    if (record.asset !== asset || path.join(root, asset) !== assetFile.path) return null;
    const body = await readFile(assetFile.path);
    if (sha256(body).toString("hex") !== record.sha256) return null;
    if (!record.variant) return {};

    const wire = Buffer.from(record.variant.body, "base64");
    if (wire.length <= 40 || !wire.subarray(0, 8).equals(dczMagic)
      || sha256(wire).toString("hex") !== record.variant.sha256) return {};
    return { wire, hash: `:${wire.subarray(8, 40).toString("base64")}:` };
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
  if (!entryAsset.test(asset)) return undefined;
  const key = path.join(root, asset);
  if (!dictionaries.has(key)) {
    // The optional artifact and the build are immutable for this process.
    dictionaries.set(key, readDictionary(root, asset, assetFile));
  }
  const dictionary = await dictionaries.get(key);
  if (!dictionary) return undefined;
  response.setHeader("Vary", "Accept-Encoding, Available-Dictionary");
  response.setHeader("Use-As-Dictionary", 'match="/assets/index-*.js", match-dest=("script")');

  const headers = request.headers;
  // The private gateway sets X-Forwarded-Proto from the configured HTTPS origin.
  if ((!request.socket?.encrypted && headers["x-forwarded-proto"] !== "https")
      || url.search || headers.authorization !== undefined || headers.cookie !== undefined
      || headers.range !== undefined || headers["if-range"] !== undefined
      || (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin")) return undefined;

  const hash = headers["available-dictionary"];
  return dictionary.wire && typeof hash === "string" && hash.trim() === dictionary.hash
    && acceptsDcz(headers["accept-encoding"]) ? dictionary.wire : undefined;
}
