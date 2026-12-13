/**
 * Karaoké — préparation d'un script de segments à enregistrer segment par segment.
 *
 * Flux produit :
 *   1. `buildKaraokeScript({ source })` dérive N segments {(start, end, text)} :
 *      - `reference` : découpe la voix off existante par silence (`energySegments`)
 *        et répartit le texte (ou des libellés "Phrase N") via `splitCue` ;
 *      - `text` : découpe un texte fourni en phrases et le cale proportionnellement
 *        sur `targetDurationSec` (au prorata des caractères).
 *   2. L'UI enregistre segment par segment, guide l'humain, puis le serveur cale
 *      chaque prise sur `segment.start` dans la timeline.
 *   3. `applyRecordedSegment` / `summary` suivent l'avancement et les dérives.
 *
 * Module 100 % déterministe : aucune dépendance FFmpeg directe (les mesures
 * passent par `energySegments`, injectable pour les tests).
 */
import { energySegments, type EnergySegment } from './levels.js';
import { splitCue, type SubtitleCue } from '../engine/subtitles.js';

/* ------------------------------------------------------------------ */
/* Types du contrat                                                     */
/* ------------------------------------------------------------------ */

export type KaraokeSegmentStatus = 'pending' | 'recording' | 'recorded';

export interface KaraokeSegment {
  /** Identifiant stable (`seg-1`, `seg-2`, …). */
  id: string;
  /** Début prévu en secondes. */
  start: number;
  /** Fin prévue en secondes. */
  end: number;
  /** Durée prévue = end - start (secondes). */
  duration: number;
  /** Texte à lire à l'écran (guide de lecture). */
  text: string;
  /** Sous-titre optionnel (peut contenir des retours ligne pour l'incrustation). */
  subtitle?: string;
  /** Position 0-based, stable, jamais réordonnée. */
  order: number;
  status: KaraokeSegmentStatus;
  /** Durée réellement enregistrée (secondes), connue après `applyRecordedSegment`. */
  recordedDurationSec?: number;
  /** Déplacement du clip ou dérive = recorded - planned (secondes). */
  driftSec?: number;
  /** Dérive relative > seuil signalée. */
  driftFlagged?: boolean;
  /** Id du clip audio créé dans la timeline pour ce segment. */
  clipId?: string;
}

export interface KaraokeScript {
  /** Identifiant du script (généré ou fourni). */
  id: string;
  /** Source ayant servi à construire le script. */
  source: KaraokeSource;
  segments: KaraokeSegment[];
  /** Durée totale couverte par le script (secondes). */
  totalDurationSec: number;
  /** Piste texte cible du guide visuel (si fournie). */
  subtitleTrackId?: string;
}

export type KaraokeSource =
  | { kind: 'reference'; clipId: string; text?: string }
  | { kind: 'text'; text: string; targetDurationSec: number };

export type KaraokeScriptSourceInput =
  | { kind: 'reference'; clipId: string; text?: string }
  | { kind: 'text'; text: string; targetDurationSec: number };

export interface KaraokeSummary {
  total: number;
  recorded: number;
  remaining: number;
  /** Somme absolue des dérives mesurées, en millisecondes. */
  driftMs: number;
  /** Pourcentage enregistré (0–100, arrondi à l'entier). */
  progressPct: number;
}

export interface BuildKaraokeScriptOptions {
  source: KaraokeScriptSourceInput;
  /** Texte optionnel (surcharge le texte de la piste de référence si absent). */
  text?: string;
  /** Identifiant explicite du script. */
  scriptId?: string;
  /** Longueur max d'une ligne d'affichage. */
  maxCharsPerLine?: number;
  /** Nombre max de lignes par segment. */
  maxLinesPerSegment?: number;
  /**
   * Injection de la mesure énergétique (tests). Par défaut :
   * `energySegments(filePath, { thresholdDb: -45, windowMs: 10 })`.
   */
  segmenter?: (clipId: string) => Promise<EnergySegment[]>;
}

/* ------------------------------------------------------------------ */
/* Constantes                                                           */
/* ------------------------------------------------------------------ */

/** Seuil de dérive relative au-delà duquel une prise est signalée. */
export const KARAOKE_DRIFT_THRESHOLD = 0.25;

