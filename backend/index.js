const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
require('dotenv').config();
const { sendVerificationEmail, sendPasswordResetEmail, sendGuestBookingConfirmation } = require('./lib/email');

const app = express();

// ─── Security headers ────────────────────────────────────────────────────────
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' } // allow /uploads images in embed iframes
}));

// ─── CORS ────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost:4200', 'http://127.0.0.1:4200'];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

// ─── Stripe webhook — must receive raw body BEFORE json parser ───────────────
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';

app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  if (!STRIPE_KEY || PAYMENT_MODE === 'bypass') return res.json({ received: true });

  let event;
  try {
    const stripe = require('stripe')(STRIPE_KEY);
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const pi = event.data.object;
        await prisma.payment.updateMany({
          where: { stripePaymentIntentId: pi.id },
          data: { status: 'completed' }
        });
        break;
      }
      case 'payment_intent.payment_failed': {
        const pi = event.data.object;
        await prisma.payment.updateMany({
          where: { stripePaymentIntentId: pi.id },
          data: { status: 'failed' }
        });
        break;
      }
      case 'account.updated': {
        // Stripe Connect account status changed — update stripeOnboarded flag
        const sa = event.data.object;
        if (sa.id) {
          await prisma.account.updateMany({
            where: { stripeAccountId: sa.id },
            data: { stripeOnboarded: sa.charges_enabled && sa.details_submitted }
          });
        }
        break;
      }
      default:
        // Unhandled event type — log and ignore
        console.log(`Unhandled Stripe event: ${event.type}`);
    }
  } catch (err) {
    console.error('Webhook handler error:', err);
  }

  res.json({ received: true });
});

app.use(bodyParser.json());

// Serve uploaded blueprint images as static files
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR));

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start.');
  process.exit(1);
}

// ─── Payment bypass layer ─────────────────────────────────────────────────────
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const PAYMENT_MODE = STRIPE_KEY.startsWith('sk_live_') ? 'live'
                   : STRIPE_KEY.startsWith('sk_test_') ? 'test'
                   : 'bypass';

if (PAYMENT_MODE === 'bypass') {
  console.warn('⚠️  STRIPE_SECRET_KEY not set — payments bypassed (bookings still work)');
} else {
  console.log(`💳  Stripe payment mode: ${PAYMENT_MODE}`);
}

function slotAmountCents(space, avail) {
  if (!space.defaultPrice) return 0;
  const hours = (new Date(avail.end) - new Date(avail.start)) / 3_600_000;
  return Math.round(space.defaultPrice * hours * 100);
}

async function createPaymentInTx(tx, { availabilityId, userId, court: space, avail }) {
  const amountCents = slotAmountCents(space, avail);
  let status;
  if (amountCents === 0)              status = 'paid';
  else if (PAYMENT_MODE === 'bypass') status = 'bypassed';
  else                                status = 'pending';
  return tx.payment.upsert({
    where:  { availabilityId },
    create: { availabilityId, userId, amountCents, status },
    update: { userId, amountCents, status }   // reset on re-booking
  });
}

// ─── Multer setup ────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  }
});
const imageFilter = (_req, file, cb) => {
  if (/^image\/(png|jpeg|jpg|gif|webp)$/.test(file.mimetype)) cb(null, true);
  else cb(new Error('Only PNG, JPEG, GIF, and WebP images are allowed'));
};
const upload = multer({ storage, fileFilter: imageFilter, limits: { fileSize: 10 * 1024 * 1024 } });

// ─── Rate limiting ─────────────────────────────────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later' }
});

// ─── Middleware ──────────────────────────────────────────────────────────────

async function authMiddleware(req, res, next){
  const auth = req.headers.authorization;
  if(!auth) return res.status(401).json({ error: 'Missing authorization header' });
  const token = auth.split(' ')[1];
  try{
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, name: true, email: true, role: true, accountId: true }
    });
    if(!user) return res.status(401).json({ error: 'User not found' });
    req.user = user;
    next();
  } catch(e){
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Requires one of: ${roles.join(', ')}` });
    }
    next();
  };
}

// Global-role gates (for super-admin and platform-level routes only)
const superAdminOnly = requireRole('SUPER_ADMIN');


// ─── Account-access helpers ──────────────────────────────────────────────────

// perm: 'facility' | 'blueprints' | 'spaces' | 'availability' | null (any member)
// ACCOUNT_ADMIN membership → passes all perms.
// MEMBER → passes only if the specific perm flag is true.
async function canAccessAccount(req, res, accountId, perm = null) {
  if (req.user.role === 'SUPER_ADMIN') return true;
  const membership = await prisma.userAccount.findUnique({
    where: { userId_accountId: { userId: req.user.id, accountId: Number(accountId) } }
  });
  if (!membership) {
    res.status(403).json({ error: 'Access denied' });
    return false;
  }
  if (membership.role === 'ACCOUNT_ADMIN') return true;
  if (perm) {
    const allowed = { facility: membership.permFacility, blueprints: membership.permBlueprints,
                      spaces: membership.permSpaces, availability: membership.permAvailability }[perm];
    if (!allowed) {
      res.status(403).json({ error: `You don't have permission to manage ${perm}` });
      return false;
    }
  }
  return true;
}

async function getUserAccountIds(req) {
  if (req.user.role === 'SUPER_ADMIN') return null;
  const memberships = await prisma.userAccount.findMany({
    where: { userId: req.user.id },
    select: { accountId: true }
  });
  return memberships.map(m => m.accountId);
}

// Return the first account this user belongs to (fallback to User.accountId)
async function getPrimaryAccountId(req) {
  if (req.user.accountId) return req.user.accountId;
  const m = await prisma.userAccount.findFirst({ where: { userId: req.user.id }, select: { accountId: true } });
  return m?.accountId ?? null;
}

async function checkEmbedOrigin(req, res, accountId) {
  const account = await prisma.account.findUnique({ where: { id: accountId }, select: { allowedDomains: true } });
  if (!account || !account.allowedDomains) return true;
  const allowed = JSON.parse(account.allowedDomains);
  if (!allowed.length) return true;
  const origin = (req.headers.origin || '').trim();
  if (!origin) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (allowed.includes(origin)) return true;
  res.status(403).json({ error: 'Embedding not allowed from this domain' });
  return false;
}

// ─── Audit helper ─────────────────────────────────────────────────────────────
async function audit(req, { action, category, targetId, targetType, accountId, facilityId, metadata } = {}) {
  try {
    const actor = req.user;
    // effectiveActor: when a super admin has activeAccount set, they're acting as that account
    const effectiveActorId = req.effectiveUserId || null;
    const effectiveActorEmail = req.effectiveUserEmail || null;
    await prisma.auditLog.create({
      data: {
        actorId: actor?.id ?? null,
        actorEmail: actor?.email ?? null,
        effectiveActorId,
        effectiveActorEmail,
        accountId: accountId ?? null,
        facilityId: facilityId ?? null,
        action,
        category,
        targetId: targetId ? String(targetId) : null,
        targetType: targetType ?? null,
        metadata: metadata ? JSON.stringify(metadata) : null,
        ipAddress: req.ip ?? null
      }
    });
  } catch (_) { /* audit must never crash a route */ }
}

// Resolve accountId from a blueprintId (blueprint → facility → accountId)
async function getBlueprintAccount(blueprintId) {
  const bp = await prisma.blueprint.findUnique({
    where: { id: blueprintId },
    include: { facility: { select: { accountId: true } } }
  });
  return bp ? { blueprint: bp, accountId: bp.facility.accountId } : null;
}

// ─── Auth ────────────────────────────────────────────────────────────────────

app.get('/me', authMiddleware, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, name: true, email: true, role: true, accountId: true }
  });
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.post('/auth/register', authLimiter, async (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>\/?]).{8,}$/;
  if (!strong.test(password)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters and include uppercase, lowercase, number, and special character.' });
  }
  const hashed = await bcrypt.hash(password, 10);
  const verifyToken = uuidv4();
  const verifyTokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 h
  try {
    const user = await prisma.user.create({
      data: { email, password: hashed, name, verifyToken, verifyTokenExpiry }
    });
    sendVerificationEmail(email, verifyToken).catch(err =>
      console.error('Verification email failed:', err.message)
    );
    res.json({ id: user.id, email: user.email, message: 'Registration successful. Check your email to verify your account.' });
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'Email already registered' });
    res.status(400).json({ error: 'Unable to register' });
  }
});

app.get('/auth/verify-email', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'Token required' });
  const user = await prisma.user.findFirst({ where: { verifyToken: token } });
  if (!user) return res.status(400).json({ error: 'Invalid or expired verification link' });
  if (user.verifyTokenExpiry && user.verifyTokenExpiry < new Date()) {
    return res.status(400).json({ error: 'Verification link has expired. Please request a new one.' });
  }
  await prisma.user.update({
    where: { id: user.id },
    data: { emailVerified: true, verifyToken: null, verifyTokenExpiry: null }
  });
  res.json({ success: true, message: 'Email verified. You can now log in.' });
});

app.post('/auth/resend-verification', authLimiter, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  const user = await prisma.user.findUnique({ where: { email } });
  // Always respond OK to avoid email enumeration
  if (!user || user.emailVerified) return res.json({ message: 'If that email is registered and unverified, a new link has been sent.' });
  const verifyToken = uuidv4();
  const verifyTokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await prisma.user.update({ where: { id: user.id }, data: { verifyToken, verifyTokenExpiry } });
  sendVerificationEmail(email, verifyToken).catch(err =>
    console.error('Resend verification email failed:', err.message)
  );
  res.json({ message: 'If that email is registered and unverified, a new link has been sent.' });
});

app.post('/auth/forgot-password', authLimiter, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  const user = await prisma.user.findUnique({ where: { email } });
  // Always respond OK to avoid email enumeration
  if (user) {
    const resetToken = uuidv4();
    const resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 h
    await prisma.user.update({ where: { id: user.id }, data: { resetToken, resetTokenExpiry } });
    sendPasswordResetEmail(email, resetToken).catch(err =>
      console.error('Password reset email failed:', err.message)
    );
  }
  res.json({ message: 'If that email is registered, a password reset link has been sent.' });
});

app.post('/auth/reset-password', authLimiter, async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'token and password required' });
  const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>\/?]).{8,}$/;
  if (!strong.test(password)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters and include uppercase, lowercase, number, and special character.' });
  }
  const user = await prisma.user.findFirst({ where: { resetToken: token } });
  if (!user) return res.status(400).json({ error: 'Invalid or expired reset link' });
  if (user.resetTokenExpiry && user.resetTokenExpiry < new Date()) {
    return res.status(400).json({ error: 'Reset link has expired. Please request a new one.' });
  }
  const hashed = await bcrypt.hash(password, 10);
  await prisma.user.update({
    where: { id: user.id },
    data: { password: hashed, resetToken: null, resetTokenExpiry: null }
  });
  res.json({ success: true, message: 'Password reset successful. You can now log in.' });
});

