import 'dotenv/config';
import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import { validateEnv, env } from './config/env';
import { logger } from './utils/logger';
import { generalLimiter } from './middleware/rateLimiter';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { initSocketIO } from './socket';
import { startWorkers } from './workers';

// Routes
import authRoutes from './routes/auth';
import walletRoutes from './routes/wallet';
import paymentRoutes from './routes/payments';
import betRoutes from './routes/bets';
import affiliateRoutes from './routes/affiliates';
import adminRoutes from './routes/admin';
import simulationRoutes from './routes/simulation';
import { paystackWebhook } from './routes/payments/ghanaDeposits';
import fraudRoutes from './routes/fraud';
import matchRoutes from './routes/matches';
import teamLogoRoutes from './routes/teams';
import crashRoutes from './routes/crash';
import countryRoutes from './routes/countries';
import gameRoutes from './routes/games';
import notificationRoutes from './routes/notifications';
import supportRoutes from './routes/support';
import adminSupportRoutes from './routes/admin/support';

validateEnv();

const app = express();
const server = http.createServer(app);

// Trust Render's reverse proxy so express-rate-limit can read X-Forwarded-For correctly
app.set('trust proxy', 1);

// Keep platform probes independent of Redis, rate limiting, and the rest of
// the application middleware. Render also probes `/` with HEAD during startup;
// Express serves that through this GET handler without a response body.
app.get(['/', '/health'], (_req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString(), service: 'primewin-api' });
});

// Security
app.use(helmet({ contentSecurityPolicy: false }));
const allowedOrigins = [
  ...env.FRONTEND_URL.split(',').map(u => u.trim()),
  'http://localhost:3000',
  'http://localhost:3001',
];

app.use(cors({
  origin: (origin, callback) => {
    const isVercelPreview = !!origin && /^https:\/\/primewin.*\.vercel\.app$/.test(origin);
    if (!origin || allowedOrigins.includes(origin) || isVercelPreview) {
      callback(null, true);
    } else {
      callback(new Error(`CORS: origin ${origin} not allowed`));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Middleware
app.use(compression() as unknown as express.RequestHandler);
app.use('/api/payments/paystack/webhook', paystackWebhook);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan('combined', { stream: { write: (msg) => logger.info(msg.trim()) } }));
app.use(generalLimiter);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/bets', betRoutes);
app.use('/api/matches', matchRoutes);
app.use('/api/team-logo', teamLogoRoutes);
app.use('/api/affiliates', affiliateRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/simulation', simulationRoutes);
app.use('/api/fraud', fraudRoutes);
app.use('/api/crash', crashRoutes);
app.use('/api/countries', countryRoutes);
app.use('/api/games', gameRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/admin/support', adminSupportRoutes);

// 404 and error handling
app.use(notFoundHandler);
app.use(errorHandler);

// Init Socket.IO
initSocketIO(server);

server.listen(env.PORT, () => {
  logger.info(`Primewin API running on port ${env.PORT} [${env.NODE_ENV}]`);
  // The HTTP listener is ready before external I/O workers start, so platform
  // health checks remain responsive during provider or Redis recovery.
  startWorkers();
});

export default app;
