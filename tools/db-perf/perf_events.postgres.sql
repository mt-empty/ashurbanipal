-- 500,000 rows, 16 columns; deterministic.
select setseed(0.42);
create table perf_events (
  id          bigint primary key,
  occurred_at timestamptz not null,
  shipped_on  date,
  updated_at  timestamp,
  user_id     uuid not null,
  status      text not null,
  channel     text not null,
  country     char(2) not null,
  sku         text not null,
  quantity    int not null,
  amount      numeric(12,2) not null,
  discount    real,
  is_gift     boolean not null,
  ref         uuid not null,
  notes       text,
  metadata    jsonb
);
insert into perf_events
select g,
       timestamptz '2020-01-01' + random() * interval '5 years',
       case when random() < 0.9 then date '2020-01-01' + (random() * 1900)::int end,
       timestamp '2020-01-01' + random() * interval '5 years',
       u.ids[1 + (random() * (u.n - 1))::int],
       (array['pending','paid','shipped','delivered','refunded','cancelled'])[1 + (random() * 5)::int],
       (array['web','ios','android','store','phone'])[1 + (random() * 4)::int],
       (array['AU','NZ','US','GB','DE','FR','JP','BR','IN','CA'])[1 + (random() * 9)::int],
       'SKU-' || lpad((random() * 99999)::int::text, 5, '0'),
       1 + (random() * 9)::int,
       round((random() * 2000)::numeric, 2),
       case when random() < 0.3 then (random() * 0.5)::real end,
       random() < 0.1,
       md5(g::text)::uuid,
       case when random() < 0.4 then repeat('note ', 1 + (random() * 20)::int) end,
       jsonb_build_object('source', 'gen', 'score', (random() * 100)::int, 'tags', jsonb_build_array('a', 'b'))
from generate_series(1, 500000) g,
     (select array_agg(id order by id) as ids, count(*)::int as n from users) u;
create index perf_events_occurred_at on perf_events (occurred_at);
analyze perf_events;
