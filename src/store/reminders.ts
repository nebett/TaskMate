import { Task } from '../types';
import { TaskEngine } from './taskEngine';

/**
 * Penjadwalan ulang pengingat yang aman terhadap pergantian pemilik data.
 * Notifikasi sistem dibuat lewat "notifier" (di aplikasi: expo-notifications; di uji: tiruan).
 *
 * Aturan:
 *  1. Setelah setiap await, periksa generasi pemilik SEBELUM menyentuh data (jangan membaca tugas pemilik lain).
 *  2. Notifikasi yang telanjur dibuat tetapi tidak jadi dicatat (pemilik berganti, gagal simpan,
 *     tugas sudah dihapus) DIBATALKAN, supaya tidak ada notifikasi yatim.
 *  3. notifId hanya dicatat ke pemilik yang sama dengan saat operasi dimulai (dijamin oleh engine.mutate).
 */
export interface Notifier {
  cancel(notifId: string | undefined): Promise<unknown>;
  schedule(task: Task, soon: boolean): Promise<string | undefined>;
}

export function createRescheduler(engine: Pick<TaskEngine, 'generation' | 'tasks' | 'mutate'>, notifier: Notifier) {
  return async function resched(id: string, oldNotif: string | undefined, soon: boolean): Promise<void> {
    const startGen = engine.generation;

    await notifier.cancel(oldNotif);
    if (engine.generation !== startGen) return;            // pemilik berganti: jangan baca/ubah data pemilik baru

    const task = engine.tasks.find((x) => x.id === id);
    if (!task) return;

    const notifId = await notifier.schedule(task, soon);
    if (engine.generation !== startGen) {
      if (notifId) await notifier.cancel(notifId).catch(() => {}); // batalkan notifikasi yang telanjur dibuat
      return;
    }

    if (notifId === task.notifId) return;                  // tidak ada yang perlu dicatat
    // Tidak ada await antara pemeriksaan di atas dan pemanggilan ini, sehingga mutate() terikat ke pemilik yang sama.
    const recorded = await engine.mutate((cur) =>
      cur.some((x) => x.id === id) ? cur.map((x) => (x.id === id ? { ...x, notifId } : x)) : null,
    );
    if (!recorded && notifId) await notifier.cancel(notifId).catch(() => {}); // tidak tercatat -> jangan biarkan yatim
  };
}
