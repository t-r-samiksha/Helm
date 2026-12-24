import { generateText } from "ai";
import { google } from "@ai-sdk/google";
import { GEMINI_ONLY_MODEL_NAME } from "@/lib/model";

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export type WhisperSegment = { start: number; end?: number; text: string };

// Phrases Whisper is known to invent on silence or noise (it was trained on
// subtitled video). Only dropped when they make up the WHOLE segment.
const HALLUCINATED_PHRASES = [
  /^thanks? (you )?for watching[.!]*$/i,
  /^please subscribe[.!]*$/i,
  /^subtitles? by/i,
  /^takk for at du så på[.!]*$/i,
  /^merci d'avoir regardé[.!]*$/i,
  /^vielen dank fürs zuschauen[.!]*$/i,
];

/**
 * Turns a Groq/OpenAI Whisper verbose_json response into clean segments.
 * Drops segments Whisper itself marks as probably-not-speech: high
 * no_speech_prob with low avg_logprob (OpenAI's own silence heuristic), or a
 * very high compression_ratio (repetition loops). On silent stretches of a
 * mic recording, these are exactly the invented lines ("Takk for at du så
 * på!", "Rekordverk.") that otherwise get passed to extraction.
 */
export function whisperSegments(result: { segments?: unknown }): WhisperSegment[] {
  if (!Array.isArray(result?.segments)) return [];
  const out: WhisperSegment[] = [];
  for (const raw of result.segments as Array<Record<string, unknown>>) {
    const text = String(raw.text ?? "").trim();
    if (!text) continue;
    const noSpeech = Number(raw.no_speech_prob ?? 0);
    const avgLogprob = Number(raw.avg_logprob ?? 0);
    const compression = Number(raw.compression_ratio ?? 0);
    if (noSpeech > 0.6 && avgLogprob < -1) continue;
    if (compression > 2.4) continue;
    if (HALLUCINATED_PHRASES.some((re) => re.test(text))) continue;
    out.push({
      start: Number(raw.start ?? 0),
      end: raw.end != null ? Number(raw.end) : undefined,
      text,
    });
  }
  return out;
}

// Plain "[MM:SS] text" with no speaker label at all — the last-resort output
// when no diarization method (Gemini or Jitsi timeline) is available or all
// of them failed.
export function unlabeledTranscript(segments: WhisperSegment[]): string {
  return segments.map((s) => `[${formatTime(s.start)}] ${s.text}`).join("\n");
}

// Jitsi fires dominantSpeakerChanged a little AFTER someone starts talking
// (it needs some audio to decide), so the timeline lags the audio. Shift it
// earlier by this much before matching.
const SPEAKER_EVENT_LAG_MS = 800;

// Ground-truth alternative to addSpeakerLabels below: when the caller has a
// live timeline of Jitsi's own dominantSpeakerChanged events (timestamped on
// the same clock as the recording), each Whisper segment can be labeled by a
// direct lookup instead of asking an LLM to guess from the audio. No model
// call at all — free, instant, and more accurate since it reflects who the
// conference itself detected as speaking, not a voice-similarity guess.
//
// Each segment gets the speaker who was dominant for the LARGEST share of the
// segment's time span (after lag compensation), not whoever was dominant at
// its first instant — otherwise the first line of every new speaker is
// labeled with the previous speaker's name.
export function applySpeakerTimeline(
  segments: WhisperSegment[],
  timeline: Array<{ atMs: number; name: string }>
): string {
  const sorted = [...timeline]
    .map((e) => ({ atMs: Math.max(0, e.atMs - SPEAKER_EVENT_LAG_MS), name: e.name }))
    .sort((a, b) => a.atMs - b.atMs);

  function speakerFor(seg: WhisperSegment, nextStart: number | undefined): string {
    const startMs = seg.start * 1000;
    // Whisper normally gives an end time; otherwise run to the next segment.
    const endMs = (seg.end ?? nextStart ?? seg.start + 3) * 1000;
    const share = new Map<string, number>();
    for (let i = 0; i < sorted.length; i++) {
      const from = Math.max(sorted[i].atMs, startMs);
      const to = Math.min(sorted[i + 1]?.atMs ?? Infinity, endMs);
      if (to > from) share.set(sorted[i].name, (share.get(sorted[i].name) ?? 0) + (to - from));
    }
    let best = "Unknown speaker";
    let bestMs = 0;
    for (const [name, ms] of share) {
      if (ms > bestMs) {
        best = name;
        bestMs = ms;
      }
    }
    return best;
  }

  return segments
    .map((s, i) => `[${formatTime(s.start)}] ${speakerFor(s, segments[i + 1]?.start)}: ${s.text}`)
    .join("\n");
}

