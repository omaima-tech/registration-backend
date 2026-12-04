import dns from'dns';

dns.setServers(['8.8.8.8', '1.1.1.1']);


import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureDbConnected } from './db.js';
import { apiRouter } from './routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const frontendDir = path.resolve(rootDir, 'frontend');

const isIntegrated = process.argv.includes('--integrated');
const isProd = process.env.NODE_ENV === 'production' || process.argv.includes('--production');
const isVercel = Boolean(process.env.VERCEL);

if (!isIntegrated) {
  dotenv.config({ path: path.join(__dirname, '.env') });
} else {
  dotenv.config();
}

const app = express();

const allowedOrigins = new Set(
  [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    process.env.APP_URL,
    process.env.FRONTEND_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
  ].filter(Boolean),
);

app.set('trust proxy', 1);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin) || origin.endsWith('.vercel.app')) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

app.use(express.json({ limit: '64kb' }));

app.get('/api/health', async (_req, res) => {
  try {
    const mode = await ensureDbConnected();
    res.json({ status: 'ok', database: mode });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.use('/api', apiRouter);

async function configureAppAndStart() {
  if (!isVercel) {
    if (isIntegrated && !isProd) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        configFile: path.join(frontendDir, 'vite.config.js'),
        root: frontendDir,
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else if (isProd) {
      const distDir = path.join(frontendDir, 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        const indexPath = path.join(distDir, 'index.html');
        if (fs.existsSync(indexPath)) {
          res.sendFile(indexPath);
        } else {
          res.status(404).send('Frontend build not found.');
        }
      });
    }

    const defaultPort = isIntegrated || isProd ? 3000 : 5000;
    const port = Number(process.env.PORT) || defaultPort;

    const mode = await ensureDbConnected();
    app.listen(port, '0.0.0.0', () => {
      console.log(`SeatLedger server listening on http://0.0.0.0:${port} (storage: ${mode})`);
    });
  }
}

configureAppAndStart().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

export default app;
