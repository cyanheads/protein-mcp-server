/**
 * @fileoverview RCSB Structural Comparison (alignment) service — wraps the hosted
 * async pairwise alignment API (`/api/v1/structures/submit` → `/results?uuid=`).
 * Native mode is `pairwise`; multi-structure comparison fans these out. Submit
 * returns a bare UUID; the results poll returns 404 until the job is computed.
 * Backs `protein_compare_structures`. No in-process alignment — edge-deployable.
 * @module services/alignment/alignment-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import { type PollStep, withAsyncPoll } from '../shared/async.js';
import { budgetExhaustion } from '../shared/call-budget.js';
import { fetchResponse, fetchText, parseJson } from '../shared/http.js';

/** Alignment method name accepted by the RCSB Structural Comparison API. */
export type AlignmentMethod = 'tm-align' | 'fatcat-rigid' | 'fatcat-flexible';

/** One structure (+ optional chain) in a comparison. */
export interface CompareStructure {
  asymId?: string;
  entryId: string;
}

/** Scores for one aligned pair. */
export interface PairScores {
  alignedResidues?: number;
  /**
   * Alignment coverage as a 0–100 percentage of each structure's *own* modeled
   * length, ordered `[a, b]` to match the submitted structures.
   */
  coverage?: [number, number];
  /** Modeled residue count per structure, ordered `[a, b]` as submitted. */
  modeledResidues?: [number, number];
  rmsd?: number;
  sequenceIdentity?: number;
  /** Sequence similarity as the upstream 0–1 fraction, when supplied. */
  sequenceSimilarity?: number;
  /** Raw method-specific alignment score, when supplied. */
  similarityScore?: number;
  tmScore?: number;
}

/**
 * What the alignment job itself records, echoed back by the results poll: the
 * pair in the order it was submitted and the method it ran. Every per-structure
 * value in {@link PairScores} — and the TM-score, normalized by the first
 * structure's length — is oriented to `structures`, which can differ from the
 * order of a later call resuming the job. Each field is absent when the payload
 * doesn't carry it in the expected shape.
 */
export interface AlignmentJob {
  method?: string;
  structures?: [CompareStructure, CompareStructure];
}

/**
 * Outcome of one pairwise alignment. A failed pair carries `uuid` when its job
 * was submitted, so the job can still be resumed.
 */
export type PairOutcome =
  | ({ status: 'complete'; uuid: string } & PolledResult)
  | { status: 'computing'; uuid: string }
  | { status: 'failed'; error: string; uuid?: string };

/** Only the opt-in consumer parses blocks, once it knows which job axes it can label. */
interface PolledResult {
  job?: AlignmentJob;
  rawAlignment?: unknown;
  scores: PairScores;
}

export class AlignmentService {
  private readonly submitUrl: string;
  private readonly resultsUrl: string;

  constructor(_config: AppConfig, _storage: StorageService, serverConfig: ServerConfig) {
    this.submitUrl = `${serverConfig.rcsbAlignmentBaseUrl}/api/v1/structures/submit`;
    this.resultsUrl = `${serverConfig.rcsbAlignmentBaseUrl}/api/v1/structures/results`;
  }

