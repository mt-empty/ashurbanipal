-- The `orders` service's database in the showcase video: a small shop. Synthetic and deterministic
-- (no random()), so every recording shows the same rows. The story is a bug in
-- dev: from order 1042 on, shipments are assigned to the Lille warehouse, which is closed, and stay held.

create table customers (
  id int primary key,
  name text not null,
  email text not null unique,
  country text not null,
  created_at timestamptz not null
);
create table addresses (
  id int primary key,
  customer_id int not null references customers,
  city text not null,
  postcode text not null
);
create table categories (
  id int primary key,
  name text not null
);
create table products (
  id int primary key,
  category_id int not null references categories,
  name text not null,
  price numeric(8,2) not null
);
create table coupons (
  code text primary key,
  percent_off int not null
);
create table orders (
  id int primary key,
  customer_id int not null references customers,
  address_id int not null references addresses,
  coupon_code text references coupons,
  status text not null,
  total numeric(8,2) not null,
  created_at timestamptz not null
);
create table order_items (
  order_id int not null references orders,
  line int not null,
  product_id int not null references products,
  quantity int not null,
  primary key (order_id, line)
);
create table payments (
  id int primary key,
  order_id int not null references orders,
  status text not null,
  amount numeric(8,2) not null,
  method text not null,
  provider jsonb not null,
  paid_at timestamptz
);
create table refunds (
  id int primary key,
  payment_id int not null references payments,
  amount numeric(8,2) not null,
  reason text not null
);
create table carriers (
  id int primary key,
  name text not null
);
create table warehouses (
  id int primary key,
  city text not null,
  status text not null
);
create table stock (
  warehouse_id int not null references warehouses,
  product_id int not null references products,
  quantity int not null,
  primary key (warehouse_id, product_id)
);
create table shipments (
  id int primary key,
  order_id int not null references orders,
  warehouse_id int not null references warehouses,
  carrier_id int references carriers,
  status text not null
);
create table shipment_events (
  id int primary key,
  shipment_id int not null references shipments,
  message text not null,
  happened_at timestamptz not null
);
create table reviews (
  id int primary key,
  product_id int not null references products,
  customer_id int not null references customers,
  stars int not null
);

comment on column orders.status is 'pending, paid, shipped or delivered';
comment on column shipments.status is 'held, packed, in_transit or delivered';
comment on column payments.provider is 'What the payment provider told us.';

insert into customers
select i, f || ' ' || l, lower(f || '.' || l) || i || '@example.com',
       (array['NL', 'DE', 'FR', 'ES', 'SE'])[1 + i % 5],
       timestamptz '2026-01-04 09:12+00' + make_interval(days => i * 3, mins => i * 47)
from generate_series(1, 80) i,
     lateral (select (array['Ana', 'Jonas', 'Mira', 'Tom', 'Leila', 'Sven', 'Priya', 'Hugo', 'Wei', 'Clara'])[1 + (i - 1) % 10] f,
                     (array['Silva', 'Becker', 'Novak', 'Visser', 'Haddad', 'Lind', 'Patel', 'Moreau'])[1 + (i - 1) % 8] l) n;
insert into addresses
select i, i, (array['Utrecht', 'Hamburg', 'Lyon', 'Valencia', 'Malmö'])[1 + i % 5], (10000 + i * 137)::text
from generate_series(1, 80) i;
insert into categories values (1, 'Coffee'), (2, 'Kitchen'), (3, 'Desk');
insert into products
select i, 1 + (i - 1) / 4, name, price from (values
  (1, 'Pour-over kettle', 64.00), (2, 'Burr grinder', 129.00), (3, 'Dripper', 24.50), (4, 'Paper filters', 6.90),
  (5, 'Chef''s knife', 89.00), (6, 'Cutting board', 42.00), (7, 'Cast-iron pan', 58.00), (8, 'Apron', 29.00),
  (9, 'Desk lamp', 74.00), (10, 'Notebook', 12.00), (11, 'Pen set', 18.50), (12, 'Cable tray', 21.00)
) p(i, name, price);
insert into coupons values ('WELCOME10', 10), ('SPRING15', 15);
insert into orders
select i, c, c, case when i % 9 = 0 then 'WELCOME10' when i % 14 = 0 then 'SPRING15' end,
       case when i > 1052 then 'pending' when i >= 1042 then 'paid' when i % 6 = 0 then 'shipped' when i % 11 = 0 then 'paid' else 'delivered' end,
       (18 + (i * 37) % 190)::numeric + 0.5 * (i % 2),
       timestamptz '2026-12-01 08:00+00' + make_interval(hours => (i - 900) * 3, mins => (i * 17) % 60)
from generate_series(900, 1060) i, lateral (select 1 + (i * 7 + 27) % 80 c) x;
insert into order_items
select o.id, l, 1 + (o.id * 5 + l * 3) % 12, 1 + (o.id + l) % 3 from orders o, generate_series(1, 2) l;
insert into payments
select 7000 + o.id - 900, o.id, case when o.status = 'pending' then 'open' else 'captured' end, o.total,
       (array['card', 'ideal', 'paypal'])[1 + o.id % 3],
       jsonb_build_object('ref', 'pay_' || 8000 + (o.id * 137 + 88) % 1000, 'via', (array['stripe', 'adyen'])[1 + o.id % 2]),
       case when o.status <> 'pending' then o.created_at + interval '2 minutes' end
from orders o;
insert into refunds select i, 7000 + i * 11, 12.00, 'arrived late' from generate_series(1, 9) i;
insert into carriers values (1, 'PostNL'), (2, 'DHL'), (3, 'DPD');
insert into warehouses values (1, 'Rotterdam', 'open'), (2, 'Leipzig', 'open'), (3, 'Lille', 'closed');
insert into stock select w, p, (w * 31 + p * 17) % 90 from generate_series(1, 3) w, generate_series(1, 12) p;
insert into shipments
select 3000 + o.id - 900, o.id, case when h then 3 else 1 + o.id % 2 end,
       case when h then null else 1 + o.id % 3 end,
       case when h then 'held' when o.status = 'delivered' then 'delivered' when o.status = 'shipped' then 'in_transit' else 'packed' end
from orders o, lateral (select o.id >= 1042 h) x where o.status <> 'pending';
insert into shipment_events select row_number() over (order by s.id), s.id, 'label printed', o.created_at + interval '5 hours' from shipments s join orders o on o.id = s.order_id;
insert into reviews select i, 1 + i % 12, 1 + (i * 7) % 80, 3 + i % 3 from generate_series(1, 60) i;
analyze;
