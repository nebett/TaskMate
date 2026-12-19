/**
 * Uji penjadwalan ulang pengingat saat pemilik data berganti di tengah proses.
 * Notifier tiruan menggantikan expo-notifications. Jalankan:  npx tsx scripts/test-reminders.mts
 */
import assert from 'node:assert/strict';
import { GUEST, GUEST_TASKS_KEY, KV, Owner, createTaskStorage, ownerId, tasksKey } from '../src/store/storageCore';
import { createRescheduler, Notifier } from '../src/store/reminders';
import { createTaskEngine } from '../src/store/taskEngine';
import { Task } from '../src/types';

const A: Owner = { kind: 'user', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
const B: Owner = { kind: 'user', id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
const mk = (id: string, title = id, notifId?: string): Task => ({ id, title, course: 'MK', deadline: '2030-01-01T00:00:00.000Z', priority: 'MEDIUM', status: 'Belum Mulai', progress: 0, notes: '', createdAt: '2026-01-01T00:00:00.000Z', ...(notifId ? { notifId } : {}) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(o: { saveDelay?: (k: string) => number; failSet?: (k: string, n: number) => boolean; cancelDelay?: number; scheduleDelay?: number } = {}) {
  const m = new Map<string, string>(); let nSet = 0; const sets: string[] = [];
  const kv: KV = {
    async getItem(k) { return m.has(k) ? m.get(k)! : null; },
    async setItem(k, v) { await sleep(o.saveDelay?.(k) ?? 0); nSet++; sets.push(k); if (o.failSet?.(k, nSet)) throw new Error('write'); m.set(k, v); },
    async removeItem(k) { m.delete(k); },
  };
  const engine = createTaskEngine(createTaskStorage(kv), () => [], { onTasks() {}, onLoading() {}, onNotice() {} });
  // notifier tiruan: mencatat pemilik saat notifikasi dijadwalkan (seperti penanda `data.owner` di aplikasi)
  let n = 0; const active = new Map<string, { owner: string; taskId: string }>(); const cancelled: string[] = []; let scheduleCalls = 0;
  const notifier: Notifier = {
    async cancel(id) { await sleep(o.cancelDelay ?? 0); if (id) { cancelled.push(id); active.delete(id); } },
    async schedule(task) { scheduleCalls++; await sleep(o.scheduleDelay ?? 0); const id = 'N' + ++n; active.set(id, { owner: ownerId(engine.owner), taskId: task.id }); return id; },
  };
  const resched = createRescheduler(engine, notifier);
  const stored = (ow: Owner) => { const r = m.get(tasksKey(ow)); return r == null ? null : (JSON.parse(r) as Task[]); };
  return { m, sets, engine, resched, active, cancelled, stored, calls: () => scheduleCalls };
}

function describeFailure(e: any): string {
  const first = String(e.message).split('\n')[0];
  const where = String(e.stack ?? '').split('\n').find((l) => /scripts[\\/]test-/.test(l))?.trim();
  const detail = e.code === 'ERR_ASSERTION' && e.operator ? `\n     AKTUAL    : ${JSON.stringify(e.actual)}\n     DIHARAPKAN: ${JSON.stringify(e.expected)}` : '';
  return first + detail + (where ? `\n     di ${where}` : '');
}

let pass = 0;
let failed = 0;
process.exitCode = 1; // dianggap GAGAL sampai seluruh uji benar-benar selesai (uji yang menggantung tidak boleh terlihat sukses)
async function t(name: string, fn: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // batas waktu: uji yang menunggu kejadian yang tidak pernah terjadi harus GAGAL dengan pesan jelas, bukan menggantung
    await Promise.race([Promise.resolve().then(fn), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('uji tidak selesai dalam 8000 ms (menunggu kejadian yang tidak pernah terjadi?)')), 8000); })]);
    pass++; console.log('PASS ' + name);
  } catch (e: any) { failed++; console.log('FAIL ' + name + '\n     ' + describeFailure(e)); }
  finally { if (timer) clearTimeout(timer); }
}

