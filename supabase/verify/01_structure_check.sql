-- TaskMate | Verifikasi Tahap 1 (HANYA MEMBACA, tidak mengubah apa pun)
-- Jalankan setelah migrasi. Setiap query diberi komentar hasil yang diharapkan.

-- 1) Tiga tabel ada dan RLS aktif.            Harapan: 3 baris, rls_aktif = true semua
select c.relname as tabel, c.relrowsecurity as rls_aktif
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('profiles', 'courses', 'tasks')
order by 1;

-- 2) Daftar policy.                           Harapan: 11 baris (jika lebih, masih ada policy lama)
--    (courses: 4, profiles: 3, tasks: 4; semua roles = {authenticated})
select tablename, policyname, cmd, roles
from pg_policies
where schemaname = 'public' and tablename in ('profiles', 'courses', 'tasks')
order by tablename, cmd;

-- 3) Trigger.                                 Harapan: 6 baris
--    (courses x2, profiles x1, tasks x2, auth.users x1 = on_auth_user_created)
select tgrelid::regclass as tabel, tgname as trigger
from pg_trigger
where not tgisinternal
  and tgrelid in ('public.profiles'::regclass, 'public.courses'::regclass, 'public.tasks'::regclass, 'auth.users'::regclass)
  and tgname in ('profiles_set_updated_at', 'courses_set_updated_at', 'tasks_set_updated_at',
                 'courses_protect_identity', 'tasks_protect_identity', 'on_auth_user_created')
order by 1, 2;

-- 4) Hak akses untuk pengguna belum login.    Harapan: 0 baris (anon tidak punya akses)
select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name in ('profiles', 'courses', 'tasks') and grantee = 'anon';

-- 5) Kolom tabel tasks.                       Harapan: 13 baris
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'tasks'
order by ordinal_position;

-- 6) Constraint unik anti-duplikat.           Harapan: tasks_user_client_unique, courses_user_name_unique
select conrelid::regclass as tabel, conname, pg_get_constraintdef(oid) as definisi
from pg_constraint
where contype = 'u' and conrelid in ('public.tasks'::regclass, 'public.courses'::regclass);