  /** Submit a pairwise alignment job; returns the job UUID. */
  async submit(
    a: CompareStructure,
    b: CompareStructure,
    method: AlignmentMethod,
    ctx: Context,
  ): Promise<string> {
    const query = {
      context: {
        mode: 'pairwise',
        // The API's method schema is additionalProperties:false with only `name`
        // for tm-align — sending an (even empty) `parameters` object fails
        // validation. Methods that accept parameters all default sensibly.
        method: { name: method },
        structures: [toQueryStructure(a), toQueryStructure(b)],
      },
    };
    const url = `${this.submitUrl}?query=${encodeURIComponent(JSON.stringify(query))}`;
    const text = await fetchText(url, ctx, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      operation: 'AlignmentService.submit',
      label: 'RCSB Alignment API',
      baseDelayMs: 500,
      isTransient: submitIsRetryable,
    });
    return text.trim().replace(/^"|"$/g, '');
  }

  /**
   * Run one pairwise alignment end-to-end: submit, then bounded-poll the result.
   * A submit or poll failure degrades to `{ status: 'failed' }` so one bad pair
   * doesn't sink the whole comparison. When the call budget stops the submit
   * before a UUID comes back, the pair fails with no job to resume. Throws only a
   * caller's cancellation.
   */
  async comparePair(
    a: CompareStructure,
    b: CompareStructure,
    method: AlignmentMethod,
    timeoutMs: number,
    ctx: Context,
  ): Promise<PairOutcome> {
    let uuid: string;
    try {
      uuid = await this.submit(a, b, method, ctx);
    } catch (err) {
      const exhausted = budgetExhaustion(ctx);
      if (exhausted) {
        return {
          status: 'failed',
          error: `${exhausted.message} The alignment service returned no job UUID for this pair, so there is no job to resume: re-call without a resume entry for it to submit a new alignment.`,
        };
      }
      if (ctx.signal.aborted) throw err;
      return { status: 'failed', error: errorText(err) };
    }
    return this.resumePair(uuid, timeoutMs, ctx);
  }

  /**
   * Resume an existing job: bounded-poll a UUID returned by a prior `comparePair`
   * without resubmitting. A `404` — which the RCSB API returns identically for an
   * expired UUID and a job still computing — degrades to `{ status: 'computing' }`
   * on timeout rather than a false `failed`, so a legitimately in-flight job is
   * never mistaken for a dead one. When the call budget stops the poll — mid
   * request, retry backoff, or sleep — the job is still `computing`; any other
   * poll failure is `failed` with the UUID kept, since the job exists upstream.
   * Throws only a caller's cancellation.
   */
  async resumePair(uuid: string, timeoutMs: number, ctx: Context): Promise<PairOutcome> {
    try {
      const outcome = await withAsyncPoll<PolledResult>({
        step: () => this.pollResult(uuid, ctx),
        timeoutMs,
        ctx,
        intervalMs: 1500,
        maxIntervalMs: 2500,
      });
      return outcome.status === 'complete'
        ? { status: 'complete', uuid, ...outcome.value }
        : { status: 'computing', uuid };
    } catch (err) {
      if (budgetExhaustion(ctx)) return { status: 'computing', uuid };
      if (ctx.signal.aborted) throw err;
      return { status: 'failed', uuid, error: errorText(err) };
    }
  }

  /** Single poll of a job's results. 404 = still computing; a result body = ready. */
  private async pollResult(uuid: string, ctx: Context): Promise<PollStep<PolledResult>> {
    const res = await fetchResponse(`${this.resultsUrl}?uuid=${encodeURIComponent(uuid)}`, ctx, {
      operation: 'AlignmentService.pollResult',
      timeoutMs: 15_000,
      baseDelayMs: 400,
    });
    if (res.status === 404) return { ready: false };
    if (!res.ok) throw new Error(`RCSB Alignment results returned HTTP ${res.status}`);
    const raw = parseJson<RawAlignmentResponse>(await res.text(), 'RCSB Alignment API');
    const first = raw.results?.[0];
    if (!first) return { ready: false };
    const job = parseJob(raw.meta?.alignment_method, first.structures);
    return {
      ready: true,
      value: {
        scores: normalizeScores(first),
        ...(job ? { job } : {}),
        ...(first.structure_alignment !== undefined
          ? { rawAlignment: first.structure_alignment }
          : {}),
      },
    };
  }
}

/**
 * Retry a submit only when the alignment service cannot have queued the job: a
 * 429 or 503 refusal, or a connection that failed before a response. A submit
 * that timed out or drew any other status may already hold a job upstream, so
 * it is never sent again — a second attempt would queue a duplicate.
 */
