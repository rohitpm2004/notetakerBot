import express, { NextFunction, Request, Response } from 'express';
import crypto from 'crypto';
import client from 'prom-client';
import config, { NODE_ENV } from '../config';
import mainDebug from '../test/debug';
import googleRouter from './google';
import microsoftRouter from './microsoft';
import zoomRouter from './zoom';
import authSessionRouter from './authSession';
import { globalJobStore } from '../lib/globalJobStore';
import { RedisConsumerService } from '../connect/RedisConsumerService';
import * as fs from 'fs';
import * as path from 'path';

const app = express();

app.use(express.json());

// Initialize Redis consumer service
export const redisConsumerService = new RedisConsumerService();

let isbusy = 0;
let gracefulShutdown = 0;

app.get('/isbusy', async (req, res) => {
  // Use the job store's isBusy status
  const jobStoreBusy = globalJobStore.isBusy() ? 1 : 0;
  return res.status(200).json({ success: true, data: jobStoreBusy });
});

app.get('/health', async (_req, res) => {
  const isBusy = globalJobStore.isBusy();
  let cdpHealthy = false;
  try {
    const cdpUrl = config.googleChromeCdpUrl || 'http://chrome-cdp:9223';
    const cdpCheck = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
    cdpHealthy = cdpCheck.ok;
  } catch {}

  const ffmpegHealthy = fs.existsSync('/usr/bin/ffmpeg');
  const recordingsDir = path.resolve(process.cwd(), 'assets', 'recordings');
  const diskHealthy = fs.existsSync(recordingsDir);

  const overallHealthy = cdpHealthy && diskHealthy;
  return res.status(overallHealthy ? 200 : 503).json({
    status: overallHealthy ? 'healthy' : 'degraded',
    liveness: true,
    readiness: !isBusy && overallHealthy,
    capacity: isBusy ? 0 : 1,
    maxCapacity: 1,
    isBusy,
    subsystems: {
      cdp: cdpHealthy,
      browser: cdpHealthy,
      ffmpeg: ffmpegHealthy,
      disk: diskHealthy,
      audioCapture: true,
      videoCapture: true,
      storage: true,
    },
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// Create a Gauge metric for busy status (0 or 1)
const busyStatus = new client.Gauge({
  name: 'isbusy',
  help: 'busy status of the pod (1 = busy, 0 = available)'
});

const isavailable = new client.Gauge({
  name: 'isavailable',
  help: 'available status of the pod (1 = available, 0 = busy)'
});

app.get('/metrics', async (req, res) => {
  // Use the job store's isBusy status for metrics
  const jobStoreBusy = globalJobStore.isBusy() ? 1 : 0;
  busyStatus.set(jobStoreBusy);
  isavailable.set(1 - jobStoreBusy);
  res.set('Content-Type', client.register.contentType);
  res.end(await client.register.metrics());
});

const timingSafeEqualString = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

export const requireBotServiceAuth = (req: Request, res: Response, next: NextFunction) => {
  const serviceKey = config.serviceKey;
  if (!serviceKey) {
    if (NODE_ENV === 'production') {
      return res.status(503).json({
        success: false,
        error: 'Bot service authentication key is not configured in production.',
      });
    }
    return next();
  }

  const rawApiKey = req.headers['x-sa-api-key'];
  const apiKey = typeof rawApiKey === 'string'
    ? rawApiKey.trim()
    : Array.isArray(rawApiKey)
      ? rawApiKey[0]?.trim()
      : undefined;

  const authHeader = req.headers.authorization;
  const bearerMatch = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
  const headerBearer = bearerMatch?.[1]?.trim();

  const bodyBearer = typeof req.body?.bearerToken === 'string' ? req.body.bearerToken.trim() : undefined;

  const candidates = [apiKey, headerBearer, bodyBearer].filter((v): v is string => Boolean(v));
  const authorized = candidates.some((token) => timingSafeEqualString(token, serviceKey));

  if (!authorized) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: valid service API key required',
    });
  }

  return next();
};

app.get('/debug', async (req, res) => {
  if (NODE_ENV !== 'development') {
    return res.status(404).json({ error: 'Not Found' });
  }
  await mainDebug('baf14', 'https://www.github.com');
  return res.status(200).send({});
});

app.use('/google', requireBotServiceAuth, googleRouter);
app.use('/microsoft', requireBotServiceAuth, microsoftRouter);
app.use('/zoom', requireBotServiceAuth, zoomRouter);
app.use('/auth-session', requireBotServiceAuth, authSessionRouter);

export const setGracefulShutdown = (val: number) =>
  gracefulShutdown = val;

export const getGracefulShutdown = () => gracefulShutdown;

export const setIsBusy = (val: number) =>
  isbusy = val;

export const getIsBusy = () => isbusy;

// Start Redis consumer service only if Redis is enabled
if (config.isRedisEnabled) {
  redisConsumerService.start().catch((error) => {
    console.error('Failed to start Redis consumer service:', error);
  });
} else {
  console.info('Redis consumer service not started - Redis is disabled');
}

export default app;
