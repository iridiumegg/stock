-- ES2 Stock Room: database setup.
-- Supabase > SQL Editor > New query > paste this whole file > Run.
-- Safe to run again: it never deletes your data.
--
-- Tables live in the private "stock" schema, which the web API cannot reach.
-- The app only calls the functions in part 3, and each one checks who is asking.

-- 1. TABLES ------------------------------------------------------------------
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists stock;
revoke all on schema stock from public, anon, authenticated;

-- Sorts job 26-9 before 26-10, the way people read numbers.
create collation if not exists stock.natural_order (provider = icu, locale = 'en-u-kn-true');

create table if not exists stock.settings (
  only_row boolean primary key default true check (only_row),
  room_key text not null default encode(extensions.gen_random_bytes(8), 'hex')
);
insert into stock.settings default values on conflict do nothing;

-- The people who can open the admin pages. Add them with add-admin.sql.
create table if not exists stock.admin (
  user_id uuid not null references auth.users(id) on delete cascade
);
alter table stock.admin drop column if exists only_row;   -- early versions allowed one admin
alter table stock.admin add column if not exists name text not null default 'Admin' check (length(name) between 1 and 80);
create unique index if not exists admin_user_id_key on stock.admin (user_id);

create table if not exists stock.items (
  id uuid primary key default gen_random_uuid(),
  stock_no text not null check (length(stock_no) between 1 and 40),
  name text not null check (length(name) between 1 and 160),
  category text not null default '' check (length(category) <= 60),
  location text not null default '' check (length(location) <= 40),
  unit text not null default 'ea' check (length(unit) between 1 and 12),
  qty integer not null default 0 check (qty >= 0),
  min_qty integer not null default 0 check (min_qty >= 0),
  archived boolean not null default false,
  is_sample boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists items_stock_no_key on stock.items (lower(stock_no));

create table if not exists stock.jobs (
  id uuid primary key default gen_random_uuid(),
  job_no text not null check (length(job_no) between 1 and 40),
  name text not null check (length(name) between 1 and 160),
  open boolean not null default true,
  is_sample boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists jobs_job_no_key on stock.jobs (lower(job_no));

create table if not exists stock.techs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  pin_hash text,
  active boolean not null default true,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  is_sample boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists techs_name_key on stock.techs (lower(name));

create table if not exists stock.sessions (
  token_hash bytea primary key,
  tech_id uuid not null references stock.techs(id) on delete cascade,
  expires_at timestamptz not null
);

-- The permanent record. Rows are added, never edited.
create table if not exists stock.movements (
  id bigint generated always as identity primary key,
  batch_id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('take','return','receive','remove','count')),
  item_id uuid not null references stock.items(id),
  delta integer not null,
  qty_after integer not null,
  job_id uuid references stock.jobs(id),
  tech_id uuid references stock.techs(id),   -- empty = the admin did it
  note text not null default '' check (length(note) <= 300),
  reverses_id bigint unique references stock.movements(id),
  created_at timestamptz not null default now()
);
-- Material on the shelf that belongs to a job. items.qty is general stock only.
create table if not exists stock.job_stock (
  item_id uuid not null references stock.items(id) on delete cascade,
  job_id uuid not null references stock.jobs(id),
  qty integer not null check (qty >= 0),
  primary key (item_id, job_id)
);
-- Whose material a row changed: a job's, or general stock when empty.
-- (movements.job_id is the job the parts were used on.)
alter table stock.movements add column if not exists held_job_id uuid references stock.jobs(id);
create index if not exists movements_held on stock.movements (held_job_id, id desc);
alter table stock.movements drop constraint if exists movements_kind_check;
alter table stock.movements add constraint movements_kind_check
  check (kind in ('take','return','receive','remove','count','move'));
-- Name of the admin who made the change; empty when a technician did.
alter table stock.movements add column if not exists by_admin text not null default '';
-- Ordered for a job and never in general stock, so kept out of the inventory list.
alter table stock.items add column if not exists job_only boolean not null default false;
-- 'other' = a service call or warranty rather than a project.
alter table stock.jobs add column if not exists kind text not null default 'project' check (kind in ('project', 'other'));
alter table stock.jobs add column if not exists notes text not null default '' check (length(notes) <= 500);
create index if not exists movements_item on stock.movements (item_id, id desc);
create index if not exists movements_job on stock.movements (job_id, id desc);
create index if not exists movements_tech on stock.movements (tech_id, id desc);
create index if not exists movements_batch on stock.movements (batch_id);

-- 2. INTERNAL HELPERS (not reachable from the web) ---------------------------
create or replace function stock.is_admin() returns boolean
language sql stable security definer set search_path = stock, pg_temp as
$$ select exists (select 1 from admin where user_id = auth.uid()) $$;

create or replace function stock.require_admin() returns void
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  if not stock.is_admin() then
    raise exception 'Admin sign-in required.' using errcode = '42501';
  end if;
end $$;

create or replace function stock.tech_from_token(p_token text) returns uuid
language plpgsql stable security definer set search_path = stock, extensions, pg_temp as $$
declare v uuid;
begin
  select t.id into v from sessions s join techs t on t.id = s.tech_id
   where s.token_hash = digest(coalesce(p_token,''), 'sha256')
     and s.expires_at > now() and t.active;
  if v is null then
    raise exception 'Please sign in again.' using errcode = '28000';
  end if;
  return v;
end $$;

-- The only place stock levels change. Locks the row so two phones cannot
-- take the same last part.
drop function if exists stock.move(uuid,text,integer,uuid,uuid,uuid,text,bigint);
create or replace function stock.move(
  p_item uuid, p_kind text, p_delta integer, p_batch uuid,
  p_job uuid default null, p_tech uuid default null,
  p_note text default '', p_reverses bigint default null, p_held uuid default null
) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
declare it items; v_now integer; v_after bigint;
begin
  select * into it from items where id = p_item for update;
  if not found then raise exception 'That part no longer exists.'; end if;
  if p_held is null then v_now := it.qty;
  else
    select qty into v_now from job_stock where item_id = p_item and job_id = p_held;
    v_now := coalesce(v_now, 0);
  end if;
  v_after := v_now::bigint + p_delta;
  if v_after < 0 and p_held is null then
    raise exception 'Only % % of "%" in stock.', v_now, it.unit, it.name;
  elsif v_after < 0 then
    raise exception 'Only % % of "%" held for job %.', v_now, it.unit, it.name, (select job_no from jobs where id = p_held);
  end if;
  if v_after > 10000000 then raise exception 'That quantity is too large.'; end if;
  if p_held is null then
    update items set qty = v_after, job_only = job_only and p_delta <= 0, updated_at = now() where id = p_item;
  else
    insert into job_stock values (p_item, p_held, v_after) on conflict (item_id, job_id) do update set qty = excluded.qty;
  end if;
  insert into movements (batch_id, kind, item_id, delta, qty_after, job_id, tech_id, note, reverses_id, held_job_id, by_admin)
  values (p_batch, p_kind, p_item, p_delta, v_after, p_job, p_tech, left(btrim(coalesce(p_note,'')),300), p_reverses, p_held,
    coalesce((select name from admin where user_id = auth.uid()), ''));
  return v_after;
end $$;

-- Material held for jobs, for one part.
create or replace function stock.held(p_item uuid) returns json
language sql stable security definer set search_path = stock, pg_temp as
$$ select coalesce(json_agg(json_build_object('job_id', j.id, 'job_no', j.job_no, 'name', j.name, 'qty', h.qty)
     order by j.job_no collate stock.natural_order), '[]') from job_stock h join jobs j on j.id = h.job_id
    where h.item_id = p_item and h.qty > 0 $$;

-- 3A. TECHNICIAN FUNCTIONS ---------------------------------------------------
create or replace function public.room_techs(p_key text) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  if not exists (select 1 from settings where room_key = p_key) then
    raise exception 'This stock room link has expired. Tap the chip again.' using errcode = '28000';
  end if;
  return (select coalesce(json_agg(json_build_object('id', id, 'name', name) order by lower(name)), '[]')
            from techs where active and pin_hash is not null);
end $$;

-- Wrong PINs return a result instead of raising, so the failed count is kept.
-- 5 misses lock the name for 15 minutes, doubling each time up to a day.
create or replace function public.tech_login(p_key text, p_tech uuid, p_pin text) returns json
language plpgsql security definer set search_path = stock, extensions, pg_temp as $$
declare t techs; v_token text; v_fail integer; v_until timestamptz;
begin
  if not exists (select 1 from settings where room_key = p_key) then
    raise exception 'This stock room link has expired. Tap the chip again.' using errcode = '28000';
  end if;
  select * into t from techs where id = p_tech and active and pin_hash is not null for update;
  if not found then return json_build_object('ok', false, 'reason', 'unknown'); end if;
  if t.locked_until > now() then
    return json_build_object('ok', false, 'reason', 'locked', 'until', t.locked_until);
  end if;
  if crypt(coalesce(p_pin,''), t.pin_hash) is distinct from t.pin_hash then
    v_fail := t.failed_attempts + 1;
    if v_fail % 5 = 0 then
      v_until := now() + least(interval '15 minutes' * power(2, least(v_fail / 5 - 1, 10)), interval '1 day');
    end if;
    update techs set failed_attempts = v_fail, locked_until = v_until where id = t.id;
    if v_until is not null then
      return json_build_object('ok', false, 'reason', 'locked', 'until', v_until);
    end if;
    return json_build_object('ok', false, 'reason', 'pin', 'left', 5 - v_fail % 5);
  end if;
  update techs set failed_attempts = 0, locked_until = null where id = t.id;
  delete from sessions where expires_at < now();
  v_token := encode(gen_random_bytes(32), 'hex');
  insert into sessions values (digest(v_token, 'sha256'), t.id, now() + interval '90 days');
  return json_build_object('ok', true, 'token', v_token, 'name', t.name);
end $$;

create or replace function public.tech_logout(p_token text) returns void
language sql security definer set search_path = stock, extensions, pg_temp as
$$ delete from sessions where token_hash = digest(coalesce(p_token,''), 'sha256') $$;

create or replace function public.tech_state(p_token text) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
declare v_tech uuid := stock.tech_from_token(p_token);
begin
  return json_build_object(
    'name', (select name from techs where id = v_tech),
    'items', (select coalesce(json_agg(json_build_object('id', id, 'stock_no', stock_no, 'name', name,
        'category', category, 'location', location, 'unit', unit, 'qty', qty, 'min_qty', min_qty, 'job_only', job_only, 'held', stock.held(id))
        order by stock_no collate stock.natural_order), '[]') from items where not archived),
    'jobs', (select coalesce(json_agg(json_build_object('id', id, 'job_no', job_no, 'name', name, 'notes', notes)
        order by job_no collate stock.natural_order desc), '[]') from jobs where open),
    'recent_jobs', (select coalesce(json_agg(job_id order by last desc), '[]') from (
        select m.job_id, max(m.id) as last from movements m join jobs j on j.id = m.job_id and j.open
         where m.tech_id = v_tech group by m.job_id order by last desc limit 3) r));
end $$;

-- p_lines: [{"item":"<uuid>","qty":2,"from":"<job uuid, or null for stock>"}, ...]. p_batch is made on the phone, so
-- pressing the button again after a dropped signal never counts twice.
create or replace function public.tech_submit(p_token text, p_batch uuid, p_kind text, p_job uuid, p_lines jsonb) returns json
language plpgsql security definer set search_path = stock, pg_temp as $$
declare v_tech uuid := stock.tech_from_token(p_token); r record; o record; v_owner uuid; v_left bigint;
begin
  if p_kind is null or p_kind not in ('take','return') then raise exception 'Choose take or return.'; end if;
  if p_batch is null then raise exception 'Missing checkout number. Refresh and try again.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_batch::text, 0));
  select tech_id into v_owner from movements where batch_id = p_batch limit 1;
  if found then
    if v_owner is distinct from v_tech then raise exception 'Refresh and try again.'; end if;
    return json_build_object('ok', true, 'repeat', true);
  end if;
  -- The lock stops the admin closing or removing the job mid-checkout.
  perform 1 from jobs where id = p_job and open for share;
  if not found then raise exception 'Choose an open job number.'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) not between 1 and 200 then
    raise exception 'Pick at least one part.';
  end if;
  if exists (select 1 from jsonb_array_elements(p_lines) l
             where l->>'item' is null or coalesce(l->>'qty','') !~ '^[1-9][0-9]{0,5}$') then
    raise exception 'Every quantity must be a whole number above zero.';
  end if;
  -- Fixed lock order, so two large checkouts cannot deadlock.
  for r in select (l->>'item')::uuid as item, (l->>'from')::uuid as held, sum((l->>'qty')::int)::int as qty
             from jsonb_array_elements(p_lines) l group by 1, 2 order by 1, 2 loop
    if exists (select 1 from items where id = r.item and archived) then
      raise exception 'One of those parts was removed from the list. Refresh and try again.';
    end if;
    if p_kind = 'take' then
      perform stock.move(r.item, 'take', -r.qty, p_batch, p_job, v_tech, '', null, r.held);
      continue;
    end if;
    -- Nobody can return more than this job took. Parts go back to whoever owned
    -- them: job material first, then stock.
    perform 1 from items where id = r.item for update;
    v_left := r.qty;
    for o in select held_job_id, -sum(delta) as qty from movements where item_id = r.item and job_id = p_job
              group by held_job_id having -sum(delta) > 0 order by held_job_id is null, held_job_id = p_job desc, held_job_id loop
      exit when v_left = 0;
      perform stock.move(r.item, 'return', least(v_left, o.qty)::int, p_batch, p_job, v_tech, '', null, o.held_job_id);
      v_left := v_left - least(v_left, o.qty);
    end loop;
    if v_left > 0 then
      raise exception 'Only % of "%" logged out to this job. Check the job number, or ask the admin to add the rest.',
        r.qty - v_left, (select name from items where id = r.item);
    end if;
  end loop;
  return json_build_object('ok', true);
