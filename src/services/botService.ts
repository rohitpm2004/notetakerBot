import crypto from 'crypto';
import { createApiV2 } from '../util/auth';
import { BotStatus, IVFSResponse, LogCategory, LogSubCategory } from '../types';
import config from '../config';
import { Logger } from 'winston';

function serializeAndSignPayload(payload: Record<string, unknown>): {
  rawBody: string;
  headers?: Record<string, string>;
} {
  const rawBody = JSON.stringify(payload);
  if (!config.notifyWebhookSecret) {
    return { rawBody };
  }
  const signature = crypto
    .createHmac('sha256', config.notifyWebhookSecret)
    .update(rawBody)
    .digest('hex');
  return {
    rawBody,
    headers: { 'x-webhook-signature': signature },
  };
}

export const patchBotStatus = async ({
  eventId,
  botId,
  provider,
  status,
  token,
  error,
  message,
  diagnostics,
}: {
    eventId?: string,
    token: string,
    botId?: string,
    provider: 'google' | 'microsoft' | 'zoom',
    status: BotStatus[],
    error?: string,
    message?: string,
    diagnostics?: Record<string, unknown>,
}, logger: Logger) => {
  try {
    const apiV2 = createApiV2(token, config.serviceKey);
    const { rawBody, headers } = serializeAndSignPayload({
      eventId,
      botId,
      provider,
      status,
      error,
      message,
      ...(diagnostics ? { diagnostics } : {}),
    });
    const response = await apiV2.patch<
        IVFSResponse<never>
    >('/meeting/app/bot/status', rawBody, headers ? { headers } : undefined);
    return response.data.success;
  } catch(e: any) {
    logger.error('Can\'t update the bot status', {
      error: e?.message || String(e),
      status: e?.response?.status,
      statusText: e?.response?.statusText,
      responseData: e?.response?.data,
      requestData: { eventId, botId, provider, status },
      stack: e?.stack
    });
    return false;
  }
};

export const addBotLog = async ({
  eventId,
  botId,
  provider,
  level,
  message,
  category,
  subCategory,
  token,
}: {
    eventId?: string,
    token: string,
    botId?: string,
    provider: 'google' | 'microsoft' | 'zoom',
    level: 'info' | 'error',
    message: string,
    category: LogCategory,
    subCategory: LogSubCategory<LogCategory>,
}, logger: Logger) => {
  try {
    const apiV2 = createApiV2(token, config.serviceKey);
    const { rawBody, headers } = serializeAndSignPayload({
      eventId,
      botId,
      provider,
      level,
      message,
      category,
      subCategory,
    });
    const response = await apiV2.post<
        IVFSResponse<never>
    >('/meeting/app/bot/log', rawBody, headers ? { headers } : undefined);
    return response.data.success;
  } catch(e: any) {
    logger.error('Can\'t add the bot log', {
      error: e?.message || String(e),
      status: e?.response?.status,
      statusText: e?.response?.statusText,
      responseData: e?.response?.data,
      requestData: { eventId, botId, provider, level, message, category, subCategory },
      stack: e?.stack
    });
    return false;
  }
};
