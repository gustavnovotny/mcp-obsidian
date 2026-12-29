import { readFile, writeFile, mkdir, unlink, access, stat } from 'fs/promises';
import { constants } from 'fs';
import { glob } from 'glob';
import path from 'path';
import { Errors, MCPError } from './errors.js';
import { config } from './config.js';

// Import pure functions
import { findMatchesInContent, findMatchesWithOperators, transformSearchResults, paginateSearchResults, paginateArray } from './search.js';
import { extractTags as extractTagsPure, hasAllTags } from './tags.js';
import { extractH1Title, titleMatchesQuery, transformTitleResults } from './title-search.js';
import { extractNoteMetadata, transformBatchMetadata } from './metadata.js';
import { extractWikilinks, extractLinks, createLinkResolver, isMoc } from './links.js';
import { checkProposal, checkNoTwin, withWriteLock } from './proposals.js';
import { appendUnderSection, tickOrAppendTask } from './journal.js';
import { 
  validatePathWithinBase, 
  validateMarkdownExtension, 
  validateRequiredParameters,
  validateFileSize as validateFileSizePure,
  sanitizeContent as sanitizeContentPure
} from './validation.js';

/**
 * Wrapper to convert validation results to exceptions
 */
function assertValid(validationResult, errorFactory) {
  if (!validationResult.valid) {
    throw errorFactory(validationResult.error, validationResult);
  }
  return validationResult;
}

/**
 * Search for content in vault (I/O function using pure functions)
 */
export async function searchVault(vaultPath, query, searchPath, caseSensitive = false, contextOptions = {}, limit = 100, offset = 0) {
  // Validate using pure function
  const paramValidation = validateRequiredParameters({ query }, ['query']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));

  // Validate search path if provided
  if (searchPath) {
    const pathValidation = validatePathWithinBase(vaultPath, searchPath);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: searchPath }));
  }

  // I/O: Get files
  const searchPattern = searchPath
    ? path.join(vaultPath, searchPath, '**/*.md')
    : path.join(vaultPath, '**/*.md');
  const files = await glob(searchPattern);

  // Sort files for consistent pagination across requests
  files.sort();

  // Process files with pure functions
  const fileMatches = [];
  const totalFiles = files.length;

  for (const file of files) {
    try {
      // I/O: Check file size
      const stats = await stat(file);
      const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);

      if (!sizeValidation.valid) {
        continue; // Skip large files
      }

      // I/O: Read file
      const content = await readFile(file, 'utf-8');

      // Check if query contains operators
      const hasOperators = /\b(AND|OR|NOT)\b|[:\-()]|"/.test(query);

      let matches;
      if (hasOperators) {
        // Extract metadata for operator-based search
        const titleData = extractH1Title(content);
        const tags = extractTagsPure(content);
        const metadata = {
          title: titleData ? titleData.title : '',
          tags
        };

        // Use operator-based search
        matches = findMatchesWithOperators(content, query, metadata, caseSensitive, contextOptions);
      } else {
        // Use simple string matching for backward compatibility
        matches = findMatchesInContent(content, query, caseSensitive, contextOptions);
      }

      if (matches.length > 0) {
        fileMatches.push({ file, matches });
      }
    } catch (error) {
      // Skip files with read errors
      continue;
    }
  }

  // Pure: Transform and paginate results
  const results = transformSearchResults(fileMatches, vaultPath);
  return paginateSearchResults(results, limit, offset);
}

/**
 * Search for notes by title (I/O function using pure functions)
 */
