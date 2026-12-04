export interface ThirdPartyPackageEntry {
  pkg: {name: string; version: string; license?: string};
  directory: string;
}
export interface BrowserNoticesOptions {
  includeViteRuntime?: boolean;
  includePdfAssets?: boolean | 'if-bundled';
}
export interface BrowserNoticeChunk {
  moduleIds?: Iterable<string>;
  modules?: Record<string, unknown>;
  isEntry?: boolean;
}
export function collectThirdPartyPackages(moduleIds: Iterable<string>): Map<string, ThirdPartyPackageEntry>;
export function browserNotices(moduleIds: Iterable<string>, root: string, options?: BrowserNoticesOptions): string;
export function chunkBrowserNotices(chunk: BrowserNoticeChunk, root: string): string;
