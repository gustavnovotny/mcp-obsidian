import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { searchVault, searchByTitle, listNotes, readNote, writeNote, deleteNote, appendNote, completeTask, searchByTags, getNoteMetadata, discoverMocs } from './tools.js';
import { toolDefinitions } from './toolDefinitions.js';
import { Errors, MCPError } from './errors.js';
import { textResponse, imageResponse, structuredResponse, errorResponse, createMetadata, stripSearchContext } from './response-formatter.js';
import { validateWriteRoot } from './security.js';
import { readImage } from './images.js';

const WRITE_TOOLS = ['write-note', 'delete-note', 'append-note', 'complete-task'];
// Write tools re-exposed by MCP_WRITE_ROOT in constrained-write mode; delete-note never is.
const CONSTRAINED_WRITE_TOOLS = ['write-note', 'append-note', 'complete-task'];

/**
 * Decides whether a tool is exposed / callable given the server's write policy.
 * - Not read-only            → every tool (unrestricted).
 * - Read-only, no writeRoot  → all write tools hidden/blocked (pure read-only).
 * - Read-only + writeRoot    → `write-note` and `append-note` are exposed (ingestion
 *   funnel: create/append notes under a listed root); `delete-note` stays disabled.
 * @param {string} name - tool name
 * @param {{ readOnly: boolean, writeRoot: string|null }} policy
 * @returns {boolean}
 */
export function toolEnabled(name, { readOnly, writeRoot }) {
  if (!WRITE_TOOLS.includes(name)) return true;
  if (!readOnly) return true;
  return CONSTRAINED_WRITE_TOOLS.includes(name) && !!writeRoot;
}

