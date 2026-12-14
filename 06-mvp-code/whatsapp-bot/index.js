/**
- Gateway WhatsApp (Baileys) - hanya TRANSPORT.
- Semua logika perintah, RBAC, dan database ada di web-app (POST /api/bot).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

import "dotenv/config";
import pino from "pino";
import * as baileys from "@whiskeysockets/baileys";
import { createOutbox, createSenderQueues, createDedupe, createRateLimiter, isStale, maskPhone, sendReply, payloadPesan } from "./lib.js";

const makeWASocket = baileys.makeWASocket ?? baileys.default?.makeWASocket ?? baileys.default;
const {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  DisconnectReason,
} = baileys;

const API_URL = process.env.API_URL ?? "http://localhost:3000";
const BOT_API_KEY = process.env.BOT_API_KEY ?? "";
const AUTH_DIR = process.env.AUTH_DIR ?? "./auth";
const RATE = Number(process.env.RATE_LIMIT_PER_MIN ?? 20);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const logger = pino({ level: "warn" });

if (!BOT_API_KEY) {
  console.error("BOT_API_KEY belum diisi di .env");
  process.exit(1);
}

const limiter = createRateLimiter(RATE);
const dedupe = createDedupe(10 * 60_000);
const queues = createSenderQueues();
const MAX_AGE_SEC = 120;
setInterval(() => limiter.prune(), 60_000).unref();

let currentSock = null;
const outbox = createOutbox(
  (n) => currentSock.sendMessage(n.to + "@s.whatsapp.net", payloadPesan(n)),
  { onError: (n, e) => logger.warn({ to: maskPhone(n.to), err: e.message }, "gagal kirim notifikasi") }
);

/** Hapus isi folder auth tanpa menghapus foldernya (aman untuk Railway Volume). */
function clearAuthDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath)) {
      fs.rmSync(path.join(dirPath, entry), { recursive: true, force: true });
    }
  } catch (err) {
    console.error("Gagal membersihkan isi folder auth:", err);
  }
}

/** Ambil nomor telepon pengirim secara aman (mendukung string JID standar maupun @lid). */
async function phoneOf(sock, key) {
  const cands = [key?.senderPn, key?.remoteJidAlt, key?.participantPn, key?.remoteJid];
  for (const c of cands) {
    if (typeof c === "string" && c.endsWith("@s.whatsapp.net")) {
      return c.split("@")[0].split(":")[0];
    }
  }
  const lid = cands.find((c) => typeof c === "string" && c.endsWith("@lid"));
  if (lid && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(lid);
      if (typeof pn === "string") return pn.split("@")[0].split(":")[0];
    } catch {}
  }
  return null;
}

async function callApi(payload) {
  const res = await fetch(API_URL + "/api/bot", {
    method: "POST",
    headers: { "content-type": "application/json", "x-bot-key": BOT_API_KEY },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error("API " + res.status);
  return res.json();
}

async function onMessage(sock, msg) {
  const key = msg.key;
  if (!msg.message || key.fromMe) return;
  if (!key.remoteJid || key.remoteJid === "status@broadcast" || key.remoteJid.endsWith("@g.us")) return;

  if (isStale(msg.messageTimestamp, Date.now(), MAX_AGE_SEC)) return;
  if (key.id && dedupe.isDuplicate(key.id)) return;

  const jid = key.remoteJid;
  const from = await phoneOf(sock, key);
  if (!from) {
    await sock.sendMessage(jid, { text: "Nomor kamu belum bisa dikenali oleh bot. Hubungi Admin 5R." });
    return;
  }
  if (limiter.limited(from)) return;

  const m = msg.message;
  const btnId = m.buttonsResponseMessage?.selectedButtonId ?? m.templateButtonReplyMessage?.selectedId ?? null;
  const text = m.conversation ?? m.extendedTextMessage?.text ?? "";

  let payload;
  if (btnId) {
    payload = { from, button: btnId };
  } else if (m.imageMessage) {
    if (Number(m.imageMessage.fileLength ?? 0) > MAX_IMAGE_BYTES) {
      await sock.sendMessage(jid, { text: "Ukuran gambar maksimal 5 MB." });
      return;
    }
    let buf;
    try {
      buf = await downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
    } catch (e) {
      logger.warn({ from: maskPhone(from), err: e.message }, "gagal mengunduh gambar");
      await sock.sendMessage(jid, { text: "Gambar gagal diunduh. Kirim ulang fotonya." });
      return;
    }
    payload = { from, image: buf.toString("base64"), mime: m.imageMessage.mimetype, caption: m.imageMessage.caption ?? "" };
  } else if (text) {
    payload = { from, text };
  } else {
    return;
  }

  try {
    await sendReply(sock, jid, await callApi(payload), outbox);
  } catch (e) {
    logger.error({ from: maskPhone(from), err: e.message }, "error memproses pesan");
    await sock.sendMessage(jid, { text: "Server sedang bermasalah. Coba lagi sebentar lagi." });
  }
}

let attempt = 0;
let reconnectTimer = null;

function scheduleReconnect(delayMs) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((err) => {
      logger.error({ err: String(err) }, "gagal restart koneksi");
      scheduleReconnect(5000);
    });
  }, delayMs);
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log("Menggunakan WA Web v" + version.join(".") + " (latest: " + isLatest + ")");

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60_000,
    retryRequestDelayMs: 2000,
  });

  currentSock = sock;
  sock.ev.on("creds.update", saveCreds);

  const pairingPhone = (process.env.PAIRING_PHONE ?? "").replace(/\D/g, "");
  if (pairingPhone && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(pairingPhone);
        console.log("=== KODE PAIRING WHATSAPP: " + code + " ===");
      } catch (e) {
        logger.error({ err: e.message }, "gagal meminta pairing code");
      }
    }, 3000);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr && !pairingPhone) {
      console.log("Scan QR ini dengan WhatsApp (Perangkat tertaut):");
      console.log("https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=" + encodeURIComponent(qr));
    }
    if (connection === "open") {
      attempt = 0;
      console.log("Bot terhubung.");
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error("Sesi logout. Membersihkan isi folder ./auth dan restart...");
        clearAuthDir(AUTH_DIR);
        process.exit(1);
      }
      const delay = Math.min(30_000, 1000 * 2 ** attempt++);
      console.log("Koneksi terputus (code " + code + "), menyambung ulang dalam " + (delay / 1000) + " dtk...");
      scheduleReconnect(delay);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      queues.run(msg.key.remoteJid ?? "?", async () => {
        try {
          await onMessage(sock, msg);
        } catch (e) {
          logger.error({ err: e.message }, "handler gagal");
        }
      });
    }
  });
}

process.on("unhandledRejection", (e) => logger.error({ err: String(e) }, "unhandledRejection"));
start().catch((err) => {
  logger.error({ err: String(err) }, "gagal memulai bot");
  scheduleReconnect(5000);
});
