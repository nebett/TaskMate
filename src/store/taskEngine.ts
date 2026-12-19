import { Task } from '../types';
import { GUEST, LoadResult, Owner, TaskStorage } from './storageCore';

/**
 * Mesin penyimpanan tugas (murni, tanpa React) yang menjamin:
 *  1. Perubahan baru DITAMPILKAN hanya setelah berhasil DISIMPAN (UI tidak pernah lebih baru dari penyimpanan).
 *  2. Gagal menyimpan = state tidak berubah + pengguna diberi tahu.
 *  3. Perubahan beruntun diantrekan (tidak ada update yang hilang).
 *  4. Pergantian pemilik di tengah proses tidak pernah menulis ke atau mengubah data pemilik lain.
 *  5. Saat data belum selesai dimuat, rusak sebagian tanpa cadangan, atau gagal dibaca: dilarang menulis.
 */

export const MSG = {
  saveFail: 'Data tidak dapat disimpan di perangkat ini. Periksa ruang penyimpanan atau izin browser, lalu coba lagi.',
  readLockLoad: 'Penyimpanan perangkat tidak dapat dibaca. Perubahan tidak akan disimpan agar data lama tidak tertimpa. Tutup lalu buka kembali aplikasi.',
  readLockWrite: 'Data tersimpan tidak dapat dibaca, sehingga perubahan tidak disimpan agar data lama tidak tertimpa. Tutup lalu buka kembali aplikasi.',
  backupLockLoad: 'Sebagian data tugas rusak dan salinan cadangannya tidak dapat dibuat. Perubahan tidak akan disimpan agar data asli tidak hilang. Kosongkan ruang penyimpanan lalu buka kembali aplikasi.',
  backupLockWrite: 'Sebagian data tugas rusak dan salinan cadangannya tidak dapat dibuat, sehingga perubahan tidak disimpan agar data asli tidak hilang. Kosongkan ruang penyimpanan lalu buka kembali aplikasi.',
  seedLockLoad: 'Penyimpanan perangkat tidak dapat ditulis, sehingga data contoh tidak dapat dibuat dan perubahan tidak akan disimpan. Periksa ruang penyimpanan atau izin browser, lalu buka kembali aplikasi.',
  seedLockWrite: 'Penyimpanan perangkat tidak dapat ditulis, sehingga perubahan tidak disimpan. Periksa ruang penyimpanan atau izin browser, lalu buka kembali aplikasi.',
  unreadableSeedLockLoad: 'Data tersimpan tidak dapat dibaca. Salinan data lama sudah disimpan sebagai cadangan, tetapi data contoh tidak dapat dibuat karena penyimpanan tidak bisa ditulis. Perubahan tidak akan disimpan. Periksa ruang penyimpanan atau izin browser, lalu buka kembali aplikasi.',
  dropped: (n: number, backedUp: boolean) => `${n} data tugas yang rusak dilewati.${backedUp ? ' Salinan data asli disimpan sebagai cadangan.' : ''}`,
  unreadable: (isGuest: boolean) => 'Data tersimpan tidak dapat dibaca. Salinan data lama disimpan sebagai cadangan.' + (isGuest ? ' Menampilkan data contoh.' : ''),
};

export interface EngineEvents {
  onTasks(tasks: Task[]): void;
  onLoading(loading: boolean): void;
  onNotice(message: string, kind: 'info' | 'error'): void;
}

type Lock = { atLoad: string; atWrite: string };

