import React, { createContext, useContext, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { NewTask, Priority, Task } from '../types';
import { GUEST, Owner, ownerId, taskStorage } from './storage';
import { createRescheduler } from './reminders';
import { createTaskEngine } from './taskEngine';
import { addDays, daysBetween } from '../utils/date';
import { getNotifications } from '../utils/notify';
import { useToast } from '../components/Toast';

/** Jadwalkan local notification: H-1 jam 08:00. Jika sudah lewat & soon=true -> muncul 5 detik lagi (untuk demo). */
async function schedule(t: Task, soon: boolean, ownerTag: string): Promise<string | undefined> {
  try {
    const Notifications = getNotifications();
    if (!Notifications) return;
    if (t.status === 'Selesai' || !t.deadline) return;
    const dl = new Date(t.deadline);
    const now = Date.now();
    if (dl.getTime() < now) return;
    const eve = new Date(dl); eve.setDate(eve.getDate() - 1); eve.setHours(8, 0, 0, 0);
    let when: Date;
    if (eve.getTime() > now + 5000) when = eve;
    else if (soon) when = new Date(now + 5000);
    else return;

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', {
        name: 'Reminder Tugas',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    const perm = await Notifications.requestPermissionsAsync();
    if (!perm.granted) return;

    const n = daysBetween(when, dl);
    const txt = n <= 0 ? 'hari ini' : n === 1 ? 'besok' : `${n} hari lagi`;
    return await Notifications.scheduleNotificationAsync({
      content: { title: 'TaskMate Reminder', body: `${t.title} ${t.course} deadline ${txt}.`, data: { owner: ownerTag, taskId: t.id } },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: when, channelId: 'default' },
    });
  } catch {
    return undefined; // notifikasi gagal -> aplikasi tetap jalan (reminder in-app tetap ada)
  }
}
const cancel = (id?: string) => {
  const N = getNotifications();
  return id && N ? N.cancelScheduledNotificationAsync(id).catch(() => {}) : Promise.resolve();
};

const mk = (i: number, title: string, course: string, days: number, priority: Priority, progress: number): Task => ({
  id: `seed${i}`, title, course, deadline: addDays(days).toISOString(), priority,
  status: progress === 0 ? 'Belum Mulai' : 'Sedang Dikerjakan', progress, notes: '', createdAt: new Date().toISOString(),
});
const seed = (): Task[] => [
  mk(1, 'Laporan UTS', 'Pemrosesan Gambar', 1, 'HIGH', 50),
  mk(2, 'Assignment 1', 'Technopreneurship', 2, 'HIGH', 25),
  mk(3, 'Latihan Sistem Bilangan', 'Organisasi & Arsitektur Komputer', 4, 'MEDIUM', 0),
  mk(4, 'Analisis Interface', 'Interaksi Manusia dan Komputer', 6, 'LOW', 75),
];

interface Store {
  owner: Owner;
  tasks: Task[];
  loading: boolean;
  addTask: (d: NewTask) => Promise<boolean>;
  updateTask: (id: string, p: Partial<NewTask>) => Promise<boolean>;
  setProgress: (id: string, p: number) => Promise<boolean>;
  markDone: (id: string) => Promise<boolean>;
  deleteTask: (id: string) => Promise<boolean>;
  resetDemo: () => Promise<boolean>;
}
const Ctx = createContext<Store>(null as unknown as Store);
export const useTasks = () => useContext(Ctx);

export function TaskProvider({ children, owner = GUEST }: { children: React.ReactNode; owner?: Owner }) {
  const toast = useToast();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  // Mesin penyimpanan (lihat taskEngine.ts): perubahan hanya tampil setelah tersimpan, antrean, isolasi pemilik.
  const [engine] = useState(() =>
    createTaskEngine(taskStorage, seed, {
      onTasks: setTasks,
      onLoading: setLoading,
      onNotice: (message, kind) => toast.show(message, kind),
    }),
  );
  const key = ownerId(owner);

  // Muat data milik pemilik aktif; ulangi setiap pemilik berganti (login/logout pada tahap berikutnya).
  useEffect(() => {
    engine.setOwner(owner);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Penjadwalan ulang pengingat (lihat reminders.ts): aman terhadap pergantian pemilik di tengah proses.
  const [resched] = useState(() =>
    createRescheduler(engine, {
      cancel,
      schedule: (t, soon) => schedule(t, soon, ownerId(engine.owner)),
    }),
  );

  const addTask: Store['addTask'] = async (d) => {
    const progress = d.status === 'Selesai' ? 100 : d.status === 'Sedang Dikerjakan' ? 25 : 0;
    const t: Task = { ...d, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, createdAt: new Date().toISOString(), progress };
    const ok = await engine.mutate((cur) => [t, ...cur]);
    if (ok) { toast.show(`Tugas "${t.title}" berhasil ditambahkan.`); resched(t.id, undefined, true); }
    return ok;
  };

  const updateTask: Store['updateTask'] = async (id, patch) => {
    const box: { old?: Task; upd?: Task } = {};
    const ok = await engine.mutate((cur) => {
      const old = cur.find((t) => t.id === id);
      if (!old) return null;
      const m: Task = { ...old, ...patch };
      if (patch.status) {
        m.progress = patch.status === 'Selesai' ? 100 : patch.status === 'Belum Mulai' ? 0 : old.progress >= 100 ? 50 : old.progress || 25;
      }
      box.old = old;
      box.upd = m;
      return cur.map((t) => (t.id === id ? m : t));
    });
    const { old, upd } = box;
    if (ok && old && upd) {
      toast.show(`Perubahan pada "${upd.title}" berhasil disimpan.`);
      resched(id, old.notifId, patch.deadline !== undefined && patch.deadline !== old.deadline);
    }
    return ok;
  };

  const setProgress: Store['setProgress'] = async (id, p) => {
    const box: { old?: Task } = {};
    const status = p >= 100 ? 'Selesai' : p <= 0 ? 'Belum Mulai' : 'Sedang Dikerjakan';
    const ok = await engine.mutate((cur) => {
      const old = cur.find((t) => t.id === id);
      if (!old) return null;
      box.old = old;
      return cur.map((t) => (t.id === id ? { ...t, progress: p, status } : t));
    });
    const old = box.old;
    if (ok && old) {
      toast.show(p >= 100 ? `Tugas "${old.title}" ditandai selesai.` : `Progress "${old.title}" diperbarui menjadi ${p}%.`);
      if ((old.status === 'Selesai') !== (status === 'Selesai')) resched(id, old.notifId, false);
    }
    return ok;
  };

  const store: Store = {
    owner, tasks, loading, addTask, updateTask, setProgress,
    markDone: (id) => setProgress(id, 100),
    deleteTask: async (id) => {
      const box: { old?: Task } = {};
      const ok = await engine.mutate((cur) => {
        const old = cur.find((t) => t.id === id);
        if (!old) return null;
        box.old = old;
        return cur.filter((t) => t.id !== id);
      });
      if (ok && box.old) { cancel(box.old.notifId); toast.show(`Tugas "${box.old.title}" telah dihapus.`); }
      return ok;
    },
    resetDemo: async () => {
      if (engine.owner.kind !== 'guest') return false; // data contoh hanya untuk mode Guest
      const ok = await engine.mutate(() => seed());
      if (ok) {
        getNotifications()?.cancelAllScheduledNotificationsAsync().catch(() => {});
        toast.show('Data contoh berhasil dipulihkan.');
      }
      return ok;
    },
  };
  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}
