/**
 * Uji mesin penyimpanan tugas: "simpan dulu, baru tampil", antrean, pergantian pemilik di tengah proses,
 * dan larangan menulis saat data belum aman. Jalankan:  npx tsx scripts/test-engine.mts
 */
import assert from 'node:assert/strict';
import { GUEST, GUEST_TASKS_KEY, KV, Owner, backupKey, createTaskStorage, tasksKey } from '../src/store/storageCore';
import { MSG, createTaskEngine } from '../src/store/taskEngine';
import { Task } from '../src/types';

const A: Owner = { kind: 'user', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
const B: Owner = { kind: 'user', id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
const mk = (id: string, title = id): Task => ({ id, title, course: 'MK', deadline: null, priority: 'MEDIUM', status: 'Belum Mulai', progress: 0, notes: '', createdAt: '2026-01-01T00:00:00.000Z' });
const seedFn = () => [mk('seed1', 'Contoh 1'), mk('seed2', 'Contoh 2')];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Opts { getDelay?: (k: string) => number; setDelay?: (k: string) => number; failSet?: (k: string, n: number) => boolean; failGet?: (k: string) => boolean; failBackup?: boolean; dropSet?: (k: string) => boolean; corruptSet?: (k: string, v: string) => string; gateKey?: string }
function setup(opts: Opts = {}) {
  const m = new Map<string, string>(); const sets: string[] = []; let setCount = 0;
  // Gerbang: setItem pada `gateKey` DITAHAN sampai gate.release() dipanggil. gate.startedP selesai saat penyimpanan itu
  // benar-benar sudah dimulai. Dipakai agar tes "belum selesai disimpan" tidak bergantung pada sleep()/kecepatan timer.
  let releaseGate!: () => void; let markStarted!: () => void;
  const held = new Promise<void>((r) => { releaseGate = r; }); const startedP = new Promise<void>((r) => { markStarted = r; });
  const gate = { startedP, release: () => releaseGate() };
  const kv: KV = {
    async getItem(k) { await sleep(opts.getDelay?.(k) ?? 0); if (opts.failGet?.(k)) throw new Error('read'); return m.has(k) ? m.get(k)! : null; },
    async setItem(k, v) { await sleep(opts.setDelay?.(k) ?? 0); if (opts.gateKey === k) { markStarted(); await held; } setCount++; sets.push(k); if (opts.failBackup && k.includes('.backup')) throw new Error('backup'); if (opts.failSet?.(k, setCount)) throw new Error('write'); if (opts.dropSet?.(k)) return; m.set(k, opts.corruptSet ? opts.corruptSet(k, v) : v); },
    async removeItem(k) { m.delete(k); },
  };
  const emits: Task[][] = []; const notices: [string, string][] = []; const loading: boolean[] = [];
  const engine = createTaskEngine(createTaskStorage(kv), seedFn, {
    onTasks: (t) => emits.push(t), onLoading: (l) => loading.push(l), onNotice: (msg, kind) => notices.push([msg, kind]),
  });
  const stored = (o: Owner) => { const r = m.get(tasksKey(o)); return r == null ? null : (JSON.parse(r) as Task[]); };
  const titles = (x: Task[] | null) => (x ?? []).map((t) => t.title);
  return { m, sets, kv, engine, emits, notices, loading, stored, titles, gate };
}

function describeFailure(e: any): string {
  const first = String(e.message).split('\n')[0];
  const where = String(e.stack ?? '').split('\n').find((l) => /scripts[\\/]test-/.test(l))?.trim();
  const detail = e.code === 'ERR_ASSERTION' && e.operator ? `\n     AKTUAL    : ${JSON.stringify(e.actual)}\n     DIHARAPKAN: ${JSON.stringify(e.expected)}` : '';
  return first + detail + (where ? `\n     di ${where}` : '');
}

/** Menunggu hasil, tetapi melaporkan 'MENGGANTUNG' bila belum selesai dalam `ms` (penanda deterministik: kasus normal selesai lewat microtask). */
const settledWithin = <T,>(p: Promise<T>, ms = 150) => Promise.race([p, new Promise<'MENGGANTUNG'>((r) => setTimeout(() => r('MENGGANTUNG'), ms))]);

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
  /* ----- dasar ----- */
  await t('Guest kosong: data contoh dibuat, disimpan, lalu tampil', async () => {
    const x = setup(); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']); assert.deepEqual(x.titles(x.stored(GUEST)), ['Contoh 1', 'Contoh 2']);
    assert.equal(x.loading.at(-1), false);
  });
  await t('akun kosong: TIDAK diberi data contoh dan TIDAK ada penulisan', async () => {
    const x = setup(); await x.engine.setOwner(A);
    assert.deepEqual(x.engine.tasks, []); assert.equal(x.sets.length, 0);
  });
  await t('data lama taskmate.tasks.v1 dimuat apa adanya (tanpa menulis ulang)', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('old1', 'Lama')])); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.titles(x.engine.tasks), ['Lama']); assert.equal(x.sets.length, 0);
  });

  /* ----- poin 2: simpan dulu, baru tampil ----- */
  await t('UI baru tampil SETELAH tersimpan (urutan: simpan selesai -> tampil)', async () => {
    const order: string[] = []; const x = setup({ setDelay: () => 30 });
    await x.engine.setOwner(A);
    const orig = x.emits.push.bind(x.emits); x.emits.push = ((t: Task[]) => { order.push('tampil'); return orig(t); }) as any;
    const p = x.engine.mutate((c) => [mk('n1', 'Baru'), ...c]);
    await sleep(5); order.push('(menunggu simpan)'); assert.equal(x.stored(A), null); assert.deepEqual(x.engine.tasks, []); // belum tersimpan -> belum tampil
    assert.equal(await p, true); assert.deepEqual(order, ['(menunggu simpan)', 'tampil']);
    assert.deepEqual(x.titles(x.stored(A)), ['Baru']);
  });
  await t('GAGAL SIMPAN: hasil false, state TIDAK berubah, penyimpanan lama utuh, pengguna diberi tahu', async () => {
    const x = setup({ failSet: (_k, n) => n >= 1 }); x.m.set(tasksKey(A), JSON.stringify([mk('a1', 'Lama A')]));
    await x.engine.setOwner(A); const before = x.emits.length;
    const ok = await x.engine.mutate((c) => [mk('n1', 'Baru'), ...c]);
    assert.equal(ok, false); assert.deepEqual(x.titles(x.engine.tasks), ['Lama A']); assert.equal(x.emits.length, before);   // tidak ada tampilan baru
    assert.deepEqual(x.titles(x.stored(A)), ['Lama A']);
    assert.ok(x.notices.some(([msg, k]) => msg === MSG.saveFail && k === 'error'));
  });
  await t('KONSISTEN: setelah setiap operasi (berhasil/gagal) isi UI == isi penyimpanan', async () => {
    let fail = false; const x = setup({ failSet: () => fail }); await x.engine.setOwner(A);
    for (let i = 0; i < 12; i++) {
      fail = i % 3 === 2; await x.engine.mutate((c) => [mk('t' + i, 'T' + i), ...c]);
      assert.deepEqual(x.titles(x.engine.tasks), x.titles(x.stored(A)) .length ? x.titles(x.stored(A)) : [], 'iterasi ' + i);
    }
    assert.equal(x.engine.tasks.length, 8);
  });
  await t('perubahan beruntun bersamaan diantrekan: tidak ada update yang hilang', async () => {
    const x = setup({ setDelay: () => Math.random() * 20 }); await x.engine.setOwner(A);
    const jobs = Array.from({ length: 12 }, (_, i) => x.engine.mutate((c) => [...c, mk('p' + i)]));
    assert.ok((await Promise.all(jobs)).every(Boolean));
    assert.equal(x.engine.tasks.length, 12); assert.equal(new Set(x.engine.tasks.map((t) => t.id)).size, 12);
    assert.deepEqual(x.stored(A)!.map((t) => t.id), x.engine.tasks.map((t) => t.id));
  });
  await t('op pertama gagal lalu op kedua berhasil: hasil akhir konsisten (tanpa perubahan op pertama)', async () => {
    let n = 0; const x = setup({ failSet: () => ++n === 1 }); await x.engine.setOwner(A);
    const [r1, r2] = await Promise.all([x.engine.mutate((c) => [...c, mk('gagal')]), x.engine.mutate((c) => [...c, mk('ok')])]);
    assert.equal(r1, false); assert.equal(r2, true);
    assert.deepEqual(x.engine.tasks.map((t) => t.id), ['ok']); assert.deepEqual(x.stored(A)!.map((t) => t.id), ['ok']);
  });
  await t('updater mengembalikan null (data tidak ditemukan): false, tanpa tulis, tanpa notifikasi error', async () => {
    const x = setup(); await x.engine.setOwner(A); const n = x.notices.length;
    assert.equal(await x.engine.mutate(() => null), false); assert.equal(x.sets.length, 0); assert.equal(x.notices.length, n);
  });
  await t('perubahan sebelum data selesai dimuat DITOLAK (tidak boleh menimpa data asli)', async () => {
    const x = setup({ getDelay: () => 40 }); x.m.set(tasksKey(A), JSON.stringify([mk('a1', 'Asli A')]));
    const loadP = x.engine.setOwner(A); const early = await x.engine.mutate((c) => [...c, mk('terlalu-cepat')]);
    await loadP; assert.equal(early, false); assert.deepEqual(x.titles(x.stored(A)), ['Asli A']); assert.deepEqual(x.titles(x.engine.tasks), ['Asli A']);
  });

  /* ----- poin 2: pergantian pemilik saat async berjalan ----- */
  await t('PEMILIK BERGANTI saat simpan berjalan: tersimpan ke kunci pemilik lama, state pemilik baru tak tersentuh', async () => {
    const x = setup({ setDelay: (k) => (k === GUEST_TASKS_KEY ? 120 : 0) });
    x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('g1', 'Guest 1')])); x.m.set(tasksKey(A), JSON.stringify([mk('a1', 'Milik A')]));
    await x.engine.setOwner(GUEST);
    const op = x.engine.mutate((c) => [mk('g2', 'Guest 2'), ...c]);          // simpan lambat untuk Guest
    await sleep(15); await x.engine.setOwner(A);                              // pindah ke A selagi simpan berjalan
    const r = await op;
    assert.equal(r, true);                                                    // memang tersimpan (ke kunci Guest)
    assert.deepEqual(x.titles(x.stored(GUEST)), ['Guest 2', 'Guest 1']);
    assert.deepEqual(x.titles(x.engine.tasks), ['Milik A']);                  // state = milik A, tidak tercemar
    assert.deepEqual(x.titles(x.emits.at(-1) ?? []), ['Milik A']);
    assert.deepEqual(x.titles(x.stored(A)), ['Milik A']);
  });
  await t('PEMILIK BERGANTI saat perubahan masih ANTRE: dibatalkan, tidak menulis ke pemilik mana pun', async () => {
    const x = setup({ setDelay: (k) => (k === GUEST_TASKS_KEY ? 100 : 0) });
    x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('g1', 'G1')])); await x.engine.setOwner(GUEST);
    const op1 = x.engine.mutate((c) => [mk('g2', 'G2'), ...c]); const op2 = x.engine.mutate((c) => [mk('g3', 'G3'), ...c]);
    await sleep(10); await x.engine.setOwner(A);
    assert.equal(await op1, true); assert.equal(await op2, false);
    assert.deepEqual(x.titles(x.stored(GUEST)), ['G2', 'G1']);               // op2 tidak pernah ditulis
    assert.equal(x.stored(A), null); assert.deepEqual(x.engine.tasks, []);
  });
  await t('pergantian pemilik cepat A>B>Guest>A>B dengan waktu muat acak: akhirnya B, tanpa penulisan, data utuh', async () => {
    const x = setup({ getDelay: () => Math.random() * 50 });
    x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('g', 'G')])); x.m.set(tasksKey(A), JSON.stringify([mk('a', 'A')])); x.m.set(tasksKey(B), JSON.stringify([mk('b', 'B')]));
    const snap = JSON.stringify([...x.m.entries()]);
    for (const o of [A, B, GUEST, A, B]) { void x.engine.setOwner(o); await sleep(4); }
    await sleep(250);
    assert.deepEqual(x.titles(x.engine.tasks), ['B']); assert.deepEqual(x.titles(x.emits.at(-1) ?? []), ['B']);
    assert.equal(x.sets.length, 0); assert.equal(JSON.stringify([...x.m.entries()]), snap);
    assert.equal(x.loading.at(-1), false);
  });
  await t('Guest, A, B bergantian menambah data: setiap data masuk ke kunci pemiliknya saja', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('g1', 'G1')]));
    await x.engine.setOwner(GUEST); await x.engine.mutate((c) => [...c, mk('g2', 'G2')]);
    await x.engine.setOwner(A); await x.engine.mutate((c) => [...c, mk('a1', 'A1')]);
    await x.engine.setOwner(B); await x.engine.mutate((c) => [...c, mk('b1', 'B1')]); await x.engine.mutate((c) => [...c, mk('b2', 'B2')]);
    assert.deepEqual(x.titles(x.stored(GUEST)), ['G1', 'G2']); assert.deepEqual(x.titles(x.stored(A)), ['A1']); assert.deepEqual(x.titles(x.stored(B)), ['B1', 'B2']);
    assert.ok(x.sets.every((k) => [GUEST_TASKS_KEY, tasksKey(A), tasksKey(B)].includes(k)));
  });

  /* ----- poin 1 + 2: larangan menulis saat data belum aman ----- */
  await t('GAGAL BACA: penulisan dikunci, tidak ada setItem sama sekali, pengguna diberi tahu', async () => {
    const x = setup({ failGet: () => true }); await x.engine.setOwner(GUEST);
    assert.ok(x.notices.some(([m]) => m === MSG.readLockLoad)); assert.equal(x.engine.locked, true);
    assert.equal(await x.engine.mutate((c) => [...c, mk('x')]), false);
    assert.ok(x.notices.some(([m]) => m === MSG.readLockWrite)); assert.equal(x.sets.length, 0);
  });
  await t('ID pengguna tidak valid: terkunci, tanpa penulisan; lalu pindah ke Guest berjalan normal', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, JSON.stringify([mk('g', 'G')]));
    await x.engine.setOwner({ kind: 'user', id: '../x' }); assert.equal(x.engine.locked, true);
    assert.equal(await x.engine.mutate((c) => [...c, mk('x')]), false); assert.equal(x.sets.length, 0);
    await x.engine.setOwner(GUEST); assert.equal(x.engine.locked, false); assert.deepEqual(x.titles(x.engine.tasks), ['G']);
    assert.equal(await x.engine.mutate((c) => [...c, mk('h', 'H')]), true);
  });
  const PARTIAL = JSON.stringify([{ id: 'ok', title: 'Valid' }, null, { id: 'rusak' }]);
  await t('SEBAGIAN RUSAK + cadangan berhasil: data valid tampil, load tidak menulis, cadangan = JSON mentah', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, PARTIAL); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.titles(x.engine.tasks), ['Valid']); assert.equal(x.m.get(GUEST_TASKS_KEY), PARTIAL); assert.equal(x.m.get(backupKey(GUEST)), PARTIAL);
    assert.ok(!x.sets.includes(GUEST_TASKS_KEY)); assert.equal(x.engine.locked, false);
    assert.ok(x.notices.some(([m, k]) => m.includes('disimpan sebagai cadangan') && k === 'info'));
  });
  await t('...lalu perubahan pertama boleh menulis ulang, dan cadangan asli tetap utuh', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, PARTIAL); await x.engine.setOwner(GUEST);
    assert.equal(await x.engine.mutate((c) => [...c, mk('baru', 'Baru')]), true);
    assert.deepEqual(x.titles(x.stored(GUEST)), ['Valid', 'Baru']); assert.equal(x.m.get(backupKey(GUEST)), PARTIAL);
  });
  await t('SEBAGIAN RUSAK + cadangan GAGAL: data valid tampil, tetapi penulisan DIKUNCI; data asli tidak tertimpa', async () => {
    const x = setup({ failBackup: true }); x.m.set(GUEST_TASKS_KEY, PARTIAL); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.titles(x.engine.tasks), ['Valid']); assert.equal(x.engine.locked, true);
    assert.ok(x.notices.some(([m, k]) => m === MSG.backupLockLoad && k === 'error'));
    assert.equal(await x.engine.mutate((c) => [...c, mk('x')]), false);
    assert.ok(x.notices.some(([m]) => m === MSG.backupLockWrite));
    assert.equal(x.m.get(GUEST_TASKS_KEY), PARTIAL); assert.ok(!x.sets.includes(GUEST_TASKS_KEY));
  });
  await t('RUSAK TOTAL + cadangan gagal: terkunci, data asli tidak tertimpa data contoh', async () => {
    const x = setup({ failBackup: true }); x.m.set(GUEST_TASKS_KEY, '{bukan json'); await x.engine.setOwner(GUEST);
    assert.equal(x.engine.locked, true); assert.equal(await x.engine.mutate(() => seedFn()), false);
    assert.equal(x.m.get(GUEST_TASKS_KEY), '{bukan json');
  });
  await t('RUSAK TOTAL + cadangan berhasil: data contoh tampil untuk Guest, akun mulai kosong', async () => {
    const g = setup(); g.m.set(GUEST_TASKS_KEY, '{x'); await g.engine.setOwner(GUEST);
    assert.deepEqual(g.titles(g.engine.tasks), ['Contoh 1', 'Contoh 2']); assert.equal(g.m.get(backupKey(GUEST)), '{x'); assert.equal(g.engine.locked, false);
    const u = setup(); u.m.set(tasksKey(A), '{x'); await u.engine.setOwner(A);
    assert.deepEqual(u.engine.tasks, []); assert.equal(u.m.get(backupKey(A)), '{x');
  });

  /* ----- data contoh Guest: tampil hanya setelah benar-benar tersimpan ----- */
  await t('Guest kosong + setItem GAGAL: data contoh TIDAK ditampilkan, ada notifikasi error, penulisan dikunci', async () => {
    const x = setup({ failSet: () => true }); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.ok(x.emits.every((e) => e.length === 0), 'ada data contoh yang sempat tampil');
    assert.ok(x.notices.some(([m, k]) => m === MSG.seedLockLoad && k === 'error')); assert.equal(x.engine.locked, true);
    assert.equal(x.m.has(GUEST_TASKS_KEY), false); assert.equal(x.loading.at(-1), false);
  });
  await t('Guest kosong + setItem gagal: perubahan setelahnya DITOLAK dan tidak ada percobaan tulis lagi', async () => {
    const x = setup({ failSet: () => true }); await x.engine.setOwner(GUEST); const attempts = x.sets.length;
    assert.equal(await x.engine.mutate((c) => [...c, mk('baru')]), false);
    assert.ok(x.notices.some(([m]) => m === MSG.seedLockWrite)); assert.equal(x.sets.length, attempts); assert.equal(x.m.has(GUEST_TASKS_KEY), false);
  });
  await t('Guest kosong + setItem "berhasil" palsu (diabaikan diam-diam): ketahuan lewat baca-ulang, diperlakukan gagal', async () => {
    const x = setup({ dropSet: (k) => k === GUEST_TASKS_KEY }); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.equal(x.engine.locked, true); assert.ok(x.notices.some(([m]) => m === MSG.seedLockLoad));
  });
  await t('Guest kosong: data contoh baru TAMPIL setelah simpan selesai (bukan sebelumnya)', async () => {
    const x = setup({ gateKey: GUEST_TASKS_KEY }); const p = x.engine.setOwner(GUEST);
    const reached = await Promise.race([x.gate.startedP.then(() => 'dimulai'), p.then(() => 'selesai-tanpa-menyimpan')]);
    assert.equal(reached, 'dimulai', 'setOwner selesai tanpa pernah menyimpan data contoh');   // penyimpanan sudah dimulai tetapi ditahan
    assert.equal(x.emits.filter((e) => e.length > 0).length, 0); assert.equal(x.m.has(GUEST_TASKS_KEY), false);
    assert.deepEqual(x.engine.tasks, []); assert.equal(x.loading.at(-1), true);
    assert.equal(await settledWithin(x.engine.mutate((c) => [...c, mk('terlalu-cepat')])), false, 'perubahan harus langsung ditolak selagi data belum siap');
    x.gate.release(); await p;
    assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']); assert.deepEqual(x.titles(x.stored(GUEST)), ['Contoh 1', 'Contoh 2']);
  });
  await t('pulih setelah penyimpanan normal kembali: dibuka ulang -> data contoh dibuat dan tidak terkunci', async () => {
    let broken = true; const x = setup({ failSet: () => broken }); await x.engine.setOwner(GUEST); assert.equal(x.engine.locked, true);
    broken = false; await x.engine.setOwner(GUEST);
    assert.equal(x.engine.locked, false); assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']); assert.deepEqual(x.titles(x.stored(GUEST)), ['Contoh 1', 'Contoh 2']);
  });
  await t('pindah pemilik saat data contoh sedang disimpan: state pemilik baru bersih, data contoh sah tetap di kunci Guest', async () => {
    const x = setup({ setDelay: (k) => (k === GUEST_TASKS_KEY ? 80 : 0) }); x.m.set(tasksKey(A), JSON.stringify([mk('a1', 'Milik A')]));
    const p = x.engine.setOwner(GUEST); await sleep(15); await x.engine.setOwner(A); await p; await sleep(120);
    assert.deepEqual(x.titles(x.engine.tasks), ['Milik A']); assert.deepEqual(x.titles(x.emits.at(-1) ?? []), ['Milik A']); assert.equal(x.engine.locked, false);
    assert.deepEqual(x.titles(x.stored(A)), ['Milik A']);
  });

  /* ----- verifikasi ISI data contoh (bukan hanya jumlah) ----- */
  const SEEDJSON = JSON.stringify(seedFn());
  await t('data contoh Guest: isi tersimpan PERSIS sama dengan yang dikirim', async () => {
    const x = setup(); await x.engine.setOwner(GUEST);
    assert.equal(x.m.get(GUEST_TASKS_KEY), SEEDJSON); assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']);
  });
  await t('ISI BERBEDA, JUMLAH SAMA (satu judul berubah saat disimpan): ditolak, data contoh tidak tampil, terkunci', async () => {
    const x = setup({ corruptSet: (k, v) => (k === GUEST_TASKS_KEY ? v.replace('Contoh 1', 'Contoh X') : v) });
    await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.ok(x.emits.every((e) => e.length === 0)); assert.equal(x.engine.locked, true);
    assert.ok(x.notices.some(([m, k]) => m === MSG.seedLockLoad && k === 'error'));
  });
  await t('isi tersimpan terpotong: ditolak TANPA efek samping (tidak membuat cadangan baru dari isi terpotong)', async () => {
    const x = setup({ corruptSet: (k, v) => (k === GUEST_TASKS_KEY ? v.slice(0, 40) : v) });
    await x.engine.setOwner(GUEST); assert.equal(x.engine.locked, true); assert.deepEqual(x.engine.tasks, []);
    assert.equal(x.m.has(backupKey(GUEST)), false); assert.ok(!x.sets.includes(backupKey(GUEST)));
  });

  /* ----- data Guest rusak total: data contoh baru tampil setelah terbukti tersimpan ----- */
  const RAW = '{ini bukan json';
  await t('RUSAK TOTAL (Guest): data contoh tampil setelah tersimpan+terverifikasi; cadangan data asli tetap utuh', async () => {
    const x = setup(); x.m.set(GUEST_TASKS_KEY, RAW); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']); assert.equal(x.m.get(GUEST_TASKS_KEY), SEEDJSON);
    assert.equal(x.m.get(backupKey(GUEST)), RAW); assert.equal(x.engine.locked, false);
    assert.ok(x.notices.some(([m, k]) => m === MSG.unreadable(true) && k === 'error'));
  });
  await t('RUSAK TOTAL (Guest): data contoh TIDAK tampil selama penyimpanannya belum selesai', async () => {
    const x = setup({ gateKey: GUEST_TASKS_KEY }); x.m.set(GUEST_TASKS_KEY, RAW);
    const p = x.engine.setOwner(GUEST);
    // titik pasti: penyimpanan data contoh SUDAH DIMULAI tetapi belum selesai (ditahan).
    // Jika setOwner selesai tanpa pernah menyimpan, berarti data contoh dipakai tanpa verifikasi simpan -> gagal.
    const reached = await Promise.race([x.gate.startedP.then(() => 'dimulai'), p.then(() => 'selesai-tanpa-menyimpan')]);
    assert.equal(reached, 'dimulai', 'setOwner selesai tanpa pernah menyimpan data contoh');
    assert.ok(x.emits.every((e) => e.length === 0), 'data contoh tampil sebelum tersimpan');
    assert.deepEqual(x.engine.tasks, []);
    assert.equal(x.loading.at(-1), true);                                                   // masih "memuat"
    assert.equal(x.m.get(GUEST_TASKS_KEY), RAW);                                            // data utama belum diubah
    assert.equal(x.m.get(backupKey(GUEST)), RAW);                                           // cadangan data asli sudah aman SEBELUM data utama ditimpa
    assert.equal(await settledWithin(x.engine.mutate((c) => [...c, mk('terlalu-cepat')])), false, 'perubahan harus langsung ditolak selagi data belum siap');  // ditolak selama belum siap
    assert.equal(x.m.get(GUEST_TASKS_KEY), RAW);
    x.gate.release(); await p;                                                              // penyimpanan selesai
    assert.deepEqual(x.titles(x.engine.tasks), ['Contoh 1', 'Contoh 2']);
    assert.equal(x.m.get(GUEST_TASKS_KEY), SEEDJSON); assert.equal(x.m.get(backupKey(GUEST)), RAW);
    assert.equal(x.loading.at(-1), false);
  });
  await t('RUSAK TOTAL (Guest) + simpan data contoh GAGAL: tidak ada data contoh, terkunci, notifikasi menyebut cadangan, data asli utuh', async () => {
    const x = setup({ failSet: (k) => k === GUEST_TASKS_KEY }); x.m.set(GUEST_TASKS_KEY, RAW); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.ok(x.emits.every((e) => e.length === 0)); assert.equal(x.engine.locked, true);
    assert.ok(x.notices.some(([m]) => m === MSG.unreadableSeedLockLoad && m.includes('cadangan')));
    assert.equal(x.m.get(GUEST_TASKS_KEY), RAW); assert.equal(x.m.get(backupKey(GUEST)), RAW);
    assert.equal(await x.engine.mutate((c) => [...c, mk('x')]), false); assert.equal(x.m.get(GUEST_TASKS_KEY), RAW);
  });
  await t('RUSAK TOTAL (Guest) + tulis diabaikan diam-diam: ketahuan lewat verifikasi isi, tidak ada data contoh', async () => {
    const x = setup({ dropSet: (k) => k === GUEST_TASKS_KEY }); x.m.set(GUEST_TASKS_KEY, RAW); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.equal(x.engine.locked, true); assert.equal(x.m.get(GUEST_TASKS_KEY), RAW); assert.equal(x.m.get(backupKey(GUEST)), RAW);
  });
  await t('RUSAK TOTAL (Guest) + isi tersimpan berubah (jumlah sama): ditolak, cadangan asli tetap utuh', async () => {
    const x = setup({ corruptSet: (k, v) => (k === GUEST_TASKS_KEY ? v.replace('Contoh 2', 'Contoh Z') : v) }); x.m.set(GUEST_TASKS_KEY, RAW);
    await x.engine.setOwner(GUEST); assert.deepEqual(x.engine.tasks, []); assert.equal(x.engine.locked, true); assert.equal(x.m.get(backupKey(GUEST)), RAW);
  });
  await t('RUSAK TOTAL (Guest) + CADANGAN GAGAL: tidak ada data contoh sama sekali, terkunci, tidak ada penulisan ke data utama', async () => {
    const x = setup({ failBackup: true }); x.m.set(GUEST_TASKS_KEY, RAW); await x.engine.setOwner(GUEST);
    assert.deepEqual(x.engine.tasks, []); assert.ok(x.emits.every((e) => e.length === 0)); assert.equal(x.engine.locked, true);
    assert.equal(x.m.get(GUEST_TASKS_KEY), RAW); assert.ok(!x.sets.includes(GUEST_TASKS_KEY));
  });
  await t('RUSAK TOTAL (akun): tetap tanpa data contoh, data utama tidak ditulis, cadangan tersimpan', async () => {
    const x = setup(); x.m.set(tasksKey(A), RAW); await x.engine.setOwner(A);
    assert.deepEqual(x.engine.tasks, []); assert.equal(x.engine.locked, false); assert.equal(x.m.get(tasksKey(A)), RAW); assert.equal(x.m.get(backupKey(A)), RAW);
    assert.ok(!x.sets.includes(tasksKey(A)));
  });

  console.log(`
${pass} uji lolos${failed ? ', ADA YANG GAGAL' : ', tidak ada yang gagal'}`);
  process.exitCode = failed ? 1 : 0;
})();
