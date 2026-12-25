import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode });
  renameSync(tmp, path);
}

export function writeJsonAtomic(path: string, data: unknown, mode = 0o600): void {
  writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, mode);
}
