import { mkdir, readFile, writeFile, unlink, stat, readdir, copyFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import { type StorageDriver } from '../storage';
import { validateKey, StorageKeyError } from '../storage';

export class LocalStorageDriver implements StorageDriver {
  constructor(private root: string) {}

  private resolve(key: string): string {
    validateKey(key);
    const path = normalize(join(this.root, key));
    if (!path.startsWith(normalize(this.root) + sep) && path !== normalize(this.root)) {
      throw new Error(`Path traversal blocked: ${key}`);
    }
    return path;
  }

  async put(key: string, data: string | Uint8Array): Promise<void> {
    const path = this.resolve(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const path = this.resolve(key);
    try {
      return new Uint8Array(await readFile(path));
    } catch (error) {
      if (error instanceof StorageKeyError) throw error;
      return null;
    }
  }

  async getText(key: string): Promise<string | null> {
    const path = this.resolve(key);
    try {
      return await readFile(path, 'utf-8');
    } catch (error) {
      if (error instanceof StorageKeyError) throw error;
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    const path = this.resolve(key);
    try {
      await unlink(path);
    } catch (error) {
      if (error instanceof StorageKeyError) throw error;
      // already gone
    }
  }

  async exists(key: string): Promise<boolean> {
    const path = this.resolve(key);
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (error instanceof StorageKeyError) throw error;
      return false;
    }
  }

  async list(prefix = ''): Promise<string[]> {
    const results: string[] = [];
    const walk = async (dir: string, base: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(`${dir}/${entry.name}`, rel);
        } else {
          if (!prefix || rel.startsWith(prefix)) results.push(rel);
        }
      }
    };
    await walk(this.root, '');
    return results.sort();
  }

  async copy(from: string, to: string): Promise<void> {
    const src = this.resolve(from);
    const dst = this.resolve(to);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }

  async size(key: string): Promise<number | null> {
    const path = this.resolve(key);
    try {
      const s = await stat(path);
      return s.size;
    } catch (error) {
      if (error instanceof StorageKeyError) throw error;
      return null;
    }
  }
}