end $$;

create or replace function public.tech_history(p_token text) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
declare v_tech uuid := stock.tech_from_token(p_token);
begin
  return (select coalesce(json_agg(x order by x.id desc), '[]') from (
    select m.id, m.created_at, m.kind, m.delta, m.note, m.reverses_id is not null as undo, i.name as item, i.stock_no, i.unit, j.job_no, j.name as job, h.job_no as held_no
      from movements m join items i on i.id = m.item_id left join jobs j on j.id = m.job_id left join jobs h on h.id = m.held_job_id
     where m.tech_id = v_tech order by m.id desc limit 60) x);
end $$;

-- 3B. ADMIN FUNCTIONS --------------------------------------------------------
create or replace function public.admin_state() returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  return json_build_object(
    'room_key', (select room_key from settings),
    'has_sample', exists (select 1 from items where is_sample) or exists (select 1 from jobs where is_sample)
               or exists (select 1 from techs where is_sample),
    'items', (select coalesce(json_agg(to_jsonb(i) - 'created_at' || jsonb_build_object('held', stock.held(i.id))), '[]') from items i),
    'jobs', (select coalesce(json_agg(to_jsonb(j) || jsonb_build_object(
        'units', coalesce(u.units, 0), 'last_at', u.last_at,
        'parts', (select count(*) from (select item_id from job_stock where job_id = j.id and qty > 0 union
                    select item_id from movements where job_id = j.id group by item_id having sum(delta) <> 0) p))), '[]')
        from jobs j left join (select job_id, -sum(delta) as units, max(created_at) as last_at
                                 from movements group by job_id) u on u.job_id = j.id),
    'techs', (select coalesce(json_agg(json_build_object('id', t.id, 'name', t.name, 'active', t.active,
        'is_sample', t.is_sample, 'has_pin', t.pin_hash is not null, 'locked', coalesce(t.locked_until > now(), false),
        'last_at', (select max(created_at) from movements m where m.tech_id = t.id)) order by lower(t.name)), '[]')
        from techs t));
