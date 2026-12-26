/**
 * @fileoverview Domain types for the RCSB service — normalized shapes the tools
 * consume, decoupled from the raw Search/GraphQL payloads. Optional fields mirror
 * real upstream sparsity (missing = unknown, never fabricated).
 * @module services/rcsb/types
 */

/**
 * A single search hit before metadata enrichment. The alignment fields come from
 * the mmseqs2 `match_context` of a sequence search and are set one by one, only
 * where upstream sent the value: a hit of any other search, or a sequence hit
 * with no context, carries none of them.
 */
export interface SearchHit {
  /** Alignment length in columns, gaps included. */
  alignmentLength?: number;
  /** Bit score of the alignment. */
  bitscore?: number;
  /** Alignment E-value. */
  evalue?: number;
  /** Identifier (PDB entry ID, polymer-entity ID, or chem-comp ID per return type). */
  id: string;
  /** Sequence identity 0–1 over the alignment, rounded to 4 decimal places. */
  identity?: number;
  /** Last aligned query residue, 1-based, inclusive. */
  queryEnd?: number;
  /** First aligned query residue, 1-based, inclusive. */
  queryStart?: number;
  /**
   * RCSB relevance score — a rank within the result set (a sequence search
   * min–max rescales bit scores across it), not a similarity measure.
   */
  score: number;
  /** Last aligned residue of the hit sequence, 1-based, inclusive. */
  targetEnd?: number;
  /** Residue count of the hit sequence the target range indexes into. */
  targetLength?: number;
  /** First aligned residue of the hit sequence, 1-based, inclusive. */
  targetStart?: number;
}

/** One facet bucket; `child` present only for multidimensional (nested) facets. */
export interface FacetBucket {
  /**
   * The single nested sub-facet for a multidimensional cross-tab. A facet spec
   * carries at most one child and the request builder sends exactly one nested
   * facet, so a bucket is never cross-tabbed by more than one dimension. Present
   * whenever a child dimension was requested — with an empty bucket list when the
   * scope carries no value for it (computed models have no experimental method),
   * so the shape reflects what was asked for rather than dropping the dimension.
   */
  child?: FacetDimension;
  /** Count of entries in the bucket. */
  count: number;
  /** Bucket label (category value, numeric bin start, or period). */
  label: string;
  /**
   * Inclusive lower bound of a numeric histogram bin (= `Number(label)`). Present
   * only for numeric histogram facets (resolution, molecular_weight); absent for
   * term and date-period facets.
   */
  rangeFrom?: number;
  /**
   * Exclusive upper bound of a numeric histogram bin (`rangeFrom + bin interval`).
   * Uses the facet's fixed bin width, not the next bucket's label — the histogram
   * omits empty bins, so consecutive labels are not necessarily one interval apart.
   */
  rangeTo?: number;
}

/** A facet dimension and its buckets. */
export interface FacetDimension {
  /** RCSB attribute path the dimension aggregates on. */
  attribute: string;
  /** Aggregation buckets, count-descending for terms / order-preserving for histograms. */
  buckets: FacetBucket[];
  /** Friendly dimension name (e.g. `method`, `organism`, `release_year`). */
  dimension: string;
  /** True when buckets were capped by the per-dimension limit. */
  truncated?: boolean;
}

/** Result of a structure search. */
export interface SearchResult {
  /** Optional facet breakdown when requested. */
  facets?: FacetDimension[];
  /** The current page of hits. */
  hits: SearchHit[];
  /**
   * Residue count of the query sequence the hits' query ranges index into —
   * constant within one sequence search. Absent when no hit carried a context.
   */
  queryLength?: number;
  /** Total matches upstream (before pagination); for a merged search, the answered universes' sum. */
  total: number;
  /**
   * How each content universe's search fared — present on every sequence
   * search, which searches each universe on its own. Absent otherwise.
   */
  universes?: UniverseOutcome[];
}

/**
 * One content universe's share of a sequence search. Under both universes one
 * search can fail while the other answers; the result then holds only the
 * answered universe's hits, total, and facets.
 */