app.post('/auth/login', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  const user = await prisma.user.findUnique({ where: { email } });
  if(!user) return res.status(401).json({ error: 'Invalid credentials' });
  const ok = await bcrypt.compare(password, user.password);
  if(!ok) return res.status(401).json({ error: 'Invalid credentials' });
  if (!user.emailVerified) {
    await prisma.auditLog.create({ data: { actorEmail: email, action: 'LOGIN_UNVERIFIED', category: 'auth', ipAddress: req.ip ?? null } }).catch(() => {});
    return res.status(403).json({ error: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email before logging in.' });
  }
  if (user.isActive === false) {
    return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'This account has been disabled. Please contact support.' });
  }
  const token = jwt.sign(
    { id: user.id, email: user.email, role: user.role, accountId: user.accountId },
    JWT_SECRET,
    { expiresIn: '8h' }
  );
  await prisma.auditLog.create({ data: { actorId: user.id, actorEmail: user.email, action: 'LOGIN', category: 'auth', ipAddress: req.ip ?? null } }).catch(() => {});
  res.json({ token });
});

app.patch('/me', authMiddleware, async (req, res) => {
  const { name, email, password } = req.body;
  const updates = {};
  if (name) updates.name = name;
  if (email) updates.email = email;
  if (password) {
    const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]).{8,}$/;
    if (!strong.test(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters and include uppercase, lowercase, number, and special character.' });
    }
    updates.password = await bcrypt.hash(password, 10);
  }
  try {
    const user = await prisma.user.update({ where: { id: req.user.id }, data: updates });
    res.json({ id: user.id, name: user.name, email: user.email, role: user.role });
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'Email already in use' });
    res.status(400).json({ error: 'Could not update profile' });
  }
});

// ─── Super Admin: Account management ─────────────────────────────────────────

app.get('/superadmin/accounts', authMiddleware, superAdminOnly, async (req, res) => {
  const accounts = await prisma.account.findMany({
    include: {
      _count: { select: { facilities: true, userAccounts: true } },
      userAccounts: {
        include: { user: { select: { id: true, name: true, email: true } } }
      }
    }
  });
  const result = accounts.map(acc => ({
    ...acc,
    users: acc.userAccounts.map(ua => ({
      id: ua.user.id, name: ua.user.name, email: ua.user.email, role: ua.role
    }))
  }));
  res.json(result);
});

app.post('/superadmin/accounts', authMiddleware, superAdminOnly, async (req, res) => {
  const { name, slug, adminName, adminEmail, adminPassword } = req.body;
  if (!name || !slug || !adminEmail || !adminPassword) {
    return res.status(400).json({ error: 'name, slug, adminEmail, and adminPassword are required' });
  }
  const strongPassword = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]).{8,}$/;
  if (!strongPassword.test(adminPassword)) {
    return res.status(400).json({ error: 'Admin password must be at least 8 characters and include uppercase, lowercase, number, and special character.' });
  }
  try {
    const hashed = await bcrypt.hash(adminPassword, 10);
    const account = await prisma.$transaction(async (tx) => {
      const acc = await tx.account.create({ data: { name, slug } });
      let user = await tx.user.findUnique({ where: { email: adminEmail } });
      if (!user) {
        user = await tx.user.create({
          data: { email: adminEmail, password: hashed, name: adminName || adminEmail, role: 'ACCOUNT_ADMIN', accountId: acc.id }
        });
      }
      await tx.userAccount.upsert({
        where: { userId_accountId: { userId: user.id, accountId: acc.id } },
        update: { role: 'ACCOUNT_ADMIN' },
        create: { userId: user.id, accountId: acc.id, role: 'ACCOUNT_ADMIN' }
      });
      return acc;
    });
    res.json(account);
  } catch (e) {
    if (e.code === 'P2002') {
      const field = e.meta?.target?.[0] || 'field';
      if (field === 'slug') return res.status(400).json({ error: `The slug "${slug}" is already taken.` });
      if (field === 'name') return res.status(400).json({ error: `An account named "${name}" already exists.` });
      return res.status(400).json({ error: `Duplicate value for ${field}.` });
    }
    res.status(400).json({ error: 'Could not create account' });
  }
});

app.patch('/superadmin/accounts/:id', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const { name, slug } = req.body;
  const data = {};
  if (name) data.name = name;
  if (slug) data.slug = slug;
  try {
    const acc = await prisma.account.update({ where: { id }, data });
    res.json(acc);
  } catch (e) {
    res.status(400).json({ error: 'Could not update account' });
  }
});

app.delete('/superadmin/accounts/:id', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  try {
    await prisma.$transaction(async (tx) => {
      // Collect all court IDs under this account
      const spaces = await tx.space.findMany({
        where: { blueprint: { facility: { accountId: id } } },
        select: { id: true }
      });
      const spaceIds = spaces.map(c => c.id);

      // Delete leaf records that have no cascade set
      await tx.payment.deleteMany({ where: { availability: { spaceId: { in: spaceIds } } } });
      await tx.availability.deleteMany({ where: { spaceId: { in: spaceIds } } });
      await tx.reservation.deleteMany({ where: { spaceId: { in: spaceIds } } });

      // Deleting facilities cascades → blueprints → courts
      await tx.facility.deleteMany({ where: { accountId: id } });

      // Nullify User.accountId (optional FK, no cascade in schema)
      await tx.user.updateMany({ where: { accountId: id }, data: { accountId: null } });

      // UserAccount rows cascade from Account; now safe to delete
      await tx.account.delete({ where: { id } });
    });
    res.json({ success: true });
  } catch (e) {
    console.error('Delete account error:', e);
    res.status(400).json({ error: 'Could not delete account' });
  }
});

// ─── Super Admin: Deactivate / verify override ────────────────────────────────

app.patch('/superadmin/accounts/:id/status', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const { isActive, stripeVerifiedOverride, notificationEmail } = req.body;
  const data = {};
  if (typeof isActive === 'boolean') data.isActive = isActive;
  if (typeof stripeVerifiedOverride === 'boolean') data.stripeVerifiedOverride = stripeVerifiedOverride;
  if (notificationEmail !== undefined) data.notificationEmail = notificationEmail || null;
  const acc = await prisma.account.update({ where: { id }, data });
  await audit(req, {
    action: isActive === false ? 'DEACTIVATE_ACCOUNT' : 'UPDATE_ACCOUNT_STATUS',
    category: 'account', targetId: String(id), targetType: 'account', accountId: id,
    metadata: { isActive, stripeVerifiedOverride }
  });
  res.json(acc);
});

// ─── Account Admin: Stripe Connect + notification email ──────────────────────

const STRIPE_CLIENT_ID = process.env.STRIPE_CONNECT_CLIENT_ID || process.env.STRIPE_CLIENT_ID || '';

// GET /admin/accounts/:id/stripe-status — returns current connect status
app.get('/admin/accounts/:id/stripe-status', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const acc = await prisma.account.findUnique({ where: { id }, select: { stripeAccountId: true, stripeVerifiedOverride: true, notificationEmail: true } });
  if (!acc) return res.status(404).json({ error: 'Account not found' });

  let stripeStatus = null;
  if (acc.stripeAccountId && STRIPE_KEY && PAYMENT_MODE !== 'bypass') {
    try {
      const stripe = require('stripe')(STRIPE_KEY);
      const sa = await stripe.accounts.retrieve(acc.stripeAccountId);
      stripeStatus = { chargesEnabled: sa.charges_enabled, payoutsEnabled: sa.payouts_enabled, detailsSubmitted: sa.details_submitted };
    } catch (e) {
      stripeStatus = { error: 'Could not retrieve Stripe account details' };
    }
  }

  res.json({ stripeAccountId: acc.stripeAccountId, stripeVerifiedOverride: acc.stripeVerifiedOverride, notificationEmail: acc.notificationEmail, stripeStatus });
});

// GET /admin/accounts/:id/stripe-connect-url — generates OAuth link
app.get('/admin/accounts/:id/stripe-connect-url', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  if (!STRIPE_CLIENT_ID || PAYMENT_MODE === 'bypass') {
    return res.status(503).json({ error: 'Stripe Connect is not configured on this platform.' });
  }
  const redirectUri = `${process.env.APP_URL || 'http://localhost:4200'}/account-settings?stripeCallback=1`;
  const url = `https://connect.stripe.com/oauth/authorize?response_type=code&client_id=${STRIPE_CLIENT_ID}&scope=read_write&redirect_uri=${encodeURIComponent(redirectUri)}&state=${id}`;
  res.json({ url });
});

// POST /admin/accounts/:id/stripe-connect — exchange OAuth code for account
app.post('/admin/accounts/:id/stripe-connect', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'code is required' });
  if (PAYMENT_MODE === 'bypass') return res.status(503).json({ error: 'Stripe not configured' });

  try {
    const stripe = require('stripe')(STRIPE_KEY);
    const response = await stripe.oauth.token({ grant_type: 'authorization_code', code });
    const stripeAccountId = response.stripe_user_id;
    await prisma.account.update({ where: { id }, data: { stripeAccountId } });
    await audit(req, { action: 'STRIPE_CONNECT', category: 'account', targetId: String(id), targetType: 'account', accountId: id, metadata: { stripeAccountId } });
    const sa = await stripe.accounts.retrieve(stripeAccountId);
    res.json({ stripeAccountId, chargesEnabled: sa.charges_enabled, detailsSubmitted: sa.details_submitted });
  } catch (e) {
    console.error('Stripe Connect error:', e);
    res.status(500).json({ error: e.message || 'Stripe Connect failed' });
  }
});

// DELETE /admin/accounts/:id/stripe-connect — disconnect Stripe
app.delete('/admin/accounts/:id/stripe-connect', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  await prisma.account.update({ where: { id }, data: { stripeAccountId: null } });
  await audit(req, { action: 'STRIPE_DISCONNECT', category: 'account', targetId: String(id), targetType: 'account', accountId: id });
  res.json({ ok: true });
});

// PATCH /admin/accounts/:id/notification-email — update notification email
app.patch('/admin/accounts/:id/notification-email', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const { notificationEmail } = req.body;
  await prisma.account.update({ where: { id }, data: { notificationEmail: notificationEmail || null } });
  res.json({ ok: true });
});

// ─── Super Admin: User management ────────────────────────────────────────────

