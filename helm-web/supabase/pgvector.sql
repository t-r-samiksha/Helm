-- Helm: vector storage in Supabase (replaces Qdrant)
-- Run once in the Supabase SQL Editor. Safe to re-run: every statement is
-- "if not exists" / "or replace". Only ADDS objects; existing tables are untouched.
-- Code side: lib/vector-store.ts

-- 1. Turn on pgvector (halfvec type needs pgvector 0.7+, which Supabase ships)
create extension if not exists vector with schema extensions;

-- 2. Item vectors: one row per (non-quarantined) item
create table if not exists public.item_embeddings (
  item_id    uuid primary key references public.items(id) on delete cascade,
  embedding  extensions.halfvec(3072) not null,
  created_at timestamptz not null default now()
);

-- 3. Transcript chunks (~45-second windows of each meeting)
create table if not exists public.transcript_chunks (
  id          uuid primary key default gen_random_uuid(),
  meeting_id  uuid not null references public.meetings(id) on delete cascade,
  project_id  uuid,
  chunk_index int  not null,
  chunk_text  text not null,
  start_time  real,
  end_time    real,
  embedding   extensions.halfvec(3072) not null,
  created_at  timestamptz not null default now(),
  unique (meeting_id, chunk_index)
);

-- 4. Uploaded-document chunks
create table if not exists public.document_chunks (
  id          uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  project_id  uuid,
  chunk_index int  not null,
  chunk_text  text not null,
  embedding   extensions.halfvec(3072) not null,
  created_at  timestamptz not null default now(),
  unique (document_id, chunk_index)
);

-- 5. Fast cosine-similarity indexes (HNSW on halfvec supports up to 4000 dims)
create index if not exists item_embeddings_hnsw
  on public.item_embeddings using hnsw (embedding extensions.halfvec_cosine_ops);
create index if not exists transcript_chunks_hnsw
  on public.transcript_chunks using hnsw (embedding extensions.halfvec_cosine_ops);
create index if not exists document_chunks_hnsw
  on public.document_chunks using hnsw (embedding extensions.halfvec_cosine_ops);
create index if not exists transcript_chunks_project_idx on public.transcript_chunks (project_id);
create index if not exists document_chunks_project_idx   on public.document_chunks (project_id);

-- 6. Lock the tables to server-side access only.
--    RLS on with no policies: the browser's anon key reads nothing;
--    server routes use the service-role key, which bypasses RLS.
alter table public.item_embeddings   enable row level security;
alter table public.transcript_chunks enable row level security;
alter table public.document_chunks   enable row level security;

-- 7. Search functions. similarity = 1 - cosine distance (0..1, same scale
--    Qdrant used, so existing thresholds keep their meaning).
--    review_state and meeting title are read LIVE from items/meetings.
create or replace function public.match_items(
  query_embedding     text,               -- JSON array string, e.g. '[0.1, ...]'
  match_count         int     default 10,
  filter_project      uuid    default null,
  exclude_quarantined boolean default true
)
returns table (
  item_id uuid, item_text text, item_type text, owner text,
  meeting_id uuid, meeting_title text, project_id uuid,
  trust_score real, review_state text, supersedes_hint text,
  similarity double precision
)
language sql stable
set search_path = public, extensions
as $$
  select i.id, i.text, i.type, i.owner,
         i.meeting_id, m.title, i.project_id,
         i.trust_score, i.review_state, i.supersedes_hint,
         1 - (e.embedding <=> query_embedding::halfvec(3072))
  from public.item_embeddings e
  join public.items i on i.id = e.item_id
  left join public.meetings m on m.id = i.meeting_id
  where (filter_project is null or i.project_id = filter_project)
    and (not exclude_quarantined or i.review_state is distinct from 'quarantined')
  order by e.embedding <=> query_embedding::halfvec(3072)
  limit match_count;
$$;

create or replace function public.match_transcript_chunks(
  query_embedding text,
  match_count     int  default 5,
  filter_project  uuid default null
)
returns table (
  meeting_id uuid, meeting_title text, chunk_index int, chunk_text text,
  start_time real, end_time real, project_id uuid, similarity double precision
)
language sql stable
set search_path = public, extensions
as $$
  select c.meeting_id, m.title, c.chunk_index, c.chunk_text,
         c.start_time, c.end_time, c.project_id,
         1 - (c.embedding <=> query_embedding::halfvec(3072))
  from public.transcript_chunks c
  left join public.meetings m on m.id = c.meeting_id
  where (filter_project is null or c.project_id = filter_project)
  order by c.embedding <=> query_embedding::halfvec(3072)
  limit match_count;
$$;

create or replace function public.match_document_chunks(
  query_embedding text,
  match_count     int  default 4,
  filter_project  uuid default null
)
returns table (
  document_id uuid, document_name text, chunk_text text,
  project_id uuid, similarity double precision
)
language sql stable
set search_path = public, extensions
as $$
  select c.document_id, d.name, c.chunk_text, c.project_id,
         1 - (c.embedding <=> query_embedding::halfvec(3072))
  from public.document_chunks c
  left join public.documents d on d.id = c.document_id
  where (filter_project is null or c.project_id = filter_project)
  order by c.embedding <=> query_embedding::halfvec(3072)
  limit match_count;
$$;

-- Only the server (service role) may call the search functions.
revoke execute on function public.match_items(text, int, uuid, boolean)  from public, anon, authenticated;
revoke execute on function public.match_transcript_chunks(text, int, uuid) from public, anon, authenticated;
revoke execute on function public.match_document_chunks(text, int, uuid)   from public, anon, authenticated;