export async function searchByTitle(vaultPath, query, searchPath, caseSensitive = false, limit = 100, offset = 0) {
  // Validate using pure function
  const paramValidation = validateRequiredParameters({ query }, ['query']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));

  // Check for empty query
  if (!query || query.trim() === '') {
    throw Errors.invalidParams('query cannot be empty');
  }

  // Validate search path if provided
  if (searchPath) {
    const pathValidation = validatePathWithinBase(vaultPath, searchPath);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: searchPath }));
  }

  // I/O: Get files
  const searchPattern = searchPath
    ? path.join(vaultPath, searchPath, '**/*.md')
    : path.join(vaultPath, '**/*.md');
  const files = await glob(searchPattern);

  // Sort files for consistent pagination across requests
  files.sort();

  // Process files with pure functions
  const fileTitleMatches = [];

  for (const file of files) {
    try {
      // I/O: Check file size
      const stats = await stat(file);
      const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);

      if (!sizeValidation.valid) {
        continue; // Skip large files
      }

      // I/O: Read file
      const content = await readFile(file, 'utf-8');

      // Pure: Extract title (H1), with filename fallback.
      // Obsidian commonly uses the filename as the note title (no H1 heading),
      // so match the query against the H1 first and against the basename as a fallback.
      const titleInfo = extractH1Title(content);
      const basename = path.basename(file, '.md');

      if (titleInfo && titleMatchesQuery(titleInfo.title, query, caseSensitive)) {
        fileTitleMatches.push({ file, titleInfo });
      } else if (titleMatchesQuery(basename, query, caseSensitive)) {
        fileTitleMatches.push({ file, titleInfo: { title: basename, line: 1 } });
      }
    } catch (error) {
      // Skip files with read errors
      continue;
    }
  }

  // Pure: Transform and paginate results
  const transformedResults = transformTitleResults(fileTitleMatches, vaultPath);
  const { items: paginatedResults, pagination } = paginateArray(transformedResults.results, limit, offset);

  return {
    results: paginatedResults,
    count: paginatedResults.length,
    filesSearched: files.length,
    pagination
  };
}

/**
 * List notes in vault (I/O function)
 */
export async function listNotes(vaultPath, directory, limit = 100, offset = 0) {
  // Validate directory path if provided
  if (directory) {
    const pathValidation = validatePathWithinBase(vaultPath, directory);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: directory }));
  }

  const searchPath = directory
    ? path.join(vaultPath, directory, '**/*.md')
    : path.join(vaultPath, '**/*.md');

  const files = await glob(searchPath);
  const allNotes = files.map(file => path.relative(vaultPath, file)).sort();

  // Apply pagination
  const { items: paginatedNotes, pagination } = paginateArray(allNotes, limit, offset);

  return {
    notes: paginatedNotes,
    count: paginatedNotes.length,
    pagination
  };
}

async function resolveNotePath(vaultPath, notePath) {
  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

  const fullPath = pathValidation.resolvedPath;

  try {
    await access(fullPath, constants.R_OK);
    return fullPath;
  } catch {
    // Fallback: search by filename
  }

  const basename = path.basename(notePath);
  const searchPattern = path.join(vaultPath, '**', basename);
  const matches = await glob(searchPattern);

  if (matches.length === 0) {
    throw Errors.resourceNotFound(notePath, { path: notePath });
  }

  if (matches.length === 1) {
    return matches[0];
  }

  // Multiple matches - report ambiguity
  const relativePaths = matches.map(m => path.relative(vaultPath, m)).join(', ');
  throw Errors.invalidParams(
    `Ambiguous path "${notePath}" matches multiple notes: ${relativePaths}. Please specify the full path.`,
    { path: notePath, matches: relativePaths }
  );
}

/**
 * Read note content (I/O function with validation)
 */
export async function readNote(vaultPath, notePath) {
  // Pure validations
  const paramValidation = validateRequiredParameters({ path: notePath }, ['path']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));

  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

  // Resolve path with wikilink-style fallback
  const fullPath = await resolveNotePath(vaultPath, notePath);

  // I/O: Check file size
  try {
    const stats = await stat(fullPath);
    const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);
    assertValid(sizeValidation, (msg, data) =>
      Errors.invalidParams(msg, { path: notePath, ...data })
    );
  } catch (error) {
    if (error instanceof MCPError) {
      throw error;
    }
    throw Errors.resourceNotFound(notePath, { path: notePath });
  }

  // I/O: Read file
  try {
    const content = await readFile(fullPath, 'utf-8');
    return content;
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Errors.resourceNotFound(notePath, { path: notePath });
    }
    throw Errors.internalError(`Failed to read note: ${error.message}`, { path: notePath });
  }
}

