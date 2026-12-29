import { randomUUID } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthDiscoveryState,
  OAuthTokens,
} from "./oauth-types.js";
import type { OAuthStore, StoredOAuthSession } from "./store.js";

export class ConnectorOAuthProvider implements OAuthClientProvider {
  expectedState: string | undefined;

  constructor(
    private readonly serverId: string,
    private readonly store: OAuthStore,
    private readonly callbackUrl: string,
    private readonly onRedirect: (url: URL) => void | Promise<void>,
    private readonly onState: (state: string) => void,
  ) {}

  get redirectUrl(): string {
    return this.callbackUrl;
  }

  get clientMetadata() {
    return {
      client_name: "BB MCP Connector",
      redirect_uris: [this.callbackUrl],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }

  state(): string {
    this.expectedState = randomUUID();
    this.onState(this.expectedState);
    return this.expectedState;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return (await this.store.read(this.serverId)).clientInformation;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    await this.store.update(this.serverId, (session) => ({ ...session, clientInformation: info }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.store.read(this.serverId)).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.store.update(this.serverId, (session) => ({ ...session, tokens }));
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    await this.onRedirect(url);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.store.update(this.serverId, (session) => ({ ...session, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.store.read(this.serverId)).codeVerifier;
    if (verifier === undefined) throw new Error("OAuth sign-in has no PKCE verifier; start login again");
    return verifier;
  }

  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    await this.store.update(this.serverId, (session) => ({ ...session, discoveryState }));
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.store.read(this.serverId)).discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all") {
      await this.store.clear(this.serverId);
      return;
    }
    await this.store.update(this.serverId, (session) => {
      const next: StoredOAuthSession = { ...session };
      if (scope === "client") delete next.clientInformation;
      if (scope === "tokens") delete next.tokens;
      if (scope === "verifier") delete next.codeVerifier;
      if (scope === "discovery") delete next.discoveryState;
      return next;
    });
  }
}
