import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { liveness, readiness, status } from './routes/health.js';
import authRoutes from './routes/auth.js';
import inviteRoutes from './routes/invites.js';
import gameRoutes from './routes/games.js';
import pickRoutes from './routes/picks.js';
import leaderboardRoutes from './routes/leaderboard.js';
import reactionRoutes from './routes/reactions.js';
import commentRoutes from './routes/comments.js';
import userRoutes from './routes/users.js';
import statsRoutes from './routes/stats.js';
import parlayLinkRoutes from './routes/parlayLink.js';
import consensusRoutes from './routes/consensus.js';
import seasonRoutes from './routes/seasons.js';
import adminRoutes from './routes/admin.js';
import { parseTrustProxy } from './middleware/trustProxy.js';
import { httpMetrics } from './middleware/httpMetrics.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();

// Behind the cluster gateway the socket peer is a proxy, so the client address is in
// X-Forwarded-For. Trusting the private ranges (the gateway and tunnel pods) lets Express
// walk that header back to the first public address, whatever the hop count, and ignore
// anything a client prepends. Override with TRUST_PROXY if the deployment differs.
app.set('trust proxy', parseTrustProxy());

// First, so every request is counted (including ones a later middleware rejects).
// Skips the health probes and never touches the metrics port (separate app).
app.use(httpMetrics);

app.use(cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

app.use('/api/auth', authRoutes);
app.use('/api/invites', inviteRoutes);
app.use('/api/games', gameRoutes);
app.use('/api/picks', pickRoutes);
app.use('/api/leaderboard', leaderboardRoutes);
app.use('/api/reactions', reactionRoutes);
app.use('/api/comments', commentRoutes);
app.use('/api/users', userRoutes);
app.use('/api/stats', statsRoutes);
app.use('/api/parlay-link', parlayLinkRoutes);
app.use('/api/consensus', consensusRoutes);
app.use('/api/seasons', seasonRoutes);
app.use('/api/admin', adminRoutes);
app.get('/healthz', liveness);
app.get('/readyz', readiness);
app.get('/api/health', liveness);
app.get('/api/status', status);

// Unknown API paths get a JSON 404, not the SPA shell below (the client parses JSON)
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Serve the built frontend
const distDir = join(__dirname, '../dist');
app.use(express.static(distDir));
app.get('/{*path}', (_, res) => res.sendFile(join(distDir, 'index.html')));

export default app;