end $$;

drop function if exists public.admin_save_item(uuid,text,text,text,text,text,integer,integer);
create or replace function public.admin_save_item(p_id uuid, p_stock_no text, p_name text, p_category text,
  p_location text, p_unit text, p_min integer, p_qty integer default 0, p_job uuid default null) returns uuid
language plpgsql security definer set search_path = stock, pg_temp as $$
declare v_id uuid := p_id;
begin
  perform stock.require_admin();
  if btrim(coalesce(p_name,'')) = '' then raise exception 'A part name is required.'; end if;
  if p_id is null and btrim(coalesce(p_stock_no,'')) = '' then p_stock_no := stock.next_no('OTHER'); end if;
  if btrim(coalesce(p_stock_no,'')) = '' then
    raise exception 'A stock number is required.';
  end if;
  if p_id is null then
    if coalesce(p_qty,0) < 0 then raise exception 'Quantity cannot be below zero.'; end if;
    insert into items (stock_no, name, category, location, unit, min_qty)
    values (btrim(p_stock_no), btrim(p_name), btrim(coalesce(p_category,'')), btrim(coalesce(p_location,'')),
            coalesce(nullif(btrim(p_unit),''),'ea'), greatest(coalesce(p_min,0),0)) returning id into v_id;
    if coalesce(p_qty,0) > 0 then
      perform stock.move(v_id, 'receive', p_qty, gen_random_uuid(), null, null, 'Starting quantity', null, p_job);
    end if;
  else
    update items set stock_no = btrim(p_stock_no), name = btrim(p_name), category = btrim(coalesce(p_category,'')),
      location = btrim(coalesce(p_location,'')), unit = coalesce(nullif(btrim(p_unit),''),'ea'),
      min_qty = greatest(coalesce(p_min,0),0), is_sample = false, updated_at = now() where id = p_id;
    if not found then raise exception 'That part no longer exists.'; end if;
  end if;
  return v_id;
