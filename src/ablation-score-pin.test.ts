import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_PIN_HELP, pinImages, runScorePinCli } from './ablation-score-pin.js';
import type { ScorePinDeps } from './ablation-score-pin.js';
import { MAX_ROWS_BYTES } from './ablation-score-rows.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const D1 = `sha256:${'1a'.repeat(32)}`;
const D2 = `sha256:${'2b'.repeat(32)}`;
const row = (id: string, image: string): string =>
  `${JSON.stringify({ instance_id: id, image_name: image, patch: 'x' })}\n`;
const A = 'a__a-1';
const B = 'b__b-2';
const ROWS = row(A, 'ns/one:latest') + row(B, 'reg.example:5000/ns/two');
const DIGESTS = `ns/one:latest ns/one@${D1}\nreg.example:5000/ns/two reg.example:5000/ns/two@${D2}\n`;
const pinOne = (image: string, digests: string) => pinImages(row(A, image), digests).images[0]?.pinnedName;

describe('pinImages', () => {
  it('changes the image of each row to the same repository at its digest, and nothing else', () => {
    const out = pinImages(ROWS, DIGESTS);
    expect(out.rows).toBe(row(A, `ns/one@${D1}`) + row(B, `reg.example:5000/ns/two@${D2}`));
    expect(out.images).toEqual([
      { id: A, imageName: 'ns/one:latest', pinnedName: `ns/one@${D1}` },
      { id: B, imageName: 'reg.example:5000/ns/two', pinnedName: `reg.example:5000/ns/two@${D2}` },
    ]);
  });

  it('keeps a row as it is spelled, escapes and key order included', () => {
    const spelled = `{"z":"\\u2028\\u00e9","image_name":"ns/one","2":1,"instance_id":"${A}","__proto__":{"a":1}}\n`;
    const canonical = `{"2":1,"z":"\\u2028\\u00e9","image_name":"ns/one","instance_id":"${A}","__proto__":{"a":1}}\n`;
    expect(pinImages(canonical, `ns/one ns/one@${D1}`).rows).toBe(
      canonical.replace('"ns/one"', `"ns/one@${D1}"`),
    );
    // Not as score-rows writes a row, so rewriting it could change more than the image.
    expect(() => pinImages(spelled, `ns/one ns/one@${D1}`)).toThrow(/row 1/);
  });

  it('takes one line for an image that several rows share', () => {
    const out = pinImages(row(A, 'ns/one') + row(B, 'ns/one'), `ns/one ns/one@${D1}\n`);
    expect(out.images.map(({ pinnedName }) => pinnedName)).toEqual([`ns/one@${D1}`, `ns/one@${D1}`]);
  });

  it.each([
    ['docker.io/ns/one:v1', `ns/one@${D1}`, `docker.io/ns/one@${D1}`],
    ['index.docker.io/ns/one', `docker.io/ns/one@${D1}`, `index.docker.io/ns/one@${D1}`],
    ['one:latest', `library/one@${D1}`, `one@${D1}`],
    ['docker.io/library/one', `one@${D1}`, `docker.io/library/one@${D1}`],
    ['Reg.Example/ns/one', `reg.example/ns/one@${D1}`, `Reg.Example/ns/one@${D1}`],
    ['localhost/one', `localhost/one@${D1}`, `localhost/one@${D1}`],
  ])('takes %s and %s as one repository', (image, digest, pinned) => {
    expect(pinOne(image, `${image} ${digest}`)).toBe(pinned);
  });

  it('takes the digest of the same repository out of several', () => {
    expect(pinOne('ns/one:v1', `ns/one:v1 other/one@${D2} ns/one@${D1}`)).toBe(`ns/one@${D1}`);
  });

  it('keeps a digest the row already gave, and refuses another', () => {
    expect(pinOne(`ns/one:v1@${D1}`, `ns/one:v1@${D1} ns/one@${D1}`)).toBe(`ns/one@${D1}`);
    expect(() => pinOne(`ns/one@${D1}`, `ns/one@${D1} ns/one@${D2}`)).toThrow(/line 1.*another digest/);
  });

  it.each([
    [
      'a digest of another repository',
      `ns/one:latest ns/other@${D1}\n`,
      /line 1.*no digest of that repository/,
    ],
    [
      'a digest of the same name at another registry',
      `ns/one:latest reg.example/ns/one@${D1}\n`,
      /no digest of that/,
    ],
    [
      'a digest at a registry that is not the one of the row',
      `ns/one:latest ns/one@${D1}\nreg.example:5000/ns/two other.example/ns/two@${D2}\n`,
      /line 2.*no digest of that/,
    ],
    ['two digests of the repository', `ns/one:latest ns/one@${D1} ns/one@${D2}\n`, /more than one digest/],
    ['no digest', 'ns/one:latest\n', /no digest/],
    ['a tag in place of a digest', 'ns/one:latest ns/one:v1\n', /line 1.*not a digest/],
    ['a tag beside the digest', `ns/one:latest ns/one:v1@${D1}\n`, /not a digest/],
    ['a digest that is not one', 'ns/one:latest ns/one@sha256:12\n', /not a digest/],
    ['text a shell would read', `ns/one:latest $(id)@${D1}\n`, /not a digest/],
    ['an image no row names', `${DIGESTS}ns/more ns/more@${D1}\n`, /line 3.*no row names/],
    ['an image listed twice', `${DIGESTS}ns/one:latest ns/one@${D1}\n`, /line 3.*twice/],
    ['a row whose image is not listed', `ns/one:latest ns/one@${D1}\n`, /row 2.*not in the digests/],
    ['nothing', '\n', /row 1.*not in the digests/],
  ])('refuses a digests file with %s', (_name, digests, reason) => {
    expect(() => pinImages(ROWS, digests)).toThrow(reason);
  });

  it('says what is wrong by place, and never quotes the file', () => {
    let said = '';
    try {
      pinImages(ROWS, 'SECRET-MARK\u001b[31m x');
    } catch (error) {
      said = String(error);
    }
    expect(said).toBe('Error: digests file, line 1: it is for an image no row names');
  });

  it('reads a digests file with carriage returns, tabs and blank lines', () => {
    expect(
      pinImages(ROWS, `\r\n${DIGESTS.replaceAll('\n', '\r\n').replaceAll(' ', '\t')}`).images,
    ).toHaveLength(2);
  });

  it.each([
    ['no row', '', 'the rows file has no row, or is cut short'],
    [
      'a last line that is cut short',
      (row(A, 'ns/one') + row(B, 'ns/one')).trimEnd(),
      'the rows file has no row, or is cut short',
    ],
    ['a row that is not JSON', '{oops\n', 'row 1: not a row as score-rows writes one'],
    ['a row that is null', 'null\n', 'row 1: not a row as score-rows writes one'],
    ['a row with no id', '{"image_name":"ns/one"}\n', 'row 1: not a row as score-rows writes one'],
    ['a row whose image name is not plain', row(A, 'x;id'), 'row 1: not a row as score-rows writes one'],
    ['an instance twice', row(A, 'ns/one') + row(A, 'ns/one'), 'row 2: not a row as score-rows writes one'],
  ])('refuses a rows file with %s', (_name, rows, message) => {
    expect(() => pinImages(rows, `ns/one ns/one@${D1}`)).toThrow(new Error(message));
  });

  it('refuses a row whose id is not an instance id', () => {
    expect(() => pinImages(row('../x', 'ns/one'), `ns/one ns/one@${D1}`)).toThrow(/instance id/);
  });

  it('does not take a registry on this machine for the default one', () => {
    expect(() => pinOne('localhost/one', `localhost/one docker.io/localhost/one@${D1}`)).toThrow(
      /no digest of that/,
    );
  });

  it('takes the same digest given twice as one', () => {
    expect(pinOne('ns/one', `ns/one ns/one@${D1} docker.io/ns/one@${D1}`)).toBe(`ns/one@${D1}`);
  });
});