app.get('/superadmin/users', authMiddleware, superAdminOnly, async (req, res) => {
  const { search = '', page = 1, limit = 50 } = req.query;
  const skip = (Number(page) - 1) * Number(limit);
  const where = search ? {
    OR: [
      { name: { contains: search } },
      { email: { contains: search } }
    ]
  } : {};
  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
      select: { id: true, name: true, email: true, role: true, emailVerified: true, createdAt: true, isActive: true,
        userAccounts: { select: { accountId: true, role: true, account: { select: { name: true } } } } }
    }),
    prisma.user.count({ where })
  ]);
  res.json({ users, total });
});

app.patch('/superadmin/users/:id/status', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const { isActive } = req.body;
  if (typeof isActive !== 'boolean') return res.status(400).json({ error: 'isActive boolean required' });
  const user = await prisma.user.update({ where: { id }, data: { isActive } });
  await audit(req, { action: isActive ? 'REACTIVATE_USER' : 'DEACTIVATE_USER', category: 'account', targetId: String(id), targetType: 'user' });
  res.json({ id: user.id, isActive: user.isActive });
});

app.delete('/superadmin/users/:id', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot delete your own account' });
  await prisma.user.delete({ where: { id } });
  await audit(req, { action: 'DELETE_USER', category: 'account', targetId: String(id), targetType: 'user' });
  res.json({ ok: true });
});

app.post('/superadmin/users/:id/reset-verification', authMiddleware, superAdminOnly, async (req, res) => {
  const id = Number(req.params.id);
  await prisma.user.update({ where: { id }, data: { emailVerified: false } });
  await audit(req, { action: 'RESET_EMAIL_VERIFICATION', category: 'auth', targetId: String(id), targetType: 'user' });
  res.json({ ok: true });
});

// ─── Account Admin: User management ──────────────────────────────────────────

app.get('/admin/users', authMiddleware, async (req, res) => {
  const accountId = req.user.role === 'SUPER_ADMIN'
    ? (req.query.accountId ? Number(req.query.accountId) : null)
    : (req.query.accountId ? Number(req.query.accountId) : await getPrimaryAccountId(req));
  if (!accountId) return res.status(400).json({ error: 'accountId is required' });
  if (!await canAccessAccount(req, res, accountId)) return;
  const memberships = await prisma.userAccount.findMany({
    where: { accountId },
    include: { user: { select: { id: true, name: true, email: true } } }
  });
  const users = memberships.map(m => ({
    id: m.user.id, name: m.user.name, email: m.user.email,
    role: m.role,
    permFacility: m.permFacility, permBlueprints: m.permBlueprints,
    permSpaces: m.permSpaces, permAvailability: m.permAvailability,
    accountId
  }));
  res.json(users);
});

app.post('/admin/users', authMiddleware, async (req, res) => {
  const accountId = req.user.role === 'SUPER_ADMIN'
    ? (req.body.accountId ? Number(req.body.accountId) : null)
    : await getPrimaryAccountId(req);
  if (!accountId) return res.status(400).json({ error: 'No account context' });
  if (req.user.role !== 'SUPER_ADMIN') {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
    if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can manage users' });
  }
  const { name, email, password, role, permFacility, permBlueprints, permSpaces, permAvailability } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  const memberRole = role === 'ACCOUNT_ADMIN' ? 'ACCOUNT_ADMIN' : 'MEMBER';
  try {
    const hashed = await bcrypt.hash(password, 10);
    const result = await prisma.$transaction(async (tx) => {
      let user = await tx.user.findUnique({ where: { email } });
      if (!user) {
        user = await tx.user.create({ data: { name, email, password: hashed, role: 'USER', accountId } });
      }
      const ua = await tx.userAccount.upsert({
        where: { userId_accountId: { userId: user.id, accountId } },
        update: { role: memberRole, permFacility: !!permFacility, permBlueprints: permBlueprints !== false, permSpaces: permSpaces !== false, permAvailability: permAvailability !== false },
        create: { userId: user.id, accountId, role: memberRole, permFacility: !!permFacility, permBlueprints: permBlueprints !== false, permSpaces: permSpaces !== false, permAvailability: permAvailability !== false }
      });
      return { ...user, role: ua.role, permFacility: ua.permFacility, permBlueprints: ua.permBlueprints, permSpaces: ua.permSpaces, permAvailability: ua.permAvailability };
    });
    res.json({ id: result.id, name: result.name, email: result.email, role: result.role, permFacility: result.permFacility, permBlueprints: result.permBlueprints, permSpaces: result.permSpaces, permAvailability: result.permAvailability });
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'Email already registered' });
    res.status(400).json({ error: 'Could not create user' });
  }
});

app.patch('/admin/users/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const accountId = req.user.role === 'SUPER_ADMIN'
    ? (req.query.accountId ? Number(req.query.accountId) : null)
    : await getPrimaryAccountId(req);
  if (!accountId) return res.status(400).json({ error: 'accountId is required' });
  if (req.user.role !== 'SUPER_ADMIN') {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
    if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can manage users' });
  }
  const { name, email, role, permFacility, permBlueprints, permSpaces, permAvailability } = req.body;
  try {
    const userUpdates = {};
    if (name !== undefined) userUpdates.name = name;
    if (email !== undefined) userUpdates.email = email;
    const user = await prisma.user.update({ where: { id }, data: userUpdates });
    const uaUpdates = {};
    if (role !== undefined) uaUpdates.role = role === 'ACCOUNT_ADMIN' ? 'ACCOUNT_ADMIN' : 'MEMBER';
    if (permFacility !== undefined) uaUpdates.permFacility = !!permFacility;
    if (permBlueprints !== undefined) uaUpdates.permBlueprints = !!permBlueprints;
    if (permSpaces !== undefined) uaUpdates.permSpaces = !!permSpaces;
    if (permAvailability !== undefined) uaUpdates.permAvailability = !!permAvailability;
    const ua = await prisma.userAccount.update({ where: { userId_accountId: { userId: id, accountId } }, data: uaUpdates });
    res.json({ id: user.id, name: user.name, email: user.email, role: ua.role, permFacility: ua.permFacility, permBlueprints: ua.permBlueprints, permSpaces: ua.permSpaces, permAvailability: ua.permAvailability });
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'Email already in use' });
    res.status(400).json({ error: 'Could not update user' });
  }
});

app.delete('/admin/accounts/:accountId/members/:userId', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.accountId);
  const userId = Number(req.params.userId);
  if (req.user.role !== 'SUPER_ADMIN') {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
    if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can remove members' });
  }
  try {
    await prisma.userAccount.delete({ where: { userId_accountId: { userId, accountId } } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not remove user from account' });
  }
});

app.post('/admin/accounts/:accountId/members', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.accountId);
  if (req.user.role !== 'SUPER_ADMIN') {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
    if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can add members' });
  }
  const { email, role, permFacility, permBlueprints, permSpaces, permAvailability } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return res.status(404).json({ error: 'No user found with that email. Create the user first.' });
  const memberRole = role === 'ACCOUNT_ADMIN' ? 'ACCOUNT_ADMIN' : 'MEMBER';
  try {
    const ua = await prisma.userAccount.upsert({
      where: { userId_accountId: { userId: user.id, accountId } },
      update: { role: memberRole, permFacility: !!permFacility, permBlueprints: permBlueprints !== false, permSpaces: permSpaces !== false, permAvailability: permAvailability !== false },
      create: { userId: user.id, accountId, role: memberRole, permFacility: !!permFacility, permBlueprints: permBlueprints !== false, permSpaces: permSpaces !== false, permAvailability: permAvailability !== false }
    });
    res.json({ id: user.id, name: user.name, email: user.email, role: ua.role, permFacility: ua.permFacility, permBlueprints: ua.permBlueprints, permSpaces: ua.permSpaces, permAvailability: ua.permAvailability });
  } catch (e) {
    res.status(400).json({ error: 'Could not add user to account' });
  }
});

app.patch('/admin/accounts/:accountId/members/:userId', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.accountId);
  const userId = Number(req.params.userId);
  if (req.user.role !== 'SUPER_ADMIN') {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
    if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can update member permissions' });
  }
  const { role, permFacility, permBlueprints, permSpaces, permAvailability } = req.body;
  const updates = {};
  if (role !== undefined) updates.role = role === 'ACCOUNT_ADMIN' ? 'ACCOUNT_ADMIN' : 'MEMBER';
  if (permFacility !== undefined) updates.permFacility = !!permFacility;
  if (permBlueprints !== undefined) updates.permBlueprints = !!permBlueprints;
  if (permSpaces !== undefined) updates.permSpaces = !!permSpaces;
  if (permAvailability !== undefined) updates.permAvailability = !!permAvailability;
  try {
    const ua = await prisma.userAccount.update({ where: { userId_accountId: { userId, accountId } }, data: updates });
    res.json({ userId, accountId, role: ua.role, permFacility: ua.permFacility, permBlueprints: ua.permBlueprints, permSpaces: ua.permSpaces, permAvailability: ua.permAvailability });
  } catch (e) {
    res.status(400).json({ error: 'Could not update member permissions' });
  }
});

app.delete('/admin/users/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (req.user.role === 'SUPER_ADMIN') {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.availability.updateMany({ where: { reservedById: id }, data: { reservedById: null, reservedByName: null } });
        await tx.user.delete({ where: { id } });
      });
      return res.json({ success: true });
    } catch (e) {
      return res.status(400).json({ error: 'Could not delete user' });
    }
  }
  // Non-super-admins: remove from account only
  const accountId = await getPrimaryAccountId(req);
  if (!accountId) return res.status(400).json({ error: 'No account context' });
  const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: req.user.id, accountId } } });
  if (!mem || mem.role !== 'ACCOUNT_ADMIN') return res.status(403).json({ error: 'Only account admins can remove users' });
  try {
    await prisma.userAccount.delete({ where: { userId_accountId: { userId: id, accountId } } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not remove user from account' });
  }
});

// ─── Space Purposes ───────────────────────────────────────────────────────────
app.get('/space-purposes', authMiddleware, async (req, res) => {
  const purposes = await prisma.spacePurpose.findMany({ orderBy: { name: 'asc' } });
  res.json(purposes.map(p => p.name));
});

// ─── Facilities (venue management) ───────────────────────────────────────────

app.get('/facilities', authMiddleware, async (req, res) => {
  let where = {};
  if (req.user.role === 'SUPER_ADMIN') {
    if (req.query.accountId) where.accountId = Number(req.query.accountId);
  } else {
    const accountId = req.query.accountId ? Number(req.query.accountId) : null;
    if (accountId) {
      const membership = await prisma.userAccount.findUnique({
        where: { userId_accountId: { userId: req.user.id, accountId } }
      });
      if (!membership) return res.status(403).json({ error: 'Access denied' });
      where.accountId = accountId;
    } else {
      const memberships = await prisma.userAccount.findMany({
        where: { userId: req.user.id }, select: { accountId: true }
      });
      where.accountId = { in: memberships.map(m => m.accountId) };
    }
  }
  const facilities = await prisma.facility.findMany({
    where,
    include: {
      blueprints: {
        include: { _count: { select: { spaces: true } } }
      }
    }
  });
  // Compute total courts across all blueprints and attach blueprint count
  const result = facilities.map(({ blueprints, ...f }) => ({
    ...f,
    _count: {
      blueprints: blueprints.length,
      courts: blueprints.reduce((sum, bp) => sum + bp._count.spaces, 0)
    }
  }));
  res.json(result);
});

