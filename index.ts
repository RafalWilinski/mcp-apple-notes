import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { runJxa } from "run-jxa";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import http from "node:http";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";

/**
 * IMPORTANT: Claude Desktop calls "list tools" during startup.
 * If we eagerly import heavy native deps (LanceDB) or load ML models here,
 * Claude will show "Loading tools" and appear hung.
 *
 * So: everything heavyweight is lazy-loaded.
 */
let dbPromise: Promise<any> | null = null;
let extractorPromise: Promise<any> | null = null;
let turndownPromise: Promise<(html: string) => string> | null = null;
let notesTableSchemaPromise: Promise<any> | null = null;

const getDb = async () => {
  if (!dbPromise) {
    dbPromise = (async () => {
      const lancedb = await import("@lancedb/lancedb");
      return await lancedb.connect(
        path.join(os.homedir(), ".mcp-apple-notes", "data")
      );
    })();
  }
  return await dbPromise;
};

const getExtractor = async () => {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const { pipeline } = await import("@huggingface/transformers");
      return await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
    })();
  }
  return await extractorPromise;
};

const getTurndown = async () => {
  if (!turndownPromise) {
    turndownPromise = (async () => {
      const { default: TurndownService } = await import("turndown");
      const service = new TurndownService();
      return (html: string) => service.turndown(html);
    })();
  }
  return await turndownPromise;
};

const getNotesTableSchema = async () => {
  if (!notesTableSchemaPromise) {
    notesTableSchemaPromise = (async () => {
      const { EmbeddingFunction, LanceSchema, register } = await import(
        "@lancedb/lancedb/embedding"
      );
      const { Float32, Utf8 } = await import("apache-arrow");

      @register("openai")
      class OnDeviceEmbeddingFunction extends (EmbeddingFunction as any)<string> {
        toJSON(): object {
          return {};
        }
        ndims() {
          return 384;
        }
        embeddingDataType() {
          return new Float32();
        }
        async computeQueryEmbeddings(data: string) {
          const extractor = await getExtractor();
          const output = await extractor(data, { pooling: "mean" });
          return output.data as number[];
        }
        async computeSourceEmbeddings(data: string[]) {
          const extractor = await getExtractor();
          return await Promise.all(
            data.map(async (item) => {
              const output = await extractor(item, { pooling: "mean" });
              return output.data as number[];
            })
          );
        }
      }

      const func = new OnDeviceEmbeddingFunction();
      return LanceSchema({
        title: func.sourceField(new Utf8()),
        content: func.sourceField(new Utf8()),
        creation_date: func.sourceField(new Utf8()),
        modification_date: func.sourceField(new Utf8()),
        vector: func.vectorField(),
      });
    })();
  }
  return await notesTableSchemaPromise;
};

const QueryNotesSchema = z.object({
  query: z.string(),
});

const GetNoteSchema = z.object({
  title: z.string(),
});

const CreateNoteSchema = z.object({
  title: z.string(),
  content: z.string(),
});

const StartIndexNotesSchema = z.object({
  tableName: z.string().optional(),
});

const JobIdSchema = z.object({
  jobId: z.string(),
});

const JobLogsSchema = z.object({
  jobId: z.string(),
  offset: z.number().int().min(0).optional(),
});

type IndexJob = {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progress: number;
  total: number;
  message?: string;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  cancelled?: boolean;
  logs: string[];
};

const indexJobs = new Map<string, IndexJob>();

const server = new McpServer({
  name: "my-apple-notes-mcp",
  version: "1.0.0",
});

const INDEXER_RESOURCE_URI = "ui://apple-notes/indexer.html";

registerAppResource(
  server,
  INDEXER_RESOURCE_URI,
  INDEXER_RESOURCE_URI,
  { mimeType: RESOURCE_MIME_TYPE },
  async () => {
    const htmlPath = path.join(import.meta.dirname, "ui-dist", "ui", "indexer.html");
    let html: string;
    try {
      html = await fs.readFile(htmlPath, "utf-8");
    } catch {
      html = `<html><body><pre style="font:12px ui-monospace;padding:16px">Missing ui-dist/indexer.html. Run: bun run build:ui</pre></body></html>`;
    }
    return {
      contents: [
        { uri: INDEXER_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: html },
      ],
    };
  }
);

const getNotes = async () => {
  const notes = await runJxa(`
    const app = Application('Notes');
app.includeStandardAdditions = true;
const notes = Array.from(app.notes());
const titles = notes.map(note => note.properties().name);
return titles;
  `);

  return notes as string[];
};

