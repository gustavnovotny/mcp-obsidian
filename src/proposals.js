/**
 * Rules of the proposals mode (MCP_PROPOSALS=1): an agent creates new notes and edits its drafts,
 * but only a person approves. An approved note is closed for the agent.
 */

import { readdir } from 'fs/promises';
import path from 'path';
import { Errors } from './errors.js';

/**
 * The frontmatter as the most generous reader would see it: only a line that is exactly `---`
 * closes it (not `...` or `---x`), and an unclosed one runs to the end of the note.
 */
function frontmatterOf(text) {
  const match = text.match(/^\s*---[ \t]*\n([\s\S]*?)(?:\n---[ \t]*(?=\n|$)|$)/);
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
  return (frontmatter !== null && /approved/i.test(frontmatter)) || /(?<![\p{L}\p{N}_])#approved\b/iu.test(text);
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
  if (frontmatterOf(normalizeText(after))?.includes('\\')) {
    throw Errors.accessDenied('Backslashes are not allowed in the frontmatter of a proposal.', { path: notePath });
  }
}

const fold = (name) => name.normalize('NFC').toLowerCase();

/**
 * Refuses a path that differs from an existing file or folder only in letter case or accent form.
 * Sync clients on case-insensitive systems would merge the two, overwriting an approved note.
 * @param {string} vaultPath - The vault root path
 * @param {string} notePath - The path about to be written
 */
export async function checkNoTwin(vaultPath, notePath) {
  let folder = path.resolve(vaultPath);
  for (const part of path.relative(folder, path.resolve(folder, notePath)).split(path.sep)) {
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
