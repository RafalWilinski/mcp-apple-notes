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
  title: func.sourceField(new Utf8()),
  content: func.sourceField(new Utf8()),
  creation_date: func.sourceField(new Utf8()),
  modification_date: func.sourceField(new Utf8()),
  vector: func.vectorField(),
});

const QueryNotesSchema = z.object({
  query: z.string(),
});

const GetNoteSchema = z.object({
  title: z.string(),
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
        description: "Lists just the titles of all my Apple Notes",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
      },
      {
        name: "index-notes",
        description:
          "Non-blocking: starts Apple Notes indexing in the background and returns a jobId. Use index-notes-status / index-notes-logs to render progress & logs while continuing the conversation.",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
      },
      {
        name: "index-notes-blocking",
        description:
          "Blocking (legacy): indexes Apple Notes and only returns when finished. Prefer index-notes (non-blocking) for UI + chat continuity.",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
      },
      {
        name: "start-index-notes",
        description:
          "Start indexing Apple Notes in the background (non-blocking). Returns a jobId you can poll for progress/logs.",
        inputSchema: {
          type: "object",
          properties: {
            tableName: { type: "string" },
          },
          required: [],
        },
      },
      {
        name: "index-notes-status",
        description:
          "Get progress/status for a background index job (for UI polling).",
        inputSchema: {
          type: "object",
          properties: {
            jobId: { type: "string" },
          },
          required: ["jobId"],
        },
      },
      {
        name: "index-notes-logs",
        description:
          "Tail logs for a background index job. Provide optional offset to page.",
        inputSchema: {
          type: "object",
          properties: {
            jobId: { type: "string" },
            offset: { type: "number" },
          },
          required: ["jobId"],
        },
      },
      {
        name: "cancel-index-notes",
        description: "Cancel a running background index job.",
        inputSchema: {
          type: "object",
          properties: {
            jobId: { type: "string" },
          },
          required: ["jobId"],
        },
      },
      {
        name: "get-note",
        description: "Get a note full content and details by title",
        inputSchema: {
          type: "object",
          properties: {
            title: z.string(),
          },
          required: ["title"],
        },
      },
      {
        name: "search-notes",
        description: "Search for notes by title or content",
        inputSchema: {
          type: "object",
          properties: {
            query: z.string(),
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
      id: index.toString(),
      title: note.title,
      content: note.content, // turndown(note.content || ""),
      creation_date: note.creation_date,
      modification_date: note.modification_date,
    }));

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
  const { name, arguments: args } = request.params;

  try {
    if (name === "create-note") {
      const { notesTable } = await createNotesTable();
      const { title, content } = CreateNoteSchema.parse(args);
      await createNote(title, content);
      return createTextResponse(`Created note "${title}" successfully.`);
    } else if (name === "list-notes") {
      const { notesTable } = await createNotesTable();
      return createTextResponse(
        `There are ${await notesTable.countRows()} notes in your Apple Notes database.`
      );
    } else if (name == "get-note") {
      try {
        const { title } = GetNoteSchema.parse(args);
        const note = await getNoteDetailsByTitle(title);

        return createTextResponse(`${note}`);
      } catch (error) {
        return createTextResponse(error.message);
      }
    } else if (name === "index-notes-blocking") {
      const { notesTable } = await createNotesTable();
      const { time, chunks, report, allNotes } = await indexNotes(notesTable, c);
      return createTextResponse(
        `Indexed ${chunks} notes chunks in ${time}ms. You can now search for them using the "search-notes" tool.`
      );
    } else if (name === "index-notes") {
      // Alias to the non-blocking job starter so UIs can render and chat can continue.
      const { notesTable } = await createNotesTable();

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

      return createTextResponse(
        JSON.stringify({
          jobId,
          status: job.status,
          message:
            "Indexing started in background. Poll index-notes-status and index-notes-logs to update UI.",
        })
      );
    } else if (name === "start-index-notes") {
      const { tableName } = StartIndexNotesSchema.parse(args);
      const { notesTable } = await createNotesTable(tableName);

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

      // Fire-and-forget: run in background and allow UI/conversation to continue.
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

      return createTextResponse(
        JSON.stringify({
          jobId,
          status: job.status,
          message:
            "Indexing started in background. Poll index-notes-status and index-notes-logs to update UI.",
        })
      );
    } else if (name === "index-notes-status") {
      const { jobId } = JobIdSchema.parse(args);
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
    } else if (name === "index-notes-logs") {
      const { jobId, offset } = JobLogsSchema.parse(args);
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
    } else if (name === "cancel-index-notes") {
      const { jobId } = JobIdSchema.parse(args);
      const job = indexJobs.get(jobId);
      if (!job) return createTextResponse(`Unknown jobId: ${jobId}`);
      job.cancelled = true;
      appendJobLog(job, "Cancellation requested.");
      return createTextResponse(
        JSON.stringify({ jobId: job.id, status: job.status, cancelled: true })
      );
    } else if (name === "search-notes") {
      const { notesTable } = await createNotesTable();
      const { query } = QueryNotesSchema.parse(args);
      const combinedResults = await searchAndCombineResults(notesTable, query);
      return createTextResponse(JSON.stringify(combinedResults));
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

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Local Machine MCP Server running on stdio");

const createTextResponse = (text: string) => ({
  content: [{ type: "text", text }],
});

/**
 * Search for notes by title or content using both vector and FTS search.
 * The results are combined using RRF
 */
export const searchAndCombineResults = async (
  notesTable: lancedb.Table,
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

const CreateNoteSchema = z.object({
  title: z.string(),
  content: z.string(),
});
