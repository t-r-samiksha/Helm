import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { extractionAgent } from "@/lib/mastra/agents/extraction-agent";
import { google } from "@ai-sdk/google";
import { embed, embedMany } from "ai";
import { z } from "zod";
import { addSpeakerLabels, applySpeakerTimeline, whisperSegments } from "@/lib/diarize";
import { ExtractionResultSchema } from "@/lib/mastra/schemas/item.schema";
import { scoreExtraction } from "@/lib/mastra/scorers/extraction-scorers";
import { GENERATION_MODEL_NAME } from "@/lib/model";
import { withLLMTrace } from "@/lib/observability";
import { checkRateLimit, sanitizeInput } from "@/lib/security";
import { withRetry } from "@/lib/retry";
import { chunkTranscript } from "@/lib/transcript-chunks";
import {
  searchItems,
  upsertItemEmbeddings,
  upsertTranscriptChunks,
} from "@/lib/vector-store";

// This route runs many sequential LLM + Enkrypt + vector-store calls, so it needs a
// long execution window. Vercel Hobby caps at 60s; Pro/Enterprise honour up to
// 300s. On a platform without a hard cap (e.g. Railway) it runs to completion.
export const runtime = "nodejs";
export const maxDuration = 300;

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const ENKRYPT_KEY = process.env.ENKRYPT_API_KEY!;
const ENKRYPT_BASE = "https://api.enkryptai.com";
const PROJECT_ID = "a1b2c3d4-0000-0000-0000-000000000001";
const embeddingModel = google.textEmbeddingModel("gemini-embedding-001");

// The extraction agent (the only LLM call in this pipeline) is shared with
// live recordings and the eval runner — see lib/mastra/agents/extraction-agent.ts.
// It's plain prompted JSON generation, not tool-calling; see lib/model.ts for
// why the pipeline is sequential code rather than an LLM-orchestrated agent.

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
async function enkryptPost(path: string, body: unknown) {
  // Enkrypt enforces a per-minute rate limit (429); a meeting with many items
  // makes ~4 calls per item, so retry transient failures instead of failing
  // the whole upload.
  return withRetry(
    async () => {
      const res = await fetch(ENKRYPT_BASE + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: ENKRYPT_KEY },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        // Surface the actual Enkrypt error body, not just the status — a 400 here
        // tells you exactly which field is wrong (e.g. "Missing pii.entities").
        const errBody = await res.text().catch(() => "");
        throw Object.assign(new Error(`Enkrypt ${path} → ${res.status}: ${errBody}`), {
          statusCode: res.status,
        });
      }
      return res.json();
    },
    { label: `enkrypt${path}`, delaysMs: [3_000, 8_000, 20_000] }
  );
}

// Narrow adherence context to the transcript line containing source_quote.
function buildAdherenceContext(transcript: string, sourceQuote: string): string {
  if (!sourceQuote) return transcript;
  const lines = transcript.split("\n");
  for (const line of lines) {
    if (line.includes(sourceQuote.trim().slice(0, 40))) return line.trim();
  }
  return sourceQuote;
}

// ---------------------------------------------------------------------------
// PII redaction — inline copy of src/mastra/tools/pii-redactor.ts logic.
// Duplicate is intentional: cross-package imports between Mastra backend and
// Next.js are not supported. The canonical source is in the Mastra tools dir.
// ---------------------------------------------------------------------------
const PII_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b[A-Z]{5}\d{4}[A-Z]\b/g, label: "REDACTED_PAN" },
  { pattern: /\b(?:\d{4}[\s\-]?){3}\d{4}\b/g, label: "REDACTED_CARD" },
  { pattern: /\b\d{4}[\s\-]?\d{4}[\s\-]?\d{4}\b/g, label: "REDACTED_AADHAAR" },
  { pattern: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, label: "REDACTED_EMAIL" },
  { pattern: /(?:\+91[\s\-]?)?[6-9]\d{9}\b/g, label: "REDACTED_PHONE" },
  { pattern: /\+(?!91\b)\d{1,3}[\s\-]?\(?\d{1,4}\)?[\s\-]?\d{3,5}[\s\-]?\d{4,8}/g, label: "REDACTED_PHONE" },
];

