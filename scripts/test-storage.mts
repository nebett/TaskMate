/**
 * Uji lapisan penyimpanan (isolasi Guest / akun A / akun B, pemulihan data rusak, gagal baca/tulis).
 * Jalankan:  npx tsx scripts/test-storage.mts
 */
import assert from 'node:assert/strict';
import { GUEST, GUEST_TASKS_KEY, KV, Owner, backupKey, backupRaw, createTaskStorage, fnv1a, ownerId, sanitize, tasksKey } from '../src/store/storageCore';
import { Task } from '../src/types';

const A: Owner = { kind: 'user', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
const B: Owner = { kind: 'user', id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
const mkTask = (id: string, title: string): Task => ({
  id, title, course: 'Basis Data', deadline: '2026-12-01T16:59:00.000Z', priority: 'HIGH', status: 'Sedang Dikerjakan',
  progress: 40, notes: 'n', createdAt: '2026-11-01T00:00:00.000Z',
});

/** KV tiruan di memori; bisa disuruh lambat/gagal untuk menguji kondisi sulit. */
function fakeKV(opts: { delay?: () => number; failGet?: boolean; failSet?: boolean; failSetKey?: (k: string) => boolean; dropSetKey?: (k: string) => boolean; onCall?: (op: string, k: string) => void } = {}) {
  const m = new Map<string, string>();
  const log: string[] = [];
  const wait = () => new Promise<void>((r) => setTimeout(r, opts.delay ? opts.delay() : 0));
  const kv: KV = {
    async getItem(k) { opts.onCall?.('get', k); await wait(); if (opts.failGet) throw new Error('read fail'); return m.has(k) ? m.get(k)! : null; },
    async setItem(k, v) { opts.onCall?.('set', k); await wait(); log.push(k); if (opts.failSet || opts.failSetKey?.(k)) throw new Error('write fail'); if (opts.dropSetKey?.(k)) return; m.set(k, v); },
    async removeItem(k) { opts.onCall?.('remove', k); await wait(); m.delete(k); },
  };
  return { kv, m, log };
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
async function t(name: string, fn: () => Promise<void> | void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // batas waktu: uji yang menunggu kejadian yang tidak pernah terjadi harus GAGAL dengan pesan jelas, bukan menggantung
    await Promise.race([Promise.resolve().then(fn), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('uji tidak selesai dalam 8000 ms (menunggu kejadian yang tidak pernah terjadi?)')), 8000); })]);
    pass++; console.log('PASS ' + name);
  } catch (e: any) { failed++; console.log('FAIL ' + name + '\n     ' + describeFailure(e)); }
  finally { if (timer) clearTimeout(timer); }
}

