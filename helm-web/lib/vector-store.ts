/**
 * Vector storage on Supabase pgvector (replaces Qdrant Cloud).
 *
 * Schema: supabase/pgvector.sql — three tables (item_embeddings,
 * transcript_chunks, document_chunks) holding halfvec(3072) Gemini embeddings,
 * plus three search functions (match_items, match_transcript_chunks,
 * match_document_chunks). RLS is on with no policies and the functions are
 * revoked from anon/authenticated, so only server code using the
 * service-role key can read or write vectors.
 *
 * Scores are cosine similarity in 0..1 (1 - cosine distance), the same scale
 * Qdrant returned, so the existing thresholds (0.7 dependency, 0.85
 * contradiction, 0.88 cross-project) keep their meaning.
 *
 * Unlike the old Qdrant payloads, item metadata (review_state, owner,
 * meeting title) is read live from items/meetings at query time, so an item
 * a reviewer later quarantines drops out of search immediately.
 */
import { createClient } from "@supabase/supabase-js";
import { withRetry } from "@/lib/retry";

function db() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

// supabase-js reports failures (including network drops, "fetch failed") as
// a returned `error`, not a throw. Convert to a throw and retry transient
// ones, so a single dropped connection doesn't silently lose vectors.
async function call<T>(
  label: string,
  fn: () => PromiseLike<{ data: T | null; error: { message: string } | null }>
): Promise<T | null> {
  return withRetry(
    async () => {
      const { data, error } = await fn();
      if (error) throw new Error(`${label}: ${error.message}`);
      return data;
    },
    { label, delaysMs: [1_000, 3_000, 8_000] }
  );
}

// pgvector parses the JSON-array text form ('[0.1,0.2,...]') into halfvec.
const toVec = (v: number[]) => JSON.stringify(v);

export type ItemMatch = {
  item_id: string;
  text: string;
  type: string;
  owner: string | null;
  meeting_id: string | null;
  meeting_title: string | null;
  project_id: string | null;
  trust_score: number | null;
  review_state: string | null;
  supersedes_hint: string | null;
  score: number;
};

export type ChunkMatch = {
  meeting_id: string;
  meeting_title: string | null;
  chunk_index: number;
  chunk_text: string;
  start_time: number | null;
  end_time: number | null;
  project_id: string | null;
  score: number;
};

export type DocumentMatch = {
  document_id: string;
  document_name: string | null;
  chunk_text: string;
  project_id: string | null;
  score: number;
};

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Store (or replace) the embedding for each item. Never pass quarantined items. */
export async function upsertItemEmbeddings(
  rows: Array<{ item_id: string; embedding: number[] }>
): Promise<void> {
  if (rows.length === 0) return;
  const payload = rows.map((r) => ({ item_id: r.item_id, embedding: toVec(r.embedding) }));
  await call("item_embeddings upsert", () =>
    db().from("item_embeddings").upsert(payload, { onConflict: "item_id" })
  );
}

export async function upsertTranscriptChunks(
  rows: Array<{
    meeting_id: string;
    project_id: string | null;
    chunk_index: number;
    chunk_text: string;
    start_time: number | null;
    end_time: number | null;
    embedding: number[];
  }>
): Promise<void> {
  if (rows.length === 0) return;
  const payload = rows.map((r) => ({ ...r, embedding: toVec(r.embedding) }));
  await call("transcript_chunks upsert", () =>
    db().from("transcript_chunks").upsert(payload, { onConflict: "meeting_id,chunk_index" })
  );
}

export async function upsertDocumentChunks(
  rows: Array<{
    document_id: string;
    project_id: string | null;
    chunk_index: number;
    chunk_text: string;
    embedding: number[];
  }>
): Promise<void> {
  if (rows.length === 0) return;
  const payload = rows.map((r) => ({ ...r, embedding: toVec(r.embedding) }));
  await call("document_chunks upsert", () =>
    db().from("document_chunks").upsert(payload, { onConflict: "document_id,chunk_index" })
  );
}

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

/** Nearest items. Quarantined items are excluded unless asked otherwise. */
export async function searchItems(
  embedding: number[],
  opts: { topK?: number; projectId?: string; includeQuarantined?: boolean } = {}
): Promise<ItemMatch[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await call<any[]>("match_items", () =>
    db().rpc("match_items", {
      query_embedding: toVec(embedding),
      match_count: opts.topK ?? 10,
      filter_project: opts.projectId ?? null,
      exclude_quarantined: !opts.includeQuarantined,
    })
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((r: any) => ({
    item_id: r.item_id,
    text: r.item_text ?? "",
    type: r.item_type ?? "",
    owner: r.owner,
    meeting_id: r.meeting_id,
    meeting_title: r.meeting_title,
    project_id: r.project_id,
    trust_score: r.trust_score,
    review_state: r.review_state,
    supersedes_hint: r.supersedes_hint,
    score: Number(r.similarity) || 0,
  }));
}

export async function searchTranscriptChunks(
  embedding: number[],
  opts: { topK?: number; projectId?: string } = {}
): Promise<ChunkMatch[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await call<any[]>("match_transcript_chunks", () =>
    db().rpc("match_transcript_chunks", {
      query_embedding: toVec(embedding),
      match_count: opts.topK ?? 5,
      filter_project: opts.projectId ?? null,
    })
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((r: any) => ({ ...r, score: Number(r.similarity) || 0 }));
}

export async function searchDocumentChunks(
  embedding: number[],
  opts: { topK?: number; projectId?: string } = {}
): Promise<DocumentMatch[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await call<any[]>("match_document_chunks", () =>
    db().rpc("match_document_chunks", {
      query_embedding: toVec(embedding),
      match_count: opts.topK ?? 4,
      filter_project: opts.projectId ?? null,
    })
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((r: any) => ({ ...r, score: Number(r.similarity) || 0 }));
}

/** For /api/settings/health: are the vector tables reachable, and how full? */
export async function vectorStoreHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const client = db();
    const counts: string[] = [];
    for (const t of ["item_embeddings", "transcript_chunks", "document_chunks"]) {
      const { count, error } = await client.from(t).select("*", { count: "exact", head: true });
      if (error) return { ok: false, detail: `${t}: ${error.message}` };
      counts.push(`${t}=${count ?? 0}`);
    }
    return { ok: true, detail: counts.join(", ") };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : "unreachable" };
  }
}