export function createServer(vaultPath) {
  // Read-only mode: set MCP_READONLY=1 to hide and reject write operations.
  // Constrained-write mode: MCP_READONLY=1 + MCP_WRITE_ROOT=<subdir> exposes only
  // `write-note`, and only for paths under <subdir> (the Part 6 capture funnel).
  const readOnly = process.env.MCP_READONLY === '1';
  const writeRoot = process.env.MCP_WRITE_ROOT || null;
  const policy = { readOnly, writeRoot };

  const server = new Server(
    {
      name: 'obsidian-mcp-filesystem',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {
          listChanged: false
        },
      },
    }
  );

  // Define available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions.filter((t) => toolEnabled(t.name, policy)),
  }));

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const startTime = Date.now();

    try {
      if (!toolEnabled(name, policy)) {
        throw Errors.invalidParams('Server is read-only; write operations are disabled (MCP_READONLY=1)');
      }
      switch (name) {
      case 'search-vault': {
        const { query, path: searchPath, caseSensitive = false, includeContext = true, contextLines = 2, limit = 100, offset = 0 } = args;
        const contextOptions = { includeContext, contextLines };
        const result = await searchVault(vaultPath, query, searchPath, caseSensitive, contextOptions, limit, offset);

        let description = result.totalMatches === 0
          ? `No matches found for "${query}"`
          : `Showing ${result.pagination.returned} of ${result.pagination.total} matches in ${result.fileCount} files for "${query}"`;

        if (result.pagination.hasMore) {
          const nextOffset = offset + limit;
          description += `\n(Use limit=${limit}, offset=${nextOffset} to get next page)`;
        }

        if (includeContext && result.files.length > 0) {
          description += '\n\n';
          const maxFilesInPreview = 5;
          const filesToShow = result.files.slice(0, maxFilesInPreview);

          filesToShow.forEach(file => {
            description += `${file.path} (${file.matchCount} matches)\n`;
            file.matches.slice(0, 3).forEach(match => {
              if (match.context) {
                description += `  Line ${match.line}: ${match.context.highlighted}\n`;
              } else {
                description += `  Line ${match.line}: ${match.content}\n`;
              }
            });
            if (file.matchCount > 3) {
              description += `  ... and ${file.matchCount - 3} more matches\n`;
            }
            description += '\n';
          });

          if (result.files.length > maxFilesInPreview) {
            description += `\n... and ${result.files.length - maxFilesInPreview} more files.\n`;
          }
        }

        const metadata = createMetadata(startTime, {
          tool: 'search-vault',
          filesSearched: result.filesSearched || 0
        });

        const structuredContent = stripSearchContext(result);

        return structuredResponse(structuredContent, description, metadata);
      }

      case 'search-by-title': {
        const { query, path: searchPath, caseSensitive = false, limit = 100, offset = 0 } = args;
        const result = await searchByTitle(vaultPath, query, searchPath, caseSensitive, limit, offset);

        let description = result.count === 0
          ? `No notes found with title matching "${query}"`
          : `Showing ${result.pagination.returned} of ${result.pagination.total} notes with title matching "${query}"`;

        if (result.pagination.hasMore) {
          const nextOffset = offset + limit;
          description += `\n(Use limit=${limit}, offset=${nextOffset} to get next page)`;
        }

        const metadata = createMetadata(startTime, {
          tool: 'search-by-title',
          filesSearched: result.filesSearched || 0
        });

        return structuredResponse(result, description, metadata);
      }

      case 'list-notes': {
        const { directory, limit = 100, offset = 0 } = args;
        const result = await listNotes(vaultPath, directory, limit, offset);

        let description = result.count === 0
          ? `No notes found${directory ? ` in ${directory}` : ''}`
          : `Showing ${result.pagination.returned} of ${result.pagination.total} notes${directory ? ` in ${directory}` : ''}`;

        if (result.pagination.hasMore) {
          const nextOffset = offset + limit;
          description += `\n(Use limit=${limit}, offset=${nextOffset} to get next page)`;
        }

        const metadata = createMetadata(startTime, { tool: 'list-notes' });

        return structuredResponse(result, description, metadata);
      }

      case 'read-note': {
        const { path: notePath } = args;
        const content = await readNote(vaultPath, notePath);
        
        // For read-note, we return the content directly as text
        const metadata = createMetadata(startTime, { 
          tool: 'read-note',
          contentLength: content.length 
        });
        return textResponse(content, metadata);
      }

      case 'read-image': {
        const { path: imagePath, note } = args;
        const image = await readImage(vaultPath, imagePath, note);
        return imageResponse(image, createMetadata(startTime, { tool: 'read-image' }));
      }

      case 'write-note': {
        const { path: notePath, content } = args;
        validateWriteRoot(vaultPath, notePath, writeRoot);
        await writeNote(vaultPath, notePath, content);
        
        const metadata = createMetadata(startTime, {
          tool: 'write-note',
          contentLength: content.length
        });
        return textResponse(`Note written successfully to ${notePath}`, metadata);
      }

      case 'append-note': {
        const { path: notePath, section, line, createIfMissing } = args;
        validateWriteRoot(vaultPath, notePath, writeRoot);
        await appendNote(vaultPath, notePath, section, line, createIfMissing);

        const metadata = createMetadata(startTime, { tool: 'append-note' });
        return textResponse(`Appended to ## ${section} in ${notePath}`, metadata);
      }

      case 'complete-task': {
        const { path: notePath, section, match, line, createIfMissing } = args;
        validateWriteRoot(vaultPath, notePath, writeRoot);
        const result = await completeTask(vaultPath, notePath, section, match, line, createIfMissing);

        const metadata = createMetadata(startTime, { tool: 'complete-task', ticked: result.ticked });
        return textResponse(
          result.ticked
            ? `Ticked matching task in ## ${section} of ${notePath}`
            : `No open task matched; appended to ## ${section} in ${notePath}`,
          metadata
        );
      }

      case 'delete-note': {
        const { path: notePath } = args;
        await deleteNote(vaultPath, notePath);
        
        const metadata = createMetadata(startTime, { tool: 'delete-note' });
        return textResponse(`Note deleted successfully: ${notePath}`, metadata);
      }

      case 'search-by-tags': {
        const { tags, directory, caseSensitive = false } = args;
        const result = await searchByTags(vaultPath, tags, directory, caseSensitive);

        const tagList = tags.join(', ');
        const description = result.count === 0
          ? `No notes found with tags: ${tagList}`
          : `Found ${result.count} notes with tags: ${tagList}`;

        const metadata = createMetadata(startTime, {
          tool: 'search-by-tags',
          tagsSearched: tags.length
        });

        return structuredResponse(result, description, metadata);
      }

      case 'get-note-metadata': {
        const { path: notePath, batch = false, directory, limit = 50, offset = 0 } = args;

        const pathArg = batch && directory ? directory : notePath;
        const result = await getNoteMetadata(vaultPath, pathArg, { batch, limit, offset });

        let description;

        if (batch) {
          description = result.count === 0
            ? 'No notes found'
            : `Showing ${result.pagination.returned} of ${result.pagination.total} notes`;
          if (result.errors && result.errors.length > 0) {
            description += ` (${result.errors.length} errors)`;
          }

          if (result.pagination.hasMore) {
            const nextOffset = offset + limit;
            description += `\n(Use limit=${limit}, offset=${nextOffset} to get next page)`;
          }
        } else {
          description = `Retrieved metadata for: ${notePath}`;
        }

        const metadata = createMetadata(startTime, {
          tool: 'get-note-metadata',
          mode: batch ? 'batch' : 'single'
        });

        return structuredResponse(result, description, metadata);
      }

      case 'discover-mocs': {
        const { mocName, directory } = args;
        const result = await discoverMocs(vaultPath, { mocName, directory });

        let description = result.count === 0
          ? 'No MOCs found'
          : `Found ${result.count} MOCs`;

        if (mocName) {
          description += ` matching "${mocName}"`;
        }
        if (directory) {
          description += ` in ${directory}`;
        }

        if (result.mocs.length > 0) {
          description += '\n\n';
          result.mocs.forEach(moc => {
            description += `${moc.title} (${moc.linkCount} linked notes)\n`;
            description += `  Path: ${moc.path}\n`;
            if (moc.linkedNotes.length > 0) {
              description += `  Links: ${moc.linkedNotes.join(', ')}\n`;
            }
            if (moc.linkedMocs && moc.linkedMocs.length > 0) {
              description += `  Links to MOCs: ${moc.linkedMocs.join(', ')}\n`;
            }
            description += '\n';
          });
        }

        const metadata = createMetadata(startTime, {
          tool: 'discover-mocs',
          mocsFound: result.count,
          totalLinkedNotes: result.mocs.reduce((sum, moc) => sum + moc.linkCount, 0)
        });

        return structuredResponse(result, description, metadata);
      }

      default:
        throw Errors.toolNotFound(name);
      }
    } catch (error) {
      if (error instanceof MCPError) {
        throw error;
      }
      return errorResponse(error);
    }
  });

  return server;
}