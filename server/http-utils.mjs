import { createHash } from "node:crypto";

import { config } from "./config.mjs";
import {
  MIN_COMPRESS_BYTES,
  compressDynamic,
  encodingEtag,
  matchesIfNoneMatch,
  negotiateEncoding,
} from "./http-compression.mjs";

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export function setCommonSecurityHeaders(response) {
  if(config.appRevision)response.setHeader('X-Parliament-Explorer-Revision',config.appRevision);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "SAMEORIGIN");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

// One other site may read the API, named by API_READ_ORIGIN. The header goes on every read and
// not only on that site's requests, because a shared cache keeps one copy of each URL.
export function allowCrossOriginRead(request, response) {
  const allowed = config.apiReadOrigin;
  if (!allowed || !["GET", "HEAD", "OPTIONS"].includes(request.method)) return false;
  response.setHeader("Access-Control-Allow-Origin", allowed);
  if (request.method === "OPTIONS") response.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  return request.headers.origin === allowed;
}

export function assertSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) {
    return;
  }

  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new HttpError(403, "origin_rejected", "The request origin is not allowed");
  }

  const forwardedHost = config.trustProxy
    ? String(request.headers["x-forwarded-host"] || "").split(",", 1)[0].trim()
    : "";
  const requestHost = forwardedHost || request.headers.host || "";
  const forwardedProtocol = config.trustProxy
    ? String(request.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim().toLowerCase()
    : "";
  const requestProtocol = forwardedProtocol || (request.socket?.encrypted ? "https" : "http");
  if (
    !requestHost ||
    originUrl.host.toLowerCase() !== requestHost.toLowerCase() ||
    originUrl.protocol !== `${requestProtocol}:`
  ) {
    throw new HttpError(403, "origin_rejected", "The request origin is not allowed");
  }
}

export function sendJson(request, response, status, payload, options = {}) {
  if(response.destroyed||response.writableEnded)return;
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  if (body.byteLength > (options.responseLimitBytes ?? config.jsonResponseLimitBytes)) {
    throw new HttpError(500, "response_too_large", "The generated response is too large");
  }

  const baseEtag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  const encoding = body.byteLength >= MIN_COMPRESS_BYTES
    ? negotiateEncoding(request.headers?.["accept-encoding"])
    : null;
  const ifNoneMatch = request.headers?.["if-none-match"];
  const conditional = status === 200 && (request.method === "GET" || request.method === "HEAD");

  response.statusCode = status;
  setCommonSecurityHeaders(response);
  response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self'");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", options.cacheControl || "no-store");
  response.setHeader("CDN-Cache-Control", options.cdnCacheControl || "no-store");
  response.setHeader("Vary", "Origin, Accept-Encoding");
  if(Number.isFinite(response.explorerStartedAt))response.setHeader('Server-Timing',`app;dur=${Math.max(0,performance.now()-response.explorerStartedAt).toFixed(1)}`);

  const finish = (wireBody, wireEncoding, etag) => {
    if (response.destroyed || response.writableEnded) return;
    response.setHeader("ETag", etag);
    if (conditional && matchesIfNoneMatch(ifNoneMatch, etag)) {
      response.statusCode = 304;
      response.removeHeader("Content-Type");
      response.removeHeader("Content-Length");
      response.end();
      return;
    }
    if (wireEncoding) {
      response.setHeader("Content-Encoding", wireEncoding);
    }
    response.setHeader("Content-Length", wireBody.byteLength);
    if (request.method === "HEAD") {
      response.end();
    } else {
      response.end(wireBody);
    }
  };

  if (!encoding) {
    finish(body, null, baseEtag);
    return;
  }

  const candidateEtag = encodingEtag(baseEtag, encoding);
  if (conditional && matchesIfNoneMatch(ifNoneMatch, candidateEtag)) {
    response.setHeader("ETag", candidateEtag);
    response.statusCode = 304;
    response.removeHeader("Content-Type");
    response.removeHeader("Content-Length");
    response.end();
    return;
  }

  // Compression runs on the threadpool. Callers do not await the result, so the
  // returned promise never rejects: a failed compression falls back to identity.
  return compressDynamic(body, encoding).then(
    (compressed) => compressed && compressed.byteLength < body.byteLength
      ? [compressed, encoding, candidateEtag]
      : [body, null, baseEtag],
    () => [body, null, baseEtag],
  ).then((args) => {
    try {
      finish(...args);
    } catch {
      response.destroy();
    }
  });
}

export function sendError(request, response, error) {
  const status = error instanceof HttpError ? error.status : 500;
  const code = error instanceof HttpError ? error.code : "internal_error";
  const message = error instanceof HttpError ? error.message : "The request could not be completed";
  const retryAfter=Number.isFinite(error.retryAfter)?Math.max(1,Math.ceil(error.retryAfter)):undefined;
  if(retryAfter)response.setHeader('Retry-After',String(retryAfter));
  sendJson(request, response, status, { error: { code, message, ...(retryAfter?{retryAfter,retryAt:Date.now()+retryAfter*1000}:{}) } });
}
