/**
 * File d'attente séquentielle d'exports (Phase 3 — build MVP).
 *
 * - Un seul export actif à la fois : la concurrence ffmpeg sature vite le CPU.
 * - Chaque job est rejouable une fois (`maxAttempts = 2`) en cas d'échec.
 * - `onProgress` projette la progression ffmpeg (0..1) sur 0..0.95, la
 *   dernière fraction étant réservée à la vérification de la sortie.
 * - Annulation : AbortSignal transmis à `exportProject` (+ job en attente).
 */
import path from 'node:path';
import { ExportOptions, exportProject } from './ffmpeg.js';

export type ExportJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface ExportJob {
  id: string;
  /** Nom de fichier (relatif) ou chemin utilisé pour l'export. */
  label: string;
  outputPath: string;
  status: ExportJobStatus;
  /** Progression 0..1 — 1 uniquement en cas de succès. */
  progress: number;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  sizeBytes: number | null;
  duration: number | null;
}

export interface EnqueueExportInput {
  /** Chemin de sortie complet. */
  outputPath: string;
  /**
   * Exécute l'export. Par défaut `exportProject` ; injectable pour les tests.
   * `signal` doit être respecté pour rendre l'annulation effective.
   */
  run?: (options: ExportOptions) => Promise<{ outputPath: string; duration: number; sizeBytes: number }>;
  /** Options transmises à `exportProject` (project, fps, profile, range…). */
  options: Omit<ExportOptions, 'outputPath' | 'onProgress' | 'signal'>;
  maxAttempts?: number;
  /** Notification à chaque changement de statut / progression. */
  onUpdate?: (job: ExportJob) => void;
  /** Consultation dynamique de la progression (ex. UI poussée par WebSocket). */
  onProgress?: (progress: number, job: ExportJob) => void;
}

interface InternalJob {
  snapshot: ExportJob;
  input: EnqueueExportInput;
  controller: AbortController;
  cancelRequested: boolean;
}

const MAX_ATTEMPTS_DEFAULT = 2; // 1 tentative + 1 retry
const PROGRESS_CEILING = 0.95;

const jobs = new Map<string, InternalJob>();
const pending: string[] = [];

let runningId: string | null = null;
let pumping = false;
let seq = 0;

function nextId(): string {
  seq += 1;
  const stamp = Date.now().toString(36);
  return `exp_${stamp}_${seq.toString(36)}`;
}

function cloneJob(job: ExportJob): ExportJob {
  return { ...job };
}

function emit(job: InternalJob): void {
  const snapshot = cloneJob(job.snapshot);
  try {
    job.input.onUpdate?.(snapshot);
  } catch {
    // Un callback UI défaillant ne doit jamais casser la file.
  }
}

