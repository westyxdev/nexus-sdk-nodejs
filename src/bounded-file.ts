import * as fs from 'node:fs';

const constants = fs.constants as typeof fs.constants & { O_NOFOLLOW?: number; O_NONBLOCK?: number };
// Absent on Windows, where the flags are simply omitted.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

/** A file read through one handle: the text and the mode that handle saw. */
export interface BoundedFile {
  readonly text: string;
  readonly mode: number;
}

/**
 * Reads a small regular file through a single handle, so the checks and the read
 * concern the same file - a `stat` followed by `readFile` can be raced by a swapped
 * path.
 *
 * `O_NONBLOCK` keeps a FIFO from blocking the open; the regular-file check then
 * refuses it. At most `maxBytes + 1` bytes are read whatever `stat` claimed, which
 * bounds a file that grows during the read and a pseudo-file reporting size 0.
 *
 * @throws when the path is not a regular file, exceeds `maxBytes`, or (with
 *         `noFollow`) is a symbolic link.
 */
export async function readBoundedFile(
  filePath: string,
  opts: { readonly maxBytes: number; readonly noFollow: boolean },
): Promise<BoundedFile> {
  const flags = fs.constants.O_RDONLY | O_NONBLOCK | (opts.noFollow ? O_NOFOLLOW : 0);
  const handle = await fs.promises.open(filePath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`);
    if (stat.size > opts.maxBytes) throw new Error(`${filePath} is larger than ${String(opts.maxBytes)} bytes`);
    const buffer = Buffer.alloc(opts.maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > opts.maxBytes) throw new Error(`${filePath} is larger than ${String(opts.maxBytes)} bytes`);
    return { text: buffer.subarray(0, length).toString('utf8'), mode: stat.mode };
  } finally {
    await handle.close();
  }
}