app.post('/facilities', authMiddleware, async (req, res) => {
  const { name, address, phone, email, rules, refundWindowHours } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const accountId = req.body.accountId || await getPrimaryAccountId(req);
  if (!accountId) return res.status(400).json({ error: 'accountId is required' });
  if (!await canAccessAccount(req, res, accountId, 'facility')) return;
  try {
    const facility = await prisma.facility.create({
      data: {
        name, address, phone, email, rules, accountId: Number(accountId),
        refundWindowHours: refundWindowHours ? Number(refundWindowHours) : 24
      }
    });
    await audit(req, { action: 'CREATE_FACILITY', category: 'facility', targetId: String(facility.id), targetType: 'facility', accountId: Number(accountId) });
    res.json(facility);
  } catch (e) {
    res.status(400).json({ error: 'Could not create facility' });
  }
});

app.patch('/facilities/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const facility = await prisma.facility.findUnique({ where: { id } });
  if (!facility) return res.status(404).json({ error: 'Facility not found' });
  if (!await canAccessAccount(req, res, facility.accountId, 'facility')) return;
  const { name, address, phone, email, rules, refundWindowHours } = req.body;
  const data = {};
  if (name) data.name = name;
  if (address !== undefined) data.address = address;
  if (phone !== undefined) data.phone = phone;
  if (email !== undefined) data.email = email;
  if (rules !== undefined) data.rules = rules;
  if (refundWindowHours !== undefined) data.refundWindowHours = Math.max(24, Number(refundWindowHours));
  try {
    const updated = await prisma.facility.update({ where: { id }, data });
    await audit(req, { action: 'UPDATE_FACILITY', category: 'facility', targetId: String(id), targetType: 'facility', accountId: facility.accountId });
    res.json(updated);
  } catch (e) {
    res.status(400).json({ error: 'Could not update facility' });
  }
});

app.delete('/facilities/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const facility = await prisma.facility.findUnique({ where: { id } });
  if (!facility) return res.status(404).json({ error: 'Facility not found' });
  if (!await canAccessAccount(req, res, facility.accountId, 'facility')) return;
  try {
    await prisma.facility.delete({ where: { id } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not delete facility' });
  }
});

// ─── Blueprints ───────────────────────────────────────────────────────────────

// GET /facilities/:id/blueprints — list all blueprints for a facility
app.get('/facilities/:id/blueprints', authMiddleware, async (req, res) => {
  const facilityId = Number(req.params.id);
  const facility = await prisma.facility.findUnique({ where: { id: facilityId } });
  if (!facility) return res.status(404).json({ error: 'Facility not found' });
  if (!await canAccessAccount(req, res, facility.accountId)) return;
  const blueprints = await prisma.blueprint.findMany({
    where: { facilityId },
    include: {
      spaces: { orderBy: { name: 'asc' } },
      _count: { select: { spaces: true } }
    },
    orderBy: { createdAt: 'asc' }
  });
  res.json(blueprints);
});

// POST /facilities/:id/blueprints — create a new blueprint
app.post('/facilities/:id/blueprints', authMiddleware, async (req, res) => {
  const facilityId = Number(req.params.id);
  const facility = await prisma.facility.findUnique({ where: { id: facilityId } });
  if (!facility) return res.status(404).json({ error: 'Facility not found' });
  if (!await canAccessAccount(req, res, facility.accountId, 'blueprints')) return;
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const bp = await prisma.blueprint.create({ data: { facilityId, name } });
    res.json(bp);
  } catch (e) {
    res.status(400).json({ error: 'Could not create blueprint' });
  }
});

// GET /blueprints/:id — get blueprint + courts
app.get('/blueprints/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const result = await getBlueprintAccount(id);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId)) return;
  const bp = await prisma.blueprint.findUnique({
    where: { id },
    include: { spaces: { orderBy: { name: 'asc' } } }
  });
  res.json(bp);
});

// PATCH /blueprints/:id — rename blueprint
app.patch('/blueprints/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const result = await getBlueprintAccount(id);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId, 'blueprints')) return;
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const updated = await prisma.blueprint.update({ where: { id }, data: { name } });
    res.json(updated);
  } catch (e) {
    res.status(400).json({ error: 'Could not update blueprint' });
  }
});

// DELETE /blueprints/:id — delete blueprint (and its courts via cascade)
app.delete('/blueprints/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const result = await getBlueprintAccount(id);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId, 'blueprints')) return;
  try {
    await prisma.blueprint.delete({ where: { id } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not delete blueprint' });
  }
});

// POST /blueprints/:id/image — upload image for a blueprint
app.post('/blueprints/:id/image', authMiddleware, upload.single('blueprint'), async (req, res) => {
  const id = Number(req.params.id);
  const result = await getBlueprintAccount(id);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId, 'blueprints')) return;
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  // Delete old image if present
  if (result.blueprint.imageUrl) {
    const oldFile = path.join(UPLOADS_DIR, path.basename(result.blueprint.imageUrl));
    if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
  }

  const imageUrl = `/uploads/${req.file.filename}`;
  const updated = await prisma.blueprint.update({ where: { id }, data: { imageUrl } });
  res.json(updated);
});

// ─── Courts ───────────────────────────────────────────────────────────────────

// GET /admin/courts?blueprintId=X  or  ?facilityId=X (returns courts for all blueprints in facility)
app.get('/admin/spaces', authMiddleware, async (req, res) => {
  const { blueprintId, facilityId } = req.query;
  const where = {};

  if (blueprintId) {
    where.blueprintId = Number(blueprintId);
    if (req.user.role !== 'SUPER_ADMIN') {
      const result = await getBlueprintAccount(Number(blueprintId));
      if (!result) return res.status(404).json({ error: 'Blueprint not found' });
      if (!await canAccessAccount(req, res, result.accountId)) return;
    }
  } else if (facilityId) {
    where.blueprint = { facilityId: Number(facilityId) };
    if (req.user.role !== 'SUPER_ADMIN') {
      const facility = await prisma.facility.findUnique({ where: { id: Number(facilityId) } });
      if (!facility) return res.status(404).json({ error: 'Facility not found' });
      if (!await canAccessAccount(req, res, facility.accountId)) return;
    }
  } else if (req.user.role !== 'SUPER_ADMIN') {
    const accountIds = await getUserAccountIds(req);
    where.blueprint = { facility: { accountId: { in: accountIds } } };
  }

  const spaces = await prisma.space.findMany({
    where,
    include: { blueprint: { include: { facility: { select: { id: true, name: true, accountId: true } } } } },
    orderBy: { name: 'asc' }
  });
  res.json(spaces);
});

app.post('/admin/spaces', authMiddleware, async (req, res) => {
  const { name, blueprintId } = req.body;
  if (!name || !blueprintId) return res.status(400).json({ error: 'name and blueprintId are required' });
  const result = await getBlueprintAccount(Number(blueprintId));
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId, 'spaces')) return;
  try {
    const space = await prisma.space.create({ data: { name, blueprintId: Number(blueprintId) } });
    res.json(space);
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'A space with that name already exists in this blueprint' });
    res.status(400).json({ error: 'Could not create court' });
  }
});

app.patch('/admin/spaces/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const space = await prisma.space.findUnique({
    where: { id },
    include: { blueprint: { include: { facility: true } } }
  });
  if (!space) return res.status(404).json({ error: 'Court not found' });
  if (!await canAccessAccount(req, res, space.blueprint.facility.accountId, 'spaces')) return;
  const { name, defaultPrice, purpose, occupancyLimit, rules } = req.body;
  const data = {};
  if (name !== undefined) data.name = name;
  if (purpose !== undefined) data.purpose = purpose === '' ? null : purpose;
  if (defaultPrice !== undefined) data.defaultPrice = defaultPrice === null ? null : Number(defaultPrice);
  if (occupancyLimit !== undefined) data.occupancyLimit = occupancyLimit === null ? null : Number(occupancyLimit);
  if (rules !== undefined) data.rules = rules === '' ? null : rules;
  try {
    const updated = await prisma.space.update({ where: { id }, data });
    res.json(updated);
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: 'A space with that name already exists in this blueprint' });
    res.status(400).json({ error: 'Could not update space' });
  }
});

app.delete('/admin/spaces/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const space = await prisma.space.findUnique({
    where: { id },
    include: { blueprint: { include: { facility: true } } }
  });
  if (!space) return res.status(404).json({ error: 'Court not found' });
  if (!await canAccessAccount(req, res, space.blueprint.facility.accountId, 'spaces')) return;
  try {
    await prisma.space.delete({ where: { id } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not delete court' });
  }
});

// Update court polygon mapping
app.patch('/admin/spaces/:id/mapping', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const { mapping } = req.body;
  if (!Array.isArray(mapping)) return res.status(400).json({ error: 'mapping must be an array of {x,y} points' });
  const space = await prisma.space.findUnique({
    where: { id },
    include: { blueprint: { include: { facility: true } } }
  });
  if (!space) return res.status(404).json({ error: 'Court not found' });
  if (!await canAccessAccount(req, res, space.blueprint.facility.accountId, 'spaces')) return;
  try {
    const updated = await prisma.space.update({
      where: { id },
      data: { mapping: JSON.stringify(mapping) }
    });
    res.json({ ...updated, mapping: JSON.parse(updated.mapping || 'null') });
  } catch (e) {
    res.status(400).json({ error: 'Could not update mapping' });
  }
});

