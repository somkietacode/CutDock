# CutDock

[![CutDock CI](https://github.com/somkietacode/CutDock/actions/workflows/ci.yml/badge.svg)](https://github.com/somkietacode/CutDock/actions/workflows/ci.yml)

**Open-source, local-first, hybrid Human + AI multi-track video editor**, powered by **MCP (Model Context Protocol)** and **FFmpeg**.

* **Real-time Web UI** (`Obsidian & Volt` theme) synchronized over WebSocket with your MCP agent.
* **Single JSON Timeline** (`.cutdock.json`), 100% non-destructive editing with unified `undo`/`redo`.
* **MCP `stdio` Server** (TypeScript SDK v2 + Zod v4): **32 tools**, **3 resources**, visual frame inspection (`render_preview_frame`), and FFmpeg MP4/WebM export with live progress.
* **Built-in Media Sourcing**: **Openverse** and **Wikimedia Commons** (no API key required), optional **Pexels** & **Pixabay** support with automatic `CREDITS.txt` attribution tracking, plus incremental local media indexing.
* **Audio Intelligence**: native FFmpeg silence detection & auto jump-cut, local voiceover generation (**Kokoro-FastAPI / Speaches / Piper**), and timestamped subtitles (**Whisper**).

---

## Requirements

* **Node.js** `>= 20`
* **FFmpeg** and **FFprobe** available in `PATH`

## One-Click Install

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_CutDock-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=cutdock&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22cutdock%22%5D%7D)
[![Install in Cursor](https://img.shields.io/badge/Cursor-Install_CutDock-000000?style=flat-square)](https://cursor.com/en-US/install-mcp?name=cutdock&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImN1dGRvY2siXX0=)

* **Claude Cowork / Claude Desktop:** Download `cutdock-0.1.0.mcpb` from [GitHub Releases](https://github.com/somkietacode/CutDock/releases) and drag it into **Settings → Extensions**.
* **Claude Code:** `claude mcp add cutdock -- npx -y cutdock`
* **Codex:** `codex mcp add cutdock -- npx -y cutdock`


## Installation & Verification

```bash
git clone https://github.com/somkietacode/CutDock.git
cd CutDock
npm install
npm run build
npx tsx --test tests/*.test.ts
```

### Launch the Web UI standalone (without an MCP client)

```bash
npm run dev:ui
# Open http://127.0.0.1:4173
```

---

## MCP Configuration (Claude Desktop / Cursor / Claude Code)

Add this entry to your MCP configuration (`claude_desktop_config.json` or `.mcp.json`):

```json
{
  "mcpServers": {
    "cutdock": {
      "command": "node",
      "args": ["/absolute/path/to/CutDock/dist/mcp/server.js"],
      "env": {
        "CUTDOCK_WORKSPACE": "/absolute/path/to/your-video-workspace",
        "CUTDOCK_ALLOWED_DIRS": "/absolute/path/to/your-local-footage"
      }
    }
  }
}
```

> As soon as your MCP client starts `cutdock`, the live visual studio is automatically available at **`http://127.0.0.1:4173`** (or check `uiUrl` via `get_project_state`).

---

## Environment Variables

### Core & Web Bridge
| Variable | Default | Description |
| :--- | :--- | :--- |
| `CUTDOCK_WORKSPACE` | `./workspace` | Sandboxed directory for media, projects, exports, `CREDITS.txt`, and local index |
| `CUTDOCK_ALLOWED_DIRS` | *(empty)* | Additional readable directories for `import_media` / `scan_local_media` (`:` on Linux/macOS, `;` on Windows) |
| `CUTDOCK_HOST` | `127.0.0.1` | Host address for the HTTP/WebSocket bridge |
| `CUTDOCK_PORT` | `4173` | Web UI port (automatically falls back to a free port if already in use) |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Custom paths to FFmpeg binaries |

### Stock Media Sourcing (Optional)
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PEXELS_API_KEY` | *(empty)* | Enables Pexels HD photo & video search |
| `PIXABAY_API_KEY` | *(empty)* | Enables Pixabay HD photo & video search |

*(Openverse and Wikimedia Commons work out of the box with no API key.)*

### Voiceover & Transcription (Optional)
| Variable | Description |
| :--- | :--- |
| `CUTDOCK_TTS_URL` | OpenAI-compatible `/v1/audio/speech` endpoint (e.g. `Kokoro-FastAPI` or `Speaches`) |
| `CUTDOCK_TTS_MODEL` / `CUTDOCK_TTS_API_KEY` | Optional model name and API key for the TTS server |
| `CUTDOCK_PIPER_BIN` + `CUTDOCK_PIPER_MODEL` | Offline CPU alternative using `piper` CLI and an `.onnx` voice model |
| `CUTDOCK_STT_URL` | OpenAI-compatible `/v1/audio/transcriptions` endpoint (e.g. `Speaches` / `whisper.cpp` server) |
| `CUTDOCK_STT_MODEL` / `CUTDOCK_STT_API_KEY` | Optional model name and API key for the STT server |
| `CUTDOCK_WHISPER_BIN` + `CUTDOCK_WHISPER_MODEL` | Offline CLI alternative (`whisper-cli` / `whisper`) |

---

## MCP Tools Overview (32 Tools)

* **Project & Diagnostics:** `get_project_state`, `set_project_settings`, `undo_redo`, `save_load_project`
* **Media & Tracks:** `import_media`, `remove_media`, `add_track`, `patch_track`
* **Timeline Editing:** `add_clip`, `add_text_clip`, `move_clip`, `trim_clip`, `split_clip`, `duplicate_clip`, `delete_clip`
* **Effects, Text & Voice:** `set_clip_transform`, `set_clip_filters`, `set_voice_fx`, `set_clip_text`
* **Stock & Local Sourcing:** `get_sourcing_capabilities`, `search_stock_media`, `preview_stock_thumbnail`, `import_stock_media`, `scan_local_media`, `search_local_media`
* **Audio AI & Subtitles:** `get_audio_ai_capabilities`, `detect_silences`, `auto_cut_silences`, `generate_voiceover`, `auto_subtitle`
* **Vision & Export:** `render_preview_frame`, `export_video`

**Exposed MCP Resources:** `cutdock://timeline`, `cutdock://library`, `cutdock://presets`

---

## License

MIT
