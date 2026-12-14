/**
 * @fileoverview Tests for protein_analyze_collection: single-dimension and
 * cross-tab facet projection through the tool, content_type → content-universe
 * mapping (including the "all" union), the per-position bucket-cap truncation
 * notice, the zero-match scope notice and its precedence over the
 * experimental-only-dimension notice under predicted content, the composition of
 * every advisory into one notice, the repeated-dimension rejection, the
 * schema-boundary rejection of an empty or out-of-enum group_by, interval
 * routing across the two group_by positions and its rejection when neither can
 * consume the value, the scope enrichment, the realized bucket total across both
 * dimension positions, scope-param forwarding to the facet engine, the
 * unknown_method contract, the computed-model notice for a method or resolution
 * scope under predicted content, format() rendering, and — through the real
 * service behind the mock — the 50 s call budget over a hung facet request and
 * the caller's cancellation. The RCSB service instance is mocked; its query
 * builders run for real.
 * @module tests/tools/analyze-collection.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FACET_DIMENSION_NAMES } from '@/services/rcsb/facets.js';
import type { FacetDimension, StructureSearchParams } from '@/services/rcsb/types.js';

const analyzeFacets = vi.fn();
// Only the service instance is faked; the query builders run the real code.
vi.mock('@/services/rcsb/rcsb-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/rcsb/rcsb-service.js')>()),
  getRcsbService: () => ({ analyzeFacets }),
}));

import { analyzeCollection } from '@/mcp-server/tools/definitions/analyze-collection.tool.js';
import { buildQuery, RcsbService } from '@/services/rcsb/rcsb-service.js';

const ctx = () => createMockContext({ errors: analyzeCollection.errors });

/** A `runToolContract` failure — the envelope that carries the declared recovery fill. */
type ContractError = {
  isError?: boolean;
  structuredContent: {
    error: { code: number; data: { reason: string; recovery?: { hint: string } } };
  };
};

const methodFacet = (buckets: FacetDimension['buckets']): FacetDimension => ({
  dimension: 'method',
  attribute: 'exptl.method',
  buckets,
});

beforeEach(() => vi.clearAllMocks());

