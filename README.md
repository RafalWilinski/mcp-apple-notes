# MCP Apple Notes

![MCP Apple Notes](./images/logo.png)

A [Model Context Protocol (MCP)](https://www.anthropic.com/news/model-context-protocol) server that enables semantic search and RAG (Retrieval Augmented Generation) over your Apple Notes. This allows AI assistants like Claude to search and reference your Apple Notes during conversations.

![MCP Apple Notes](./images/demo.png)

## Features

- 🔍 Semantic search over Apple Notes using [`all-MiniLM-L6-v2`](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) on-device embeddings model
- 📝 Full-text search capabilities
- 📊 Vector storage using [LanceDB](https://lancedb.github.io/lancedb/)
- 🤖 MCP-compatible server for AI assistant integration
- 🍎 Native Apple Notes integration via JXA
- 🏃‍♂️ Fully local execution - no API keys needed
- 📁 Folder hierarchy support and filtering
- 📄 Multiple content modes (full, summary, titles-only)
- 🔢 Pagination for large result sets
- 📅 Date range filtering

## Prerequisites

- [Bun](https://bun.sh/docs/installation)
- [Claude Desktop](https://claude.ai/download)

## Installation

1. Clone the repository:

```bash
git clone https://github.com/RafalWilinski/mcp-apple-notes
cd mcp-apple-notes
```

2. Install dependencies:

```bash
bun install
```

## Usage

1. Open Claude desktop app and go to Settings -> Developer -> Edit Config

![Claude Desktop Settings](./images/desktop_settings.png)

2. Open the `claude_desktop_config.json` and add the following entry:

```json
{
  "mcpServers": {
    "local-machine": {
      "command": "/Users/<YOUR_USER_NAME>/.bun/bin/bun",
      "args": ["/Users/<YOUR_USER_NAME>/apple-notes-mcp/index.ts"]
    }
  }
}
```

Important: Replace `<YOUR_USER_NAME>` with your actual username.

3. Restart Claude desktop app. You should see this:

![Claude MCP Connection Status](./images/verify_installation.png)

4. Start by indexing your notes. Ask Claude to index your notes by saying something like: "Index my notes" or "Index my Apple Notes".

## API Reference

### list-notes

Lists notes with titles and metadata. Supports pagination and folder filtering.

**Parameters:**
- `folder` (string, optional): Filter by folder name
- `limit` (number, optional): Maximum notes to return (1-1000, default 100)
- `offset` (number, optional): Number of notes to skip for pagination (default 0)
- `include_content` (boolean, optional): Include full content (default false)

**Example:**
```
list-notes with limit=20, folder="Work"
```

### search-notes

Search for notes by title or content with advanced filtering and pagination.

**Parameters:**
- `query` (string, required): Search query
- `folder` (string, optional): Filter by folder name
- `limit` (number, optional): Maximum results (1-1000, default 20)
- `offset` (number, optional): Skip results for pagination (default 0)
- `content_mode` (enum, optional): How to return content:
  - `"full"`: Complete note content
  - `"summary"`: Title, folder, and 200-char preview (default)
  - `"titles-only"`: Just title and metadata, no content
- `date_from` (string, optional): Filter by modification date from (ISO format)
- `date_to` (string, optional): Filter by modification date to (ISO format)

**Examples:**
```
# Get just titles for quick overview
search-notes with query="meeting", content_mode="titles-only"

# Search in specific folder with pagination
search-notes with query="project", folder="Work", limit=10, offset=0

# Date range search
search-notes with query="report", date_from="2024-01-01", date_to="2024-12-31"
```

### get-note

Get a single note's full content and details by exact title.

**Parameters:**
- `title` (string, required): The exact title of the note
- `content_mode` (enum, optional): Return mode:
  - `"full"`: Complete note content (default)
  - `"summary"`: Title, folder, and 200-char preview

**Example:**
```
get-note with title="Meeting Notes - Jan 2024"
```

### index-notes

Index all Apple Notes for semantic search. This must be run before searching.

**Parameters:** None

**Note:** Indexing takes a few seconds to a few minutes depending on the number of notes.

### create-note

Create a new Apple Note with specified title and content.

**Parameters:**
- `title` (string, required): Note title
- `content` (string, required): Note content in HTML format without newlines

**Example:**
```
create-note with title="New Note", content="<p>Note content here</p>"
```

## Migration from v1 to v2

If you're upgrading from an earlier version that didn't include folder and account fields, you need to re-index your notes:

1. The server will detect the old schema version and log a message
2. Ask Claude to run: `index-notes`
3. Your notes will be re-indexed with the new schema including folder information

The old data will be replaced with the new indexed data.

## Usage Tips

### Avoiding Large Responses

The enhanced version prevents 100K+ character responses by:

1. **Use titles-only mode** for quick overviews:
   ```
   search-notes with query="startup", content_mode="titles-only"
   ```
   Returns ~500 chars for 20 notes instead of 100K+

2. **Use summary mode** (default) for balanced results:
   ```
   search-notes with query="meeting"
   ```
   Returns title + 200 char preview per note

3. **Paginate large result sets**:
   ```
   search-notes with query="project", limit=10, offset=0
   search-notes with query="project", limit=10, offset=10
   ```

4. **Filter by folder** to narrow results:
   ```
   search-notes with query="notes", folder="Work"
   ```

### Finding Notes by Folder

List all notes in a specific folder:
```
list-notes with folder="Personal", limit=50
```

Search within a folder:
```
search-notes with query="ideas", folder="Personal"
```

## Troubleshooting

To see logs:

```bash
tail -n 50 -f ~/Library/Logs/Claude/mcp-server-local-machine.log
# or
tail -n 50 -f ~/Library/Logs/Claude/mcp.log
```

## Changelog

### v2.0.0
- ✅ Added folder hierarchy support (folder and account fields)
- ✅ Fixed `get-note` serialization bug (was returning `[object Object]`)
- ✅ Implemented proper `list-notes` (returns actual titles instead of just count)
- ✅ Added pagination support (limit and offset parameters)
- ✅ Added folder filtering
- ✅ Added date range filtering
- ✅ Added content modes (full, summary, titles-only)
- ✅ Prevents 100K+ character responses with efficient content modes
- ✅ Schema versioning and migration support

## Todos

- [ ] Apple notes are returned in the HTML format. We should turn them to Markdown and embed that
- [ ] Chunk source content using recursive text splitter or markdown text splitter
- [ ] Add an option to use custom embeddings model
- [ ] More control over DB - purge, custom queries, etc.
- [x] Storing notes in Notes via Claude
- [x] Pagination and filtering
- [x] Folder hierarchy support
- [x] Content mode options