const getNoteDetailsByTitle = async (title: string) => {
  const note = await runJxa(
    `const app = Application('Notes');
    const title = "${title}"
    
    try {
        const note = app.notes.whose({name: title})[0];
        
        const noteInfo = {
            title: note.name(),
            content: note.body(),
            creation_date: note.creationDate().toLocaleString(),
            modification_date: note.modificationDate().toLocaleString()
        };
        
        return JSON.stringify(noteInfo);
    } catch (error) {
        return "{}";
    }`
  );

  return JSON.parse(note as string) as {
    title: string;
    content: string;
    creation_date: string;
    modification_date: string;
  };
};

const maybeSendProgress = async (
  extra: any | undefined,
  progress: number,
  total: number,
  message?: string
) => {
  const token = extra?._meta?.progressToken;
  if (token === undefined) return;
  await extra.sendNotification({
    method: "notifications/progress",
    params: {
      progressToken: token,
      progress,
      total,
      message,
    },
  });
};

const maybeSendMessage = async (extra: any | undefined, message: string) => {
  if (!extra?.sendNotification) return;
  await extra.sendNotification({
    method: "notifications/message",
    params: {
      level: "info",
      data: message,
    },
  });
};

const appendJobLog = (job: IndexJob, line: string) => {
  job.logs.push(line);
  // keep memory bounded
  if (job.logs.length > 2000) job.logs.splice(0, job.logs.length - 2000);
};

const updateJob = (job: IndexJob, patch: Partial<IndexJob>) => {
  Object.assign(job, patch);
};

export const indexNotes = async (
  notesTable: any,
  extra?: any,
  job?: IndexJob
) => {
  const start = performance.now();
  let report = "";
  const allNotes = (await getNotes()) || [];
  const overallTotal = allNotes.length * 2; // fetch phase + embed/write phase (approx. 1 tick per note)
  const notesDetails: Array<{
    title: string;
    content: string;
    creation_date: string;
    modification_date: string;
  }> = [];

  // Progress reports are per-note so UIs can show a determinate bar.
  await maybeSendProgress(
    extra,
    0,
    overallTotal,
    "Starting notes indexing…"
  );
  await maybeSendMessage(extra, "Starting notes indexing…");
  if (job) {
    updateJob(job, {
      status: "running",
      progress: 0,
      total: overallTotal,
      message: "Starting notes indexing…",
    });
    appendJobLog(job, "Starting notes indexing…");
  }
  for (let i = 0; i < allNotes.length; i++) {
    if (job?.cancelled) {
      appendJobLog(job, "Cancelled.");
      throw new Error("Indexing cancelled");
    }
    const noteTitle = allNotes[i];
    try {
      const details = await getNoteDetailsByTitle(noteTitle);
      notesDetails.push(details);
    } catch (error: any) {
      report += `Error getting note details for ${noteTitle}: ${error?.message ?? error}\n`;
      notesDetails.push({} as any);
    }
    await maybeSendProgress(
      extra,
      i + 1,
      overallTotal,
      `Fetched ${i + 1}/${allNotes.length} notes…`
    );
    // Rate-limit chatty logs: every ~25 notes plus the last one.
    if (i === allNotes.length - 1 || (i + 1) % 25 === 0) {
      await maybeSendMessage(
        extra,
        `Fetched ${i + 1}/${allNotes.length} notes…`
      );
    }
    if (job) {
      updateJob(job, {
        progress: i + 1,
        total: overallTotal,
        message: `Fetched ${i + 1}/${allNotes.length} notes…`,
      });
      appendJobLog(job, `Fetched ${i + 1}/${allNotes.length} notes…`);
    }
  }

  const chunks = notesDetails
    .filter((n) => n.title)
    .map((node) => ({ ...node }))
    .map((note, index) => ({
      id: index.toString(),
      title: note.title,
      content: note.content,
      creation_date: note.creation_date,
      modification_date: note.modification_date,
    }));

  // Convert HTML -> Markdown late, and tolerate failures.
  try {
    const td = await getTurndown();
    for (const chunk of chunks) {
      try {
        chunk.content = td(chunk.content || "");
      } catch {
        // keep original
      }
    }
  } catch {
    // ignore turndown load errors
  }

  // Embedding + add can be the slowest step. Batch it so we can report progress
  // and avoid one huge compute block.
  const batchSize = 16;
  let written = 0;
  await maybeSendProgress(extra, allNotes.length, overallTotal, "Embedding and writing to database…");
  await maybeSendMessage(extra, "Embedding and writing to database…");
  if (job) {
    updateJob(job, {
      progress: allNotes.length,
      total: overallTotal,
      message: "Embedding and writing to database…",
    });
    appendJobLog(job, "Embedding and writing to database…");
  }
  for (let i = 0; i < chunks.length; i += batchSize) {
    if (job?.cancelled) {
      appendJobLog(job, "Cancelled.");
      throw new Error("Indexing cancelled");
    }
    const batch = chunks.slice(i, i + batchSize);
    await notesTable.add(batch);
    written += batch.length;
    const embedProgress = allNotes.length + Math.min(written, allNotes.length);
    await maybeSendProgress(
      extra,
      embedProgress,
      overallTotal,
      `Embedded/wrote ${written}/${chunks.length} chunks…`
    );
    if (written === chunks.length || written % (batchSize * 10) === 0) {
      await maybeSendMessage(
        extra,
        `Embedded/wrote ${written}/${chunks.length} chunks…`
      );
    }
    if (job) {
      updateJob(job, {
        progress: embedProgress,
        total: overallTotal,
        message: `Embedded/wrote ${written}/${chunks.length} chunks…`,
      });
      appendJobLog(job, `Embedded/wrote ${written}/${chunks.length} chunks…`);
    }
  }
  await maybeSendProgress(
    extra,
    overallTotal,
    overallTotal,
    "Indexing complete."
  );
  await maybeSendMessage(extra, "Indexing complete.");
  if (job) {
    updateJob(job, {
      progress: overallTotal,
      total: overallTotal,
      message: "Indexing complete.",
    });
    appendJobLog(job, "Indexing complete.");
  }

  return {
    chunks: chunks.length,
    report,
    allNotes: allNotes.length,
    time: performance.now() - start,
  };
};

