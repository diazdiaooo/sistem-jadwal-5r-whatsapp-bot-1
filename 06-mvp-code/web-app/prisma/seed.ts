import { PrismaClient, Role, StatusSiklus, StatusValidasi } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

async function main() {
  const passwordHash = await bcrypt.hash("password123", 10);

  const admin = await prisma.user.upsert({
    where: { email: "admin@5r.ac.id" },
    update: {},
    create: {
      nis: "ADM001",
      nama: "Budi Santoso (Dosen)",
      email: "admin@5r.ac.id",
      passwordHash,
      role: Role.ADMIN,
      noWhatsapp: "6281234567801",
      isActive: true,
    },
  });

  const tim5r = await prisma.user.upsert({
    where: { email: "tim5r@5r.ac.id" },
    update: {},
    create: {
      nis: "TIM001",
      nama: "Siti Aminah (Tim 5R)",
      email: "tim5r@5r.ac.id",
      passwordHash,
      role: Role.TIM5R,
      kelas: "TI-4A",
      noWhatsapp: "6281234567802",
      isActive: true,
    },
  });

  const pic1 = await prisma.user.upsert({
    where: { email: "andi@5r.ac.id" },
    update: {},
    create: {
      nis: "2024001",
      nama: "Andi Wijaya (PIC Kantin)",
      email: "andi@5r.ac.id",
      passwordHash,
      role: Role.PIC,
      kelas: "TI-3A",
      noWhatsapp: "6281234567803",
      isActive: true,
    },
  });

  const siswa1 = await prisma.user.upsert({
    where: { email: "rizky@5r.ac.id" },
    update: {},
    create: {
      nis: "2024003",
      nama: "Rizky Pratama",
      email: "rizky@5r.ac.id",
      passwordHash,
      role: Role.SISWA,
      kelas: "TI-2A",
      noWhatsapp: "6281234567805",
      isActive: true,
    },
  });

  const kantin = await prisma.tempatPiket.upsert({
    where: { slug: "kantin" },
    update: {},
    create: {
      namaTempat: "Kantin Kampus",
      slug: "kantin",
      deskripsi: "Area makan mahasiswa dan meja saji",
      kapasitas: 3,
      jenis: "indoor",
      batasArea: "Meja makan 1-10, lantai utama, dan tempat sampah terpilah",
      standarBersih: "Lantai bebas noda/sampah, meja dilap kering, kursi tertata rapi",
      picId: pic1.id,
      isActive: true,
    },
  });

  console.log("Seed selesai:", { admin: admin.email, tim5r: tim5r.email, pic1: pic1.email, siswa1: siswa1.email, kantin: kantin.slug });
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
