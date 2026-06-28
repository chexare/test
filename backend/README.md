# Volleyball Reservations Backend

This is a Node + Express backend using Prisma with SQLite for a volleyball court reservation system.

Quick start

1. Copy `.env.example` to `.env` and adjust if needed.

2. Install dependencies:

   npm install

3. Generate Prisma client and run migrations (this will create `dev.db` SQLite):

   npx prisma generate
   npx prisma migrate dev --name init

4. Seed initial data:

   node prisma/seed.js

5. Start server:

   npm run dev

Default accounts created by seed:

- admin@example.com / adminpass (role ADMIN)
- coach@example.com / coachpass (role COACH)

API highlights
- POST /auth/login { email, password } -> { token }
- POST /reservations { courtId, start, end } (auth) -> create reservation
- DELETE /reservations/:id (auth) -> cancel if >=24 hours before start
- POST /admin/availability (auth, admin) -> create availability slot


Smoke test

After starting the server, you can run a small smoke test that exercises login, availability creation and reservation:

   npm run smoke

This script assumes the server is running locally on port 4000 and uses the seeded accounts.
