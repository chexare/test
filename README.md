# Volleyball Court Reservation (Angular + Node)

This workspace contains a backend (Node + Express + Prisma + SQLite) and instructions to scaffold an Angular 19 frontend.

Frontend scaffold

To create the Angular 19 app locally (recommended to run on your machine):

1. Install Angular CLI (if needed):

   npm install -g @angular/cli

2. From the workspace root run:

   ng new frontend --routing --style=scss --strict

3. Enter the frontend directory and set Angular to v19 if not already installed:

   cd frontend
   # adjust package.json or install correct Angular packages; see Angular docs for migrating

4. Create services and components to call the backend APIs described in `backend/README.md`.

I'll scaffold a minimal frontend outline next (services and components) if you'd like me to generate the Angular project files here.

Quality checks / smoke test

After installing dependencies for backend and frontend you can run quick checks:

Backend:

   cd backend
   npm install
   npx prisma generate
   npx prisma migrate dev --name init
   node prisma/seed.js
   npm run dev

Then in another terminal (server must be running):

   npm run smoke

Frontend:

   cd frontend
   npm install
   npm start
