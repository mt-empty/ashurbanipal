-- A login role with SELECT only that doesn't own the tables. Applied after
-- seed.sql; the `postgres-readonly` conformance job connects as it.
do $$
begin
    if not exists (select from pg_roles where rolname = 'ashurbanipal_ro') then
        create role ashurbanipal_ro login password 'ashurbanipal_ro';
    end if;
end
$$;

grant usage on schema public, other_schema, warehouse to ashurbanipal_ro;
grant select on all tables in schema public, other_schema, warehouse to ashurbanipal_ro;

-- A readable table with foreign keys to a table the role can't read, which is
-- listed and linked all the same, to one in a schema it has no USAGE on, which
-- is neither, and to a partitioned table the role can read only through the
-- parent. `partial` is a table the role can read one column of.
drop schema if exists readonly_probe cascade;
drop schema if exists readonly_probe_nousage cascade;
create schema readonly_probe;
create schema readonly_probe_nousage;
create table readonly_probe.hidden (id integer primary key);
create table readonly_probe_nousage.parent (id integer primary key);
create table readonly_probe.parted (id integer primary key) partition by range (id);
create table readonly_probe.parted_low partition of readonly_probe.parted for values from (0) to (100);
create table readonly_probe.parted_all partition of readonly_probe.parted default;
create table readonly_probe.visible (
    id integer primary key,
    hidden_id integer references readonly_probe.hidden (id),
    nousage_id integer references readonly_probe_nousage.parent (id),
    parted_id integer references readonly_probe.parted (id)
);
create table readonly_probe.partial (id integer primary key, name text, note text);
insert into readonly_probe.partial values (1, 'a', 'n');
insert into readonly_probe.parted values (1), (150);
insert into readonly_probe.visible values (1, null, null, 150);
grant usage on schema readonly_probe to ashurbanipal_ro;
grant select on readonly_probe.visible, readonly_probe.parted to ashurbanipal_ro;
grant select (name), insert (note) on readonly_probe.partial to ashurbanipal_ro;
grant select on readonly_probe_nousage.parent to ashurbanipal_ro;
