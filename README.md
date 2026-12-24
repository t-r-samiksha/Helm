<div align="center">

# Helm

### AI Chief of Staff & Meeting Command Center

**Most meeting tools stop at the summary. Helm closes the loop:**
**extract → validate → remember → monitor → act → reason.**

[![Mastra](https://img.shields.io/badge/Mastra-Agents%20%C2%B7%20Workflows%20%C2%B7%20Evals-000000?style=for-the-badge)](https://mastra.ai)
[![pgvector](https://img.shields.io/badge/Supabase%20pgvector-Vector%20Memory-3ECF8E?style=for-the-badge)](https://supabase.com/docs/guides/database/extensions/pgvector)
[![Enkrypt AI](https://img.shields.io/badge/Enkrypt%20AI-4%20Safety%20Checkpoints-6E56CF?style=for-the-badge)](https://enkryptai.com)

![Next.js](https://img.shields.io/badge/Next.js%2016-black?style=flat-square&logo=next.js)
![Supabase](https://img.shields.io/badge/Supabase-3ECF8E?style=flat-square&logo=supabase&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Gemini](https://img.shields.io/badge/Gemini%20Embeddings-4285F4?style=flat-square&logo=google&logoColor=white)
![Groq](https://img.shields.io/badge/Groq%20gpt--oss%20%2B%20Whisper-F55036?style=flat-square)

*HiDevs × Mastra AI Agent Hackathon 2026 — Track: AI Meeting Intelligence & Action Command Center*

</div>

---

## The Problem

Teams, Zoom AI Companion, and Otter are note-takers. They give you a transcript and a summary — *what was said* — and then stop. What they never do:

- **Turn talk into tracked work.** A summary isn't a task. It has no owner you can query, no deadline you can monitor, and nobody chases it.
- **Track execution.** The moment the call ends, the tool forgets. An action item goes overdue and nobody knows until a human notices.
- **Validate their own output.** LLM summarizers hallucinate owners, invent deadlines, and confidently write "$50k budget approved" with zero provenance. There is no trust signal.
- **Reason across meetings.** A decision today that reverses one from last month sails through silently — no contradiction detection, no memory.

The value isn't in the summary. It's in everything **after** it: follow-through, trust, cross-meeting intelligence, and autonomy you can actually let loose because a human stays in the loop.

---

## Our Solution

Helm is an **AI Chief of Staff** that turns meetings into tracked, trustworthy, executed work:

```
Record  ->  Transcribe  ->  Extract  ->  Validate  ->  Remember  ->  Monitor  ->  Follow-up  ->  Strategic Intelligence
(Jitsi)    (Groq Whisper)  (Mastra)    (Enkrypt x4)   (pgvector)   (workflow)  (HITL approval)   (5 insight engines)
```

Helm doesn't just take notes — **it chases outcomes.** Every extracted item carries a *visible trust score* earned from a 4-checkpoint Enkrypt safety pipeline. Overdue commitments are flipped to at-risk by a rule-based state machine. Follow-up nudges are drafted by an agent, policy-screened, and **suspended for human approval** before a single email goes out. And because every decision is embedded in vector memory (Supabase pgvector), Helm catches contradictions across meetings and answers *"why did we switch databases?"* with citations.

---

## Architecture

```mermaid
flowchart TB
    subgraph REC[Recording Layer]
        J[Jitsi live room - auto-record]
        U[Upload - transcript / audio]
        W[Groq Whisper - whisper-large-v3]
    end

    subgraph ENK[Enkrypt Safety - 4 Checkpoints]
        C1[CP1 - Injection - HARD GATE]
        C2[CP2 - Adherence + Relevancy -> trust score]
        C3[CP3 - PII detect + regex redact]
        C4[CP4 - Policy + Toxicity - HARD GATE]
    end

    subgraph MAS[Mastra Agents & Workflows]
        EX[extractionAgent<br/>one shared prompt]
        ASK[Ask - RAG over 3 tables]
        BRF[Project brief]
        FUP[followupHitlWorkflow<br/>suspend / resume]
        SCOR[4 eval scorers]
    end

    subgraph MEM[Vector Memory - Supabase pgvector, halfvec 3072-d, HNSW cosine]
        Q1[(item_embeddings)]
        Q2[(transcript_chunks)]
        Q3[(document_chunks)]
    end

    subgraph OUT[Dashboard & Follow-up]
        D[Role-based dashboard]
        RQ[Review / quarantine queue]
        AQ[Approval queue - HITL]
        SI[5 strategic engines]
    end

    J --> W --> C1
    U --> C1
    C1 -->|safe| EX --> C2 --> C3
    C3 --> PG[(Supabase Postgres)]
    C3 -->|non-quarantined| Q1
    EX -.evaluated by.-> SCOR
    PG --> FUP --> C4 --> AQ
    Q1 & Q2 & Q3 --> ASK
    Q1 & Q2 --> BRF
    Q1 --> SI
    PG --> D
    PG --> RQ
```

**Trust routing:** `> 0.85 -> auto` (dashboard) · `0.60–0.85 -> review` · `< 0.60 -> quarantine` (never embedded, so never searchable).

**How the upload pipeline runs (`POST /api/pipeline`):** injection gate → extraction → Enkrypt trust scoring → PII redaction → save to Supabase → embed items + transcript chunks → dependency linking → contradiction / supersede detection. The steps run as **fixed sequential code**: an LLM-orchestrated supervisor that picked the next tool itself proved unreliable on open-weight models (it once reported success while writing nothing), so only extraction uses the LLM. Every vector step is best-effort: a failure returns a warning, never a lost upload.

---

## Key Features

| Feature | What it does |
|---|---|
| **Live meeting rooms** | Jitsi rooms (`/rooms/[id]`) where the host's browser auto-records the mic hands-free; one tap adds the meeting tab's audio to the *same* recording. Jitsi's live speaker timeline labels each transcript line by who spoke most of it (lag-corrected), and silence segments Whisper invents text for are dropped |
| **AI extraction** | One shared extraction prompt (uploads, recordings, evals) → decisions, action items, deadlines, dependencies, and assignees as structured Zod-validated JSON — resolving first-person pronouns to speaker names, attaching dependencies to the item that is *waiting*, and flagging reversals with a `supersedes_hint` |
| **Trust score on every item** | Enkrypt adherence (grounded in the source transcript line?) + relevancy → a visible 0–1 trust score; fabricated claims score 0 and are quarantined |
| **4 Enkrypt safety checkpoints** | Injection · adherence/hallucination · PII · outbound policy — two are hard gates |
| **Cross-meeting memory + contradictions** | Vector similarity (> 0.85) + explicit supersede matching (> 0.65) flag when a new decision conflicts with or replaces an older one |
| **Lifecycle state machine** | `Open → In Progress → At Risk → Blocked → Done` driven by deadline / silence / dependency rules |
| **HITL follow-up approval queue** | The follow-up workflow `suspend()`s with a drafted nudge; a manager approves/rejects to `resume()` it — nothing sends without a human tap |
| **Tiered escalation** | Tier 1 friendly nudge → assignee · Tier 2 firmer + CC the owner's manager · Tier 3 urgent flag |
| **Role-based views** | Employees get a personal task workspace; managers/VPs get team analytics, review & approval queues |
| **Real-time team chat** | Channels + DMs over Supabase Realtime (`postgres_changes` on `messages`) |
| **Calendar** | `react-big-calendar` overlaying scheduled rooms and item deadlines |
| **AI knowledge base** | Ask questions across all meeting history → cited answers `[Meeting Title]`, superseded decisions flagged |
| **Weekly reports** | 7-day rollups with per-meeting ROI scores (items produced), pushed to Slack |
| **Email notifications** | Approved follow-ups and deadline reminders delivered via Resend |

---

## Mandatory Stack Integration

> Helm ships **two Mastra surfaces**: the standalone Mastra backend (`helm`, deployed on Railway) is the full agent project — **5 agents, 5 tools, 5 workflows, 4 scorers, composite storage + observability**; the deployed Next.js app (`helm-web`, Vercel) **embeds a load-bearing subset** (6 workflows, 2 agents, 4 scorers, LibSQL store) executed directly by API routes. The website runs on `helm-web` alone; it does not call the Railway backend.

### Mastra Integration — Agents · Workflows · Tools · Evals

**Registration (`Helm/src/mastra/index.ts`):** `new Mastra({ workflows, agents, tools, scorers, storage, observability, logger })` with a `MastraCompositeStore` (LibSQL default + DuckDB observability domain), `Observability` (`MastraStorageExporter` + `MastraPlatformExporter` + `SensitiveDataFilter`), and a `PinoLogger`.

#### Agents (5, standalone backend)

| Agent | Model | Role |
|---|---|---|
| **`supervisorAgent`** | `gemini-2.5-flash` | The **supervisor-orchestrating-specialists** pattern. Given `{ title, transcript }`, it calls **9 registered tools in a strict order** via function-calling: `runInjectionCheck → runExtraction → scoreTrustItems → redactPii → persistPipeline → detectContradictions` (+ `resolveDependencies`, `enkryptCheck`, `qdrantWrite`). Returns a structured pipeline summary. |
| **`extractionAgent`** | `gemini-2.5-flash` | Transcript → `{ items: [...] }` structured JSON; mandatory verbatim `source_quote`, omits unknown fields (no hallucinated owners). |
| **`followupAgent`** | `gemini-2.5-flash` | Drafts a tiered, 2–3 sentence follow-up nudge addressed to the owner by name. Step 1 of the HITL workflow. |
| **`askAgent`** | `gemini-2.5-flash` | RAG knowledge assistant — calls `qdrantSearch` across `meeting_items` + `transcript_chunks` + `documents`, answers **only** from results, cites `[Meeting Title]`, and **skips quarantined items**. |
| **`briefAgent`** | `gemini-2.5-flash` | Synthesizes a structured project brief (Goal / Progress / Completed / Pending / Responsibilities / Key Decisions) from the top-20 Qdrant results, with inline citations. |

> **Model note:** backend agents run on **Gemini 2.5 Flash** (`google/gemini-2.5-flash`). The *deployed web app* generates text with **Groq `openai/gpt-oss-120b`** (set by `GROQ_MODEL`), using the same `GROQ_API_KEY` as Whisper transcription. It moved first from Gemini (free-tier quota walls) to Featherless `Qwen3-32B`, then to Groq when that subscription lapsed; `gpt-oss-120b` was chosen because it copies source quotes verbatim, which Enkrypt adherence scoring depends on. Each swap was one line in `lib/model.ts` thanks to Mastra's provider-agnostic `Agent.model`. Gemini is retained for **embeddings + audio diarization**.

#### Workflows (real `createWorkflow` / `createStep` graphs)

| Workflow | Steps | HITL |
|---|---|---|
| **`followupHitlWorkflow`** | `draft-nudge` → `policy-check` (Enkrypt CP4) → **`human-approval` (`suspend()` → `resume()`)** | Yes |
| **`riskMonitorWorkflow`** | `fetch-items` → `evaluate-and-apply` (dependency / deadline / silence rules → status transitions) | No |
| **`reminderWorkflow`** | `find-due-items` → `create-reminders` (24h dedup, email owners, Slack) | No |
| **`weeklyReportWorkflow`** | `aggregate-week` (ROI scores) → `notify-slack` | No |
| **`strategicInsightWorkflow`** | `seed` → 5 engine steps → `sort-signals` | No |
| **`pipelineSupervisorWorkflow`** *(helm-web)* | `extract → validate-schema → trust-score → pii-check → eval-score` | No |

**HITL, in detail:** `followupHitlWorkflow` drafts a nudge, runs the Enkrypt policy gate, then `suspend({ draft, owner, policy_passed })` and stops. `POST /api/followup/draft` persists the draft and keeps the live `Run` in memory keyed by `escalation_id`; when a manager approves at `/followups`, `POST /api/followup/resolve` calls `run.resume({ step: "human-approval", resumeData: { approved } })` on that exact run when it is still in memory (same server instance). On serverless hosting the draft and approve requests usually land on different instances, so the decision is recorded in `escalation_logs` and the email is sent from there — **either way, nothing is sent without a human tap.**

#### Tools (5 registered `createTool`, standalone backend)

These belong to the Railway backend and still target Qdrant; the web app does its vector work through `helm-web/lib/vector-store.ts` (see below).

| Tool | Purpose |
|---|---|
| **`dependencyResolverTool`** | Embeds each `dependency_hint`, hybrid-searches Qdrant filtered by `project_id`, links matches > 0.7 into `depends_on` (never auto-links weak matches) |
| **`qdrantSearchTool`** | Multi-collection semantic search with payload filters + quarantine exclusion (used by `askAgent` / `briefAgent`) |
| **`qdrantWriteTool`** | Embeds + upserts items to Qdrant with a full metadata payload |
| **`enkryptCheckTool`** | Wraps Enkrypt guardrail calls (adherence / relevancy / injection / policy) |
| **`piiRedactorTool`** | Detects (Enkrypt) + regex-redacts PII before storage |

*(The supervisor also composes inline tools: `runInjectionCheck`, `runExtraction`, `scoreTrustItems`, `persistPipeline`, `detectContradictions`. Transcription is handled by a Groq route, not a Mastra tool.)*

#### Evals / Scorers (4 deterministic `createScorer`)

`itemCountScorer` · `ownerAccuracyScorer` · `typeAccuracyScorer` · `sourceQuotePresenceScorer` — each a `.preprocess → .generateScore → .generateReason` pipeline that emits an explainable reason (*"2/3 owners correct. Missing: Priya on…"*). They run **live in the ingestion pipeline** on every extraction and on demand via `POST /api/evals/run` against a golden transcript.

#### Observability

Backend: Mastra `Observability` with storage + platform exporters and a `SensitiveDataFilter`, persisted to DuckDB. Web app: an OpenTelemetry-style `withLLMTrace` wrapper records model, latency, tokens, prompt **hash** (never raw prompts), and status for every LLM call — surfaced at `/observability`.

---

### Vector Memory — Supabase pgvector

Vector memory is the substrate for search, cited Q&A, dependency linking, contradiction detection, and two strategic engines. It lives in the **same Supabase Postgres** as the rest of the data, via the `pgvector` extension: no extra service, account, or env vars.

> **History:** for the hackathon this layer ran on **Qdrant Cloud**. The free cluster was deleted after a long idle period, and new free clusters now require a card, so in December 2026 the web app moved to pgvector. Vectors were rebuilt from Supabase, which always held the source data. The standalone Railway backend's Qdrant tools were left as they were.

**Setup:** run [`helm-web/supabase/pgvector.sql`](helm-web/supabase/pgvector.sql) once in the Supabase SQL Editor. Code: [`helm-web/lib/vector-store.ts`](helm-web/lib/vector-store.ts).

**Tables (3 · `halfvec(3072)` · HNSW cosine index · `gemini-embedding-001`):**

| Table | Columns | Purpose |
|---|---|---|
| **`item_embeddings`** | `item_id` (→ `items`, cascade delete), `embedding` | Dependency resolution, contradiction detection, cross-project matching, Ask, project brief |
| **`transcript_chunks`** | `meeting_id` (→ `meetings`, cascade), `chunk_index, chunk_text, start_time, end_time, project_id, embedding` | Fine-grained "time-travel" search + source citations (uploads *and* live recordings) |
| **`document_chunks`** | `document_id` (→ `documents`, cascade), `chunk_index, chunk_text, project_id, embedding` | RAG over uploaded project docs |

`halfvec` keeps the existing 3072-d Gemini embeddings unchanged (the standard `vector` index caps at 2000 dimensions; `halfvec` HNSW supports up to 4000) at half the storage.

**Search functions** (`match_items`, `match_transcript_chunks`, `match_document_chunks`) return a 0–1 cosine similarity, called from server code with `supabase.rpc`.

**How it's used:**

- **Filtered search:** vector similarity plus SQL filters on `project_id`. `match_items` joins `items`/`meetings` at query time, so **review state, owner and meeting title are always live**: an item a reviewer later quarantines drops out of search immediately (a copied vector payload would have gone stale).
- **Cross-meeting contradiction detection:** each new decision is embedded and searched; a **> 0.85**-similar decision from a *different* meeting is written to `contradictions`. A decision with a `supersedes_hint` (e.g. "use MongoDB") is linked to the earlier decision it replaces when that decision scores **≥ 0.65** (short hint phrases score lower against full sentences than sentence-vs-sentence).
- **Dependency resolution:** `dependency_hints` (always on the item that is *waiting*) are embedded and searched within the project; matches **> 0.7** populate `depends_on`, which the risk monitor uses for the "blocked" rule.
- **RAG for Ask:** one query embedding fans out across all 3 tables; the assistant answers only from results with `[Meeting Title]` citations and refuses to fabricate.
- **Cross-project:** the `cross-project` insight engine finds **> 0.88** parallels in other projects' decisions; the `recurring-blocker` engine clusters dependency-hint embeddings at **> 0.8** cosine.
- **Quarantine invariant:** quarantined items are saved to Postgres for human triage but **never embedded**, so a hallucination can't surface in search or citations.
- **Locked down:** row-level security is on with no policies and the search functions are revoked from `anon`/`authenticated`, so only server routes (service-role key) can read or write vectors.
- **Resilient:** vector reads and writes retry transient network errors and rate limits (`lib/retry.ts`).

---

### Enkrypt AI Integration

Enkrypt is Helm's **safety spine** — four checkpoints wrapping the pipeline end to end, two of them hard gates. Base `https://api.enkryptai.com`; the helper surfaces the full error body (not just status) so detector-config errors are debuggable.

| # | Checkpoint | Detector / endpoint | On flag |
|---|---|---|---|
| **1** | **Prompt injection** | `injection_attack` → `/guardrails/detect`, on the **raw transcript before any LLM** | **HARD GATE** — HTTP 400, pipeline halts |
| **2** | **Adherence + Hallucination** | `/guardrails/adherence` + `/guardrails/relevancy`, per item | → trust score → 3-tier routing |
| **3** | **PII** | `pii` (+ explicit `entities` from Enkrypt's catalogue: `email_address`, `phone_number`, `payment_card_number`, …) → `/guardrails/detect` | Detect + regex-redact **before** storage |
| **4** | **Policy / Relevancy** | `policy_violation` (+ `policy_text`) + `toxicity` on follow-up drafts | **HARD GATE** — HTTP 422, draft blocked |

**Trust score computation & 3-tier routing** (`scoreTrustItems`):

```ts
const trust_score = !adherent ? 0.0        // hallucination -> quarantine
  : relevant ? 0.9                          // grounded + on-topic -> auto (dashboard)
  : hasFinancialClaim ? 0.4                 // adherent, off-topic, $ figure -> quarantine
  : 0.7;                                     // adherent, off-topic -> review
const review_state = trust_score >= 0.85 ? "auto"
  : trust_score >= 0.60 ? "pending_review" : "quarantined";
```

The signature demo case: a fabricated **"$50k budget approved"** with no grounding scores `adherence 0 → 0.0 → quarantined`, lands in the review queue (red band), and is **absent from search**. Real per-check scores are stored in each item's `enkrypt_checks` JSON and surfaced as colored trust badges throughout the UI.

**Fallback mechanisms (documented, not hidden):**
- Enkrypt's **PII detector 400s** without an explicit `entities` list (`"Missing pii.entities"`), and rejects names outside its current catalogue (the older `PERSON` / `CREDIT_CARD` style now 400s). We send catalogue names; person names are deliberately excluded, because every item names its owner. If the call still fails, a **deterministic regex redactor** (PAN, card, Aadhaar, email, phone) is the fail-safe — it fails *safe*, not open, and runs before any data is stored or embedded.
- Adherence is checked against the **full transcript line** (`[MM:SS] Name: …`), not just the bare quote: "I will finish the login API" doesn't name anyone, so "Rahul will finish the login API" would otherwise be wrongly quarantined.
- Enkrypt calls retry on its per-minute rate limit (429) instead of failing the upload.
- The policy check (**CP4**) **fails closed** — if Enkrypt is unreachable, `policy_passed = false`, so a human still reviews. The toxicity response is an array (`[] = clean`), handled correctly.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js 16 (App Router) · TypeScript · Tailwind CSS v4 · lucide-react · recharts · react-big-calendar · @dnd-kit · @jitsi/react-sdk |
| **Agent Runtime** | Mastra (`@mastra/core`, `@mastra/libsql`; backend also `@mastra/qdrant`, `@mastra/duckdb`, `@mastra/observability`) · Node.js |
| **AI** | **Groq `openai/gpt-oss-120b`** (web app generation) · Google **Gemini 2.5 Flash** (backend agents) · **Gemini `gemini-embedding-001`** 3072-d embeddings · **Groq `whisper-large-v3`** transcription |
| **Database** | Supabase — Postgres + Realtime + Auth |
| **Vector DB** | Supabase **pgvector** (3 tables, `halfvec(3072)`, HNSW cosine) — formerly Qdrant Cloud |
| **Safety** | Enkrypt AI Guardrails (4 checkpoints) |
| **Email / Notify** | Resend · Slack webhooks |
| **Deployment** | Vercel (web) + Railway (Mastra backend) |

*Everything runs on free tiers / open source — no credit cards.*

---

## Project Structure

```
Helm/
├── helm-web/                        # Next.js 16 full-stack app  (Vercel)
│   ├── app/
│   │   ├── (auth)/                  # login / signup (Supabase Auth)
│   │   ├── api/                     # ~70 route handlers (pipeline, search, followup, chat, rooms...)
│   │   ├── page.tsx  items/ decisions/ meetings/ review/ followups/
│   │   ├── search/ chat/ calendar/ team/ reports/ rooms/ observability/ settings/
│   │   └── components/              # UI (Sidebar, Kanban, Trust badges, chat, calendar...)
│   ├── lib/
│   │   ├── mastra/                  # EMBEDDED Mastra runtime
│   │   │   ├── index.ts             #   Mastra({ 6 workflows, 2 agents, 4 scorers, LibSQL })
│   │   │   ├── agents/              #   extraction-agent, followup-agent
│   │   │   ├── workflows/           #   followup-hitl, risk-monitor, reminder,
│   │   │   │                        #   weekly-report, strategic-insight, pipeline-supervisor
│   │   │   ├── scorers/             #   4 deterministic eval scorers
│   │   │   └── schemas/             #   shared Zod item schema
│   │   ├── vector-store.ts          # pgvector writes + searches (match_* RPCs)
│   │   ├── transcript-chunks.ts     # shared ~45s transcript chunker
│   │   ├── retry.ts                 # retry for 429 / 5xx / network drops
│   │   ├── model.ts  security.ts  observability.ts  mailer.ts  diarize.ts
│   ├── supabase/pgvector.sql        # one-time vector schema (run in SQL Editor)
│   └── package.json
│
└── Helm/  (helm-mastra)             # Standalone Mastra backend  (Railway; not used by the website)
    └── src/mastra/
        ├── index.ts                 # Mastra({ 5 agents, 5 tools, 5 workflows, 4 scorers,
        │                            #          CompositeStore + Observability + Pino })
        ├── agents/                  # supervisor · extraction · followup · ask · brief
        ├── tools/                   # dependency-resolver · qdrant-search · qdrant-write
        │                            # · enkrypt-check · pii-redactor
        ├── workflows/               # risk-monitor · followup-hitl · reminder
        │                            # · weekly-report · strategic-insight
        ├── scorers/                 # extraction-scorer (4)
        └── schemas/                 # item.schema.ts
```

---

## Screenshots / Demo

> **Demo video:** `<add-link>`   ·   **Live:** https://helm-gray.vercel.app

| Screen | Shows |
|---|---|
| **Dashboard** | *(screenshot)* Trust-scored action items sorted blocked → at-risk → open, strategic signals, approval-queue widget |
| **Review Queue** | *(screenshot)* The quarantined `$50k` hallucination with its source-quote diff |
| **Approval Queue** | *(screenshot)* A tiered follow-up draft with the Enkrypt "policy passed" badge and **Approve & send** |
| **Ask** | *(screenshot)* *"Why did we switch databases?"* → cited answer noting the superseded MongoDB decision |
| **Live Room** | *(screenshot)* Jitsi room recording, ends → auto-transcribes → items appear |
| **Team / Reports** | *(screenshot)* Manager team-status table + weekly report with meeting-ROI badges |

---

## Getting Started

```bash
# 1 - Frontend (Next.js full-stack app, includes embedded Mastra)
cd helm-web
npm install
cp .env.example .env.local      # fill in the values (see below)
npm run dev                     # -> http://localhost:3000

# 2 - (optional) Standalone Mastra backend + playground
cd ../Helm
npm install
cp .env.example .env            # backend uses SUPABASE_URL (no NEXT_PUBLIC_ prefix)
npm run dev                     # -> Mastra dev playground

# 3 - One-time DB setup, both in the Supabase SQL Editor:
#     a) GET /api/setup-db returns idempotent SQL for the extended tables
#     b) run helm-web/supabase/pgvector.sql for vector memory
```

---

## Environment Variables

**`helm-web/.env.local`** (frontend + embedded Mastra):

```bash
NEXT_PUBLIC_SUPABASE_URL=          # Supabase project URL
NEXT_PUBLIC_SUPABASE_ANON_KEY=     # anon key (client)
SUPABASE_SERVICE_ROLE_KEY=         # service-role key (server routes)
NEXT_PUBLIC_SITE_URL=              # canonical origin for auth email links (prod)
GOOGLE_GENERATIVE_AI_API_KEY=      # Gemini embeddings + audio diarization
GROQ_API_KEY=                      # Whisper transcription + text generation
GROQ_MODEL=                        # optional, default openai/gpt-oss-120b
ENKRYPT_API_KEY=                   # 4 safety checkpoints
RESEND_API_KEY=                    # email delivery (optional -> console fallback)
RESEND_FROM=                       # verified sender (optional)
SLACK_WEBHOOK_URL=                 # reminder / report digests (optional)
NEXT_PUBLIC_JITSI_DOMAIN=          # meeting host (default meet.jit.si)
```

Vector memory needs no variables of its own: it uses the Supabase URL and service-role key.

**`Helm/.env`** (standalone Mastra backend) uses **non-prefixed** `SUPABASE_URL` / `SUPABASE_ANON_KEY` plus `GOOGLE_GENERATIVE_AI_API_KEY`, `QDRANT_*`, `ENKRYPT_API_KEY`, `GROQ_API_KEY`, `SLACK_WEBHOOK_URL`.

---

## Live Deployment

| Surface | URL |
|---|---|
| **Frontend (Next.js + embedded Mastra)** | https://helm-gray.vercel.app |
| **Mastra Backend (playground / observability)** | https://hidevs-production.up.railway.app |
| **Database** | Supabase Cloud (Postgres + Realtime + Auth) |
| **Vector DB** | Supabase pgvector (same project) |

---

## Team

A **2-person team** competing in the **HiDevs × Mastra AI Agent Hackathon 2026 Finale** — India's first TypeScript-only AI agent hackathon.

- **Member 1** — Backend, AI pipeline, Mastra agents/workflows/tools, database
- **Member 2** — Frontend, UI/UX, role-based experience

---

## Hackathon Context

Built for the **"AI Meeting Intelligence & Action Command Center"** track of the HiDevs × Mastra AI Agent Hackathon 2026, judged by engineers from **Mastra, Qdrant, and Enkrypt AI**. Helm was designed to maximize the three weighted integration criteria — **Mastra depth (agents · workflows · tools · evals · HITL), Qdrant quality (multi-collection hybrid search · contradiction detection · RAG), and Enkrypt coverage (4 checkpoints · trust tiers · quarantine)** — while proving real problem impact: *closing the loop between what a meeting decides and what actually gets done, safely.* (The vector layer was judged on Qdrant; it has since moved to Supabase pgvector, see [Vector Memory](#vector-memory--supabase-pgvector).)

<div align="center">

**Helm — turning meetings into tracked, trustworthy, executed work.**
Built on Mastra · Supabase pgvector · Enkrypt AI

</div>
