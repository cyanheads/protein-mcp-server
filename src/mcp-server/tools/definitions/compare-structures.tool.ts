/**
 * @fileoverview protein_compare_structures — structural alignment of two or more
 * structures, up to the configured cap, via the RCSB Structural Comparison
 * service. Aligns each structure to a reference (default the first) or computes
 * the full all-pairs matrix, fanning out pairwise async jobs with a concurrency
 * cap and per-pair partial success. Repeats are dropped before the cap, and the
 * cap's remainder is returned as `ignored` in the input's own shape.
 * @module mcp-server/tools/definitions/compare-structures.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import type {
  AlignmentJob,
  AlignmentMethod,
  CompareStructure,
  PairOutcome,
} from '@/services/alignment/alignment-service.js';
import { getAlignmentService } from '@/services/alignment/alignment-service.js';
import { mapWithConcurrency } from '@/services/shared/async.js';
import { budgetExhaustion, withCallBudget } from '@/services/shared/call-budget.js';

const inputSchema = z.object({
  include_alignment: z
    .boolean()
    .default(false)
    .describe(
      'Include aligned residue runs and superposition matrices for each completed pair when available. Set this again on resume to receive the blocks.',
    ),
  structures: z
    .array(
      z
        .object({
          pdb_id: z.string().min(1).describe('PDB entry ID.'),
          chain: z
            .string()
            .optional()
            .describe(
              `mmCIF label_asym_id restricting the alignment to a single chain. Read it from polymerEntities[].labelAsymIds on the pdb://{entry_id} resource, or on protein_get_structure (source experimental), which lists an entity's first 100 chains unless all_chains is set. Author chain IDs are a different namespace — polymerEntities[].authAsymIds, what protein_get_annotations.chain takes — and are not interchangeable with this one. Case-sensitive.`,
            ),
        })
        .describe('A structure to align, by PDB entry ID with optional chain.'),
    )
    .min(2)
    .max(25)
    .describe(
      'The structures to compare, up to the configured batch cap; structures past it are returned in ignored and not compared. A structure repeated here is compared once.',
    ),
  reference: z
    .enum(['first', 'all_pairs'])
    .default('first')
    .describe('Align all to the first structure, or compute the full pairwise matrix.'),
  method: z
    .enum(['tm-align', 'fatcat-rigid', 'fatcat-flexible'])
    .default('tm-align')
    .describe('Alignment algorithm: tm-align, fatcat-rigid, or fatcat-flexible.'),
  timeout_s: z
    .number()
    .int()
    .min(5)
    .max(120)
    .optional()
    .describe(
      'Poll budget per pair in seconds before returning "computing". Defaults to the server setting. The whole call stops at 50 s, so that budget ends polling first once timeout_s nears 50 or there are more pairs than the server aligns at once (PROTEIN_FANOUT_CONCURRENCY): a pair it stops after submission returns "computing" with its uuid, and one it reaches before submission returns "failed".',
    ),
  resume: z
    .array(
      z
        .object({
          a: z
            .string()
            .min(1)
            .describe(
              'First structure label (entry or entry.chain) of a pair from a prior response.',
            ),
          b: z
            .string()
            .min(1)
            .describe(
              'Second structure label (entry or entry.chain) of a pair from a prior response.',
            ),
          uuid: z
            .string()
            .min(1)
            .describe('Alignment job UUID returned for that pair by a prior call.'),
        })
        .describe('A prior pair to resume by UUID instead of resubmitting.'),
    )
    .optional()
    .describe(
      "Resume tickets from a prior call: for each pair whose labels match an entry here, poll the existing UUID instead of submitting a new alignment job. Copy a, b, and uuid verbatim from a prior response's pairs[]; keep structures, reference, and method unchanged. The order of structures may change — a resumed pair keeps the orientation its job was submitted in.",
    ),
});

const region = z
  .object({
    asym_id: z.string().min(1).describe('Label chain ID (label_asym_id).'),
    beg_seq_id: z
      .int()
      .positive()
      .describe('First residue in the run, in 1-based label sequence numbering.'),
    beg_index: z
      .int()
      .nonnegative()
      .describe('Zero-based start index reported by RCSB for this run.'),
    length: z.int().positive().describe('Number of residues in the run.'),
  })
  .describe('One contiguous run of aligned residues.');

const alignmentBlocks = z
  .array(
    z
      .object({
        regions: z
          .array(z.array(region).min(1).describe('Runs for one structure in this block.'))
          .length(2)
          .describe('Residue runs in [a, b] order. Each side can have a different number of runs.'),
        transformations: z
          .array(z.array(z.number()).length(16).describe('One structure’s superposition matrix.'))
          .length(2)
          .describe('Superposition matrices in [a, b] order, each a flat column-major 4×4 matrix.'),
      })
      .describe('A separately superposed part of the pair.'),
  )
  .min(1);

const outputSchema = z.object({
  method: z.string().describe('Alignment method used.'),
  reference: z.enum(['first', 'all_pairs']).describe('Comparison mode used.'),
  pairs: z
    .array(
      z
        .object({
          a: z
            .string()
            .describe(
              "First structure of the pair (entry[.chain]), as the alignment job was submitted — for a resumed pair that can differ from this call's structures[] order.",
            ),
          b: z.string().describe('Second structure of the pair (entry[.chain]).'),
          status: z.enum(['complete', 'computing', 'failed']).describe('Outcome for this pair.'),
          alignment: alignmentBlocks
            .optional()
            .describe(
              'Ordered RCSB alignment blocks when include_alignment is true. Omitted for incomplete or malformed data and on resume without a verifiable pair.',
            ),
          tmScore: z
            .number()
            .optional()
            .describe(
              "TM-score (0–1; higher is more similar). Length-normalized by structure a's modeled length, so the same pair aligned b-first can score very differently (0.17 vs 0.40 for a 141- vs a 46-residue chain). It can also be sensitive to terminal length differences between the two structures — a one-residue overhang can flip the greedy superposition into a worse local optimum, dropping the score sharply. Cross-check rmsd and alignedResidues to spot such cases.",
            ),
          rmsd: z.number().optional().describe('RMSD in Å over aligned residues.'),
          similarityScore: z
            .number()
            .optional()
            .describe(
              'Raw method-specific alignment score when supplied by RCSB; not normalized across methods.',
            ),
          sequenceSimilarity: z
            .number()
            .optional()
            .describe('Sequence similarity as the upstream 0–1 fraction, when supplied.'),
          alignedResidues: z.number().optional().describe('Number of aligned residue pairs.'),
          modeledResidues: z
            .array(z.number())
            .length(2)
            .optional()
            .describe(
              'Modeled residue count per structure, ordered [a, b] to match this pair. A large gap between the two is the terminal-length asymmetry that can depress tmScore.',
            ),
          coverage: z
            .array(z.number())
            .length(2)
            .optional()
            .describe(
              "Alignment coverage per structure as a 0–100 percentage of that structure's own modeled-residue count — not of the full sequence and not of the shorter structure — ordered [a, b] to match this pair. Read alongside modeledResidues: equal aligned counts give the shorter structure the higher coverage.",
            ),
          uuid: z
            .string()
            .optional()
            .describe(
              'Alignment job UUID: present on complete and computing pairs, and on a failed pair whose job was submitted, which a resume entry can still poll.',
            ),
          error: z.string().optional().describe('Failure detail (failed pairs).'),
        })
        .describe('Alignment outcome for one structure pair.'),
    )
    .describe('One row per aligned pair.'),
});

type StructInput = z.infer<typeof inputSchema>['structures'][number];
type PairRow = z.infer<typeof outputSchema>['pairs'][number];

export const compareStructures = tool('protein_compare_structures', {
  title: 'protein-mcp-server: compare structures',
  description: `Structurally align multiple structures (up to the configured batch cap; structures past it are returned in ignored) via the RCSB Structural Comparison service (TM-align / jFATCAT). reference:"first" aligns every structure to the first; reference:"all_pairs" computes the full pairwise matrix. Each pair is an independent async alignment job with per-pair partial success — a pair still computing when its poll budget or the call's 50 s budget runs out returns status "computing" with its job UUID, and a failed pair degrades its row without sinking the others, keeping its job UUID when the job was submitted. Re-call with a matching entry in resume[] to poll a pair's job UUID instead of resubmitting; a resumed pair reports a and b in the order its job was submitted, and a resume under a different method is rejected. Returns TM-score, RMSD, and aligned-residue count per pair, plus each structure's modeled-residue count and alignment coverage. TM-score is length-normalized and can shift sharply between structures that differ only by a terminal residue or two — the greedy superposition can settle into a worse local optimum — so read tmScore alongside rmsd, alignedResidues, modeledResidues and coverage, the columns that make such cases diagnosable.`,
  annotations: { readOnlyHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'resume_pair_unmatched',
      code: JsonRpcErrorCode.InvalidParams,
      when: "A resume entry's a/b labels don't match any pair generated from structures + reference.",
      recovery:
        "Copy each resume entry's a, b, and uuid verbatim from a prior response's pairs[], and keep structures and reference unchanged between calls.",
    },
    {
      reason: 'no_distinct_pair',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Every entry in structures[] denotes the same structure, leaving no pair to align.',
      recovery:
        'Pass at least two different structures (entry ID, or entry ID + chain); a structure repeated in the list is compared once.',
    },
    {
      reason: 'resume_method_mismatch',
      code: JsonRpcErrorCode.InvalidParams,
      when: "A resumed alignment job completed under a different method than this call's method input.",
      recovery:
        'Re-call with the method the job ran (named in the message), or drop that resume entry to submit a fresh alignment with the new method.',
    },
    {
      reason: 'resume_job_mismatch',
      code: JsonRpcErrorCode.InvalidParams,
      when: "A resume entry's uuid belongs to an alignment job for a different structure pair than its a/b labels.",
      recovery:
        "Copy each resume entry's uuid from the same pairs[] row as its a and b, or drop the entry to submit a fresh alignment for that pair.",
    },
  ],

  input: inputSchema,
  output: outputSchema,

  enrichment: {
    pairsTotal: z.number().describe('Number of pairs compared.'),
    computing: z.number().describe('Number of pairs still computing.'),
    ignored: z
      .array(
        z
          .object({
            pdb_id: z.string().describe('PDB entry ID.'),
            chain: z.string().optional().describe('Chain, when the structure named one.'),
          })
          .describe(
            'A structure past the batch cap, never compared, in the shape structures[] takes.',
          ),
      )
      .optional()
      .describe(
        'Structures past the batch cap, never compared — repeats dropped, in input order. Re-call with them alongside the structures to compare them against (e.g. the first structure plus these, reference "first"). Absent when the cap dropped nothing.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Advisory note: pairs still computing or failed (with how to resume them), structures beyond the batch cap that were ignored, and repeated structures compared once.',
      ),
  },

  enrichmentTrailer: {
    ignored: {
      render: (ignored) =>
        markdown().bold('ignored:').text(' ').inlineCode(JSON.stringify(ignored)).build(),
    },
  },

  async handler(input, ctx) {
    const cfg = getServerConfig();
    const notices: string[] = [];
    const { unique, repeated } = dedupeStructures(
      input.structures.map((s) => ({ ...s, pdb_id: s.pdb_id.trim() })),
    );
    if (repeated.length > 0) {
      notices.push(
        `Compared ${[...new Set(repeated)].map(escapeMarkdownInline).join(', ')} once: a structure repeated in structures[] adds a self-alignment and a mirrored pair, not a new comparison.`,
      );
    }
    if (unique.length < 2) {
      const [only] = unique;
      throw ctx.fail(
        'no_distinct_pair',
        `Every entry in structures[] denotes ${only ? label(only) : 'one structure'}; there is no second structure to align it against.`,
      );
    }
    const structures = unique.slice(0, cfg.maxCompareStructures);
    const ignored = unique
      .slice(cfg.maxCompareStructures)
      .map((s) => ({ pdb_id: s.pdb_id, ...(s.chain ? { chain: s.chain } : {}) }));
    if (ignored.length > 0) {
      notices.push(
        `Capped at ${cfg.maxCompareStructures} structures; ${ignored.length} ignored and not compared — re-call with the structures in ignored alongside the ones to compare them against.`,
      );
    }
    const timeoutMs = input.timeout_s ? input.timeout_s * 1000 : cfg.asyncPollTimeoutMs;
    const { method } = input;

    const pairs = buildPairs(structures, input.reference);

    // Map each supplied resume ticket to a pair. A ticket that matches no pair in
    // the current structures/reference set is a client error — fail loudly rather
    // than silently resubmit and burn a fresh alignment job.
    const resumeByPair = new Map<string, string>();
    if (input.resume?.length) {
      const validKeys = new Set(pairs.map(([a, b]) => pairKey(label(a), label(b))));
      for (const r of input.resume) {
        const key = pairKey(r.a, r.b);
        if (!validKeys.has(key)) {
          throw ctx.fail(
            'resume_pair_unmatched',
            `Resume entry ${r.a} ↔ ${r.b} matches no pair in the current structures/reference set.`,
          );
        }
        resumeByPair.set(key, r.uuid);
      }
    }

    const alignment = getAlignmentService();
    // A resumed job whose own record contradicts this call is a client error, but
    // it only surfaces once that job completes. Record the first one and throw
    // after the fanout settles, so no sibling pair is left polling in the background.
    let rejection: ResumeRejection | undefined;
    // One 50 s budget across every pair's submit and polls. Pairs past the fan-out
    // concurrency wait for a free slot, so without it the waves multiply timeout_s.
    const { rows, budgetStop } = await withCallBudget(ctx, async (call) => {
      const rows = await mapWithConcurrency(pairs, cfg.fanoutConcurrency, async ([a, b]) => {
        let base = { a: label(a), b: label(b) };
        const resumeUuid = resumeByPair.get(pairKey(base.a, base.b));
        const outcome = resumeUuid
          ? await alignment.resumePair(resumeUuid, timeoutMs, call)
          : await alignment.comparePair(toCompare(a), toCompare(b), method, timeoutMs, call);
        let includeAlignment = input.include_alignment;
        if (outcome.status === 'complete' && resumeUuid) {
          // Only a job echo can establish the submitted axes on resume.
          if (!outcome.job?.structures) includeAlignment = false;
          const oriented = orientResumedJob(outcome.job, base, method, resumeUuid);
          if ('reason' in oriented) rejection ??= oriented;
          else base = oriented;
        }
        return pairRow(base, outcome, includeAlignment);
      });
      return { rows, budgetStop: budgetExhaustion(call) };
    });

    if (rejection) {
      throw ctx.fail(rejection.reason, rejection.message);
    }

    const computing = rows.filter((r) => r.status === 'computing').length;
    const failed = rows.filter((r) => r.status === 'failed').length;
    ctx.enrich({ pairsTotal: rows.length, computing, ...(ignored.length > 0 ? { ignored } : {}) });
    if (computing > 0 || failed > 0) {
      notices.push(
        `${budgetStop ? `${budgetStop.message} ` : ''}${computing} pair(s) still computing${failed > 0 ? `, ${failed} failed` : ''}. Re-call with this call's structures, reference, and method, plus a resume entry (copy a, b, uuid from the pairs above) for each computing pair, and each failed pair that carries a uuid, to poll its existing job; a failed pair without a uuid has no job to resume, so leave it out of resume[] to submit it again. Cold alignment jobs typically finish within 30–60 s. The alignment service answers an expired job the same way as a running one, so a pair that stays computing across several resumes should be resubmitted without its resume entry.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return { method, reference: input.reference, pairs: rows };
  },

  format: (result) => {
    const lines: string[] = [`## Structure comparison (${result.method}, ${result.reference})`];
    const similarity = result.pairs.some((p) => p.similarityScore !== undefined);
    const sequenceSimilarity = result.pairs.some((p) => p.sequenceSimilarity !== undefined);
    const extraHeaders = `${similarity ? ' Similarity score |' : ''}${sequenceSimilarity ? ' Sequence similarity (0–1) |' : ''}`;
    lines.push(
      `\n| Pair | Status | TM-score | RMSD (Å) | Aligned | Modeled a / b | Coverage % a / b |${extraHeaders}`,
    );
    lines.push(
      `|---|---|---|---|---|---|---|${similarity ? '---|' : ''}${sequenceSimilarity ? '---|' : ''}`,
    );
    for (const p of result.pairs) {
      const tm = typeof p.tmScore === 'number' ? p.tmScore.toFixed(3) : '—';
      const rmsd = typeof p.rmsd === 'number' ? p.rmsd.toFixed(2) : '—';
      const aligned = typeof p.alignedResidues === 'number' ? String(p.alignedResidues) : '—';
      const modeled = p.modeledResidues ? p.modeledResidues.join(' / ') : '—';
      const coverage = p.coverage ? p.coverage.join(' / ') : '—';
      const extras = `${similarity ? ` ${p.similarityScore ?? '—'} |` : ''}${sequenceSimilarity ? ` ${p.sequenceSimilarity ?? '—'} |` : ''}`;
      lines.push(
        `| ${p.a} ↔ ${p.b} | ${p.status} | ${tm} | ${rmsd} | ${aligned} | ${modeled} | ${coverage} |${extras}`,
      );
    }
    const notes = result.pairs.filter((p) => p.error || p.uuid || p.alignment);
    if (notes.length > 0) {
      lines.push('');
      for (const p of notes) {
        if (p.error) lines.push(`- ${p.a} ↔ ${p.b}: ${p.error}`);
        if (p.uuid)
          lines.push(
            `- ${p.a} ↔ ${p.b}: job ${p.uuid}${p.status === 'computing' ? ' (computing)' : ''}`,
          );
        if (p.alignment) {
          const { a, b, alignment } = p;
          lines.push('', markdown().codeBlock(JSON.stringify({ a, b, alignment }), 'json').build());
        }
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/**
 * Collapse entries that denote the same structure to their first occurrence,
 * keyed exactly as {@link pairKey} normalizes labels. Two entries for one
 * structure yield pairs that are indistinguishable under that key — `(A,B)` and
 * `(B,A)` collapse to one — so a single resume ticket would be applied to two
 * separate alignment jobs, silently discarding one. The entry ID is case-folded
 * and the chain suffix kept as-is, matching that normalization: chains `A` and
 * `a` are distinct chains and stay distinct here too.
 */
