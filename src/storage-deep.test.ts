import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  StorageModule, STORAGE_DRIVER, STORAGE_OPTIONS,
  StorageService, MemoryStorageDriver, LocalStorageDriver,
} from './storage.module';
import { validateKey, StorageKeyError, type StorageDriver } from './storage';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('validateKey', () => {
  test('accepts relative keys and rejects absolute or traversal keys', () => {
    expect(validateKey('a/b.txt')).toBe('a/b.txt');
    expect(validateKey('plain')).toBe('plain');
    expect(() => validateKey('/etc/passwd')).toThrow(StorageKeyError);
    expect(() => validateKey('../escape')).toThrow(StorageKeyError);
    expect(() => validateKey('nested/../../escape')).toThrow(StorageKeyError);
    const error = new StorageKeyError('bad');
    expect(error.name).toBe('StorageKeyError');
  });
});

describe('LocalStorageDriver', () => {
  test('put / get / getText / exists / size / delete round-trip', async () => {
    const dir = makeTempDir('orbit-storage-');
    const driver = new LocalStorageDriver(dir);
    expect(await driver.exists('nested/key.txt')).toBe(false);
    expect(await driver.get('nested/key.txt')).toBeNull();
    expect(await driver.getText('nested/key.txt')).toBeNull();
    expect(await driver.size('nested/key.txt')).toBeNull();

    await driver.put('nested/key.txt', 'hello orbit');
    expect(await driver.exists('nested/key.txt')).toBe(true);
    expect(Buffer.from((await driver.get('nested/key.txt'))!).toString()).toBe('hello orbit');
    expect(await driver.getText('nested/key.txt')).toBe('hello orbit');
    expect(await driver.size('nested/key.txt')).toBe(11);

    await driver.delete('nested/key.txt');
    expect(await driver.exists('nested/key.txt')).toBe(false);
    // deleting a missing key is a no-op
    await expect(driver.delete('nested/key.txt')).resolves.toBeUndefined();
  });

  test('put accepts Uint8Array and list walks recursively with prefix filter and sorting', async () => {
    const dir = makeTempDir('orbit-storage-list-');
    const driver = new LocalStorageDriver(dir);
    await driver.put('b.txt', new Uint8Array([1, 2, 3]));
    await driver.put('a/z.txt', 'z');
    await driver.put('a/sub/m.txt', 'm');
    await driver.put('prefix/x.txt', 'x');

    expect(await driver.list()).toEqual(['a/sub/m.txt', 'a/z.txt', 'b.txt', 'prefix/x.txt']);
    expect(await driver.list('a/')).toEqual(['a/sub/m.txt', 'a/z.txt']);
    expect(await driver.list('nope/')).toEqual([]);
    expect(await driver.size('b.txt')).toBe(3);
  });

  test('copy duplicates files across directories and enforces key safety', async () => {
    const dir = makeTempDir('orbit-storage-copy-');
    const driver = new LocalStorageDriver(dir);
    await driver.put('src/file.txt', 'content');
    await driver.copy('src/file.txt', 'dest/deep/copy.txt');
    expect(await driver.getText('dest/deep/copy.txt')).toBe('content');
    await expect(driver.put('/abs.txt', 'x')).rejects.toThrow(StorageKeyError);
    await expect(driver.get('../outside.txt')).rejects.toThrow(StorageKeyError);
    await expect(driver.getText('../outside.txt')).rejects.toThrow(StorageKeyError);
    await expect(driver.exists('../outside.txt')).rejects.toThrow(StorageKeyError);
    await expect(driver.size('../outside.txt')).rejects.toThrow(StorageKeyError);
    await expect(driver.delete('../outside.txt')).rejects.toThrow(StorageKeyError);
    await expect(driver.copy('src/file.txt', '/absolute.txt')).rejects.toThrow(StorageKeyError);
  });

  test('list on a missing root directory returns an empty array', async () => {
    const dir = join(tmpdir(), 'orbit-storage-missing-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    const driver = new LocalStorageDriver(dir);
    expect(await driver.list()).toEqual([]);
  });
});

describe('StorageService', () => {
  test('JSON helpers round-trip and missing keys return null', async () => {
    const service = new StorageService(new MemoryStorageDriver());
    await service.putJson('config/app.json', { retries: 3, name: 'orbit' });
    expect(await service.getJson<any>('config/app.json')).toEqual({ retries: 3, name: 'orbit' });
    expect(await service.getJson('missing.json')).toBeNull();
    expect(await service.getText('config/app.json')).toBe('{"retries":3,"name":"orbit"}');
    expect(await service.exists('config/app.json')).toBe(true);
    expect(await service.size('config/app.json')).toBeGreaterThan(0);
  });

  test('forwards list, copy, delete, get, and validates put keys', async () => {
    const service = new StorageService(new MemoryStorageDriver());
    await service.put('docs/a.txt', 'a');
    await service.put('docs/b.txt', 'b');
    await service.copy('docs/a.txt', 'docs/c.txt');
    expect(await service.list('docs/')).toEqual(['docs/a.txt', 'docs/b.txt', 'docs/c.txt']);
    expect(Buffer.from((await service.get('docs/a.txt'))!).toString()).toBe('a');
    await service.delete('docs/b.txt');
    expect(await service.exists('docs/b.txt')).toBe(false);
    await expect(service.put('../bad', 'x')).rejects.toThrow(StorageKeyError);
    await expect(service.put('/abs', 'x')).rejects.toThrow(StorageKeyError);
  });
});

describe('StorageModule wiring', () => {
  test('forRoot memory driver', () => {
    const dyn = StorageModule.forRoot({ driver: 'memory' });
    expect(dyn.global).toBe(true);
    expect(dyn.exports).toContain(STORAGE_DRIVER);
    expect(dyn.exports).toContain(StorageService);
    expect(dyn.exports).toContain(STORAGE_OPTIONS);
    const driverFactory = (dyn.providers!.find((p: any) => (p as any).provide === STORAGE_DRIVER) as any).useFactory;
    const driver = driverFactory({ driver: 'memory' });
    expect(driver).toBeInstanceOf(MemoryStorageDriver);
  });

  test('forRoot local driver resolves root directory', async () => {
    const dir = makeTempDir('orbit-storage-module-');
    const dyn = StorageModule.forRoot({ driver: 'local', root: dir });
    const driverFactory = (dyn.providers!.find((p: any) => (p as any).provide === STORAGE_DRIVER) as any).useFactory;
    const driver = driverFactory({ driver: 'local', root: dir });
    expect(driver).toBeInstanceOf(LocalStorageDriver);
    await driver.put('hello.txt', 'module');
    expect(await driver.getText('hello.txt')).toBe('module');
  });

  test('forRoot custom driver returns the provided instance', () => {
    const custom: StorageDriver = new MemoryStorageDriver();
    const dyn = StorageModule.forRoot({ driver: 'custom', driverInstance: custom });
    const driverFactory = (dyn.providers!.find((p: any) => (p as any).provide === STORAGE_DRIVER) as any).useFactory;
    expect(driverFactory({ driver: 'custom', driverInstance: custom })).toBe(custom);
  });

  test('forRootAsync builds driver from async options and is global', async () => {
    const dyn = StorageModule.forRootAsync({
      inject: ['CFG'],
      useFactory: async (cfg: any) => ({ driver: 'memory' as const, tag: cfg.tag } as any),
    });
    expect(dyn.global).toBe(true);
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === STORAGE_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual(['CFG']);
    const options = await optionsProvider.useFactory({ tag: 'x' });
    expect(options).toEqual({ driver: 'memory', tag: 'x' });

    const driverFactory = (dyn.providers!.find((p: any) => (p as any).provide === STORAGE_DRIVER) as any).useFactory;
    expect(driverFactory({ driver: 'memory' })).toBeInstanceOf(MemoryStorageDriver);

    const serviceFactory = (dyn.providers!.find((p: any) => (p as any).provide === StorageService) as any).useFactory;
    const service = serviceFactory(new MemoryStorageDriver());
    expect(service).toBeInstanceOf(StorageService);
    await service.put('k', 'v');
    expect(await service.getText('k')).toBe('v');
  });

  test('forRootAsync defaults inject to empty array', () => {
    const custom: StorageDriver = new MemoryStorageDriver();
    const dyn = StorageModule.forRootAsync({ useFactory: () => ({ driver: 'custom', driverInstance: custom }) });
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === STORAGE_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual([]);
    const driverFactory = (dyn.providers!.find((p: any) => (p as any).provide === STORAGE_DRIVER) as any).useFactory;
    expect(driverFactory({ driver: 'custom', driverInstance: custom })).toBe(custom);
  });
});
