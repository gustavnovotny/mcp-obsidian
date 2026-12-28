import { readFile, realpath, stat } from 'fs/promises';
import { glob, escape } from 'glob';
import path from 'path';
import { config } from './config.js';
import { Errors } from './errors.js';
import { validatePathWithinBase, validateFileSize } from './validation.js';

const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const FORMATS = ['png', 'jpeg', 'gif', 'webp'];
const MAX_EDGE = 1568;
const MAX_OUTPUT_BYTES = 3.75 * 1024 * 1024;

/**
 * Loaded on first use: a missing native dependency must break only read-image,
 * not the whole server.
 */
async function loadSharp() {
  try {
    return (await import('sharp')).default;
  } catch (error) {
    throw Errors.internalError(`Image support is not installed (run npm ci): ${error.message}`);
  }
}

/** Strips the embed syntax around a link: `![[x]]`, `![alt](x "title")`, `<x>`. */
function unwrapLink(link) {
  const text = link.trim();
  const wiki = text.match(/^!?\[\[(.*)\]\]$/s);
  if (wiki) return wiki[1];
  const markdown = text.match(/^!?\[[^\]]*\]\((.*)\)$/s);
  const target = markdown ? markdown[1].trim().replace(/\s+"[^"]*"$/, '') : text;
  return target.replace(/^<(.*)>$/s, '$1');
}

/**
 * Turns a link as copied from a note (`![[a.png|300]]`, `a%20b.png`) into path candidates.
 */
function linkCandidates(link) {
  // An #anchor after the extension is not part of the filename.
  const clean = unwrapLink(link).split('|')[0].trim()
    .replace(/(\.(?:png|jpe?g|gif|webp))#.*$/i, '$1');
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
  let inside = false;
  for (const from of [base, noteDir].filter(Boolean)) {
    for (const candidate of candidates) {
      const full = path.resolve(from, candidate);
      if (!full.startsWith(base + path.sep)) {
        escaped = true;
        continue;
      }
      inside = true;
      if (await isFile(full)) return confine(base, full);
    }
  }

  for (const cwd of [noteDir, base].filter(Boolean)) {
    for (const candidate of candidates) {
      if (path.isAbsolute(candidate) || candidate.split('/').includes('..')) continue;
      // Obsidian resolves links regardless of case; an exact-case match still wins.
      const found = await glob(`**/${escape(candidate)}`, {
        cwd, absolute: true, nodir: true, nobrace: true, nocase: true
      });
      const suffix = path.sep + path.normalize(candidate);
      const exact = found.filter((m) => m.endsWith(suffix));
      const matches = exact.length ? exact : found;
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

  // `../x` can leave the vault from its root yet stay inside from the note's folder.
  if (escaped && !inside) {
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
 * @returns {Promise<{data: string, mimeType: string, path: string, width: number, height: number,
 *   originalWidth?: number, originalHeight?: number}>} original size only when downscaled
 */
export async function readImage(vaultPath, imagePath, notePath) {
  const file = await resolveImagePath(vaultPath, imagePath, notePath);
  const relative = path.relative(await realpath(vaultPath), file);

  const size = validateFileSize((await stat(file)).size, config.limits.maxFileSize);
  if (!size.valid) throw Errors.invalidParams(size.error, { path: relative });

  const input = await readFile(file);
  const sharp = await loadSharp();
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
    let original = {};

    if (Math.max(width, height) > MAX_EDGE) {
      original = { originalWidth: width, originalHeight: height };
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

    return { data: data.toString('base64'), mimeType: `image/${format}`, path: relative, width, height, ...original };
  } catch (error) {
    throw Errors.invalidParams(`Cannot read image: ${error.message}`, { path: relative });
  }
}
