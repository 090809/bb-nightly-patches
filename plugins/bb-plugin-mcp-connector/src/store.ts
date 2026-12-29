import type {
  OAuthClientInformationMixed,
  OAuthDiscoveryState,
  OAuthTokens,
} from "./oauth-types.js";
import type { ServerConfig } from "./config.js";

export interface ConfigStore {
  load(): Promise<ServerConfig[]>;
  save(servers: ServerConfig[]): Promise<void>;
}

export interface StoredOAuthSession {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
}

export interface OAuthStore {
  read(serverId: string): Promise<StoredOAuthSession>;
  update(
    serverId: string,
    update: (session: StoredOAuthSession) => StoredOAuthSession,
  ): Promise<void>;
  clear(serverId: string): Promise<void>;
  hasTokens(serverId: string): Promise<boolean>;
}

type OAuthState = Record<string, StoredOAuthSession>;

/** Serializes writes because one BB secret setting holds all per-server OAuth state. */
export class SerializedOAuthStore implements OAuthStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly loadRaw: () => Promise<string | undefined>,
    private readonly saveRaw: (value: string) => Promise<unknown>,
  ) {}

  private async loadState(): Promise<OAuthState> {
    const raw = await this.loadRaw();
    if (raw === undefined || raw.trim() === "") return {};
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("Stored OAuth state is malformed; run the connector logout command and sign in again");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Stored OAuth state has an invalid shape; run the connector logout command and sign in again");
    }
    return value as OAuthState;
  }

  async read(serverId: string): Promise<StoredOAuthSession> {
    await this.queue;
    return (await this.loadState())[serverId] ?? {};
  }

  update(
    serverId: string,
    update: (session: StoredOAuthSession) => StoredOAuthSession,
  ): Promise<void> {
    const operation = this.queue.then(async () => {
      const state = await this.loadState();
      state[serverId] = update(state[serverId] ?? {});
      await this.saveRaw(JSON.stringify(state));
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  clear(serverId: string): Promise<void> {
    const operation = this.queue.then(async () => {
      const state = await this.loadState();
      delete state[serverId];
      await this.saveRaw(JSON.stringify(state));
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  async hasTokens(serverId: string): Promise<boolean> {
    return (await this.read(serverId)).tokens !== undefined;
  }
}
