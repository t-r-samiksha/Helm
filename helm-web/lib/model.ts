import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { google } from "@ai-sdk/google";

/**
 * Text generation runs on Groq (OpenAI-compatible), using the same
 * GROQ_API_KEY as Whisper transcription. Default model: openai/gpt-oss-120b,
 * chosen because in extraction tests it copied source_quote verbatim from
 * the transcript, and Enkrypt adherence scoring depends on that.
 *
 * History: Gemini's free tier was unworkable (404 on new keys for 2.5-flash,
 * limit:0 on 2.0-flash, 20 req/day on flash-latest). Generation then moved to
 * Featherless (Qwen3-32B) until that account's subscription lapsed (403
 * "upgrade_required"), which silently zeroed extraction.
 *
 * The pipeline (app/api/pipeline/route.ts) is plain sequential code, not an
 * LLM-orchestrated tool-calling agent, so the model only needs to return one
 * prompted JSON response per extraction.
 *
 * Embeddings (gemini-embedding-001) stay on Gemini everywhere: separate
 * quota bucket, and its 3072-dim output must match the halfvec(3072)
 * columns in supabase/pgvector.sql.
 */
export const GENERATION_MODEL_NAME =
  process.env.GROQ_MODEL || "openai/gpt-oss-120b";

const groq = createOpenAICompatible({
  name: "groq",
  baseURL: "https://api.groq.com/openai/v1",
  apiKey: process.env.GROQ_API_KEY,
});

/**
 * Ready-to-use ai-sdk LanguageModel instance. Mastra's Agent `model` field
 * accepts a real LanguageModel instance directly (in addition to its own
 * string/config shapes), so this same export covers both Mastra Agent
 * construction and direct generateText/generateObject calls.
 */
export const generationModel = groq(GENERATION_MODEL_NAME);

/**
 * Real Gemini model name/instance — for the one call site that needs
 * Gemini's audio-file understanding for
 * speaker diarization in lib/diarize.ts. Do NOT use for plain text
 * generation; use generationModel instead.
 */
export const GEMINI_ONLY_MODEL_NAME = process.env.GEMINI_MODEL || "gemini-flash-latest";
export const geminiModel = google(GEMINI_ONLY_MODEL_NAME);

/**
 * Some reasoning models (e.g. Qwen3) prefix prose output with a
 * <think>...</think> chain-of-thought block. Kept as a safety net so swapping
 * GROQ_MODEL to such a model never leaks reasoning. For JSON call sites the pipeline
 * slices to the outer braces, but prose answers (search "ask" mode, project
 * briefs) must strip the reasoning explicitly or it leaks into the UI.
 */
export function stripReasoning(text: string): string {
  let out = (text ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  // Opener with a stray close but no matching open (rare truncation): the real
  // answer is whatever follows the last </think>.
  if (/<\/think>/i.test(out)) out = out.replace(/^[\s\S]*<\/think>/i, "");
  return out.replace(/<\/?think>/gi, "").trim();
}
