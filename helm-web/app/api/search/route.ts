import { NextRequest, NextResponse } from "next/server";
import { google } from "@ai-sdk/google";
import { GENERATION_MODEL_NAME, generationModel, stripReasoning } from "@/lib/model";
import { embed, generateText } from "ai";
import { checkRateLimit, clientKey, sanitizeInput, securityHeaders } from "@/lib/security";
import { withLLMTrace } from "@/lib/observability";
import { searchDocumentChunks, searchItems, searchTranscriptChunks } from "@/lib/vector-store";

const embeddingModel = google.textEmbeddingModel("gemini-embedding-001");

const KNOWLEDGE_ASSISTANT_PROMPT = `You are Helm's knowledge assistant. Answer the user's question using ONLY the meeting context provided below. Rules:
- Cite sources inline with [Meeting Title].
- If a decision was superseded or overridden, mention it.
- Keep answers 2-4 sentences.
- If the context doesn't contain enough information, say so honestly — never fabricate facts.`;

// ---------------------------------------------------------------------------
// Shared: embed query + search items, transcript chunks and documents,
// return normalised results
// ---------------------------------------------------------------------------
async function searchBothCollections(query: string, topK = 10) {
  const { embedding } = await embed({ model: embeddingModel, value: query });

  const [itemResults, chunkResults, docResults] = await Promise.all([
    // items: quarantined excluded (P2-9 filter), using each item's live review_state
    searchItems(embedding, { topK: 8 }),
    // transcript chunks: raw text, no filter needed
    searchTranscriptChunks(embedding, { topK: 5 }),
    // uploaded project documents
    searchDocumentChunks(embedding, { topK: 4 }),
  ]);

  const normalised: Array<{
    result_type: "item" | "chunk" | "document";
    text: string;
    type: string;
    owner: string;
    meeting_title: string;
    source_quote: string;
    supersedes_hint: string;
    trust_score: number;
    score: number;
  }> = [];

  for (const r of itemResults) {
    normalised.push({
      result_type: "item",
      text: r.text,
      type: r.type,
      owner: r.owner || "unassigned",
      meeting_title: r.meeting_title || "",
      source_quote: "",
      supersedes_hint: r.supersedes_hint || "",
      trust_score: r.trust_score ?? 0,
      score: Math.round(r.score * 1000) / 1000,
    });
  }

  for (const r of chunkResults) {
    normalised.push({
      result_type: "chunk",
      text: r.chunk_text || "",
      type: "transcript_chunk",
      owner: "",
      meeting_title: r.meeting_title || "",
      source_quote: "",
      supersedes_hint: "",
      trust_score: 1,
      score: Math.round(r.score * 1000) / 1000,
    });
  }

  for (const r of docResults) {
    normalised.push({
      result_type: "document",
      text: r.chunk_text || "",
      type: "document",
      owner: "",
      meeting_title: r.document_name || "",
      source_quote: "",
      supersedes_hint: "",
      trust_score: 1,
      score: Math.round(r.score * 1000) / 1000,
    });
  }

  normalised.sort((a, b) => b.score - a.score);
  return normalised.slice(0, topK);
}

// ---------------------------------------------------------------------------
// POST /api/search
// Body: { query: string, mode?: "search" | "ask" }
//   or: query param  ?mode=ask
//
// mode=search (default): returns { answer: null, results }
// mode=ask:             returns { answer: string, results } (top-5 context used for answer)
// ---------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  try {
    // Rate limit (60 req/min per client) — search + ask are LLM/vector-search-heavy.
    if (!checkRateLimit(`search:${clientKey(req)}`, 60, 60_000)) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Try again shortly." },
        { status: 429, headers: securityHeaders() }
      );
    }

    const body = await req.json();
    const { query: rawQuery, mode: bodyMode } = body;
    const urlMode = req.nextUrl.searchParams.get("mode");
    const mode = urlMode || bodyMode || "search";

    if (!rawQuery || typeof rawQuery !== "string") {
      return NextResponse.json({ error: "query is required" }, { status: 400 });
    }
    // XSS-sanitize + length-cap the user-supplied query.
    const query = sanitizeInput(rawQuery);

    if (mode === "ask") {
      // ── Ask mode: retrieve top-5 context, generate a grounded answer ──────
      const contextResults = await searchBothCollections(query, 5);

      if (contextResults.length === 0) {
        return NextResponse.json({
          answer: "I don't have any meeting records relevant to your question yet.",
          results: [],
        });
      }

      // Build a compact context string for the LLM
      const contextStr = contextResults
        .map((r, i) => `[${i + 1}] [${r.meeting_title}] ${r.text}`)
        .join("\n");

      // stripReasoning() below is a safety net in case GROQ_MODEL is set to a
      // model that emits <think> blocks.
      const prompt = `Context:\n${contextStr}\n\nQuestion: ${query}`;
      // Trace the LLM call (latency, tokens, prompt hash, status).
      const { text: answer } = await withLLMTrace(
        { model: GENERATION_MODEL_NAME, endpoint: "/api/search[ask]", prompt },
        () =>
          generateText({
            model: generationModel,
            system: KNOWLEDGE_ASSISTANT_PROMPT,
            prompt,
          })
      );

      return NextResponse.json(
        { answer: stripReasoning(answer), results: contextResults },
        { headers: securityHeaders() }
      );
    }

    // ── Search mode: dual-collection search, return raw ranked results ───────
    const results = await searchBothCollections(query, 10);
    return NextResponse.json({ answer: null, results }, { headers: securityHeaders() });
  } catch (error: any) {
    console.error("Search error:", error);
    return NextResponse.json(
      { error: error.message || "Search failed" },
      { status: 500 }
    );
  }
}