exception when unique_violation then
  raise exception 'Stock number % is already used by "%"%.', btrim(p_stock_no), (select name from items where lower(stock_no) = lower(btrim(p_stock_no))),
    (select case when archived then ', under Removed parts' when job_only then ', under Ordered for jobs' else '' end from items where lower(stock_no) = lower(btrim(p_stock_no)));
end $$;

-- receive adds p_qty, remove subtracts it, count sets the shelf quantity to it.
-- p_job picks that job's material; empty means general stock.
-- p_batch is made when the window opens, so saving again after a dropped
-- signal never counts twice.
drop function if exists public.admin_adjust(uuid,text,integer,text);
drop function if exists public.admin_adjust(uuid,text,integer,text,uuid);
create or replace function public.admin_adjust(p_item uuid, p_kind text, p_qty integer, p_note text, p_job uuid default null,
  p_batch uuid default null) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
declare v_now integer; v_delta integer; m movements;
begin
  perform stock.require_admin();
  if p_batch is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_batch::text, 0));
    select * into m from movements where batch_id = p_batch limit 1;
    if found then
      if m.item_id = p_item and m.kind = p_kind and m.held_job_id is not distinct from p_job
         and p_qty = (case p_kind when 'count' then m.qty_after else abs(m.delta) end) then return m.qty_after; end if;
      raise exception 'Your first try was already saved. Close this window and check the count before changing it.';
    end if;
  end if;
  if p_qty is null or p_qty < 0 or (p_qty = 0 and p_kind <> 'count') then raise exception 'Enter a quantity.'; end if;
  select qty into v_now from items where id = p_item for update;
  if not found then raise exception 'That part no longer exists.'; end if;
  if p_job is not null then
    v_now := coalesce((select qty from job_stock where item_id = p_item and job_id = p_job), 0);
  end if;
  v_delta := case p_kind when 'receive' then p_qty when 'remove' then -p_qty when 'count' then p_qty - v_now end;
  if v_delta is null then raise exception 'Unknown stock change.'; end if;
  return stock.move(p_item, p_kind, v_delta, coalesce(p_batch, gen_random_uuid()), null, null, p_note, null, p_job);
end $$;

-- Moves material on the shelf between general stock (empty) and jobs.
drop function if exists public.admin_move(uuid,uuid,uuid,integer,text);
create or replace function public.admin_move(p_item uuid, p_from uuid, p_to uuid, p_qty integer, p_note text default '',
  p_batch uuid default null) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
declare b uuid := coalesce(p_batch, gen_random_uuid());
begin
  perform stock.require_admin();
  perform pg_advisory_xact_lock(hashtextextended(b::text, 0));
  if exists (select 1 from movements where batch_id = b) then
    if exists (select 1 from movements where batch_id = b and kind = 'move' and item_id = p_item and delta = -p_qty and held_job_id is not distinct from p_from)
       and exists (select 1 from movements where batch_id = b and kind = 'move' and item_id = p_item and delta = p_qty and held_job_id is not distinct from p_to) then
      return;
    end if;
    raise exception 'Your first try was already saved. Close this window and check the counts before changing it.';
  end if;
  if p_qty is null or p_qty < 1 then raise exception 'Enter a quantity.'; end if;
  if p_from is not distinct from p_to then raise exception 'Choose two different places.'; end if;
  perform stock.move(p_item, 'move', -p_qty, b, null, null, p_note, null, p_from);
  perform stock.move(p_item, 'move', p_qty, b, null, null, p_note, null, p_to);
end $$;

-- Jobs that have this part out on them now: taken minus returned.
create or replace function public.admin_item_jobs(p_item uuid) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  return (select coalesce(json_agg(x order by x.job_no collate stock.natural_order desc), '[]') from (
    select j.id as job_id, j.job_no, j.name, j.open, -sum(m.delta) as qty from movements m join jobs j on j.id = m.job_id
     where m.item_id = p_item group by j.id having sum(m.delta) < 0) x);
end $$;

-- Moves a part between any two of: general stock (no job), held in the stock room
-- for a job (p_*_on false), and out on a job (p_*_on true).
create or replace function public.admin_transfer(p_item uuid, p_from uuid, p_from_on boolean, p_to uuid, p_to_on boolean,
  p_qty integer, p_note text, p_batch uuid) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
declare r record; v_left integer := p_qty; v_out bigint; q integer; v_own uuid; v_to uuid;
  f_on boolean := p_from is not null and coalesce(p_from_on, false); t_on boolean := p_to is not null and coalesce(p_to_on, false);
begin
  perform stock.require_admin();
  if p_batch is null then raise exception 'Refresh the page and try again.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_batch::text, 0));
  if exists (select 1 from movements where batch_id = p_batch) then return; end if;
  if p_qty is null or p_qty < 1 then raise exception 'Enter a quantity.'; end if;
  if p_from is not distinct from p_to and f_on = t_on then raise exception 'Choose two different places.'; end if;
  if p_to is not null then
    perform 1 from jobs where id = p_to for share;
    if not found then raise exception 'That job no longer exists.'; end if;
  end if;
  perform 1 from items where id = p_item for update;
  if not found then raise exception 'That part no longer exists.'; end if;
  if f_on then
    select coalesce(-sum(delta), 0) into v_out from movements where item_id = p_item and job_id = p_from;
    if v_out < p_qty then raise exception 'Only % on job %.', greatest(v_out, 0), (select job_no from jobs where id = p_from); end if;
  end if;
  for r in
    select null::uuid as own, p_qty::bigint as n, 0 as ord where not f_on
    union all
    -- Comes back to whoever owned it, the job's own material first.
    select m.held_job_id, -sum(m.delta), case when m.held_job_id = p_from then 1 when m.held_job_id is null then 2 else 3 end
      from movements m where f_on and m.item_id = p_item and m.job_id = p_from group by m.held_job_id having sum(m.delta) < 0
    order by ord, own
  loop
    exit when v_left = 0;
    q := least(r.n, v_left); v_left := v_left - q;
    v_own := case when f_on then r.own else p_from end;
    if f_on then perform stock.move(p_item, 'return', q, p_batch, p_from, null, p_note, null, v_own); end if;
    -- Stock used on a job stays stock's, so leftovers come back to stock.
    v_to := case when t_on and v_own is null then null else p_to end;
    if v_own is distinct from v_to then
      perform stock.move(p_item, 'move', -q, p_batch, null, null, p_note, null, v_own);
      perform stock.move(p_item, 'move', q, p_batch, null, null, p_note, null, v_to);
    end if;
    if t_on then perform stock.move(p_item, 'take', -q, p_batch, p_to, null, p_note, null, v_to); end if;
  end loop;
  if v_left > 0 then raise exception 'Only % on that job.', p_qty - v_left; end if;
  if not t_on then update items set archived = false where id = p_item and archived; end if;
