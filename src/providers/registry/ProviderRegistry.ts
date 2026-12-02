import { MeetingProvider, MeetingProviderAdapter } from '../base/MeetingProviderAdapter';
import { GoogleMeetAdapter } from '../google-meet/GoogleMeetAdapter';
import { MicrosoftTeamsAdapter } from '../microsoft-teams/MicrosoftTeamsAdapter';
import { ZoomAdapter } from '../zoom/ZoomAdapter';

export class ProviderRegistry {
  private adapters: Map<MeetingProvider, MeetingProviderAdapter> = new Map();

  constructor() {
    this.register(new GoogleMeetAdapter());
    this.register(new ZoomAdapter());
    this.register(new MicrosoftTeamsAdapter());
  }

  public register(adapter: MeetingProviderAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  public getAdapter(provider: MeetingProvider): MeetingProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error(`No provider adapter registered for ${provider}`);
    }
    return adapter;
  }

  public resolveByUrl(url: string): MeetingProviderAdapter | null {
    for (const adapter of this.adapters.values()) {
      if (adapter.canHandleUrl(url)) {
        return adapter;
      }
    }
    return null;
  }
}

export const providerRegistry = new ProviderRegistry();
