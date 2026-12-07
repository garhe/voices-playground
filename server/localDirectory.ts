import { lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

export async function realDirectory(directory: string): Promise<string> {
  if (!path.isAbsolute(directory)) throw new Error('Enter an absolute local directory path.');
  const resolved = path.resolve(directory);
  if (path.parse(resolved).root === resolved) throw new Error('A drive root cannot be used.');
  const stat = await lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(resolved)).toLowerCase() !== resolved.toLowerCase())
    throw new Error(`Use a real directory without links or junctions: ${resolved}`);
  return resolved;
}

export async function saveNewOutputFile(directory: string, file: string, bytes: () => Buffer | Promise<Buffer>) {
  const target = path.join(directory, file);
  let created = false;
  try {
    const handle = await open(target, 'wx', 0o600);
    created = true;
    try { await handle.writeFile(await bytes()); }
    finally { await handle.close(); }
    return { file, path: target };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    let detail = code === 'EEXIST' ? 'A file already exists with this name; it was not overwritten.'
      : `Could not save this file${code ? ` (${code})` : ''}. Check that the destination is writable.`;
    if (created) {
      try { await unlink(target); }
      catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') detail += ` A partial file may remain at ${target}.`;
      }
    }
    return { file, error: detail };
  }
}
