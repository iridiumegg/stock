-- Makes one person the admin. Run after you add them under
-- Authentication > Users. Change the email first. Run again to hand over.
do $$
declare v_email text := 'CHANGE-ME@example.com';
        v_id uuid;
begin
  select id into v_id from auth.users where lower(email) = lower(v_email);
  if v_id is null then
    raise exception 'No user with email %. Add them under Authentication > Users first.', v_email;
  end if;
  insert into stock.admin (user_id) values (v_id)
  on conflict (only_row) do update set user_id = excluded.user_id;
end $$;
