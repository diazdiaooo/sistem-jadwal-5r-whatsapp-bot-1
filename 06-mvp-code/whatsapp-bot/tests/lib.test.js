import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutbox, createSenderQueues, createDedupe, createRateLimiter, tsSeconds, isStale, maskPhone, sendReply, payloadPesan } from "../lib.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("outbox: push TIDAK memblokir (50 notifikasi), pengiriman berjalan di latar, urutan terjaga", async () => {
  const sent = [];
  const ob = createOutbox(async (x) => { sent.push(x); }, { delayMs: 5 });
  const t0 = Date.now();
  ob.push(Array.from({ length: 50 }, (_, i) => i));
  assert.ok(Date.now() - t0 < 20, "push harus kembali segera");
  await sleep(400);
  assert.deepEqual(sent, Array.from({ length: 50 }, (_, i) => i));
});

test("outbox: kegagalan satu pesan tidak menghentikan antrean; antrean penuh dilaporkan", async () => {
  const sent = [], errs = [];
  const ob = createOutbox(async (x) => { if (x === 2) throw new Error("gagal"); sent.push(x); }, { delayMs: 1, max: 4, onError: (it, e) => errs.push([it, e.message]) });
  ob.push([1, 2, 3, 4, 5, 6]); // 5 dan 6 melebihi max sebelum drain sempat berjalan
  await sleep(100);
  assert.deepEqual(sent, [1, 3, 4]);
  assert.deepEqual(errs.map((e) => e[1]).sort(), ["gagal", "outbox penuh", "outbox penuh"]);
});

test("senderQueues: berurutan per pengirim, paralel antar pengirim, bersih setelah selesai, error tidak merusak rantai", async () => {
  const q = createSenderQueues(); const log = [];
  q.run("A", async () => { await sleep(40); log.push("A1"); });
  q.run("A", async () => { log.push("A2"); });
  q.run("B", async () => { log.push("B1"); });
  q.run("A", async () => { throw new Error("x"); });
  q.run("A", async () => { log.push("A4"); });
  await sleep(120);
  assert.deepEqual(log, ["B1", "A1", "A2", "A4"]); // B tidak menunggu A yang lambat
  assert.equal(q.size, 0);
});

test("dedupe: id kembar ditolak; entri kedaluwarsa dipangkas", () => {
  let now = 0; const d = createDedupe(1000, () => now);
  assert.equal(d.isDuplicate("a"), false);
  assert.equal(d.isDuplicate("a"), true);
  now = 500; assert.equal(d.isDuplicate("b"), false);
  now = 1200; assert.equal(d.isDuplicate("c"), false);
  assert.equal(d.size, 2, "a sudah dipangkas, b dan c tersisa");
  assert.equal(d.isDuplicate("a"), false, "a kedaluwarsa -> boleh lagi");
});

test("rateLimiter: batas per jendela, kunci kedaluwarsa dibuang (tidak bocor)", () => {
  let now = 0; const r = createRateLimiter(2, 1000, () => now);
  assert.equal(r.limited("x"), false); assert.equal(r.limited("x"), false); assert.equal(r.limited("x"), true);
  for (let i = 0; i < 100; i++) r.limited("u" + i);
  assert.equal(r.size, 101);
  now = 5000; r.prune();
  assert.equal(r.size, 0);
});

test("timestamp: number / Long / null; pesan basi", () => {
  assert.equal(tsSeconds(100), 100);
  assert.equal(tsSeconds({ toString: () => "123" }), 123);
  assert.equal(tsSeconds(undefined), null);
  assert.equal(isStale(1000, 1_200_000, 120), true);   // 200 dtk lalu
  assert.equal(isStale(1100, 1_200_000, 120), false);  // 100 dtk lalu
  assert.equal(isStale(null, 1_200_000, 120), false);
  assert.equal(maskPhone("6281234567890"), "6281****890");
});

const fakeSock = (gagalTombol = false) => {
  const calls = [];
  return { calls, sendMessage: async (jid, msg) => { if (gagalTombol && msg.buttons) throw new Error("tombol tidak didukung"); calls.push({ jid, msg }); } };
};
const IMG = Buffer.from("fotoBeneran").toString("base64");

test("sendReply: teks biasa -> satu pesan teks; notifikasi masuk outbox", async () => {
  const sock = fakeSock(); const pushed = [];
  await sendReply(sock, "a@s", { reply: "halo", notify: [{ to: "1", text: "x" }] }, { push: (n) => pushed.push(...n) });
  assert.deepEqual(sock.calls, [{ jid: "a@s", msg: { text: "halo" } }]);
  assert.deepEqual(pushed, [{ to: "1", text: "x" }]);
});

test("sendReply: balasan FOTO -> gambar dengan caption = reply (satu pesan bila tanpa tombol)", async () => {
  const sock = fakeSock();
  await sendReply(sock, "a@s", { reply: "caption", image: IMG }, { push() {} });
  assert.equal(sock.calls.length, 1);
  assert.deepEqual(sock.calls[0].msg.image, Buffer.from("fotoBeneran"));
  assert.equal(sock.calls[0].msg.caption, "caption");
});

test("sendReply: foto + tombol -> foto dulu, lalu pesan tombol terpisah", async () => {
  const sock = fakeSock();
  await sendReply(sock, "a@s", { reply: "cap", image: IMG, buttons: [{ id: "ok:1", text: "Disetujui" }, { id: "no:1", text: "Ditolak" }] }, { push() {} });
  assert.equal(sock.calls.length, 2);
  assert.ok(sock.calls[0].msg.image && !sock.calls[0].msg.buttons);
  assert.equal(sock.calls[1].msg.text, "Keputusan?");
  assert.deepEqual(sock.calls[1].msg.buttons.map((b) => [b.buttonId, b.buttonText.displayText]), [["ok:1", "Disetujui"], ["no:1", "Ditolak"]]);
});

test("sendReply: tombol gagal dikirim -> jatuh ke teks biasa (fallback), tidak melempar", async () => {
  const sock = fakeSock(true);
  await sendReply(sock, "a@s", { reply: "pilih", buttons: [{ id: "x", text: "Y" }] }, { push() {} });
  assert.deepEqual(sock.calls, [{ jid: "a@s", msg: { text: "pilih" } }]);
});

test("payloadPesan: notifikasi bergambar -> image+caption; tanpa gambar -> teks", () => {
  assert.deepEqual(payloadPesan({ text: "t" }), { text: "t" });
  const p = payloadPesan({ text: "cap", image: IMG });
  assert.equal(p.caption, "cap"); assert.deepEqual(p.image, Buffer.from("fotoBeneran"));
});
