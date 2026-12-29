import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { extractLinks } from '../src/links.js';
import { isApproved } from '../src/proposals.js';
import { appendNote, completeTask, editNote, getNoteLinks, listNotes, writeNote } from '../src/tools.js';

let vault;
const put = async (name, text) => {
  await mkdir(path.dirname(path.join(vault, name)), { recursive: true });
  await writeFile(path.join(vault, name), text);
};
const get = (name) => readFile(path.join(vault, name), 'utf-8');
const failure = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.message;
  }
  return null;
};

beforeEach(async () => {
  vault = await mkdtemp(path.join(os.tmpdir(), 'vault-'));
});
afterEach(async () => {
  await rm(vault, { recursive: true, force: true });
});

describe('editNote', () => {
  it('replaces one exact passage and keeps the rest', async () => {
    await put('a.md', 'první\ncena 10\ntřetí\n');
    await editNote(vault, 'a.md', 'cena 10', 'cena $& 20');
    expect(await get('a.md')).toBe('první\ncena $& 20\ntřetí\n');
    await editNote(vault, 'a.md', 'první\n', '');
    expect(await get('a.md')).toBe('cena $& 20\ntřetí\n');
  });

  it('changes nothing when the passage is missing, repeated or empty', async () => {
    await put('a.md', 'aXa aaa');
    expect(await failure(editNote(vault, 'a.md', 'b', 'c'))).toContain('not found');
    expect(await failure(editNote(vault, 'a.md', 'aa', 'c'))).toContain('more than once');
    expect(await failure(editNote(vault, 'a.md', '', 'c'))).toContain('empty');
    expect(await get('a.md')).toBe('aXa aaa');
  });

  it('refuses a missing note and a path outside the vault', async () => {
    expect(await failure(editNote(vault, 'no.md', 'a', 'b'))).toContain('Resource not found');
    expect(await failure(editNote(vault, '../x.md', 'a', 'b'))).toContain('traversal');
  });
});

describe('extractLinks', () => {
  it('reads aliases, headings, tables, embeds and markdown links, but not code', () => {
    const text = [
      '[[A]] [[B#část|jiný název]] | [[C\\|c]] | ![[obr.png|300]]',
      '`[[ne]]` [[#zde]] [web](https://x.cz/a.md) [md](slozka/Moje%20pozn.md#x)',
      '```', '[[ne]]', '```', '[[D]]'
    ].join('\n');
    expect(extractLinks(text).map((l) => `${l.line}:${l.target}`))
      .toEqual(['1:A', '1:B', '1:C', '1:obr.png', '2:slozka/Moje pozn.md', '6:D']);
  });
});

describe('getNoteLinks', () => {
  it('returns both directions, broken links and ambiguous names', async () => {
    await put('P/Cíl.md', '[[Zdroj]] ![[obr.png]] [[Chybí]] [[Dvojí]] [[Zdroj|znovu]]');
    await put('P/Zdroj.md', 'text\n[[cíl]] a [[P/Cíl#kapitola|x]]');
    await put('Q/jiná.md', '[odkaz](../P/C%C3%ADl.md)');
    await put('Q/bez.md', '[[Zdroj]]');
    await put('Q/Dvojí.md', '');
    await put('R/Dvojí.md', '');
    await put('P/obr.png', '');
    const r = await getNoteLinks(vault, 'Cíl.md');
    expect(r.path).toBe('P/Cíl.md');
    expect(r.outgoing).toEqual([
      { path: 'P/Zdroj.md' }, { path: 'P/obr.png' }, { path: 'Q/Dvojí.md', alsoMatches: ['R/Dvojí.md'] }
    ]);
    expect(r.backlinks).toEqual([{ path: 'P/Zdroj.md', lines: [2] }, { path: 'Q/jiná.md', lines: [1] }]);
    expect(r.unresolved).toEqual([{ link: 'Chybí', line: 1 }]);
  });
});

describe('proposals mode', () => {
  const mode = { proposals: true };

  it('recognises every form of the approval mark', () => {
    for (const text of ['---\ntags: [ai, approved]\n---\n', '---\ntags:\n  - "Approved"\n---', '\uFEFF---\r\ntags: approved\r\n---\r\n',
      '---\nstatus: approved\n---\n', 'text #approved', '---\ntags: [approved]']) {
      expect(isApproved(text)).toBe(true);
    }
    expect(isApproved('---\ntags: [ai]\n---\nštítek `approved` dává Gustav')).toBe(false);
  });

  it('creates new notes only', async () => {
    await writeNote(vault, 'proposals/n.md', 'jedna', mode);
    expect(await failure(writeNote(vault, 'proposals/n.md', 'dvě', mode))).toContain('already exists');
    expect(await get('proposals/n.md')).toBe('jedna');
    await writeNote(vault, 'proposals/n.md', 'tři');
    expect(await get('proposals/n.md')).toBe('tři');
  });

  it('never lets the agent approve, not even in two steps', async () => {
    const no = 'Only a person';
    expect(await failure(writeNote(vault, 'n.md', '---\ntags: [approved]\n---\n', mode))).toContain(no);
    await put('n.md', '---\ntags: [app]\n---\n## A\n- [ ] x\n');
    expect(await failure(editNote(vault, 'n.md', '[app]', '[approved]', mode))).toContain(no);
    expect(await failure(appendNote(vault, 'n.md', 'A', '#approved', undefined, mode))).toContain(no);
    expect(await failure(completeTask(vault, 'n.md', 'A', 'nic takového', '- [x] #approved', undefined, mode))).toContain(no);
    expect(await get('n.md')).toBe('---\ntags: [app]\n---\n## A\n- [ ] x\n');
  });

  it('closes an approved note', async () => {
    const text = '---\ntags: [approved]\n---\n## A\n- [ ] x\n';
    await put('n.md', text);
    expect(await failure(editNote(vault, 'n.md', 'approved', 'draft', mode))).toContain('no longer be changed');
    expect(await failure(appendNote(vault, 'n.md', 'A', '- y', undefined, mode))).toContain('no longer be changed');
    expect(await failure(completeTask(vault, 'n.md', 'A', 'x', '- [x] x', undefined, mode))).toContain('no longer be changed');
    expect(await get('n.md')).toBe(text);
    expect((await listNotes(vault)).notes).toEqual(['n.md']);
  });
});