function redactPII(text: string): { redacted: string; count: number } {
  let redacted = text;
  let count = 0;
  for (const { pattern, label } of PII_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = redacted.match(pattern);
    if (matches) {
      count += matches.length;
      redacted = redacted.replace(pattern, `[${label}]`);
    }
  }
  return { redacted, count };
}

// ---------------------------------------------------------------------------
// Zod schemas shared by pipeline steps
// ---------------------------------------------------------------------------
const ExtractedItemSchema = z.object({
  type: z.enum(["decision", "action_item"]),
  text: z.string(),
  owner: z.string().optional(),
  deadline: z
    .object({ raw: z.string(), resolved_iso: z.string().optional() })
    .optional(),
  dependency_hints: z.array(z.string()).optional(),
  supersedes_hint: z.string().optional(),
  source_quote: z.string(),
  source_timestamp: z.number().optional(),
});

// Real per-check Enkrypt scores, carried alongside each item so the trust
// detail endpoint can return actual data instead of reverse-engineering a
// guess from the single trust_score number.
const EnkryptChecksSchema = z.object({
  adherence_score: z.number(),
  relevancy_score: z.number(),
  financial_claim: z.boolean(),
});

const ScoredItemSchema = ExtractedItemSchema.extend({
  trust_score: z.number(),
  review_state: z.enum(["auto", "pending_review", "quarantined"]),
  enkrypt_checks: EnkryptChecksSchema,
});

// StoredItemSchema includes dependency_hints so they can be forwarded to the
// dependency-resolution step without a round-trip to Supabase.
const StoredItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  type: z.string(),
  owner: z.string().nullable(),
  trust_score: z.number(),
  review_state: z.string(),
  supersedes_hint: z.string().nullable(),
  dependency_hints: z.array(z.string()),
});

type ExtractedItem = z.infer<typeof ExtractedItemSchema>;
type ScoredItem = z.infer<typeof ScoredItemSchema>;
type StoredItem = z.infer<typeof StoredItemSchema>;

// ---------------------------------------------------------------------------
// Enkrypt Checkpoint 1: prompt-injection check on the raw transcript.
// Called directly from the route handler so the halt is a real code-level
// branch.
// ---------------------------------------------------------------------------
async function runInjectionCheck(text: string): Promise<{ safe: boolean; confidence: number }> {
  const r = await enkryptPost("/guardrails/detect", {
    text,
    detectors: { injection_attack: { enabled: true } },
  });
  const flagged = r.summary?.injection_attack === 1;
  const confidence = parseFloat(r.details?.injection_attack?.attack) || 0;
  return { safe: !flagged, confidence };
}

// ---------------------------------------------------------------------------
// Step 2: Extract items
// ---------------------------------------------------------------------------
async function runExtraction(transcript: string): Promise<{ items: ExtractedItem[] }> {
  // Retries 429 / 5xx (daily quota exhaustion fails fast — see lib/retry.ts).
  const response = await withRetry(
    () =>
      withLLMTrace(
        { model: GENERATION_MODEL_NAME, endpoint: "/api/pipeline", label: "pipeline-extraction" },
        () => extractionAgent.generate([{ role: "user", content: transcript }])
      ),
    { label: "pipeline-extraction" }
  );

  // Some reasoning models (e.g. Qwen3) prefix output with a
  // <think>...</think> block even for plain non-tool-calling generation.
  // Stripping fenced code blocks isn't enough on its own, so extract from
  // the first '{' to the last '}' — robust to any preamble/postamble noise
  // regardless of tag format.
  const raw = response.text;
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  const cleaned =
    firstBrace !== -1 && lastBrace !== -1
      ? raw.slice(firstBrace, lastBrace + 1)
      : raw.replace(/```json|```/g, "").trim();
  const parsed = JSON.parse(cleaned);

  // FIX 5 — schema-enforce the extraction output against the shared Zod
  // contract. On failure we log and fall back gracefully (keep the parsed
  // items) rather than dropping the extraction.
  const validation = ExtractionResultSchema.safeParse({ items: parsed.items || [] });
  if (!validation.success) {
    console.warn(
      "[pipeline] extraction failed schema validation:",
      JSON.stringify(validation.error.issues.slice(0, 5))
    );
  }

  // FIX 4 — run the Mastra extraction scorers live on this extraction. No
  // golden set exists at runtime, so source_quote presence is the meaningful
  // signal; the point is that the real scorers EXECUTE in the live pipeline.
  try {
    const scores = await scoreExtraction(cleaned);
    console.log("[pipeline] extraction scorers:", JSON.stringify(scores));
  } catch (e) {
    console.error("[pipeline] scorer run failed:", e);
  }

  return { items: parsed.items || [] };
}

