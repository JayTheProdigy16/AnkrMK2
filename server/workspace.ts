// Read-only access to a workspace for the UI's artifacts pane.
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type { FileContent, FileEntry } from './types.ts';
import { inside } from './tools.ts';

const MAX_FILES = 500;
const MAX_TEXT = 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;

const IMAGE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

export async function listWorkspace(root: string): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const walk = async (dir: string, depth: number) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= MAX_FILES || e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) { if (depth < 6) await walk(full, depth + 1); }
      else if (e.isFile()) {
        const st = await stat(full);
        out.push({ path: relative(root, full), size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  await walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

export async function readWorkspaceFile(root: string, path: string): Promise<FileContent> {
  const full = await inside(root, path);
  const st = await stat(full);
  if (!st.isFile()) throw new Error('not a file');
  const ext = extname(full).toLowerCase();
  if (IMAGE[ext]) {
    if (st.size > MAX_IMAGE) return { path, size: st.size, mime: IMAGE[ext] };
    return { path, size: st.size, mime: IMAGE[ext], dataUrl: `data:${IMAGE[ext]};base64,${(await readFile(full)).toString('base64')}` };
  }
  const buf = await readFile(full);
  const head = buf.subarray(0, MAX_TEXT);
  // NUL bytes in the first few KB: treat as binary.
  if (head.subarray(0, 8192).includes(0)) return { path, size: st.size, mime: 'application/octet-stream' };
  return { path, size: st.size, mime: 'text/plain', text: head.toString('utf8'), truncated: buf.length > MAX_TEXT };
}