function setStatus(job: InternalJob, status: ExportJobStatus): void {
  job.snapshot.status = status;
  emit(job);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isCanceled(job: InternalJob): boolean {
  return job.cancelRequested || job.snapshot.status === 'canceled';
}

async function runJob(job: InternalJob): Promise<void> {
  const run = job.input.run ?? exportProject;
  const signal = job.controller.signal;

  job.snapshot.startedAt = Date.now();
  job.snapshot.attempts += 1;
  job.snapshot.status = 'running';
  job.snapshot.progress = 0;
  job.snapshot.error = null;
  emit(job);

  try {
    const result = await run({
      ...job.input.options,
      outputPath: job.input.outputPath,
      signal,
      onProgress: (progress) => {
        if (isCanceled(job)) return;
        const clamped = Math.max(0, Math.min(1, progress));
        job.snapshot.progress = Math.min(PROGRESS_CEILING, clamped * PROGRESS_CEILING);
        try {
          job.input.onProgress?.(job.snapshot.progress, cloneJob(job.snapshot));
        } catch {
          /* ignore */
        }
        emit(job);
      },
    });

    if (isCanceled(job)) {
      job.snapshot.status = 'canceled';
      job.snapshot.progress = 0;
    } else {
      job.snapshot.status = 'succeeded';
      job.snapshot.progress = 1;
      job.snapshot.sizeBytes = result.sizeBytes;
      job.snapshot.duration = result.duration;
    }
  } catch (err) {
    if (isCanceled(job)) {
      job.snapshot.status = 'canceled';
      job.snapshot.progress = 0;
    } else if (job.snapshot.attempts < job.snapshot.maxAttempts) {
      // Reprise : on repasse le job en file pour une unique nouvelle tentative.
      job.snapshot.status = 'queued';
      job.snapshot.progress = 0;
      job.snapshot.error = describeError(err);
      pending.unshift(job.snapshot.id);
    } else {
      job.snapshot.status = 'failed';
      job.snapshot.error = describeError(err);
    }
  } finally {
    job.snapshot.finishedAt = job.snapshot.status === 'queued' ? null : Date.now();
    emit(job);
  }
}

async function pump(): Promise<void> {
  if (pumping || runningId) return;
  pumping = true;
  try {
    while (!runningId && pending.length > 0) {
      const id = pending.shift()!;
      const job = jobs.get(id);
      if (!job || job.snapshot.status !== 'queued') continue;
      runningId = id;
      try {
        await runJob(job);
      } finally {
        runningId = null;
      }
    }
  } finally {
    pumping = false;
  }
}

/** Ajoute un export à la file ; démarre la consommation s'il n'y a rien en cours. */
export function enqueueExport(input: EnqueueExportInput): ExportJob {
  if (!input.outputPath || !input.outputPath.trim()) {
    throw new Error('outputPath est requis pour mettre un export en file.');
  }
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? MAX_ATTEMPTS_DEFAULT));
  const now = Date.now();
  const id = nextId();
  const internal: InternalJob = {
    snapshot: {
      id,
      label: path.basename(input.outputPath),
      outputPath: input.outputPath,
      status: 'queued',
      progress: 0,
      attempts: 0,
      maxAttempts,
      error: null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      sizeBytes: null,
      duration: null,
    },
    input,
    controller: new AbortController(),
    cancelRequested: false,
  };
  jobs.set(id, internal);
  pending.push(id);
  emit(internal);
  void pump();
  return cloneJob(internal.snapshot);
}

/** Liste de tous les jobs (copies), triés par ordre de création. */
export function getJobs(): ExportJob[] {
  return [...jobs.values()]
    .map((j) => cloneJob(j.snapshot))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function getJob(id: string): ExportJob | undefined {
  const job = jobs.get(id);
  return job ? cloneJob(job.snapshot) : undefined;
}

/**
 * Annule un job en attente ou en cours.
 * @returns `true` si le job existait et a été annulé, `false` sinon.
 */
export function cancelJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.snapshot.status === 'succeeded' || job.snapshot.status === 'failed' || job.snapshot.status === 'canceled') {
    return false;
  }

  job.cancelRequested = true;

  if (job.snapshot.status === 'queued') {
    const idx = pending.indexOf(id);
    if (idx >= 0) pending.splice(idx, 1);
    job.snapshot.status = 'canceled';
    job.snapshot.progress = 0;
    job.snapshot.finishedAt = Date.now();
    emit(job);
    return true;
  }

  job.controller.abort();
  return true;
}

/** Termine la file en cours (utile en fin de process MCP). */
export function cancelAllJobs(): number {
  let count = 0;
  for (const id of [...jobs.keys()]) {
    if (cancelJob(id)) count += 1;
  }
  return count;
}

/** Vide l'historique des jobs terminés (libère la mémoire). */
export function clearFinishedJobs(): number {
  let removed = 0;
  for (const [id, job] of jobs) {
    const s = job.snapshot.status;
    if (s === 'succeeded' || s === 'failed' || s === 'canceled') {
      jobs.delete(id);
      removed += 1;
    }
  }
  return removed;
}

/** Attend l'assèchement complet de la file (tests / CLI). */
export async function drainExportQueue(): Promise<void> {
  while (pumping || runningId || pending.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
