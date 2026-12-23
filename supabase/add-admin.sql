-- Gives one person the admin pages. Run it once per admin, after you add them
-- under Authentication > Users. Change both lines first.
-- To take access away: delete from stock.admin where name = 'Their Name';
do $$
declare v_email text := 'CHANGE-ME@example.com';
        v_name  text := 'CHANGE ME';              -- shown in the history
        v_id uuid;
begin
  select id into v_id from auth.users where lower(email) = lower(v_email);
  if v_id is null then
    raise exception 'No user with email %. Add them under Authentication > Users first.', v_email;
  end if;
  insert into stock.admin (user_id, name) values (v_id, v_name)
  on conflict (user_id) do update set name = excluded.name;
end $$;