// In the proposals mode every write holds the lock from its first read to the write
const guarded = (write) => (vaultPath, ...args) => (args.at(-1)?.proposals
  ? withWriteLock(vaultPath, () => write(vaultPath, ...args))
  : write(vaultPath, ...args));

export const writeNote = guarded(writeNoteUnlocked);
export const editNote = guarded(editNoteUnlocked);
export const appendNote = guarded(appendNoteUnlocked);
export const completeTask = guarded(completeTaskUnlocked);

/**
 * Write note content (I/O function with validation)
 */
async function writeNoteUnlocked(vaultPath, notePath, content, { proposals = false } = {}) {
  // Pure validations
  const paramValidation = validateRequiredParameters({ path: notePath, content }, ['path', 'content']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));
  
  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));
  
  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));
  
  const fullPath = pathValidation.resolvedPath;
  const dir = path.dirname(fullPath);
  
  // Pure: Sanitize content
  const sanitizedContent = sanitizeContentPure(content);
  if (proposals) {
    checkProposal(notePath, null, sanitizedContent);
    await checkNoTwin(vaultPath, fullPath);
  }
  
  // I/O: Write file
  try {
    await mkdir(dir, { recursive: true });
    // In the proposals mode an existing note is never overwritten
    await writeFile(fullPath, sanitizedContent, proposals ? { encoding: 'utf-8', flag: 'wx' } : 'utf-8');
    return notePath;
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw Errors.invalidParams(`"${notePath}" already exists. Use edit-note to change it or choose another name.`, { path: notePath });
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw Errors.accessDenied(`Permission denied: ${notePath}`, { path: notePath });
    }
    throw Errors.internalError(`Failed to write note: ${error.message}`, { path: notePath });
  }
}

/**
 * Replace one exact passage of a note (I/O function with validation)
 */
async function editNoteUnlocked(vaultPath, notePath, oldText, newText, { proposals = false } = {}) {
  const paramValidation = validateRequiredParameters({ path: notePath, oldText, newText }, ['path', 'oldText', 'newText']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));
  if (typeof oldText !== 'string' || typeof newText !== 'string') {
    throw Errors.invalidParams('oldText and newText must be text');
  }
  if (oldText === '') throw Errors.invalidParams('oldText cannot be empty');

  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

  try {
    if (proposals) await checkNoTwin(vaultPath, pathValidation.resolvedPath);
    // Bytes, not a string: decoding would damage anything that is not valid UTF-8
    const existing = await readFile(pathValidation.resolvedPath);
    const passage = Buffer.from(oldText, 'utf-8');
    const position = existing.indexOf(passage);
    if (position === -1) {
      const crlf = oldText.includes('\n') && existing.includes('\r\n')
        ? ' The note has CRLF line ends: write them as \\r\\n or replace one line at a time.'
        : '';
      throw Errors.invalidParams(`oldText was not found in "${notePath}", nothing was changed. Read the note again and copy the passage exactly.${crlf}`, { path: notePath });
    }
    if (existing.indexOf(passage, position + 1) !== -1) {
      throw Errors.invalidParams(`oldText occurs more than once in "${notePath}", nothing was changed. Add surrounding text to make it unique.`, { path: notePath });
    }
    const updated = Buffer.concat([
      existing.subarray(0, position),
      Buffer.from(sanitizeContentPure(newText), 'utf-8'),
      existing.subarray(position + passage.length)
    ]);
    if (proposals) checkProposal(notePath, existing.toString('utf-8'), updated.toString('utf-8'));
    await writeFile(pathValidation.resolvedPath, updated);
    return notePath;
  } catch (error) {
    if (error instanceof MCPError) throw error;
    if (error.code === 'ENOENT') throw Errors.resourceNotFound(notePath, { path: notePath });
    if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS') {
      throw Errors.accessDenied(`Permission denied: ${notePath}`, { path: notePath });
    }
    throw Errors.internalError(`Failed to edit note: ${error.message}`, { path: notePath });
  }
}