export function createTaskEngine(storage: TaskStorage, seed: () => Task[], ev: EngineEvents) {
  let owner: Owner = GUEST;
  let gen = 0;                 // naik setiap pemilik berganti; membatalkan hasil async yang basi
  let committed: Task[] = [];  // data yang SUDAH tersimpan untuk pemilik aktif
  let ready = false;           // false selama data pemilik aktif belum selesai dimuat
  let lock: Lock | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  /**
   * Simpan data contoh lalu buktikan isi yang tersimpan PERSIS sama dengan yang dikirim.
   * Mengembalikan false jika gagal tulis, atau isi tersimpan berbeda (error TIDAK ditelan).
   */
  async function persistSeed(o: Owner, demo: Task[]): Promise<boolean> {
    try {
      await storage.save(o, demo);
      return await storage.verify(o, demo);
    } catch {
      return false;
    }
  }

  async function setOwner(next: Owner): Promise<void> {
    const my = ++gen;
    owner = next;
    ready = false;
    lock = null;
    committed = [];
    ev.onTasks([]);
    ev.onLoading(true);

    let res: LoadResult;
    try {
      res = await storage.load(next);
    } catch {
      res = { status: 'read-error', tasks: [] }; // mis. ID pengguna tidak valid
    }
    if (gen !== my) return; // pemilik sudah berganti saat memuat: abaikan hasil lama

    const isGuest = next.kind === 'guest';
    let data = res.tasks;
    if (res.status === 'empty') {
      data = []; // akun tidak pernah diberi data contoh
      if (isGuest) {
        // Data contoh hanya boleh TAMPIL jika benar-benar tersimpan (dan terbukti terbaca kembali).
        const demo = seed();
        const saved = await persistSeed(next, demo);
        if (gen !== my) return;
        if (saved) {
          data = demo;
        } else {
          // Penyimpanan tidak bisa ditulis: jangan pura-pura sudah tersimpan, dan kunci penulisan.
          lock = { atLoad: MSG.seedLockLoad, atWrite: MSG.seedLockWrite };
          ev.onNotice(MSG.seedLockLoad, 'error');
        }
      }
    } else if (res.status === 'ok') {
      if (res.dropped > 0) {
        if (res.backup === 'failed') {
          lock = { atLoad: MSG.backupLockLoad, atWrite: MSG.backupLockWrite };
          ev.onNotice(MSG.backupLockLoad, 'error');
        } else {
          ev.onNotice(MSG.dropped(res.dropped, true), 'info');
        }
      }
    } else if (res.status === 'unreadable') {
      data = []; // data contoh TIDAK boleh tampil sebelum terbukti tersimpan
      if (res.backup === 'failed') {
        // salinan data asli tidak aman: jangan menyentuh apa pun
        lock = { atLoad: MSG.backupLockLoad, atWrite: MSG.backupLockWrite };
        ev.onNotice(MSG.backupLockLoad, 'error');
      } else if (isGuest) {
        // Salinan data asli sudah tersimpan dan terverifikasi. Data contoh baru ditampilkan
        // setelah terbukti tersimpan; cadangan data asli tetap dipertahankan.
        const demo = seed();
        const saved = await persistSeed(next, demo);
        if (gen !== my) return;
        if (saved) {
          data = demo;
          ev.onNotice(MSG.unreadable(true), 'error');
        } else {
          lock = { atLoad: MSG.unreadableSeedLockLoad, atWrite: MSG.seedLockWrite };
          ev.onNotice(MSG.unreadableSeedLockLoad, 'error');
        }
      } else {
        ev.onNotice(MSG.unreadable(false), 'error');
      }
    } else {
      data = [];
      lock = { atLoad: MSG.readLockLoad, atWrite: MSG.readLockWrite };
      ev.onNotice(MSG.readLockLoad, 'error');
    }
    if (gen !== my) return;
    committed = data;
    ready = true;
    ev.onTasks(data);
    ev.onLoading(false);
  }

  /**
   * Terapkan satu perubahan. `updater` menerima data TERSIMPAN terkini dan mengembalikan daftar baru
   * (atau null untuk membatalkan). Mengembalikan true hanya jika perubahan benar-benar tersimpan.
   */
  function mutate(updater: (current: Task[]) => Task[] | null): Promise<boolean> {
    const my = gen;
    const run = async (): Promise<boolean> => {
      if (gen !== my) return false;   // pemilik berganti sebelum giliran: batalkan, jangan tulis apa pun
      if (!ready) return false;       // data belum dimuat: menulis sekarang bisa menimpa data asli
      if (lock) { ev.onNotice(lock.atWrite, 'error'); return false; }
      const next = updater(committed);
      if (!next) return false;
      const target = owner;
      try {
        await storage.save(target, next);
      } catch {
        ev.onNotice(MSG.saveFail, 'error'); // state TIDAK diubah: UI tetap sama dengan penyimpanan
        return false;
      }
      if (gen !== my) return true;    // sudah tersimpan benar di kunci pemilik lama; jangan menyentuh state pemilik baru
      committed = next;
      ev.onTasks(next);
      return true;
    };
    const p = queue.then(run, run);
    queue = p.then(() => undefined, () => undefined);
    return p;
  }

  return {
    setOwner,
    mutate,
    get tasks() { return committed; },
    get generation() { return gen; },
    get owner() { return owner; },
    get locked() { return lock !== null; },
  };
}

export type TaskEngine = ReturnType<typeof createTaskEngine>;