end $$;

-- Job close-out: everything still held for a job goes to general stock.
create or replace function public.admin_release_job(p_job uuid) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
declare r record; b uuid := gen_random_uuid(); n integer := 0;
begin
  perform stock.require_admin();
  perform 1 from items i where exists (select 1 from job_stock h where h.item_id = i.id and h.job_id = p_job) order by id for update;
  for r in select item_id, qty from job_stock where job_id = p_job and qty > 0 order by item_id loop
    perform stock.move(r.item_id, 'move', -r.qty, b, null, null, 'Job material moved to stock', null, p_job);
    perform stock.move(r.item_id, 'move', r.qty, b, null, null, 'Job material moved to stock');
    n := n + 1;
  end loop;
  return n;
end $$;

-- A part with history is hidden, not erased, so old records still read right.
create or replace function public.admin_remove_item(p_item uuid) returns text
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  perform 1 from items where id = p_item for update;
  if exists (select 1 from movements where item_id = p_item) then
    update items set archived = true, updated_at = now() where id = p_item; return 'archived';
  end if;
  delete from items where id = p_item; return 'deleted';
end $$;

create or replace function public.admin_restore_item(p_item uuid) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
begin perform stock.require_admin(); update items set archived = false, updated_at = now() where id = p_item; end $$;

drop function if exists public.admin_save_job(uuid, text, text, boolean);
create or replace function public.admin_save_job(p_id uuid, p_job_no text, p_name text, p_open boolean,
  p_kind text default null, p_notes text default null) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  if btrim(coalesce(p_name,'')) = '' and p_kind = 'other' then p_name := 'Other'; end if;
  if btrim(coalesce(p_job_no,'')) = '' or btrim(coalesce(p_name,'')) = '' then
    raise exception 'Job number and name are required.';
  end if;
  if p_id is null then
    insert into jobs (job_no, name, open, kind, notes) values (btrim(p_job_no), btrim(p_name), coalesce(p_open,true), coalesce(p_kind,'project'), btrim(coalesce(p_notes,'')));
  else
    update jobs set job_no = btrim(p_job_no), name = btrim(p_name), open = coalesce(p_open,true), kind = coalesce(p_kind, kind),
      notes = coalesce(btrim(p_notes), notes), is_sample = false where id = p_id;
  end if;
exception when unique_violation then raise exception 'Job number % already exists.', btrim(p_job_no);
end $$;

-- A service call or warranty, by its number or title. Finds it or adds it.
create or replace function public.admin_other_job(p_no text, p_notes text default '') returns uuid
language plpgsql security definer set search_path = stock, pg_temp as $$
declare j jobs;
begin
  perform stock.require_admin();
  if btrim(coalesce(p_no,'')) = '' then raise exception 'Enter a service number or title.'; end if;
  insert into jobs (job_no, name, kind, notes) values (btrim(p_no), 'Other', 'other', btrim(coalesce(p_notes,'')))
    on conflict (lower(job_no)) do nothing;
  select * into j from jobs where lower(job_no) = lower(btrim(p_no));
  if not j.open then raise exception 'Job % is closed. Reopen it under Jobs first.', j.job_no; end if;
  if j.notes = '' and btrim(coalesce(p_notes,'')) <> '' then update jobs set notes = btrim(p_notes) where id = j.id; end if;
  return j.id;
end $$;

create or replace function public.admin_remove_job(p_id uuid) returns text
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  perform 1 from jobs where id = p_id for update;
  if exists (select 1 from movements where job_id = p_id or held_job_id = p_id) then
    update jobs set open = false where id = p_id; return 'closed';
  end if;
  delete from jobs where id = p_id; return 'deleted';
end $$;

-- A new PIN, or turning a tech off, signs out every phone they use.
create or replace function public.admin_save_tech(p_id uuid, p_name text, p_pin text, p_active boolean) returns void
language plpgsql security definer set search_path = stock, extensions, pg_temp as $$
declare v_pin text := nullif(btrim(coalesce(p_pin,'')),'');
begin
  perform stock.require_admin();
  if btrim(coalesce(p_name,'')) = '' then raise exception 'Name is required.'; end if;
  if v_pin is not null and v_pin !~ '^[0-9]{4,6}$' then raise exception 'The PIN must be 4 to 6 digits.'; end if;
  if p_id is null then
    if v_pin is null then raise exception 'Set a PIN for the new technician.'; end if;
    insert into techs (name, pin_hash, active) values (btrim(p_name), crypt(v_pin, gen_salt('bf', 8)), true);
  else
    update techs set name = btrim(p_name), active = coalesce(p_active, true), is_sample = false,
      pin_hash = case when v_pin is null then pin_hash else crypt(v_pin, gen_salt('bf', 8)) end,
      failed_attempts = case when v_pin is null then failed_attempts else 0 end,
      locked_until = case when v_pin is null then locked_until else null end
     where id = p_id;
    if v_pin is not null or not coalesce(p_active, true) then delete from sessions where tech_id = p_id; end if;
  end if;
