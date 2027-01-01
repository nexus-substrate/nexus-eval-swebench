import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readPlainFile } from './plain-file.js';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plain-file-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readPlainFile', () => {
  it('returns the bytes of a plain file, up to and including the limit', async () => {
    const file = join(dir, 'data.bin');
    writeFileSync(file, Buffer.from([0, 255, 10, 65]));
    expect([...(await readPlainFile(file, 4))]).toEqual([0, 255, 10, 65]);
    expect([...(await readPlainFile(file, 1000))]).toEqual([0, 255, 10, 65]);
    writeFileSync(join(dir, 'empty'), '');
    expect(await readPlainFile(join(dir, 'empty'), 0)).toHaveLength(0);
  });

  it('reads a file larger than one read at a time, whole', async () => {
    const file = join(dir, 'big');
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    writeFileSync(file, big);
    const read = await readPlainFile(file, big.length);
    expect(read).toHaveLength(big.length);
    expect(Buffer.compare(Buffer.from(read), big)).toBe(0);
  });

  it('refuses a file one byte over the limit, naming the file and not its directory', async () => {
    const file = join(dir, 'data.bin');
    writeFileSync(file, 'abcde');
    await expect(readPlainFile(file, 4)).rejects.toThrow('data.bin is over the size limit');
    await expect(readPlainFile(file, 4)).rejects.not.toThrow(dir);
  });

  it('enforces the limit on the bytes read when the file reports no size', async () => {
    // Files under /proc report size 0 and still have content.
    await expect(readPlainFile('/proc/self/status', 10)).rejects.toThrow(/over the size limit/);
  });

  it('refuses a link under the name, a directory and a pipe, without waiting', async () => {
    writeFileSync(join(dir, 'real'), 'x');
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    await expect(readPlainFile(join(dir, 'link'), 10)).rejects.toThrow('link is not a plain file');
    mkdirSync(join(dir, 'sub'));
    await expect(readPlainFile(join(dir, 'sub'), 10)).rejects.toThrow('sub is not a plain file');
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    await expect(readPlainFile(join(dir, 'pipe'), 10)).rejects.toThrow('pipe is not a plain file');
  });

  it('refuses a socket', async () => {
    const path = join(dir, 'sock');
    const server = createServer();
    await new Promise<void>((done) => server.listen(path, done));
    try {
      await expect(readPlainFile(path, 10)).rejects.toThrow('sock is not a plain file');
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('says a missing file is missing', async () => {
    await expect(readPlainFile(join(dir, 'nope'), 10)).rejects.toThrow(/ENOENT/);
  });

  it('refuses a limit that is not a whole number of bytes', async () => {
    writeFileSync(join(dir, 'f'), 'x');
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(readPlainFile(join(dir, 'f'), bad), String(bad)).rejects.toThrow(/whole number/);
    }
  });
});