/** Générateur d'id de script local (évite un import circulaire sur le schéma). */
function newScriptId(): string {
  return `ks-${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-4)}`;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function assertFinitePositive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} doit être un nombre fini > 0.`);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Découpe texte → phrases                                              */
/* ------------------------------------------------------------------ */

/**
 * Découpe un texte en phrases :
 * 1. ponctuation forte (`.;!?…`) puis,
 * 2. pour les segments trop longs, ponctuation faible (`,` `;` `:` `—`).
 * Les libellés vides / blancs sont éliminés et le texte est normalisé
 * (espaces multiples fusionnés, lignes jointes).
 */
export function splitSentences(rawText: string, maxSegmentChars = 120): string[] {
  const text = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();
  if (!text) return [];

  const strong = text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const limit = Math.max(20, Math.floor(maxSegmentChars));
  const out: string[] = [];
  for (const sentence of strong) {
    if (sentence.length <= limit) {
      out.push(sentence);
      continue;
    }
    // Découpe secondaire sur ponctuation faible, puis repli sur les espaces.
    const weak = sentence
      .split(/(?<=[,;:—–])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let acc = '';
    for (const part of weak) {
      const candidate = acc ? `${acc} ${part}` : part;
      if (candidate.length <= limit) {
        acc = candidate;
      } else {
        if (acc) out.push(acc);
        acc = part;
      }
    }
    if (acc) out.push(acc);
  }
  return out.filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Build — source 'text' (prorata caractères)                          */
/* ------------------------------------------------------------------ */

interface WeightedLine {
  text: string;
  weight: number;
}

function toWeightedLines(chunks: string[]): WeightedLine[] {
  return chunks.map((text) => ({ text, weight: Math.max(1, text.length) }));
}

/**
 * Répartit proportionnellement au nombre de caractères une durée totale
 * sur une liste de lignes. La dernière ligne absorbe l'arrondi pour que
 * `end` de la dernière = `totalDurationSec` (chronologie continue sans trou).
 */
function scheduleProportional(
  lines: WeightedLine[],
  totalDurationSec: number,
  originStart = 0,
): { text: string; start: number; end: number }[] {
  const totalWeight = lines.reduce((sum, l) => sum + l.weight, 0) || 1;
  const out: { text: string; start: number; end: number }[] = [];
  let cursor = originStart;
  lines.forEach((line, idx) => {
    const isLast = idx === lines.length - 1;
    const end = isLast
      ? round3(originStart + totalDurationSec)
      : round3(cursor + (totalDurationSec * line.weight) / totalWeight);
    out.push({ text: line.text, start: round3(cursor), end });
    cursor = end;
  });
  return out;
}

function buildFromText(
  text: string,
  targetDurationSec: number,
  maxCharsPerLine: number,
): KaraokeScript['segments'] {
  assertFinitePositive(targetDurationSec, 'targetDurationSec');
  const chunks = splitSentences(text, Math.max(40, maxCharsPerLine * 2));
  if (!chunks.length) {
    throw new Error('Le texte source est vide : impossible de construire un script karaoké.');
  }
  const scheduled = scheduleProportional(toWeightedLines(chunks), targetDurationSec);
  return scheduled.map((seg, order) => ({
    id: `seg-${order + 1}`,
    start: seg.start,
    end: seg.end,
    duration: round3(seg.end - seg.start),
    text: seg.text,
    order,
    status: 'pending',
  }));
}

/* ------------------------------------------------------------------ */
/* Build — source 'reference' (voix off découpée par silence)          */
/* ------------------------------------------------------------------ */

async function defaultSegmenter(clipId: string): Promise<EnergySegment[]> {
  // `clipId` peut être un chemin absolu vers le fichier source de la voix off.
  return energySegments(clipId, { windowMs: 10, thresholdDb: -45 });
}

function referenceTextChunks(
  rawText: string | undefined,
  count: number,
  maxCharsPerLine: number,
): string[] {
  const text = (rawText ?? '').trim();
  if (text) {
    const words = text.split(/\s+/).filter(Boolean);
    // Wrap approximatif : borne supérieure pour équilibrer entre les segments.
    const perSegment = Math.max(1, Math.ceil(words.length / Math.max(1, count)));
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += perSegment) {
      chunks.push(words.slice(i, i + perSegment).join(' '));
    }
    return chunks;
  }
  return Array.from({ length: count }, (_, i) => `Phrase ${i + 1}`);
}

async function buildFromReference(
  clipId: string,
  rawText: string | undefined,
  maxCharsPerLine: number,
  maxLinesPerSegment: number,
  segmenter: (clipId: string) => Promise<EnergySegment[]>,
): Promise<{ segments: KaraokeScript['segments']; totalDurationSec: number }> {
  if (!clipId || !clipId.trim()) {
    throw new Error('clipId est requis pour une source de type "reference".');
  }

  const measured = await segmenter(clipId);
  const spans = (measured ?? [])
    .filter(
      (s) =>
        Number.isFinite(s.start) &&
        Number.isFinite(s.end) &&
        s.end > s.start &&
        s.start >= 0,
    )
    .map((s) => ({ start: s.start, end: s.end }))
    .sort((a, b) => a.start - b.start);

  if (!spans.length) {
    throw new Error(
      'Aucun segment de parole détecté dans la piste de référence (silence total ou audio illisible).',
    );
  }

  const chunks = referenceTextChunks(rawText, spans.length, maxCharsPerLine);
  const segments: KaraokeSegment[] = [];

  spans.forEach((span, order) => {
    const sourceChunk = chunks[Math.min(order, chunks.length - 1)] ?? `Phrase ${order + 1}`;
    const cue: SubtitleCue = { start: span.start, end: span.end, text: sourceChunk };
    const pieces = splitCue(cue, Math.max(8, maxCharsPerLine), Math.max(1, maxLinesPerSegment));
    const usable = pieces.length ? pieces : [cue];
    usable.forEach((piece) => {
      segments.push({
        id: `seg-${segments.length + 1}`,
        start: round3(piece.start),
        end: round3(piece.end),
        duration: round3(Math.max(0, piece.end - piece.start)),
        text: piece.text.replace(/\n/g, ' '),
        subtitle: piece.text,
        order: segments.length,
        status: 'pending',
      });
    });
  });

  const totalDurationSec = round3(segments.reduce((max, s) => Math.max(max, s.end), 0));
  return { segments, totalDurationSec };
}

/* ------------------------------------------------------------------ */
/* API publique                                                         */
/* ------------------------------------------------------------------ */

/**
 * Construit un script karaoké déterministe à partir d'une source.
 * @throws si la source est invalide, le texte vide ou la mesure impossible.
 */
export async function buildKaraokeScript(
  options: BuildKaraokeScriptOptions,
): Promise<KaraokeScript> {
  if (!options || typeof options !== 'object' || !options.source) {
    throw new Error('options.source est requis pour construire un script karaoké.');
  }
  const { source } = options;
  const maxCharsPerLine = Math.max(8, Math.floor(options.maxCharsPerLine ?? 42));
  const maxLinesPerSegment = Math.max(1, Math.floor(options.maxLinesPerSegment ?? 2));
  const scriptId = options.scriptId?.trim() || newScriptId();

  if (source.kind === 'text') {
    if (typeof source.text !== 'string') {
      throw new Error('source.text doit être une chaîne de caractères.');
    }
    const segments = buildFromText(source.text, source.targetDurationSec, maxCharsPerLine);
    return {
      id: scriptId,
      source,
      segments,
      totalDurationSec: round3(segments[segments.length - 1].end),
    };
  }

  if (source.kind === 'reference') {
    const { segments, totalDurationSec } = await buildFromReference(
      source.clipId,
      options.text ?? source.text,
      maxCharsPerLine,
      maxLinesPerSegment,
      options.segmenter ?? defaultSegmenter,
    );
    return { id: scriptId, source, segments, totalDurationSec };
  }

  throw new Error(
    `Source karaoké non supportée : ${(source as { kind?: unknown }).kind}. Attendu "reference" ou "text".`,
  );
}

/**
 * Enregistre la durée réellement capturée pour un segment.
 *
 * - Met à jour `status` → `'recorded'` et mémorise la durée.
 * - Calcule la dérive = recorded - planned (en secondes) sans réordonner.
 * - `driftFlagged` = |dérive relative| > `KARAOKE_DRIFT_THRESHOLD`.
 *
 * Immuable : renvoie une copie ; le script d'origine n'est pas muté.
 */
export function applyRecordedSegment(
  script: KaraokeScript,
  segmentId: string,
  recordedDurationSec: number,
): KaraokeScript {
  if (!script || !Array.isArray(script.segments)) {
    throw new Error('script invalide.');
  }
  if (typeof segmentId !== 'string' || !segmentId.trim()) {
    throw new Error('segmentId est requis.');
  }
  assertFinitePositive(recordedDurationSec, 'recordedDurationSec');

  const index = script.segments.findIndex((s) => s.id === segmentId);
  if (index < 0) {
    throw new Error(`Segment introuvable : ${segmentId}`);
  }
  const planned = script.segments[index];
  const driftSec = round3(recordedDurationSec - planned.duration);
  const relative = planned.duration > 0 ? Math.abs(driftSec) / planned.duration : Infinity;
  const updated: KaraokeSegment = {
    ...planned,
    status: 'recorded',
    recordedDurationSec: round3(recordedDurationSec),
    driftSec,
    driftFlagged: relative > KARAOKE_DRIFT_THRESHOLD,
  };

  return {
    ...script,
    segments: script.segments.map((s, i) => (i === index ? updated : s)),
  };
}

/** Marque un segment comme en cours d'enregistrement (immuable, best effort). */
export function markSegmentRecording(script: KaraokeScript, segmentId: string): KaraokeScript {
  const index = script.segments.findIndex((s) => s.id === segmentId);
  if (index < 0) throw new Error(`Segment introuvable : ${segmentId}`);
  return {
    ...script,
    segments: script.segments.map((s, i) =>
      i === index && s.status !== 'recorded' ? { ...s, status: 'recording' } : s,
    ),
  };
}

/**
 * Synthèse d'avancement.
 * - `driftMs` : somme des |dérive| observées (0 tant qu'aucun segment enregistré).
 * - `progressPct` : enregistrés / total (0 si script vide).
 */
export function summary(script: KaraokeScript): KaraokeSummary {
  const segments = script?.segments ?? [];
  const total = segments.length;
  const recordedSegments = segments.filter((s) => s.status === 'recorded');
  const recorded = recordedSegments.length;
  const driftMs = Math.round(
    recordedSegments.reduce((acc, s) => acc + Math.abs(s.driftSec ?? 0), 0) * 1000,
  );
  const progressPct = total === 0 ? 0 : Math.round((recorded / total) * 100);
  return {
    total,
    recorded,
    remaining: total - recorded,
    driftMs,
    progressPct,
  };
}
