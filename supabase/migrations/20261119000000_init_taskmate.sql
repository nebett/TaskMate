-- =====================================================================
-- TaskMate | Tahap 1: skema database, trigger, dan Row Level Security
-- VERSI 2: bisa dijalankan di database KOSONG maupun database yang sudah
-- punya tabel profiles/courses/tasks versi awal (data lama dipertahankan).
-- Jalankan di: Supabase Dashboard > SQL Editor > New query > Run
-- Aman dijalankan ulang (idempotent) dan dibungkus satu transaksi:
-- jika ada error, tidak ada perubahan yang tersimpan setengah-setengah.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. Pemeriksaan awal: berhenti dengan pesan jelas jika strukturnya tak dikenali
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.tasks') is not null
     and (select count(*) from information_schema.columns
          where table_schema = 'public' and table_name = 'tasks'
            and column_name in ('id', 'user_id', 'title', 'priority', 'status', 'progress')) < 6 then
    raise exception 'Tabel public.tasks sudah ada tetapi kolom dasarnya tidak lengkap. Kirim hasil query kolom ke pengembang sebelum melanjutkan.';
  end if;

  if to_regclass('public.courses') is not null then
    if (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'courses'
          and column_name in ('id', 'user_id', 'name')) < 3 then
      raise exception 'Tabel public.courses sudah ada tetapi kolom dasarnya tidak lengkap. Kirim hasil query kolom ke pengembang sebelum melanjutkan.';
    end if;
    if exists (select 1 from public.courses group by user_id, lower(btrim(name)) having count(*) > 1) then
      raise exception 'Ada mata kuliah ganda (hanya beda huruf besar/kecil atau spasi) pada satu pengguna. Rapikan dulu data di tabel courses.';
    end if;
  end if;

  if to_regclass('public.profiles') is not null
     and not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'profiles' and column_name = 'id') then
    raise exception 'Tabel public.profiles sudah ada tetapi tidak punya kolom id. Kirim struktur tabel ke pengembang sebelum melanjutkan.';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1. Fungsi pembantu
-- ---------------------------------------------------------------------

-- Mengisi updated_at dari jam SERVER pada setiap INSERT/UPDATE.
-- Jam HP tidak dipercaya, jadi tidak ada konflik akibat jam perangkat yang salah.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Menjaga kolom identitas agar tidak bisa diubah setelah baris dibuat.
-- (id, user_id, client_id adalah dasar sinkronisasi; mengubahnya bisa membuat data ganda.)
create or replace function public.protect_identity_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (to_jsonb(new) ->> 'id')        is distinct from (to_jsonb(old) ->> 'id')
  or (to_jsonb(new) ->> 'user_id')   is distinct from (to_jsonb(old) ->> 'user_id')
  or (to_jsonb(new) ->> 'client_id') is distinct from (to_jsonb(old) ->> 'client_id') then
    raise exception 'Kolom id, user_id, dan client_id tidak boleh diubah.';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 2. Tabel. Pola: "create if not exists" (database baru), lalu "alter" yang
--    melengkapi tabel lama tanpa menghapus datanya.
-- ---------------------------------------------------------------------

-- 2a. profiles: profil tiap akun (1 akun = 1 baris)
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  semester     smallint,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- tabel lama memakai kolom full_name -> namanya diganti, datanya tetap
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'profiles' and column_name = 'full_name')
     and not exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'profiles' and column_name = 'display_name') then
    alter table public.profiles rename column full_name to display_name;
  end if;
end $$;

alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists semester smallint;
alter table public.profiles add column if not exists updated_at timestamptz not null default now();
update public.profiles set created_at = now() where created_at is null;
alter table public.profiles alter column created_at set default now();
alter table public.profiles alter column created_at set not null;

alter table public.profiles drop constraint if exists profiles_display_name_check;
alter table public.profiles add  constraint profiles_display_name_check
  check (display_name is null or char_length(display_name) <= 80);
alter table public.profiles drop constraint if exists profiles_semester_check;
alter table public.profiles add  constraint profiles_semester_check
  check (semester is null or semester between 1 and 14);

-- 2b. courses: daftar mata kuliah milik pengguna (tugas tetap menyimpan nama sebagai teks)
create table if not exists public.courses (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name       text not null,
  created_at timestamptz not null default now()
);

