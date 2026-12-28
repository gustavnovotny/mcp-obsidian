import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm, symlink, realpath } from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { randomBytes } from 'crypto';
import { resolveImagePath, readImage } from '../src/images.js';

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

const blank = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } });

describe('readImage', () => {
  it('returns small image unchanged', async () => {
    const bytes = await blank(100, 50).png().toBuffer();
    await put('a.png', bytes);
    const image = await readImage(vault, 'a.png');
    expect(image).toMatchObject({ mimeType: 'image/png', path: 'a.png', width: 100, height: 50 });
    expect(Buffer.from(image.data, 'base64').equals(bytes)).toBe(true);
  });

  it('takes the mime type from content, not the extension', async () => {
    await put('a.png', await blank(10, 10).jpeg().toBuffer());
    expect((await readImage(vault, 'a.png')).mimeType).toBe('image/jpeg');
  });

  it('downscales large image', async () => {
    await put('a.png', await blank(4000, 2000).png().toBuffer());
    const image = await readImage(vault, 'a.png');
    expect(image).toMatchObject({ width: 1568, height: 784 });
    const meta = await sharp(Buffer.from(image.data, 'base64')).metadata();
    expect(meta).toMatchObject({ width: 1568, height: 784 });
  });

  it('applies EXIF rotation when resizing', async () => {
    await put('a.jpg', await blank(3000, 1000).jpeg().withMetadata({ orientation: 6 }).toBuffer());
    const image = await readImage(vault, 'a.jpg');
    expect(image.height).toBe(1568);
    expect(image.width).toBeLessThan(image.height);
  });

  it('recompresses oversized output', async () => {
    const noise = await sharp(randomBytes(1500 * 1500 * 3), { raw: { width: 1500, height: 1500, channels: 3 } })
      .png().toBuffer();
    await put('a.png', noise);
    const image = await readImage(vault, 'a.png');
    expect(image.mimeType).toBe('image/jpeg');
    expect(Buffer.from(image.data, 'base64').length).toBeLessThanOrEqual(3.75 * 1024 * 1024);
  });

  it('rejects file over limit', async () => {
    await put('a.png', Buffer.alloc(10 * 1024 * 1024 + 1));
    await expect(readImage(vault, 'a.png')).rejects.toThrow(/exceeds/i);
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['garbage', Buffer.from('not an image')]
  ])('reports %s file', async (_name, bytes) => {
    await put('a.png', bytes);
    await expect(readImage(vault, 'a.png')).rejects.toThrow(/Cannot read image/);
  });

  it('reports truncated file', async () => {
    const bytes = await blank(200, 200).png().toBuffer();
    await put('a.png', bytes.subarray(0, 60));
    await expect(readImage(vault, 'a.png')).rejects.toThrow(/Cannot read image/);
  });

  it('never modifies the original', async () => {
    const bytes = await blank(4000, 2000).png().toBuffer();
    const file = await put('P/a.png', bytes);
    const before = (await stat(file)).mtimeMs;
    await readImage(vault, 'P/a.png');
    expect((await readFile(file)).equals(bytes)).toBe(true);
    expect((await stat(file)).mtimeMs).toBe(before);
    expect(await readdir(path.join(vault, 'P'))).toEqual(['a.png']);
  });
});

describe('markdown embeds', () => {
  it.each([
    '![](Pasted%20image.png)',
    '![alt text](assets/Pasted%20image.png)',
    '![](<assets/Pasted image.png>)',
    '![](assets/Pasted%20image.png "Title")',
    '<Pasted image.png>',
    '![[Pasted image.png#anchor]]'
  ])('resolves %s', async (link) => {
    const file = await put('assets/Pasted image.png');
    expect(await resolveImagePath(vault, link)).toBe(file);
  });

  it('keeps parentheses in a markdown target', async () => {
    const file = await put('assets/Graf (1).png');
    expect(await resolveImagePath(vault, '![](assets/Graf%20(1).png)')).toBe(file);
  });
});

describe('downscale reporting', () => {
  it('reports the original size of a downscaled image', async () => {
    await put('tall.png', await blank(1200, 20000).png().toBuffer());
    expect(await readImage(vault, 'tall.png')).toMatchObject({
      width: 94, height: 1568, originalWidth: 1200, originalHeight: 20000
    });
  });
});

describe('case-insensitive lookup', () => {
  it.each(['foto.jpg', 'FOTO.JPG', 'Assets/foto.jpg', '![[foto.JPG]]'])('finds Foto.JPG by %s', async (link) => {
    const file = await put('assets/Foto.JPG');
    expect(await resolveImagePath(vault, link)).toBe(file);
  });

  it('prefers the exact case over another match', async () => {
    await put('P/Foto.png');
    const exact = await put('Q/foto.png');
    expect(await resolveImagePath(vault, 'foto.png')).toBe(exact);
  });

  it('prefers the note folder even when only the case differs there', async () => {
    const near = await put('P/img/Foto.png');
    await put('Q/foto.png');
    expect(await resolveImagePath(vault, 'foto.png', 'P/n.md')).toBe(near);
  });

  it('is ambiguous when only differently cased names match', async () => {
    await put('P/Foto.png');
    await put('Q/FOTO.png');
    await expect(resolveImagePath(vault, 'foto.png')).rejects.toThrow(/Ambiguous/);
  });
});

describe('missing ../ target', () => {
  it('is reported as not found when it stays inside the vault', async () => {
    await expect(resolveImagePath(vault, '../assets/nope.png', 'P/n.md'))
      .rejects.toThrow(/Resource not found/);
  });

  it.each([['../nope.png', undefined], ['../../nope.png', 'P/n.md']])(
    'is still denied when %s leaves the vault', async (link, note) => {
      await expect(resolveImagePath(vault, link, note)).rejects.toThrow(/traversal/i);
    });
});
