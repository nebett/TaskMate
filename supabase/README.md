# Konfigurasi Supabase untuk TaskMate

## Verifikasi email (Confirm email)

- **Selama pengembangan:** nonaktifkan di Supabase Dashboard, bagian Authentication,
  pengaturan penyedia Email, opsi "Confirm email" (nama menu bisa berubah antarversi dashboard).
  Dengan begitu register langsung menghasilkan sesi dan mudah diuji.
- **Sebelum rilis publik:** aktifkan kembali opsi tersebut. Tidak perlu mengubah kode:
  aplikasi akan menangani kedua kondisi (sesi langsung ada, atau menunggu klik tautan email).

## Daftar periksa sebelum rilis

- [ ] "Confirm email" diaktifkan kembali.
- [ ] RLS aktif di semua tabel dan sudah diuji dengan dua akun berbeda.
- [ ] Hanya kunci publishable yang ada di aplikasi (tidak ada kunci secret / service_role).
- [ ] `.env` tidak ada di repository (`git ls-files | grep env` hanya menampilkan `.env.example`).
- [ ] Panjang password minimum dan pembatasan laju (rate limit) sudah dicek di dashboard.