const FILES: Record<string, string | Uint8Array> = {
  '/lap/rows.jsonl': ROWS,
  '/lap/rows-record.json': JSON.stringify({ rowsSha256: sha(ROWS), accepted: [A, B] }),
  '/lap/digests.txt': DIGESTS,
};
const ARGS = [
  ...['--rows', '/lap/rows.jsonl', '--rows-record', '/lap/rows-record.json'],
  ...['--digests', '/lap/digests.txt', '--out', '/lap/pinned'],
];
function world(
  files: Record<string, string | Uint8Array> = {},
  over: { existing?: string[]; failWrite?: string } = {},
) {
  const written = new Map<string, string>();
  const dirs = [...(over.existing ?? [])];
  const printed: string[] = [];
  const caps = new Map<string, number>();
  const deps: ScorePinDeps = {
    readPlain: (path, maxBytes) => {
      caps.set(path, maxBytes);
      const found = { ...FILES, ...files }[path];
      if (found === undefined) return Promise.reject(new Error('no such file'));
      return Promise.resolve(typeof found === 'string' ? Buffer.from(found) : found);
    },
    makeNewDir: (path) => {
      if (dirs.includes(path)) return Promise.reject(new Error('exists'));
      dirs.push(path);
      return Promise.resolve();
    },
    writeNew: (path, text) => {
      if (path === over.failWrite) return Promise.reject(new Error('disk full'));
      written.set(path, text);
      return Promise.resolve();
    },
    write: (text) => {
      printed.push(text);
    },
  };
  return { deps, written, dirs, printed, caps };
}

