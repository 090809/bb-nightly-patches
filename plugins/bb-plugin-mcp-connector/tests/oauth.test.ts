import { describe, expect, it } from "vitest";
import { ConnectorOAuthProvider } from "../src/oauth.js";
import { SerializedOAuthStore } from "../src/store.js";
import { MemoryOAuthStore } from "./helpers.js";

describe("ConnectorOAuthProvider", () => {
  it("round-trips issuer-stamped credentials unchanged", async () => {
    const store = new MemoryOAuthStore();
    const provider = new ConnectorOAuthProvider("loop", store, "http://127.0.0.1/callback", () => undefined, () => undefined);
    const client = { client_id: "client", issuer: "https://issuer.example.com" };
    const tokens = { access_token: "secret", token_type: "Bearer", issuer: "https://issuer.example.com" };
    await provider.saveClientInformation(client);
    await provider.saveTokens(tokens);
    expect(await provider.clientInformation()).toEqual(client);
    expect(await provider.tokens()).toEqual(tokens);
  });

  it("binds a unique state and redirects to the authorization URL", async () => {
    const store = new MemoryOAuthStore();
    let redirected = "";
    let observedState = "";
    const provider = new ConnectorOAuthProvider(
      "loop",
      store,
      "http://127.0.0.1/callback",
      (url) => { redirected = url.toString(); },
      (state) => { observedState = state; },
    );
    const state = provider.state();
    await provider.redirectToAuthorization(new URL(`https://login.example.com/authorize?state=${state}`));
    expect(state).toMatch(/^[0-9a-f-]{36}$/);
    expect(observedState).toBe(state);
    expect(redirected).toContain(state);
  });

  it("clears tokens without discarding dynamic client registration", async () => {
    const store = new MemoryOAuthStore();
    await store.update("loop", (session) => ({
      ...session,
      clientInformation: { client_id: "client" },
      tokens: { access_token: "secret", token_type: "Bearer" },
      codeVerifier: "verifier",
    }));
    const provider = new ConnectorOAuthProvider("loop", store, "http://127.0.0.1/callback", () => undefined, () => undefined);
    await provider.invalidateCredentials("tokens");
    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.clientInformation()).toEqual({ client_id: "client" });
  });
});

describe("SerializedOAuthStore", () => {
  it("serializes concurrent updates without losing credentials", async () => {
    let raw = "";
    const store = new SerializedOAuthStore(async () => raw, async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      raw = value;
    });
    await Promise.all([
      store.update("loop", (session) => ({ ...session, clientInformation: { client_id: "client" } })),
      store.update("loop", (session) => ({ ...session, tokens: { access_token: "secret", token_type: "Bearer" } })),
    ]);
    expect(await store.read("loop")).toEqual({
      clientInformation: { client_id: "client" },
      tokens: { access_token: "secret", token_type: "Bearer" },
    });
  });
});