function dedupeStructures(structures: StructInput[]): {
  unique: StructInput[];
  repeated: string[];
} {
  const seen = new Set<string>();
  const unique: StructInput[] = [];
  const repeated: string[] = [];
  for (const s of structures) {
    const key = label(s);
    if (seen.has(key)) {
      repeated.push(key);
      continue;
    }
    seen.add(key);
    unique.push(s);
  }
  return { unique, repeated };
}

function buildPairs(
  structures: StructInput[],
  reference: 'first' | 'all_pairs',
): Array<[StructInput, StructInput]> {
  const pairs: Array<[StructInput, StructInput]> = [];
  if (reference === 'first') {
    const [ref, ...rest] = structures;
    if (ref) for (const s of rest) pairs.push([ref, s]);
  } else {
    for (let i = 0; i < structures.length; i++) {
      const a = structures[i];
      if (!a) continue;
      for (let j = i + 1; j < structures.length; j++) {
        const b = structures[j];
        if (b) pairs.push([a, b]);
      }
    }
  }
  return pairs;
}

function toCompare(s: StructInput): CompareStructure {
  return { entryId: s.pdb_id, ...(s.chain ? { asymId: s.chain } : {}) };
}

function label(s: StructInput): string {
  return compareLabel(toCompare(s));
}

