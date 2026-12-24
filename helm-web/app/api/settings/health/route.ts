import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { GENERATION_MODEL_NAME } from "@/lib/model";
import { securityHeaders } from "@/lib/security";
import { vectorStoreHealth } from "@/lib/vector-store";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// GET /api/settings/health — live status of every external dependency.
export async function GET() {
  // Supabase — a trivial query proves the connection + credentials.
  let supabaseOk = false;
  let supabaseDetail = "";
  try {
    const { error } = await supabase.from("projects").select("id").limit(1);
    supabaseOk = !error;
    supabaseDetail = error ? error.message : "connected";
  } catch (e) {
    supabaseDetail = e instanceof Error ? e.message : "unreachable";
  }

  // Vector store — Supabase pgvector tables (see supabase/pgvector.sql).
  const vectors = await vectorStoreHealth();

  const has = (k: string) => Boolean(process.env[k] && process.env[k]!.trim().length > 0);

  return NextResponse.json(
    {
      checked_at: new Date().toISOString(),
      services: {
        supabase: { ok: supabaseOk, detail: supabaseDetail },
        vector_store: { ok: vectors.ok, detail: vectors.detail },
        enkrypt: { ok: has("ENKRYPT_API_KEY"), detail: has("ENKRYPT_API_KEY") ? "API key configured" : "ENKRYPT_API_KEY missing" },
        gemini: {
          ok: has("GOOGLE_GENERATIVE_AI_API_KEY"),
          detail: has("GOOGLE_GENERATIVE_AI_API_KEY")
            ? "API key configured (embeddings + audio diarization only)"
            : "GOOGLE_GENERATIVE_AI_API_KEY missing",
          model: "gemini-embedding-001",
        },
        groq: {
          ok: has("GROQ_API_KEY"),
          detail: has("GROQ_API_KEY")
            ? "API key configured (Whisper transcription + text generation)"
            : "GROQ_API_KEY missing (transcription and extraction disabled)",
          model: GENERATION_MODEL_NAME,
        },
        slack: { ok: has("SLACK_WEBHOOK_URL"), detail: has("SLACK_WEBHOOK_URL") ? "webhook configured" : "SLACK_WEBHOOK_URL not set (notifications off)" },
      },
    },
    { headers: securityHeaders() }
  );
}
