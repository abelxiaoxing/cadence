export function auditNotices(
  root: string,
  emitted?: { name: string; modules: string[] }[],
  emittedBodies?: ReadonlyMap<string, Buffer>,
): { families: number; modules: number; notices: number; fonts: number };
