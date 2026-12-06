# Grok Office Bridge — Zero-Dependency AI Agent Sidebar for Office Suites

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js: Zero Dependencies](https://img.shields.io/badge/Node.js-Zero%20Dependencies-339933.svg)](package.json)

**Grok Office Bridge** is a lightweight, zero-dependency local HTTP + Server-Sent Events (SSE) bridge and Office JS Add-in that embeds **xAI Grok (`api.x.ai`)** or local headless CLI coding agents directly into **WPS Office** (Writer, Spreadsheets, and Presentation).

Select text in any document, trigger one-click actions (Polish, Translate, Summarize, Expand, Tabulate), stream responses in real time inside the persistent sidebar, and insert results back at the cursor with a single click.

---

## Architecture

```mermaid
flowchart TB
    subgraph Office["WPS Office (Writer / Spreadsheets / Presentation)"]
        R["ribbon.xml -> Custom Ribbon Tab"]
        T["addin/ui/taskpane.html -> Persistent AI Sidebar"]
    end

    R --> T
    T -- "fetch / SSE (same-origin 127.0.0.1:39177)" --> B

    subgraph Bridge["Zero-Dependency Node.js Bridge"]
        B["bridge/grok_bridge.js (xAI API SSE) or bridge/local_cli_server.js (Headless CLI)"]
    end

    B -- "HTTPS Streaming" --> G["xAI Grok API (api.x.ai/v1/chat/completions)"]
```

---

## Key Features

- **Zero External npm Dependencies**: Pure Node.js standard library (`http`, `https`, `fs`, `path`, `crypto`) — no `node_modules` bloat.
- **Dual Backend Modes**:
  - **xAI Grok API Mode (`bridge/grok_bridge.js`)**: Streams `grok-3` / xAI completions via SSE directly to the Office taskpane using `XAI_API_KEY`.
  - **Local Headless CLI Mode (`bridge/local_cli_server.js`)**: Spawns a local headless agent CLI (`--json` streaming) with session persistence.
- **Same-Origin Add-in Hosting**: Serves `addin/` (`ribbon.xml`, `index.html`, `taskpane.html`) from `127.0.0.1:39177`, eliminating CORS issues.
- **Context-Aware Document Actions**: Reads active document selections via Office JSAPI and inserts AI-generated text back into paragraphs, spreadsheet cells, or presentation text boxes.

---

## Quick Start

1. **Configure your xAI API key**:
   ```powershell
   $env:XAI_API_KEY = "xai-your-api-key"
   ```
   *(Optional: copy `bridge/config.example.json` to `bridge/config.json` to customize model, port, or system prompt.)*

2. **Start the Grok Office Bridge**:
   ```bash
   npm start
   ```
   Verify health:
   ```bash
   curl http://127.0.0.1:39177/api/health
   ```

3. **Load the Add-in in WPS Office**:
   Register the `addin/` directory in WPS JS Add-ins (`publish.xml`) pointing to `http://127.0.0.1:39177/`, restart WPS, and open any document to see the AI sidebar.

---

## Repository Structure

```text
grok-office-bridge/
├── addin/                   # Office JS Add-in (ribbon.xml, taskpane UI, JSAPI helpers)
├── bridge/
│   ├── grok_bridge.js       # Zero-dependency xAI Grok API SSE bridge
│   ├── local_cli_server.js  # Local headless CLI agent SSE bridge
│   └── config.example.json  # Configuration template
├── package.json
└── LICENSE
```

## License

MIT License — see [LICENSE](LICENSE).
