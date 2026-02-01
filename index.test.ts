// Usage: npx tsx index.test.ts
import { test, describe } from "node:test";
import assert from "node:assert";
import * as lancedb from "@lancedb/lancedb";
import path from "node:path";
import os from "node:os";
import { LanceSchema } from "@lancedb/lancedb/embedding";
import { Utf8 } from "apache-arrow";
import {
  createNotesTable,
  indexNotes,
  OnDeviceEmbeddingFunction,
  searchAndCombineResults,
} from "./index";

describe("Apple Notes Indexing", async () => {
  const db = await lancedb.connect(
    path.join(os.homedir(), ".mcp-apple-notes", "data")
  );
  const func = new OnDeviceEmbeddingFunction();

  const notesSchema = LanceSchema({
    id: func.sourceField(new Utf8()),
    title: func.sourceField(new Utf8()),
    content: func.sourceField(new Utf8()),
    folder: func.sourceField(new Utf8()),
    account: func.sourceField(new Utf8()),
    creation_date: func.sourceField(new Utf8()),
    modification_date: func.sourceField(new Utf8()),
    vector: func.vectorField(),
  });

  test("should create notes table", async () => {
    const notesTable = await db.createEmptyTable("test-notes", notesSchema, {
      mode: "create",
      existOk: true,
    });

    assert.ok(notesTable, "Notes table should be created");
    const count = await notesTable.countRows();
    assert.ok(typeof count === "number", "Should be able to count rows");
  });

  test.skip("should index all notes correctly", async () => {
    const { notesTable } = await createNotesTable("test-notes");

    await indexNotes(notesTable);

    const count = await notesTable.countRows();
    assert.ok(typeof count === "number", "Should be able to count rows");
    assert.ok(count > 0, "Should be able to count rows");
  });

  test("should perform vector search", async () => {
    const start = performance.now();
    const { notesTable } = await createNotesTable("test-notes");
    const end = performance.now();
    console.log(`Creating table took ${Math.round(end - start)}ms`);

    await notesTable.add([
      {
        id: "1",
        title: "Test Note",
        content: "This is a test note content",
        folder: "Test Folder",
        account: "iCloud",
        creation_date: new Date().toISOString(),
        modification_date: new Date().toISOString(),
      },
    ]);

    const addEnd = performance.now();
    console.log(`Adding notes took ${Math.round(addEnd - end)}ms`);

    const results = await searchAndCombineResults(notesTable, "test note");

    const combineEnd = performance.now();
    console.log(`Combining results took ${Math.round(combineEnd - addEnd)}ms`);

    assert.ok(results.length > 0, "Should return search results");
    assert.equal(results[0].title, "Test Note", "Should find the test note");
  });

  test("should perform vector search on real indexed data", async () => {
    const { notesTable } = await createNotesTable("test-notes");

    const results = await searchAndCombineResults(notesTable, "15/12");

    assert.ok(results.length > 0, "Should return search results");
    assert.equal(results[0].title, "Test Note", "Should find the test note");
  });

  test("should support pagination in search", async () => {
    const { notesTable } = await createNotesTable("test-notes");

    await notesTable.add([
      {
        id: "1",
        title: "Note 1",
        content: "Test content",
        folder: "Work",
        account: "iCloud",
        creation_date: new Date().toISOString(),
        modification_date: new Date().toISOString(),
      },
      {
        id: "2",
        title: "Note 2",
        content: "Test content",
        folder: "Work",
        account: "iCloud",
        creation_date: new Date().toISOString(),
        modification_date: new Date().toISOString(),
      },
    ]);

    const firstPage = await searchAndCombineResults(notesTable, "test", { limit: 1, offset: 0 });
    const secondPage = await searchAndCombineResults(notesTable, "test", { limit: 1, offset: 1 });

    assert.ok(firstPage.length > 0, "First page should have results");
    assert.ok(secondPage.length > 0, "Second page should have results");
  });

  test("should filter by folder", async () => {
    const { notesTable } = await createNotesTable("test-notes");

    await notesTable.add([
      {
        id: "1",
        title: "Work Note",
        content: "Work content",
        folder: "Work",
        account: "iCloud",
        creation_date: new Date().toISOString(),
        modification_date: new Date().toISOString(),
      },
      {
        id: "2",
        title: "Personal Note",
        content: "Personal content",
        folder: "Personal",
        account: "iCloud",
        creation_date: new Date().toISOString(),
        modification_date: new Date().toISOString(),
      },
    ]);

    const workResults = await searchAndCombineResults(notesTable, "content", { folder: "Work" });

    assert.ok(workResults.length > 0, "Should have work results");
    assert.ok(workResults.every((r: any) => r.folder === "Work"), "All results should be from Work folder");
  });
});
