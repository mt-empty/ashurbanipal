-- The `inventory` service's database, which the showcase video switches to.

create table bins (
  id int primary key,
  warehouse text not null,
  aisle text not null,
  product text not null,
  quantity int not null,
  counted_at timestamptz not null
);
create table products (id int primary key, name text not null);
create table reservations (
  id int primary key,
  product_id int not null references products,
  order_id int not null,
  quantity int not null
);
create table stocktakes (
  id int primary key,
  warehouse text not null,
  status text not null,
  finished_at timestamptz
);
insert into products
select i, (array['Pour-over kettle', 'Burr grinder', 'Dripper', 'Paper filters', 'Chef''s knife', 'Cutting board', 'Desk lamp', 'Notebook'])[i]
from generate_series(1, 8) i;
insert into bins
select i, (array['Lille', 'Rotterdam', 'Leipzig'])[1 + (i - 1) % 3], chr(65 + i % 6) || '-' || 10 + i % 20,
       (select name from products where id = 1 + i % 8), (i * 31) % 90, timestamptz '2026-12-24 08:00+00' + make_interval(mins => i * 3)
from generate_series(1, 96) i;
insert into reservations select i, 1 + i % 8, 1000 + i, 1 + i % 3 from generate_series(1, 60) i;
insert into stocktakes values (1, 'Rotterdam', 'done', '2026-11-30 17:20+00'), (2, 'Leipzig', 'done', '2026-12-08 16:05+00'), (3, 'Lille', 'done', '2026-12-24 09:40+00');
analyze;