// Whisper (Groq) has no concept of "who" is speaking — only "what" and "when".
// This asks Gemini to listen to the same audio and assign a speaker label per
// segment, using a real name if one is said aloud (e.g. "Hello, Joanne") and
// falling back to "Speaker N" otherwise. The original Whisper text is never
// altered — only a label is prefixed — so source_quote / PII / Enkrypt
// adherence matching downstream still lines up exactly with the transcript.
// Throws on failure (quota, network, malformed response) instead of quietly
// degrading — callers choose their own fallback (a Jitsi speaker timeline if
// they have one, otherwise unlabeledTranscript), since the right fallback
// differs per call site.
export async function addSpeakerLabels(
  audioBuffer: ArrayBuffer,
  mimeType: string,
  segments: WhisperSegment[],
  knownParticipants?: string[]
): Promise<string> {
  if (segments.length === 0) return "";

  const numbered = segments
    .map((s, i) => `${i}. (${formatTime(s.start)}) "${s.text}"`)
    .join("\n");

  // When we know who actually joined the call (e.g. Jitsi room roster), give
  // Gemini a closed candidate list to match voices against instead of having
  // it guess names purely from what's said in the audio — far more reliable.
  const rosterLine =
    knownParticipants && knownParticipants.length > 0
      ? `\nThe people known to have joined this call are: ${knownParticipants.join(", ")}. Match each line's voice to one of these names whenever possible. Only use "Speaker N" for a voice that clearly belongs to none of them (e.g. an unannounced extra participant).\n`
      : "";

  const prompt = `You will hear an audio recording of a meeting. Below is a numbered, timestamped transcript of what was said (already transcribed by another tool — the wording is final and must not be changed).

For EACH numbered line, listen to the audio at that timestamp and identify the speaker by distinguishing voices.${rosterLine ? "" : ' Use the person\'s real name if it is said aloud in the recording (e.g. someone greets them by name, or they introduce themselves); otherwise label them "Speaker 1", "Speaker 2", etc., keeping the same label for the same voice throughout the recording.'}
${rosterLine}
Return ONLY a JSON array of exactly ${segments.length} strings (speaker labels only, no other text), in line order. Example: ["Speaker 1","Ramesh","Speaker 1"]

${numbered}`;

  const { text } = await generateText({
    model: google(GEMINI_ONLY_MODEL_NAME),
    // Diarization is a nice-to-have fallback, not core pipeline output —
    // don't burn ~20s retrying against a 429. Most quota exhaustion here is
    // a per-day cap (not per-minute), so retrying within seconds can't
    // succeed anyway; fail fast so the caller can fall back immediately.
    maxRetries: 0,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "file", data: Buffer.from(audioBuffer), mediaType: mimeType },
        ],
      },
    ],
  });

  const cleaned = text.replace(/```json|```/g, "").trim();
  const labels: unknown = JSON.parse(cleaned);
  if (!Array.isArray(labels) || labels.length !== segments.length) {
    throw new Error("Speaker label count mismatch");
  }

  return segments
    .map((s, i) => `[${formatTime(s.start)}] ${String(labels[i]).trim()}: ${s.text}`)
    .join("\n");
}
