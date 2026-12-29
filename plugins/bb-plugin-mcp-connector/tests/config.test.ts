import { describe, expect, it } from "vitest";
import { parseServers } from "../src/config.js";

describe("parseServers", () => {
  it("accepts an HTTPS MCP endpoint and enables it by default", () => {
    expect(parseServers('[{"id":"loop","url":"https://chat.example.com/mcp"}]')).toEqual([
      { id: "loop", url: "https://chat.example.com/mcp", enabled: true },
    ]);
  });

  it("accepts plain HTTP only on loopback", () => {
    expect(parseServers([{ id: "local", url: "http://127.0.0.1:3000/mcp" }])).toHaveLength(1);
    expect(() => parseServers([{ id: "remote", url: "http://example.com/mcp" }])).toThrow(/HTTPS/);
  });

  it("rejects credentials in URLs", () => {
    expect(() => parseServers([{ id: "bad", url: "https://user:pass@example.com/mcp" }])).toThrow(/Credentials/);
  });

  it("rejects duplicate ids", () => {
    expect(() => parseServers([
      { id: "same", url: "https://one.example.com/mcp" },
      { id: "same", url: "https://two.example.com/mcp" },
    ])).toThrow(/Duplicate/);
  });

  it("accepts stdio MCP servers with command, args, env, and cwd", () => {
    expect(parseServers([
      {
        id: "router",
        command: "/Users/tester/mcp/router/run.sh",
        args: ["--read-only"],
        env: { ROUTER_HOST: "192.0.2.1" },
        cwd: "/Users/tester/mcp/router",
      },
    ])).toEqual([
      {
        id: "router",
        command: "/Users/tester/mcp/router/run.sh",
        args: ["--read-only"],
        env: { ROUTER_HOST: "192.0.2.1" },
        cwd: "/Users/tester/mcp/router",
        enabled: true,
      },
    ]);
  });

  it("accepts custom HTTP headers on URL servers", () => {
    expect(parseServers([
      {
        id: "example-ext",
        url: "https://internal-mcp.example.com/mcp",
        headers: { "X-Example-Plugin": "0.2.0" },
      },
    ])).toEqual([
      {
        id: "example-ext",
        url: "https://internal-mcp.example.com/mcp",
        headers: { "X-Example-Plugin": "0.2.0" },
        enabled: true,
      },
    ]);
  });

  it("rejects servers with neither or both url and command, or mixed transport fields", () => {
    expect(() => parseServers([{ id: "empty" }])).toThrow(/either url \(HTTP\) or command \(stdio\)/);
    expect(() => parseServers([
      { id: "both", url: "https://example.com/mcp", command: "/bin/echo" },
    ])).toThrow(/either url \(HTTP\) or command \(stdio\)/);
    expect(() => parseServers([
      { id: "bad-http", url: "https://example.com/mcp", args: ["--foo"] },
    ])).toThrow(/only supported for stdio/);
    expect(() => parseServers([
      { id: "bad-stdio", command: "/bin/echo", headers: { "X-Test": "1" } },
    ])).toThrow(/only supported for HTTP/);
  });
});
