require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const path       = require('path');
const http       = require('http');
const { Server } = require('socket.io');
const jwt        = require('jsonwebtoken');
const helmet       = require('helmet');
const rateLimit    = require('express-rate-limit');
const cookieParser = require('cookie-parser');

// Initialize Supabase client (loaded once, reused everywhere)
require('./lib/supabase');

const app        = express();
app.set('trust proxy', 1);
const httpServer = http.createServer(app);
const io         = new Server(httpServer, { cors: { origin: ['https://goallordcreativity.com', 'https://www.goallordcreativity.com', 'http://localhost:3000'] } });

// ─── Share io with routes ──────────────────────────────────────
app.set('io', io);

// ─── CANONICAL HOST REDIRECT ─────────────────────────────────
// Force every request onto https://goallordcreativity.com so the raw
// *.herokuapp.com URL (which Chrome Safe Browsing has flagged) never
// serves HTML. Sends a 301 so search engines de-list the Heroku URL.
app.use((req, res, next) => {
    const host = req.headers.host || '';
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const isHeroku = host.endsWith('.herokuapp.com');
    const isInsecure = proto !== 'https' && process.env.NODE_ENV === 'production';
    if (isHeroku || isInsecure) {
        return res.redirect(301, 'https://goallordcreativity.com' + req.originalUrl);
    }
    next();
});

// ─── MIDDLEWARE ───────────────────────────────────────────────
app.use(cors({
    origin: ['https://goallordcreativity.com', 'https://www.goallordcreativity.com', 'http://localhost:3000'],
    credentials: true
}));
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:", "https://js.paystack.co", "https://unpkg.com", "https://prod.spline.design", "https://cdn.jsdelivr.net", "https://www.googletagmanager.com", "https://*.clarity.ms"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            imgSrc: ["'self'", "data:", "https:", "blob:"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
            connectSrc: ["'self'", "blob:", "data:", "https://api.anthropic.com", "https://prod.spline.design", "https://unpkg.com", "https://viewer.spline.design", "https://api.paystack.co", "https://standard.paystack.co", "https://js.paystack.co", "https://cdn.jsdelivr.net", "https://*.google-analytics.com", "https://*.google.com", "https://www.googletagmanager.com", "https://*.clarity.ms", "https://c.bing.com", "wss:", "ws:"],
            frameSrc: ["'self'", "https://js.paystack.co", "https://checkout.paystack.com", "https://standard.paystack.co", "https://prod.spline.design", "https://viewer.spline.design"],
            mediaSrc: ["'self'", "blob:", "data:"],
            workerSrc: ["'self'", "blob:"],
            childSrc: ["'self'", "blob:"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            frameAncestors: ["'self'"],
            scriptSrcAttr: ["'unsafe-inline'"],
            upgradeInsecureRequests: null
        }
    },
    crossOriginEmbedderPolicy: false,
    permissionsPolicy: {
        features: {
            camera: ["'none'"],
            microphone: ["'none'"],
            geolocation: ["'none'"],
            payment: ["'self'"]
        }
    }
}));
app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
    next();
});

// ─── WEBHOOKS (must run BEFORE express.json so the raw body is preserved
//     for HMAC signature verification). The webhooks router uses express.raw
//     to read the body and parses JSON itself. ────────────────────────────
app.use(
  '/api/webhooks',
  express.raw({ type: '*/*', limit: '256kb' }),
  require('./routes/webhooks')
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── TRANSFORM snake_case → camelCase for frontend compatibility ──
const { camelKeys } = require('./lib/utils');
const config = require('./lib/config');
app.use('/api/', (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (data) => originalJson(camelKeys(data));
    next();
});

app.use(cookieParser());

// ─── CSRF double-submit cookie ───────────────────────────────
// Sets a random token cookie; public POST endpoints check that the
// X-CSRF-Token header matches. GET requests and webhook routes are exempt.
const csrfCrypto = require('crypto');
app.use((req, res, next) => {
  if (!req.cookies || !req.cookies._csrf) {
    const token = csrfCrypto.randomBytes(24).toString('hex');
    res.cookie('_csrf', token, { httpOnly: false, sameSite: 'Strict', secure: process.env.NODE_ENV === 'production', path: '/' });
  }
  next();
});

function csrfCheck(req, res, next) {
  // Skip non-mutating methods, file uploads, and webhooks (already signed).
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.includes('/upload')) return next();
  if (req.path.startsWith('/webhooks/') || req.path === '/webhooks') return next();
  if (req.path.startsWith('/cron/')) return next(); // secret-key protected machine endpoint
  const cookie = req.cookies && req.cookies._csrf;
  const header = req.headers['x-csrf-token'];
  if (!cookie || !header || cookie !== header) {
    console.warn('CSRF blocked:', req.method, req.originalUrl, cookie ? 'cookie-set' : 'no-cookie', header ? 'header-set' : 'no-header');
    return res.status(403).json({ error: 'Invalid or missing CSRF token. Please refresh the page.' });
  }
  next();
}