export type UniverseOutcome =
  | { contentType: ContentType; status: 'answered'; total: number }
  | { contentType: ContentType; status: 'failed' };

/** A modeled polymer (protein/nucleic) entity within an entry. */
export interface PolymerEntityMeta {
  /**
   * Author-assigned chain IDs (`auth_asym_id`) for this entity — the namespace
   * `protein_get_annotations.chain` consumes. Absent when upstream omits it.
   */
  authAsymIds?: string[];
  /** Free-text description (e.g. "Hemoglobin subunit alpha"). */
  description?: string;
  /** Entity identifier (e.g. `4HHB_1`). */
  entityId: string;
  /**
   * mmCIF `label_asym_id` chain IDs for this entity — the namespace
   * `protein_compare_structures.chain` consumes. Unrelated to `authAsymIds` by any
   * transformation, though the two coincide for many entries.
   */
  labelAsymIds?: string[];
  /**
   * Distinct named source organisms, in upstream source order. A chimeric entity
   * lists each fused source (2RH1_1: Homo sapiens, Tequatrovirus T4). Absent when
   * upstream names none.
   */
  organisms?: string[];
  /** One-letter canonical sequence (present only when explicitly requested). */
  sequence?: string;
  /** Residue count of the sample sequence. */
  sequenceLength?: number;
}

/**
 * One polymer entity's UniProt cross-reference: the chains it covers and the
 * mapped accession. `resolveUniprotEntities` returns them in entity-number order.
 */
export interface UniProtXref {
  /** UniProt accession this entity maps to. */
  accession: string;
  /** Author chain IDs (auth_asym_id) this entity covers (e.g. ["A", "C"]). */
  chains: string[];
  /** Polymer entity description (e.g. "Hemoglobin subunit alpha"). */
  proteinName?: string;
}

/** A protein polymer entity of a PDB entry, as the sequence lookup reports it. */
export interface ProteinEntitySummary {
  /** Author chain IDs (`auth_asym_id`) the entity covers; empty when upstream lists none. */
  chains: string[];
  /** Polymer entity ID (e.g. `4HHB_2`). */
  entityId: string;
  /** Residue count of the entity's canonical one-letter sequence. */
  length: number;
}

/**
 * What a PDB entry yields as a sequence-search query, judged over its protein
 * polymer entities (DNA and RNA never qualify) in entity-number order:
 * - `found` — the selected entity and its sequence, plus the entry's other
 *   protein entities;
 * - `chain_not_found` — no protein entity covers the requested author chain;
 *   `proteinEntities` lists every protein entity;
 * - `no_protein` — the entry holds no protein entity with a sequence;
 * - `entry_not_found` — RCSB has no such entry.
 */
export type EntrySequence =
  | {
      entity: ProteinEntitySummary;
      kind: 'found';
      otherEntities: ProteinEntitySummary[];
      sequence: string;
    }
  | { kind: 'chain_not_found'; proteinEntities: ProteinEntitySummary[] }
  | { kind: 'no_protein' }
  | { kind: 'entry_not_found' };

/** A bound non-polymer (ligand) component within an entry. */
export interface LigandMeta {
  /**
   * Author chain IDs (`auth_asym_id`) the depositor assigned this component's
   * instances to. Internal: `structures_with_ligand` matches it against
   * {@link PolymerEntityMeta.authAsymIds} to name the host entities; the shared
   * ligand output schema leaves it out, so it never reaches a response.
   */
  authAsymIds?: string[];
  /** Chemical component ID (e.g. `HEM`, `STI`). */
  compId: string;
  /** Molecular formula when available. */
  formula?: string;
  /** Formula weight of this component in Da. */
  formulaWeight?: number;
  /** Chemical name when available. */
  name?: string;
}

/** A deposited part of a BIRD molecule. Only a non-polymer can select pocket contacts. */
export interface BirdEntity {
  compId?: string;
  entityId?: string;
  form: 'polymer' | 'nonpolymer' | 'branched';
}

