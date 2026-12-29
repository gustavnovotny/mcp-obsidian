/**
 * Rules of the proposals mode (MCP_PROPOSALS=1): an agent creates new notes and edits its drafts,
 * but only a person approves. An approved note is closed for the agent.
 */

import { createHash } from 'crypto';
import { open, readdir, rm, stat } from 'fs/promises';
import os from 'os';
import path from 'path';
import { Errors } from './errors.js';

/**
 * The frontmatter as the most generous reader would see it: only a line that is exactly `---`
 * closes it (not `...` or `---x`), and an unclosed one runs to the end of the note.
 */
function frontmatterOf(text) {
  // Anything after the opening dashes counts too: readers differ in what they accept there
  const match = text.match(/^\s*---([\s\S]*?)(?:\n---[ \t]*(?=\n|$)|$)/);
  return match ? match[1] : null;
}

const normalizeText = (content) => (content || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/**
 * Checks whether the content carries the approval mark. Deliberately strict: any form of the word
 * in the frontmatter counts, because a script acts on it.
 * @param {string} content - The note content
 * @returns {boolean} True when the note is marked as approved
 */
export function isApproved(content) {
  const text = normalizeText(content);
  const frontmatter = frontmatterOf(text);
  return (frontmatter !== null && /approved/i.test(frontmatter)) || /(?<![\p{L}\p{N}])#approved(?![\p{L}\p{N}])/iu.test(text);
}

/**
 * Refuses a change of an approved note and content that would approve itself
 * @param {string} notePath - The note path, for the message
 * @param {string|null} before - Content before the change, null for a new note
 * @param {string} after - Content after the change
 */
export function checkProposal(notePath, before, after) {
  if (before !== null && isApproved(before)) {
    throw Errors.accessDenied(`"${notePath}" is approved and can no longer be changed. Create a new proposal.`, { path: notePath });
  }
  if (isApproved(after)) {
    throw Errors.accessDenied('Only a person may mark a note as approved. Leave the approval out.', { path: notePath });
  }
  // YAML escapes such as "\u0061pproved" would spell the word without showing it
  // and type tags such as !!binary would encode it
  if (/\\|!!|!</.test(frontmatterOf(normalizeText(after)) ?? '')) {
    throw Errors.accessDenied('Backslashes and YAML type tags are not allowed in the frontmatter of a proposal.', { path: notePath });
  }
}

// Upper then lower case folds pairs that toLowerCase alone keeps apart, such as ß and SS
const fold = (name) => name.normalize('NFD').toUpperCase().toLowerCase();

// Sync clients turn these into a slash or a space, or cannot store them
const UNSAFE_PATH = /[\\:\u0000-\u001f\u007f\u00a0\u202f]/;

/**
 * Refuses a path with characters that sync clients change, and one that differs from an existing file or folder only in letter case or accent form.
 * Sync clients on case-insensitive systems would merge the two, overwriting an approved note.
 * @param {string} vaultPath - The vault root path
 * @param {string} notePath - The path about to be written
 */
export async function checkNoTwin(vaultPath, notePath) {
  let folder = path.resolve(vaultPath);
  const relative = path.relative(folder, path.resolve(folder, notePath));
  if (UNSAFE_PATH.test(relative)) {
    throw Errors.invalidParams('Backslashes, colons, control characters and non-breaking spaces are not allowed in a proposal path.', { path: notePath });
  }
  for (const part of relative.split(path.sep)) {
    let names;
    try {
      names = await readdir(folder);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const twin = names.find((name) => name !== part && fold(name) === fold(part));
    if (twin) {
      throw Errors.invalidParams(`"${part}" differs only in letter case or accents from the existing "${twin}". Use the existing name or choose another one.`, { path: notePath });
    }
    folder = path.join(folder, part);
  }
}

const STALE_LOCK_MS = 30000;

/**
 * Runs one write at a time per vault, also across server processes (one per request). Without it
 * two writes, each allowed on its own, can interleave into a file that neither check has seen.
 * The lock lives outside the vault, so sync never sees it.
 * @param {string} vaultPath - The vault root path
 * @param {function(): Promise<*>} write - Reads, checks and writes the note
 */
export async function withWriteLock(vaultPath, write) {
  const id = createHash('sha256').update(path.resolve(vaultPath)).digest('hex').slice(0, 16);
  const lock = path.join(os.tmpdir(), `mcp-write-${id}.lock`);
  const deadline = Date.now() + 2 * STALE_LOCK_MS;
  for (;;) {
    try {
      await (await open(lock, 'wx')).close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      // A process killed in the middle of a write leaves its lock behind
      if (age > STALE_LOCK_MS) await rm(lock, { force: true });
      else if (Date.now() > deadline) throw Errors.internalError('Another write is still running. Try again.');
      else await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
    }
  }
  try {
    return await write();
  } finally {
    await rm(lock, { force: true });
  }
}