async function appendNoteUnlocked(vaultPath, notePath, section, line, createIfMissing, { proposals = false } = {}) {
  const paramValidation = validateRequiredParameters({ path: notePath, section, line }, ['path', 'section', 'line']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));

  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

  const fullPath = pathValidation.resolvedPath;
  const dir = path.dirname(fullPath);

  if (proposals) await checkNoTwin(vaultPath, fullPath);

  let existing;
  try {
    existing = await readFile(fullPath, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      existing = (createIfMissing != null && String(createIfMissing).length > 0)
        ? String(createIfMissing)
        : `# ${path.basename(notePath, '.md')}\n`;
    } else {
      throw Errors.internalError(`Failed to read note: ${error.message}`, { path: notePath });
    }
  }

  const updated = appendUnderSection(existing, section, line);
  const sanitized = sanitizeContentPure(updated);
  if (proposals) checkProposal(notePath, existing, sanitized);

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(fullPath, sanitized, 'utf-8');
    return notePath;
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw Errors.accessDenied(`Permission denied: ${notePath}`, { path: notePath });
    }
    throw Errors.internalError(`Failed to append note: ${error.message}`, { path: notePath });
  }
}

async function completeTaskUnlocked(vaultPath, notePath, section, match, line, createIfMissing, { proposals = false } = {}) {
  const paramValidation = validateRequiredParameters({ path: notePath, section, match, line }, ['path', 'section', 'match', 'line']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));

  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

  const fullPath = pathValidation.resolvedPath;
  const dir = path.dirname(fullPath);

  if (proposals) await checkNoTwin(vaultPath, fullPath);

  let existing;
  try {
    existing = await readFile(fullPath, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      existing = (createIfMissing != null && String(createIfMissing).length > 0)
        ? String(createIfMissing)
        : `# ${path.basename(notePath, '.md')}\n`;
    } else {
      throw Errors.internalError(`Failed to read note: ${error.message}`, { path: notePath });
    }
  }

  const { ticked, content } = tickOrAppendTask(existing, section, match, line);
  const sanitized = sanitizeContentPure(content);
  if (proposals) checkProposal(notePath, existing, sanitized);

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(fullPath, sanitized, 'utf-8');
    return { notePath, ticked };
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw Errors.accessDenied(`Permission denied: ${notePath}`, { path: notePath });
    }
    throw Errors.internalError(`Failed to complete task: ${error.message}`, { path: notePath });
  }
}

/**
 * Delete note (I/O function with validation)
 */
export async function deleteNote(vaultPath, notePath) {
  // Pure validations
  const paramValidation = validateRequiredParameters({ path: notePath }, ['path']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));
  
  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));
  
  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));
  
  const fullPath = pathValidation.resolvedPath;
  
  // I/O: Check file exists
  try {
    await access(fullPath, constants.W_OK);
  } catch (error) {
    throw Errors.resourceNotFound(notePath, { path: notePath });
  }
  
  // I/O: Delete file
  try {
    await unlink(fullPath);
    return notePath;
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Errors.resourceNotFound(notePath, { path: notePath });
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw Errors.accessDenied(`Permission denied: ${notePath}`, { path: notePath });
    }
    throw Errors.internalError(`Failed to delete note: ${error.message}`, { path: notePath });
  }
}

/**
 * Search notes by tags (I/O function using pure functions)
 */
export async function searchByTags(vaultPath, searchTags, directory = null, caseSensitive = false) {
  // Validate directory path if provided
  if (directory) {
    const pathValidation = validatePathWithinBase(vaultPath, directory);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: directory }));
  }
  
  const searchPattern = directory
    ? path.join(vaultPath, directory, '**/*.md')
    : path.join(vaultPath, '**/*.md');

  const files = await glob(searchPattern);

  // Sort files for consistent results
  files.sort();

  const results = [];
  
  for (const file of files) {
    try {
      // I/O: Read file
      const content = await readFile(file, 'utf-8');
      
      // Pure: Extract tags and check match
      const fileTags = extractTagsPure(content);
      
      if (hasAllTags(fileTags, searchTags, caseSensitive)) {
        results.push({
          path: path.relative(vaultPath, file),
          tags: fileTags
        });
      }
    } catch (error) {
      // Skip files with read errors
      continue;
    }
  }
  
  return {
    notes: results,
    count: results.length
  };
}

