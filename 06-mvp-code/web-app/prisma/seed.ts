import { PrismaClient, Role, StatusLaporan } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

async function main() {
  console.log("Mulai mengisi data dummy Sistem Jadwal 5R...");

  // 1. Bersihkan data lama (opsional, agar tidak duplikat saat dijalankan ulang)
  await prisma.logPesan.deleteMany();
  await prisma.validasi.deleteMany();
  await prisma.laporanPiket.deleteMany();
  await prisma.penugasanPiket.deleteMany();
  await prisma.siklus.deleteMany();
  await prisma.tempatPiket.deleteMany();
  await prisma.user.deleteMany();

  const defaultPassword = await bcrypt.hash("password123", 10);

  // 2. Buat User (Admin, PIC Tim 5R, dan Anggota)
  // GANTI nomor telepon (628xxx) dengan nomor WA aktif untuk testing bot!
  const admin = await prisma.user.create({
    data: {
      nama: "Budi Santoso (Admin)",
      username: "admin",
      passwordHash: defaultPassword,
      noHp: "6281234567801",
      role: Role.ADMIN,
      aktif: true,
    },
  });

  const pic1 = await prisma.user.create({
    data: {
      nama: "Siti Aminah (PIC Gudang)",
      username: "pic_siti",
      passwordHash: defaultPassword,
      noHp: "6281234567802",
      role: Role.TIM_5R,
      aktif: true,
    },
  });

  const pic2 = await prisma.user.create({
    data: {
      nama: "Andi Wijaya (PIC Produksi)",
      username: "pic_andi",
      passwordHash: defaultPassword,
      noHp: "6281234567803",
      role: Role.TIM_5R,
      aktif: true,
    },
  });

  const anggotaList = await Promise.all([
    prisma.user.create({
      data: {
        nama: "Rizky Pratama",
        username: "rizky",
        passwordHash: defaultPassword,
        noHp: "6281234567804",
        role: Role.ANGGOTA,
        aktif: true,
      },
    }),
    prisma.user.create({
      data: {
        nama: "Dewi Lestari",
        username: "dewi",
        passwordHash: defaultPassword,
        noHp: "6281234567805",
        role: Role.ANGGOTA,
        aktif: true,
      },
    }),
    prisma.user.create({
      data: {
        nama: "Fajar Nugroho",
        username: "fajar",
        passwordHash: defaultPassword,
        noHp: "6281234567806",
        role: Role.ANGGOTA,
        aktif: true,
      },
    }),
    prisma.user.create({
      data: {
        nama: "Nadia Putri",
        username: "nadia",
        passwordHash: defaultPassword,
        noHp: "6281234567807",
        role: Role.ANGGOTA,
        aktif: true,
      },
    }),
  ]);

  // 3. Buat Tempat Piket (Area 5R)
  const areaGudang = await prisma.tempatPiket.create({
    data: {
      nama: "Area Gudang Bahan Baku",
      slug: "area-gudang-bahan-baku",
      deskripsi: "Pembersihan rak penyimpanan, jalur forklift, dan labelisasi 5R",
      picId: pic1.id,
      aktif: true,
    },
  });

  const areaProduksi = await prisma.tempatPiket.create({
    data: {
      nama: "Line Produksi Utama",
      slug: "line-produksi-utama",
      deskripsi: "Pengecekan kebersihan mesin, meja kerja, dan pemilahan limbah",
      picId: pic2.id,
      aktif: true,
    },
  });

  const areaKantor = await prisma.tempatPiket.create({
    data: {
      nama: "Ruang Administrasi & Pantry",
      slug: "ruang-administrasi-pantry",
      deskripsi: "Kerapian dokumen meja, area pantry, dan tempat sampah terpilah",
      picId: pic1.id,
      aktif: true,
    },
  });

  // 4. Buat Siklus Jadwal Aktif (Minggu Ini)
  const hariIni = new Date();
  hariIni.setHours(0, 0, 0, 0);
  const akhirSiklus = new Date(hariIni);
  akhirSiklus.setDate(hariIni.getDate() + 6);

  const siklus = await prisma.siklus.create({
    data: {
      nama: "Siklus Piket 5R - Desember 2026 (Minggu 3)",
      tanggalMulai: hariIni,
      tanggalSelesai: akhirSiklus,
      aktif: true,
    },
  });

  // 5. Buat Penugasan Piket (Untuk Hari Ini & Besok agar bisa langsung dites)
  const besok = new Date(hariIni);
  besok.setDate(hariIni.getDate() + 1);

  const penugasanHariIni1 = await prisma.penugasanPiket.create({
    data: {
      siklusId: siklus.id,
      tempatId: areaGudang.id,
      userId: anggotaList[0].id, // Rizky
      tanggal: hariIni,
    },
  });

  const penugasanHariIni2 = await prisma.penugasanPiket.create({
    data: {
      siklusId: siklus.id,
      tempatId: areaProduksi.id,
      userId: anggotaList[1].id, // Dewi
      tanggal: hariIni,
    },
  });

  await prisma.penugasanPiket.create({
    data: {
      siklusId: siklus.id,
      tempatId: areaKantor.id,
      userId: anggotaList[2].id, // Fajar
      tanggal: hariIni,
    },
  });

  await prisma.penugasanPiket.create({
    data: {
      siklusId: siklus.id,
      tempatId: areaGudang.id,
      userId: anggotaList[3].id, // Nadia
      tanggal: besok,
    },
  });

  // 6. Contoh Laporan Piket (1 sudah disetujui, 1 menunggu validasi PIC)
  const laporan1 = await prisma.laporanPiket.create({
    data: {
      penugasanId: penugasanHariIni1.id,
      catatan: "Area rak A-D sudah disapu, dipel, dan label 5R dirapikan.",
      fotoPath: "/uploads/dummy-gudang.jpg",
      status: StatusLaporan.DISETUJUI,
    },
  });

  await prisma.validasi.create({
    data: {
      laporanId: laporan1.id,
      validatorId: pic1.id,
      disetujui: true,
      catatan: "Bagus, area sangat bersih dan rapi.",
    },
  });

  await prisma.laporanPiket.create({
    data: {
      penugasanId: penugasanHariIni2.id,
      catatan: "Meja operator dan area sekitar mesin sudah dibersihkan.",
      fotoPath: "/uploads/dummy-produksi.jpg",
      status: StatusLaporan.MENUNGGU_VALIDASI,
    },
  });

  console.log("Data dummy berhasil dimasukkan!");
  console.log("Akun Login Web -> Username: admin | Password: password123");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
