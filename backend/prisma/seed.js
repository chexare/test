const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const prisma = new PrismaClient();

const SPACE_PURPOSES = [
  // Courts
  'Basketball Court', 'Volleyball Court', 'Tennis Court', 'Pickleball Court',
  'Racquetball Court', 'Squash Court', 'Badminton Court', 'Handball Court',
  // Fields
  'Soccer Field', 'Flag Football Field', 'Baseball Diamond', 'Softball Diamond',
  'Lacrosse Field', 'Field Hockey Field', 'Rugby Field',
  // Aquatic
  'Swimming Lane', 'Diving Pool', 'Therapy Pool',
  // Fitness
  'Weight Room', 'Cardio Area', 'Stretching Area', 'Group Fitness Studio',
  'Yoga Studio', 'Spin / Cycling Studio', 'Boxing / MMA Gym', 'Climbing Wall',
  // Indoor multi-use
  'Multi-Purpose Room', 'Dance Studio', 'Gymnastics Area', 'Turf Area',
  'Indoor Track', 'Shooting Range',
  // Community / meeting
  'Meeting Room', 'Conference Room', 'Event Hall', 'Auditorium',
  'Classroom', 'Computer Lab', 'Art Studio',
  // Outdoor / recreation
  'Pavilion', 'Picnic Area', 'Playground', 'Skate Park',
  'Golf Simulator', 'Putting Green',
  // Other
  'Locker Room', 'Training Room', 'Storage Room', 'Office Space'
];

async function main(){
  // ── Space Purposes ───────────────────────────────────────────────────────
  for (const name of SPACE_PURPOSES) {
    await prisma.spacePurpose.upsert({
      where: { name },
      update: {},
      create: { name }
    });
  }

  // ── Default Account ──────────────────────────────────────────────────────
  const defaultAccount = await prisma.account.upsert({
    where: { slug: 'default' },
    update: {},
    create: { name: 'Default Account', slug: 'default' }
  });

  // ── Default Facility ─────────────────────────────────────────────────────
  let facility = await prisma.facility.findFirst({ where: { accountId: defaultAccount.id, name: 'Main Venue' } });
  if (!facility) {
    facility = await prisma.facility.create({ data: { name: 'Main Venue', accountId: defaultAccount.id } });
  }

  // ── Default Blueprint for the facility ───────────────────────────────────
  let blueprint = await prisma.blueprint.findFirst({ where: { facilityId: facility.id, name: 'Default Layout' } });
  if (!blueprint) {
    blueprint = await prisma.blueprint.create({ data: { name: 'Default Layout', facilityId: facility.id } });
  }

  // ── Courts ───────────────────────────────────────────────────────────────
  for(let i = 1; i <= 9; i++){
    await prisma.court.upsert({
      where: { name_blueprintId: { name: `Court ${i}`, blueprintId: blueprint.id } },
      update: {},
      create: { name: `Court ${i}`, blueprintId: blueprint.id }
    });
  }

  // ── Super Admin (no account) ─────────────────────────────────────────────
  const superPass = await bcrypt.hash('superpass', 10);
  await prisma.user.upsert({
    where: { email: 'super@example.com' },
    update: {},
    create: { email: 'super@example.com', password: superPass, name: 'Super Admin', role: 'SUPER_ADMIN', accountId: null }
  });

  // ── Account Admin ────────────────────────────────────────────────────────
  const adminPass = await bcrypt.hash('adminpass', 10);
  const adminUser = await prisma.user.upsert({
    where: { email: 'admin@example.com' },
    update: {},
    create: { email: 'admin@example.com', password: adminPass, name: 'Admin', role: 'ACCOUNT_ADMIN', accountId: defaultAccount.id }
  });
  await prisma.userAccount.upsert({
    where: { userId_accountId: { userId: adminUser.id, accountId: defaultAccount.id } },
    update: {},
    create: { userId: adminUser.id, accountId: defaultAccount.id, role: 'ACCOUNT_ADMIN' }
  });

  // ── Sample User ──────────────────────────────────────────────────────────
  const userPass = await bcrypt.hash('userpass', 10);
  const sampleUser = await prisma.user.upsert({
    where: { email: 'user@example.com' },
    update: {},
    create: { email: 'user@example.com', password: userPass, name: 'Sample User', role: 'USER', accountId: defaultAccount.id }
  });
  await prisma.userAccount.upsert({
    where: { userId_accountId: { userId: sampleUser.id, accountId: defaultAccount.id } },
    update: {},
    create: { userId: sampleUser.id, accountId: defaultAccount.id, role: 'USER' }
  });

  console.log('Seed complete');
  console.log('  super@example.com  / superpass  → SUPER_ADMIN');
  console.log('  admin@example.com  / adminpass  → ACCOUNT_ADMIN');
  console.log('  user@example.com   / userpass   → USER');
  console.log(`  Seeded ${SPACE_PURPOSES.length} space purposes`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