alter table public.courses add column if not exists updated_at timestamptz not null default now();
alter table public.courses add column if not exists deleted_at timestamptz;
-- kunci pembanding: "Basis Data" dan " basis data " dianggap mata kuliah yang sama
alter table public.courses add column if not exists name_key text generated always as (lower(btrim(name))) stored;
update public.courses set created_at = now() where created_at is null;
alter table public.courses alter column created_at set default now();
alter table public.courses alter column created_at set not null;
alter table public.courses alter column user_id set default auth.uid();

alter table public.courses drop constraint if exists courses_name_check;
alter table public.courses add  constraint courses_name_check check (char_length(btrim(name)) between 1 and 120);
-- unik lama (user_id, name) diganti unik berbasis name_key
alter table public.courses drop constraint if exists courses_user_id_name_key;
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'courses_user_name_unique' and conrelid = 'public.courses'::regclass) then
    alter table public.courses add constraint courses_user_name_unique unique (user_id, name_key);
  end if;
end $$;

-- 2c. tasks: tugas kuliah (field sama dengan yang dipakai aplikasi sekarang)
create table if not exists public.tasks (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  client_id  text,
  title      text not null,
  course     text not null default '',
  deadline   timestamptz,                         -- kosong = tugas tanpa deadline
  priority   text not null default 'MEDIUM',
  status     text not null default 'Belum Mulai',
  progress   smallint not null default 0,
  notes      text not null default '',
  created_at timestamptz not null default now(),  -- boleh diisi aplikasi agar tanggal pembuatan asli terjaga saat migrasi
  updated_at timestamptz not null default now(),  -- selalu diisi server (lihat trigger)
  deleted_at timestamptz                          -- terisi = tugas sudah dihapus (penanda untuk perangkat lain)
);

alter table public.tasks add column if not exists client_id  text;
alter table public.tasks add column if not exists updated_at timestamptz not null default now();
alter table public.tasks add column if not exists deleted_at timestamptz;

-- tugas lama tanpa client_id memakai id-nya sendiri sebagai client_id (unik dan stabil)
update public.tasks set client_id  = id::text where client_id is null;
update public.tasks set course     = ''       where course is null;
update public.tasks set notes      = ''       where notes is null;
update public.tasks set created_at = now()    where created_at is null;

alter table public.tasks alter column client_id  set not null;
alter table public.tasks alter column course     set default '';
alter table public.tasks alter column course     set not null;
alter table public.tasks alter column notes      set default '';
alter table public.tasks alter column notes      set not null;
alter table public.tasks alter column created_at set default now();
alter table public.tasks alter column created_at set not null;
alter table public.tasks alter column user_id    set default auth.uid();

alter table public.tasks drop constraint if exists tasks_client_id_check;
alter table public.tasks add  constraint tasks_client_id_check check (char_length(client_id) between 1 and 100);
alter table public.tasks drop constraint if exists tasks_title_check;
alter table public.tasks add  constraint tasks_title_check    check (char_length(btrim(title)) between 1 and 200);
alter table public.tasks drop constraint if exists tasks_course_check;
alter table public.tasks add  constraint tasks_course_check   check (char_length(course) <= 120);
alter table public.tasks drop constraint if exists tasks_notes_check;
alter table public.tasks add  constraint tasks_notes_check    check (char_length(notes) <= 5000);
alter table public.tasks drop constraint if exists tasks_priority_check;
alter table public.tasks add  constraint tasks_priority_check check (priority in ('LOW', 'MEDIUM', 'HIGH'));
alter table public.tasks drop constraint if exists tasks_status_check;
alter table public.tasks add  constraint tasks_status_check   check (status in ('Belum Mulai', 'Sedang Dikerjakan', 'Selesai'));
alter table public.tasks drop constraint if exists tasks_progress_check;
alter table public.tasks add  constraint tasks_progress_check check (progress between 0 and 100);

-- anti-duplikat: satu client_id hanya boleh muncul sekali per pengguna
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'tasks_user_client_unique' and conrelid = 'public.tasks'::regclass) then
    alter table public.tasks add constraint tasks_user_client_unique unique (user_id, client_id);
  end if;
end $$;

