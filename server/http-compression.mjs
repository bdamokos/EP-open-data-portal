import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";

export const MIN_COMPRESS_BYTES = 512;

export const zstdSupported =
  typeof zlib.zstdCompressSync === "function" &&
  typeof zlib.zstdDecompressSync === "function";

export const SUPPORTED_ENCODINGS = Object.freeze(
  zstdSupported ? ["br", "zstd", "gzip"] : ["br", "gzip"],
);

export const COMPRESSIBLE_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".xml",
  ".txt",
  ".wasm",
  ".bcmap",
  ".map",
  ".vtt",
  ".srt",
]);

const BINARY_COMPRESSIBLE_EXTENSIONS = new Set([".wasm", ".bcmap"]);

const SIDECAR_EXTENSIONS = Object.freeze({
  zstd: ".zst",
  br: ".br",
  gzip: ".gz",
});

const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const QVALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

export function isCompressibleExtension(extension) {
  return COMPRESSIBLE_EXTENSIONS.has(String(extension || "").toLowerCase());
}

/**
 * Parses an RFC 9110 Accept-Encoding header and returns the highest-priority
 * encoding from `supported` (default: zstd > br > gzip), or `null` for identity.
 */
export function negotiateEncoding(acceptEncodingHeader, supported = SUPPORTED_ENCODINGS) {
  if (!acceptEncodingHeader) return null;
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(", ")
    : String(acceptEncodingHeader);
  if (!raw.trim()) return null;

  const explicit = new Map();
  let wildcardQ = null;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(";");
    const coding = segments[0].trim().toLowerCase();
    if (!coding || (coding !== "*" && !TOKEN_PATTERN.test(coding))) continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq < 0) {
        valid = false;
        break;
      }
      const key = param.slice(0, eq).trim().toLowerCase();
      const value = param.slice(eq + 1).trim();
      if (key === "q") {
        if (!QVALUE_PATTERN.test(value)) {
          valid = false;
          break;
        }
        q = Number(value);
      }
    }
    if (!valid) continue;

    if (coding === "*") {
      wildcardQ = wildcardQ === null ? q : (wildcardQ === 0 || q === 0 ? 0 : Math.max(wildcardQ, q));
    } else {
      const prev = explicit.get(coding);
      if (prev === undefined) {
        explicit.set(coding, q);
      } else {
        explicit.set(coding, prev === 0 || q === 0 ? 0 : Math.max(prev, q));
      }
    }
  }

  let bestEncoding = null;
  let bestQ = 0;
  for (const encoding of supported) {
    const q = explicit.has(encoding)
      ? explicit.get(encoding)
      : (wildcardQ !== null ? wildcardQ : 0);
    if (q > bestQ) {
      bestQ = q;
      bestEncoding = encoding;
    }
  }

  if (bestEncoding && explicit.has("identity") && explicit.get("identity") > bestQ) {
    return null;
  }

  return bestEncoding;
}

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const zstdCompressAsync = zstdSupported ? promisify(zlib.zstdCompress) : null;

// Compression runs on libuv's threadpool so large bodies never stall the event loop.
async function zstdCompress(buffer, level) {
  if (!zstdSupported) return null;
  const levelKey = zlib.constants?.ZSTD_c_compressionLevel;
  const options = levelKey !== undefined ? { params: { [levelKey]: level } } : undefined;
  return zstdCompressAsync(buffer, options);
}

function brotliCompress(buffer, quality, mode) {
  return brotliCompressAsync(buffer, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_MODE]: mode,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.byteLength,
    },
  });
}

/**
 * Fast compression for dynamic /api/* JSON responses (resolves to `null` for
 * an unsupported encoding).
 */
export async function compressDynamic(buffer, encoding) {
  if (encoding === "zstd") {
    return zstdCompress(buffer, 3);
  }
  if (encoding === "br") {
    return brotliCompress(buffer, 5, zlib.constants.BROTLI_MODE_TEXT);
  }
  if (encoding === "gzip") {
    return gzipAsync(buffer, { level: 6 });
  }
  return null;
}

/**
 * Higher-ratio compression for static files (cached in memory).
 */
export async function compressStatic(buffer, encoding, { extension = "" } = {}) {
  if (encoding === "zstd") {
    return zstdCompress(buffer, 9);
  }
  if (encoding === "br") {
    const mode = BINARY_COMPRESSIBLE_EXTENSIONS.has(String(extension).toLowerCase())
      ? zlib.constants.BROTLI_MODE_GENERIC
      : zlib.constants.BROTLI_MODE_TEXT;
    return brotliCompress(buffer, 9, mode);
  }
  if (encoding === "gzip") {
    return gzipAsync(buffer, { level: 9 });
  }
  return null;
}

/**
 * Decompresses a response body with an optional upper byte bound.
 * Returns `null` for unsupported encodings or invalid/oversized payloads.
 */