describe('runScorePinCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScorePinCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_PIN_HELP);
    expect(w.dirs).toEqual([]);
  });

  it('writes the pinned rows and a record', async () => {
    const w = world();
    expect(await runScorePinCli(ARGS, w.deps)).toBe(0);
    const rows = w.written.get('/lap/pinned/rows.jsonl') ?? '';
    expect(rows).toBe(pinImages(ROWS, DIGESTS).rows);
    expect(JSON.parse(w.written.get('/lap/pinned/pin-record.json') ?? '{}')).toEqual({
      firstRowsSha256: sha(ROWS),
      digestsSha256: sha(DIGESTS),
      rowsSha256: sha(rows),
      images: pinImages(ROWS, DIGESTS).images,
    });
    expect(w.printed.join('')).toBe(`rows sha256: ${sha(rows)}\nimages pinned in 2 row(s)\n`);
    expect(w.caps.get('/lap/rows.jsonl')).toBe(MAX_ROWS_BYTES);
    expect(w.caps.get('/lap/digests.txt')).toBe(16 * 1024 * 1024);
    expect(w.caps.get('/lap/rows-record.json')).toBe(16 * 1024 * 1024);
  });

  it.each([
    [
      'rows that are not those of the record',
      { '/lap/rows.jsonl': row(A, 'ns/one:latest') },
      /not the file its record/,
    ],
    ['a record that is not JSON', { '/lap/rows-record.json': '{oops' }, /rows record/],
    ['a record that is not an object', { '/lap/rows-record.json': 'null' }, /rows record/],
    [
      'a record whose fingerprint is not one',
      { '/lap/rows-record.json': '{"rowsSha256":"ab"}' },
      /rows record/,
    ],
    ['a record with no fingerprint', { '/lap/rows-record.json': '{}' }, /rows record/],
    [
      'digests that are not UTF-8',
      { '/lap/digests.txt': Uint8Array.from([0xff]) },
      /digests file is not UTF-8/,
    ],
  ])('refuses %s, and writes nothing', async (_name, files, reason) => {
    const w = world(files as Record<string, string | Uint8Array>);
    await expect(runScorePinCli(ARGS, w.deps)).rejects.toThrow(reason);
    expect(w.dirs).toEqual([]);
  });

  it('refuses arguments it cannot use, and an output directory that exists', async () => {
    const w = world();
    for (const flag of ['--rows', '--rows-record', '--digests', '--out']) {
      const at = ARGS.indexOf(flag);
      await expect(runScorePinCli([...ARGS.slice(0, at), ...ARGS.slice(at + 2)], w.deps)).rejects.toThrow(
        `${flag} is required`,
      );
    }
    await expect(runScorePinCli([...ARGS, '--out', 'x'], w.deps)).rejects.toThrow(/given twice/);
    await expect(runScorePinCli([...ARGS, '--more', 'x'], w.deps)).rejects.toThrow(/unknown argument/);
    for (const bad of [['--out'], ['--out', ''], ['--out', '--rows']]) {
      await expect(runScorePinCli(bad, w.deps)).rejects.toThrow(/needs a value/);
    }
    await expect(runScorePinCli(ARGS, world({}, { existing: ['/lap/pinned'] }).deps)).rejects.toThrow(
      /exists/,
    );
  });

  it('says the output is incomplete when a write fails', async () => {
    await expect(
      runScorePinCli(ARGS, world({}, { failWrite: '/lap/pinned/pin-record.json' }).deps),
    ).rejects.toThrow(/incomplete/);
  });
});
