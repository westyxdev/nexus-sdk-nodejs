import * as fs from 'fs';
import * as path from 'path';
import { FileSecretManager } from './file-secrets.js';
import { capturingLogger } from './test-helpers.js';

const isWindows = process.platform === 'win32';

function mode(filepath: string): string {
  return (fs.statSync(filepath).mode & 0o777).toString(8);
}

describe('FileSecretManager', () => {
  let manager: FileSecretManager;

  beforeEach(() => {
    manager = new FileSecretManager(capturingLogger());
  });

  afterEach(() => {
    manager.cleanup();
  });

  it('writes the value and returns a readable path', async () => {
    const filepath = await manager.write('TLS_KEY', 'secret-material');
    expect(fs.readFileSync(filepath, 'utf8')).toBe('secret-material');
    expect(manager.getPath('TLS_KEY')).toBe(filepath);
  });

  it.skipIf(isWindows)('creates the file owner-only', async () => {
    expect(mode(await manager.write('TLS_KEY', 'x'))).toBe('600');
  });

  it.skipIf(isWindows)('places it in an owner-only directory', async () => {
    const filepath = await manager.write('TLS_KEY', 'x');
    expect(mode(path.dirname(filepath))).toBe('700');
  });

  /**
   * `mode` applies only when the call creates the file, so writing over an existing
   * path keeps that file's own permissions - which is why the write is exclusive.
   */
  it.skipIf(isWindows)('creates every version as a fresh owner-only file', async () => {
    const first = await manager.write('TLS_KEY', 'first');
    fs.chmodSync(first, 0o644);
    const second = await manager.write('TLS_KEY', 'second');
    expect(second).not.toBe(first);
    expect(mode(second)).toBe('600');
    expect(fs.readFileSync(second, 'utf8')).toBe('second');
  });

  it('creates each file exclusively, without following a link, at 0600', async () => {
    const opened: { path: string; flags: number; mode: number | undefined }[] = [];
    const spied = new FileSecretManager(capturingLogger(), {
      ...fs.promises,
      open: (p: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
        opened.push({ path: String(p), flags: Number(flags), mode: mode as number | undefined });
        return fs.promises.open(p, flags, mode);
      },
    });
    try {
      await spied.write('TLS_KEY', 'value');
      expect(opened).toHaveLength(1);
      const { flags } = opened[0] ?? { flags: 0 };
      expect(flags & fs.constants.O_EXCL).toBe(fs.constants.O_EXCL);
      expect(flags & fs.constants.O_CREAT).toBe(fs.constants.O_CREAT);
      if (!isWindows) expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
      expect(opened[0]?.mode).toBe(0o600);
    } finally {
      spied.cleanup();
    }
  });

  it('refuses rather than writes when something already sits at the staging path', async () => {
    const spied = new FileSecretManager(capturingLogger(), {
      ...fs.promises,
      open: () => Promise.reject(Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' })),
    });
    try {
      await expect(spied.write('TLS_KEY', 'value')).rejects.toThrow(/EEXIST/);
      expect(spied.getPath('TLS_KEY')).toBeUndefined();
    } finally {
      spied.cleanup();
    }
  });

  it('does not rewrite an unchanged value', async () => {
    const first = await manager.write('K', 'same');
    const before = fs.statSync(first).mtimeMs;
    const second = await manager.write('K', 'same');
    expect(second).toBe(first);
    expect(fs.statSync(first).mtimeMs).toBe(before);
  });

  it('removes the previous file when the value changes', async () => {
    const first = await manager.write('K', 'v1');
    const second = await manager.write('K', 'v2');
    expect(second).not.toBe(first);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(second, 'utf8')).toBe('v2');
  });

  it('never puts the key or the value in the filename', async () => {
    const filepath = await manager.write('DATABASE_PASSWORD', 'hunter2');
    expect(path.basename(filepath)).not.toContain('DATABASE_PASSWORD');
    expect(path.basename(filepath)).not.toContain('hunter2');
    expect(path.basename(filepath)).toMatch(/^nexus-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('forgets and unlinks a removed key', async () => {
    const filepath = await manager.write('K', 'v');
    await manager.remove('K');
    expect(fs.existsSync(filepath)).toBe(false);
    expect(manager.getPath('K')).toBeUndefined();
    expect(manager.getTrackedKeys().has('K')).toBe(false);
  });

  /**
   * The half Node already had right, and the only SDK of the five that did: the
   * directory is per-instance, so two clients holding the same secret never resolve
   * to one file where the first `cleanup()` unlinks it under the other.
   */
  it('isolates instances holding the same secret', async () => {
    const other = new FileSecretManager(capturingLogger());
    try {
      const mine = await manager.write('SHARED', 'identical-value');
      const theirs = await other.write('SHARED', 'identical-value');
      expect(mine).not.toBe(theirs);
      expect(path.dirname(mine)).not.toBe(path.dirname(theirs));

      other.cleanup();
      // Disposing the other instance must leave this one's file intact.
      expect(fs.existsSync(mine)).toBe(true);
      expect(fs.readFileSync(mine, 'utf8')).toBe('identical-value');
    } finally {
      other.cleanup();
    }
  });

  it('cleanup removes every file and the directory itself', async () => {
    const a = await manager.write('A', '1');
    const b = await manager.write('B', '2');
    const dir = path.dirname(a);
    manager.cleanup();
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(manager.getTrackedKeys().size).toBe(0);
  });

  it('cleanup is idempotent', async () => {
    await manager.write('A', '1');
    manager.cleanup();
    expect(() => {
      manager.cleanup();
    }).not.toThrow();
  });

  /**
   * One process-exit hook serves every manager. Installing one per client would trip
   * Node's max-listeners warning in an application holding a handful of clients.
   */
  it('installs a single process exit hook however many managers exist', async () => {
    const before = process.listenerCount('exit');
    const extra = [1, 2, 3].map(() => new FileSecretManager(capturingLogger()));
    try {
      expect(process.listenerCount('exit')).toBe(before);
    } finally {
      for (const m of extra) m.cleanup();
    }
  });
});
