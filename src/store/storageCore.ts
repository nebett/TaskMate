import { Task } from '../types';

/**
 * Lapisan penyimpanan tugas yang MURNI (tanpa import React Native) agar mudah diuji.
 * Prinsip isolasi: lokasi data ditentukan hanya oleh "pemilik" (Guest atau pengguna tertentu),
 * sehingga data Guest, akun A, dan akun B tidak mungkin tercampur.
 */

export type Owner = { kind: 'guest' } | { kind: 'user'; id: string };
export const GUEST: Owner = { kind: 'guest' };

export interface KV {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Kunci data Guest TIDAK berubah dari versi sebelumnya, jadi tugas yang sudah ada tetap terbaca. */
export const GUEST_TASKS_KEY = 'taskmate.tasks.v1';

/** Penanda unik pemilik (untuk membandingkan apakah pemilik berganti). */
export const ownerId = (o: Owner) => (o.kind === 'guest' ? 'guest' : `user:${o.id}`);

// ID pengguna Supabase berupa UUID. Dibatasi ketat agar tidak bisa menyusup ke bentuk kunci lain.
const USER_ID = /^[A-Za-z0-9-]{8,64}$/;

export function tasksKey(o: Owner): string {
  if (o.kind === 'guest') return GUEST_TASKS_KEY;
  if (!USER_ID.test(o.id)) throw new Error('ID pengguna tidak valid.');
  return `taskmate.u.${o.id}.tasks.v1`;
}
export const backupKey = (o: Owner) => `${tasksKey(o)}.backup`;

/* ---------- Pembersihan data dari penyimpanan ---------- */

const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'];
const STATUSES = ['Belum Mulai', 'Sedang Dikerjakan', 'Selesai'];
const isoOrNull = (v: unknown) => (typeof v === 'string' && !isNaN(+new Date(v)) ? v : null);

/** Buang entri rusak dan lengkapi field yang hilang. Mengembalikan null jika bukan daftar. */
export function sanitize(raw: unknown): { tasks: Task[]; dropped: number } | null {
  if (!Array.isArray(raw)) return null;
  const tasks: Task[] = [];
  const ids = new Set<string>();
  for (const x of raw as any[]) {
    if (!x || typeof x !== 'object' || typeof x.title !== 'string' || !x.title.trim()) continue;
    let id = typeof x.id === 'string' && x.id ? x.id : `r${Math.random().toString(36).slice(2, 10)}`;
    if (ids.has(id)) id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    ids.add(id);
    const status = STATUSES.includes(x.status) ? x.status : 'Belum Mulai';
    const p = Number(x.progress);
    const progress = status === 'Selesai' ? 100 : Math.min(100, Math.max(0, isNaN(p) ? 0 : Math.round(p)));
    const task: Task = {
      id, title: x.title, course: typeof x.course === 'string' ? x.course : '', deadline: isoOrNull(x.deadline),
      priority: PRIORITIES.includes(x.priority) ? x.priority : 'MEDIUM', status, progress,
      notes: typeof x.notes === 'string' ? x.notes : '', createdAt: isoOrNull(x.createdAt) ?? new Date().toISOString(),
    };
    if (typeof x.notifId === 'string') task.notifId = x.notifId;
    tasks.push(task);
  }
  return { tasks, dropped: raw.length - tasks.length };
}

/* ---------- Pencadangan data mentah ---------- */

/** Hash kecil (FNV-1a 32-bit) untuk memberi nama cadangan yang unik per isi, sehingga pencadangan isi yang sama tidak menumpuk. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

/**
 * Menyimpan salinan JSON mentah SEBELUM data berpotensi ditulis ulang.
 * - Tidak pernah menimpa cadangan lama yang isinya berbeda (memakai kunci lain).
 * - Isi yang sama tidak diduplikasi.
 * - Berhasil hanya jika hasil tulis terbukti terbaca kembali persis sama.
 * Mengembalikan false jika gagal (pemanggil WAJIB melarang penimpaan data asli).
 */
export async function backupRaw(kv: KV, owner: Owner, raw: string): Promise<boolean> {
  try {
    const first = backupKey(owner);
    const existing = await kv.getItem(first);
    if (existing === raw) return true;
    const candidates = existing == null ? [first] : [`${first}.${fnv1a(raw)}`, `${first}.${fnv1a(raw)}-${Math.random().toString(36).slice(2, 6)}`];
    for (const target of candidates) {
      const cur = target === first ? existing : await kv.getItem(target);
      if (cur === raw) return true;
      if (cur != null) continue; // terisi isi lain: jangan ditimpa
      await kv.setItem(target, raw);
      return (await kv.getItem(target)) === raw;
    }
    return false;
  } catch {
    return false;
  }
}

/* ---------- Pemuatan & penyimpanan ---------- */

export type BackupState = 'none' | 'saved' | 'failed';
export type LoadResult =
  | { status: 'empty'; tasks: Task[] }                                              // belum ada data tersimpan
  | { status: 'ok'; tasks: Task[]; dropped: number; backup: BackupState }           // terbaca (entri rusak dilewati; jika ada, cadangan dibuat)
  | { status: 'unreadable'; tasks: Task[]; backup: 'saved' | 'failed' }              // ada tetapi rusak total
  | { status: 'read-error'; tasks: Task[] };                                         // penyimpanan gagal dibaca: JANGAN menimpa apa pun

export function createTaskStorage(kv: KV) {
  return {
    /** Tidak pernah mengubah kunci data utama; hanya (jika perlu) menulis cadangan. */
    async load(owner: Owner): Promise<LoadResult> {
      const key = tasksKey(owner);
      let raw: string | null;
      try {
        raw = await kv.getItem(key);
      } catch {
        return { status: 'read-error', tasks: [] };
      }
      if (raw == null) return { status: 'empty', tasks: [] };
      let clean: ReturnType<typeof sanitize> = null;
      try { clean = sanitize(JSON.parse(raw)); } catch { clean = null; }
      if (!clean) {
        const saved = await backupRaw(kv, owner, raw);
        return { status: 'unreadable', tasks: [], backup: saved ? 'saved' : 'failed' };
      }
      let backup: BackupState = 'none';
      if (clean.dropped > 0) backup = (await backupRaw(kv, owner, raw)) ? 'saved' : 'failed';
      return { status: 'ok', tasks: clean.tasks, dropped: clean.dropped, backup };
    },

    /** Melempar error jika gagal, agar pemanggil bisa memberi tahu pengguna. */
    save(owner: Owner, tasks: Task[]): Promise<void> {
      return kv.setItem(tasksKey(owner), JSON.stringify(tasks));
    },

    /**
     * Memastikan isi yang tersimpan PERSIS sama dengan data yang dikirim (bukan sekadar jumlahnya).
     * Hanya membaca: tidak menulis apa pun (tidak membuat cadangan). Gagal baca dianggap tidak cocok.
     */
    async verify(owner: Owner, tasks: Task[]): Promise<boolean> {
      try {
        return (await kv.getItem(tasksKey(owner))) === JSON.stringify(tasks);
      } catch {
        return false;
      }
    },

    /** Menghapus data tugas satu pemilik saja (dipakai pada tahap berikutnya). */
    async remove(owner: Owner): Promise<void> {
      await kv.removeItem(tasksKey(owner));
    },
  };
}

export type TaskStorage = ReturnType<typeof createTaskStorage>;
