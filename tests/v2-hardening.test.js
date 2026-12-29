import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { isApproved } from '../src/proposals.js';
import { appendNote, completeTask, editNote, getNoteLinks, writeNote } from '../src/tools.js';

const ENV = ['MCP_READONLY', 'MCP_WRITE_ROOT', 'MCP_PROPOSALS'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const mode = { proposals: true };
let vault;
let clients = [];

const put = async (name, data) => {
  await mkdir(path.dirname(path.join(vault, name)), { recursive: true });
  await writeFile(path.join(vault, name), data);
};
const get = (name) => readFile(path.join(vault, name), 'utf-8');

async function connect(env = {}) {
  for (const key of ENV) delete process.env[key];
  Object.assign(process.env, env);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await createServer(vault).connect(serverSide);
  await client.connect(clientSide);
  await client.listTools(); // makes the client validate output schemas
  clients.push(client);
  return (name, args) => client.callTool({ name, arguments: args });
}
const text = (result) => result.content[0].text;

beforeEach(async () => {
  vault = await mkdtemp(path.join(os.tmpdir(), 'v2-'));
});
afterEach(async () => {
  for (const client of clients) await client.close();
  clients = [];
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(vault, { recursive: true, force: true });
});

describe('approval mark cannot be hidden', () => {
  it.each([
    ['a "..." line, which does not end frontmatter', '---\ntitle: a\n...\ntags: [approved]\n---\n'],
    ['a "---x" line, which does not end frontmatter', '---\ntitle: a\n---x: 1\ntags: [approved]\n---\n'],
    ['a tag right after a bracket', 'text (#approved)'],
    ['a tag in bold', '**#Approved**']
  ])('sees %s', (_name, content) => {
    expect(isApproved(content)).toBe(true);
  });

  it.each([
    '---\ntags: ["appro\\u0076ed"]\n---\n',
    '---\ntags: ["\\x61pproved"]\n---\n',
    '---\ntags: ["appro\\\nved"]\n---\n'
  ])('refuses YAML escapes in frontmatter: %j', async (content) => {
    await expect(writeNote(vault, 'n.md', content, mode)).rejects.toThrow(/Backslash/);
    expect(await readdir(vault)).toEqual([]);
  });

  it('refuses it when two edits would compose it', async () => {
    await put('n.md', '---\ntags: [app]\n---\n');
    await editNote(vault, 'n.md', '[app]', '[appro]', mode);
    await expect(editNote(vault, 'n.md', '[appro]', '[approved]', mode)).rejects.toThrow(/Only a person/);
  });

  it('still allows a backslash in the body', async () => {
    await writeNote(vault, 'n.md', '---\ntags: [ai]\n---\nC:\\temp', mode);
  });
});

describe('a note cannot be shadowed by a name that differs only in case or accent form', () => {
  const approved = '---\ntags: [approved]\n---\n## A\n';

  it.each([
    ['write-note', (p) => writeNote(vault, p, 'x', mode)],
    ['append-note', (p) => appendNote(vault, p, 'A', '- y', undefined, mode)],
    ['complete-task', (p) => completeTask(vault, p, 'A', 'x', '- [x] x', undefined, mode)]
  ])('%s', async (_name, write) => {
    await put('proposals/Návrh.md', approved);
    for (const variant of ['proposals/návrh.md', 'proposals/Návrh.md'.normalize('NFD'), 'Proposals/Návrh.md']) {
      await expect(write(variant)).rejects.toThrow(/differs only/);
    }
    expect(await readdir(vault)).toEqual(['proposals']);
    expect(await readdir(path.join(vault, 'proposals'))).toEqual(['Návrh.md']);
  });
});

describe('proposals mode never deletes', () => {
  it('hides delete-note even without MCP_READONLY', async () => {
    await put('n.md', 'x');
    const call = await connect({ MCP_PROPOSALS: '1' });
    await expect(call('delete-note', { path: 'n.md' })).rejects.toThrow();
    expect(await get('n.md')).toBe('x');
  });
});

describe('edit-note keeps the rest byte for byte', () => {
  it('leaves bytes that are not UTF-8 and CRLF line ends', async () => {
    const before = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x0d, 0x0a, 0x78, 0x0d, 0x0a, 0xfe]);
    await put('b.md', before);
    await editNote(vault, 'b.md', 'x', 'yy');
    expect(await readFile(path.join(vault, 'b.md')))
      .toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x0d, 0x0a, 0x79, 0x79, 0x0d, 0x0a, 0xfe]));
  });
});

