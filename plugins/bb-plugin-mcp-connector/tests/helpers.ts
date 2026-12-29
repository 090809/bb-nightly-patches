import type { OAuthStore, StoredOAuthSession } from "../src/store.js";

export class MemoryOAuthStore implements OAuthStore {
  readonly sessions = new Map<string, StoredOAuthSession>();

  async read(serverId: string): Promise<StoredOAuthSession> {
    return this.sessions.get(serverId) ?? {};
  }

  async update(serverId: string, update: (session: StoredOAuthSession) => StoredOAuthSession): Promise<void> {
    this.sessions.set(serverId, update(await this.read(serverId)));
  }

  async clear(serverId: string): Promise<void> {
    this.sessions.delete(serverId);
  }

  async hasTokens(serverId: string): Promise<boolean> {
    return (await this.read(serverId)).tokens !== undefined;
  }
}
