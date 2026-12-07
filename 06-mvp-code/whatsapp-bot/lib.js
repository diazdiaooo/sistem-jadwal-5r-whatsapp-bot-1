// Helper murni untuk gateway (tanpa dependensi WhatsApp) agar bisa diuji. Tiap fungsi menutup satu bug nyata:
//  - createOutbox       : notifikasi massal tidak lagi memblokir pemrosesan pesan (dulu: sleep 1,2 dtk x N di dalam handler)
//  - createSenderQueues : pesan dari satu pengirim tetap berurutan, tetapi satu pengirim lambat tidak menahan pengirim lain
//  - createDedupe       : pesan yang dikirim ulang saat reconnect tidak dijalankan dua kali (mis. /tempat tambah -> duplikat)
//  - createRateLimiter  : kunci lama dibuang (dulu: Map tumbuh tanpa batas)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createOutbox(send, { delayMs = 1200, max = 5000, onError = () => {} } = {}) {
  const q = [];
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (q.length) {
        const item = q.shift();
        try { await send(item); } catch (e) { onError(item, e); }
        if (q.length) await sleep(delayMs);
      }
    } finally { running = false; }
  }
  return {
    push(items) {
      for (const it of items) {
        if (q.length >= max) { onError(it, new Error("outbox penuh")); continue; }
        q.push(it);
      }
      void drain(); // tidak di-await: pemanggil langsung lanjut
    },
    get size() { return q.length; },
  };
}

export function createSenderQueues() {
  const chains = new Map();
  return {
    run(key, task) {
      const next = (chains.get(key) ?? Promise.resolve()).then(task).catch(() => {}).finally(() => {
        if (chains.get(key) === next) chains.delete(key);
      });
      chains.set(key, next);
      return next;
    },
    get size() { return chains.size; },
  };
}

export function createDedupe(ttlMs, now = Date.now) {
  const seen = new Map(); // urutan sisip = urutan waktu -> pemangkasan cukup berhenti di entri pertama yang masih segar
  return {
    isDuplicate(id) {
      const t = now();
      for (const [k, ts] of seen) { if (t - ts > ttlMs) seen.delete(k); else break; }
      if (seen.has(id)) return true;
      seen.set(id, t);
      return false;
    },
    get size() { return seen.size; },
  };
}

export function createRateLimiter(max, windowMs = 60_000, now = Date.now) {
  const hits = new Map();
  return {
    limited(key) {
      const t = now();
      const arr = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
      if (arr.length >= max) { hits.set(key, arr); return true; }
      arr.push(t);
      hits.set(key, arr);
      return false;
    },
    prune() {
      const t = now();
      for (const [k, a] of hits) if (!a.some((x) => t - x < windowMs)) hits.delete(k);
    },
    get size() { return hits.size; },
  };
}

/** messageTimestamp Baileys bisa number atau objek Long; kembalikan detik (number) atau null. */
export function tsSeconds(ts) {
  if (ts == null) return null;
  const n = Number(typeof ts === "object" && ts.toString ? ts.toString() : ts);
  return Number.isFinite(n) ? n : null;
}
export const isStale = (ts, nowMs, maxAgeSec) => { const s = tsSeconds(ts); return s !== null && nowMs / 1000 - s > maxAgeSec; };
export const maskPhone = (s) => (String(s).length > 6 ? `${String(s).slice(0, 4)}****${String(s).slice(-3)}` : "***");

/** Muatan pesan Baileys untuk notifikasi: foto dengan caption bila ada gambar (base64), selain itu teks. */
export const payloadPesan = (n) => (n.image ? { image: Buffer.from(n.image, "base64"), caption: n.text } : { text: n.text });

async function kirimTombol(sock, jid, text, buttons) {
  try {
    // Tombol legacy; tidak selalu tampil di semua akun. Teks fallback (/setuju, /tolak) sudah ada di balasan.
    await sock.sendMessage(jid, { text, footer: "Piket 5R", buttons: buttons.map((b) => ({ buttonId: b.id, buttonText: { displayText: b.text }, type: 1 })), headerType: 1 });
  } catch {
    await sock.sendMessage(jid, { text });
  }
}

/** Kirim balasan server: teks, teks+tombol, atau FOTO (reply = caption; tombol menyusul terpisah karena tak bisa di caption foto). */
export async function sendReply(sock, jid, out, outbox) {
  if (out.image) {
    await sock.sendMessage(jid, { image: Buffer.from(out.image, "base64"), caption: out.reply });
    if (out.buttons?.length) await kirimTombol(sock, jid, "Keputusan?", out.buttons);
  } else if (out.buttons?.length) {
    await kirimTombol(sock, jid, out.reply, out.buttons);
  } else {
    await sock.sendMessage(jid, { text: out.reply });
  }
  if (out.notify?.length) outbox.push(out.notify);
}
