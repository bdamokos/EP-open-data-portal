export function browserNotices(moduleIds: Iterable<string>, root: string, options?: {includeViteRuntime?: boolean; includePdfAssets?: boolean}): string;
export function collectThirdPartyPackages(moduleIds: Iterable<string>, root: string): Set<string>;
export function chunkBrowserNotices(chunk: {moduleIds: Iterable<string>; isEntry?: boolean}, root: string): string;