/** Normalized entry-level metadata from the GraphQL batch. */
export interface EntryMeta {
  /** Entities matching the requested BIRD ID, when reported. */
  birdEntities?: BirdEntity[];
  /**
   * The modelling provider's own ID for a computed model (e.g. `AF-P69905-F1`,
   * `ma-asfv-asfvg-001`) — the key its coordinate files are published under.
   * Absent for experimental entries.
   */
  computedModelEntryId?: string;
  /**
   * Modelling provider display name when this ID is a computed structure model
   * (`AF_*` / `MA_*`) rather than an experimental entry — e.g. "AlphaFold DB",
   * "ModelArchive". Absent for experimental entries. RCSB serves both universes
   * through the same entry endpoint, so this is what separates them.
   */
  computedModelProvider?: string;
  /** PDB entry ID. */
  id: string;
  /** Bound ligands (non-polymer entities), in entity-number order. */
  ligands: LigandMeta[];
  /** Experimental method(s) (e.g. ["X-RAY DIFFRACTION"]). */
  methods?: string[];
  /** Deposited structure molecular weight (kDa). */
  molecularWeight?: number;
  /**
   * Distinct source organisms across the polymer entities, in entity-number
   * order (each entity's own sources in upstream order). Empty when none is named.
   */
  organisms: string[];
  /**
   * Whether the archive publishes a legacy PDB-format file for this entry —
   * `false` for large entries archived as mmCIF only. Absent when the record
   * reports no value (computed models).
   */
  pdbFormatCompatible?: boolean;
  /** Modeled polymer entities, in entity-number order. */
  polymerEntities: PolymerEntityMeta[];
  /** Initial release date (ISO 8601). */
  releaseDate?: string;
  /** Best resolution in Å when applicable. */
  resolution?: number;
  /** Structure title. */
  title?: string;
}

/** Coordinate-file download URLs by format; a format with no working file is absent. */
export interface CoordinateUrls {
  /** Binary CIF. */
  bcif?: string;
  /** mmCIF. */
  cif?: string;
  /** Legacy PDB format. */
  pdb?: string;
}

/**
 * One polymer residue (an amino acid, or a nucleotide where the ligand binds
 * DNA or RNA) lining a ligand's binding pocket, in both numbering namespaces.
 * `asymId`/`seqId` are mmCIF label identifiers; `authAsymId`/`authSeqId` are the
 * depositor's (author) identifiers. The two are related by no fixed offset —
 * 1IEP label THR93 is author THR315.
 */
export interface BindingResidue {
  /** mmCIF `label_asym_id` of the residue's chain. */
  asymId: string;
  /** Author chain ID (`auth_asym_id`), from the entry's per-instance chain pairs. */
  authAsymId?: string;
  /** Author residue number (`auth_seq_id`). */
  authSeqId?: number;
  /** Contact distance to the ligand in Å. */
  distance?: number;
  /** Residue chemical component ID (e.g. `ASP`). */
  residueCompId: string;
  /** mmCIF `label_seq_id` — position in the entity sequence. */
  seqId?: number;
}

/** A ligand instance and the residues lining its pocket. */
export interface BindingSite {
  /** Ligand instance author chain ID (`auth_asym_id`). */
  ligandAsymId?: string;
  /** Ligand instance author residue number (`auth_seq_id`). */
  ligandAuthSeqId?: number;
  /** Ligand chemical component ID. */
  ligandCompId: string;
  /** Interacting polymer residues (amino acids or nucleotides), nearest first. */
  residues: BindingResidue[];
}

/**
 * A ligand deposited as a polymer entity carrying a BIRD (Biologically
 * Interesting molecule Reference Dictionary) ID, such as a peptide-like
 * inhibitor (1CWA_2, cyclosporin A). RCSB computes pocket contacts for
 * non-polymer instances only, so such a ligand never has a binding site.
 */
