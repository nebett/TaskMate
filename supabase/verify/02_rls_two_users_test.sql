-- TaskMate | Uji isolasi data dua pengguna (RLS)  [OPSIONAL]
-- Seluruh skrip berada di dalam transaksi yang di-ROLLBACK di akhir,
-- jadi pengguna dan data uji TIDAK tersimpan.
-- Hasil akhir yang diharapkan: pesan "SEMUA UJI RLS LOLOS".
-- Jika error pada INSERT ke auth.users karena kolom wajib berbeda di versi Supabase-mu,
-- lewati skrip ini: uji dua akun asli akan dilakukan di Tahap 3.

begin;

insert into auth.users (id, email) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a@uji.local'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b@uji.local');

-- Bertindak sebagai pengguna A
set local role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true);
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}', true);

insert into public.tasks (client_id, title) values ('t-1', 'Tugas milik A');
-- upsert dengan client_id sama harus MENIMPA, bukan menggandakan
insert into public.tasks (client_id, title) values ('t-1', 'Tugas milik A (diubah)')
  on conflict (user_id, client_id) do update set title = excluded.title;
insert into public.courses (name) values ('Basis Data');

do $$ begin
  if (select count(*) from public.tasks) <> 1 then raise exception 'GAGAL: upsert menggandakan tugas'; end if;
  if (select title from public.tasks) <> 'Tugas milik A (diubah)' then raise exception 'GAGAL: upsert tidak memperbarui'; end if;
end $$;

-- Bertindak sebagai pengguna B
select set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true);
select set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}', true);

do $$
declare n int;
begin
  if (select count(*) from public.tasks) <> 0 then raise exception 'GAGAL: B bisa MELIHAT tugas A'; end if;
  if (select count(*) from public.courses) <> 0 then raise exception 'GAGAL: B bisa melihat mata kuliah A'; end if;
  update public.tasks set title = 'diretas' where client_id = 't-1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'GAGAL: B bisa MENGUBAH tugas A'; end if;
  delete from public.tasks where client_id = 't-1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'GAGAL: B bisa MENGHAPUS tugas A'; end if;
  begin
    insert into public.tasks (user_id, client_id, title) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't-x', 'palsu');
    raise exception 'GAGAL: B bisa menyisipkan tugas atas nama A';
  exception when insufficient_privilege then null; -- yang diharapkan: ditolak RLS
  end;
end $$;

-- Pengguna belum login (anon) harus ditolak total
reset role;
set local role anon;
do $$ begin
  begin
    perform count(*) from public.tasks;
    raise exception 'GAGAL: anon bisa membaca tabel tasks';
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;
select 'SEMUA UJI RLS LOLOS' as hasil;

rollback;
