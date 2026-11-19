import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';

// Variabel EXPO_PUBLIC_* disisipkan saat build, jadi harus dibaca langsung seperti ini.
const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_SUPABASE_KEY;

/**
 * false jika .env belum diisi. Mode Guest harus tetap berjalan normal tanpa Supabase,
 * jadi klien dibuat hanya jika konfigurasi lengkap (tanpa ini, aplikasi akan crash saat dibuka).
 * Semua kode yang memakai `supabase` wajib memeriksa null terlebih dulu.
 */
export const isSupabaseConfigured = Boolean(url && key);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url as string, key as string, {
      auth: {
        storage: AsyncStorage,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false,
      },
    })
  : null;

// Di HP: hentikan penyegaran token saat aplikasi di background, lanjutkan saat aktif kembali.
if (supabase && Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') supabase.auth.startAutoRefresh();
    else supabase.auth.stopAutoRefresh();
  });
}
