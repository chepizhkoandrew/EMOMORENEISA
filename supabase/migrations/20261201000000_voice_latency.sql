-- Voice latency samples, one row per metric per turn / request, in ms.
-- Written only by the API (service role), in batches. Numbers only: no audio,
-- no transcript text. RLS on with no policies: clients cannot read or write.
--
-- feature: live_call | chat | roleplay | stt | tts
-- source:  relay  (Live Call relay clock)
--          device (iPhone clock, sent per turn by the app)
--          server (legacy HTTP endpoints)
-- metric (live_call/relay):  speech_end_to_first_audio, model_ttfa_est,
--                            text_turn_to_first_audio, client_rtt, upstream_rtt
-- metric (live_call/device): perceived, mic_end_to_first_byte, playout,
--                            output_latency, opening_perceived, opening_first_byte
-- metric (legacy/server):    server_total, llm_total, stt_trim, stt_model, tts_total
create table if not exists public.voice_latency (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  feature     text not null,
  source      text not null,
  metric      text not null,
  ms          integer not null,
  session_id  uuid,
  user_id     uuid references auth.users(id) on delete cascade,
  turn        integer,
  meta        jsonb not null default '{}'::jsonb
);
create index if not exists voice_latency_feature_metric_idx
  on public.voice_latency (feature, metric, created_at desc);
create index if not exists voice_latency_user_idx
  on public.voice_latency (user_id);
alter table public.voice_latency enable row level security;

-- p50 / p95 / count per feature · source · metric, overall (day = null) and
-- per UTC day, for the last `days` days. Optionally skip some users (e.g. the
-- developer's own test calls).
create or replace function public.voice_latency_report(days integer default 30, exclude_users uuid[] default '{}')
returns table (feature text, source text, metric text, day date, n bigint, p50_ms numeric, p95_ms numeric)
language sql stable security definer set search_path = public as $$
  select v.feature, v.source, v.metric,
         (case when grouping(date_trunc('day', v.created_at)) = 1 then null
               else date_trunc('day', v.created_at)::date end) as day,
         count(*) as n,
         round(percentile_cont(0.5)  within group (order by v.ms)::numeric) as p50_ms,
         round(percentile_cont(0.95) within group (order by v.ms)::numeric) as p95_ms
  from public.voice_latency v
  where v.created_at > now() - make_interval(days => days)
    and (v.user_id is null or not (v.user_id = any(exclude_users)))
  group by grouping sets ((v.feature, v.source, v.metric), (v.feature, v.source, v.metric, date_trunc('day', v.created_at)))
  order by 1, 2, 3, 4 nulls first;
$$;
revoke all on function public.voice_latency_report(integer, uuid[]) from public, anon, authenticated;
