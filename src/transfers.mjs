import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Only one polling process uses this bot-specific staging directory.
export async function clearStaleFiles(root) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await lstat(root);
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077)))) {
    throw new Error('Expected a private staging directory owned by the bot.');
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^job-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      await removeFiles(join(root, entry.name));
    }
  }
}

export function createDirectory(root) {
  return mkdtemp(join(root, 'job-'));
}

export function removeFiles(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

// Waiting for a button must not occupy a transfer slot. Admission is bounded
// separately so abandoned prompts cannot fill the disk.
export class TransferPool {
  #queue = new Set();

  constructor(slots) {
    this.free = slots;
  }

  async run(signal, work) {
    signal?.throwIfAborted();
    if (this.free > 0) {
      this.free--;
    } else {
      const { promise, resolve, reject } = Promise.withResolvers();
      const cancel = () => {
        if (this.#queue.delete(resolve)) reject(signal.reason);
      };
      this.#queue.add(resolve);
      signal?.addEventListener('abort', cancel, { once: true });
      await promise.finally(() => signal?.removeEventListener('abort', cancel));
    }
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = this.#queue.values().next().value;
      if (next) {
        this.#queue.delete(next);
        next();
      } else {
        this.free++;
      }
    }
  }
}