describe('note-links input path', () => {
  beforeEach(async () => {
    await put('P/Cíl [1].md'.normalize('NFD'), '[[Jiná]]');
    await put('P/Jiná.md', '');
  });

  it.each(['cíl [1].md', 'P/CÍL [1].md', 'Cíl [1].md'])('finds the note by %s', async (query) => {
    expect((await getNoteLinks(vault, query)).outgoing).toEqual([{ path: 'P/Jiná.md' }]);
  });

  it('reports an ambiguous name, a missing note and traversal', async () => {
    await put('Q/Jiná.md', '');
    await expect(getNoteLinks(vault, 'jiná.md')).rejects.toThrow(/Ambiguous/);
    await expect(getNoteLinks(vault, 'nic.md')).rejects.toThrow(/Resource not found/);
    await expect(getNoteLinks(vault, '../x.md')).rejects.toThrow(/traversal/i);
  });
});

describe('text part of the answers', () => {
  beforeEach(async () => {
    for (let i = 1; i <= 7; i++) await put(`d/n${i}.md`, `---\ntags: [t]\n---\n# Title ${i}\nslovo`);
  });

  it.each([
    ['list-notes', {}],
    ['search-by-title', { query: 'Title' }],
    ['search-by-tags', { tags: ['t'] }],
    ['search-vault', { query: 'slovo' }],
    ['search-vault', { query: 'slovo', includeContext: false }]
  ])('%s lists every path', async (name, args) => {
    const result = await (await connect())(name, args);
    for (let i = 1; i <= 7; i++) expect(text(result)).toContain(`d/n${i}.md`);
    expect(text(result)).not.toContain('**');
  });

  it('get-note-metadata shows the metadata, single and batch', async () => {
    const call = await connect();
    expect(text(await call('get-note-metadata', { path: 'd/n1.md' }))).toContain('Title 1');
    expect(text(await call('get-note-metadata', { batch: true }))).toContain('Title 7');
  });

  it('caps the listing at 1000 and counts the rest', async () => {
    await Promise.all(Array.from({ length: 1005 }, (_, i) => put(`many/m${i}.md`, '')));
    const result = await (await connect())('list-notes', { directory: 'many', limit: 2000 });
    expect(text(result)).toContain('... and 5 more');
  });
});

describe('new tools over MCP', () => {
  it('edit-note honours read-only and the write root', async () => {
    await put('in/a.md', 'old');
    await put('out/b.md', 'old');
    const call = await connect({ MCP_READONLY: '1', MCP_WRITE_ROOT: 'in' });
    await call('edit-note', { path: 'in/a.md', oldText: 'old', newText: 'new' });
    expect(await get('in/a.md')).toBe('new');
    for (const bad of ['out/b.md', 'in/../out/b.md']) {
      await expect(call('edit-note', { path: bad, oldText: 'old', newText: 'new' })).rejects.toThrow(/Write denied/);
    }
    const readOnly = await connect({ MCP_READONLY: '1' });
    await expect(readOnly('edit-note', { path: 'in/a.md', oldText: 'new', newText: 'x' })).rejects.toThrow(/read-only/);
    expect((await readOnly('note-links', { path: 'in/a.md' })).structuredContent.path).toBe('in/a.md');
  });

  it('MCP_PROPOSALS guards every write tool', async () => {
    await put('proposals/n.md', '## A\n- [ ] x\n');
    const call = await connect({ MCP_READONLY: '1', MCP_WRITE_ROOT: 'proposals', MCP_PROPOSALS: '1' });
    const p = 'proposals/n.md';
    await expect(call('write-note', { path: p, content: 'x' })).rejects.toThrow(/already exists/);
    for (const [name, args] of [
      ['edit-note', { path: p, oldText: '## A', newText: '#approved' }],
      ['append-note', { path: p, section: 'A', line: '#approved' }],
      ['complete-task', { path: p, section: 'A', match: 'x', line: '- [x] #approved' }]
    ]) {
      const result = await call(name, args).then(text, (e) => e.message);
      expect(await get(p)).not.toContain('#approved');
      if (name !== 'complete-task') expect(result).toMatch(/Only a person/);
    }
  });
});
