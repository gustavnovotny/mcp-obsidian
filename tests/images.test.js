import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'fs/promises';
import os from 'os';
import path from 'path';
import { resolveImagePath } from '../src/images.js';

let root;
let vault;

async function put(rel, content = 'x') {
  const full = path.join(vault, rel);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  return full;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'images-')));
  vault = path.join(root, 'vault');
  await mkdir(vault);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('resolveImagePath', () => {
  it('finds exact vault path', async () => {
    const file = await put('media/a.png');
    expect(await resolveImagePath(vault, 'media/a.png')).toBe(file);
  });

  it('prefers note folder', async () => {
    const near = await put('P/img/a.png');
    await put('Q/a.png');
    expect(await resolveImagePath(vault, 'a.png', 'P/n.md')).toBe(near);
  });

  it('finds unique basename anywhere', async () => {
    const file = await put('assets/a.png');
    expect(await resolveImagePath(vault, 'a.png', 'P/n.md')).toBe(file);
  });

  it('rejects ambiguous name and lists both matches', async () => {
    await put('P/a.png');
    await put('Q/a.png');
    const error = await resolveImagePath(vault, 'a.png').catch((e) => e);
    expect(error.message).toMatch(/Ambiguous/);
    expect(error.message).toContain('P/a.png');
    expect(error.message).toContain('Q/a.png');
  });

  it.each(['![[a.png|300]]', 'a.png|300', '![[a.png]]'])('strips wikilink syntax from %s', async (link) => {
    const file = await put('assets/a.png');
    expect(await resolveImagePath(vault, link)).toBe(file);
  });

  it('decodes %20', async () => {
    const file = await put('assets/Pasted image.png');
    expect(await resolveImagePath(vault, 'Pasted%20image.png')).toBe(file);
  });

  it('resolves ../ relative to note', async () => {
    const file = await put('assets/a.png');
    expect(await resolveImagePath(vault, '../assets/a.png', 'P/n.md')).toBe(file);
  });

  it('handles uppercase extension and brackets', async () => {
    const file = await put('assets/Graf (1) [v2] {x}.PNG');
    expect(await resolveImagePath(vault, 'Graf (1) [v2] {x}.PNG')).toBe(file);
  });

  it('rejects traversal', async () => {
    await writeFile(path.join(root, 'secret.png'), 'x');
    await expect(resolveImagePath(vault, '../secret.png')).rejects.toThrow();
    await expect(resolveImagePath(vault, '../../secret.png', 'P/n.md')).rejects.toThrow();
  });

  it('rejects symlink leaving vault', async () => {
    await writeFile(path.join(root, 'secret.png'), 'x');
    await symlink(path.join(root, 'secret.png'), path.join(vault, 'link.png'));
    await expect(resolveImagePath(vault, 'link.png')).rejects.toThrow(/outside/i);
  });

  it.each(['x.svg', 'x.md'])('rejects unsupported type %s', async (name) => {
    await put(name);
    await expect(resolveImagePath(vault, name)).rejects.toThrow(/Unsupported image type/);
  });

  it('reports missing file', async () => {
    await expect(resolveImagePath(vault, 'nope.png')).rejects.toThrow(/Resource not found/);
  });
});