export interface PolymerLigand {
  /** Author chain IDs (`auth_asym_id`) of the entity's instances. Absent when upstream omits them. */
  authAsymIds?: string[];
  /** Entity description (e.g. `CYCLOSPORIN A`). Absent when upstream omits it. */
  description?: string;
  /** Polymer entity ID (e.g. `1CWA_2`). */
  entityId: string;
  /** BIRD ID (e.g. `PRD_000142`). */
  prdId: string;
}

/**
 * A bound non-polymer component carrying a BIRD ID (`prd_id`), pairing the
 * BIRD ID with its selectable CCD component ID (`compId`).
 */
export interface NonpolymerBirdComponent {
  /** CCD component ID (e.g. `QUI`, `0G6`) selectable in `binding_site`. */
  compId: string;
  /** BIRD ID (e.g. `PRD_000491`). */
  prdId: string;
}

/**
 * An entry's binding sites, read from one GraphQL response:
 * - `found` — the ligand instances (of the requested component, when one is
 *   named) with pocket contacts, in paging order;
 * - `no_contacts` — no such instance has contacts; `heldComponents` names every
 *   bound non-polymer component the entry holds, `nonpolymerBirdComponents`
 *   maps bound non-polymer components carrying a BIRD ID (deduplicated), and
 *   `polymerLigands` names its BIRD polymer entities, each in entity-number order;
 * - `entry_not_found` — RCSB has no current entry under the ID (obsoleted,
 *   unreleased, or never assigned: the response does not say which).
 */
export type EntryBindingSites =
  | { kind: 'found'; sites: BindingSite[] }
  | {
      heldComponents: string[];
      kind: 'no_contacts';
      nonpolymerBirdComponents: NonpolymerBirdComponent[];
      polymerLigands: PolymerLigand[];
    }
  | { kind: 'entry_not_found' };

/** Candidate chemical components for a name or formula search. */
export interface ChemCompMatches {
  /** Candidate component IDs pulled from the search, in upstream order. */
  ids: string[];
  /** Total components upstream matched, which can exceed `ids.length`. */
  total: number;
}

/** Chemical-component metadata for a ligand. */
export interface ChemComp {
  /** Component ID (e.g. `STI`). */
  compId: string;
  /** Molecular formula. */
  formula?: string;
  /** Formula weight (Da). */
  formulaWeight?: number;
  /** InChIKey when available. */
  inchikey?: string;
  /** Chemical name. */
  name?: string;
  /** Isomeric SMILES when available. */
  smiles?: string;
  /** Component type (e.g. "non-polymer"). */
  type?: string;
}

/** One structure universe RCSB can scope results to. */
export type ContentType = 'experimental' | 'computational';

/** Inputs to a structure search (shared by search + analyze tools). */
export interface StructureSearchParams {
  /**
   * Result content universes, sent as `results_content_type`. Pass both members
   * for a union — omitting the field is NOT a union upstream, it is RCSB's
   * experimental-only default, which drops every computed model.
   */
  contentType?: ContentType[];
  /**
   * Chemical component ID of a bound ligand (any letter case): keeps entries
   * holding the component as a non-polymer entity.
   */
  ligand?: string;
  /** Page size. */
  limit?: number;
  /** Max E-value for a sequence query. */
  maxEvalue?: number;
  /** Maximum resolution in Å. */
  maxResolution?: number;
  /**
   * Experimental method filter: one of the `exptl.method` values or an alias
   * (`cryo-EM`, `X-ray`, `NMR`, …), any letter case. Any other value makes
   * `buildQuery` throw `unknown_method`.
   */
  method?: string;
  /** Minimum sequence identity (0–1) for a sequence query. */
  minIdentity?: number;
  /**
   * Source organism filter: a scientific name, an NCBI common name, or an
   * all-digit NCBI taxon ID. Matches the named taxon and every taxon under it.
   */
  organism?: string;
  /** Protein sequence (one-letter) for an mmseqs2 search. */
  sequence?: string;
  /** Page offset. */
  start?: number;
  /** Free-text query. */
  text?: string;
}
