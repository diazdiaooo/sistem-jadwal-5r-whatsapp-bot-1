/**
 * Logika bot WhatsApp. Gateway (whatsapp-bot/) hanya transport; semua keputusan & RBAC ada di sini.
 * Pengguna dikenali dari nomor WA (users.noWhatsapp), bukan dari isi pesan.
 */
import { prisma } from "../prisma";
import { log, maskPhone } from "../log";
import { HttpError } from "../errors";
import { readImage, MAX_IMAGE_BYTES } from "../storage";
import { fmtWaktu, waktuWatermark } from "../dates";
import { generateJadwal } from "../scheduler";
import { createSiklus, getActiveSiklus, getLatestDraft, overallStatus, publishSiklus } from "../services/siklus.service";
import { createTempat, findTempat, parseKapasitas, type TempatMatch } from "../services/tempat.service";
import { validateTempat } from "../services/validasi.service";
import { submitLaporan, getDaftarLaporan } from "../services/laporan.service";
import { LABEL_STATUS, type StatusValidasi } from "../status";

export type BotIn = { from: string; text?: string; image?: string; mime?: string; caption?: string; button?: string };
export type BotOut = {
  reply: string;
  image?: string; // base64 JPEG: balasan dikirim sebagai foto dengan reply sebagai caption
  buttons?: { id: string; text: string }[];
  notify?: { to: string; text: string; image?: string }[];
};
type Role = "ADMIN" | "TIM5R" | "PIC" | "SISWA";
type U = { id: string; nama: string; role: Role };

const PHONE_RE = /^\d{9,15}$/;
const CONFIRM_MS = 2 * 60 * 1000;
const MAX_TEXT = 500;
const MAX_PESAN = 1000; // /pesan dan /siaran boleh lebih panjang (pengumuman)
const MAX_BASE64 = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16;
const NOT_REGISTERED = "Nomor kamu belum terdaftar di sistem 5R. Hubungi Admin 5R untuk mendaftarkan nomor WhatsApp.";

// Konfirmasi aksi destruktif (in-memory, single instance; multi-instance -> DB/Redis). Dipangkas agar tidak bocor memori.
type Kirim = { ids: string[] | null; teks: string }; // ids null = semua tempat piket (/siaran)
const confirmMap = new Map<string, { kind: "acak" | "hapus" | "kirim"; arg?: string; kirim?: Kirim; exp: number }>();
function setConfirm(from: string, kind: "acak" | "hapus" | "kirim", extra: { arg?: string; kirim?: Kirim } = {}) {
  const now = Date.now();
  for (const [k, v] of confirmMap) if (v.exp < now) confirmMap.delete(k);
  confirmMap.set(from, { kind, ...extra, exp: now + CONFIRM_MS });
}