// ─── GLOBAL API RATE LIMITER ─────────────────────────────────
app.use('/api/', rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // 100 requests per 15 min
    message: { error: 'Too many requests, please try again later.' }
}));

// ─── AFFILIATE REDIRECT (must be before static) ───────────────
app.use('/go', require('./routes/go'));

// ─── DYNAMIC SITEMAP (must be before static so it overrides sitemap.xml) ─────
app.get('/sitemap.xml', async (req, res) => {
  try {
    const blogDb = require('./db/blog');
    const posts = await blogDb.findAllSlugs();
    const base = 'https://goallordcreativity.com';
    const now  = new Date().toISOString().split('T')[0];
    const staticPages = [
      { url: '/',             priority: '1.0', freq: 'weekly'  },
      { url: '/services.html',priority: '0.9', freq: 'monthly' },
      { url: '/academy.html', priority: '0.9', freq: 'weekly'  },
      { url: '/about.html',   priority: '0.8', freq: 'monthly' },
      { url: '/portfolio.html',priority:'0.8', freq: 'weekly'  },
      { url: '/contact.html', priority: '0.8', freq: 'monthly' },
      { url: '/blog.html',    priority: '0.8', freq: 'weekly'  },
      { url: '/pricing.html', priority: '0.7', freq: 'monthly' },
      { url: '/apply.html',   priority: '0.6', freq: 'monthly' },
      { url: '/alumni.html',  priority: '0.6', freq: 'monthly' },
      { url: '/shop.html',    priority: '0.7', freq: 'weekly'  },
      { url: '/learn-coding-onitsha.html', priority: '0.8', freq: 'monthly' },
      { url: '/privacy-policy.html', priority: '0.3', freq: 'yearly' },
      { url: '/terms.html',          priority: '0.3', freq: 'yearly' },
      { url: '/refund-policy.html',  priority: '0.3', freq: 'yearly' },
    ];
    const urlTags = [
      ...staticPages.map(p =>
        `  <url><loc>${base}${p.url}</loc><lastmod>${now}</lastmod><changefreq>${p.freq}</changefreq><priority>${p.priority}</priority></url>`
      ),
      ...posts.map(post => {
        const mod = post.updated_at ? new Date(post.updated_at).toISOString().split('T')[0] : now;
        return `  <url><loc>${base}/blog-single.html?slug=${encodeURIComponent(post.slug)}</loc><lastmod>${mod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>`;
      }),
    ];
    res.set('Content-Type', 'application/xml');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlTags.join('\n')}\n</urlset>`);
  } catch (err) {
    res.status(500).send('Sitemap error');
  }
});

// ─── STATIC FILES (serve the website) ────────────────────────
app.use(express.static(path.join(__dirname, '.'), {
    maxAge: '7d',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.endsWith('sw.js')) {
            // Service worker must always reflect the latest version
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Service-Worker-Allowed', '/');
        } else if (filePath.endsWith('manifest.json')) {
            res.setHeader('Cache-Control', 'public, max-age=3600');
        } else if (filePath.includes(`${path.sep}assets${path.sep}images${path.sep}icons${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// ─── PUBLIC CONFIG ────────────────────────────────────────────
app.get('/api/config/public', (req, res) => {
  res.json({
    paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    bank: {
      name:        process.env.BANK_NAME || '',
      number:      process.env.BANK_ACCOUNT_NUMBER || '',
      accountName: process.env.BANK_ACCOUNT_NAME || ''
    },
    bank2: {
      name:        process.env.BANK2_NAME || '',
      number:      process.env.BANK2_ACCOUNT_NUMBER || '',
      accountName: process.env.BANK2_ACCOUNT_NAME || ''
    },
    fees: {
      application:    config.APPLICATION_FEE,
      fullTuition:    config.FULL_TUITION_FEE,
      monthlyTuition: config.MONTHLY_TUITION_FEE
    }
  });
});

// ─── CSRF check on all mutating API calls ────────────────────
app.use('/api/', csrfCheck);

// Audit trail: record state-changing actions by dashboard accounts.
app.use('/api/', require('./middleware/auditLog').auditLogger);

// ─── API ROUTES ───────────────────────────────────────────────
app.use('/api/auth',          require('./routes/auth'));
app.use('/api/audit',         require('./routes/audit'));
app.use('/api/messages',      require('./routes/messages'));
app.use('/api/applicants',    require('./routes/applicants'));
app.use('/api/clients',       require('./routes/clients'));
app.use('/api/products',      require('./routes/products'));
app.use('/api/orders',        require('./routes/orders'));
app.use('/api/content',       require('./routes/content'));
app.use('/api/upload',        require('./routes/upload'));
app.use('/api/students',      require('./routes/students'));
app.use('/api/attendance',    require('./routes/attendance'));
app.use('/api/payments',      require('./routes/payments'));
app.use('/api/batches',       require('./routes/batches'));
app.use('/api/lecturers',     require('./routes/lecturers'));
app.use('/api/materials',     require('./routes/materials'));
app.use('/api/assignments',   require('./routes/assignments'));
app.use('/api/flashcards',    require('./routes/flashcards'));
app.use('/api/lectures',      require('./routes/lectures'));
app.use('/api/curriculum',    require('./routes/curriculum'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/cron',          require('./routes/cron'));
app.use('/api/push',          require('./routes/push'));
app.use('/api/chat',          require('./routes/chat'));
app.use('/api/conversations', require('./routes/conversations'));
app.use('/api/agents',        require('./routes/agents'));
app.use('/api/contacts',      require('./routes/contacts'));
app.use('/api/blog',          require('./routes/blog'));
app.use('/api/team',          require('./routes/team'));
app.use('/api/logos',         require('./routes/logos'));
app.use('/api/projects',      require('./routes/projects'));
app.use('/api/tasks',         require('./routes/tasks'));
// app.use('/api/checkins',      require('./routes/checkins')); // removed

app.use('/api/reminders',     require('./routes/reminders'));
app.use('/api/affiliate',     require('./routes/affiliate'));
app.use('/api/analytics',    require('./routes/analytics'));
app.use('/api/academy',      require('./routes/academy'));

// ─── SOCKET.IO ────────────────────────────────────────────────
io.on('connection', socket => {

  // Agents authenticate and join the 'agents' room
  socket.on('agent:join', ({ token }) => {
    try {
      const { parseCookieHeader } = require('./lib/authCookie');
      const cookieTok = parseCookieHeader(socket.handshake.headers.cookie, 'gl_token');
      const user = jwt.verify(cookieTok || token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      socket.user = user;
      socket.join('agents');
      socket.emit('agent:joined', { name: user.name });
      io.to('agents').emit('agent:online', { name: user.name, id: user.id });
    } catch {
      socket.emit('error', { message: 'Invalid token' });
    }
  });

  // Visitor joins their own session room
  socket.on('visitor:join', ({ sessionId }) => {
    socket.join(sessionId);
  });

  // ── In-app chat (students / lecturers / admin) ──
  // Authenticate, then join a personal room (for thread-list pings) and
  // allow joining/leaving individual conversation rooms.
  socket.on('chat:join', ({ token }) => {
    const { verifyChatToken } = require('./middleware/chatAuth');
    const { parseCookieHeader } = require('./lib/authCookie');
    const ck = socket.handshake.headers.cookie;
    const tok = parseCookieHeader(ck, 'gl_student_token')
      || parseCookieHeader(ck, 'gl_lecturer_token')
      || parseCookieHeader(ck, 'gl_token')
      || token;
    const u = verifyChatToken(tok);
    if (!u) { socket.emit('chat:error', { message: 'Invalid token' }); return; }
    socket.chatUser = u;
    socket.join(`user:${u.type}:${u.id}`);
    socket.emit('chat:joined', { type: u.type, id: u.id });
  });
  socket.on('chat:open', async ({ threadId }) => {
    if (!socket.chatUser || !threadId) return;
    try {
      const messagesDb = require('./db/messages');
      if (await messagesDb.canAccessThread(socket.chatUser, threadId)) {
        socket.join('thread:' + threadId);
      } else {
        socket.emit('chat:error', { message: 'No access to this conversation' });
      }
    } catch {
      socket.emit('chat:error', { message: 'Could not open conversation' });
    }
  });
  socket.on('chat:leave', ({ threadId }) => {
    if (threadId) socket.leave('thread:' + threadId);
  });

  socket.on('disconnect', () => {
    if (socket.user) {
      io.to('agents').emit('agent:offline', { name: socket.user.name, id: socket.user.id });
    }
  });
});

// ─── FALLBACK: real 404 for any unmatched GET ─────────────────
// (Previously served index.html at 200 → site-wide soft-404 + duplicate
//  content. Now returns a proper 404 so crawlers and users get the truth.)
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.status(404).sendFile(path.join(__dirname, '404.html'));
});

// ─── GLOBAL ERROR HANDLER ─────────────────────────────────────
// Safety net for anything a route's own try/catch misses (a sync throw, a
// rejected promise surfaced by Express 5, malformed JSON from body-parser).
// Logs server-side, returns a generic message so stack traces never leak.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[unhandled]', req.method, req.path, '-', err && err.message ? err.message : err);
  if (res.headersSent) return next(err);
  const status = err && err.status === 400 ? 400 : 500;
  const isApi = req.path.startsWith('/api/');
  if (isApi) return res.status(status).json({ error: status === 400 ? 'Invalid request.' : 'Something went wrong.' });
  res.status(status).send('Something went wrong.');
});

// ─── SEED + START ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

(async function start() {
  try {
    console.log('Supabase client initialized');
    await seedAll();
    httpServer.listen(PORT, () => console.log(`Server running on port ${PORT}`));

    // ── Task reminder emails (every 2 days) ──────────────────────
    const { startReminderCron } = require('./utils/taskReminders');
    startReminderCron();

    // ── Daily checks (payments + deadline reminders + applicant nudge) ──
    const { runOverdueCheck }      = require('./routes/payments');
    const { runDeadlineReminders } = require('./routes/assignments');
    const { runApplicantPaymentReminders } = require('./utils/applicantReminders');
    const { runPaymentRecovery } = require('./utils/paymentRecovery');

    async function runDailyChecks() {
      await runOverdueCheck().catch(e => console.error('Overdue check failed:', e.message));
      await runDeadlineReminders().catch(e => console.error('Deadline reminders failed:', e.message));
      await runApplicantPaymentReminders().catch(e => console.error('Applicant payment reminders failed:', e.message));
      await runPaymentRecovery().catch(e => console.error('Payment recovery failed:', e.message));
    }

    // Run once on startup (after 30s), then every 24h
    setTimeout(() => {
      runDailyChecks();
      setInterval(runDailyChecks, 24 * 60 * 60 * 1000);
    }, 30 * 1000);

    // ── Flashcards (West Africa Time) ────────────────────────────
    // Sets are now auto-generated the moment attendance is taken, and the
    // "your flashcards are ready" email goes out then (see utils/flashcardAutoGen).
    // Here we only run the next-day reminder for anyone who hasn't done them.
    const cron = require('node-cron');
    const { runFlashcardDayAfterReminders } = require('./utils/flashcardAutoGen');
    // 9 AM: nudge students who still haven't done a set generated ~a day ago.
    cron.schedule('0 9 * * *', () => {
      runFlashcardDayAfterReminders().catch(e => console.error('Flashcard day-after reminders failed:', e.message));
    }, { timezone: 'Africa/Lagos' });

    // ── Class reminders (West Africa Time) — resolved PER BATCH ──────
    // Each active batch has its own class days + class time. Same-day reminders
    // poll HOURLY through the class window (05:00–17:00 WAT); each batch fires
    // only inside its own lead window (default 2h before its time), so a 9 AM
    // batch and a 4 PM batch are reminded at different times. Idempotent per day.
    const { runClassReminders, runClassRemindersDayBefore } = require('./utils/classReminders');
    cron.schedule('0 5-17 * * *', () => {
      runClassReminders().catch(e => console.error('Class reminders failed:', e.message));
    }, { timezone: 'Africa/Lagos' });

    // 6 PM every evening: remind students + lecturers of any batch that meets
    // TOMORROW, naming that batch's own class time and curriculum topic.
    cron.schedule('0 18 * * *', () => {
      runClassRemindersDayBefore().catch(e => console.error('Day-before class reminders failed:', e.message));
    }, { timezone: 'Africa/Lagos' });

    // ── Lecture generation (West Africa Time) ────────────────────
    // 5 AM daily: a day before each class, generate slides + lesson notes from
    // the curriculum and leave them as 'pending_review' for the teacher.
    // Gated behind LECTURES_AUTOGEN=1 so it stays off until explicitly enabled
    // (teachers can still generate on demand from the dashboard meanwhile).
    if (process.env.LECTURES_AUTOGEN === '1') {
      const { runLectureGeneration } = require('./utils/lectureGenerator');
      cron.schedule('0 5 * * *', () => {
        runLectureGeneration().catch(e => console.error('Lecture generation failed:', e.message));
      }, { timezone: 'Africa/Lagos' });
      console.log('Lecture auto-generation cron enabled (05:00 Africa/Lagos)');
    } else {
      console.log('Lecture auto-generation cron disabled (set LECTURES_AUTOGEN=1 to enable)');
    }
  } catch (err) {
    console.error('Startup error:', err.message);
    process.exit(1);
  }
})();

async function seedAll() {
  const { seedAdmin }      = require('./routes/auth');
  const { seedProducts }   = require('./routes/products');
  const { seedContent }    = require('./routes/content');
  const { seedBlogPosts }  = require('./routes/blog');
  const { seedAcademySettings } = require('./routes/academy');
  await Promise.all([seedAdmin(), seedProducts(), seedContent(), seedBlogPosts(), seedAcademySettings()]);
}