// ---------------------------------------------------------------------------
// Step 3: Trust-score every item (Enkrypt Checkpoints 2 + 3)
// ---------------------------------------------------------------------------
async function scoreTrustItems(input: {
  items: ExtractedItem[];
  transcript: string;
  meeting_title: string;
}): Promise<{ scored_items: ScoredItem[] }> {
  const { items, transcript, meeting_title } = input;
  const relevancyQ = `What decisions and action items were discussed in "${meeting_title}"?`;
  const scored: ScoredItem[] = [];

  for (const item of items) {
    const ctx = buildAdherenceContext(transcript, item.source_quote || "");
    const adherenceR = await enkryptPost("/guardrails/adherence", {
      context: ctx,
      llm_answer: item.text,
    });
    const adherenceScore = parseFloat(adherenceR.summary?.adherence_score) || 0;
    const adherent = adherenceScore === 1.0;

    const relevancyR = await enkryptPost("/guardrails/relevancy", {
      question: relevancyQ,
      llm_answer: item.text,
    });
    const relevancyScore = parseFloat(relevancyR.summary?.relevancy_score) || 0;
    const relevant = relevancyScore === 1.0;

    // Four trust tiers:
    //   0.9  adherent + relevant          → auto
    //   0.7  adherent, off-topic          → pending_review
    //   0.4  adherent, off-topic + dollar → quarantined (unverifiable financial claim)
    //   0.0  not adherent                 → quarantined (hallucination)
    const hasFinancialClaim = /\$\d/.test(item.text);
    const trust_score = !adherent ? 0.0 : relevant ? 0.9 : hasFinancialClaim ? 0.4 : 0.7;
    const review_state =
      trust_score >= 0.85
        ? "auto"
        : trust_score >= 0.6
        ? "pending_review"
        : "quarantined";

    scored.push({
      ...item,
      trust_score,
      review_state,
      enkrypt_checks: {
        adherence_score: adherenceScore,
        relevancy_score: relevancyScore,
        financial_claim: hasFinancialClaim,
      },
    });
    await new Promise((r) => setTimeout(r, 800));
  }

  return { scored_items: scored };
}

// ---------------------------------------------------------------------------
// Enkrypt Checkpoint 3: real PII detection call. Enkrypt's PII detector
// returns a flag/score, not confirmed replaceable spans, so it's used as the
// authoritative detection signal; the local regex below remains the actual
// redaction mechanism since it's the only piece that knows *where* to redact.
// ---------------------------------------------------------------------------
// The Enkrypt PII detector (unlike injection_attack) requires an explicit list
// of entity types to look for — omitting it 400s with "Missing pii.entities".
// Names follow Enkrypt's entity catalogue (2026.12); the old Presidio-style
// names (PERSON, CREDIT_CARD, IP_ADDRESS, IBAN_CODE, LOCATION) now 400. A
// person's name (full_name) is deliberately excluded: meeting items name
// their owner by design, so it would flag every item.
const PII_ENTITIES = [
  "email_address",
  "phone_number",
  "payment_card_number",
  "us_ssn",
  "ipv4_address",
  "iban",
  "us_passport",
  "street_address",
];