function submitIsRetryable(error: unknown): boolean {
  if (!(error instanceof McpError) || !defaultIsTransient(error)) return false;
  const data = error.data as { errorSource?: unknown; status?: unknown } | undefined;
  return (
    error.code === JsonRpcErrorCode.RateLimited ||
    data?.status === 503 ||
    data?.errorSource === 'FetchNetworkErrorWrapper'
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toQueryStructure(s: CompareStructure): Record<string, unknown> {
  return {
    entry_id: s.entryId.toUpperCase(),
    ...(s.asymId ? { selection: { asym_id: s.asymId } } : {}),
  };
}

/**
 * Extract TM-score / RMSD / aligned-residue count and the per-structure
 * modeled-length and coverage tuples from a result row. The summary carries a
 * heterogeneous `scores` array (`{ type, value }`); match by type name so a field
 * rename upstream degrades a single metric rather than the whole row.
 */
function normalizeScores(result: RawAlignmentResult): PairScores {
  const summary = result.summary ?? {};
  const scores = summary.scores ?? [];
  const byType = (re: RegExp): number | undefined =>
    scores.find((s) => s.type && re.test(s.type))?.value;
  const out: PairScores = {};
  const tm = byType(/tm[\s_-]?score/i);
  const rmsd = byType(/rmsd/i);
  const seqId = byType(/seq.*id|identity/i);
  const similarity = scores.find((s) => s.type === 'similarity-score')?.value;
  const sequenceSimilarity = scores.find((s) => s.type === 'sequence-similarity')?.value;
  const aligned =
    summary.n_aln_residue_pairs ??
    summary.aligned_residues ??
    summary.n_aligned_residues ??
    byType(/aligned/i);
  const modeled = numberPair(summary.n_modeled_residues);
  const coverage = numberPair(summary.aln_coverage);
  if (typeof tm === 'number') out.tmScore = tm;
  if (typeof rmsd === 'number') out.rmsd = rmsd;
  if (typeof seqId === 'number') out.sequenceIdentity = seqId;
  if (typeof similarity === 'number') out.similarityScore = similarity;
  if (typeof sequenceSimilarity === 'number') out.sequenceSimilarity = sequenceSimilarity;
  if (typeof aligned === 'number') out.alignedResidues = aligned;
  if (modeled) out.modeledResidues = modeled;
  if (coverage) out.coverage = coverage;
  return out;
}

/**
 * Accept a summary field only as exactly two numbers — one per submitted
 * structure. Anything else is upstream drift and degrades to an absent field.
 */
function numberPair(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return;
  const [a, b] = value;
  if (typeof a !== 'number' || typeof b !== 'number') return;
  return [a, b];
}

/**
 * Read the job record from a completed poll. The method is kept only as a
 * string; the pair only as exactly two structures, each with a string
 * `entry_id` — anything else is upstream drift and drops that field alone.
 */
function parseJob(method: unknown, structures: unknown): AlignmentJob | undefined {
  const job: AlignmentJob = {};
  if (typeof method === 'string') job.method = method;
  if (Array.isArray(structures) && structures.length === 2) {
    const [a, b] = structures.map(parseStructure);
    if (a && b) job.structures = [a, b];
  }
  return job.method || job.structures ? job : undefined;
}

function parseStructure(value: unknown): CompareStructure | undefined {
  const raw = value as RawQueryStructure | null;
  if (typeof raw?.entry_id !== 'string') return;
  const asymId = raw.selection?.asym_id;
  return { entryId: raw.entry_id, ...(typeof asymId === 'string' ? { asymId } : {}) };
}

interface RawAlignmentResponse {
  info?: { status?: string };
  /** Echo of the submitted job: `alignment_method` is the method it ran. */
  meta?: { alignment_method?: unknown };
  results?: RawAlignmentResult[];
}

/** One structure as submitted, echoed back on the result row. */
interface RawQueryStructure {
  entry_id?: unknown;
  selection?: { asym_id?: unknown };
}

interface RawAlignmentResult {
  structure_alignment?: unknown;
  /** The submitted pair, in submitted order. */
  structures?: unknown;
  summary?: {
    scores?: Array<{ type?: string; value?: number }>;
    n_aln_residue_pairs?: number;
    aligned_residues?: number;
    n_aligned_residues?: number;
    /** Modeled residue count per structure, in submitted order. */
    n_modeled_residues?: unknown;
    /** Alignment coverage (0–100%) per structure, in submitted order. */
    aln_coverage?: unknown;
  };
}

let _service: AlignmentService | undefined;

export function initAlignmentService(
  config: AppConfig,
  storage: StorageService,
  serverConfig: ServerConfig,
): void {
  _service = new AlignmentService(config, storage, serverConfig);
}

export function getAlignmentService(): AlignmentService {
  if (!_service)
    throw new Error('AlignmentService not initialized — call initAlignmentService() in setup()');
  return _service;
}
