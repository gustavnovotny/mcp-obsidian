import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

let vault;
let client;
let previousReadOnly;

beforeEach(async () => {
  previousReadOnly = process.env.MCP_READONLY;
  process.env.MCP_READONLY = '1';
  vault = await mkdtemp(path.join(os.tmpdir(), 'read-image-'));
  await writeFile(path.join(vault, 'ok.png'),
    await sharp({ create: { width: 20, height: 10, channels: 3, background: '#000' } }).png().toBuffer());
  await writeFile(path.join(vault, 'bad.png'), 'not an image');

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1.0.0' });
  await createServer(vault).connect(serverSide);
  await client.connect(clientSide);
});

afterEach(async () => {
  if (previousReadOnly === undefined) delete process.env.MCP_READONLY;
  else process.env.MCP_READONLY = previousReadOnly;
  await client.close();
  await rm(vault, { recursive: true, force: true });
});

const readImage = (args) => client.callTool({ name: 'read-image', arguments: args });

describe('read-image tool', () => {
  it('lists read-image in read-only mode', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('read-image');
  });

  it('returns image content', async () => {
    const result = await readImage({ path: 'ok.png' });
    expect(result.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(result.content[1]).toEqual({ type: 'text', text: 'ok.png (20x10)' });
  });

  it('says when the image was downscaled', async () => {
    await writeFile(path.join(vault, 'big.png'),
      await sharp({ create: { width: 4000, height: 2000, channels: 3, background: '#000' } }).png().toBuffer());
    const result = await readImage({ path: 'big.png' });
    expect(result.content[1].text).toBe('big.png (1568x784, downscaled from 4000x2000)');
  });

  it('returns error for corrupt file and keeps serving', async () => {
    await expect(readImage({ path: 'bad.png' })).rejects.toThrow(/Cannot read image/);
    expect((await readImage({ path: 'ok.png' })).content[0].type).toBe('image');
  });
});
