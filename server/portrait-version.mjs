// Independent of JSON API contracts. Bump only when the image endpoint changes.
// 3: card 360x420, optional size=thumb and f=avif. Versions 1 (original) and 2 still answer.
export const PORTRAIT_VERSION = 3;
export const LEGACY_PORTRAIT_VERSIONS = Object.freeze([1, 2]);
const PORTRAIT_URL = /^(?:(?:\.\/)*|\/)api\/portrait\/[1-9][0-9]*$/;
export function versionedPortraitUrl(url, {size, avif = false} = {}) {
  if (!PORTRAIT_URL.test(url)) return url;
  const query = [`v=${PORTRAIT_VERSION}`];
  if (size === 'thumb') query.push('size=thumb');
  if (avif) query.push('f=avif');
  return `${url}${url.includes('?') ? '&' : '?'}${query.join('&')}`;
}