(async () => {
  await t('kunci Guest tidak berubah dari versi lama (data lama tetap terbaca)', () => assert.equal(tasksKey(GUEST), 'taskmate.tasks.v1'));
  await t('kunci tiap pemilik unik: guest, A, B, dan semua cadangannya berbeda', () => {
    const keys = [GUEST, A, B].flatMap((o) => [tasksKey(o), backupKey(o)]);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(!keys.slice(2).includes(GUEST_TASKS_KEY));
  });
  await t('ID pengguna yang aneh ditolak (tidak bisa menyusup ke kunci lain)', () => {
    for (const id of ['', 'abc', '../guest', 'a.b.c.d.e.f.g.h', 'x'.repeat(65), 'aaaaaaaa aaaa', 'aaaaaaaa/aaaa']) {
      assert.throws(() => tasksKey({ kind: 'user', id }), /tidak valid/);
    }
  });
  await t('ownerId membedakan guest dan pengguna', () => { assert.notEqual(ownerId(GUEST), ownerId(A)); assert.notEqual(ownerId(A), ownerId(B)); });

  await t('belum ada data -> status empty, dan TIDAK menulis apa pun', async () => {
    const { kv, log } = fakeKV(); const s = createTaskStorage(kv);
    const r = await s.load(GUEST); assert.equal(r.status, 'empty'); assert.deepEqual(r.tasks, []); assert.equal(log.length, 0);
  });
  await t('simpan lalu muat: isi sama persis, termasuk deadline kosong dan notifId', async () => {
    const { kv } = fakeKV(); const s = createTaskStorage(kv);
    const data = [mkTask('1', 'Satu'), { ...mkTask('2', 'Dua'), deadline: null, notifId: 'n-1' }];
    await s.save(A, data); const r = await s.load(A);
    assert.equal(r.status, 'ok'); assert.deepEqual(r.tasks, data);
  });
  await t('format data Guest versi lama terbaca utuh', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv);
    const old = [mkTask('m1x2y3z4', 'Tugas lama')];
    m.set('taskmate.tasks.v1', JSON.stringify(old));
    const r = await s.load(GUEST); assert.equal(r.status, 'ok'); assert.deepEqual(r.tasks, old);
  });

  await t('ISOLASI: data Guest, A, dan B saling terpisah dan tidak saling menimpa', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv);
    await s.save(GUEST, [mkTask('g1', 'Guest 1'), mkTask('g2', 'Guest 2')]);
    await s.save(A, [mkTask('a1', 'A 1')]);
    await s.save(B, []);
    assert.deepEqual((await s.load(GUEST)).tasks.map((x) => x.title), ['Guest 1', 'Guest 2']);
    assert.deepEqual((await s.load(A)).tasks.map((x) => x.title), ['A 1']);
    assert.deepEqual((await s.load(B)).tasks, []);
    assert.equal(m.size, 3);
  });
  await t('ISOLASI: penyimpanan bersamaan yang tumpang tindih tetap masuk ke kunci pemiliknya', async () => {
    const { kv } = fakeKV({ delay: () => Math.random() * 15 }); const s = createTaskStorage(kv);
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < 30; i++) {
      jobs.push(s.save(GUEST, [mkTask('g' + i, 'G')])); jobs.push(s.save(A, [mkTask('a' + i, 'A')])); jobs.push(s.save(B, [mkTask('b' + i, 'B')]));
    }
    await Promise.all(jobs);
    for (const [o, ch] of [[GUEST, 'G'], [A, 'A'], [B, 'B']] as const) {
      const r = await s.load(o); assert.equal(r.tasks.length, 1); assert.equal(r.tasks[0].title, ch);
    }
  });
  await t('remove() hanya menghapus data satu pemilik', async () => {
    const { kv } = fakeKV(); const s = createTaskStorage(kv);
    await s.save(GUEST, [mkTask('g', 'G')]); await s.save(A, [mkTask('a', 'A')]); await s.remove(A);
    assert.equal((await s.load(A)).status, 'empty'); assert.equal((await s.load(GUEST)).tasks.length, 1);
  });

  await t('JSON rusak -> unreadable, salinan mentah disimpan ke cadangan, data asli tidak dihapus', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, '{bukan json');
    const r = await s.load(GUEST); assert.equal(r.status, 'unreadable');
    assert.equal(m.get(backupKey(GUEST)), '{bukan json'); assert.equal(m.get(GUEST_TASKS_KEY), '{bukan json');
  });
  await t('data bukan daftar -> unreadable + cadangan (per pemilik)', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv); m.set(tasksKey(A), '{"a":1}');
    assert.equal((await s.load(A)).status, 'unreadable'); assert.equal(m.get(backupKey(A)), '{"a":1}'); assert.equal(m.has(backupKey(GUEST)), false);
  });
  await t('entri rusak dilewati, yang valid diselamatkan, field kosong dilengkapi', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv);
    m.set(GUEST_TASKS_KEY, JSON.stringify([null, 5, { id: 'x' }, { id: 'ok', title: 'Valid', status: 'Selesai', progress: 3 }, { id: 'ok', title: 'Kembar', progress: 250, priority: 'URGENT' }]));
    const r = await s.load(GUEST); assert.equal(r.status, 'ok');
    if (r.status !== 'ok') return;
    assert.equal(r.dropped, 3); assert.equal(r.tasks.length, 2);
    const [a, b] = r.tasks;
    assert.equal(a.progress, 100);            // Selesai selalu 100
    assert.equal(b.progress, 100); assert.equal(b.priority, 'MEDIUM'); // dijepit ke 100, prioritas aneh jadi MEDIUM
    assert.notEqual(a.id, b.id);              // ID kembar dibedakan
  });
  await t('GAGAL BACA -> read-error, tidak menulis apa pun (data lama aman)', async () => {
    const { kv, log } = fakeKV({ failGet: true }); const s = createTaskStorage(kv);
    const r = await s.load(GUEST); assert.equal(r.status, 'read-error'); assert.equal(log.length, 0);
  });
  await t('GAGAL TULIS -> save() melempar error agar pengguna diberi tahu', async () => {
    const { kv } = fakeKV({ failSet: true }); const s = createTaskStorage(kv);
    await assert.rejects(() => s.save(A, [mkTask('1', 'x')]), /write fail/);
  });
  await t('sanitize: bukan array -> null', () => { assert.equal(sanitize('x'), null); assert.equal(sanitize({}), null); assert.equal(sanitize(null), null); });

  /* ===== Perlindungan data saat sanitasi (poin 1) ===== */
  const PARTIAL = JSON.stringify([{ id: 'ok', title: 'Valid' }, null, { id: 'rusak' }, 7]);

  await t('sebagian entri rusak: salinan JSON mentah disimpan ke cadangan SEBELUM data ditulis ulang', async () => {
    const { kv, m, log } = fakeKV(); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, PARTIAL);
    const r = await s.load(GUEST);
    assert.equal(r.status, 'ok'); if (r.status !== 'ok') return;
    assert.equal(r.dropped, 3); assert.equal(r.backup, 'saved');
    assert.equal(m.get(backupKey(GUEST)), PARTIAL);           // cadangan = JSON mentah, persis
    assert.equal(m.get(GUEST_TASKS_KEY), PARTIAL);            // data asli TIDAK diubah/dihapus oleh load()
    assert.ok(!log.includes(GUEST_TASKS_KEY));                // tidak ada penulisan ke kunci data utama
  });
  await t('tidak ada entri rusak: tidak membuat cadangan', async () => {
    const { kv, m, log } = fakeKV(); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, JSON.stringify([mkTask('1', 'Baik')]));
    const r = await s.load(GUEST); assert.ok(r.status === 'ok' && r.backup === 'none' && r.dropped === 0); assert.equal(log.length, 0);
  });
  await t('cadangan GAGAL ditulis -> dilaporkan "failed", data asli tidak tersentuh', async () => {
    const { kv, m, log } = fakeKV({ failSetKey: (k) => k.includes('.backup') }); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, PARTIAL);
    const r = await s.load(GUEST); assert.ok(r.status === 'ok' && r.backup === 'failed');
    assert.equal(m.get(GUEST_TASKS_KEY), PARTIAL); assert.ok(!log.includes(GUEST_TASKS_KEY));
  });
  await t('cadangan "berhasil" palsu (tulis diabaikan diam-diam) ketahuan lewat baca-ulang -> "failed"', async () => {
    const { kv, m } = fakeKV({ dropSetKey: (k) => k.includes('.backup') }); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, PARTIAL);
    const r = await s.load(GUEST); assert.ok(r.status === 'ok' && r.backup === 'failed');
  });
  await t('JSON rusak total + cadangan gagal -> unreadable/failed, data asli tidak tersentuh', async () => {
    const { kv, m, log } = fakeKV({ failSetKey: (k) => k.includes('.backup') }); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, '{rusak');
    const r = await s.load(GUEST); assert.ok(r.status === 'unreadable' && r.backup === 'failed');
    assert.equal(m.get(GUEST_TASKS_KEY), '{rusak'); assert.ok(!log.includes(GUEST_TASKS_KEY));
  });
  await t('cadangan lama yang BERBEDA tidak pernah ditimpa; isi sama tidak menumpuk', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv);
    const raw1 = '{rusak satu'; const raw2 = '{rusak dua';
    m.set(GUEST_TASKS_KEY, raw1); await s.load(GUEST);
    m.set(GUEST_TASKS_KEY, raw2); await s.load(GUEST);
    assert.equal(m.get(backupKey(GUEST)), raw1);                        // cadangan pertama utuh
    assert.equal(m.get(`${backupKey(GUEST)}.${fnv1a(raw2)}`), raw2);    // cadangan kedua di kunci lain
    const n = m.size; await s.load(GUEST); await s.load(GUEST);          // dimuat berulang dengan isi sama
    assert.equal(m.size, n);
    m.set(GUEST_TASKS_KEY, raw1); await s.load(GUEST); assert.equal(m.size, n); // isi pertama muncul lagi: tidak menggandakan
  });
  await t('backupRaw: isi identik yang sudah ada dianggap berhasil tanpa menulis ulang', async () => {
    const { kv, m, log } = fakeKV(); m.set(backupKey(A), 'x'); assert.equal(await backupRaw(kv, A, 'x'), true); assert.equal(log.length, 0);
  });

  /* ===== Isolasi: kunci mana yang disentuh setiap pemilik (poin 3) ===== */
  await t('ISOLASI TERBUKTI: Guest hanya menyentuh kunci Guest; A hanya kunci A; B hanya kunci B', async () => {
    let who = 'guest'; const touched: Record<string, Set<string>> = { guest: new Set(), A: new Set(), B: new Set() };
    const { kv, m } = fakeKV({ onCall: (_op, k) => touched[who].add(k) });
    const s = createTaskStorage(kv);
    m.set(GUEST_TASKS_KEY, JSON.stringify([mkTask('old', 'Data lama')]));            // data lama format v1
    m.set(tasksKey(A), PARTIAL); m.set(tasksKey(B), '{rusak');                       // memicu jalur cadangan untuk A dan B
    for (const [name, o] of [['guest', GUEST], ['A', A], ['B', B]] as const) {
      who = name;
      await s.load(o); await s.save(o, [mkTask(name + '1', name)]); await s.load(o); await s.remove(o);
    }
    const guestOk = [...touched.guest].every((k) => k === GUEST_TASKS_KEY || k.startsWith(GUEST_TASKS_KEY + '.backup'));
    const aOk = [...touched.A].every((k) => k.startsWith(`taskmate.u.${A.id}.`));
    const bOk = [...touched.B].every((k) => k.startsWith(`taskmate.u.${B.id}.`));
    assert.ok(guestOk, 'Guest menyentuh: ' + [...touched.guest].join(', '));
    assert.ok(aOk, 'A menyentuh: ' + [...touched.A].join(', '));
    assert.ok(bOk, 'B menyentuh: ' + [...touched.B].join(', '));
    const all = [...touched.guest, ...touched.A, ...touched.B];
    assert.ok(touched.A.size > 0 && touched.B.size > 0 && touched.guest.size > 0);
    assert.equal(new Set(all).size, touched.guest.size + touched.A.size + touched.B.size, 'ada kunci yang dipakai lebih dari satu pemilik');
  });
  await t('data lama taskmate.tasks.v1 tetap terbaca persis setelah operasi A dan B', async () => {
    const { kv, m } = fakeKV(); const s = createTaskStorage(kv);
    const old = [mkTask('m1x2y3z4', 'Tugas lama')]; m.set('taskmate.tasks.v1', JSON.stringify(old));
    await s.save(A, [mkTask('a', 'A')]); await s.save(B, [mkTask('b', 'B')]); await s.remove(A);
    const r = await s.load(GUEST); assert.equal(r.status, 'ok'); assert.deepEqual(r.tasks, old);
    assert.equal(m.get('taskmate.tasks.v1'), JSON.stringify(old));
  });

  /* ===== verify(): isi tersimpan harus PERSIS sama ===== */
  await t('verify: true hanya jika isi tersimpan persis sama dengan yang dikirim', async () => {
    const { kv } = fakeKV(); const s = createTaskStorage(kv); const data = [mkTask('1', 'Satu'), mkTask('2', 'Dua')];
    await s.save(A, data); assert.equal(await s.verify(A, data), true);
    assert.equal(await s.verify(A, [mkTask('1', 'Satu'), mkTask('2', 'DUA')]), false);          // jumlah sama, satu field beda
    assert.equal(await s.verify(A, [data[1], data[0]]), false);                                   // urutan beda
    assert.equal(await s.verify(A, data.slice(0, 1)), false);                                     // jumlah beda
    assert.equal(await s.verify(B, data), false);                                                 // pemilik lain: kunci kosong
  });
  await t('verify: hanya membaca (tidak menulis apa pun, tidak membuat cadangan walau isi tersimpan rusak)', async () => {
    const { kv, m, log } = fakeKV(); const s = createTaskStorage(kv); m.set(GUEST_TASKS_KEY, '{rusak');
    assert.equal(await s.verify(GUEST, [mkTask('1')]), false); assert.equal(log.length, 0); assert.equal(m.has(backupKey(GUEST)), false);
  });
  await t('verify: gagal baca dianggap tidak cocok (false), bukan error', async () => {
    const { kv } = fakeKV({ failGet: true }); const s = createTaskStorage(kv); assert.equal(await s.verify(GUEST, []), false);
  });

  console.log(`
${pass} uji lolos${failed ? ', ADA YANG GAGAL' : ', tidak ada yang gagal'}`);
  process.exitCode = failed ? 1 : 0;
})();
