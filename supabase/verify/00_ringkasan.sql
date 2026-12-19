-- TaskMate | Ringkasan verifikasi Tahap 1 (HANYA MEMBACA).
-- Satu kali Run menampilkan satu tabel. Semua baris harus berstatus OK.
select pemeriksaan, diharapkan, hasil,
       case when diharapkan = hasil then 'OK' else 'PERIKSA' end as status
from (
  select 1 as urut, 'Tabel (profiles, courses, tasks) dengan RLS aktif' as pemeriksaan, 3 as diharapkan,
         (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname in ('profiles', 'courses', 'tasks') and c.relrowsecurity)::int as hasil
  union all
  select 2, 'Jumlah policy RLS di tiga tabel', 11,
         (select count(*) from pg_policies where schemaname = 'public' and tablename in ('profiles', 'courses', 'tasks'))::int
  union all
  select 3, 'Policy versi lama ("Users manage ...") yang tersisa', 0,
         (select count(*) from pg_policies where schemaname = 'public' and policyname like 'Users manage%')::int
  union all
  select 4, 'Trigger TaskMate terpasang', 6,
         (select count(*) from pg_trigger where not tgisinternal and tgname in
            ('profiles_set_updated_at', 'courses_set_updated_at', 'tasks_set_updated_at',
             'courses_protect_identity', 'tasks_protect_identity', 'on_auth_user_created'))::int
  union all
  select 5, 'Hak akses pengguna belum login (anon) ke tabel', 0,
         (select count(*) from information_schema.role_table_grants
          where table_schema = 'public' and table_name in ('profiles', 'courses', 'tasks') and grantee = 'anon')::int
  union all
  select 6, 'Jumlah kolom tabel tasks', 13,
         (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'tasks')::int
  union all
  select 7, 'Kolom client_id ada di tasks', 1,
         (select count(*) from information_schema.columns
          where table_schema = 'public' and table_name = 'tasks' and column_name = 'client_id')::int
  union all
  select 8, 'Constraint unik anti-duplikat (tasks, courses)', 2,
         (select count(*) from pg_constraint
          where contype = 'u' and conrelid in ('public.tasks'::regclass, 'public.courses'::regclass))::int
  union all
  select 9, 'Indeks versi lama yang tersisa', 0,
         (select count(*) from pg_indexes where schemaname = 'public' and indexname in ('tasks_user_id_idx', 'courses_user_id_idx'))::int
) t
order by urut;
