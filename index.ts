import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as lancedb from "@lancedb/lancedb";
import { runJxa } from "run-jxa";
import path from "node:path";
import os from "node:os";
import TurndownService from "turndown";
import {
  EmbeddingFunction,
  LanceSchema,
  register,
} from "@lancedb/lancedb/embedding";
import { type Float, Float32, Utf8 } from "apache-arrow";
import { pipeline } from "@huggingface/transformers";

// Schema versioning
const SCHEMA_VERSION = 2;
const SCHEMA_VERSION_FILE = path.join(os.homedir(), ".mcp-apple-notes", "schema_version");

const { turndown } = new TurndownService();
const db = await lancedb.connect(
  path.join(os.homedir(), ".mcp-apple-notes", "data")
);
const extractor = await pipeline(
  "feature-extraction",
  "Xenova/all-MiniLM-L6-v2"
);

@register("openai")
export class OnDeviceEmbeddingFunction extends EmbeddingFunction<string> {
  toJSON(): object {
    return {};
  }
  ndims() {
    return 384;
  }
  embeddingDataType(): Float {
    return new Float32();
  }
  async computeQueryEmbeddings(data: string) {
    const output = await extractor(data, { pooling: "mean" });
    return output.data as number[];
  }
  async computeSourceEmbeddings(data: string[]) {
    return await Promise.all(
      data.map(async (item) => {
        const output = await extractor(item, { pooling: "mean" });

        return output.data as number[];
      })
    );
  }
}

const func = new OnDeviceEmbeddingFunction();

const notesTableSchema = LanceSchema({
  id: func.sourceField(new Utf8()),
  title: func.sourceField(new Utf8()),
  content: func.sourceField(new Utf8()),
  folder: func.sourceField(new Utf8()),
  account: func.sourceField(new Utf8()),
  creation_date: func.sourceField(new Utf8()),
  modification_date: func.sourceField(new Utf8()),
  vector: func.vectorField(),
});

const ListNotesSchema = z.object({
  folder: z.string().optional(),
  limit: z.number().min(1).max(1000).optional().default(100),
  offset: z.number().min(0).optional().default(0),
  include_content: z.boolean().optional().default(false),
});

const QueryNotesSchema = z.object({
  query: z.string(),
  folder: z.string().optional(),
  limit: z.number().min(1).max(1000).optional().default(20),
  offset: z.number().min(0).optional().default(0),
  content_mode: z.enum(['full', 'summary', 'titles-only']).optional().default('summary'),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
});

const GetNoteSchema = z.object({
  title: z.string(),
  content_mode: z.enum(['full', 'summary']).optional().default('full'),
});

const server = new Server(
  {
    name: "my-apple-notes-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "list-notes",
        description: "Lists notes with titles and metadata. Supports pagination and folder filtering.",
        inputSchema: {
          type: "object",
          properties: {
            folder: { type: "string", description: "Filter by folder name" },
            limit: { type: "number", description: "Max notes to return (1-1000, default 100)", minimum: 1, maximum: 1000 },
            offset: { type: "number", description: "Number of notes to skip (default 0)", minimum: 0 },
            include_content: { type: "boolean", description: "Include full content (default false)" },
          },
          required: [],
        },
      },
      {
        name: "index-notes",
        description:
          "Index all my Apple Notes for Semantic Search. Please tell the user that the sync takes couple of seconds up to couple of minutes depending on how many notes you have.",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
      },
      {
        name: "get-note",
        description: "Get a note full content and details by title",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "The exact title of the note" },
            content_mode: { type: "string", enum: ["full", "summary"], description: "Content mode: 'full' or 'summary' (default 'full')" },
          },
          required: ["title"],
        },
      },
      {
        name: "search-notes",
        description: "Search for notes by title or content with advanced filtering and pagination",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            folder: { type: "string", description: "Filter by folder name" },
            limit: { type: "number", description: "Max results (1-1000, default 20)", minimum: 1, maximum: 1000 },
            offset: { type: "number", description: "Skip results (default 0)", minimum: 0 },
            content_mode: { type: "string", enum: ["full", "summary", "titles-only"], description: "Content mode (default 'summary')" },
            date_from: { type: "string", description: "Filter by modification date from (ISO format)" },
            date_to: { type: "string", description: "Filter by modification date to (ISO format)" },
          },
          required: ["query"],
        },
      },
      {
        name: "create-note",
        description:
          "Create a new Apple Note with specified title and content. Must be in HTML format WITHOUT newlines",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            content: { type: "string" },
          },
          required: ["title", "content"],
        },
      },
    ],
  };
});

const getNotes = async () => {
  const notes = await runJxa(`
    const app = Application('Notes');
    app.includeStandardAdditions = true;
    const notes = app.notes();
    const notesData = [];
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i];
      const props = note.properties();
      notesData.push({
        title: props.name,
        folder: props.container ? props.container().name() : '',
        account: props.container && props.container().container ? props.container().container().name() : ''
      });
    }
    return JSON.stringify(notesData);
  `);

  return JSON.parse(notes as string) as Array<{ title: string; folder: string; account: string }>;
};

