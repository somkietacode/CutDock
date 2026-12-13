# CutDock

**Éditeur vidéo multi-pistes open source, local-first et hybride Humain + IA**, pilotable via **MCP (Model Context Protocol)** et propulsé par **FFmpeg**.

* **Interface Web temps réel** (`Obsidian & Volt`) synchronisée en WebSocket avec l'agent IA.
* **Timeline JSON unique** (`.cutdock.json`), montage 100 % non destructif avec `undo`/`redo` unifié.
* **Serveur MCP `stdio`** (SDK TypeScript v2 + Zod v4) : 21 outils, 3 ressources, inspection visuelle par frames (`render_preview_frame`) et export MP4/WebM FFmpeg avec progression.

---

## Prérequis

* **Node.js** `>= 20`
* **FFmpeg** et **FFprobe** disponibles dans le `PATH`

## Installation rapide

```bash
git clone https://github.com/somkietacode/CutDock.git
cd cutdock
npm install
npm run build
```

### Lancer uniquement l'interface web (mode studio local)

```bash
npm run dev:ui
# Ouvre http://127.0.0.1:4173
```

### Tester le moteur et le store

```bash
npx tsx --test tests/*.test.ts
```

---

## Configuration MCP (Claude Desktop / Cursor / Claude Code)

Ajoute cette entrée dans ta configuration MCP (`claude_desktop_config.json` ou `.mcp.json`) :

```json
{
  "mcpServers": {
    "cutdock": {
      "command": "node",
      "args": ["/chemin/absolu/vers/cutdock/dist/mcp/server.js"],
      "env": {
        "CUTDOCK_WORKSPACE": "/chemin/absolu/vers/mes-projets-video",
        "CUTDOCK_ALLOWED_DIRS": "/chemin/absolu/vers/mes-rushs"
      }
    }
  }
}
```

> Dès que le client MCP démarre `cutdock`, l'interface visuelle est automatiquement accessible sur **`http://127.0.0.1:4173`** (vérifiable via l'outil `get_project_state`).

### Variables d'environnement

| Variable | Défaut | Rôle |
| :--- | :--- | :--- |
| `CUTDOCK_WORKSPACE` | `./workspace` | Dossier sandbox où sont stockés médias, projets et exports |
| `CUTDOCK_ALLOWED_DIRS` | *(vide)* | Dossiers supplémentaires autorisés en lecture pour `import_media` (séparés par `:` sur Linux/macOS ou `;` sur Windows) |
| `CUTDOCK_HOST` | `127.0.0.1` | Adresse d'écoute du pont HTTP/WebSocket |
| `CUTDOCK_PORT` | `4173` | Port HTTP/WebSocket de l'UI (fallback sur un port libre si occupé) |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Chemins personnalisés vers les binaires FFmpeg |

---

## Outils MCP disponibles

* **Projet & Diagnostic :** `get_project_state`, `set_project_settings`, `undo_redo`, `save_load_project`
* **Médias & Pistes :** `import_media`, `remove_media`, `add_track`, `patch_track`
* **Montage :** `add_clip`, `add_text_clip`, `move_clip`, `trim_clip`, `split_clip`, `duplicate_clip`, `delete_clip`
* **Effets & Voix :** `set_clip_transform`, `set_clip_filters`, `set_voice_fx`, `set_clip_text`
* **Vision & Export :** `render_preview_frame`, `export_video`

## Licence

MIT
