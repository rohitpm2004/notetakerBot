// Ensure global Web Crypto API is available (needed by Azure SDK, polyfill for older Node versions)
import './shims/crypto-polyfill';
import http from 'http';
import os from 'os';
import app, { redisConsumerService, setGracefulShutdown } from './app';
import { globalJobStore } from './lib/globalJobStore';
import messageBroker from './connect/messageBroker';
import config from './config';
import { isPodMarkedForDeletion } from './util/k8sLifecycle';
import { loggerFactory } from './util/logger';

const port = 3000;
let workerHeartbeatTimer: NodeJS.Timeout | null = null;

function resolveWorkerEndpoint(listenPort: number): string {
  if (config.workerEndpointUrl) return config.workerEndpointUrl.replace(/\/+$/, '');
  const nets = os.networkInterfaces();
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return `http://${iface.address}:${listenPort}`;
      }
    }
  }
  return `http://${os.hostname()}:${listenPort}`;
}

async function postWorkerLifecycle(pathName: string, body: Record<string, unknown>): Promise<void> {
  if (!config.controlPlaneUrl) return;
  try {
    await fetch(`${config.controlPlaneUrl}${pathName}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.serviceKey ? { 'x-sa-api-key': config.serviceKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Control plane may still be booting; next periodic heartbeat retries cleanly
  }
}

// Create Express server
const server = http.createServer(app);

server.listen(port, () => {
  console.log(`Server is running on http://localhost:${port}`);
  if (config.controlPlaneUrl) {
    if (process.env.WORKER_SKIP_SELF_REGISTER !== 'true') {
      const endpointUrl = resolveWorkerEndpoint(port);
      void postWorkerLifecycle('/api/workers/register', {
        workerId: config.workerId,
        endpointUrl,
        maxCapacity: 1,
        metadata: { selfRegistered: true, hostname: os.hostname() },
      });
    }
    workerHeartbeatTimer = setInterval(() => {
      const busy = globalJobStore.isBusy();
      void postWorkerLifecycle('/api/workers/heartbeat', {
        workerId: config.workerId,
        status: busy ? 'BUSY' : 'IDLE',
        capacity: busy ? 0 : 1,
      });
    }, config.workerHeartbeatIntervalMs);
    workerHeartbeatTimer.unref();
  }
});

// Detect the "SIGTERM lost during ContainerCreating" race: if K8s marked us for deletion
// before the container's PID 1 existed, the SIGTERM was silently dropped. Without this
// check, the bot would run normally for the full terminationGracePeriodSeconds.
//
// 10s delay so kubelet has first chance to deliver SIGTERM via the normal path
// (when it does work) — this check is the fallback for the broken case. Safe even
// if SIGTERM also fires: initiateGracefulShutdown is idempotent (guards on shutdownInProgress).
const startupLogger = loggerFactory('startup', 'system');
setTimeout(() => {
  isPodMarkedForDeletion(startupLogger)
    .then((isDeleted) => {
      if (isDeleted) {
        console.log('Pod marked for deletion at startup — initiating graceful shutdown');
        initiateGracefulShutdown();
      }
    })
    .catch((err) => {
      console.error('Startup pod-deletion check threw (continuing normal startup):', err);
    });
}, 10000);

// Flag to prevent multiple shutdown attempts
let shutdownInProgress = false;

const initiateGracefulShutdown = async () => {
  if (shutdownInProgress) {
    console.log('Shutdown already in progress, ignoring signal');
    return;
  }

  shutdownInProgress = true;
  console.log('Initiating graceful shutdown...');

  try {
    // Set the graceful shutdown flag
    setGracefulShutdown(1);

    // Request shutdown on the job store (prevents new jobs from being accepted)
    globalJobStore.requestShutdown();

    // Wait for ongoing tasks & uploads to complete before marking offline
    await globalJobStore.waitForCompletion();

    if (workerHeartbeatTimer) {
      clearInterval(workerHeartbeatTimer);
      workerHeartbeatTimer = null;
    }
    await postWorkerLifecycle('/api/workers/heartbeat', {
      workerId: config.workerId,
      status: 'OFFLINE',
      capacity: 0,
    });

    // Now proceed with application shutdown
    gracefulShutdownApp();
  } catch (error) {
    console.error('Error during graceful shutdown:', error);
    // Force exit if graceful shutdown fails
    process.exit(1);
  }
};

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection:', reason);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM signal received. Starting Graceful Shutdown');
  initiateGracefulShutdown();
});

process.on('SIGINT', () => {
  console.log('SIGINT signal received. Starting Graceful Shutdown');
  initiateGracefulShutdown();
});

process.on('SIGABRT', () => {
  console.log('SIGABRT signal received. Starting Graceful Shutdown');
  initiateGracefulShutdown();
});

export const gracefulShutdownApp = () => {
  // Complete existing requests, close database connections, etc.
  server.close(async () => {
    console.log('HTTP server closed. Exiting application');

    // Only shutdown Redis services if Redis is enabled
    if (config.isRedisEnabled) {
      await redisConsumerService.shutdown();
      await messageBroker.quitClientGracefully();
    } else {
      console.log('Redis services not running - skipping Redis shutdown');
    }

    console.log('Exiting.....');
    process.exit(0);
  });
};
