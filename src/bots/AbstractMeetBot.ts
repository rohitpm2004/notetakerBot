import { IUploader } from '../middleware/disk-uploader';

export interface BotLaunchParams {
  provider: 'google' | 'microsoft' | 'zoom';
  url: string;
  name: string;
  teamId: string;
  userId: string;
  bearerToken: string;
  timezone: string;
  botId?: string;
  eventId?: string;
}

export interface JoinParams {
  url: string;
  name: string;
  bearerToken: string;
  teamId: string;
  timezone: string;
  userId: string;
  botId?: string;
  eventId?: string;
  uploader: IUploader;
  identityMode?: 'DEDICATED_ACCOUNT' | 'GUEST_BEST_EFFORT' | 'BLOCKED_AUTH_REQUIRED';
  botIdentityId?: string;
  storageState?: Record<string, unknown>;
  userDataDir?: string;
}

export abstract class AbstractMeetBot {
  abstract join(params: JoinParams): Promise<void>;
}