/**
 * Get metadata for a note or multiple notes (I/O function using pure functions)
 */
export async function getNoteMetadata(vaultPath, notePath, options = {}) {
  const { batch = false, limit = 50, offset = 0 } = options;

  // Validate that we have either a path or batch mode
  if (!notePath && !batch) {
    throw Errors.invalidParams('Either path or batch mode must be specified');
  }

  // Single note mode
  if (notePath && !batch) {
    // Validate path
    const pathValidation = validatePathWithinBase(vaultPath, notePath);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

    const extensionValidation = validateMarkdownExtension(notePath);
    assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

    const fullPath = path.join(vaultPath, notePath);

    // I/O: Check file size
    const stats = await stat(fullPath);
    const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);
    assertValid(sizeValidation, (msg, data) =>
      Errors.invalidParams(msg, { path: notePath, ...data }));

    // I/O: Read file
    const content = await readFile(fullPath, 'utf-8');

    // Pure: Extract metadata
    return extractNoteMetadata(content, notePath);
  }

  // Batch mode
  const searchPattern = notePath
    ? path.join(vaultPath, notePath, '**/*.md')
    : path.join(vaultPath, '**/*.md');

  // I/O: Get files
  const allFiles = await glob(searchPattern);

  // Sort files for consistent pagination across requests
  allFiles.sort();

  // Apply pagination to file list BEFORE processing
  const { items: filesToProcess, pagination } = paginateArray(allFiles, limit, offset);

  // Process paginated files
  const metadataResults = [];

  for (const file of filesToProcess) {
    try {
      // I/O: Check file size
      const stats = await stat(file);
      const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);

      if (!sizeValidation.valid) {
        metadataResults.push({
          file,
          error: new Error(sizeValidation.error)
        });
        continue;
      }

      // I/O: Read file
      const content = await readFile(file, 'utf-8');

      // Pure: Extract metadata
      const metadata = extractNoteMetadata(content, path.relative(vaultPath, file));
      metadataResults.push({ file, metadata });
    } catch (error) {
      metadataResults.push({ file, error });
    }
  }

  // Pure: Transform results and add pagination
  const transformedResults = transformBatchMetadata(metadataResults, vaultPath);

  return {
    ...transformedResults,
    pagination
  };
}

/**
 * Discover MOCs (Maps of Content) in the vault with their linked notes
 * @param {string} vaultPath - The vault base path
 * @param {object} options - Discovery options
 * @param {string} options.mocName - Filter by specific MOC name (optional)
 * @param {string} options.directory - Limit search to specific directory (optional)
 * @returns {Promise<object>} MOCs with their metadata and linked notes
 */
