# Helm tech stack and why we chose it

Last updated: 24 December 2026

Helm turns meeting recordings into tracked tasks and decisions. It is a TypeScript app built on Next.js and Supabase, with Mastra running the AI workflows, Qdrant as its memory and Enkrypt AI checking what the AI produces.

## The stack at a glance

| Layer | Technology | Why we use it |
| --- | --- | --- |
| Web app and API | Next.js 16, React 19, TypeScript | Pages and server routes live in one codebase and one language |
| AI workflows | Mastra | Workflows, agents, evals and human approval steps, all in TypeScript |
| Text generation | Groq, `openai/gpt-oss-120b` | Copied source quotes word for word in our tests, which our trust check needs |
| Transcription | Groq, `whisper-large-v3` | Returns timestamps for each segment of speech |
| Embeddings | Gemini, `gemini-embedding-001` | 3072-dimension vectors that match our Qdrant collections |
| Speaker labels | Jitsi speaker events, Gemini audio | Whisper gives the words but not who said them |
| Vector memory | Qdrant | Finds related items by meaning and filters them by project or review state |
| AI safety | Enkrypt AI | Checks for prompt injection, unsupported claims, personal data and policy breaches |
| Database, login, live chat | Supabase | Postgres, auth, file storage and realtime updates in one service |
| Meeting rooms | Jitsi | Embeds video calls in the app, so we did not build our own |
| Email and alerts | Resend, Slack webhooks | Simple HTTP calls for follow-ups, reminders and reports |
| Hosting | Vercel, Railway | Vercel runs the web app; Railway runs the standalone Mastra backend |

Mastra, Qdrant and Enkrypt AI were also required by the HiDevs × Mastra hackathon. The reasons above are what each one does for Helm.

## AI layer

### Mastra: workflows, agents and evals

The web app registers six Mastra workflows: follow-up, risk monitor, reminders, weekly report, strategic insights and pipeline supervisor. It also has two agents and four scorers that measure extraction quality.

The main reason for Mastra is its suspend and resume feature. A follow-up workflow drafts a message, checks it against policy, then pauses until a manager approves it. LibSQL, a small file-based database, stores the workflow state.

Main transcript processing is ordinary sequential code, not an agent choosing its own steps. An earlier model claimed to have called tools when it had not, and fixed code always runs every safety check.

### Groq: text generation and transcription

Groq runs both the language model and Whisper, so one API key covers both. Text generation reached Groq in three steps:

1. **Gemini:** the free tier was too limited, at about 20 requests a day on the model we could use.
2. **Featherless with Qwen3-32B:** worked until the subscription lapsed, and extraction then returned nothing.
3. **Groq with `gpt-oss-120b`:** the current choice, because it quotes transcripts accurately.

The Vercel AI SDK made these moves cheap. The provider is set in one file, `helm-web/lib/model.ts`.

### Gemini: embeddings and speaker labels

Embeddings stayed on Gemini because its embedding quota is separate from text generation. Changing the embedding model would also mean re-indexing everything in Qdrant.

For calls held in Helm, Jitsi's own speaker events can label who spoke at no cost. For uploaded audio, Gemini listens to the file and assigns the names. If that fails, the transcript is kept without labels.

### Qdrant: long-term memory

Qdrant stores meeting items, transcript chunks and project documents in three collections. It powers four features:

- Search by meaning across past meetings
- Answers that cite the meeting they came from
- Links between tasks that depend on each other
- Alerts when a new decision contradicts an older one

Items that fail the trust check are never added to Qdrant, so they cannot appear in search results.

### Enkrypt AI: safety checks

| Check | When it runs | What happens |
| --- | --- | --- |
| Prompt injection | Before the transcript reaches the language model | A flagged transcript is rejected |
| Adherence and relevancy | After extraction, for each item | Sets a trust score: accept, review or quarantine |
| Personal data | Before storage | Detected details are redacted |
| Policy and toxicity | On each follow-up draft | A flagged draft is blocked |

Language models can invent owners, deadlines or budgets. The adherence check compares each item with the transcript, so an unsupported claim scores 0 and is quarantined.

## App, data and integrations

### Next.js, React and TypeScript

Next.js serves the pages and the API routes, so the web app needs no separate server. Mastra is also TypeScript, so the workflows run directly inside those routes.

### Supabase

Meetings, items, owners and approvals are related records, which suits Postgres. Supabase also handles login, stores uploaded documents and pushes new chat messages to the browser, which avoids three more services.

Supabase and Qdrant do different jobs. Supabase holds the official record, while Qdrant finds things by meaning.

### Interface libraries

| Library | Used for | Why |
| --- | --- | --- |
| Tailwind CSS 4 | Styling | Keeps one theme across all pages |
| lucide-react | Icons | One consistent icon set |
| Recharts | Dashboard charts | Charts are written as React components |
| react-big-calendar, date-fns | Calendar | Ready-made calendar views and date handling |
| dnd-kit | Task board | Drag and drop between columns |
| Jitsi React SDK | Meeting rooms | Embeds the call and reports who is speaking |
| Zod | Data validation | Checks that AI output has the expected shape before it is used |

## Current limits and trade-offs

- **Workflow state on Vercel is temporary.** LibSQL writes to a temporary folder there, so a paused workflow may not survive until approval. The decision is still saved in Supabase and the email still goes out. A hosted LibSQL database would fix this.
- **Audio files are capped at 25 MB.** This is Groq's upload limit for transcription.
- **Helm depends on several outside services.** Temporary errors can be retried, but an outage or used-up quota still stops the affected feature.
- **The standalone Mastra backend is separate.** The web app does not call it; it shows the agents and tools in Mastra's own interface.