comment on table  public.profiles is 'Profil pengguna TaskMate, satu baris per akun.';
comment on table  public.courses  is 'Daftar mata kuliah milik pengguna (tanpa foreign key dari tasks).';
comment on table  public.tasks    is 'Tugas kuliah milik pengguna. Dihapus secara "soft delete" lewat deleted_at.';
comment on column public.tasks.client_id  is 'ID tugas yang dibuat aplikasi. Unik per pengguna; kunci anti-duplikat saat sinkronisasi.';
comment on column public.tasks.updated_at is 'Diisi trigger dari jam server. Dipakai untuk menentukan versi terbaru.';
comment on column public.tasks.deleted_at is 'Jika terisi, tugas dianggap terhapus. Baris tetap ada agar perangkat lain ikut menghapus.';

-- Indeks untuk "tarik perubahan sejak sinkronisasi terakhir" (user_id + updated_at).
-- Indeks lama (hanya user_id) tidak diperlukan lagi: sudah tercakup oleh indeks/constraint baru.
drop index if exists public.tasks_user_id_idx;
drop index if exists public.courses_user_id_idx;
create index if not exists tasks_user_updated_idx   on public.tasks   (user_id, updated_at);
create index if not exists courses_user_updated_idx on public.courses (user_id, updated_at);

-- ---------------------------------------------------------------------
-- 3. Trigger
-- ---------------------------------------------------------------------

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at before insert or update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists courses_set_updated_at on public.courses;
create trigger courses_set_updated_at before insert or update on public.courses
  for each row execute function public.set_updated_at();

drop trigger if exists tasks_set_updated_at on public.tasks;
create trigger tasks_set_updated_at before insert or update on public.tasks
  for each row execute function public.set_updated_at();

drop trigger if exists courses_protect_identity on public.courses;
create trigger courses_protect_identity before update on public.courses
  for each row execute function public.protect_identity_columns();

drop trigger if exists tasks_protect_identity on public.tasks;
create trigger tasks_protect_identity before update on public.tasks
  for each row execute function public.protect_identity_columns();

-- Membuat baris profil otomatis setiap ada akun baru.
-- Nama tampilan diambil dari data pendaftaran (options.data.display_name) jika ada.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

-- Fungsi ini hanya untuk trigger; tidak boleh dipanggil langsung lewat API.
revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Untuk akun yang sudah ada sebelum skrip ini dijalankan.
insert into public.profiles (id)
select id from auth.users
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 4. Row Level Security (RLS): pengguna hanya boleh menyentuh data miliknya
-- ---------------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.courses  enable row level security;
alter table public.tasks    enable row level security;

-- Policy lama versi awal ("FOR ALL") diganti policy per-aksi di bawah.
drop policy if exists "Users manage own profile" on public.profiles;
drop policy if exists "Users manage own courses" on public.courses;
drop policy if exists "Users manage own tasks"   on public.tasks;

-- profiles: lihat, buat, dan ubah profil sendiri (tidak ada policy DELETE:
-- profil hanya terhapus otomatis jika akunnya dihapus)
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles for select to authenticated
  using (id = (select auth.uid()));

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles for insert to authenticated
  with check (id = (select auth.uid()));

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- courses: penuh, tetapi hanya untuk baris milik sendiri
drop policy if exists "courses_select_own" on public.courses;
create policy "courses_select_own" on public.courses for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "courses_insert_own" on public.courses;
create policy "courses_insert_own" on public.courses for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "courses_update_own" on public.courses;
create policy "courses_update_own" on public.courses for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "courses_delete_own" on public.courses;
create policy "courses_delete_own" on public.courses for delete to authenticated
  using (user_id = (select auth.uid()));

-- tasks: penuh, tetapi hanya untuk baris milik sendiri
drop policy if exists "tasks_select_own" on public.tasks;
create policy "tasks_select_own" on public.tasks for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "tasks_insert_own" on public.tasks;
create policy "tasks_insert_own" on public.tasks for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "tasks_update_own" on public.tasks;
create policy "tasks_update_own" on public.tasks for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "tasks_delete_own" on public.tasks;
create policy "tasks_delete_own" on public.tasks for delete to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------
-- 5. Hak akses (prinsip hak minimum)
-- Pengguna yang BELUM login (anon) tidak boleh menyentuh tabel sama sekali.
-- ---------------------------------------------------------------------

revoke all on table public.profiles, public.courses, public.tasks from anon;
revoke all on table public.profiles, public.courses, public.tasks from authenticated;

grant select, insert, update         on table public.profiles to authenticated;
grant select, insert, update, delete on table public.courses  to authenticated;
grant select, insert, update, delete on table public.tasks    to authenticated;

commit;