// ─── Floor Plan ───────────────────────────────────────────────────────────────
// GET /blueprints/:id/floor-plan?date=YYYY-MM-DD&startHour=8&endHour=9
// Returns courts with polygon + availability status for the given time window.
app.get('/blueprints/:id/floor-plan', authMiddleware, async (req, res) => {
  const blueprintId = Number(req.params.id);
  const { date, startHour, endHour } = req.query;

  const result = await getBlueprintAccount(blueprintId);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId)) return;

  const bp = await prisma.blueprint.findUnique({
    where: { id: blueprintId },
    include: { spaces: true }
  });

  let windowStart, windowEnd;
  if (date && startHour !== undefined && endHour !== undefined) {
    windowStart = new Date(`${date}T${String(startHour).padStart(2,'0')}:00:00`);
    windowEnd   = new Date(`${date}T${String(endHour).padStart(2,'0')}:00:00`);
  }

  const spacesWithStatus = await Promise.all(bp.spaces.map(async sp => {
    const mapping = sp.mapping ? JSON.parse(sp.mapping) : null;

    if (!windowStart || !windowEnd) {
      return { id: sp.id, name: sp.name, blueprintId: sp.blueprintId, purpose: sp.purpose, mapping, status: 'unknown', availabilityId: null, defaultPrice: sp.defaultPrice, cost: null };
    }

    const avail = await prisma.availability.findFirst({
      where: { spaceId: sp.id, start: { lte: windowEnd }, end: { gte: windowStart } }
    });

    let status = 'unavailable';
    if (avail) status = avail.reservedById ? 'reserved' : 'available';

    const durationHours = (windowEnd - windowStart) / (1000 * 60 * 60);
    const cost = sp.defaultPrice != null ? Math.round(sp.defaultPrice * durationHours * 100) / 100 : null;

    return {
      id: sp.id, name: sp.name, blueprintId: sp.blueprintId, purpose: sp.purpose,
      mapping, status, availabilityId: avail ? avail.id : null,
      reservedByName: avail ? avail.reservedByName : null,
      reservedById: avail ? avail.reservedById : null,
      defaultPrice: sp.defaultPrice, cost
    };
  }));

  res.json({
    blueprint: { id: bp.id, name: bp.name, imageUrl: bp.imageUrl, facilityId: bp.facilityId },
    spaces: spacesWithStatus
  });
});

// ─── Auto-generate court grid mapping ────────────────────────────────────────
// POST /blueprints/:id/auto-map { rows, cols, margin }
app.post('/blueprints/:id/auto-map', authMiddleware, async (req, res) => {
  const blueprintId = Number(req.params.id);
  const { rows, cols, margin = 5 } = req.body;

  const result = await getBlueprintAccount(blueprintId);
  if (!result) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await canAccessAccount(req, res, result.accountId, 'spaces')) return;

  const bp = await prisma.blueprint.findUnique({
    where: { id: blueprintId },
    include: { spaces: true }
  });

  const n = bp.spaces.length;
  const r = rows || Math.ceil(Math.sqrt(n));
  const c = cols || Math.ceil(n / r);
  const m = Number(margin);
  const usableW = 100 - m * 2;
  const usableH = 100 - m * 2;
  const gapX = 2, gapY = 2;
  const cellW = (usableW - gapX * (c - 1)) / c;
  const cellH = (usableH - gapY * (r - 1)) / r;

  const mappings = [];
  let courtIdx = 0;
  await prisma.$transaction(async (tx) => {
    for (let row = 0; row < r && courtIdx < n; row++) {
      for (let col = 0; col < c && courtIdx < n; col++) {
        const x1 = m + col * (cellW + gapX);
        const y1 = m + row * (cellH + gapY);
        const x2 = x1 + cellW;
        const y2 = y1 + cellH;
        const polygon = [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }];
        const sp = bp.spaces[courtIdx];
        await tx.space.update({ where: { id: sp.id }, data: { mapping: JSON.stringify(polygon) } });
        mappings.push({ spaceId: sp.id, spaceName: sp.name, polygon });
        courtIdx++;
      }
    }
  });

  res.json({ mappings });
});

// ─── Availability ─────────────────────────────────────────────────────────────

app.post('/admin/availability', authMiddleware, async (req, res) => {
  const { spaceId, start, end, isPublic = true, recurrence } = req.body;
  if (!spaceId || !start || !end) return res.status(400).json({ error: 'spaceId, start and end are required' });
  const space = await prisma.space.findUnique({
    where: { id: Number(spaceId) },
    include: { blueprint: { include: { facility: true } } }
  });
  if (!space) return res.status(404).json({ error: 'Space not found' });
  if (!await canAccessAccount(req, res, space.blueprint.facility.accountId, 'availability')) return;

  const s = new Date(start), endDate = new Date(end);
  if (endDate <= s) return res.status(400).json({ error: 'End must be after start' });

  // Build list of slots (single or recurring)
  const slots = [];
  const maxDate = new Date(s);
  maxDate.setFullYear(maxDate.getFullYear() + 1); // hard cap at 1 year

  if (recurrence && recurrence.type && recurrence.until) {
    const until = new Date(recurrence.until);
    const cap = until < maxDate ? until : maxDate;
    const durationMs = endDate - s;
    let cur = new Date(s);
    while (cur <= cap) {
      slots.push({ start: new Date(cur), end: new Date(cur.getTime() + durationMs) });
      if (recurrence.type === 'daily') cur.setDate(cur.getDate() + 1);
      else if (recurrence.type === 'weekly') cur.setDate(cur.getDate() + 7);
      else break;
    }
  } else {
    slots.push({ start: s, end: endDate });
  }

  try {
    const created = [];
    const skipped = [];
    for (const slot of slots) {
      const overlap = await prisma.availability.findFirst({
        where: { spaceId: Number(spaceId), AND: [{ start: { lt: slot.end } }, { end: { gt: slot.start } }] }
      });
      if (overlap) { skipped.push(slot.start.toISOString()); continue; }
      const a = await prisma.availability.create({
        data: { spaceId: Number(spaceId), start: slot.start, end: slot.end, isPublic: !!isPublic }
      });
      created.push(a);
    }
    res.json({ created, skipped });
  } catch (err) {
    res.status(400).json({ error: 'Could not create availability' });
  }
});

app.get('/availability', authMiddleware, async (req, res) => {
  const { spaceId: qSpaceId, facilityId } = req.query;
  const where = {};

  if (qSpaceId) {
    where.spaceId = Number(qSpaceId);
    if (req.user.role !== 'SUPER_ADMIN') {
      const space = await prisma.space.findUnique({
        where: { id: Number(qSpaceId) },
        include: { blueprint: { include: { facility: true } } }
      });
      if (!space) return res.status(404).json({ error: 'Space not found' });
      if (!await canAccessAccount(req, res, space.blueprint.facility.accountId)) return;
    }
  } else if (facilityId) {
    where.space = { blueprint: { facilityId: Number(facilityId) } };
    if (req.user.role !== 'SUPER_ADMIN') {
      const facility = await prisma.facility.findUnique({ where: { id: Number(facilityId) } });
      if (!facility) return res.status(404).json({ error: 'Facility not found' });
      if (!await canAccessAccount(req, res, facility.accountId)) return;
    }
  } else {
    if (req.user.role !== 'SUPER_ADMIN') {
      const accountIds = await getUserAccountIds(req);
      where.space = { blueprint: { facility: { accountId: { in: accountIds } } } };
    }
  }

  const list = await prisma.availability.findMany({
    where,
    include: {
      space: { include: { blueprint: { select: { id: true, facilityId: true } } } },
      coach: { select: { id: true, name: true, email: true, role: true } },
      reservedBy: { select: { id: true, name: true, email: true, role: true } }
    }
  });

  const normalized = list.map(a => ({
    ...a,
    blueprintId: a.space.blueprint.id,
    facilityId: a.space.blueprint.facilityId,
    coach: a.reservedBy || a.coach
  }));
  res.json(normalized);
});

app.patch('/admin/availability/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const coachId = typeof req.body.coachId === 'number' ? req.body.coachId : (req.body.coachId === null ? null : undefined);
  let reservedByIdToSet = coachId;
  const avail = await prisma.availability.findUnique({
    where: { id },
    include: { space: { include: { blueprint: { include: { facility: true } } } } }
  });
  if (!avail) return res.status(404).json({ error: 'Availability not found' });
  if (!await canAccessAccount(req, res, avail.space.blueprint.facility.accountId, 'availability')) return;
  try {
    const data = {};
    if (typeof req.body.isPublic === 'boolean') data.isPublic = req.body.isPublic;
    if (reservedByIdToSet === undefined && typeof req.body.coachName === 'string') {
      const trimmedName = req.body.coachName.trim();
      const user = trimmedName ? await prisma.user.findFirst({ where: { name: trimmedName } }) : null;
      data.reservedByName = trimmedName || null;
      data.reservedById = user ? user.id : null;
    } else if (reservedByIdToSet === null) {
      data.reservedById = null; data.reservedByName = null;
    } else if (typeof reservedByIdToSet === 'number') {
      const u = await prisma.user.findUnique({ where: { id: reservedByIdToSet } });
      data.reservedById = reservedByIdToSet;
      data.reservedByName = u ? u.name : null;
    }
    if (Object.keys(data).length === 0) return res.json(avail);
    const updated = await prisma.availability.update({ where: { id }, data });
    res.json(updated);
  } catch (e) {
    res.status(400).json({ error: 'Could not update reservation assignment' });
  }
});

app.delete('/admin/availability/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const avail = await prisma.availability.findUnique({
    where: { id },
    include: { space: { include: { blueprint: { include: { facility: true } } } } }
  });
  if (!avail) return res.status(404).json({ error: 'Availability not found' });
  if (!await canAccessAccount(req, res, avail.space.blueprint.facility.accountId, 'availability')) return;
  try {
    await prisma.availability.delete({ where: { id } });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not delete availability' });
  }
});

app.post('/availability/:id/signup', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const userId = req.user.id;
  const userName = req.user.name;
  try {
    const avail = await prisma.availability.findUnique({
      where: { id },
      include: { space: { include: { blueprint: { include: { facility: true } } } } }
    });
    if (!avail) return res.status(404).json({ error: 'Availability not found' });
    if (!await canAccessAccount(req, res, avail.space.blueprint.facility.accountId)) return;
    const now = Date.now();
    const start = new Date(avail.start).getTime();
    if (req.user.role !== 'ADMIN' && req.user.role !== 'ACCOUNT_ADMIN' && req.user.role !== 'SUPER_ADMIN'
        && (start - now) < 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: 'Cannot sign up within 24 hours of start' });
    }
    const payment = await prisma.$transaction(async (tx) => {
      const claimed = await tx.availability.updateMany({
        where: { id, reservedById: null },
        data: { reservedById: userId, reservedByName: userName }
      });
      if (claimed.count === 0) throw new Error('Slot already reserved');
      return createPaymentInTx(tx, { availabilityId: id, userId, court: avail.space, avail });
    });
    res.json({ success: true, payment: { status: payment.status, amountCents: payment.amountCents } });
  } catch (err) {
    if (err.message === 'Slot already reserved') {
      return res.status(400).json({ error: 'Slot already reserved' });
    }
    res.status(400).json({ error: 'Could not reserve slot' });
  }
});