const getNoteDetailsByTitle = async (title: string) => {
  const note = await runJxa(
    `const app = Application('Notes');
    const title = "${title}"

    try {
        const note = app.notes.whose({name: title})[0];
        const props = note.properties();

        const noteInfo = {
            title: note.name(),
            content: note.body(),
            folder: props.container ? props.container().name() : '',
            account: props.container && props.container().container ? props.container().container().name() : '',
            creation_date: note.creationDate().toLocaleString(),
            modification_date: note.modificationDate().toLocaleString()
        };

        return JSON.stringify(noteInfo);
    } catch (error) {
        return JSON.stringify({ error: error.message });
    }`
  );

  return JSON.parse(note as string) as {
    title: string;
    content: string;
    folder: string;
    account: string;
    creation_date: string;
    modification_date: string;
    error?: string;
  };
};

export const indexNotes = async (notesTable: any) => {
  const start = performance.now();
  let report = "";
  const allNotes = (await getNotes()) || [];
  const notesDetails = await Promise.all(
    allNotes.map((note) => {
      try {
        return getNoteDetailsByTitle(note.title);
      } catch (error) {
        report += `Error getting note details for ${note.title}: ${error.message}\n`;
        return {} as any;
      }
    })
  );

  const chunks = notesDetails
    .filter((n) => n && n.title)
    .map((node) => {
      try {
        return {
          ...node,
          content: turndown(node.content || ""), // this sometimes fails
        };
      } catch (error) {
        return node;
      }
    })
    .map((note, index) => ({
      id: note.id || index.toString(),
      title: note.title,
      content: note.content,
      folder: note.folder || '',
      account: note.account || '',
      creation_date: note.creation_date,
      modification_date: note.modification_date,
    }));

  await notesTable.add(chunks);

  return {
    chunks: chunks.length,
    report,
    allNotes: allNotes.length,
    time: performance.now() - start,
  };
};

export const createNotesTable = async (overrideName?: string) => {
  const start = performance.now();
  const notesTable = await db.createEmptyTable(
    overrideName || "notes",
    notesTableSchema,
    {
      mode: "create",
      existOk: true,
    }
  );

  const indices = await notesTable.listIndices();
  if (!indices.find((index) => index.name === "content_idx")) {
    await notesTable.createIndex("content", {
      config: lancedb.Index.fts(),
      replace: true,
    });
  }
  return { notesTable, time: performance.now() - start };
};

