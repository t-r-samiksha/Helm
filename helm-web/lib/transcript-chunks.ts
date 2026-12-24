// Shared transcript chunker for vector storage (transcript_chunks table).
// Used by the upload pipeline and live-meeting recordings so both produce
// identical chunks.
// ---------------------------------------------------------------------------
// Transcript chunker — splits by speaker turn / ~45-second windows.
// Gracefully handles transcripts that have no [MM:SS] timestamps: falls back
// to grouping by line count only (every 6 lines = one chunk).
// Returns { text, startTime, endTime } for each chunk.
// ---------------------------------------------------------------------------
export function chunkTranscript(
  transcript: string,
  windowSecs = 45
): Array<{ text: string; startTime: number; endTime: number }> {
  // Filter out comment lines (# ...) and blank lines
  const lines = transcript
    .split("\n")
    .filter((l) => l.trim() && !l.trimStart().startsWith("#"));

  if (lines.length === 0) return [];

  // Returns null when line has no [MM:SS] prefix — graceful no-op for non-timestamped transcripts
  function parseSeconds(line: string): number | null {
    const m = line.match(/^\[(\d+):(\d+)\]/);
    return m ? parseInt(m[1]) * 60 + parseInt(m[2]) : null;
  }

  const chunks: Array<{ text: string; startTime: number; endTime: number }> = [];
  let currentLines: string[] = [];
  let chunkStartTime = parseSeconds(lines[0]) ?? 0;

  for (const line of lines) {
    const t = parseSeconds(line);

    if (currentLines.length === 0) {
      chunkStartTime = t ?? chunkStartTime;
      currentLines.push(line);
      continue;
    }

    // Only use time-based splitting when the line carries a real timestamp.
    // Without timestamps, fall back to pure line-count grouping (every 6 lines).
    const timeExceeded = t !== null && t - chunkStartTime >= windowSecs;

    if (timeExceeded || currentLines.length >= 6) {
      chunks.push({
        text: currentLines.join("\n"),
        startTime: chunkStartTime,
        endTime: t ?? chunkStartTime + windowSecs,
      });
      currentLines = [line];
      chunkStartTime = t ?? chunkStartTime + windowSecs;
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    chunks.push({
      text: currentLines.join("\n"),
      startTime: chunkStartTime,
      endTime: chunkStartTime + windowSecs,
    });
  }

  return chunks;
}
