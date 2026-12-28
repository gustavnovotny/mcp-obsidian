import { realpath, stat } from 'fs/promises';
import { glob, escape } from 'glob';
import path from 'path';
import { Errors } from './errors.js';
import { validatePathWithinBase } from './validation.js';

const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/**
 * Turns a link as copied from a note (`![[a.png|300]]`, `a%20b.png`) into path candidates.
 */
function linkCandidates(link) {
  const wiki = link.trim().match(/^!?\[\[(.*)\]\]$/s);
  const clean = (wiki ? wiki[1] : link).split('|')[0].trim();
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // A literal % in a filename is not an encoding.
  }
  return [...new Set([clean, decoded])];
}

async function isFile(fullPath) {
  try {
    return (await stat(fullPath)).isFile();
  } catch {
    return false;
  }
}

/** Resolves symlinks and refuses anything that ends up outside the vault. */
async function confine(vaultPath, fullPath) {
  const [realBase, realFile] = await Promise.all([realpath(vaultPath), realpath(fullPath)]);
  if (!realFile.startsWith(realBase + path.sep)) {
    throw Errors.accessDenied('Image resolves outside the vault', { path: fullPath });
  }
  return realFile;
}

/**
 * Finds an image in the vault: exact path, relative to the note's folder,
 * then by name under the note's folder, then by name anywhere.
 * @param {string} vaultPath - The vault root path
 * @param {string} imagePath - Path, filename or embed link
 * @param {string} [notePath] - Note that references the image
 * @returns {Promise<string>} Absolute real path of the image
 */
export async function resolveImagePath(vaultPath, imagePath, notePath) {
  const base = path.resolve(vaultPath);
  let noteDir = null;
  if (notePath) {
    const note = validatePathWithinBase(base, notePath);
    if (!note.valid) throw Errors.accessDenied(note.error, { path: notePath });
    noteDir = path.dirname(note.resolvedPath);
  }

  const candidates = linkCandidates(imagePath);
  if (!candidates.some((c) => EXTENSIONS.includes(path.extname(c).toLowerCase()))) {
    throw Errors.invalidParams(
      `Unsupported image type (supported: ${EXTENSIONS.join(', ')})`,
      { path: imagePath }
    );
  }

  let escaped = false;
  for (const from of [base, noteDir].filter(Boolean)) {
    for (const candidate of candidates) {
      const full = path.resolve(from, candidate);
      if (!full.startsWith(base + path.sep)) {
        escaped = true;
      } else if (await isFile(full)) {
        return confine(base, full);
      }
    }
  }

  for (const cwd of [noteDir, base].filter(Boolean)) {
    for (const candidate of candidates) {
      if (path.isAbsolute(candidate) || candidate.split('/').includes('..')) continue;
      const matches = await glob(`**/${escape(candidate)}`, {
        cwd, absolute: true, nodir: true, nobrace: true
      });
      if (matches.length === 1) return confine(base, matches[0]);
      if (matches.length > 1) {
        const list = matches.map((m) => path.relative(base, m)).sort().join(', ');
        throw Errors.invalidParams(
          `Ambiguous image path "${imagePath}" matches: ${list}. Please specify the full path.`,
          { path: imagePath, matches: list }
        );
      }
    }
  }

  if (escaped) {
    throw Errors.accessDenied('Path traversal attempt detected', { path: imagePath });
  }
  throw Errors.resourceNotFound(imagePath, { path: imagePath });
}