const createNote = async (title: string, content: string) => {
  // Escape special characters and convert newlines to \n
  const escapedTitle = title.replace(/[\\'"]/g, "\\$&");
  const escapedContent = content
    .replace(/[\\'"]/g, "\\$&")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "");

  await runJxa(`
    const app = Application('Notes');
    const note = app.make({new: 'note', withProperties: {
      name: "${escapedTitle}",
      body: "${escapedContent}"
    }});
    
    return true
  `);

  return true;
};

// Handle tool execution
server.setRequestHandler(CallToolRequestSchema, async (request, c) => {
  const { notesTable } = await createNotesTable();
  const { name, arguments: args } = request.params;

  try {
    if (name === "create-note") {
      const { title, content } = CreateNoteSchema.parse(args);
      await createNote(title, content);
      return createTextResponse(`Created note "${title}" successfully.`);
    } else if (name === "list-notes") {
      const params = ListNotesSchema.parse(args);

      let query_builder = notesTable.query();

      if (params.folder) {
        query_builder = query_builder.filter(`folder = '${params.folder.replace(/'/g, "''")}'`);
      }

      const results = await query_builder
        .limit(params.limit)
        .offset(params.offset)
        .toArray();

      const processedResults = results.map((note: any) =>
        params.include_content ? note : {
          title: note.title,
          folder: note.folder,
          creation_date: note.creation_date,
          modification_date: note.modification_date,
        }
      );

      return createTextResponse(JSON.stringify({
        notes: processedResults,
        count: processedResults.length,
        offset: params.offset,
      }, null, 2));
    } else if (name == "get-note") {
      try {
        const params = GetNoteSchema.parse(args);
        const note = await getNoteDetailsByTitle(params.title);

        if (note.error) {
          return createTextResponse(`Error: ${note.error}`);
        }

        const processed = processNoteContent(note, params.content_mode);
        return createTextResponse(JSON.stringify(processed, null, 2));
      } catch (error) {
        return createTextResponse(`Error: ${error.message}`);
      }
    } else if (name === "index-notes") {
      const { time, chunks, report, allNotes } = await indexNotes(notesTable);
      return createTextResponse(
        `Indexed ${chunks} notes chunks in ${time}ms. You can now search for them using the "search-notes" tool.`
      );
    } else if (name === "search-notes") {
      const params = QueryNotesSchema.parse(args);

      const combinedResults = await searchAndCombineResults(
        notesTable,
        params.query,
        {
          limit: params.limit,
          offset: params.offset,
          folder: params.folder,
          date_from: params.date_from,
          date_to: params.date_to,
        }
      );

      const processedResults = combinedResults.map((note: any) =>
        processNoteContent(note, params.content_mode)
      );

      return createTextResponse(JSON.stringify({
        results: processedResults,
        count: processedResults.length,
        offset: params.offset,
      }, null, 2));
    } else {
      throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(
        `Invalid arguments: ${error.errors
          .map((e) => `${e.path.join(".")}: ${e.message}`)
          .join(", ")}`
      );
    }
    throw error;
  }
});

// Schema migration functions
const checkSchemaVersion = async (): Promise<number> => {
  const versionFile = SCHEMA_VERSION_FILE;
  try {
    const version = await Bun.file(versionFile).text();
    return parseInt(version.trim());
  } catch {
    return 1; // Assume v1 if file doesn't exist
  }
};

const handleSchemaMigration = async (): Promise<void> => {
  const currentVersion = await checkSchemaVersion();

  if (currentVersion < SCHEMA_VERSION) {
    console.error(`Schema v${currentVersion} detected. Upgrading to v${SCHEMA_VERSION}...`);

    // Drop the old table if it exists
    try {
      const tableNames = await db.tableNames();
      if (tableNames.includes("notes")) {
        console.error(`Dropping old notes table (schema v${currentVersion})...`);
        await db.dropTable("notes");
        console.error(`Old notes table dropped. Next index-notes call will rebuild with new schema.`);
      }
    } catch (error) {
      console.error(`Warning: Could not drop old table: ${error.message}`);
    }
  }

  await Bun.write(SCHEMA_VERSION_FILE, SCHEMA_VERSION.toString());
};

// Handle schema migration before starting server
await handleSchemaMigration();

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Local Machine MCP Server running on stdio");

const createTextResponse = (text: string) => ({
  content: [{ type: "text", text }],
});

type ContentMode = 'full' | 'summary' | 'titles-only';

const processNoteContent = (note: any, mode: ContentMode): any => {
  switch (mode) {
    case 'titles-only':
      return {
        title: note.title,
        folder: note.folder,
        creation_date: note.creation_date,
        modification_date: note.modification_date,
      };
    case 'summary':
      return {
        title: note.title,
        folder: note.folder,
        content_preview: note.content?.substring(0, 200) + '...',
        creation_date: note.creation_date,
        modification_date: note.modification_date,
      };
    case 'full':
    default:
      return note;
  }
};

/**
 * Search for notes by title or content using both vector and FTS search.
 * The results are combined using RRF
 */
export const searchAndCombineResults = async (
  notesTable: lancedb.Table,
  query: string,
  options: {
    limit?: number;
    offset?: number;
    folder?: string;
    date_from?: string;
    date_to?: string;
  } = {}
) => {
  const { limit = 20, offset = 0, folder, date_from, date_to } = options;

  // Build filter predicate for folder and date range
  let filterConditions: string[] = [];
  if (folder) {
    filterConditions.push(`folder = '${folder.replace(/'/g, "''")}'`);
  }
  if (date_from) {
    filterConditions.push(`modification_date >= '${date_from}'`);
  }
  if (date_to) {
    filterConditions.push(`modification_date <= '${date_to}'`);
  }
  const filter = filterConditions.length > 0 ? filterConditions.join(' AND ') : undefined;

  // Fetch more results for RRF scoring, then apply offset/limit
  const fetchLimit = limit + offset + 50; // Fetch extra for RRF

  const [vectorResults, ftsSearchResults] = await Promise.all([
    (async () => {
      let query_builder = notesTable.search(query, "vector").limit(fetchLimit);
      if (filter) {
        query_builder = query_builder.where(filter);
      }
      const results = await query_builder.toArray();
      return results;
    })(),
    (async () => {
      let query_builder = notesTable.search(query, "fts", "content").limit(fetchLimit);
      if (filter) {
        query_builder = query_builder.where(filter);
      }
      const results = await query_builder.toArray();
      return results;
    })(),
  ]);

  const k = 60;
  const scores = new Map<string, any>();

  const processResults = (results: any[], startRank: number) => {
    results.forEach((result, idx) => {
      const key = `${result.title}::${result.content}`;
      const score = 1 / (k + startRank + idx);
      if (!scores.has(key)) {
        scores.set(key, { score: 0, result });
      }
      const entry = scores.get(key);
      entry.score += score;
    });
  };

  processResults(vectorResults, 0);
  processResults(ftsSearchResults, 0);

  const results = Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .slice(offset, offset + limit)
    .map((entry) => entry.result);

  return results;
};

const CreateNoteSchema = z.object({
  title: z.string(),
  content: z.string(),
});