exception when unique_violation then raise exception '% is already on the list.', btrim(p_name);
end $$;

create or replace function public.admin_remove_tech(p_id uuid) returns text
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  perform 1 from techs where id = p_id for update;
  if exists (select 1 from movements where tech_id = p_id) then
    update techs set active = false where id = p_id;
    delete from sessions where tech_id = p_id; return 'off';
  end if;
  delete from techs where id = p_id; return 'deleted';
end $$;

create or replace function public.admin_history(p_kind text default null, p_tech uuid default null, p_job uuid default null,
  p_item uuid default null, p_from timestamptz default null, p_to timestamptz default null,
  p_sort text default 'time', p_desc boolean default true, p_limit integer default 100, p_offset integer default 0) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  return (
    with hit as (
      select m.id, m.created_at, m.kind, m.delta, m.qty_after, m.note, m.reverses_id,
             i.stock_no, i.name as item, i.unit, j.job_no, j.name as job, coalesce(nullif(m.by_admin, ''), t.name, 'Admin') as who,
             h.job_no as held_no, h.name as held
        from movements m join items i on i.id = m.item_id
        left join jobs j on j.id = m.job_id left join jobs h on h.id = m.held_job_id left join techs t on t.id = m.tech_id
       where (p_kind is null or m.kind = p_kind) and (p_tech is null or m.tech_id = p_tech)
         and (p_job is null or m.job_id = p_job or m.held_job_id = p_job) and (p_item is null or m.item_id = p_item)
         and (p_from is null or m.created_at >= p_from) and (p_to is null or m.created_at < p_to)
    ), page as (
      select row_number() over () as n, o.* from (
        select * from hit order by
          case when p_sort = 'stock' and not p_desc then stock_no end collate stock.natural_order asc,
          case when p_sort = 'stock' and p_desc then stock_no end collate stock.natural_order desc,
          case when p_sort = 'job' and not p_desc then coalesce(job_no, held_no) end collate stock.natural_order asc nulls last,
          case when p_sort = 'job' and p_desc then coalesce(job_no, held_no) end collate stock.natural_order desc nulls last,
          case when p_sort = 'who' and not p_desc then who end collate stock.natural_order asc,
          case when p_sort = 'who' and p_desc then who end collate stock.natural_order desc,
          case when p_sort = 'time' and not p_desc then id end asc, id desc
        limit least(greatest(p_limit,1),10000) offset greatest(p_offset,0)) o
    )
    select json_build_object('total', (select count(*) from hit),
      'rows', coalesce((select json_agg(to_jsonb(p) - 'n' || jsonb_build_object('reversed',
        exists (select 1 from movements r where r.reverses_id = p.id)) order by n) from page p), '[]')));
end $$;

-- A number for something that has none: OTHER-0001, JOB-0001. Never reused, even
-- if the item is renumbered later, so a shelf label never points at the wrong part.
create sequence if not exists stock.other_seq;
create sequence if not exists stock.job_part_seq;
create or replace function stock.next_no(p_prefix text) returns text
language plpgsql volatile security definer set search_path = stock, pg_temp as $$
declare v text;
begin
  loop
    v := p_prefix || '-' || to_char(nextval(case p_prefix when 'JOB' then 'stock.job_part_seq' else 'stock.other_seq' end::regclass), 'FM00000000');
    v := p_prefix || '-' || lpad(ltrim(split_part(v, '-', 2), '0'), greatest(4, length(ltrim(split_part(v, '-', 2), '0'))), '0');
    exit when not exists (select 1 from items where upper(stock_no) = v);
  end loop;
  return v;
end $$;

-- Takes in a list of material. p_lines: [{"stock_no","name","qty","unit",
-- "category","location"}]; a part number or a description is enough. Anything not
-- on the list is added, under Other unless a type is given.
-- No job = general stock. With a job, p_sent = straight to the job, otherwise it
-- is held in the stock room for that job; new parts then stay out of inventory.
create or replace function stock.take_in(p_job uuid, p_lines jsonb, p_sent boolean, p_note text, p_batch uuid) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
declare r jsonb; it items; v_no text; v_name text; v_unit text; v_key text; v_found integer; n integer := 0;
begin
  if p_batch is null then raise exception 'Refresh the page and try again.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_batch::text, 0));
  if exists (select 1 from movements where batch_id = p_batch) then return 0; end if;
  if p_job is not null then
    perform 1 from jobs where id = p_job for share;
    if not found then raise exception 'That job no longer exists.'; end if;
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) not between 1 and 200 then
    raise exception 'Add at least one line, and no more than 200.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('stock.job_add', 0));  -- one at a time, so a new part is not added twice
  for r in select * from jsonb_array_elements(p_lines) loop
    n := n + 1;
    v_no := btrim(coalesce(r->>'stock_no','')); v_name := btrim(coalesce(r->>'name','')); v_unit := btrim(coalesce(r->>'unit',''));
    if v_no = '' and v_name = '' then raise exception 'Line %: enter a part number or a description.', n; end if;
    if coalesce(r->>'qty','') !~ '^[1-9][0-9]{0,6}$' then raise exception 'Line %: quantity must be a whole number above zero.', n; end if;
    it := null;
    if v_no <> '' then select * into it from items where lower(stock_no) = lower(v_no); end if;
    if it.id is null then
      -- The inventory list often has the maker's part number as the name.
      v_key := lower(coalesce(nullif(v_no,''), v_name));
      select count(*) into v_found from items where lower(name) = v_key and not archived;
      if v_found > 1 then raise exception 'Line %: more than one part is called %. Use its stock number.', n, coalesce(nullif(v_no,''), v_name); end if;
      select * into it from items where lower(name) = v_key and not archived;
      if it.id is null then   -- a removed part comes back instead of being added twice
        select count(*) into v_found from items where lower(name) = v_key;
        if v_found > 1 then raise exception 'Line %: more than one removed part is called %. Use its stock number.', n, coalesce(nullif(v_no,''), v_name); end if;
        select * into it from items where lower(name) = v_key;
      end if;
    end if;
    if it.id is null then
      insert into items (stock_no, name, unit, category, location, job_only)
      values (case when v_no = '' then stock.next_no(case when p_job is null then 'OTHER' else 'JOB' end) else v_no end,
        coalesce(nullif(v_name,''), v_no), coalesce(nullif(v_unit,''),'ea'), coalesce(nullif(btrim(r->>'category'),''),'Other'),
        btrim(coalesce(r->>'location','')), p_job is not null) returning * into it;
    else
      if v_unit <> '' and lower(v_unit) <> lower(it.unit) then
        raise exception 'Line %: % is counted in "%", not "%".', n, it.stock_no, it.unit, v_unit;
      end if;
      if it.archived then update items set archived = false, job_only = p_job is not null and (job_only or qty = 0) where id = it.id; end if;
    end if;
    perform stock.move(it.id, 'receive', (r->>'qty')::int, p_batch, null, null, p_note, null, p_job);
    if p_job is not null and coalesce(p_sent, true) then
      perform stock.move(it.id, 'take', -(r->>'qty')::int, p_batch, p_job, null, p_note, null, p_job);
    end if;
  end loop;
  return n;
