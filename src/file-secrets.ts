import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NexusClientClosedError } from './errors';
import type { NexusLogger } from './logger';

/**
 * `O_NOFOLLOW` makes the open fail rather than follow a symbolic link, so the SDK
 * can never write a secret through a link planted at the target path. It does not
 * exist on Windows, where the constant is absent and the flag is simply omitted.
 */
const O_NOFOLLOW: number =
  (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * File-type secrets are created with these flags: write-only, create, and fail if
 * the path already exists (`O_EXCL`).
 *
 * `O_EXCL` matters together with the mode. Node applies `mode` only when the call
 * creates the file - "the mode option only affects the newly created file" - so
 * writing over an existing path would leave that file's own, possibly looser,
 * permissions in place. Creating exclusively means the mode below is always the
 * mode the secret lands with.
 */
const CREATE_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;

/** Owner read/write only. */
const SECRET_FILE_MODE = 0o600;

/**
 * Managers with files still on disk. One process-exit hook serves all of them, so
 * a process holding twenty clients does not install twenty listeners and trip
 * Node's max-listeners warning.
 */
const liveManagers = new Set<FileSecretManager>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // 'exit' handlers may only do synchronous work, which is why every removal here
  // is a synchronous call.
  //
  // Deliberately not hooked: SIGINT and SIGTERM. Adding a listener for either
  // suppresses Node's default termination, so a library doing it would silently
  // change how the application responds to Ctrl-C. A signal-terminated process can
  // therefore leave secret files behind; they are `0600` in a `0700` directory.
  process.on('exit', () => {
    for (const manager of liveManagers) manager.cleanup();
  });
}

/** The filesystem calls a write makes; injectable so tests can make one fail. */
export type SecretFileIo = Pick<typeof fs.promises, 'open' | 'rename' | 'unlink'>;

/**
 * Materialises `file`-type secrets on disk and hands out their paths.
 *
 * Each manager owns a freshly created private directory, so two clients in one
 * process - or in different processes - never resolve the same secret to the same
 * file, and disposing one cannot unlink a file another is still handing out.
 *
 * Every version gets a random name, is written to a staging file and renamed into
 * place, and is published before the version it replaces is unlinked. So a reader
 * never receives a path that has just been removed or a file that is half written,
 * and the name says nothing about the value: a value hash in a path that ends up
 * in logs would let anyone test guesses at a low-entropy secret.
 */
export class FileSecretManager {
  private readonly dir: string;
  private readonly paths = new Map<string, string>(); // key -> filepath
  private readonly hashes = new Map<string, string>(); // key -> full SHA-256, in memory only
  private closed = false;

  constructor(
    private readonly logger: NexusLogger,
    private readonly io: SecretFileIo = fs.promises,
  ) {
    // `mkdtempSync` creates the directory with mode 0700 and a name no other
    // process can predict, which is what makes the per-instance isolation real
    // rather than merely conventional.
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-secrets-'));
    liveManagers.add(this);
    installExitHook();
  }

  /** This manager's private directory. */
  get directory(): string {
    return this.dir;
  }

  /**
   * Writes `value` for `key` and returns its path; an unchanged value is not
   * rewritten. Once the manager has been cleaned up it throws
   * `NexusClientClosedError` instead, so a sync finishing during `close()` cannot
   * put a secret back on disk.
   *
   * @throws when the file cannot be created. The caller logs and continues - a
   *         readable path to a stale secret would be worse than an absent one.
   */
  async write(key: string, value: string): Promise<string> {
    if (this.closed) throw new NexusClientClosedError();
    const valueHash = crypto.createHash('sha256').update(value).digest('hex');
    const existing = this.paths.get(key);
    if (existing !== undefined && this.hashes.get(key) === valueHash) return existing;

    const filepath = path.join(this.dir, `nexus-${crypto.randomUUID()}`); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a random UUID, so traversal is not expressible
    const staging = `${filepath}.tmp`;
    await this.createExclusively(staging, value);
    try {
      await this.io.rename(staging, filepath);
    } catch (err) {
      await this.unlinkQuietlyAsync(staging);
      // cleanup() removed the directory under the rename: that is the close, not a disk fault.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- cleanup() may have run during the await
      if (this.closed) throw new NexusClientClosedError();
      throw err;
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- cleanup() may have run during the awaits above
    if (this.closed) {
      await this.unlinkQuietlyAsync(filepath);
      throw new NexusClientClosedError();
    }
    // Published first, unlinked second: a reader between the two still gets a live file.
    this.paths.set(key, filepath);
    this.hashes.set(key, valueHash);
    if (existing !== undefined) await this.unlinkQuietlyAsync(existing);
    return filepath;
  }

  getPath(key: string): string | undefined {
    return this.paths.get(key);
  }

  async remove(key: string): Promise<void> {
    const filepath = this.paths.get(key);
    this.paths.delete(key);
    this.hashes.delete(key);
    if (filepath !== undefined) await this.unlinkQuietlyAsync(filepath);
  }

  getTrackedKeys(): Set<string> {
    return new Set(this.paths.keys());
  }

  /** Removes every materialised file and the private directory. Idempotent. */
  cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    liveManagers.delete(this);
    for (const filepath of this.paths.values()) this.unlinkQuietly(filepath);
    this.paths.clear();
    this.hashes.clear();
    try {
      fs.rmSync(this.dir, { recursive: true, force: true });
    } catch (err) {
      this.logger.warn('nexus: removing the secret directory failed', { err });
    }
  }

  /**
   * Creates the staging file with its final permissions applied at creation, and
   * removes it again if the write fails part-way.
   *
   * A `chmod` after the write would leave a window in which the secret exists at
   * the process umask - typically world-readable - so the mode travels with the
   * `open`, and `O_EXCL` makes it a guarantee: the open fails rather than reuse a
   * file someone else placed at the path.
   */
  private async createExclusively(filepath: string, value: string): Promise<void> {
    const handle = await this.io.open(filepath, CREATE_FLAGS, SECRET_FILE_MODE);
    try {
      await handle.writeFile(value, { encoding: 'utf8' });
    } catch (err) {
      await handle.close().catch(() => undefined);
      await this.unlinkQuietlyAsync(filepath);
      throw err;
    }
    await handle.close();
  }

  private async unlinkQuietlyAsync(filepath: string): Promise<void> {
    try {
      await this.io.unlink(filepath);
    } catch (err) {
      this.reportUnlinkFailure(err);
    }
  }

  /** The synchronous twin, for `cleanup()`: an 'exit' handler cannot await. */
  private unlinkQuietly(filepath: string): void {
    try {
      fs.unlinkSync(filepath);
    } catch (err) {
      this.reportUnlinkFailure(err);
    }
  }

  private reportUnlinkFailure(err: unknown): void {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      this.logger.debug('nexus: removing a secret file failed', { err });
    }
  }
}