/** Cegah teks buatan pengguna merusak format WhatsApp (*tebal*, _miring_, ~coret~, `kode`). */
const wa = (s: string) => s.replace(/([*_~`])/g, "\u200b$1");
const deny = (u: U, ...roles: Role[]): BotOut | null =>
  roles.includes(u.role) ? null : { reply: `Perintah ini khusus ${roles.join(" / ")}.` };

export async function handleBot(b: BotIn): Promise<BotOut> {
  if (!PHONE_RE.test(b.from)) throw new HttpError(400, "from tidak valid");

  const user = await prisma.user.findFirst({ where: { noWhatsapp: b.from, isActive: true }, select: { id: true, nama: true, role: true } });
  if (!user) {
    log.info("bot: nomor tidak terdaftar", { from: maskPhone(b.from) });
    return { reply: NOT_REGISTERED };
  }
  try {
    return await dispatch(user, b);
  } catch (e) {
    // Error 4xx milik kita = pesan ramah untuk pengguna; sisanya dilempar ke route (dicatat + 500)
    if (e instanceof HttpError && e.status < 500) return { reply: e.message };
    throw e;
  }
}

async function dispatch(u: U, b: BotIn): Promise<BotOut> {
  if (b.button) return handleButton(u, b.button);
  if (b.image) return handleImage(u, b);

  const raw = (b.text ?? "").trim();
  const pesanMassal = /^\/(pesan|siaran)(\s|$)/i.test(raw);
  if (pesanMassal && raw.length > MAX_PESAN) return { reply: `Pesan terlalu panjang (maks ${MAX_PESAN} karakter, pesanmu ${raw.length}).` };
  const text = raw.slice(0, pesanMassal ? MAX_PESAN : MAX_TEXT);
  if (!text.startsWith("/")) return { reply: "Ketik /help untuk melihat daftar perintah." };
  const [cmdRaw, ...args] = text.slice(1).split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const rest = args.join(" ");
  log.info("bot: perintah", { from: maskPhone(b.from), cmd: cmd.slice(0, 20), role: u.role }); // isi argumen sengaja tidak dicatat

  switch (cmd) {
    case "help": case "start": return { reply: helpText(u.role) };
    case "tempat": return handleTempat(u, b.from, args);
    case "jadwal": return jadwal(u, rest);
    case "status": return rest ? statusTempat(rest) : { reply: "Format: /status <tempat>. Contoh: /status kantin" };
    case "antrean": return antrean(u);
    case "lihat": return lihat(u, rest);
    case "setuju": return setujuTolak(u, args, "DISETUJUI");
    case "tolak": return setujuTolak(u, args, "DITOLAK");
    case "batas": return setInfoTempat(u, "batasArea", args);
    case "standar": return setInfoTempat(u, "standarBersih", args);
    case "rekap": return rekap(u);
    case "acak": return askConfirm(u, b.from, "acak");
    case "publish": return publish(u);
    case "setpic": return setPic(u, args);
    case "pesan": case "siaran": return kirimPreview(u, b.from, text);
    case "ya": return confirm(u, b.from);
    default: return { reply: `Perintah /${cmd.slice(0, 20)} tidak dikenal. Ketik /help.` };
  }
}

function tempatMiss(r: TempatMatch): BotOut {
  if (r.many) return { reply: "Tempat yang kamu maksud:\n" + r.many.map((t) => `- /${t.slug}`).join("\n") + "\nUlangi dengan kode tempat yang tepat." };
  return { reply: "Tempat tidak ditemukan. Ketik /tempat untuk daftar tempat piket." };
}

function helpText(role: Role): string {
  let t = "*Bot Piket 5R* - daftar perintah\n\n/tempat - daftar area piket\n/jadwal - jadwal piket saya (+ batas area dan standar bersih)\n/jadwal <tempat> - anggota area\n" +
    "/status <tempat> - status laporan (belum / menunggu / disetujui / ditolak)\n";
  if (role === "SISWA" || role === "PIC") {
    t += "\n*Lapor piket*\nSetelah piket, kirim *foto* dengan kamera WhatsApp, caption `/<tempat>`. Tanggal-jam dan area ditambahkan otomatis. Jika ditolak: piket ulang lalu kirim foto baru.\n";
  }
  if (role === "TIM5R") {
    t += "\n*Tim 5R*\n/antrean - laporan menunggu validasi (terlama dulu)\n/lihat <tempat> - foto + tombol Disetujui / Ditolak\n/setuju <tempat> [catatan]\n" +
      "/tolak <tempat> <catatan perbaikan> (catatan wajib)\n/rekap - rekap area siklus aktif\n";
  }
  if (role === "ADMIN") {
    t += "\n*Admin (Dosen)*\n/rekap - rekap area siklus aktif\n/acak - buat/acak ulang jadwal DRAFT (konfirmasi /ya)\n" +
      "/publish - aktifkan jadwal DRAFT dan kirim ke semua siswa\n/tempat tambah <nama> <kapasitas>\n" +
      "/tempat ubah <tempat> <kapasitas>\n/tempat hapus <tempat>\n/setpic <tempat> <NIS PIC>\n" +
      "/batas <tempat> <teks> - batas area\n/standar <tempat> <teks> - standar bersih\n" +
      "/pesan <tempat[,tempat2]> <isi> - kirim pesan ke anggota + PIC tempat (konfirmasi /ya)\n/siaran <isi> - kirim ke semua tempat piket (konfirmasi /ya)\n";
  }
  return t;
}

// ---------- baca data ----------
const IKON: Record<StatusValidasi, string> = { BELUM: "○", MENUNGGU: "⏳", DISETUJUI: "✅", DITOLAK: "❌", TIDAK_DIKERJAKAN: "⛔" };

async function jadwal(u: U, q: string): Promise<BotOut> {
  const siklus = await getActiveSiklus();
  if (!siklus) return { reply: "Belum ada siklus jadwal yang aktif." };
  if (q) {
    const r = await findTempat(q);
    if (!r.one) return tempatMiss(r);
    const rows = await prisma.jadwalAnggota.findMany({ where: { siklusId: siklus.id, tempatPiketId: r.one.id }, select: { user: { select: { nama: true } } } });
    return { reply: `*${wa(r.one.namaTempat)}* (${siklus.namaSiklus})\n` + (rows.length ? rows.map((x) => `- ${wa(x.user.nama)}`).join("\n") : "Belum ada anggota.") };
  }
  const mine = await prisma.jadwalAnggota.findFirst({ where: { siklusId: siklus.id, userId: u.id }, include: { tempatPiket: true, validasi: { select: { status: true } } } });
  if (!mine) return { reply: "Kamu tidak punya jadwal piket pada siklus ini." };
  const t = mine.tempatPiket;
  const st = mine.validasi?.status ?? "BELUM";
  return { reply: `Jadwal piket kamu (${siklus.namaSiklus}): *${wa(t.namaTempat)}*${t.jenis ? ` (${wa(t.jenis)})` : ""}\nBatas area: ${t.batasArea ? wa(t.batasArea) : "-"}\nStandar bersih: ${t.standarBersih ? wa(t.standarBersih) : "-"}\nStatus: ${LABEL_STATUS[st]} ${IKON[st]}\n\nSetelah piket, kirim foto dengan kamera WhatsApp, caption: /${t.slug}` };
}

async function statusTempat(q: string): Promise<BotOut> {
  const r = await findTempat(q);
  if (!r.one) return tempatMiss(r);
  const t = r.one;
  const siklus = await getActiveSiklus();
  if (!siklus) return { reply: "Belum ada siklus jadwal yang aktif." };
  const rows = await prisma.validasi.findMany({
    where: { jadwalAnggota: { siklusId: siklus.id, tempatPiketId: t.id } },
    select: { status: true, catatan: true, validatedAt: true, validator: { select: { nama: true } }, jadwalAnggota: { select: { user: { select: { nama: true } } } } },
  });
  if (!rows.length) return { reply: `${wa(t.namaTempat)} belum punya jadwal pada siklus ini.` };
  const st = overallStatus(rows.map((x) => x.status));
  // Validasi terbaru: satu kali lewat O(n), tanpa sort
  let done: (typeof rows)[number] | undefined;
  for (const x of rows) if (x.validatedAt && (!done || x.validatedAt > done.validatedAt!)) done = x;
  let out = `*Status Piket - ${wa(t.namaTempat)}*\n${siklus.namaSiklus}\nStatus : ${LABEL_STATUS[st]} ${IKON[st]}\n`;
  if (done && (st === "DISETUJUI" || st === "DITOLAK")) {
    out += `Tim 5R : ${wa(done.validator?.nama ?? "-")} (${fmtWaktu(done.validatedAt!)})\n`;
    if (done.catatan) out += `Catatan: ${wa(done.catatan)}\n`;
  }
  if (st === "DITOLAK") out += `Piket ulang, lalu kirim foto baru: /${t.slug}\n`;
  return { reply: out + `Anggota: ${rows.map((x) => wa(x.jadwalAnggota.user.nama)).join(", ")}` };
}

// ---------- Mahasiswa/PIC: kirim foto laporan ----------
async function handleImage(u: U, b: BotIn): Promise<BotOut> {
  if (deny(u, "SISWA", "PIC")) return { reply: "Foto laporan piket hanya dikirim oleh mahasiswa atau PIC area." };
  const m = /^\/([a-z0-9-]{1,60})\s*([\s\S]*)$/i.exec((b.caption ?? "").trim());
  if (!m) return { reply: "Tambahkan caption berisi kode area, contoh: `/kantin`. Lihat /tempat." };
  const r = await findTempat(m[1]);
  if (!r.one) return tempatMiss(r);
  if ((b.image ?? "").length > MAX_BASE64) return { reply: "Ukuran gambar maksimal 5 MB." }; // cek SEBELUM decode (cegah lonjakan memori)

  const s = await submitLaporan({ actor: u, tempatId: r.one.id, buf: Buffer.from(b.image!, "base64"), catatan: m[2].trim() || null });
  const img = await readImage(s.url.split("/").pop()!);
  const b64 = img?.buf.toString("base64");
  // FR-11: Tim 5R diberi tahu ada laporan baru, lengkap dengan fotonya (hasil olahan + watermark)
  const notify = s.tim5r.map((to) => ({ to, image: b64, text: `Laporan ${s.ulang ? "ULANG " : ""}baru: *${wa(s.tempat.namaTempat)}* oleh ${wa(u.nama)}.\nCek: /lihat ${s.tempat.slug}` }));
  return { reply: `Foto diterima untuk *${wa(s.tempat.namaTempat)}* (${waktuWatermark(s.waktu)}).\nStatus: *Menunggu validasi Tim 5R*. Tanggal-jam dan area ditambahkan otomatis pada foto.`, notify };
}

// ---------- Tim 5R: antrean + validasi ----------
async function antrean(u: U): Promise<BotOut> {
  const d = deny(u, "TIM5R"); if (d) return d;
  const { siklus, tempat } = await getDaftarLaporan();
  if (!siklus) return { reply: "Belum ada siklus jadwal yang aktif." };
  const q = tempat.filter((t) => t.status === "MENUNGGU").sort((a, b) => (a.foto?.waktuAmbil.getTime() ?? 0) - (b.foto?.waktuAmbil.getTime() ?? 0));
  if (!q.length) return { reply: "Tidak ada laporan menunggu validasi 👍" };
  return { reply: `*Antrean validasi (${q.length})* - terlama dulu\n` + q.map((t, i) => `${i + 1}. ${wa(t.namaTempat)} - ${wa(t.foto?.pelapor ?? "-")}, ${t.foto ? waktuWatermark(t.foto.waktuAmbil) : "-"} (/lihat ${t.slug})`).join("\n") };
}

async function lihat(u: U, q: string): Promise<BotOut> {
  const d = deny(u, "TIM5R"); if (d) return d;
  if (!q) return { reply: "Format: /lihat <tempat>" };
  const r = await findTempat(q);
  if (!r.one) return tempatMiss(r);
  const { tempat } = await getDaftarLaporan();
  const t = tempat.find((x) => x.id === r.one!.id);
  if (!t) return { reply: `${wa(r.one.namaTempat)} tidak punya jadwal pada siklus ini.` };
  if (!t.foto) return { reply: `*${wa(t.namaTempat)}* - ${LABEL_STATUS[t.status]}. Belum ada foto laporan.` };
  const img = await readImage(t.foto.berkas.split("/").pop()!);
  const caption = `*${wa(t.namaTempat)}* - ${LABEL_STATUS[t.status]} ${IKON[t.status]}\nPelapor: ${wa(t.foto.pelapor)} (${waktuWatermark(t.foto.waktuAmbil)})${t.foto.catatan ? `\nCatatan pelapor: ${wa(t.foto.catatan)}` : ""}\nBatas area: ${t.batasArea ? wa(t.batasArea) : "-"}\nStandar bersih: ${t.standarBersih ? wa(t.standarBersih) : "-"}`;
  const menunggu = t.status === "MENUNGGU";
  return {
    reply: caption + (menunggu ? `\n\nSetujui: /setuju ${t.slug}\nTolak: /tolak ${t.slug} <catatan perbaikan>` : ""),
    image: img?.buf.toString("base64"),
    buttons: menunggu ? [{ id: `ok:${t.id}`, text: "Disetujui" }, { id: `no:${t.id}`, text: "Ditolak" }] : undefined,
  };
}

async function putuskan(u: U, tempatId: string, status: "DISETUJUI" | "DITOLAK", catatan?: string): Promise<BotOut> {
  const r = await validateTempat({ actor: u, tempatId, status, catatan });
  if (status === "DISETUJUI") return { reply: `*${wa(r.tempat.namaTempat)}* disetujui ✅ (mahasiswa tidak diberi notifikasi).` }; // FR-07: notifikasi hanya saat ditolak
  const notify = r.notify.map((to) => ({ to, text: `Piket *${wa(r.tempat.namaTempat)}* DITOLAK ❌\nCatatan Tim 5R: ${wa(r.catatan!)}\nSilakan piket ulang, lalu kirim foto baru dengan caption /${r.tempat.slug}` }));
  return { reply: `*${wa(r.tempat.namaTempat)}* ditolak ❌. ${notify.length} mahasiswa diberi tahu.`, notify };
}

async function setujuTolak(u: U, args: string[], status: "DISETUJUI" | "DITOLAK"): Promise<BotOut> {
  const d = deny(u, "TIM5R"); if (d) return d;
  const [q, ...c] = args;
  if (!q) return { reply: status === "DISETUJUI" ? "Format: /setuju <tempat> [catatan]" : "Format: /tolak <tempat> <catatan perbaikan>" };
  const r = await findTempat(q);
  if (!r.one) return tempatMiss(r);
  return putuskan(u, r.one.id, status, c.join(" ") || undefined);
}

async function handleButton(u: U, id: string): Promise<BotOut> {
  const m = /^(ok|no):([A-Za-z0-9_-]{10,40})$/.exec(id);
  if (!m) return { reply: "Tombol tidak dikenal." };
  const d = deny(u, "TIM5R"); if (d) return d;
  if (m[1] === "ok") return putuskan(u, m[2], "DISETUJUI");
  const t = await prisma.tempatPiket.findUnique({ where: { id: m[2] }, select: { slug: true } });
  return { reply: `Catatan perbaikan wajib. Tulis: /tolak ${t?.slug ?? "<tempat>"} <catatan perbaikan>` };
}

// ---------- Admin ----------
async function rekap(u: U): Promise<BotOut> {
  const d = deny(u, "ADMIN", "TIM5R"); if (d) return d;
  const { siklus, tempat } = await getDaftarLaporan();
  if (!siklus) return { reply: "Belum ada siklus jadwal yang aktif." };
  const urut: StatusValidasi[] = ["DISETUJUI", "MENUNGGU", "DITOLAK", "BELUM", "TIDAK_DIKERJAKAN"];
  const hitung = Object.fromEntries(urut.map((x) => [x, 0])) as Record<StatusValidasi, number>;
  for (const t of tempat) hitung[t.status]++;
  const total = tempat.length || 1;
  return { reply: `*Rekap ${siklus.namaSiklus}* (per area)\n${tempat.map((t) => `- ${wa(t.namaTempat)}: ${IKON[t.status]} ${LABEL_STATUS[t.status]}`).join("\n")}\n\n` + urut.map((x) => `${IKON[x]} ${LABEL_STATUS[x]}: ${hitung[x]}`).join("\n") + `\nTingkat disetujui: ${Math.round((hitung.DISETUJUI / total) * 100)}%` };
}

/** Penerima = PIC + anggota siklus aktif dari tempat terpilih. Unik per nomor, pengirim dikeluarkan, tanpa nomor/nonaktif dilewati. */
async function resolvePenerima(ids: string[] | null, pengirim: string) {
  const tempat = await prisma.tempatPiket.findMany({
    where: { isActive: true, ...(ids ? { id: { in: ids } } : {}) },
    select: { id: true, namaTempat: true, pic: { select: { id: true, noWhatsapp: true, isActive: true } } },
    orderBy: { namaTempat: "asc" },
  });
  const siklus = await getActiveSiklus();
  const anggota = siklus && tempat.length
    ? await prisma.jadwalAnggota.findMany({ where: { siklusId: siklus.id, tempatPiketId: { in: tempat.map((t) => t.id) } }, select: { user: { select: { id: true, noWhatsapp: true, isActive: true } } } })
    : [];
  const pic = new Set<string>(), siswa = new Set<string>(), dilewati = new Set<string>();
  const catat = (u: { id: string; noWhatsapp: string | null; isActive: boolean }, ke: Set<string>) => {
    if (u.isActive && u.noWhatsapp) ke.add(u.noWhatsapp); else dilewati.add(u.id);
  };
  for (const t of tempat) if (t.pic) catat(t.pic, pic);
  for (const a of anggota) catat(a.user, siswa);
  for (const n of pic) siswa.delete(n); // orang yang PIC sekaligus anggota dihitung sebagai PIC
  pic.delete(pengirim); siswa.delete(pengirim);
  return { numbers: [...pic, ...siswa], pic: pic.size, siswa: siswa.size, dilewati: dilewati.size, tempat: tempat.map((t) => t.namaTempat) };
}

async function kirimPreview(u: U, from: string, text: string): Promise<BotOut> {
  const d = deny(u, "ADMIN"); if (d) return d;
  const m = /^\/(pesan|siaran)\s*([\s\S]*)$/i.exec(text)!;
  const siaran = m[1].toLowerCase() === "siaran";
  let ids: string[] | null = null;
  let teks = m[2].trim();
  if (siaran) {
    if (!teks) return { reply: "Format: /siaran <isi pesan>" };
  } else {
    const mm = /^(\S+)\s+([\s\S]+)$/.exec(teks);
    if (!mm) return { reply: "Format: /pesan <tempat[,tempat2]> <isi pesan>. Contoh: /pesan kantin,lab Besok piket mulai 07.00" };
    const tokens = [...new Set(mm[1].split(",").map((t) => t.trim()).filter(Boolean))];
    if (tokens.length === 0 || tokens.length > 20) return { reply: "Sebutkan 1-20 tempat, dipisah koma tanpa spasi." };
    const found = new Map<string, string>();
    for (const t of tokens) {
      const r = await findTempat(t);
      if (!r.one) return tempatMiss(r);
      found.set(r.one.id, r.one.namaTempat);
    }
    ids = [...found.keys()];
    teks = mm[2].trim();
  }
  const rc = await resolvePenerima(ids, from);
  if (!rc.numbers.length) return { reply: `Tidak ada penerima${rc.dilewati ? ` (${rc.dilewati} kontak dilewati: tanpa nomor WhatsApp atau nonaktif)` : ""}. Pesan tidak dikirim.` };
  setConfirm(from, "kirim", { kirim: { ids, teks } });
  const tujuan = ids ? rc.tempat.join(", ") : "SEMUA tempat piket";
  const cuplikan = teks.length > 200 ? teks.slice(0, 200) + "..." : teks;
  return { reply: `Kirim ke *${rc.numbers.length} penerima* (${rc.siswa} siswa, ${rc.pic} PIC) di: ${tujuan}?${rc.dilewati ? `\n${rc.dilewati} kontak dilewati (tanpa nomor WhatsApp atau nonaktif).` : ""}\n\nIsi:\n${cuplikan}\n\nBalas */ya* dalam 2 menit untuk mengirim.` };
}

function askConfirm(u: U, from: string, kind: "acak" | "hapus", arg?: string): BotOut {
  const d = deny(u, "ADMIN"); if (d) return d;
  setConfirm(from, kind, { arg });
  return { reply: kind === "acak"
    ? "Buat/acak ulang jadwal siklus berikutnya (DRAFT)? Balas */ya* dalam 2 menit untuk melanjutkan."
    : `Nonaktifkan tempat "${wa(arg ?? "")}"? Balas */ya* dalam 2 menit untuk melanjutkan.` };
}

async function confirm(u: U, from: string): Promise<BotOut> {
  const c = confirmMap.get(from);
  confirmMap.delete(from);
  if (!c || c.exp < Date.now()) return { reply: "Tidak ada aksi yang menunggu konfirmasi." };
  const d = deny(u, "ADMIN"); if (d) return d;

  if (c.kind === "kirim") {
    const k = c.kirim!;
    const rc = await resolvePenerima(k.ids, from); // dihitung ulang: data bisa berubah sejak pratinjau
    if (!rc.numbers.length) return { reply: "Tidak ada penerima lagi (data berubah sejak pratinjau). Dibatalkan." };
    const header = k.ids ? `*Pesan Admin 5R* - ${rc.tempat.join(", ")}` : "*Pengumuman Admin 5R*";
    const menit = Math.max(1, Math.ceil((rc.numbers.length * 1.2) / 60)); // gateway memberi jeda ±1,2 dtk per pesan
    log.info("pesan admin diantrekan", { by: u.id, penerima: rc.numbers.length, tempat: rc.tempat.length, panjang: k.teks.length }); // isi pesan tidak dicatat
    return { reply: `Diantrekan ke ${rc.numbers.length} penerima (perkiraan selesai ±${menit} menit).`, notify: rc.numbers.map((to) => ({ to, text: `${header}\n${k.teks}` })) };
  }
  if (c.kind === "hapus") {
    const r = await findTempat(c.arg ?? "");
    if (!r.one) return tempatMiss(r);
    await prisma.tempatPiket.update({ where: { id: r.one.id }, data: { isActive: false } });
    log.info("tempat dinonaktifkan", { tempatId: r.one.id, by: u.id });
    return { reply: `Tempat ${wa(r.one.namaTempat)} dinonaktifkan.` };
  }
  // /acak: pakai ulang DRAFT yang ada (re-roll) agar tidak menumpuk draft yatim
  const existing = await getLatestDraft();
  const siklus = existing ?? (await createSiklus(u.id));
  try {
    const r = await generateJadwal(siklus.id);
    let out = `Jadwal *${siklus.namaSiklus}* ${existing ? "diacak ulang" : "dibuat"} (DRAFT): ${r.totalSiswa} siswa pada ${r.totalSlot} slot.`;
    if (r.warnings.length) out += `\n⚠️ ${r.warnings.length} peringatan fairness:\n` + r.warnings.slice(0, 5).map((w) => `- ${wa(w)}`).join("\n");
    return { reply: out + "\nKetik /publish untuk mengaktifkan dan mengirim ke semua siswa, atau /acak lagi untuk mengacak ulang." };
  } catch (e) {
    if (!existing) await prisma.siklusJadwal.delete({ where: { id: siklus.id } }).catch(() => undefined);
    throw e; // HttpError 4xx menjadi balasan ramah di handleBot; selain itu 500 + log
  }
}

async function publish(u: U): Promise<BotOut> {
  const d = deny(u, "ADMIN"); if (d) return d;
  const draft = await getLatestDraft();
  if (!draft) return { reply: "Tidak ada jadwal DRAFT. Buat dulu dengan /acak." };
  await publishSiklus(draft.id);
  const rows = await prisma.jadwalAnggota.findMany({
    where: { siklusId: draft.id },
    select: { user: { select: { noWhatsapp: true } }, tempatPiket: { select: { id: true, namaTempat: true, slug: true, pic: { select: { noWhatsapp: true } } } } },
  });
  const notify: { to: string; text: string }[] = [];
  const picSudah = new Set<string>();
  for (const r of rows) {
    const t = r.tempatPiket;
    if (r.user.noWhatsapp) notify.push({ to: r.user.noWhatsapp, text: `Jadwal piket ${draft.namaSiklus}: *${wa(t.namaTempat)}*. Setelah piket, kirim foto (kamera) dengan caption /${t.slug}. Cek status: /status ${t.slug}` });
    const pn = t.pic?.noWhatsapp;
    if (pn && !picSudah.has(t.id)) {
      picSudah.add(t.id);
      notify.push({ to: pn, text: `Kamu PIC *${wa(t.namaTempat)}* pada ${draft.namaSiklus}. Kamu boleh melapor untuk area ini (foto + caption /${t.slug}); validasi dilakukan Tim 5R.` });
    }
  }
  log.info("siklus dipublish via bot", { siklusId: draft.id, by: u.id, notifikasi: notify.length });
  return { reply: `${draft.namaSiklus} diaktifkan. Notifikasi dikirim ke ${notify.length} penerima.`, notify };
}

async function handleTempat(u: U, from: string, args: string[]): Promise<BotOut> {
  const sub = (args[0] ?? "").toLowerCase();
  if (!["tambah", "ubah", "hapus"].includes(sub)) {
    const all = await prisma.tempatPiket.findMany({ where: { isActive: true }, orderBy: { namaTempat: "asc" }, select: { namaTempat: true, slug: true, kapasitas: true, pic: { select: { nama: true } } } });
    return { reply: all.length ? "*Tempat piket*\n" + all.map((t) => `- ${wa(t.namaTempat)} (/${t.slug}) - kapasitas ${t.kapasitas}, PIC: ${wa(t.pic?.nama ?? "-")}`).join("\n") : "Belum ada tempat piket." };
  }
  const d = deny(u, "ADMIN"); if (d) return d;
  const rest = args.slice(1);
  if (sub === "tambah") {
    if (rest.length < 2) return { reply: "Format: /tempat tambah <nama> <kapasitas>. Contoh: /tempat tambah Lab Komputer 3" };
    const kap = parseKapasitas(rest[rest.length - 1]);
    const t = await createTempat({ nama: rest.slice(0, -1).join(" ").slice(0, 100), kapasitas: kap });
    log.info("tempat dibuat via bot", { tempatId: t.id, by: u.id });
    return { reply: `Tempat *${wa(t.namaTempat)}* ditambahkan (kode /${t.slug}, kapasitas ${kap}). Tetapkan PIC: /setpic ${t.slug} <NIS>` };
  }
  if (sub === "ubah") {
    if (rest.length < 2) return { reply: "Format: /tempat ubah <tempat> <kapasitas>" };
    const kap = parseKapasitas(rest[rest.length - 1]);
    const r = await findTempat(rest.slice(0, -1).join(" "));
    if (!r.one) return tempatMiss(r);
    await prisma.tempatPiket.update({ where: { id: r.one.id }, data: { kapasitas: kap } });
    return { reply: `Kapasitas ${wa(r.one.namaTempat)} menjadi ${kap}. Berlaku pada pengacakan berikutnya.` };
  }
  const r = await findTempat(rest.join(" "));
  if (!r.one) return tempatMiss(r);
  return askConfirm(u, from, "hapus", r.one.slug);
}

async function setPic(u: U, args: string[]): Promise<BotOut> {
  const d = deny(u, "ADMIN"); if (d) return d;
  if (args.length < 2) return { reply: "Format: /setpic <tempat> <NIS PIC>" };
  const nis = args[args.length - 1];
  const r = await findTempat(args.slice(0, -1).join(" "));
  if (!r.one) return tempatMiss(r);
  const pic = await prisma.user.findFirst({ where: { nis, isActive: true }, select: { id: true, nama: true, role: true } });
  if (!pic) return { reply: `User dengan NIS ${wa(nis)} tidak ditemukan.` };
  if (pic.role === "SISWA") return { reply: `${wa(pic.nama)} berperan SISWA. Ubah perannya menjadi PIC di panel web terlebih dahulu.` };
  await prisma.tempatPiket.update({ where: { id: r.one.id }, data: { picId: pic.id } });
  return { reply: `PIC ${wa(r.one.namaTempat)} sekarang: ${wa(pic.nama)}.` };
}

async function setInfoTempat(u: U, field: "batasArea" | "standarBersih", args: string[]): Promise<BotOut> {
  const d = deny(u, "ADMIN"); if (d) return d;
  const nama = field === "batasArea" ? "batas" : "standar";
  if (args.length < 2) return { reply: `Format: /${nama} <tempat> <teks>` };
  const r = await findTempat(args[0]);
  if (!r.one) return tempatMiss(r);
  await prisma.tempatPiket.update({ where: { id: r.one.id }, data: { [field]: args.slice(1).join(" ").slice(0, 300) } });
  return { reply: `${field === "batasArea" ? "Batas area" : "Standar bersih"} ${wa(r.one.namaTempat)} diperbarui.` };
}