(async () => {
  await t('dasar: notifikasi dijadwalkan dan notifId tercatat di data pemilik yang sama', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); await x.engine.setOwner(GUEST);
    await x.resched('t1', undefined, true);
    assert.equal(x.stored(GUEST)![0].notifId, 'N1'); assert.deepEqual([...x.active.keys()], ['N1']);
  });
  await t('mengganti jadwal lama: yang lama dibatalkan, yang baru tercatat', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1', 't1', 'lama')])); await x.engine.setOwner(GUEST);
    await x.resched('t1', 'lama', false);
    assert.ok(x.cancelled.includes('lama')); assert.equal(x.stored(GUEST)![0].notifId, 'N1'); assert.equal(x.active.size, 1);
  });
  await t('PEMILIK BERGANTI saat cancel() berjalan: tidak membaca tugas pemilik baru, tidak menjadwalkan, tidak menulis', async () => {
    const x = setup({ cancelDelay: 100 }); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1', 't1', 'lama')])); x.m.set(tasksKey(A), JSON.stringify([mk('t1', 'Milik A')]));
    await x.engine.setOwner(GUEST); const before = x.sets.length;
    const p = x.resched('t1', 'lama', true); await sleep(20); await x.engine.setOwner(A); await p;
    assert.equal(x.calls(), 0, 'schedule() seharusnya tidak dipanggil'); assert.equal(x.sets.length, before);
    assert.equal(x.active.size, 0); assert.equal(x.stored(A)![0].notifId, undefined);
  });
  await t('PEMILIK BERGANTI saat schedule() berjalan: notifikasi baru DIBATALKAN, notifId tidak dicatat ke siapa pun', async () => {
    const x = setup({ scheduleDelay: 100 }); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); x.m.set(tasksKey(A), JSON.stringify([mk('t1', 'Milik A')]));
    await x.engine.setOwner(GUEST); const before = x.sets.length;
    const p = x.resched('t1', undefined, true); await sleep(30); await x.engine.setOwner(A); await p;
    assert.equal(x.calls(), 1); assert.ok(x.cancelled.includes('N1'), 'notifikasi yang telanjur dibuat harus dibatalkan');
    assert.equal(x.active.size, 0); assert.equal(x.sets.length, before);
    assert.equal(x.stored(GUEST)![0].notifId, undefined); assert.equal(x.stored(A)![0].notifId, undefined);
  });
  await t('mutate() pencatatan dibatalkan karena pemilik berganti saat antre: notifikasi dibatalkan, tidak tercatat', async () => {
    const x = setup({ saveDelay: (k) => (k === GUEST_TASKS_KEY ? 120 : 0) }); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); x.m.set(tasksKey(A), JSON.stringify([mk('t1', 'Milik A')]));
    await x.engine.setOwner(GUEST);
    const slow = x.engine.mutate((c) => c.map((y) => ({ ...y, title: 'diubah' })));   // simpan lambat menahan antrean
    const p = x.resched('t1', undefined, true); await sleep(40); await x.engine.setOwner(A); await Promise.all([slow, p]);
    assert.equal(x.active.size, 0); assert.ok(x.cancelled.includes('N1'));
    assert.equal(x.stored(GUEST)![0].notifId, undefined); assert.equal(x.stored(GUEST)![0].title, 'diubah'); assert.equal(x.stored(A)![0].notifId, undefined);
  });
  await t('gagal menyimpan notifId: notifikasi baru dibatalkan (tidak yatim)', async () => {
    const x = setup({ failSet: (_k, n) => n >= 1 }); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); await x.engine.setOwner(GUEST);
    await x.resched('t1', undefined, true); assert.equal(x.active.size, 0); assert.ok(x.cancelled.includes('N1'));
    assert.equal(x.stored(GUEST)![0].notifId, undefined);
  });
  await t('tugas dihapus saat dijadwalkan: notifikasi baru dibatalkan', async () => {
    const x = setup({ scheduleDelay: 80 }); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); await x.engine.setOwner(GUEST);
    const p = x.resched('t1', undefined, true); await sleep(20); await x.engine.mutate((c) => c.filter((y) => y.id !== 't1')); await p;
    assert.equal(x.active.size, 0); assert.ok(x.cancelled.includes('N1')); assert.deepEqual(x.stored(GUEST), []);
  });
  await t('tanpa notifikasi baru dan tanpa notifId lama: tidak ada penulisan sama sekali', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('t1')])); await x.engine.setOwner(GUEST);
    const x2 = createRescheduler(x.engine, { cancel: async () => {}, schedule: async () => undefined }); const before = x.sets.length;
    await x2('t1', undefined, true); assert.equal(x.sets.length, before);
  });
  await t('ISOLASI: Guest/A/B bergantian dengan pergantian di tengah penjadwalan -> tidak ada notifikasi yatim atau tercampur', async () => {
    const x = setup({ scheduleDelay: 25, cancelDelay: 5 });
    for (const [o, ids] of [[GUEST, ['g1', 'g2']], [A, ['a1']], [B, ['b1', 'b2']]] as const) x.m.set(tasksKey(o), JSON.stringify(ids.map((i) => mk(i))));
    for (const o of [GUEST, A, B, GUEST, B, A]) {
      await x.engine.setOwner(o);
      const ids = x.engine.tasks.map((y) => y.id);
      const jobs = ids.map((i) => x.resched(i, undefined, true));
      await sleep(10); void x.engine.setOwner(o === GUEST ? A : GUEST);   // pindah di tengah penjadwalan
      await Promise.all(jobs); await sleep(60);
    }
    await sleep(100);
    const recorded = new Map<string, string>();   // notifId -> pemilik yang mencatatnya
    for (const o of [GUEST, A, B]) for (const y of x.stored(o) ?? []) if (y.notifId) recorded.set(y.notifId, ownerId(o));
    for (const [id, owner] of recorded) assert.equal(x.active.get(id)?.owner, owner, `notifikasi ${id} tercatat di ${owner} tetapi dijadwalkan oleh ${x.active.get(id)?.owner}`);
    for (const [id] of x.active) assert.ok(recorded.has(id), `notifikasi yatim: ${id}`);
  });

  console.log(`
${pass} uji lolos${failed ? ', ADA YANG GAGAL' : ', tidak ada yang gagal'}`);
  process.exitCode = failed ? 1 : 0;
})();