export async function discoverMocs(vaultPath, options = {}) {
  const { mocName, directory } = options;

  // Validate directory path if provided
  if (directory) {
    const pathValidation = validatePathWithinBase(vaultPath, directory);
    assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: directory }));
  }

  // I/O: Get all markdown files
  const searchPattern = directory
    ? path.join(vaultPath, directory, '**/*.md')
    : path.join(vaultPath, '**/*.md');

  const files = await glob(searchPattern);

  // Sort files for consistent results
  files.sort();

  // Process files to find MOCs
  const mocs = [];

  for (const file of files) {
    try {
      // Filter by MOC name if specified
      if (mocName) {
        const filename = path.basename(file, '.md');
        if (filename !== mocName && !file.includes(`/${mocName}.md`)) {
          continue;
        }
      }

      // I/O: Check file size
      const stats = await stat(file);
      const sizeValidation = validateFileSizePure(stats.size, config.limits.maxFileSize);

      if (!sizeValidation.valid) {
        continue; // Skip large files
      }

      // I/O: Read file
      const content = await readFile(file, 'utf-8');

      // Pure: Extract metadata
      const tags = extractTagsPure(content);

      // Pure: Check if this is a MOC
      if (!isMoc(content, tags)) {
        continue; // Skip non-MOC files
      }

      // Pure: Extract title and wikilinks
      const titleData = extractH1Title(content);
      const linkedNotes = extractWikilinks(content);

      // Build MOC entry
      const relativePath = path.relative(vaultPath, file);
      const moc = {
        path: relativePath,
        title: titleData ? titleData.title : path.basename(file, '.md'),
        tags: tags,
        linkedNotes: linkedNotes,
        linkCount: linkedNotes.length
      };

      mocs.push(moc);
    } catch (error) {
      // Skip files with read errors
      continue;
    }
  }

  // Detect MOC hierarchy: find which linked notes are themselves MOCs
  const mocPaths = new Set(mocs.map(m => {
    // Extract just the note name (without .md extension) for matching
    const baseName = path.basename(m.path, '.md');
    return baseName;
  }));

  // For each MOC, check if any of its linked notes are also MOCs
  mocs.forEach(moc => {
    const linkedMocs = moc.linkedNotes.filter(linkedNote => {
      // Extract just the note name from the link (handle nested paths)
      const linkedBaseName = path.basename(linkedNote, '.md');
      return mocPaths.has(linkedBaseName);
    });

    moc.linkedMocs = linkedMocs;
  });

  return {
    mocs: mocs,
    count: mocs.length
  };
}

/**
 * Links of one note: where it points, what points to it and which links lead nowhere
 * @param {string} vaultPath - The vault base path
 * @param {string} notePath - Path or filename of the note
 * @returns {Promise<object>} Outgoing links, backlinks and unresolved links
 */
export async function getNoteLinks(vaultPath, notePath) {
  const paramValidation = validateRequiredParameters({ path: notePath }, ['path']);
  assertValid(paramValidation, (msg) => Errors.invalidParams(msg));
  const extensionValidation = validateMarkdownExtension(notePath);
  assertValid(extensionValidation, (msg) => Errors.invalidParams(msg, { path: notePath }));

  const pathValidation = validatePathWithinBase(vaultPath, notePath);
  assertValid(pathValidation, (msg) => Errors.accessDenied(msg, { path: notePath }));

  const files = (await glob('**/*', { cwd: vaultPath, nodir: true })).sort();
  const resolve = createLinkResolver(files);
  const wanted = path.relative(path.resolve(vaultPath), pathValidation.resolvedPath).normalize('NFC');
  const matches = resolve({ target: wanted, markdown: true }, '');
  if (matches.length === 0) throw Errors.resourceNotFound(notePath, { path: notePath });
  if (matches.length > 1) {
    const list = matches.join(', ');
    throw Errors.invalidParams(`Ambiguous path "${notePath}" matches multiple notes: ${list}. Please specify the full path.`, { path: notePath, matches: list });
  }
  const note = matches[0];

  const outgoing = new Map();
  const unresolved = new Map();
  const backlinks = [];

  for (const file of files.filter((f) => f.toLowerCase().endsWith('.md'))) {
    let content;
    try {
      const full = path.join(vaultPath, file);
      const { size } = await stat(full);
      if (!validateFileSizePure(size, config.limits.maxFileSize).valid) continue;
      content = await readFile(full, 'utf-8');
    } catch {
      continue; // Skip files with read errors
    }
    const lines = [];
    for (const link of extractLinks(content)) {
      const found = resolve(link, file);
      if (file === note) {
        if (found.length === 0) unresolved.set(`${link.line}\n${link.target}`, { link: link.target, line: link.line });
        else outgoing.set(found.join('|'), { path: found[0], ...(found.length > 1 && { alsoMatches: found.slice(1) }) });
      } else if (found.includes(note)) {
        lines.push(link.line);
      }
    }
    if (lines.length > 0) backlinks.push({ path: file, lines: [...new Set(lines)] });
  }

  return { path: note, outgoing: [...outgoing.values()], backlinks, unresolved: [...unresolved.values()] };
}

// Re-export the pure extractTags function for backward compatibility
export const extractTags = extractTagsPure;