/**
 * Canonical, order-insensitive key for a pair of structure labels, so a resume
 * entry matches its pair regardless of which side the client copied first. The
 * entry ID is case-folded; the chain suffix is NOT — mmCIF `label_asym_id` is
 * case-sensitive, so chains `A` and `a` are different chains and must key apart.
 */
function normalizeLabel(value: string): string {
  const dot = value.indexOf('.');
  return dot === -1
    ? value.toUpperCase()
    : `${value.slice(0, dot).toUpperCase()}.${value.slice(dot + 1)}`;
}

function pairKey(a: string, b: string): string {
  return [normalizeLabel(a), normalizeLabel(b)].sort().join('\u0000');
}

interface PairLabels {
  a: string;
  b: string;
}

/**
 * One pairs[] row from a pair's outcome: only the scores the job reported, and
 * the job UUID on every row whose job was submitted — a failed pair's included.
 */
function pairRow(labels: PairLabels, outcome: PairOutcome, includeAlignment: boolean): PairRow {
  if (outcome.status === 'computing') return { ...labels, status: 'computing', uuid: outcome.uuid };
  if (outcome.status === 'failed') {
    return {
      ...labels,
      status: 'failed',
      ...(outcome.uuid ? { uuid: outcome.uuid } : {}),
      error: outcome.error,
    };
  }
  const { scores } = outcome;
  const alignment =
    includeAlignment && outcome.rawAlignment !== undefined
      ? alignmentBlocks.safeParse(outcome.rawAlignment).data
      : undefined;
  return {
    ...labels,
    status: 'complete',
    uuid: outcome.uuid,
    ...(alignment ? { alignment } : {}),
    ...(typeof scores.tmScore === 'number' ? { tmScore: scores.tmScore } : {}),
    ...(typeof scores.rmsd === 'number' ? { rmsd: scores.rmsd } : {}),
    ...(typeof scores.similarityScore === 'number'
      ? { similarityScore: scores.similarityScore }
      : {}),
    ...(typeof scores.sequenceSimilarity === 'number'
      ? { sequenceSimilarity: scores.sequenceSimilarity }
      : {}),
    ...(typeof scores.alignedResidues === 'number'
      ? { alignedResidues: scores.alignedResidues }
      : {}),
    ...(scores.modeledResidues ? { modeledResidues: scores.modeledResidues } : {}),
    ...(scores.coverage ? { coverage: scores.coverage } : {}),
  };
}

