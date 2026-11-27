export function sha256(bytes: Uint8Array): string;
export function isDerivedPackageMember(name: string): boolean;
export function archiveBodies(archive: string): Map<string, Buffer>;
export function auditPackage(
  archive: string,
  sourceRoot: string,
  expected: string[],
  provenanceRoot?: string,
  options?: { sourceOnly?: boolean },
): {
  members: string[];
  archiveSha256: string;
  bodyHashes: Record<string, string>;
};