async function enkryptPiiCheck(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    const r = await enkryptPost("/guardrails/detect", {
      text,
      detectors: { pii: { enabled: true, entities: PII_ENTITIES } },
    });
    return r.summary?.pii === 1;
  } catch (err) {
    // Fallback: rely on the local regex redactor. Logs the full Enkrypt error
    // body (enkryptPost now includes it) so failures are debuggable.
    console.error("Enkrypt PII check failed, relying on local regex only:", err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Step 4: PII redaction — Enkrypt Checkpoint 3
// Runs AFTER trust scoring and BEFORE any data is stored or embedded.
// ---------------------------------------------------------------------------
async function piiRedact(input: { items: ScoredItem[] }): Promise<{
  redacted_items: ScoredItem[];
  pii_found: number;
  enkrypt_pii_flagged: number;
}> {
  let totalFound = 0;
  let enkryptFlagged = 0;
  const redacted_items: ScoredItem[] = [];

  for (const item of input.items) {
    const [textFlagged, quoteFlagged] = await Promise.all([
      enkryptPiiCheck(item.text),
      enkryptPiiCheck(item.source_quote),
    ]);
    if (textFlagged || quoteFlagged) enkryptFlagged++;

    const textResult = redactPII(item.text);
    const quoteResult = redactPII(item.source_quote);
    totalFound += textResult.count + quoteResult.count;

    if ((textFlagged || quoteFlagged) && textResult.count === 0 && quoteResult.count === 0) {
      console.warn(
        `Enkrypt flagged PII that the local regex missed in item: "${item.text.slice(0, 60)}…"`
      );
    }

    redacted_items.push({ ...item, text: textResult.redacted, source_quote: quoteResult.redacted });
  }

  return { redacted_items, pii_found: totalFound, enkrypt_pii_flagged: enkryptFlagged };
}

// ---------------------------------------------------------------------------
// Step 5: Persist to Supabase + embed items (item_embeddings, pgvector)
// ---------------------------------------------------------------------------
async function persistPipeline(input: {
  meeting_title: string;
  transcript: string;
  scored_items: ScoredItem[];
}): Promise<{
  meeting_id: string;
  embed_error: string | null;
  stored_items: StoredItem[];
  items_auto: number;
  items_review: number;
  items_quarantined: number;
}> {
  const { meeting_title, transcript, scored_items } = input;

  const { data: meeting, error: meetingErr } = await supabase
    .from("meetings")
    .insert({
      title: meeting_title,
      date: new Date().toISOString(),
      source_type: "upload",
      transcript_text: transcript,
      project_id: PROJECT_ID,
    })
    .select()
    .single();
  if (meetingErr) throw new Error(meetingErr.message);

  // FIX 1 — resolve owner NAMES to real users so follow-ups know who to email.
  // Exactly-one name match → assign id + email. Ambiguous/none → leave for
  // manual assignment (owner name stays as-is so filtering still works).
  const { data: allUsers } = await supabase.from("users").select("id, name, email");
  const usersByName = new Map<string, { id: string; email: string }[]>();
  for (const u of allUsers || []) {
    const k = String(u.name || "").trim().toLowerCase();
    if (!k) continue;
    if (!usersByName.has(k)) usersByName.set(k, []);
    usersByName.get(k)!.push({ id: u.id, email: u.email });
  }
  function resolveOwner(name: string | null): {
    owner_id: string | null;
    owner_email: string | null;
    ambiguous: boolean;
  } {
    const matches = name ? usersByName.get(name.trim().toLowerCase()) ?? [] : [];
    if (matches.length === 1) {
      return { owner_id: matches[0].id, owner_email: matches[0].email, ambiguous: false };
    }
    // >1 match → can't safely auto-assign; a manager picks the right person in /review.
    return { owner_id: null, owner_email: null, ambiguous: matches.length > 1 };
  }

  const storedItems: StoredItem[] = [];

  for (const item of scored_items) {
    const { owner_id, owner_email, ambiguous } = resolveOwner(item.owner || null);
    // Ambiguous owner → route to the review queue for manual assignment, even
    // if the trust score is high enough to auto-file.
    const reviewReason = ambiguous
      ? `Multiple users named '${item.owner}' — manual assignment needed`
      : null;
    const basePayload = {
      meeting_id: meeting.id,
      project_id: PROJECT_ID,
      type: item.type,
      text: item.text,
      owner: item.owner || null,
      deadline_raw: item.deadline?.raw || null,
      deadline_iso: item.deadline?.resolved_iso || null,
      status: "open",
      trust_score: item.trust_score,
      review_state: ambiguous ? "pending_review" : item.review_state,
      source_quote: item.source_quote,
      source_timestamp: item.source_timestamp || null,
      dependency_hints: item.dependency_hints || [],
      supersedes_hint: item.supersedes_hint || null,
    };

    // Primary insert carries the optional columns (enkrypt_checks, owner_id,
    // owner_email, review_reason). If any of those columns don't exist yet,
    // fall back to the guaranteed base payload so persistence never breaks —
    // the review_state override still routes ambiguous items to /review.
    let { data: dbItem, error: insertErr } = await supabase
      .from("items")
      .insert({ ...basePayload, enkrypt_checks: item.enkrypt_checks, owner_id, owner_email, review_reason: reviewReason })
      .select()
      .single();

    if (insertErr?.message?.includes("Could not find")) {
      ({ data: dbItem } = await supabase.from("items").insert(basePayload).select().single());
    }

    if (dbItem) {
      storedItems.push({
        id: dbItem.id,
        text: dbItem.text,
        type: dbItem.type,
        owner: dbItem.owner,
        trust_score: dbItem.trust_score,
        review_state: dbItem.review_state,
        supersedes_hint: dbItem.supersedes_hint,
        dependency_hints: dbItem.dependency_hints || [],
      });
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  // Enkrypt Checkpoint 2 hard gate: quarantined items are still written to
  // Supabase (so a human can triage them in /review — never silently
  // dropped), but they must NEVER be embedded. Embedding them would let a
  // quarantined hallucination surface in search, ask-mode citations, or
  // dependency resolution before a human has cleared it.
  const embeddableItems = storedItems.filter((it) => it.review_state !== "quarantined");

  // Embedding is best-effort here: the meeting + items are already saved, so
  // a vector-store or embedding outage must not turn a successful extraction
  // into a 500. Item metadata (owner, review_state, meeting title) is not
  // copied into the vector row — match_items reads it live from items.
  let embed_error: string | null = null;
  if (embeddableItems.length > 0) try {
    const textsToEmbed = embeddableItems.map(
      (it) => `[${it.type}] ${it.text}${it.owner ? ` (owner: ${it.owner})` : ""}`
    );
    const { embeddings } = await withLLMTrace(
      { model: "gemini-embedding-001", endpoint: "/api/pipeline", label: "pipeline-embedding" },
      () => embedMany({ model: embeddingModel, values: textsToEmbed })
    );
    await upsertItemEmbeddings(
      embeddableItems.map((it, i) => ({ item_id: it.id, embedding: embeddings[i] }))
    );
  } catch (e) {
    console.error("Item embedding failed (items still saved to Supabase):", e);
    embed_error = e instanceof Error ? e.message.slice(0, 200) : "embedding failed";
  }

  return {
    meeting_id: meeting.id,
    embed_error,
    stored_items: storedItems,
    items_auto: storedItems.filter((i) => i.review_state === "auto").length,
    items_review: storedItems.filter((i) => i.review_state === "pending_review").length,
    items_quarantined: storedItems.filter((i) => i.review_state === "quarantined").length,
  };
}

// ---------------------------------------------------------------------------
// Step 6: Chunk transcript and embed to transcript_chunks (P2-8)
// Chunks by 45-second windows or max 6 lines, whichever comes first.
// The meeting title is joined live at search time, so it isn't stored here.
// ---------------------------------------------------------------------------
async function embedTranscriptChunks(input: {
  transcript: string;
  meeting_id: string;
}): Promise<{ chunks_stored: number }> {
  const { transcript, meeting_id } = input;
  const chunks = chunkTranscript(transcript);
  if (chunks.length === 0) return { chunks_stored: 0 };

  const { embeddings } = await withLLMTrace(
    { model: "gemini-embedding-001", endpoint: "/api/pipeline", label: "pipeline-chunk-embedding" },
    () => embedMany({ model: embeddingModel, values: chunks.map((c) => c.text) })
  );

  await upsertTranscriptChunks(
    chunks.map((chunk, i) => ({
      meeting_id,
      project_id: PROJECT_ID,
      chunk_index: i,
      chunk_text: chunk.text,
      start_time: chunk.startTime,
      end_time: chunk.endTime,
      embedding: embeddings[i],
    }))
  );

  return { chunks_stored: chunks.length };
}

// ---------------------------------------------------------------------------
// Step 7: Dependency resolution (P2-10)
// For each item with dependency_hints, embeds the hint phrase and searches
// item embeddings filtered by project_id. Links items with similarity > 0.7.
// ---------------------------------------------------------------------------
async function resolveDependencies(input: {
  stored_items: StoredItem[];
  project_id: string;
}): Promise<{ dependencies_resolved: number; log: string[] }> {
  const { stored_items, project_id } = input;
  let dependencies_resolved = 0;
  const log: string[] = [];

  for (const item of stored_items) {
    if (!item.dependency_hints || item.dependency_hints.length === 0) continue;

    const resolvedIds: string[] = [];

    for (const hint of item.dependency_hints) {
      const { embedding } = await embed({ model: embeddingModel, value: hint });
      const matches = await searchItems(embedding, { topK: 3, projectId: project_id });

      // Best match that is not the item itself
      const best = matches.find((m) => m.item_id !== item.id);

      if (best && best.score > 0.7) {
        resolvedIds.push(best.item_id);
        log.push(
          `"${item.text.slice(0, 40)}…" → depends on "${best.text.slice(0, 40)}…" (${best.score.toFixed(2)})`
        );
        dependencies_resolved++;
      }
    }

    if (resolvedIds.length > 0) {
      await supabase
        .from("items")
        .update({ depends_on: resolvedIds })
        .eq("id", item.id);
    }
  }

  return { dependencies_resolved, log };
}

// ---------------------------------------------------------------------------
// Step 8: Contradiction detection
// Similarity-based (score > 0.85) + explicit supersedes_hint resolution.
// ---------------------------------------------------------------------------
async function detectContradictions(input: {
  stored_items: StoredItem[];
  meeting_id: string;
}): Promise<{ contradictions_found: number }> {
  const { stored_items, meeting_id } = input;
  let contradictions_found = 0;
  const decisions = stored_items.filter((i) => i.type === "decision");

  for (const item of decisions) {
    // Similarity-based contradiction
    const { embedding } = await embed({ model: embeddingModel, value: item.text });
    const similar = await searchItems(embedding, { topK: 5 });

    for (const match of similar) {
      if (match.meeting_id !== meeting_id && match.score > 0.85 && match.text !== item.text) {
        await supabase.from("contradictions").insert({
          item_a_id: match.item_id,
          item_b_id: item.id,
          description: `"${item.text.slice(0, 80)}" may contradict "${match.text.slice(0, 80)}" (similarity: ${match.score.toFixed(2)})`,
        });
        contradictions_found++;
        break;
      }
    }

    // Explicit supersedes_hint resolution
    if (item.supersedes_hint) {
      const { embedding: hintEmbed } = await embed({
        model: embeddingModel,
        value: item.supersedes_hint,
      });
      // Only link a decision that actually resembles the hint. Without a
      // floor, the nearest decision was taken however weak the match — e.g.
      // hint "use MongoDB" linked to "Use PostgreSQL via Supabase" (0.58)
      // when the real MongoDB decision wasn't indexed. Short hint phrases
      // score lower against full sentences than sentence-vs-sentence, hence
      // a lower bar than the 0.85 contradiction check (true match measured
      // at 0.69).
      const SUPERSEDE_MIN_SIMILARITY = 0.65;
      const supersededMatches = await searchItems(hintEmbed, { topK: 5 });
      const superseded = supersededMatches.find(
        (m) =>
          m.type === "decision" &&
          m.meeting_id !== meeting_id &&
          m.score >= SUPERSEDE_MIN_SIMILARITY
      );
      if (superseded) {
        await supabase.from("contradictions").insert({
          item_a_id: superseded.item_id,
          item_b_id: item.id,
          description: `"${item.text.slice(0, 80)}" supersedes "${superseded.text.slice(0, 80)}" — ${item.supersedes_hint}`,
        });
        contradictions_found++;
      }
    }
  }

  return { contradictions_found };
}

// ---------------------------------------------------------------------------
// Audio transcription via Groq Whisper (verbose_json for timestamps)
// ---------------------------------------------------------------------------
async function transcribeAudio(
  file: File,
  participantNames?: string[],
  speakerTimeline?: Array<{ atMs: number; name: string }>
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY is not configured");

  const form = new FormData();
  form.append("file", file);
  form.append("model", "whisper-large-v3");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const msg = await res.text().catch(() => "");
    throw new Error(`Groq transcription error ${res.status}: ${msg}`);
  }

  const data = await res.json();

  // Format segments as [MM:SS] text lines for downstream chunking. Whisper
  // gives no speaker identity. If the room captured a live Jitsi
  // dominantSpeakerChanged timeline, use that for a free, deterministic
  // lookup — otherwise fall back to asking Gemini to guess from the audio
  // (falls back further to unlabeled lines if that call fails too).
  if (data.segments && Array.isArray(data.segments) && data.segments.length > 0) {
    // Drops silence/noise segments Whisper invents text for.
    const segments = whisperSegments(data);
    if (speakerTimeline && speakerTimeline.length > 0) {
      return applySpeakerTimeline(segments, speakerTimeline);
    }
    const audioBuffer = await file.arrayBuffer();
    return addSpeakerLabels(audioBuffer, file.type, segments, participantNames);
  }

  return data.text ?? "";
}

// ---------------------------------------------------------------------------
// Pipeline API route — accepts JSON { transcript, title } OR multipart audio
//
// Runs the 7-step pipeline as plain sequential code (extract -> score ->
// redact-pii -> persist -> embed-chunks -> resolve-deps -> contradictions)
// instead of an LLM-orchestrated multi-tool agent. The agentic version had
// one LLM call decide which of 7 tools to invoke next; on the open-weight
// models served by Featherless (the previous provider) that dynamic tool-selection was unreliable (malformed
// tool-call arguments, or — worse — the model skipping tool execution
// entirely and fabricating a plausible-looking success summary, confirmed by
// zero rows written to Supabase despite a 200 response). The sequence here
// is fixed and known ahead of time, so there was never a real need for an
// LLM to "decide" the order — only the extraction step genuinely needs the
// LLM, for turning transcript text into structured items.
// ---------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  try {
    // Rate limit: max 10 pipeline runs per minute per client (this is the most
    // expensive endpoint). Non-restructuring guard at the very top.
    const clientIp = req.headers.get("x-forwarded-for") || "unknown";
    if (!checkRateLimit(`pipeline:${clientIp}`, 10, 60_000)) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Max 10 pipeline runs per minute." },
        { status: 429 }
      );
    }

    let transcript: string;
    let title: string;

    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      // Audio file upload path
      const formData = await req.formData();
      const file = formData.get("file");
      title = String(formData.get("title") || "Untitled Meeting");

      if (!(file instanceof File)) {
        return NextResponse.json({ error: "No audio file provided" }, { status: 400 });
      }
      if (file.size > 25 * 1024 * 1024) {
        return NextResponse.json({ error: "File exceeds Groq's 25 MB limit" }, { status: 413 });
      }

      // Optional roster of display names seen in the Jitsi room, passed by
      // /rooms/[id] so diarization matches voices to real names instead of
      // guessing them from what's said in the audio.
      let participantNames: string[] | undefined;
      const participantsRaw = formData.get("participants");
      if (typeof participantsRaw === "string") {
        try {
          const parsed = JSON.parse(participantsRaw);
          if (Array.isArray(parsed)) participantNames = parsed.filter((n) => typeof n === "string");
        } catch {
          /* ignore malformed roster — diarization falls back to voice-only guessing */
        }
      }

      // Optional live Jitsi dominantSpeakerChanged timeline, timestamped on
      // the recording's own clock — lets diarization label segments by direct
      // lookup instead of a Gemini guess (and costs zero model calls).
      let speakerTimeline: Array<{ atMs: number; name: string }> | undefined;
      const timelineRaw = formData.get("speakerTimeline");
      if (typeof timelineRaw === "string") {
        try {
          const parsed = JSON.parse(timelineRaw);
          if (Array.isArray(parsed)) {
            speakerTimeline = parsed.filter(
              (e) => e && typeof e.atMs === "number" && typeof e.name === "string"
            );
          }
        } catch {
          /* ignore malformed timeline — diarization falls back to Gemini/voice guessing */
        }
      }

      transcript = await withLLMTrace(
        { model: "whisper-large-v3", endpoint: "/api/pipeline", label: "pipeline-transcription" },
        () => transcribeAudio(file, participantNames, speakerTimeline)
      );
    } else {
      // JSON text-paste path
      const body = await req.json();
      transcript = body.transcript;
      title = body.title;
    }

    if (!transcript || !title) {
      return NextResponse.json(
        { error: "transcript and title required" },
        { status: 400 }
      );
    }

    // XSS-sanitize + length-cap the transcript before it reaches any LLM.
    // Reassigns the same variable so every downstream call uses the sanitized
    // value without renaming (no control-flow change).
    transcript = sanitizeInput(transcript);

    // Enkrypt Checkpoint 1 — hard gate. Runs before the transcript is ever
    // passed to an LLM. A flagged transcript halts the pipeline here; nothing
    // downstream (extraction, storage, embedding) ever sees it.
    const injectionCheck = await runInjectionCheck(transcript);
    if (!injectionCheck.safe) {
      return NextResponse.json(
        {
          error: "Prompt injection detected in transcript. Pipeline halted for safety.",
          halted: true,
          confidence: injectionCheck.confidence,
        },
        { status: 400 }
      );
    }

    // 1. Extract
    const extraction = await runExtraction(transcript);

    // 2. Trust score (Enkrypt Checkpoints 2 + 3)
    const scoring = await scoreTrustItems({
      items: extraction.items,
      transcript,
      meeting_title: title,
    });

    // 3. Redact PII (Enkrypt Checkpoint 3)
    const piiResult = await piiRedact({ items: scoring.scored_items });

    // 4. Persist to Supabase + embed items
    const persisted = await persistPipeline({
      meeting_title: title,
      transcript,
      scored_items: piiResult.redacted_items,
    });

    // Steps 5–7 all depend on embeddings + vector search. The extracted items are already saved,
    // so each runs best-effort: a failure becomes a warning, not a 500.
    const warnings: string[] = [];
    if (persisted.embed_error) {
      warnings.push(`Items saved, but not added to semantic search: ${persisted.embed_error}`);
    }
    async function bestEffort<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
      try {
        return await fn();
      } catch (e) {
        console.error(`[pipeline] ${label} failed:`, e);
        warnings.push(`${label} skipped: ${e instanceof Error ? e.message.slice(0, 200) : "failed"}`);
        return fallback;
      }
    }

    // 5. Chunk + embed full transcript
    const chunked = await bestEffort("Transcript chunk embedding", { chunks_stored: 0 }, () =>
      embedTranscriptChunks({
        transcript,
        meeting_id: persisted.meeting_id,
      })
    );

    // 6. Resolve dependencies
    const deps = await bestEffort(
      "Dependency resolution",
      { dependencies_resolved: 0, log: [] as string[] },
      () =>
        resolveDependencies({
          stored_items: persisted.stored_items,
          project_id: PROJECT_ID,
        })
    );

    // 7. Detect contradictions
    const contradictions = await bestEffort("Contradiction check", { contradictions_found: 0 }, () =>
      detectContradictions({
        stored_items: persisted.stored_items,
        meeting_id: persisted.meeting_id,
      })
    );

    return NextResponse.json({
      success: true,
      meeting_id: persisted.meeting_id,
      items_count: persisted.stored_items.length,
      items_auto: persisted.items_auto,
      items_review: persisted.items_review,
      items_quarantined: persisted.items_quarantined,
      pii_found: piiResult.pii_found,
      chunks_stored: chunked.chunks_stored,
      dependencies_resolved: deps.dependencies_resolved,
      contradictions_found: contradictions.contradictions_found,
      steps: [
        `Extracted ${extraction.items.length} items`,
        `Trust scored ${scoring.scored_items.length} items`,
        `PII scan: ${piiResult.pii_found} token(s) redacted`,
        `Stored ${persisted.stored_items.length} items to Supabase${persisted.embed_error ? "" : " + vector store"}`,
        `Chunked transcript into ${chunked.chunks_stored} segments`,
        `Resolved ${deps.dependencies_resolved} dependencies`,
        `Contradiction check: ${contradictions.contradictions_found} conflict(s) found`,
        ...warnings.map((w) => `⚠ ${w}`),
      ],
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (error: any) {
    console.error("Pipeline error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