interface ResumeRejection {
  message: string;
  reason: 'resume_method_mismatch' | 'resume_job_mismatch';
}

/**
 * Orient a completed resumed pair by the job's own record rather than this
 * call's `structures[]` order. Resume matching is order-insensitive, but every
 * per-structure value (and the TM-score, normalized by the first structure) is
 * ordered as the job was submitted — so the row's `a`/`b` follow the job. The
 * method can't be remapped: a job that ran a different one is rejected, as is a
 * ticket whose job aligned a different pair. A record missing either echo keeps
 * the current order.
 */
function orientResumedJob(
  job: AlignmentJob | undefined,
  current: PairLabels,
  method: AlignmentMethod,
  uuid: string,
): PairLabels | ResumeRejection {
  if (job?.method && job.method !== method) {
    return {
      reason: 'resume_method_mismatch',
      message: `Alignment job ${uuid} for ${current.a} ↔ ${current.b} ran ${job.method}, not the requested ${method}.`,
    };
  }
  if (!job?.structures) return current;
  const first = compareLabel(job.structures[0]);
  const second = compareLabel(job.structures[1]);
  if (pairKey(first, second) !== pairKey(current.a, current.b)) {
    return {
      reason: 'resume_job_mismatch',
      message: `Alignment job ${uuid} aligned ${first} ↔ ${second}, not ${current.a} ↔ ${current.b}.`,
    };
  }
  return normalizeLabel(first) === normalizeLabel(current.a)
    ? current
    : { a: current.b, b: current.a };
}

function compareLabel(s: CompareStructure): string {
  return s.asymId ? `${s.entryId.toUpperCase()}.${s.asymId}` : s.entryId.toUpperCase();
}