app.delete('/availability/:id/signup', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const userId = req.user.id;
  try {
    const avail = await prisma.availability.findUnique({
      where: { id },
      include: { space: { include: { blueprint: { include: { facility: true } } } } }
    });
    if (!avail) return res.status(404).json({ error: 'Availability not found' });
    if (!await canAccessAccount(req, res, avail.space.blueprint.facility.accountId)) return;
    if (!avail.reservedById) return res.status(400).json({ error: 'Slot is not currently reserved' });
    const isAdmin = ['ADMIN','ACCOUNT_ADMIN','SUPER_ADMIN'].includes(req.user.role);
    if (!isAdmin && avail.reservedById !== userId) return res.status(403).json({ error: 'You did not reserve this slot' });
    const now = Date.now();
    const start = new Date(avail.start).getTime();
    if (!isAdmin && (start - now) < 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: 'Cannot cancel within 24 hours of start' });
    }
    await prisma.$transaction(async (tx) => {
      await tx.availability.update({ where: { id }, data: { reservedById: null, reservedByName: null } });
      await tx.payment.updateMany({ where: { availabilityId: id }, data: { status: 'refunded' } });
    });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Could not cancel reservation' });
  }
});

// ─── Payment status ───────────────────────────────────────────────────────────
app.get('/payments/availability/:id', authMiddleware, async (req, res) => {
  const availabilityId = Number(req.params.id);

  // Resolve account ownership via availability → court → blueprint → facility
  const avail = await prisma.availability.findUnique({
    where: { id: availabilityId },
    include: { space: { include: { blueprint: { include: { facility: { select: { accountId: true } } } } } } }
  });
  if (!avail) return res.status(404).json({ error: 'Availability not found' });

  // Must belong to the same account
  if (!await canAccessAccount(req, res, avail.space.blueprint.facility.accountId)) return;

  // Non-admins may only view their own payment
  const isAdmin = ['ADMIN', 'ACCOUNT_ADMIN', 'SUPER_ADMIN'].includes(req.user.role);
  if (!isAdmin && avail.reservedById !== req.user.id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const payment = await prisma.payment.findUnique({
    where: { availabilityId },
    select: { id: true, amountCents: true, currency: true, status: true, createdAt: true }
  });
  if (!payment) return res.status(404).json({ error: 'No payment record found' });
  res.json(payment);
});

// ─── Reservations ─────────────────────────────────────────────────────────────

app.post('/reservations', authMiddleware, async (req, res) => {
  const { spaceId, start, end } = req.body;
  if(!spaceId || !start || !end) return res.status(400).json({ error: 'spaceId, start and end are required' });
  const space = await prisma.space.findUnique({
    where: { id: Number(spaceId) },
    include: { blueprint: { include: { facility: true } } }
  });
  if (!space) return res.status(404).json({ error: 'Space not found' });
  if (!await canAccessAccount(req, res, space.blueprint.facility.accountId)) return;
  const s = new Date(start), endDate = new Date(end);
  if(endDate <= s) return res.status(400).json({ error: 'End must be after start' });
  try{
    const result = await prisma.$transaction(async (tx) => {
      const avail = await tx.availability.findFirst({
        where: { spaceId: Number(spaceId), start: { lte: s }, end: { gte: endDate } }
      });
      if(!avail) throw new Error('Requested time is not available');
      const overlap = await tx.reservation.findFirst({
        where: { spaceId: Number(spaceId), AND: [{ start: { lt: endDate } }, { end: { gt: s } }] }
      });
      if(overlap) throw new Error('Time overlaps existing reservation');
      return tx.reservation.create({ data: { userId: req.user.id, spaceId: Number(spaceId), start: s, end: endDate } });
    });
    res.json(result);
  } catch(err){
    res.status(400).json({ error: err.message || 'Could not create reservation' });
  }
});

app.get('/reservations', authMiddleware, async (req, res) => {
  const list = await prisma.reservation.findMany({
    where: { userId: req.user.id },
    include: { space: { include: { blueprint: { include: { facility: true } } } } },
    orderBy: { start: 'asc' }
  });
  res.json(list.map(r => ({
    id: r.id,
    spaceId: r.spaceId,
    spaceName: r.space.name,
    purpose: r.space.purpose,
    defaultPrice: r.space.defaultPrice,
    facilityName: r.space.blueprint.facility.name,
    facilityAddress: r.space.blueprint.facility.address,
    refundWindowHours: r.space.blueprint.facility.refundWindowHours ?? 24,
    start: r.start,
    end: r.end,
    createdAt: r.createdAt
  })));
});

app.delete('/reservations/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  const reservation = await prisma.reservation.findUnique({
    where: { id },
    include: { space: { include: { blueprint: { include: { facility: true } } } } }
  });
  if (!reservation) return res.status(404).json({ error: 'Not found' });
  const isAdmin = ['ADMIN','ACCOUNT_ADMIN','SUPER_ADMIN'].includes(req.user.role);
  if (reservation.userId !== req.user.id && !isAdmin) return res.status(403).json({ error: 'Not allowed' });
  const now = new Date();
  const hoursUntilStart = (new Date(reservation.start) - now) / (1000 * 60 * 60);
  const windowHours = reservation.space?.blueprint?.facility?.refundWindowHours ?? 24;
  const refundEligible = hoursUntilStart >= windowHours;
  if (!isAdmin && hoursUntilStart < 0) return res.status(400).json({ error: 'Cannot cancel a booking that has already started' });
  await prisma.reservation.delete({ where: { id } });
  await audit(req, { action: 'CANCEL_RESERVATION', category: 'transaction', targetId: String(id), targetType: 'reservation' });
  res.json({ success: true, refundEligible, windowHours });
});

// ─── Self-service: create a Listing Account ───────────────────────────────────
app.get('/accounts/check-slug', authMiddleware, async (req, res) => {
  const { slug } = req.query;
  if (!slug) return res.status(400).json({ error: 'slug is required' });
  const clean = String(slug).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const existing = await prisma.account.findUnique({ where: { slug: clean } });
  res.json({ available: !existing, slug: clean });
});

app.post('/accounts', authMiddleware, async (req, res) => {
  const { name, slug } = req.body;
  if (!name || !slug) return res.status(400).json({ error: 'name and slug are required' });
  const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!cleanSlug) return res.status(400).json({ error: 'Invalid slug' });

  // One listing account per user unless SUPER_ADMIN
  if (req.user.role !== 'SUPER_ADMIN') {
    const existing = await prisma.userAccount.findFirst({ where: { userId: req.user.id } });
    if (existing) return res.status(400).json({ error: 'You already have a listing account. Contact support to manage multiple accounts.' });
  }

  try {
    const account = await prisma.$transaction(async (tx) => {
      const acc = await tx.account.create({ data: { name, slug: cleanSlug } });
      await tx.userAccount.create({ data: { userId: req.user.id, accountId: acc.id, role: 'ACCOUNT_ADMIN' } });
      await tx.user.update({ where: { id: req.user.id }, data: { accountId: acc.id, role: 'ACCOUNT_ADMIN' } });
      return acc;
    });
    res.json({ id: account.id, name: account.name, slug: account.slug });
  } catch (e) {
    if (e.code === 'P2002') return res.status(400).json({ error: `The slug "${cleanSlug}" is already taken.` });
    res.status(400).json({ error: 'Could not create account' });
  }
});

// ─── Account info ──────────────────────────────────────────────────────────────
app.get('/accounts/:id', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const account = await prisma.account.findUnique({ where: { id } });
  if (!account) return res.status(404).json({ error: 'Not found' });
  res.json({ id: account.id, name: account.name, slug: account.slug });
});

// ─── Public endpoints (no auth — for embeddable widget) ───────────────────────

app.get('/public/accounts/:slug', async (req, res) => {
  const account = await prisma.account.findUnique({ where: { slug: req.params.slug } });
  if (!account) return res.status(404).json({ error: 'Not found' });
  if (!await checkEmbedOrigin(req, res, account.id)) return;
  res.json({ id: account.id, name: account.name, slug: account.slug });
});

app.get('/public/accounts/:slug/facilities', async (req, res) => {
  const account = await prisma.account.findUnique({ where: { slug: req.params.slug } });
  if (!account) return res.status(404).json({ error: 'Not found' });
  if (!await checkEmbedOrigin(req, res, account.id)) return;
  const facilities = await prisma.facility.findMany({
    where: { accountId: account.id },
    select: { id: true, name: true }
  });
  res.json(facilities);
});

app.get('/public/facilities/:id/availability', async (req, res) => {
  const facilityId = Number(req.params.id);
  const facility = await prisma.facility.findUnique({ where: { id: facilityId }, select: { accountId: true } });
  if (!facility) return res.status(404).json({ error: 'Not found' });
  if (!await checkEmbedOrigin(req, res, facility.accountId)) return;
  const now = new Date();
  const avails = await prisma.availability.findMany({
    where: { space: { blueprint: { facilityId } }, end: { gte: now }, isPublic: true },
    include: { space: { include: { blueprint: { select: { id: true } } } } },
    orderBy: { start: 'asc' }
  });
  res.json(avails.map(a => ({
    id: a.id, spaceId: a.spaceId, blueprintId: a.space.blueprint.id,
    start: a.start, end: a.end, isPublic: a.isPublic, isReserved: !!(a.reservedById || a.reservedByName)
  })));
});

// GET /public/blueprints/:id/floor-plan?date=YYYY-MM-DD&startHour=8&endHour=9
app.get('/public/blueprints/:id/floor-plan', async (req, res) => {
  const blueprintId = Number(req.params.id);
  const { date, startHour, endHour } = req.query;

  const bp = await prisma.blueprint.findUnique({
    where: { id: blueprintId },
    include: { spaces: true, facility: { select: { accountId: true } } }
  });
  if (!bp) return res.status(404).json({ error: 'Blueprint not found' });
  if (!await checkEmbedOrigin(req, res, bp.facility.accountId)) return;

  let windowStart, windowEnd;
  if (date && startHour !== undefined && endHour !== undefined) {
    windowStart = new Date(`${date}T${String(startHour).padStart(2,'0')}:00:00`);
    windowEnd   = new Date(`${date}T${String(endHour).padStart(2,'0')}:00:00`);
  }

  const spacesWithStatus = await Promise.all(bp.spaces.map(async sp => {
    const mapping = sp.mapping ? JSON.parse(sp.mapping) : null;
    if (!windowStart || !windowEnd) {
      return { id: sp.id, name: sp.name, mapping, status: 'unknown', availabilityId: null, defaultPrice: sp.defaultPrice, cost: null };
    }
    const durationHours = (windowEnd - windowStart) / (1000 * 60 * 60);
    const cost = sp.defaultPrice != null ? Math.round(sp.defaultPrice * durationHours * 100) / 100 : null;
    const avail = await prisma.availability.findFirst({
      where: { spaceId: sp.id, start: { lte: windowEnd }, end: { gte: windowStart }, isPublic: true }
    });
    const status = avail ? (avail.reservedById ? 'reserved' : 'available') : 'unavailable';
    return { id: sp.id, name: sp.name, mapping, status, availabilityId: avail ? avail.id : null, defaultPrice: sp.defaultPrice, cost };
  }));

  res.json({
    blueprint: { id: bp.id, name: bp.name, imageUrl: bp.imageUrl, facilityId: bp.facilityId },
    spaces: spacesWithStatus
  });
});