export const createNotesTable = async (overrideName?: string) => {
  const start = performance.now();
  const db = await getDb();
  const notesTableSchema = await getNotesTableSchema();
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
    const lancedb = await import("@lancedb/lancedb");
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

const createTextResponse = (text: string) => ({ content: [{ type: "text", text }] });

const startIndexJob = async (notesTable: any) => {
  const jobId = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const job: IndexJob = {
    id: jobId,
    status: "queued",
    progress: 0,
    total: 0,
    logs: [],
  };
  indexJobs.set(jobId, job);
  updateJob(job, { status: "running", startedAt: Date.now() });
  appendJobLog(job, `Job ${jobId} started.`);

  void (async () => {
    try {
      const result = await indexNotes(notesTable, undefined, job);
      updateJob(job, {
        status: "completed",
        finishedAt: Date.now(),
        message: `Indexed ${result.chunks} chunks.`,
      });
      appendJobLog(job, `Completed. Indexed ${result.chunks} chunks.`);
    } catch (err: any) {
      const cancelled = job.cancelled === true;
      updateJob(job, {
        status: cancelled ? "cancelled" : "failed",
        finishedAt: Date.now(),
        error: err?.message ?? String(err),
        message: cancelled ? "Cancelled." : "Failed.",
      });
      appendJobLog(
        job,
        cancelled ? "Cancelled." : `Failed: ${err?.message ?? String(err)}`
      );
    }
  })();

  return jobId;
};

const createIndexJobShell = () => {
  const jobId = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const job: IndexJob = {
    id: jobId,
    status: "queued",
    progress: 0,
    total: 0,
    logs: [],
  };
  indexJobs.set(jobId, job);
  updateJob(job, { status: "running", startedAt: Date.now() });
  appendJobLog(job, `Job ${jobId} started.`);
  return job;
};

const startIndexJobLazy = async (tableName?: string) => {
  const job = createIndexJobShell();

  // Fire-and-forget: do heavy work after returning jobId so the MCP App UI can render instantly.
  void (async () => {
    try {
      appendJobLog(job, "Loading embedding model…");
      await getExtractor();
      appendJobLog(job, "Model ready. Connecting to database…");
      const { notesTable } = await createNotesTable(tableName);
      appendJobLog(job, "Database ready.");
      const result = await indexNotes(notesTable, undefined, job);
      updateJob(job, {
        status: "completed",
        finishedAt: Date.now(),
        message: `Indexed ${result.chunks} chunks.`,
      });
      appendJobLog(job, `Completed. Indexed ${result.chunks} chunks.`);
    } catch (err: any) {
      const cancelled = job.cancelled === true;
      updateJob(job, {
        status: cancelled ? "cancelled" : "failed",
        finishedAt: Date.now(),
        error: err?.message ?? String(err),
        message: cancelled ? "Cancelled." : "Failed.",
      });
      appendJobLog(
        job,
        cancelled ? "Cancelled." : `Failed: ${err?.message ?? String(err)}`
      );
    }
  })();

  return job.id;
};

server.tool("create-note", CreateNoteSchema.shape, async ({ title, content }) => {
  await createNote(title, content);
  return createTextResponse(`Created note "${title}" successfully.`);
});

server.tool("list-notes", {}, async () => {
  const { notesTable } = await createNotesTable();
  return createTextResponse(
    `There are ${await notesTable.countRows()} notes in your Apple Notes database.`
  );
});

server.tool("get-note", GetNoteSchema.shape, async ({ title }) => {
  const note = await getNoteDetailsByTitle(title);
  return createTextResponse(JSON.stringify(note));
});

server.tool("search-notes", QueryNotesSchema.shape, async ({ query }) => {
  const { notesTable } = await createNotesTable();
  const combinedResults = await searchAndCombineResults(notesTable, query);
  return createTextResponse(JSON.stringify(combinedResults));
});

server.tool("index-notes-blocking", {}, async (_args, extra) => {
  const { notesTable } = await createNotesTable();
  const { time, chunks } = await indexNotes(notesTable, extra);
  return createTextResponse(
    `Indexed ${chunks} notes chunks in ${time}ms. You can now search for them using the "search-notes" tool.`
  );
});

registerAppTool(
  server,
  "index-notes",
  {
    title: "Index Apple Notes",
    description:
      "Starts indexing Apple Notes in the background and opens an MCP App UI that shows progress and logs without blocking conversation.",
    inputSchema: {},
    _meta: { ui: { resourceUri: INDEXER_RESOURCE_URI } },
  },
  async () => {
    const jobId = await startIndexJobLazy();
    return createTextResponse(JSON.stringify({ jobId }));
  }
);

server.tool("start-index-notes", StartIndexNotesSchema.shape, async ({ tableName }) => {
  const jobId = await startIndexJobLazy(tableName);
  return createTextResponse(JSON.stringify({ jobId }));
});

server.tool("index-notes-status", JobIdSchema.shape, async ({ jobId }) => {
  const job = indexJobs.get(jobId);
  if (!job) return createTextResponse(`Unknown jobId: ${jobId}`);
  return createTextResponse(
    JSON.stringify({
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      total: job.total,
      message: job.message,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
    })
  );
});

server.tool("index-notes-logs", JobLogsSchema.shape, async ({ jobId, offset }) => {
  const job = indexJobs.get(jobId);
  if (!job) return createTextResponse(`Unknown jobId: ${jobId}`);
  const start = offset ?? 0;
  const lines = job.logs.slice(start);
  return createTextResponse(
    JSON.stringify({
      jobId: job.id,
      nextOffset: job.logs.length,
      lines,
    })
  );
});

server.tool("cancel-index-notes", JobIdSchema.shape, async ({ jobId }) => {
  const job = indexJobs.get(jobId);
  if (!job) return createTextResponse(`Unknown jobId: ${jobId}`);
  job.cancelled = true;
  appendJobLog(job, "Cancellation requested.");
  return createTextResponse(JSON.stringify({ jobId: job.id, cancelled: true }));
});

// Start the server — HTTP mode for MCP Apps UI, stdio as fallback
const PORT = parseInt(process.env.MCP_PORT ?? "3741");

if (process.argv.includes("--stdio")) {
  await server.connect(new StdioServerTransport());
  console.error("MCP server running on stdio");
  // Pre-warm the ONNX model in the background so it's ready before the user calls index-notes
  void getExtractor().then(() => console.error("Model pre-warm complete")).catch(() => {});
} else {
  const httpServer = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    if (req.url === "/mcp") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => transport.close());
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      });
    } else {
      res.writeHead(404); res.end();
    }
  });
  httpServer.listen(PORT, () => {
    console.error(`MCP server running on http://localhost:${PORT}/mcp`);
    console.error(`Expose with: npx cloudflared tunnel --url http://localhost:${PORT}`);
  });
}

/**
 * Search for notes by title or content using both vector and FTS search.
 * The results are combined using RRF
 */
export const searchAndCombineResults = async (
  notesTable: any,
  query: string,
  limit = 20
) => {
  const [vectorResults, ftsSearchResults] = await Promise.all([
    (async () => {
      const results = await notesTable
        .search(query, "vector")
        .limit(limit)
        .toArray();
      return results;
    })(),
    (async () => {
      const results = await notesTable
        .search(query, "fts", "content")
        .limit(limit)
        .toArray();
      return results;
    })(),
  ]);

  const k = 60;
  const scores = new Map<string, number>();

  const processResults = (results: any[], startRank: number) => {
    results.forEach((result, idx) => {
      const key = `${result.title}::${result.content}`;
      const score = 1 / (k + startRank + idx);
      scores.set(key, (scores.get(key) || 0) + score);
    });
  };

  processResults(vectorResults, 0);
  processResults(ftsSearchResults, 0);

  const results = Array.from(scores.entries())
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit)
    .map(([key]) => {
      const [title, content] = key.split("::");
      return { title, content };
    });

  return results;
};