describe('protein_analyze_collection', () => {
  it('returns a single-dimension breakdown', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [
        methodFacet([
          { label: 'X-RAY DIFFRACTION', count: 800 },
          { label: 'EM', count: 200 },
        ]),
      ],
    });
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'] }),
      ctx(),
    );
    expect(out.total).toBe(1000);
    expect(out.facets[0]?.buckets).toHaveLength(2);
  });

  it('returns total 0 with empty buckets for a zero-match scope (no throw)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], query: 'zzzznotathing' }),
      c,
    );
    expect(out.total).toBe(0);
    expect(out.facets[0]?.buckets).toEqual([]);
    // A bare success said nothing about why every dimension was empty (#54).
    expect(String(getEnrichment(c).notice)).toMatch(/matched this scope/);
  });

  it('maps each content_type to its content universes, unioning "all" (#29)', async () => {
    for (const [contentType, expected] of [
      ['experimental', ['experimental']],
      ['predicted', ['computational']],
      // "all" must be an explicit union: omitting the scope is experimental-only
      // upstream, so every facet count silently excluded computed models.
      ['all', ['experimental', 'computational']],
    ] as const) {
      analyzeFacets.mockClear();
      analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
      await analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: ['organism'], content_type: contentType }),
        ctx(),
      );
      expect(analyzeFacets.mock.calls[0]?.[0]).toMatchObject({ contentType: expected });
    }
  });

  it('forwards query / organism / method / max_resolution scope to the facet engine', async () => {
    analyzeFacets.mockResolvedValue({ total: 5, facets: [methodFacet([])] });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method'],
        query: 'kinase',
        organism: 'Homo sapiens',
        method: 'X-RAY DIFFRACTION',
        max_resolution: 2.5,
      }),
      c,
    );
    expect(analyzeFacets.mock.calls[0]?.[0]).toMatchObject({
      text: 'kinase',
      organism: 'Homo sapiens',
      method: 'X-RAY DIFFRACTION',
      maxResolution: 2.5,
      contentType: ['experimental'],
    });
    expect(getEnrichment(c)).toMatchObject({ scope: 'kinase · Homo sapiens · X-RAY DIFFRACTION' });
  });

  it('caps buckets at bucket_limit and names the capped position (#37)', async () => {
    const buckets = Array.from({ length: 5 }, (_, i) => ({ label: `org${i}`, count: 5 - i }));
    analyzeFacets.mockResolvedValue({
      total: 50,
      facets: [{ ...methodFacet(buckets), dimension: 'organism' }],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['organism'], bucket_limit: 2 }),
      c,
    );
    expect(out.facets[0]?.buckets).toHaveLength(2);
    expect(out.facets[0]?.truncated).toBe(true);
    // A coarse "at least one position was capped" flag; the per-position detail
    // lives in the notice, and the ambiguous scalars are gone from the contract.
    expect(getEnrichment(c)).toMatchObject({ truncated: true });
    expect(getEnrichment(c)).not.toHaveProperty('shown');
    expect(getEnrichment(c)).not.toHaveProperty('cap');
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('organism was capped to the 2 highest-count buckets.');
    expect(notice).toMatch(/capped at 2 buckets independently/);
  });

  it('advises a higher bucket_limit only while the cap is under its 500 ceiling', async () => {
    const organisms = (n: number) => ({
      dimension: 'organism',
      attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
      buckets: Array.from({ length: n }, (_, i) => ({ label: `org${i}`, count: 1 })),
    });
    type Result = {
      structuredContent: { notice?: string; truncated?: boolean };
      content: Array<{ type: string; text: string }>;
    };
    const profile = async (bucket_limit: number) => {
      analyzeFacets.mockResolvedValue({ total: 501, facets: [organisms(501)] });
      return (await runToolContract(analyzeCollection, {
        group_by: ['organism'],
        bucket_limit,
      })) as Result;
    };

    const under = await profile(50);
    expect(under.structuredContent.truncated).toBe(true);
    expect(under.structuredContent.notice).toContain(
      'Each dimension level is capped at 50 buckets independently; raise bucket_limit (up to 500) or scope the query tighter to reach the long tail.',
    );

    const ceiling = await profile(500);
    const sentence =
      'Each dimension level is capped at 500 buckets independently, the most bucket_limit allows; scope the query tighter to reach the long tail.';
    expect(ceiling.structuredContent.truncated).toBe(true);
    expect(ceiling.structuredContent.notice).toContain(sentence);
    expect(ceiling.structuredContent.notice).not.toMatch(/raise bucket_limit/);
    const text = ceiling.content.map((b) => b.text).join('\n');
    expect(text).toContain(sentence);
    expect(text).not.toMatch(/raise bucket_limit/);
  });

  it('discloses a capped nested child when the parent fits under the cap (#37)', async () => {
    // The parent (1 bucket) is inside the cap, so the old `.find((f) => f.truncated)`
    // saw nothing and emitted no truncation disclosure at all.
    analyzeFacets.mockResolvedValue({
      total: 6,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: [
            {
              label: 'Homo sapiens',
              count: 6,
              child: {
                dimension: 'method',
                attribute: 'exptl.method',
                buckets: [
                  { label: 'X-RAY DIFFRACTION', count: 3 },
                  { label: 'ELECTRON MICROSCOPY', count: 2 },
                  { label: 'SOLUTION NMR', count: 1 },
                ],
              },
            },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['organism', 'method'], bucket_limit: 2 }),
      c,
    );
    expect(out.facets[0]?.truncated).toBeUndefined();
    expect(out.facets[0]?.buckets[0]?.child?.truncated).toBe(true);
    expect(getEnrichment(c)).toMatchObject({ truncated: true });
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain(
      'method (nested under organism) was capped to 2 buckets in 1 of the 1 organism buckets shown.',
    );
    expect(notice).not.toMatch(/^organism was capped/);
  });

  it('counts only the parent buckets whose child was capped (#37)', async () => {
    // Mirrors the live shape: two organism buckets carry more method values than
    // the cap, the third carries exactly the cap and is left alone.
    const childBuckets = (n: number) => ({
      dimension: 'method',
      attribute: 'exptl.method',
      buckets: Array.from({ length: n }, (_, i) => ({ label: `m${i}`, count: 1 })),
    });
    analyzeFacets.mockResolvedValue({
      total: 71008,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: [
            { label: 'Homo sapiens', count: 9, child: childBuckets(9) },
            { label: 'Mus musculus', count: 6, child: childBuckets(6) },
            { label: 'synthetic construct', count: 3, child: childBuckets(3) },
            { label: 'Escherichia coli', count: 3, child: childBuckets(3) },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism', 'method'],
        query: 'kinase',
        bucket_limit: 3,
      }),
      c,
    );
    // The parent is capped too (4 buckets → 3), so both positions are disclosed.
    expect(out.facets[0]?.truncated).toBe(true);
    expect(out.facets[0]?.buckets[2]?.child?.truncated).toBeUndefined();
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('organism was capped to the 3 highest-count buckets.');
    expect(notice).toContain(
      'method (nested under organism) was capped to 3 buckets in 2 of the 3 organism buckets shown.',
    );
  });

  it('adds no truncation disclosure when every position fits under the cap (#37)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 6,
      facets: [
        methodFacet([
          {
            label: 'X-RAY DIFFRACTION',
            count: 6,
            child: {
              dimension: 'release_year',
              attribute: 'rcsb_accession_info.initial_release_date',
              buckets: [{ label: '2020', count: 6 }],
            },
          },
        ]),
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method', 'release_year'], bucket_limit: 5 }),
      c,
    );
    expect(getEnrichment(c)).not.toHaveProperty('truncated');
    expect(getEnrichment(c)).not.toHaveProperty('notice');
  });

  it('carries the per-position truncation notice on both consumption surfaces (#37)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 12,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: Array.from({ length: 4 }, (_, i) => ({
            label: `org${i}`,
            count: 3,
            child: {
              dimension: 'method',
              attribute: 'exptl.method',
              buckets: Array.from({ length: 3 }, (_, j) => ({ label: `m${j}`, count: 1 })),
            },
          })),
        },
      ],
    });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['organism', 'method'],
      bucket_limit: 2,
    })) as {
      structuredContent: { notice?: string; truncated?: boolean; shown?: number; cap?: number };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.truncated).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('shown');
    expect(result.structuredContent).not.toHaveProperty('cap');
    expect(String(result.structuredContent.notice)).toContain('organism was capped');
    expect(String(result.structuredContent.notice)).toContain('method (nested under organism)');
    const [, ...trailer] = result.content;
    const rendered = trailer.map((b) => b.text).join('\n');
    expect(rendered).toContain('method (nested under organism)');
  });

  it('builds a nested facet spec for a two-dimension cross-tab', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method', 'release_year'] }),
      ctx(),
    );
    const specs = analyzeFacets.mock.calls[0]?.[1] as Array<{
      dimension: string;
      child?: { dimension: string };
    }>;
    expect(specs[0]).toMatchObject({ dimension: 'method', child: { dimension: 'release_year' } });
  });

  it('marks nested cross-tab child dimensions truncated over bucket_limit (#13)', async () => {
    // Counts reconcile end to end (total = parent bucket = child bucket sum) so
    // the assertion isolates truncation from the coverage-gap marker (#32).
    analyzeFacets.mockResolvedValue({
      total: 6,
      facets: [
        {
          dimension: 'method',
          attribute: 'exptl.method',
          buckets: [
            {
              label: 'X-RAY DIFFRACTION',
              count: 6,
              child: {
                dimension: 'release_year',
                attribute: 'rcsb_accession_info.initial_release_date',
                buckets: [
                  { label: '1976', count: 4 },
                  { label: '1977', count: 1 },
                  { label: '1978', count: 1 },
                ],
              },
            },
          ],
        },
      ],
    });
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method', 'release_year'],
        query: 'hemoglobin',
        bucket_limit: 2,
      }),
      ctx(),
    );
    const child = out.facets[0]?.buckets[0]?.child;
    expect(child?.buckets).toHaveLength(2);
    expect(child?.truncated).toBe(true);
    const text = (analyzeCollection.format!(out)[0] as { text: string }).text;
    expect(text).toContain('release_year → 1976: 4, 1977: 1 (truncated)');
  });

  it('coerces a stringified numeric interval onto the histogram spec (#15)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['resolution'], interval: '0.5' }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{ interval?: unknown }>;
    expect(spec?.interval).toBe(0.5); // coerced to a number, not the string "0.5"
  });

  it('parses a string and a number interval identically (#15)', () => {
    const fromStr = analyzeCollection.input.parse({ group_by: ['resolution'], interval: '0.5' });
    const fromNum = analyzeCollection.input.parse({ group_by: ['resolution'], interval: 0.5 });
    expect(fromStr.interval).toBe(0.5);
    expect(fromNum.interval).toBe(0.5);
  });

  it('keeps a period interval string on the date-histogram arm (#15)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    // "year" coerces to NaN on the numeric arm (rejected by .positive()) → enum arm.
    const parsed = analyzeCollection.input.parse({ group_by: ['release_year'], interval: 'year' });
    expect(parsed.interval).toBe('year');
    await analyzeCollection.handler(parsed, ctx());
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{ interval?: unknown }>;
    expect(spec?.interval).toBe('year');
  });

  it('coerces stringified max_resolution and bucket_limit (#15)', async () => {
    const buckets = Array.from({ length: 5 }, (_, i) => ({ label: `org${i}`, count: 5 - i }));
    analyzeFacets.mockResolvedValue({
      total: 50,
      facets: [{ ...methodFacet(buckets), dimension: 'organism' }],
    });
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism'],
        max_resolution: '2.5',
        bucket_limit: '2',
      }),
      ctx(),
    );
    expect(analyzeFacets.mock.calls[0]?.[0]).toMatchObject({ maxResolution: 2.5 });
    expect(out.facets[0]?.buckets).toHaveLength(2); // bucket_limit "2" applied as 2
  });

  it('rejects an empty group_by at the schema boundary, before the handler (#47)', async () => {
    // `.min(1)` is the only guard this condition ever reaches — a handler-side
    // throw for it was unreachable, so the contract no longer advertises one.
    const parsed = analyzeCollection.input.safeParse({ group_by: [] });
    expect(parsed.success).toBe(false);
    expect(() => analyzeCollection.input.parse({ group_by: [] })).toThrow();
    expect(analyzeFacets).not.toHaveBeenCalled();
  });

  it('declares no unknown_dimension reason a caller could never observe (#47)', () => {
    // An out-of-enum value is a schema rejection with no data.reason, so a
    // declared reason for it would be a promise the wire never keeps.
    expect(analyzeCollection.errors?.map((e) => e.reason)).not.toContain('unknown_dimension');
    expect(analyzeCollection.input.safeParse({ group_by: ['nonsense_dimension'] }).success).toBe(
      false,
    );
  });

  it('rejects a repeated group_by dimension before any upstream call (#30)', async () => {
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method', 'method'],
    })) as ContractError;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      data: {
        reason: 'duplicate_dimension',
        recovery: { hint: expect.stringContaining('at most once') },
      },
    });
    expect(analyzeFacets).not.toHaveBeenCalled();
  });

  it('rejects every same-value pair, naming the repeated dimension (#30)', async () => {
    for (const dimension of FACET_DIMENSION_NAMES) {
      analyzeFacets.mockClear();
      const err = await Promise.resolve(
        analyzeCollection.handler(
          analyzeCollection.input.parse({ group_by: [dimension, dimension] }),
          ctx(),
        ),
      ).catch((e: Error) => e);
      expect(err).toMatchObject({ data: { reason: 'duplicate_dimension' } });
      expect((err as Error).message).toContain(dimension);
      expect(analyzeFacets).not.toHaveBeenCalled();
    }
  });

  it('leaves unsupported dimension values to the enum boundary (#30)', () => {
    // Two distinct but invalid values still fail schema validation, not the
    // duplicate guard — the two rejections stay independent.
    expect(() => analyzeCollection.input.parse({ group_by: ['bogus', 'alsobogus'] })).toThrow();
  });

  it('explains an experimental-only dimension under predicted content (#27)', async () => {
    for (const dimension of ['method', 'resolution'] as const) {
      analyzeFacets.mockClear();
      analyzeFacets.mockResolvedValue({
        total: 1081,
        facets: [{ dimension, attribute: 'x', buckets: [] }],
      });
      const c = ctx();
      await analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: [dimension], content_type: 'predicted' }),
        c,
      );
      const notice = String(getEnrichment(c).notice);
      // Anchored: both dimension names appear in the boilerplate ("no experimental
      // method or resolution metadata"), so a substring check would pass even if
      // the notice named the dimension the caller did not group by.
      expect(notice).toMatch(new RegExp(`^${dimension} is empty under content_type "predicted"`));
      expect(notice).toMatch(/computed models carry no experimental/i);
      expect(notice).toMatch(/"experimental" or "all"/);
    }
  });

  it('names both experimental-only dimensions when both are grouped (#27)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1081, facets: [methodFacet([])] });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method', 'resolution'],
        content_type: 'predicted',
      }),
      c,
    );
    expect(String(getEnrichment(c).notice)).toMatch(/method and resolution are empty/i);
  });

  it('rejects a repeated experimental-only dimension instead of naming it once (#27, #30)', async () => {
    // Supersedes the notice-text dedup this case used to exercise: a repeated
    // dimension no longer reaches the advisory, because it no longer reaches the
    // handler body. Two *distinct* experimental-only dimensions still compose one
    // notice — covered above.
    const c = ctx();
    await expect(
      analyzeCollection.handler(
        analyzeCollection.input.parse({
          group_by: ['method', 'method'],
          content_type: 'predicted',
        }),
        c,
      ),
    ).rejects.toMatchObject({ data: { reason: 'duplicate_dimension' } });
    expect(analyzeFacets).not.toHaveBeenCalled();
    expect(getEnrichment(c)).not.toHaveProperty('notice');
  });

  it('fires for an experimental-only dimension in the cross-tab child position (#27)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1081,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          // Upstream drops the nested facet key entirely; the service still emits
          // the requested child, with an empty bucket list (#31).
          buckets: [
            {
              label: 'Mus musculus',
              count: 36,
              child: { dimension: 'method', attribute: 'exptl.method', buckets: [] },
            },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism', 'method'],
        content_type: 'predicted',
      }),
      c,
    );
    // The requested second dimension stays in the output shape rather than
    // vanishing: buckets [] says it aggregated to nothing, and the gap equals
    // the whole parent bucket (#31).
    expect(out.facets[0]?.buckets[0]?.child).toEqual({
      dimension: 'method',
      buckets: [],
      missingValueCount: 36,
    });
    expect(String(getEnrichment(c).notice)).toMatch(/^method is empty under content_type/i);
  });

  it('renders an empty cross-tab child instead of dropping the dimension (#31)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1062058,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: [
            {
              label: 'Glycine max',
              count: 55796,
              child: { dimension: 'method', attribute: 'exptl.method', buckets: [] },
            },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism', 'method'],
        content_type: 'predicted',
      }),
      c,
    );
    const text = (analyzeCollection.format!(out)[0] as { text: string }).text;
    expect(text).toContain('method → _no data in this scope_ (55796 with no value)');
    // An empty child earns no coverage advisory of its own — the #27 scope notice
    // is the explanation, and a 100%-gap fragment on top would be noise.
    expect(String(getEnrichment(c).notice)).not.toMatch(/method buckets cover/);
  });

  it('keeps the empty child on both consumption surfaces (#31)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1081,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: [
            {
              label: 'Mus musculus',
              count: 36,
              child: { dimension: 'method', attribute: 'exptl.method', buckets: [] },
            },
          ],
        },
      ],
    });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['organism', 'method'],
      content_type: 'predicted',
    })) as {
      structuredContent: { facets: Array<{ buckets: Array<{ child?: unknown }> }> };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.facets[0]?.buckets[0]?.child).toEqual({
      dimension: 'method',
      buckets: [],
      missingValueCount: 36,
    });
    expect(result.content[0]?.text).toMatch(/method → _no data in this scope_/);
  });

  it('stays silent under experimental / all, and for unaffected dimensions (#27)', async () => {
    for (const [group_by, content_type] of [
      [['method'], 'experimental'],
      [['resolution'], 'experimental'],
      // #29 makes "all" a real union, so method/resolution do carry data there.
      [['method'], 'all'],
      [['resolution'], 'all'],
      [['organism'], 'predicted'],
      [['polymer_type'], 'predicted'],
      [['release_year'], 'predicted'],
      [['molecular_weight'], 'predicted'],
      [['organism', 'release_year'], 'predicted'],
    ] as const) {
      analyzeFacets.mockClear();
      // Bucket sum equals the total, so no coverage advisory competes here (#32).
      analyzeFacets.mockResolvedValue({
        total: 5,
        facets: [{ dimension: group_by[0], attribute: 'x', buckets: [{ label: 'v', count: 5 }] }],
      });
      const c = ctx();
      await analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: [...group_by], content_type }),
        c,
      );
      expect(getEnrichment(c)).not.toHaveProperty('notice');
    }
  });

  it('composes the bucket-cap and predicted-dimension advisories in one notice (#27)', async () => {
    // The real shape of `group_by: ["organism", "method"]` under predicted content:
    // 413 organism buckets blow the cap while the nested method facet aggregates
    // to nothing, so every parent carries an empty child (#31).
    const buckets = Array.from({ length: 6 }, (_, i) => ({
      label: `org${i}`,
      count: 6 - i,
      child: { dimension: 'method', attribute: 'exptl.method', buckets: [] },
    }));
    analyzeFacets.mockResolvedValue({
      total: 1081,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets,
        },
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism', 'method'],
        content_type: 'predicted',
        bucket_limit: 2,
      }),
      c,
    );
    const enrichment = getEnrichment(c);
    // Neither advisory may overwrite the other on the shared `notice` field.
    expect(String(enrichment.notice)).toContain('organism was capped to the 2 highest-count');
    expect(String(enrichment.notice)).toMatch(/method is empty under content_type "predicted"/i);
    // The structured truncation disclosure survives the composition.
    expect(enrichment).toMatchObject({ truncated: true });
  });

  it('carries the predicted-dimension notice on both consumption surfaces (#27)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1081,
      facets: [methodFacet([])],
    });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method'],
      content_type: 'predicted',
      query: 'hemoglobin',
      bucket_limit: 3,
    })) as {
      structuredContent: { total: number; facets: unknown[]; notice?: string };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.total).toBe(1081);
    expect(result.structuredContent.facets).toEqual([
      { dimension: 'method', buckets: [], missingValueCount: 1081 },
    ]);
    // A dimension that aggregated to nothing gets the scope notice, not a
    // redundant 100%-coverage-gap fragment on top of it (#32).
    expect(String(result.structuredContent.notice)).toMatch(/^method is empty/i);

    const [formatted, ...trailer] = result.content;
    // A non-zero total over an empty section is exactly the shape that read as a bug.
    expect(formatted?.text).toContain('Collection profile — 1081 entries');
    expect(formatted?.text).toMatch(/no data/i);
    expect(trailer.map((b) => b.text).join('\n')).toMatch(/method is empty/i);
  });

  it('discloses a facet coverage gap the buckets do not account for (#32)', async () => {
    // group_by ["method"] under content_type "all": computed models carry no
    // experimental method, so 58304 of 130104 matches fall in no bucket.
    analyzeFacets.mockResolvedValue({
      total: 130104,
      facets: [
        methodFacet([
          { label: 'X-RAY DIFFRACTION', count: 65000 },
          { label: 'ELECTRON MICROSCOPY', count: 6800 },
        ]),
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method'],
        query: 'kinase',
        content_type: 'all',
      }),
      c,
    );
    expect(out.facets[0]?.missingValueCount).toBe(58304);
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('method');
    expect(notice).toContain('58304');
    expect(notice).toMatch(/44\.8%/);
  });

  it('discloses a record-level gap inside the experimental universe (#32)', async () => {
    // resolution under content_type "experimental": solution-NMR entries carry no
    // diffraction resolution, so the gap needs no computed model to appear.
    analyzeFacets.mockResolvedValue({
      total: 71862,
      facets: [
        {
          dimension: 'resolution',
          attribute: 'rcsb_entry_info.resolution_combined',
          buckets: [{ label: '1.5', count: 69155, rangeFrom: 1.5, rangeTo: 2.0 }],
        },
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['resolution'],
        query: 'kinase',
        content_type: 'experimental',
      }),
      c,
    );
    expect(String(getEnrichment(c).notice)).toMatch(/resolution.*2707/);
  });

  it('stays silent on a rounding-scale coverage gap (#32)', async () => {
    // method under content_type "experimental": 62 of 71862 (0.09%).
    analyzeFacets.mockResolvedValue({
      total: 71862,
      facets: [methodFacet([{ label: 'X-RAY DIFFRACTION', count: 71800 }])],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], content_type: 'experimental' }),
      c,
    );
    // The structural field is unconditional; only the prose is gated.
    expect(out.facets[0]?.missingValueCount).toBe(62);
    expect(getEnrichment(c)).not.toHaveProperty('notice');
  });

  it('reports zero gap when a multi-valued dimension over-counts the total (#32)', async () => {
    // An entry with two source organisms lands in two organism buckets, so the
    // bucket sum exceeds the total. Over-counting is not missing coverage.
    analyzeFacets.mockResolvedValue({
      total: 71862,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets: [
            { label: 'Homo sapiens', count: 50000 },
            { label: 'Escherichia coli', count: 34453 },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['organism'], content_type: 'experimental' }),
      c,
    );
    expect(out.facets[0]?.missingValueCount).toBe(0);
    expect(getEnrichment(c)).not.toHaveProperty('notice');
  });

  it('measures the coverage gap before the bucket cap slices the list (#32)', async () => {
    // 10 buckets of 100 = 1000 accounted for out of 1200; the cap keeps 2 of them.
    // A gap measured after the slice would read 1000, conflating the two conditions.
    const buckets = Array.from({ length: 10 }, (_, i) => ({ label: `m${i}`, count: 100 }));
    analyzeFacets.mockResolvedValue({ total: 1200, facets: [methodFacet(buckets)] });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], bucket_limit: 2 }),
      c,
    );
    expect(out.facets[0]?.buckets).toHaveLength(2);
    expect(out.facets[0]?.truncated).toBe(true);
    expect(out.facets[0]?.missingValueCount).toBe(200);
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('method was capped to the 2 highest-count buckets.');
    expect(notice).toContain('200');
    // The cap disclosure stays structurally separate from the coverage gap.
    expect(getEnrichment(c)).toMatchObject({ truncated: true });
  });

  it('measures a cross-tab child gap against its parent bucket (#32)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 130104,
      facets: [
        {
          dimension: 'polymer_type',
          attribute: 'rcsb_entry_info.polymer_composition',
          buckets: [
            {
              label: 'homomeric protein',
              count: 98505,
              child: {
                dimension: 'method',
                attribute: 'exptl.method',
                buckets: [{ label: 'X-RAY DIFFRACTION', count: 40903 }],
              },
            },
            {
              label: 'heteromeric protein',
              count: 19214,
              child: {
                dimension: 'method',
                attribute: 'exptl.method',
                buckets: [{ label: 'X-RAY DIFFRACTION', count: 18527 }],
              },
            },
          ],
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['polymer_type', 'method'],
        content_type: 'all',
      }),
      c,
    );
    expect(out.facets[0]?.missingValueCount).toBe(12385);
    expect(out.facets[0]?.buckets[0]?.child?.missingValueCount).toBe(57602);
    expect(out.facets[0]?.buckets[1]?.child?.missingValueCount).toBe(687);
    // The child dimension is aggregated into one advisory, not one per bucket.
    const notice = String(getEnrichment(c).notice);
    expect(notice.match(/method buckets/g)).toHaveLength(1);
    const text = (analyzeCollection.format!(out)[0] as { text: string }).text;
    expect(text).toContain('(57602 with no value)');
  });

  it('composes the coverage gap with the cap and predicted-scope notices (#32)', async () => {
    const buckets = Array.from({ length: 6 }, (_, i) => ({
      label: `org${i}`,
      count: 100,
      child: { dimension: 'method', attribute: 'exptl.method', buckets: [] },
    }));
    analyzeFacets.mockResolvedValue({
      total: 1200,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets,
        },
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['organism', 'method'],
        content_type: 'predicted',
        bucket_limit: 2,
      }),
      c,
    );
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('organism was capped to the 2 highest-count buckets.');
    expect(notice).toMatch(/method is empty under content_type "predicted"/i);
    expect(notice).toMatch(/organism buckets cover 600 of 1200/i);
  });

  it('carries the coverage gap on both consumption surfaces (#32)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 130104,
      facets: [methodFacet([{ label: 'X-RAY DIFFRACTION', count: 71800 }])],
    });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method'],
      query: 'kinase',
      content_type: 'all',
    })) as {
      structuredContent: { facets: Array<{ missingValueCount: number }>; notice?: string };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.facets[0]?.missingValueCount).toBe(58304);
    expect(String(result.structuredContent.notice)).toContain('58304');

    const [formatted, ...trailer] = result.content;
    expect(formatted?.text).toContain('**method** (58304 with no value)');
    // The notice reaches content[] as a separate trailing block, never content[0].
    expect(formatted?.text).not.toContain('buckets cover');
    expect(trailer.map((b) => b.text).join('\n')).toContain('58304');
  });

  it('reports the realized bucket total for a single-dimension breakdown (#36)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [
        methodFacet([
          { label: 'X-RAY DIFFRACTION', count: 800 },
          { label: 'EM', count: 200 },
        ]),
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(analyzeCollection.input.parse({ group_by: ['method'] }), c);
    expect(getEnrichment(c)).toMatchObject({ bucketsReturned: 2 });
  });

  it('counts parent and nested child buckets together for a cross-tab (#36)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [
        methodFacet([
          {
            label: 'X-RAY DIFFRACTION',
            count: 800,
            child: {
              dimension: 'release_year',
              attribute: 'rcsb_accession_info.initial_release_date',
              buckets: [
                { label: '2020', count: 400 },
                { label: '2021', count: 400 },
              ],
            },
          },
          {
            label: 'EM',
            count: 200,
            child: {
              dimension: 'release_year',
              attribute: 'rcsb_accession_info.initial_release_date',
              buckets: [{ label: '2021', count: 200 }],
            },
          },
        ]),
      ],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method', 'release_year'] }),
      c,
    );
    // 2 parent buckets + 3 child buckets — the size bucket_limit alone does not convey.
    expect(getEnrichment(c)).toMatchObject({ bucketsReturned: 5 });
  });

  it('reports the cap-reached cross-tab size as cap × (1 + cap) (#36)', async () => {
    // Both levels blow the cap: the response holds bucket_limit parents, each
    // carrying bucket_limit children — the multiplication the parameter name hides.
    const buckets = Array.from({ length: 8 }, (_, i) => ({
      label: `org${i}`,
      count: 100,
      child: {
        dimension: 'method',
        attribute: 'exptl.method',
        buckets: Array.from({ length: 8 }, (_, j) => ({ label: `m${j}`, count: 12 })),
      },
    }));
    analyzeFacets.mockResolvedValue({
      total: 800,
      facets: [
        {
          dimension: 'organism',
          attribute: 'rcsb_entity_source_organism.ncbi_scientific_name',
          buckets,
        },
      ],
    });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['organism', 'method'], bucket_limit: 3 }),
      c,
    );
    expect(out.facets[0]?.truncated).toBe(true);
    expect(out.facets[0]?.buckets[0]?.child?.truncated).toBe(true);
    expect(getEnrichment(c)).toMatchObject({ truncated: true, bucketsReturned: 12 });
    // Both capped positions are named; bucketsReturned counts the response (12).
    const notice = String(getEnrichment(c).notice);
    expect(notice).toContain('organism was capped to the 3 highest-count buckets.');
    expect(notice).toContain(
      'method (nested under organism) was capped to 3 buckets in 3 of the 3 organism buckets shown.',
    );
  });

  it('reports zero buckets for a zero-match scope (#36)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], query: 'zzzznotathing' }),
      c,
    );
    expect(getEnrichment(c)).toMatchObject({ bucketsReturned: 0 });
    // The realized-size field and the zero-match advisory coexist (#54).
    expect(String(getEnrichment(c).notice)).toMatch(/matched this scope/);
  });

  it('enriches nothing when the input is rejected before the upstream call (#36)', async () => {
    const c = ctx();
    await expect(
      analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: ['method', 'method'] }),
        c,
      ),
    ).rejects.toMatchObject({ data: { reason: 'duplicate_dimension' } });
    expect(getEnrichment(c)).not.toHaveProperty('bucketsReturned');
  });

  it('carries the realized bucket total on both consumption surfaces (#36)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [
        methodFacet([
          {
            label: 'X-RAY DIFFRACTION',
            count: 1000,
            child: {
              dimension: 'release_year',
              attribute: 'rcsb_accession_info.initial_release_date',
              buckets: [
                { label: '2020', count: 600 },
                { label: '2021', count: 400 },
              ],
            },
          },
        ]),
      ],
    });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method', 'release_year'],
    })) as {
      structuredContent: { bucketsReturned?: number };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.bucketsReturned).toBe(3);
    const [formatted, ...trailer] = result.content;
    // The realized total is agent context, not part of the rendered profile.
    expect(formatted?.text).not.toContain('bucketsReturned');
    expect(trailer.map((b) => b.text).join('\n')).toContain('bucketsReturned');
    expect(trailer.map((b) => b.text).join('\n')).toContain('3');
  });

  it('rejects the periods RCSB never accepted on a date histogram (#58)', () => {
    // Both fail upstream JSON-schema validation as an opaque HTTP 400; the enum
    // now names the accepted set at the boundary instead.
    for (const interval of ['month', 'quarter'] as const) {
      const parsed = analyzeCollection.input.safeParse({
        group_by: ['release_year'],
        interval,
      });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain('year');
      // The wire-visible text is the top-level issue message, which a union
      // reports as a bare "Invalid input" unless it names the accepted set.
      expect(parsed.error?.issues[0]?.message).toContain('"year"');
      expect(parsed.error?.issues[0]?.message).toContain('positive number');
    }
    expect(
      analyzeCollection.input.safeParse({ group_by: ['release_year'], interval: 'year' }).success,
    ).toBe(true);
  });

  it('bins a single histogram dimension at the requested interval (#51)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['resolution'], interval: 1 }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{ interval?: unknown }>;
    expect(spec?.interval).toBe(1);
  });

  it('routes the interval to a compatible nested child position (#51)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method', 'resolution'],
        query: 'kinase',
        interval: 1,
      }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{
      interval?: unknown;
      child?: { dimension: string; interval?: unknown };
    }>;
    expect(spec).not.toHaveProperty('interval'); // terms parent takes none
    expect(spec?.child).toMatchObject({ dimension: 'resolution', interval: 1 });
  });

  it('routes the "year" period to a date-histogram child position (#51)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method', 'release_year'], interval: 'year' }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{
      child?: { dimension: string; interval?: unknown };
    }>;
    expect(spec?.child).toMatchObject({ dimension: 'release_year', interval: 'year' });
  });

  it('gives the primary the interval when both dimensions can consume it (#51)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['resolution', 'molecular_weight'],
        interval: 1,
      }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{
      interval?: unknown;
      child?: { dimension: string; interval?: unknown };
    }>;
    expect(spec?.interval).toBe(1);
    // The child keeps its own default bin width rather than inheriting the override.
    expect(spec?.child).toMatchObject({ dimension: 'molecular_weight', interval: 50 });
  });

  it('rejects an interval no requested dimension can consume (#51)', async () => {
    for (const group_by of [['method'], ['method', 'organism']] as const) {
      analyzeFacets.mockClear();
      const result = (await runToolContract(analyzeCollection, {
        group_by: [...group_by],
        interval: 100,
      })) as ContractError;
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toMatchObject({
        code: -32602,
        data: {
          reason: 'interval_not_applicable',
          recovery: { hint: expect.stringContaining('resolution or molecular_weight') },
        },
      });
      expect(analyzeFacets).not.toHaveBeenCalled();
    }
  });

  it('rejects a period interval against histogram-only dimensions (#51)', async () => {
    // Type compatibility, not merely "not terms": resolution bins numerically.
    await expect(
      analyzeCollection.handler(
        analyzeCollection.input.parse({
          group_by: ['resolution', 'molecular_weight'],
          interval: 'year',
        }),
        ctx(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'interval_not_applicable' } });
    expect(analyzeFacets).not.toHaveBeenCalled();
  });

  it('names the requested dimensions in the interval rejection message (#51)', async () => {
    const err = await Promise.resolve(
      analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: ['method', 'organism'], interval: 100 }),
        ctx(),
      ),
    ).catch((e: Error) => e);
    expect((err as Error).message).toContain('method or organism');
    expect((err as Error).message).toContain('resolution, release_year, molecular_weight');
  });

  it('leaves a cross-tab with no interval on both defaults (#51)', async () => {
    analyzeFacets.mockResolvedValue({ total: 1, facets: [methodFacet([])] });
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method', 'release_year'] }),
      ctx(),
    );
    const [spec] = analyzeFacets.mock.calls[0]![1] as Array<{
      child?: { dimension: string; interval?: unknown };
    }>;
    expect(spec?.child).toMatchObject({ dimension: 'release_year', interval: 'year' });
  });

  it('notes a zero-match scope instead of returning a bare success (#54)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const c = ctx();
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], query: 'zzzz-no-such-protein-zzzz' }),
      c,
    );
    // Additive: the success shape is unchanged.
    expect(out.total).toBe(0);
    expect(out.facets).toEqual([{ dimension: 'method', buckets: [], missingValueCount: 0 }]);
    expect(getEnrichment(c)).toMatchObject({ bucketsReturned: 0 });
    const notice = String(getEnrichment(c).notice);
    expect(notice).toMatch(/^No experimental structures matched this scope/);
    expect(notice).toMatch(/Broaden or drop the query, organism, method, and max_resolution/);
    expect(notice).toMatch(/widen content_type to "all"/);
  });

  it('does not send an "all" caller to a scope that is already the widest (#54)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method'],
        query: 'zzzznotathing',
        content_type: 'all',
      }),
      c,
    );
    const notice = String(getEnrichment(c).notice);
    expect(notice).toMatch(/already the widest scope/);
    expect(notice).not.toMatch(/widen content_type/);
  });

  it('attributes a zero-match scope to the scope, not the content type (#54)', async () => {
    // A blind dimension under predicted content would normally get the #27
    // fragment; at total 0 the empty scope is the real cause and takes precedence.
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({
        group_by: ['method', 'resolution'],
        query: 'zzzznotathing',
        content_type: 'predicted',
      }),
      c,
    );
    const notice = String(getEnrichment(c).notice);
    expect(notice).toMatch(/^No predicted models matched this scope/);
    expect(notice).not.toMatch(/computed models carry no experimental/);
  });

  it('carries the zero-match notice on both consumption surfaces (#54)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method'],
      query: 'zzzz-no-such-protein-zzzz',
    })) as {
      structuredContent: { total: number; bucketsReturned?: number; notice?: string };
      content: Array<{ type: string; text: string }>;
    };

    expect(result.structuredContent.total).toBe(0);
    expect(result.structuredContent.bucketsReturned).toBe(0);
    expect(String(result.structuredContent.notice)).toMatch(/matched this scope/);
    const [formatted, ...trailer] = result.content;
    expect(formatted?.text).toContain('Collection profile — 0 entries');
    expect(trailer.map((b) => b.text).join('\n')).toMatch(/matched this scope/);
  });

  it('explains a one-word organism scope that matched nothing on both surfaces (#86)', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const result = (await runToolContract(analyzeCollection, {
      group_by: ['method'],
      organism: 'Influenza',
    })) as { structuredContent: { notice?: string }; content: Array<{ text: string }> };

    const advice = 'organism "Influenza" matches only a taxon with exactly that name';
    expect(String(result.structuredContent.notice)).toMatch(/^No experimental structures matched/);
    expect(String(result.structuredContent.notice)).toContain(advice);
    expect(result.content.map((b) => b.text).join('\n')).toContain(advice);
  });

  it.each([
    [{ organism: 'Influenza A virus' }, 0],
    [{ organism: '11320' }, 0],
    [{ organism: 'Influenza' }, 12],
  ])('adds no one-word organism advice for %j over %i entries', async (scope, total) => {
    analyzeFacets.mockResolvedValue({
      total,
      facets: [methodFacet(total > 0 ? [{ label: 'X-RAY DIFFRACTION', count: total }] : [])],
    });
    const c = ctx();
    await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'], ...scope }),
      c,
    );
    expect(String(getEnrichment(c).notice)).not.toContain('matches only a taxon');
  });

  it('adds no zero-match notice when the scope did match (#54)', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [methodFacet([{ label: 'X-RAY DIFFRACTION', count: 1000 }])],
    });
    const c = ctx();
    await analyzeCollection.handler(analyzeCollection.input.parse({ group_by: ['method'] }), c);
    expect(getEnrichment(c)).not.toHaveProperty('notice');
  });

  it('output conforms to the declared schema', async () => {
    analyzeFacets.mockResolvedValue({
      total: 1000,
      facets: [methodFacet([{ label: 'X-RAY DIFFRACTION', count: 800 }])],
    });
    const out = await analyzeCollection.handler(
      analyzeCollection.input.parse({ group_by: ['method'] }),
      ctx(),
    );
    expect(out).toEqual(expect.schemaMatching(analyzeCollection.output));
  });

  it('format() explains a dimension that aggregated to nothing (#26)', () => {
    const text = (
      analyzeCollection.format!({
        total: 1081,
        facets: [{ dimension: 'method', buckets: [], missingValueCount: 1081 }],
      })[0] as {
        text: string;
      }
    ).text;
    expect(text).toContain('**method**');
    expect(text).toMatch(/no data/i);
    expect(text.trimEnd().endsWith('**method**')).toBe(false);
  });

  it('format() renders the total and per-bucket lines', () => {
    const blocks = analyzeCollection.format!({
      total: 1000,
      facets: [
        {
          dimension: 'method',
          missingValueCount: 200,
          buckets: [{ label: 'X-RAY DIFFRACTION', count: 800 }],
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Collection profile — 1000 entries');
    expect(text).toContain('**method**');
    expect(text).toContain('- X-RAY DIFFRACTION: 800');
  });
});

describe('protein_analyze_collection method and organism scope (#86)', () => {
  type Result = {
    isError?: boolean;
    structuredContent: Partial<ContractError['structuredContent']> & { notice?: string };
    content: Array<{ type: string; text: string }>;
  };
  const run = async (input: z.input<typeof analyzeCollection.input>) =>
    (await runToolContract(analyzeCollection, input)) as Result;
  const allText = (result: Result) => result.content.map((b) => b.text).join('\n');

  /** Run the real query builder on the forwarded scope, as the real facet call does before posting. */
  const buildThenReturn = (result: unknown) =>
    analyzeFacets.mockImplementation(async (params: StructureSearchParams) => {
      buildQuery(params);
      return result;
    });

  it('rejects an unknown method with its declared recovery on both surfaces', async () => {
    buildThenReturn({ total: 0, facets: [methodFacet([])] });
    const result = await run({ group_by: ['method'], method: 'cryo-ET' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      code: -32602,
      data: { reason: 'unknown_method', recovery: { hint: expect.stringMatching(/alias/) } },
    });
    const text = allText(result);
    expect(text).toContain('unknown_method');
    expect(text).toContain('"cryo-ET"');
    expect(text).toContain('SOLID-STATE NMR');
  });

  it('passes a method alias through for the query builder to resolve', async () => {
    buildThenReturn({ total: 14944, facets: [methodFacet([])] });
    const result = await run({ group_by: ['method'], method: 'NMR' });
    expect(result.isError).not.toBe(true);
    expect(analyzeFacets.mock.calls[0]?.[0]).toMatchObject({ method: 'NMR' });
  });

  it('lists the accepted methods and organism forms in the input descriptions', () => {
    const { method, organism } = analyzeCollection.input.shape;
    for (const value of ['X-RAY DIFFRACTION', 'SOLID-STATE NMR', 'THEORETICAL MODEL', 'cryo-EM']) {
      expect(method.description).toContain(value);
    }
    expect(organism.description).toMatch(/common name/);
    expect(organism.description).toMatch(/taxon ID/);
  });

  it.each([
    [{ method: 'X-RAY DIFFRACTION' }, 'experimental method', 'method matches'],
    [{ max_resolution: 2 }, 'resolution', 'max_resolution matches'],
    [
      { method: 'cryo-EM', max_resolution: 3 },
      'experimental method or resolution',
      'method and max_resolution match',
    ],
  ] as const)(
    'explains why a %o scope matches no computed model, on both surfaces',
    async (filter, lacking, named) => {
      buildThenReturn({ total: 0, facets: [methodFacet([])] });
      const result = await run({ group_by: ['organism'], ...filter, content_type: 'predicted' });
      const notice = String(result.structuredContent.notice);
      expect(notice).toMatch(/^No predicted models matched this scope/);
      expect(notice).toContain(`computed models carry no ${lacking}`);
      expect(notice).toContain(`so ${named} nothing under content_type "predicted"`);
      expect(notice).not.toMatch(/Broaden or drop the query/);
      expect(allText(result)).toContain(`computed models carry no ${lacking}`);
    },
  );

  it('keeps the predicted zero-match notice for a scope with no method or resolution', async () => {
    analyzeFacets.mockResolvedValue({ total: 0, facets: [methodFacet([])] });
    const result = await run({
      group_by: ['organism'],
      organism: 'zzzz',
      content_type: 'predicted',
    });
    // The predicted scope advice leads; a one-word organism adds its own (#86).
    expect(result.structuredContent.notice).toBe(
      'No predicted models matched this scope, so every requested dimension aggregated to nothing. Broaden or drop the query, organism, method, and max_resolution filters, or widen content_type to "all" to include experimental structures. organism "zzzz" matches only a taxon with exactly that name, scientific or NCBI common (such as "human"), never a word inside a longer name; for a species, pass its full name (such as "Zika virus") or its NCBI taxon ID.',
    );
  });

  it('keeps the experimental and all zero-match notices for the same scope', async () => {
    for (const [content_type, expected] of [
      [
        'experimental',
        'No experimental structures matched this scope, so every requested dimension aggregated to nothing. Broaden or drop the query, organism, method, and max_resolution filters, or widen content_type to "all" to include computed models.',
      ],
      [
        'all',
        'No structures matched this scope in either the experimental or computed-model universe — content_type "all" is already the widest scope. Broaden or drop the query, organism, method, and max_resolution filters.',
      ],
    ] as const) {
      buildThenReturn({ total: 0, facets: [methodFacet([])] });
      const result = await run({
        group_by: ['organism'],
        method: 'EPR',
        max_resolution: 1,
        content_type,
      });
      expect(result.structuredContent.notice).toBe(expected);
    }
  });
});

describe('protein_analyze_collection under the 50 s call budget, through the real service', () => {
  const SEARCH = 'https://search.test';
  const real = new RcsbService(
    {} as never,
    {} as never,
    {
      rcsbSearchBaseUrl: SEARCH,
      rcsbDataBaseUrl: 'https://data.test',
      rcsbFilesBaseUrl: 'https://files.test',
    } as never,
  );
  type Result = {
    isError?: boolean;
    structuredContent: { error?: { code: number; message: string } };
    content: Array<{ type: string; text?: string }>;
  };
  const textOf = (result: Result) => result.content.map((b) => b.text ?? '').join('\n');

  let http: FetchMockHarness | undefined;
  /** Facet requests that reached the fake Search API. */
  let requests = 0;

  /** A facet request that never answers: it rejects only once its request aborts. */
  const hang = (req: Request) =>
    new Promise<Response>((_, reject) => {
      if (req.signal.aborted) reject(req.signal.reason);
      req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
    });
  /** Answer the Search API's facet POST with `respond`, counting each request. */
  const serve = (respond: (req: Request) => Promise<Response>) => {
    http?.restore();
    http = createFetchMock([
      {
        method: 'POST',
        match: (req) => {
          const url = new URL(req.url);
          return url.origin === SEARCH && url.pathname === '/rcsbsearch/v2/query';
        },
        respond: (req) => {
          requests++;
          return respond(req);
        },
      },
    ]);
    http.install();
  };

  beforeEach(() => {
    requests = 0;
    analyzeFacets.mockImplementation((...args: Parameters<RcsbService['analyzeFacets']>) =>
      real.analyzeFacets(...args),
    );
  });
  afterEach(() => {
    http?.restore();
    http = undefined;
    analyzeFacets.mockReset();
    vi.useRealTimers();
  });

  it('settles a hung facet request at the budget as a Timeout on both surfaces, across its retries', async () => {
    vi.useFakeTimers();
    serve(hang);
    const caller = new AbortController();
    let settled = false;
    const pending = runToolContract(
      analyzeCollection,
      { group_by: ['method', 'release_year'] },
      { context: { signal: caller.signal } },
    ).finally(() => {
      settled = true;
    });

    // The request's own 30 s timeout fires first; the retry it earns is still in
    // flight when the call budget runs out.
    await vi.advanceTimersByTimeAsync(49_999);
    expect(settled).toBe(false);
    expect(requests).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);

    const result = (await pending) as Result;
    expect(result.isError).toBe(true);
    const message =
      'fetch POST https://search.test/…: Upstream requests for this call ran past the 50 s budget.';
    expect(result.structuredContent.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message,
    });
    expect(textOf(result)).toContain(message);
    // The budget stops the call through a derived signal; the caller's stays live.
    expect(caller.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with the caller's cancellation from a facet request in flight, on both surfaces", async () => {
    /** Abort `controller` once the facet request under test is in flight. */
    const cancelInFlight = (controller: AbortController) =>
      serve((req) => {
        controller.abort();
        return hang(req);
      });

    const direct = new AbortController();
    cancelInFlight(direct);
    await expect(
      analyzeCollection.handler(
        analyzeCollection.input.parse({ group_by: ['method'] }),
        createMockContext({ errors: analyzeCollection.errors, signal: direct.signal }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: expect.stringContaining('was aborted'),
    });

    const contract = new AbortController();
    cancelInFlight(contract);
    const result = (await runToolContract(
      analyzeCollection,
      { group_by: ['method'] },
      { context: { signal: contract.signal } },
    )) as Result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: expect.stringContaining('was aborted'),
    });
    expect(textOf(result)).toContain('was aborted');
    // One request per call: the cancellation is never retried.
    expect(requests).toBe(2);
  });
});