// ─── Public Search ────────────────────────────────────────────────────────────
// GET /public/search?activity=&date=&accountId=
app.get('/public/search', async (req, res) => {
  const { activity, date, accountId } = req.query;
  const now = new Date();
  const where = {
    end: { gte: now },
    isPublic: true,
    reservedById: null,
    reservedByName: null
  };
  if (accountId) where.space = { blueprint: { facility: { accountId: Number(accountId) } } };
  if (date) {
    const d = new Date(date);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0);
    const dayEnd   = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59);
    where.start = { gte: dayStart, lte: dayEnd };
  }
  const avails = await prisma.availability.findMany({
    where,
    include: {
      space: {
        include: {
          blueprint: {
            include: {
              facility: {
                select: { id: true, name: true, address: true, phone: true, email: true, rules: true, refundWindowHours: true, accountId: true, account: { select: { slug: true, name: true, isActive: true } } }
              }
            }
          }
        }
      }
    },
    orderBy: { start: 'asc' },
    take: 100
  });

  const PLATFORM_FEE_PCT = 0.05; // 5% OpnTurf convenience fee

  const results = avails
    .filter(a => a.space.blueprint.facility.account.isActive !== false)
    .filter(a => !activity || (a.space.purpose && a.space.purpose.toLowerCase().includes(activity.toLowerCase())) || a.space.name.toLowerCase().includes(activity.toLowerCase()))
    .map(a => {
      const hours = (new Date(a.end) - new Date(a.start)) / 3_600_000;
      const listingPrice = a.space.defaultPrice ? a.space.defaultPrice * hours : null;
      const platformFee = listingPrice ? Math.round(listingPrice * PLATFORM_FEE_PCT * 100) / 100 : null;
      return {
        availabilityId: a.id,
        spaceId: a.space.id,
        spaceName: a.space.name,
        purpose: a.space.purpose,
        occupancyLimit: a.space.occupancyLimit,
        spaceRules: a.space.rules,
        defaultPrice: a.space.defaultPrice,
        listingPrice,
        platformFee,
        blueprintId: a.space.blueprint.id,
        blueprintName: a.space.blueprint.name,
        facilityId: a.space.blueprint.facility.id,
        facilityName: a.space.blueprint.facility.name,
        facilityAddress: a.space.blueprint.facility.address,
        facilityPhone: a.space.blueprint.facility.phone,
        facilityEmail: a.space.blueprint.facility.email,
        facilityRules: a.space.blueprint.facility.rules,
        refundWindowHours: a.space.blueprint.facility.refundWindowHours ?? 24,
        accountSlug: a.space.blueprint.facility.account.slug,
        accountName: a.space.blueprint.facility.account.name,
        start: a.start,
        end: a.end
      };
    });

  res.json(results);
});

// GET /public/slot/:id — single slot detail for booking page
app.get('/public/slot/:id', async (req, res) => {
  const id = Number(req.params.id);
  const a = await prisma.availability.findUnique({
    where: { id },
    include: {
      space: {
        include: {
          blueprint: {
            include: {
              facility: {
                select: { id: true, name: true, address: true, phone: true, email: true, rules: true, refundWindowHours: true, account: { select: { slug: true, name: true, isActive: true } } }
              }
            }
          }
        }
      }
    }
  });
  if (!a) return res.status(404).json({ error: 'Slot not found' });
  if (!a.isPublic) return res.status(400).json({ error: 'This slot is not publicly bookable' });
  if (a.reservedById || a.reservedByName || a.guestEmail) return res.status(409).json({ error: 'This slot is already booked' });
  if (a.space.blueprint.facility.account.isActive === false) return res.status(410).json({ error: 'This listing is no longer active' });
  const PLATFORM_FEE_PCT = 0.05;
  const hours = (new Date(a.end) - new Date(a.start)) / 3_600_000;
  const listingPrice = a.space.defaultPrice ? a.space.defaultPrice * hours : null;
  const platformFee = listingPrice ? Math.round(listingPrice * PLATFORM_FEE_PCT * 100) / 100 : null;
  res.json({
    availabilityId: a.id,
    spaceId: a.space.id,
    spaceName: a.space.name,
    purpose: a.space.purpose,
    occupancyLimit: a.space.occupancyLimit,
    spaceRules: a.space.rules,
    defaultPrice: a.space.defaultPrice,
    listingPrice,
    platformFee,
    blueprintId: a.space.blueprint.id,
    facilityId: a.space.blueprint.facility.id,
    facilityName: a.space.blueprint.facility.name,
    facilityAddress: a.space.blueprint.facility.address,
    facilityPhone: a.space.blueprint.facility.phone,
    facilityEmail: a.space.blueprint.facility.email,
    facilityRules: a.space.blueprint.facility.rules,
    refundWindowHours: a.space.blueprint.facility.refundWindowHours ?? 24,
    accountSlug: a.space.blueprint.facility.account.slug,
    start: a.start,
    end: a.end
  });
});

// ─── Guest Booking ────────────────────────────────────────────────────────────
const crypto = require('crypto');

const PLATFORM_FEE_PCT = 0.05; // 5% OpnTurf convenience fee

// POST /public/create-payment-intent — create Stripe PaymentIntent before checkout
app.post('/public/create-payment-intent', async (req, res) => {
  const { availabilityId, guestName, guestEmail } = req.body;
  if (!availabilityId || !guestName || !guestEmail) {
    return res.status(400).json({ error: 'availabilityId, guestName, and guestEmail are required' });
  }

  const avail = await prisma.availability.findUnique({
    where: { id: Number(availabilityId) },
    include: {
      space: {
        include: {
          blueprint: {
            include: {
              facility: {
                include: { account: { select: { stripeAccountId: true, stripeVerifiedOverride: true, isActive: true } } }
              }
            }
          }
        }
      }
    }
  });

  if (!avail) return res.status(404).json({ error: 'Slot not found' });
  if (!avail.isPublic) return res.status(400).json({ error: 'This slot is not publicly bookable' });
  if (avail.reservedById || avail.reservedByName || avail.guestEmail) {
    return res.status(409).json({ error: 'This slot is already booked' });
  }
  if (avail.space.blueprint.facility.account.isActive === false) {
    return res.status(410).json({ error: 'This listing is no longer active' });
  }

  const hours = (new Date(avail.end) - new Date(avail.start)) / 3_600_000;
  const listingPriceCents = avail.space.defaultPrice ? Math.round(avail.space.defaultPrice * hours * 100) : 0;

  // Free slot — no PaymentIntent needed
  if (listingPriceCents === 0 || PAYMENT_MODE === 'bypass') {
    return res.json({ requiresPayment: false });
  }

  const platformFeeCents = Math.round(listingPriceCents * PLATFORM_FEE_PCT);
  const totalCents = listingPriceCents + platformFeeCents;

  const stripe = require('stripe')(STRIPE_KEY);
  const account = avail.space.blueprint.facility.account;

  const intentParams = {
    amount: totalCents,
    currency: 'usd',
    automatic_payment_methods: { enabled: true },
    metadata: {
      availabilityId: String(availabilityId),
      guestName,
      guestEmail,
      facilityName: avail.space.blueprint.facility.name,
      spaceName: avail.space.name
    }
  };

  // Use destination charge if the listing account has a verified Stripe account
  const stripeAccountId = account.stripeAccountId;
  const canRoute = stripeAccountId && (account.stripeVerifiedOverride || true);
  if (canRoute) {
    intentParams.transfer_data = { destination: stripeAccountId };
    intentParams.application_fee_amount = platformFeeCents;
  }

  try {
    const intent = await stripe.paymentIntents.create(intentParams);
    res.json({
      requiresPayment: true,
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      totalCents,
      listingPriceCents,
      platformFeeCents
    });
  } catch (err) {
    console.error('PaymentIntent creation error:', err);
    res.status(500).json({ error: err.message || 'Payment setup failed' });
  }
});

app.post('/public/book', async (req, res) => {
  const { availabilityId, guestName, guestEmail, paymentIntentId } = req.body;
  if (!availabilityId || !guestName || !guestEmail) {
    return res.status(400).json({ error: 'availabilityId, guestName, and guestEmail are required' });
  }

  const avail = await prisma.availability.findUnique({
    where: { id: Number(availabilityId) },
    include: { space: { include: { blueprint: { include: { facility: true } } } } }
  });
  if (!avail) return res.status(404).json({ error: 'Slot not found' });
  if (!avail.isPublic) return res.status(400).json({ error: 'This slot is not publicly bookable' });
  if (avail.reservedById || avail.reservedByName || avail.guestEmail) {
    return res.status(409).json({ error: 'This slot is already booked' });
  }

  // Verify payment if this is a paid slot
  const hours = (new Date(avail.end) - new Date(avail.start)) / 3_600_000;
  const listingPriceCents = avail.space.defaultPrice ? Math.round(avail.space.defaultPrice * hours * 100) : 0;
  const isPaid = listingPriceCents > 0 && PAYMENT_MODE !== 'bypass';

  if (isPaid) {
    if (!paymentIntentId) return res.status(400).json({ error: 'paymentIntentId is required for paid slots' });
    try {
      const stripe = require('stripe')(STRIPE_KEY);
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      if (intent.status !== 'succeeded') {
        return res.status(402).json({ error: `Payment not completed (status: ${intent.status})` });
      }
      if (intent.metadata?.availabilityId !== String(availabilityId)) {
        return res.status(400).json({ error: 'Payment intent does not match this slot' });
      }
    } catch (err) {
      return res.status(500).json({ error: 'Could not verify payment' });
    }
  }

  const token = crypto.randomBytes(32).toString('hex');
  const APP_URL = process.env.APP_URL || 'http://localhost:4200';
  await prisma.availability.update({
    where: { id: Number(availabilityId) },
    data: { guestName, guestEmail, guestToken: token, reservedByName: guestName }
  });

  const facility = avail.space.blueprint.facility;
  const cost = avail.space.defaultPrice != null ? avail.space.defaultPrice * hours : null;
  sendGuestBookingConfirmation(guestEmail, {
    guestName, spaceName: avail.space.name, facilityName: facility.name,
    facilityAddress: facility.address, start: avail.start, end: avail.end,
    manageUrl: `${APP_URL}/booking?token=${token}`, cost, availabilityId: avail.id
  }).catch(() => {});

  res.json({ success: true, message: 'Booking confirmed! Check your email for details.' });
});

