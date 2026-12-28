import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import os from 'os';
import path from 'path';

// Stands in for a deployment where `npm ci` has not installed sharp yet.
vi.mock('sharp', () => {
  throw new Error("Cannot find package 'sharp'");
});

describe('server without sharp installed', () => {
  it('still loads, and only read-image fails', async () => {
    const { createServer } = await import('../src/server.js');
    const { readImage } = await import('../src/images.js');
    const vault = await mkdtemp(path.join(os.tmpdir(), 'nosharp-'));
    try {
      await writeFile(path.join(vault, 'a.png'), 'x');
      expect(createServer(vault)).toBeDefined();
      await expect(readImage(vault, 'a.png')).rejects.toThrow(/Image support is not installed/);
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });
});
