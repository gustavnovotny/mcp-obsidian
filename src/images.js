import { readFile, realpath, stat } from 'fs/promises';
import { glob, escape } from 'glob';
import path from 'path';
import sharp from 'sharp';
import { config } from './config.js';
import { Errors } from './errors.js';
import { validatePathWithinBase, validateFileSize } from './validation.js';

const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const FORMATS = ['png', 'jpeg', 'gif', 'webp'];
const MAX_EDGE = 1568;
const MAX_OUTPUT_BYTES = 3.75 * 1024 * 1024;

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

/**
 * Loads an image for sending to a client. Downscaling and re-encoding happen
 * in memory only; the file in the vault is never written.
 * @param {string} vaultPath - The vault root path
 * @param {string} imagePath - Path, filename or embed link
 * @param {string} [notePath] - Note that references the image
 * @returns {Promise<{data: string, mimeType: string, path: string, width: number, height: number}>}
 */
export async function readImage(vaultPath, imagePath, notePath) {
  const file = await resolveImagePath(vaultPath, imagePath, notePath);
  const relative = path.relative(await realpath(vaultPath), file);

  const size = validateFileSize((await stat(file)).size, config.limits.maxFileSize);
  if (!size.valid) throw Errors.invalidParams(size.error, { path: relative });

  const input = await readFile(file);
  try {
    const meta = await sharp(input).metadata();
    if (!FORMATS.includes(meta.format)) {
      throw new Error(`unsupported content type ${meta.format}`);
    }
    // Decodes all pixels, so truncated files fail here instead of at the client.
    await sharp(input).stats();

    let data = input;
    let format = meta.format;
    const turned = meta.orientation >= 5;
    let width = turned ? meta.height : meta.width;
    let height = turned ? meta.width : meta.height;

    if (Math.max(width, height) > MAX_EDGE) {
      const resized = await sharp(input)
        .rotate()
        .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside' })
        .toBuffer({ resolveWithObject: true });
      data = resized.data;
      ({ width, height } = resized.info);
    }

    if (data.length > MAX_OUTPUT_BYTES) {
      const jpeg = await sharp(data)
        .rotate()
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 85 })
        .toBuffer({ resolveWithObject: true });
      data = jpeg.data;
      format = 'jpeg';
      ({ width, height } = jpeg.info);
    }

    return { data: data.toString('base64'), mimeType: `image/${format}`, path: relative, width, height };
  } catch (error) {
    throw Errors.invalidParams(`Cannot read image: ${error.message}`, { path: relative });
  }
}
