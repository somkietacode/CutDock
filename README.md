# CutDock

[![CutDock CI](https://github.com/somkietacode/CutDock/actions/workflows/ci.yml/badge.svg)](https://github.com/somkietacode/CutDock/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/cutdock.svg?label=npm%20cutdock)](https://www.npmjs.com/package/cutdock)

**Studio vidéo multi-pistes open-source, local-first et hybride (Humain + IA)**, propulsé par le **Model Context Protocol (MCP)** et **FFmpeg**.

- **Interface web temps réel** synchronisée en WebSocket avec votre agent MCP (thème *Obsidian & Volt*).
- **Une seule timeline JSON** (`.cutdock.json`), montage 100 % non destructif avec `undo` / `redo` unifiés.
- **Serveur MCP `stdio`** (SDK TypeScript + Zod v4) : **42 tools**, **3 resources**, inspection visuelle de frames et export FFmpeg MP4/WebM avec progression live.
- **Sous-titres** : import/export **SRT / VTT**, transcription **Whisper**, découpe automatique des cues.
- **Audio** : détection de silences & jump-cut, voix off **TTS local** (Kokoro-FastAPI / Speaches / Piper), narration multi-segments, mesure **RMS / pic / LUFS** et normalisation **-16 LUFS**.
- **Sourcing média** : **Openverse** et **Wikimedia Commons** (sans clé API), **Pexels** / **Pixabay** optionnels, attribution automatique dans `CREDITS.txt`, indexation locale incrémentale, **score d'exploitabilité verticale** (rejet des affiches et des médias trop petits après recadrage).
- **Typographie** : 30+ familles système (Arial, Impact, Segoe UI, Georgia, Verdana, Courier New…), graisse, italique, casse, alignement, interligne, contour, ombre et police personnalisée via `CUTDOCK_FONTS_DIR`.
- **Effets de mouvement** : zoom avant/arrière, **Ken Burns** (et inversé), panoramique, secousse, pulsation, rotation, slide — avec intensité et courbe d'accélération.

> **Dépannage FFmpeg** : les outils MCP sont reconstruits individuellement au démarrage ; `server_diagnostics` renvoie la liste des outils réellement disponibles. Voir [docs/troubleshooting-mcp-tools.md](docs/troubleshooting-mcp-tools.md).

---

## Aperçu

![Timeline CutDock](docs/screenshots/ui-timeline.png)

*Timeline multi-pistes, stage 9:16, inspecteur : zoom ajusté à la fenêtre, import/export SRT, profils d’export.*

| Studio karaoké | Vue mobile (390 px) |
|---|---|
| ![Studio karaoké](docs/screenshots/ui-karaoke.png) | ![Vue mobile](docs/screenshots/ui-karaoke-mobile.png) |

*Mode karaoké : l’agent découpe le texte en pistes guidées, vous enregistrez chaque segment au micro ; la dérive est mesurée par le serveur.*

---

## Prérequis

- **Node.js** `>= 20`
- **FFmpeg** et **FFprobe** dans le `PATH` (ou via `FFMPEG_PATH` / `FFPROBE_PATH`)

```bash
# Linux (Debian/Ubuntu)
sudo apt-get install -y ffmpeg
# macOS
brew install ffmpeg
# Windows
winget install Gyan.FFmpeg
```

---

## Installation

### Via npm (recommandé)

```bash
npx -y cutdock
```

Ou en global :

```bash
npm install -g cutdock
cutdock
```

### Depuis les sources

```bash
git clone https://github.com/somkietacode/CutDock.git
cd CutDock
npm ci
npm run build
npm start        # serveur MCP (dist/mcp/server.js)
npm run dev:ui   # interface web seule : http://127.0.0.1:4173
```

### Intégrations rapides

- **Claude Code :** `claude mcp add cutdock -- npx -y cutdock`
- **Codex :** `codex mcp add cutdock -- npx -y cutdock`
- **Claude Desktop / Cowork :** téléchargez `cutdock-<version>.mcpb` depuis les [GitHub Releases](https://github.com/somkietacode/CutDock/releases) et glissez-le dans **Settings → Extensions**.

---

## Configuration MCP

Ajoutez l'entrée suivante dans `claude_desktop_config.json`, `.mcp.json` ou `~/.cursor/mcp.json` :

```json
{
  "mcpServers": {
    "cutdock": {
      "command": "npx",
      "args": ["-y", "cutdock"],
      "env": {
        "CUTDOCK_WORKSPACE": "/absolute/path/to/your-video-workspace",
        "CUTDOCK_ALLOWED_DIRS": "/absolute/path/to/your-local-footage"
      }
    }
  }
}
```

> Dès le démarrage, le studio visuel est disponible sur **`http://127.0.0.1:4173`** (URL exacte dans `uiUrl` renvoyé par `get_project_state`).

### Variables d'environnement

| Variable | Défaut | Description |
| :--- | :--- | :--- |
| `CUTDOCK_WORKSPACE` | `./workspace` | Répertoire sandbox (médias, projets, exports, `CREDITS.txt`, index) |
| `CUTDOCK_ALLOWED_DIRS` | *(vide)* | Dossiers lisibles supplémentaires (`:` Linux/macOS, `;` Windows) |
| `CUTDOCK_HOST` / `CUTDOCK_PORT` | `127.0.0.1` / `4173` | Écoute HTTP/WebSocket de l'UI |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Chemins personnalisés des binaires |
| `CUTDOCK_TTS_URL` | *(vide)* | Endpoint TTS compatible OpenAI `/v1/audio/speech` (Kokoro-FastAPI, Speaches) |
| `CUTDOCK_TTS_MODEL` / `CUTDOCK_TTS_API_KEY` | `kokoro` / *(vide)* | Modèle et clé du serveur TTS |
| `CUTDOCK_PIPER_BIN` + `CUTDOCK_PIPER_MODEL` | *(vide)* | Alternative TTS hors-ligne CPU (CLI `piper` + modèle `.onnx`) |
| `CUTDOCK_STT_URL` | *(vide)* | Endpoint transcription `/v1/audio/transcriptions` (Speaches) |
| `CUTDOCK_STT_MODEL` / `CUTDOCK_STT_API_KEY` | *(vide)* | Modèle et clé du serveur STT |
| `CUTDOCK_WHISPER_BIN` + `CUTDOCK_WHISPER_MODEL` | *(vide)* | Alternative STT hors-ligne (`whisper-cli`) |
| `PEXELS_API_KEY` / `PIXABAY_API_KEY` | *(vide)* | Active les sources stock correspondantes |
| `CUTDOCK_FONTS_DIR` | *(vide)* | Dossier de polices personnalisées (`.ttf`/`.otf`/`.ttc`), prioritaire sur les polices système |
| `CUTDOCK_FONT_FILE` | *(vide)* | Force une police précise pour tous les clips texte (prioritaire sur `fontFamily`) |

---

## MCP Tools (42)

**Projet & diagnostic**
`get_project_state` · `set_project_settings` · `undo_redo` · `save_load_project` · **`server_diagnostics`**

**Média & pistes**
`import_media` · `remove_media` · `add_track` · `patch_track`

**Montage timeline**
`add_clip` · `add_text_clip` · `move_clip` · `trim_clip` · `split_clip` · `duplicate_clip` · `delete_clip`

**Effets, texte & voix**
`set_clip_transform` · `set_clip_filters` · `set_voice_fx` · `set_clip_text` (étendu : typographie) · **`set_clip_motion`** · **`list_motion_presets`** · **`list_fonts`**

**Sourcing média**
`get_sourcing_capabilities` · `search_stock_media` · `preview_stock_thumbnail` · `import_stock_media` · `scan_local_media` · `search_local_media`

**Audio IA & sous-titres**
`get_audio_ai_capabilities` · `detect_silences` · `auto_cut_silences` · `generate_voiceover` · `auto_subtitle` · **`import_subtitles`** · **`export_subtitles`** · **`generate_narration`** · **`audio_levels`**

**Karaoké**
`karaoke_prepare` · `karaoke_status`

**Vision & export**
`render_preview_frame` · **`export_video`** (étendu : profils, résolution custom, audio seul, plage)

**Resources MCP :** `cutdock://timeline` · `cutdock://library` · `cutdock://presets`

### Zoom sur les nouveaux tools

| Tool | Rôle |
| :--- | :--- |
| `import_subtitles` | Parse un contenu **SRT ou VTT** (format auto-détecté) et crée les clips texte synchronisés sur une piste texte, avec style (`size`, `color`, `pos`, `bg`). |
| `export_subtitles` | Extrait les clips texte visibles et écrit `workspace/subtitles/<nom>.srt` ou `.vtt`. |
| `generate_narration` | Synthétise **plusieurs segments TTS** (retry + nettoyage FFmpeg + normalisation LUFS) et peut les empiler bout à bout sur une piste audio (`addToTimeline`). |
| `audio_levels` | Mesure **RMS, pic et LUFS** d'un clip ou du mix complet, et renvoie l'écart `gainToTargetDb` vers une cible (lecture seule). |
| `export_video` | Profils plateforme, résolution custom (paires, 240–4320 px), `audioOnly`, trim `rangeStart`/`rangeEnd`, progression MCP `notifications/progress`. |
| `server_diagnostics` | Auto-diagnostic en lecture seule : version, nombre et noms des outils réellement enregistrés, outils attendus manquants, présence de FFmpeg. |
| `set_clip_text` | Modifie le contenu **et la typographie** d'un clip texte : `fontFamily`, `fontWeight` (`normal`/`bold`/`black`), `italic`, `textCase`, `align`, `lineHeight`, `letterSpacing`, `strokeWidth`/`strokeColor`, `shadow`/`shadowColor`, `gradient` (`from`/`to`/`angle`), `highlight`, `maxWidth`. |
| `list_fonts` | Liste les familles réellement disponibles sur la machine (`id`, `label`, `path`, `weight`) — lecture seule. |
| `set_clip_motion` | Applique un effet de mouvement à un clip : `kind` (`zoom-in`, `zoom-out`, `ken-burns`, `ken-burns-reverse`, `pan-left`, `pan-right`, `shake`, `pulse`, `rotate`, `slide-up`), `intensity` (0.2–3), `ease` (`linear`/`in`/`out`/`inout`). |
| `list_motion_presets` | Renvoie les presets de mouvement nommés — lecture seule. |

> **Limites connues** : les effets de mouvement s'appliquent aux clips visuels (vidéo/image), pas encore aux clips texte ; le dégradé de texte est rendu par sa teinte moyenne ; les retours à la ligne `\n` ne sont pas interprétés par drawtext (les lignes sont pré-découpées).

---

## Formats & ratios

Ratios de projet (`set_project_settings`) : `16:9`, `9:16`, `1:1`, `4:5`.

Exports vidéo : **MP4 (H.264 / AAC)** ou **WebM** ; audio seul : **M4A** ou **MP3** (selon profil / `format` / `audioOnly`).
Dimensions **paires** obligatoires pour `libx264` (validation stricte `240..4320`).

## Profils d'export plateforme

| Profil | Résolution | FPS | Débit vidéo | Débit audio | Durée max |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `tiktok` | 1080x1920 | 30 | 6000 kbps | 192 kbps | 10 min |
| `reels` | 1080x1920 | 30 | 6000 kbps | 192 kbps | 90 s |
| `shorts` | 1080x1920 | 30 | 8000 kbps | 192 kbps | 3 min |
| `youtube` | 1920x1080 | 30 | 10000 kbps | 192 kbps | — |
| `master` | 2160x3840 | 60 | 45000 kbps | 256 kbps | — |

Sorties en `yuv420p` avec `-movflags +faststart`. Les overrides `width` / `height` / `fps` recompilent les débits (`maxrate` = 1,25×, `bufsize` = 2×).

## Pipeline d'export

```mermaid
flowchart LR
  A["Timeline JSON"] --> B["Résolution profil<br/>+ overrides paires"]
  B --> C["filtre_complex FFmpeg<br/>vidéo + mix audio"]
  C --> D["loudnorm -16 LUFS<br/>+ aresample 48 kHz"]
  D --> E{"audioOnly ?"}
  E -- oui --> F["M4A / MP3 (selon profil)<br/>-movflags +faststart"]
  E -- non --> G["MP4 H.264 / WebM"]
  F --> H["workspace/exports"]
  G --> H
  H --> I["Progression<br/>notifications/progress + WS export_progress"]
```

File d'attente interne (`src/engine/queue.ts`) : **un seul export actif à la fois**, retry automatique (`maxAttempts = 2`), progression projetée 0 → 95 % puis 100 % après vérification, annulation via `AbortSignal`.

---

## Sous-titres

- **Whisper (STT)** : `auto_subtitle` pose les sous-titres synchronisés.
- **Import / export** : `import_subtitles` / `export_subtitles` (SRT / VTT, timestamps à la milliseconde).
- **Lisibilité** : découpe sur ponctuation puis espace (`splitCue` / `wrapText`) pour des cues courts et synchrones.

## Narration / TTS

- Moteur prioritaire : `CUTDOCK_TTS_URL` (Kokoro-FastAPI / Speaches), sinon `CUTDOCK_PIPER_BIN` + `CUTDOCK_PIPER_MODEL`.
- Synthèse **par lots** (concurrence par défaut `3`), retry par segment, ordre d'entrée préservé.
- Post-traitement FFmpeg en une passe : `highpass 85 Hz` → trim de silences → compression → `loudnorm I=-16:TP=-1.5:LRA=11`.
- `generate_voiceover` (voix unique) et `generate_narration` (multi-segments) partagent ce pipeline ; `audio_levels` vérifie la cible.

---

## Tests

```bash
npm run typecheck               # TypeScript strict, zéro erreur
npx tsx --test tests/*.test.ts  # unitaires + intégration FFmpeg
```

Suites : `subtitles`, `export-presets`, `narration-levels`, `phase3-audio`, `phase2-sourcing`, `store-and-ffmpeg`, `karaoke`.

La CI (`.github/workflows/ci.yml`) exécute typecheck → build → tests sur Node 20 et 22 avec FFmpeg installé.

---

## Licence

MIT — voir [LICENSE](LICENSE).
