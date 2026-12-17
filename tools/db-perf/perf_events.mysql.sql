set session cte_max_recursion_depth = 600000;
create table perf_events (
  id          bigint primary key,
  occurred_at datetime(6) not null,
  shipped_on  date,
  updated_at  datetime,
  user_id     char(36) not null,
  status      varchar(16) not null,
  channel     varchar(16) not null,
  country     char(2) not null,
  sku         varchar(16) not null,
  quantity    int not null,
  amount      decimal(12,2) not null,
  discount    float,
  is_gift     boolean not null,
  ref         char(36) not null,
  notes       text,
  metadata    json,
  key perf_events_occurred_at (occurred_at)
);
insert into perf_events
with recursive seq(n) as (select 1 union all select n + 1 from seq where n < 500000)
select s.n,
       timestamp '2020-01-01 00:00:00' + interval floor(s.r1 * 157680000) second,
       case when s.r2 < 0.9 then date '2020-01-01' + interval floor(s.r3 * 1900) day end,
       timestamp '2020-01-01 00:00:00' + interval floor(s.r4 * 157680000) second,
       u.id,
       elt(1 + floor(s.r5 * 6), 'pending', 'paid', 'shipped', 'delivered', 'refunded', 'cancelled'),
       elt(1 + floor(s.r6 * 5), 'web', 'ios', 'android', 'store', 'phone'),
       elt(1 + floor(s.r7 * 10), 'AU', 'NZ', 'US', 'GB', 'DE', 'FR', 'JP', 'BR', 'IN', 'CA'),
       concat('SKU-', lpad(floor(s.r8 * 99999), 5, '0')),
       1 + floor(s.r9 * 10),
       round(s.r10 * 2000, 2),
       case when s.r11 < 0.3 then s.r12 * 0.5 end,
       s.r13 < 0.1,
       insert(insert(insert(insert(md5(s.n), 9, 0, '-'), 14, 0, '-'), 19, 0, '-'), 24, 0, '-'),
       case when s.r14 < 0.4 then repeat('note ', 1 + floor(s.r15 * 20)) end,
       json_object('source', 'gen', 'score', floor(s.r16 * 100), 'tags', json_array('a', 'b'))
from (select n, 1 + floor(rand(17) * (select count(*) from users)) as ui,
             rand(1) r1, rand(2) r2, rand(3) r3, rand(4) r4, rand(5) r5, rand(6) r6, rand(7) r7, rand(8) r8,
             rand(9) r9, rand(10) r10, rand(11) r11, rand(12) r12, rand(13) r13, rand(14) r14, rand(15) r15, rand(16) r16
      from seq) s
join (select id, row_number() over (order by id) rn from users) u on u.rn = s.ui;
analyze table perf_events;