// GET /public/booking?token=xxx  — manage a guest booking
app.get('/public/booking', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'token required' });
  const avail = await prisma.availability.findFirst({
    where: { guestToken: String(token) },
    include: { space: { include: { blueprint: { include: { facility: true } } } } }
  });
  if (!avail) return res.status(404).json({ error: 'Booking not found' });
  res.json({
    id: avail.id,
    start: avail.start,
    end: avail.end,
    guestName: avail.guestName,
    guestEmail: avail.guestEmail,
    spaceName: avail.space.name,
    facilityName: avail.space.blueprint.facility.name,
    facilityAddress: avail.space.blueprint.facility.address,
    cancelled: !(avail.reservedByName)
  });
});

// DELETE /public/booking?token=xxx  — guest cancel
app.delete('/public/booking', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'token required' });
  const avail = await prisma.availability.findFirst({ where: { guestToken: String(token) } });
  if (!avail) return res.status(404).json({ error: 'Booking not found' });
  if (!avail.guestEmail) return res.status(400).json({ error: 'Not a guest booking' });
  const now = new Date();
  const hoursUntil = (new Date(avail.start) - now) / (1000 * 60 * 60);
  if (hoursUntil < 24) return res.status(400).json({ error: 'Cannot cancel less than 24 hours before the slot' });
  await prisma.availability.update({
    where: { id: avail.id },
    data: { reservedByName: null, guestName: null, guestEmail: null, guestToken: null }
  });
  res.json({ success: true, message: 'Booking cancelled.' });
});

// ─── Embed settings ────────────────────────────────────────────────────────────

app.get('/accounts/:id/embed-settings', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const account = await prisma.account.findUnique({ where: { id }, select: { allowedDomains: true } });
  if (!account) return res.status(404).json({ error: 'Not found' });
  const domains = account.allowedDomains ? JSON.parse(account.allowedDomains) : [];
  res.json({ allowedDomains: domains });
});

app.patch('/accounts/:id/embed-settings', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  if (!['SUPER_ADMIN', 'ACCOUNT_ADMIN'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only account admins can change embed settings' });
  }
  const { allowedDomains } = req.body;
  if (!Array.isArray(allowedDomains)) {
    return res.status(400).json({ error: 'allowedDomains must be an array' });
  }
  const sanitized = allowedDomains
    .map(d => String(d).trim().toLowerCase().replace(/\/$/, ''))
    .filter(d => d && /^https?:\/\/[^\s]+$/.test(d));
  await prisma.account.update({ where: { id }, data: { allowedDomains: JSON.stringify(sanitized) } });
  res.json({ allowedDomains: sanitized });
});

// ─── Pricing ──────────────────────────────────────────────────────────────────

app.get('/accounts/:id/pricing', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  const facilities = await prisma.facility.findMany({
    where: { accountId: id },
    include: {
      blueprints: {
        include: { spaces: { select: { id: true, name: true, defaultPrice: true } } }
      }
    }
  });
  const result = [];
  for (const f of facilities) {
    for (const bp of f.blueprints) {
      for (const c of bp.spaces) {
        result.push({
          spaceId: c.id, spaceName: c.name,
          blueprintId: bp.id, blueprintName: bp.name,
          facilityId: f.id, facilityName: f.name,
          defaultPrice: c.defaultPrice
        });
      }
    }
  }
  res.json(result);
});

app.patch('/accounts/:id/pricing', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, id)) return;
  if (!['SUPER_ADMIN', 'ACCOUNT_ADMIN'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only account admins can change pricing' });
  }
  const { prices } = req.body;
  if (!Array.isArray(prices)) return res.status(400).json({ error: 'prices must be an array' });
  await prisma.$transaction(async (tx) => {
    for (const entry of prices) {
      const spId = Number(entry.spaceId);
      if (!spId) continue;
      const price = entry.defaultPrice === null || entry.defaultPrice === '' ? null : Number(entry.defaultPrice);
      if (price !== null && isNaN(price)) continue;
      const space = await tx.space.findFirst({
        where: { id: spId, blueprint: { facility: { accountId: id } } }
      });
      if (!space) continue;
      await tx.space.update({ where: { id: spId }, data: { defaultPrice: price } });
    }
  });
  // Return updated pricing
  const facilities = await prisma.facility.findMany({
    where: { accountId: id },
    include: { blueprints: { include: { spaces: { select: { id: true, name: true, defaultPrice: true } } } } }
  });
  const result = [];
  for (const f of facilities) {
    for (const bp of f.blueprints) {
      for (const c of bp.spaces) {
        result.push({
          spaceId: c.id, spaceName: c.name,
          blueprintId: bp.id, blueprintName: bp.name,
          facilityId: f.id, facilityName: f.name,
          defaultPrice: c.defaultPrice
        });
      }
    }
  }
  res.json(result);
});

// ─── Account Invites (Flow 7.1) ───────────────────────────────────────────────

const { sendInviteEmail } = require('./lib/email');

// POST /admin/accounts/:id/invites — send an invite
app.post('/admin/accounts/:id/invites', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.id);
  if (!await canAccessAccount(req, res, accountId)) return;
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const { email, role = 'MEMBER', permFacility = false, permBlueprints = true, permSpaces = true, permAvailability = true } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  // Check if user already a member
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    const mem = await prisma.userAccount.findUnique({ where: { userId_accountId: { userId: existing.id, accountId } } });
    if (mem) return res.status(409).json({ error: 'This user is already a member of this account' });
  }

  const token = require('crypto').randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
  const invite = await prisma.accountInvite.create({
    data: { accountId, email, role, permFacility, permBlueprints, permSpaces, permAvailability, token, expiresAt }
  });

  const APP_URL = process.env.APP_URL || 'http://localhost:4200';
  await sendInviteEmail(email, { accountName: account.name, inviteUrl: `${APP_URL}/accept-invite?token=${token}`, role }).catch(() => {});
  await audit(req, { action: 'INVITE_USER', category: 'permissions', targetType: 'invite', accountId, metadata: { email, role } });
  res.json({ success: true, inviteId: invite.id, expiresAt });
});

// GET /admin/accounts/:id/invites — list pending invites
app.get('/admin/accounts/:id/invites', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.id);
  if (!await canAccessAccount(req, res, accountId)) return;
  const invites = await prisma.accountInvite.findMany({
    where: { accountId, usedAt: null, expiresAt: { gte: new Date() } },
    select: { id: true, email: true, role: true, expiresAt: true, createdAt: true }
  });
  res.json(invites);
});

// DELETE /admin/accounts/:accountId/invites/:id — revoke an invite
app.delete('/admin/accounts/:accountId/invites/:id', authMiddleware, async (req, res) => {
  const accountId = Number(req.params.accountId);
  const id = Number(req.params.id);
  if (!await canAccessAccount(req, res, accountId)) return;
  await prisma.accountInvite.deleteMany({ where: { id, accountId } });
  res.json({ success: true });
});

// GET /invites/accept?token= — get invite details (unauthenticated)
app.get('/invites/accept', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'token required' });
  const invite = await prisma.accountInvite.findFirst({
    where: { token: String(token), usedAt: null, expiresAt: { gte: new Date() } },
    include: { account: { select: { name: true, slug: true } } }
  });
  if (!invite) return res.status(404).json({ error: 'Invalid or expired invite link' });
  res.json({ email: invite.email, accountName: invite.account.name, role: invite.role });
});

// POST /invites/accept — accept an invite (must be logged in)
app.post('/invites/accept', authMiddleware, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token required' });
  const invite = await prisma.accountInvite.findFirst({
    where: { token: String(token), usedAt: null, expiresAt: { gte: new Date() } }
  });
  if (!invite) return res.status(404).json({ error: 'Invalid or expired invite link' });
  if (req.user.email.toLowerCase() !== invite.email.toLowerCase()) {
    return res.status(403).json({ error: `This invite was sent to ${invite.email}. Please log in with that email.` });
  }
  await prisma.$transaction(async (tx) => {
    await tx.userAccount.upsert({
      where: { userId_accountId: { userId: req.user.id, accountId: invite.accountId } },
      update: { role: invite.role, permFacility: invite.permFacility, permBlueprints: invite.permBlueprints, permSpaces: invite.permSpaces, permAvailability: invite.permAvailability },
      create: { userId: req.user.id, accountId: invite.accountId, role: invite.role, permFacility: invite.permFacility, permBlueprints: invite.permBlueprints, permSpaces: invite.permSpaces, permAvailability: invite.permAvailability }
    });
    await tx.accountInvite.update({ where: { id: invite.id }, data: { usedAt: new Date() } });
  });
  await audit(req, { action: 'ACCEPT_INVITE', category: 'permissions', targetType: 'invite', accountId: invite.accountId });
  res.json({ success: true, accountId: invite.accountId });
});

// ─── Audit Log (Flow 10.3) ────────────────────────────────────────────────────

// GET /superadmin/audit — query audit log (super admin only)
app.get('/superadmin/audit', authMiddleware, superAdminOnly, async (req, res) => {
  const { userId, accountId, category, action, from, to, page = 1, limit = 50 } = req.query;
  const where = {};
  if (userId)    where.actorId = Number(userId);
  if (accountId) where.accountId = Number(accountId);
  if (category)  where.category = String(category);
  if (action)    where.action = { contains: String(action).toUpperCase() };
  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt.gte = new Date(from);
    if (to)   where.createdAt.lte = new Date(to);
  }
  const take = Math.min(Number(limit), 200);
  const skip = (Number(page) - 1) * take;
  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip })
  ]);
  res.json({ total, page: Number(page), limit: take, rows });
});

// GET /superadmin/audit/export — CSV export
app.get('/superadmin/audit/export', authMiddleware, superAdminOnly, async (req, res) => {
  const { userId, accountId, category, action, from, to } = req.query;
  const where = {};
  if (userId)    where.actorId = Number(userId);
  if (accountId) where.accountId = Number(accountId);
  if (category)  where.category = String(category);
  if (action)    where.action = { contains: String(action).toUpperCase() };
  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt.gte = new Date(from);
    if (to)   where.createdAt.lte = new Date(to);
  }
  const rows = await prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: 10000 });
  const headers = ['id','createdAt','actorId','actorEmail','effectiveActorId','effectiveActorEmail','accountId','facilityId','action','category','targetId','targetType','metadata','ipAddress'];
  const csv = [
    headers.join(','),
    ...rows.map(r => headers.map(h => JSON.stringify(r[h] ?? '')).join(','))
  ].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="audit-log.csv"');
  res.send(csv);
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Server running on ${PORT}`));