end $$;

create or replace function public.admin_job_add(p_job uuid, p_lines jsonb, p_sent boolean, p_note text, p_batch uuid) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  if p_job is null then raise exception 'Choose a job.'; end if;
  return stock.take_in(p_job, p_lines, p_sent, p_note, p_batch);
end $$;

-- A delivery into the stock room: general stock, or held for a job.
create or replace function public.admin_receive(p_lines jsonb, p_job uuid, p_note text, p_batch uuid) returns integer
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  return stock.take_in(p_job, p_lines, false, p_note, p_batch);
end $$;

-- Takes job material back off the job. p_to: 'stock' = general stock,
-- 'held' = stock room, still this job's, 'gone' = wrong entry or sent back.
create or replace function public.admin_job_take_off(p_job uuid, p_item uuid, p_qty integer, p_to text, p_note text, p_batch uuid) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
declare v_own bigint;
begin
  perform stock.require_admin();
  if p_batch is null then raise exception 'Refresh the page and try again.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_batch::text, 0));
  if exists (select 1 from movements where batch_id = p_batch) then return; end if;
  if p_to is null or p_to not in ('stock','held','gone') then raise exception 'Choose where it goes.'; end if;
  if p_qty is null or p_qty < 1 then raise exception 'Enter a quantity.'; end if;
  perform 1 from items where id = p_item for update;
  select coalesce(-sum(delta), 0) into v_own from movements where item_id = p_item and job_id = p_job and held_job_id = p_job;
  if p_qty > v_own then raise exception 'Only % can be taken off this job.', v_own; end if;
  perform stock.move(p_item, 'return', p_qty, p_batch, p_job, null, p_note, null, p_job);
  if p_to = 'gone' then perform stock.move(p_item, 'remove', -p_qty, p_batch, null, null, p_note, null, p_job);
  elsif p_to = 'stock' then
    perform stock.move(p_item, 'move', -p_qty, p_batch, null, null, p_note, null, p_job);
    perform stock.move(p_item, 'move', p_qty, p_batch, null, null, p_note);
  end if;
end $$;

-- Net parts on a job: taken minus returned.
create or replace function public.admin_job_items(p_job uuid) returns json
language plpgsql stable security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  return (select coalesce(json_agg(x order by x.stock_no collate stock.natural_order), '[]') from (
    select i.id as item_id, i.stock_no, i.name, i.unit, -sum(m.delta) as qty,
           -- what can come back off: material that was the job's own
           coalesce(-sum(m.delta) filter (where m.held_job_id = p_job), 0) as own,
           string_agg(distinct coalesce(t.name, nullif(m.by_admin, ''), 'Admin'), ', ') as who,
           string_agg(distinct nullif(m.note, ''), '; ') filter (where m.kind = 'take' and m.tech_id is null) as note, max(m.created_at) as last_at
      from movements m join items i on i.id = m.item_id left join techs t on t.id = m.tech_id
     where m.job_id = p_job group by i.id having sum(m.delta) <> 0) x);
end $$;

-- Undoes a take or return logged by mistake. Both rows stay in the history.
create or replace function public.admin_reverse(p_movement bigint) returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
declare m movements;
begin
  perform stock.require_admin();
  select * into m from movements where id = p_movement;
  if not found or m.kind not in ('take','return','receive') or m.reverses_id is not null then
    raise exception 'Only a take, return or delivery can be undone.';
  end if;
  if m.kind = 'receive' then
    perform 1 from items where id = m.item_id for update;
    if exists (select 1 from movements where reverses_id = m.id) then raise exception 'That entry was already undone.'; end if;
    if exists (select 1 from movements where item_id = m.item_id and id > m.id and kind = 'count' and held_job_id is not distinct from m.held_job_id) then
      raise exception 'The shelf was counted after this, so the count is already right.';
    end if;
    if (case when m.held_job_id is null then (select qty from items where id = m.item_id)
        else coalesce((select qty from job_stock where item_id = m.item_id and job_id = m.held_job_id), 0) end) < m.delta then
      raise exception 'Some of this was used or moved since, so it cannot be undone. Fix it with Update, or Move or Remove on the job.';
    end if;
    perform stock.move(m.item_id, 'remove', -m.delta, gen_random_uuid(), null, null,
      (select name from admin where user_id = auth.uid()) || ' undid entry ' || m.id, m.id, m.held_job_id);
    return;
  end if;
  if m.kind = 'take' then
    -- Undoing a take that was already returned would invent parts.
    perform 1 from items where id = m.item_id for update;
    if exists (select 1 from movements where reverses_id = m.id) then
      raise exception 'That entry was already undone.';
    end if;
    if (select coalesce(-sum(delta), 0) from movements where item_id = m.item_id and job_id = m.job_id
          and held_job_id is not distinct from m.held_job_id) < -m.delta then
      raise exception 'Some of these parts were already returned, so this cannot be undone. Undo the return first.';
    end if;
  end if;
  perform stock.move(m.item_id, case m.kind when 'take' then 'return' else 'take' end, -m.delta,
    gen_random_uuid(), m.job_id, m.tech_id, (select name from admin where user_id = auth.uid()) || ' undid entry ' || m.id, m.id, m.held_job_id);