export function decompressBody(buffer, encoding, { maxBytes } = {}) {
  const normalized = String(encoding || "").trim().toLowerCase();
  const options = Number.isFinite(maxBytes) ? { maxOutputLength: maxBytes } : undefined;
  try {
    let decoded = null;
    if (normalized === "zstd") {
      if (!zstdSupported) return null;
      decoded = zlib.zstdDecompressSync(buffer, options);
    } else if (normalized === "br") {
      decoded = zlib.brotliDecompressSync(buffer, options);
    } else if (normalized === "gzip") {
      decoded = zlib.gunzipSync(buffer, options);
    } else {
      return null;
    }
    if (Number.isFinite(maxBytes) && decoded.byteLength > maxBytes) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Appends an encoding suffix inside the quotes of an ETag (preserving weak prefix).
 * Returns `baseEtag` unchanged when `encoding` is falsy.
 */
export function encodingEtag(baseEtag, encoding) {
  if (!encoding || !baseEtag || !baseEtag.endsWith('"')) return baseEtag;
  return `${baseEtag.slice(0, -1)}-${encoding}"`;
}

function stripWeak(tag) {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

/**
 * RFC 9110 §13.1.2 If-None-Match evaluation (supports `*`, comma-separated lists,
 * and weak comparison).
 */
export function matchesIfNoneMatch(header, etag) {
  if (!header || !etag) return false;
  const raw = Array.isArray(header) ? header.join(", ") : String(header);
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const target = stripWeak(etag);
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i <= trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' && trimmed[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    } else if ((!inQuotes && ch === ",") || i === trimmed.length) {
      const candidate = trimmed.slice(start, i).trim();
      start = i + 1;
      if (candidate && stripWeak(candidate) === target) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Merges `token` into the response's `Vary` header without overwriting or
 * duplicating existing tokens.
 */
export function appendVary(response, token) {
  const existing = typeof response.getHeader === "function" ? response.getHeader("Vary") : undefined;
  if (!existing) {
    response.setHeader("Vary", token);
    return;
  }
  const raw = Array.isArray(existing) ? existing.join(", ") : String(existing);
  const tokens = raw.split(",").map((part) => part.trim()).filter(Boolean);
  const needle = token.toLowerCase();
  if (tokens.some((part) => part === "*" || part.toLowerCase() === needle)) {
    return;
  }
  tokens.push(token);
  response.setHeader("Vary", tokens.join(", "));
}

/**
 * Bounded in-memory LRU cache for compressed static assets, with optional
 * pre-compressed sidecar (.zst / .br / .gz) loading from disk.
 */
export class StaticCompressionCache {
  constructor({ maxBytes = 16 * 1024 * 1024, maxEntryBytes = 4 * 1024 * 1024 } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntryBytes = Math.min(maxEntryBytes, maxBytes);
    this.entries = new Map();
    this.inFlight = new Map();
    this.totalBytes = 0;
  }

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.totalBytes;
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  #cacheKey(file, encoding) {
    return `${file.path}\0${Math.trunc(file.metadata.mtimeMs)}\0${file.metadata.size}\0${encoding}`;
  }

  #get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  #set(key, entry) {
    if (entry.size > this.maxEntryBytes || this.maxBytes <= 0) return;
    const previous = this.entries.get(key);
    if (previous) {
      this.totalBytes -= previous.size;
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    this.totalBytes += entry.size;
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.size;
    }
  }

  async #readSidecar(file, encoding) {
    const sidecarExt = SIDECAR_EXTENSIONS[encoding];
    if (!sidecarExt) return null;
    const sidecarPath = `${file.path}${sidecarExt}`;
    try {
      const info = await stat(sidecarPath);
      if (
        !info.isFile() ||
        info.size <= 0 ||
        info.size >= file.metadata.size ||
        info.mtimeMs < file.metadata.mtimeMs - 1000
      ) {
        return null;
      }
      return await readFile(sidecarPath);
    } catch {
      return null;
    }
  }

  async getOrCompress(file, encoding, { extension = "" } = {}) {
    const key = this.#cacheKey(file, encoding);
    const cached = this.#get(key);
    if (cached) {
      return cached.buffer;
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const work = (async () => {
      const sidecar = await this.#readSidecar(file, encoding);
      if (sidecar && sidecar.byteLength < file.metadata.size) {
        this.#set(key, { buffer: sidecar, size: sidecar.byteLength });
        return sidecar;
      }
      const raw = await readFile(file.path);
      const compressed = await compressStatic(raw, encoding, { extension });
      if (compressed && compressed.byteLength < raw.byteLength) {
        this.#set(key, { buffer: compressed, size: compressed.byteLength });
        return compressed;
      }
      this.#set(key, { buffer: null, size: 64 });
      return null;
    })();

    this.inFlight.set(key, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(key);
    }
  }
}

export const staticCompressionCache = new StaticCompressionCache();
