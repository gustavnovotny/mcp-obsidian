/**
 * Pure functions for extracting and processing Obsidian wikilinks
 */

/**
 * Extract wikilinks from markdown content
 * Supports: [[link]], [[link|alias]], [[path/to/note]]
 * @param {string} content - The markdown content to parse
 * @returns {string[]} Array of unique link targets (without aliases), preserving order
 */
export function extractWikilinks(content) {
  if (!content || typeof content !== 'string') {
    return [];
  }

  // Regex to match [[link]] or [[link|alias]]
  // Captures the link target (before | if present)
  const wikilinkRegex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;

  const links = [];
  const seen = new Set();
  let match;

  while ((match = wikilinkRegex.exec(content)) !== null) {
    const link = match[1].trim();

    // Add only if not already seen (preserve order, remove duplicates)
    if (!seen.has(link)) {
      links.push(link);
      seen.add(link);
    }
  }

  return links;
}

/**
 * Check if a note is a MOC based on its content
 * A note is a MOC if it has the #moc tag in frontmatter or inline
 * @param {string} content - The note content
 * @param {string[]} tags - Extracted tags from the note
 * @returns {boolean} True if the note is a MOC
 */
export function isMoc(content, tags) {
  if (!Array.isArray(tags)) {
    return false;
  }

  // Check if 'moc' tag exists in tags array (case-insensitive)
  return tags.some(tag => tag.toLowerCase() === 'moc');
}


const nfc = (text) => text.normalize('NFC');

/**
 * Splits content into lines with code (fenced blocks and inline code) blanked out, so line numbers stay valid
 * @param {string} content - The markdown content
 * @returns {string[]} Lines without code
 */
function linesWithoutCode(content) {
  let fence = null;
  return content.split('\n').map((line) => {
    const mark = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      // A closing fence has nothing after its marks
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      return '';
    }
    // Backticks after the opening ones make it inline code, not a fence
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fence = mark[1];
      return '';
    }
    return line.replace(/(`+)(?!`).*?\1/g, '');
  });
}

/**
 * Finds every link of a note: [[note]], [[note#heading|alias]], ![[embed]] and [text](note.md)
 * @param {string} content - The markdown content
 * @returns {Array<{target: string, line: number, markdown: boolean}>} Links in order of appearance
 */
export function extractLinks(content) {
  const links = [];
  linesWithoutCode(content || '').forEach((text, i) => {
    for (const m of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
      // In tables the alias separator is written as \|
      const target = m[1].split('|')[0].replace(/\\$/, '').split('#')[0].trim();
      if (target) links.push({ target: nfc(target), line: i + 1, markdown: false });
    }
    for (const m of text.matchAll(/\]\(\s*(?:<([^>]+)>|((?:[^()\s]|\([^()]*?\))+))[^)]*\)/g)) {
      let target = (m[1] || m[2]).split('#')[0];
      try {
        target = decodeURIComponent(target);
      } catch {
        // A stray % is part of the name
      }
      if (target.toLowerCase().endsWith('.md') && !/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        links.push({ target: nfc(target), line: i + 1, markdown: true });
      }
    }
  });
  return links;
}

/**
 * Prepares a function that finds the files a link may point to, the way Obsidian does
 * @param {string[]} files - Every file of the vault, relative paths
 * @returns {function({target: string, markdown: boolean}, string): string[]} Resolver (link, path of the note with it)
 */
export function createLinkResolver(files) {
  const byName = new Map();
  for (const file of files) {
    const name = nfc(file).split('/').pop().toLowerCase();
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ file, exact: nfc(file), key: nfc(file).toLowerCase() });
  }

  const find = (wanted) => {
    const key = wanted.toLowerCase();
    const found = byName.get(key.split('/').pop()) || [];
    const sameCase = found.filter((f) => f.exact === wanted);
    if (sameCase.length > 0) return sameCase.map((f) => f.file);
    const exact = found.filter((f) => f.key === key);
    const matches = exact.length > 0 ? exact : found.filter((f) => f.key.endsWith(`/${key}`));
    return matches.map((f) => f.file);
  };

  return ({ target, markdown }, from) => {
    const folder = nfc(from).split('/').slice(0, -1);
    const relative = [...folder];
    for (const part of target.split('/')) {
      if (part === '..') relative.pop();
      else if (part !== '.' && part !== '') relative.push(part);
    }
    const plain = target.replace(/^\/+/, '');
    const attempts = markdown || /^\.{1,2}\//.test(target)
      ? [relative.join('/'), plain]
      : [`${plain}.md`, plain];
    for (const attempt of attempts) {
      const matches = find(attempt);
      if (matches.length > 0) return matches;
    }
    return [];
  };
}