exception when unique_violation then raise exception 'That entry was already undone.';
end $$;

-- Adds new stock numbers and updates existing ones. A changed quantity is
-- recorded as a count. All rows save, or none do.
create or replace function public.admin_import_items(p_rows jsonb) returns json
language plpgsql security definer set search_path = stock, pg_temp as $$
declare r jsonb; v_id uuid; v_qty integer; v_now integer; v_new int := 0; v_upd int := 0; n int := 0; b uuid := gen_random_uuid();
begin
  perform stock.require_admin();
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'Nothing to import.'; end if;
  if jsonb_array_length(p_rows) > 5000 then raise exception 'Import 5,000 rows or fewer at a time.'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    n := n + 1;
    if btrim(coalesce(r->>'stock_no','')) = '' or btrim(coalesce(r->>'name','')) = '' then
      raise exception 'Row %: stock number and name are required.', n; end if;
    if coalesce(r->>'qty','0') !~ '^[0-9]{1,7}$' or coalesce(r->>'min_qty','0') !~ '^[0-9]{1,7}$' then
      raise exception 'Row %: quantities must be whole numbers.', n; end if;
    v_qty := (r->>'qty')::int;
    select id, qty into v_id, v_now from items where lower(stock_no) = lower(btrim(r->>'stock_no')) for update;
    if found then
      update items set name = btrim(r->>'name'), category = coalesce(nullif(btrim(r->>'category'),''), category),
        location = coalesce(nullif(btrim(r->>'location'),''), location), unit = coalesce(nullif(btrim(r->>'unit'),''), unit),
        min_qty = coalesce((r->>'min_qty')::int, min_qty), archived = false, job_only = false, is_sample = false, updated_at = now() where id = v_id;
      if v_qty is not null and v_qty <> v_now then perform stock.move(v_id, 'count', v_qty - v_now, b, null, null, 'CSV import'); end if;
      v_upd := v_upd + 1;
    else
      insert into items (stock_no, name, category, location, unit, min_qty) values (btrim(r->>'stock_no'), btrim(r->>'name'),
        coalesce(btrim(r->>'category'),''), coalesce(btrim(r->>'location'),''), coalesce(nullif(btrim(r->>'unit'),''),'ea'),
        coalesce((r->>'min_qty')::int,0)) returning id into v_id;
      if v_qty > 0 then perform stock.move(v_id, 'receive', v_qty, b, null, null, 'CSV import'); end if;
      v_new := v_new + 1;
    end if;
  end loop;
  return json_build_object('added', v_new, 'updated', v_upd);
end $$;

create or replace function public.admin_import_jobs(p_rows jsonb) returns json
language plpgsql security definer set search_path = stock, pg_temp as $$
declare r jsonb; v_new int := 0; v_upd int := 0; n int := 0;
begin
  perform stock.require_admin();
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'Nothing to import.'; end if;
  if jsonb_array_length(p_rows) > 5000 then raise exception 'Import 5,000 rows or fewer at a time.'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    n := n + 1;
    if btrim(coalesce(r->>'job_no','')) = '' or btrim(coalesce(r->>'name','')) = '' then
      raise exception 'Row %: job number and name are required.', n; end if;
    update jobs set name = btrim(r->>'name'), is_sample = false where lower(job_no) = lower(btrim(r->>'job_no'));
    if found then v_upd := v_upd + 1;
    else insert into jobs (job_no, name) values (btrim(r->>'job_no'), btrim(r->>'name')); v_new := v_new + 1; end if;
  end loop;
  return json_build_object('added', v_new, 'updated', v_upd);
end $$;

create or replace function public.admin_new_room_key() returns text
language plpgsql security definer set search_path = stock, extensions, pg_temp as $$
declare v text := encode(gen_random_bytes(8), 'hex');
begin perform stock.require_admin(); update settings set room_key = v where only_row; return v; end $$;

-- Clears sample rows only. A sample job or tech that real parts were logged
-- against is kept, so no real record is lost.
create or replace function public.admin_clear_sample() returns void
language plpgsql security definer set search_path = stock, pg_temp as $$
begin
  perform stock.require_admin();
  delete from movements where item_id in (select id from items where is_sample) and reverses_id is not null;
  delete from movements where item_id in (select id from items where is_sample);
  delete from items where is_sample;
  delete from jobs j where is_sample and not exists (select 1 from movements m where j.id in (m.job_id, m.held_job_id));
  delete from techs t where is_sample and not exists (select 1 from movements m where m.tech_id = t.id);
  update jobs set is_sample = false where is_sample;
  update techs set is_sample = false where is_sample;
end $$;

-- 4. WHO CAN CALL WHAT -------------------------------------------------------
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig, n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'stock' or (n.nspname = 'public' and (p.proname like 'admin\_%' or p.proname like 'tech\_%' or p.proname = 'room_techs')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.nspname = 'public' and f.proname like 'admin\_%' then
      execute format('grant execute on function %s to authenticated', f.sig);
    elsif f.nspname = 'public' then
      execute format('grant execute on function %s to anon, authenticated', f.sig);
    end if;
  end loop;
end $$;
revoke all on all tables in schema stock from public, anon, authenticated;
do $$ declare t text; begin
  foreach t in array array['settings','admin','items','jobs','techs','sessions','job_stock','movements'] loop
    execute format('alter table stock.%I enable row level security', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
