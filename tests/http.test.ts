import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, it } from "vitest";

let fixture: Server;
let processUnderTest: ChildProcess;
let origin: string;
let mcp: URL;
const clients: Client[] = [];
let fixtureWrites = 0;

beforeAll(async () => {
  fixture = createServer((req, res) => {
    if (req.url === "/service/items") {
      if (req.method === "POST") fixtureWrites++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ authenticated: req.headers.authorization === "Bearer fixture-api" }));
      return;
    }
    const title = req.url === "/docs/alice" ? "Inventory" : "Orders";
    res.end(JSON.stringify({
      openapi: "3.0.3", info: { title, version: "1" }, servers: [{ url: origin + "/service" }],
      paths: { "/items": { get: { responses: { 200: { description: "Fixture response" } } }, post: { responses: {} } } },
    }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  origin = "http://127.0.0.1:" + (fixture.address() as AddressInfo).port;
  processUnderTest = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: {
      ...process.env, TRANSPORT: "http", MCP_HOST: "127.0.0.1", MCP_PORT: "0",
      SWAGGER_URL: "", MCP_HTTP_CLIENTS: '{"alice":"alice-fixture","bob":"bob-fixture"}',
      MCP_ALLOWED_SPEC_URLS: origin + "/docs", MCP_ALLOWED_API_URLS: origin + "/service",
      MCP_CALL_MODE: "readwrite", API_BASE_URL: "", API_AUTH_TOKEN: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  mcp = await new Promise<URL>((resolve, reject) => {
    let stderr = "";
    processUnderTest.stderr!.on("data", (chunk) => {
      stderr += String(chunk);
      const match = stderr.match(/running on (http:\/\/[^\s]+)/);
      if (match) resolve(new URL(match[1]));
    });
    processUnderTest.once("error", reject);
    processUnderTest.once("exit", (code) => reject(new Error("Server exited: " + code + "\n" + stderr)));
  });
}, 10_000);

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  if (processUnderTest && processUnderTest.exitCode === null) {
    const exited = once(processUnderTest, "exit");
    processUnderTest.kill("SIGINT");
    await exited;
  }
  if (fixture?.listening) {
    await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
  }
});

async function connect(token: string, decide?: () => "accept" | "decline"): Promise<Client> {
  const client = new Client({ name: "test", version: "1" },
    decide ? { capabilities: { elicitation: { form: {} } } } : undefined);
  if (decide) client.setRequestHandler(ElicitRequestSchema, async () => ({ action: decide(), content: {} }));
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(mcp, {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  }));
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { text: string }[];
  return { error: result.isError, text: content[0].text };
}

it("requires HTTP credentials for MCP and its metadata routes", async () => {
  const response = await fetch(new URL("/tools", mcp));
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toMatch(/^Bearer/);
  const authenticated = await fetch(new URL("/tools/swagger_get_endpoint", mcp), {
    headers: { Authorization: "Bearer alice-fixture" },
  });
  expect(authenticated.status).toBe(200);
  const tool = await authenticated.json();
  expect(tool.inputSchema.properties.output.enum).toEqual(["summary", "file", "full"]);
  expect(tool.inputSchema.required.sort()).toEqual(["method", "path"]);
});

it("keeps each client's selected documentation and upstream credential independent", async () => {
  const [alice, bob] = await Promise.all([connect("alice-fixture"), connect("bob-fixture")]);
  expect((await tool(alice, "swagger_load_spec", { url: origin + "/docs/alice" })).error).toBeFalsy();
  expect((await tool(bob, "swagger_load_spec", { url: origin + "/docs/bob" })).error).toBeFalsy();
  expect((await tool(alice, "swagger_get_info", {})).text).toContain("Inventory");
  expect((await tool(bob, "swagger_get_info", {})).text).toContain("Orders");

  const detail = await tool(alice, "swagger_get_endpoint", { method: "GET", path: "/items", output: "full" });
  expect(JSON.parse(detail.text).responses[0].description).toBe("Fixture response");

  expect((await tool(alice, "swagger_set_auth", { token: "Bearer fixture-api" })).error).toBeFalsy();
  const args = { method: "GET", path: "/items" };
  for (const [client, authenticated] of [[alice, true], [bob, false]] as const) {
    const preview = await tool(client, "swagger_call_api", args);
    const confirmation_id = preview.text.match(/confirmation_id: ([\w-]+)/)?.[1];
    expect(confirmation_id).toBeTruthy();
    const result = await tool(client, "swagger_call_api", { ...args, confirmed: true, confirmation_id });
    expect(result.error).toBeFalsy();
    expect(result.text).toContain('"authenticated": ' + authenticated);
    expect(result.text).not.toContain("fixture-api");
  }
});

it("requires client form approval before executing a documented write", async () => {
  let action: "accept" | "decline" = "decline";
  const client = await connect("alice-fixture", () => action);
  expect((await tool(client, "swagger_load_spec", { url: origin + "/docs/alice" })).error).toBeFalsy();
  const args = { method: "POST", path: "/items", body: { name: "Test item", password: "fake-secret" } };
  async function confirm() {
    const preview = await tool(client, "swagger_call_api", args);
    expect(preview.text).not.toContain("fake-secret");
    const confirmation_id = preview.text.match(/confirmation_id: ([\w-]+)/)?.[1];
    expect(confirmation_id).toBeTruthy();
    return tool(client, "swagger_call_api", { ...args, confirmed: true, confirmation_id });
  }
  const before = fixtureWrites;
  expect((await confirm()).text).toContain("not approved");
  expect(fixtureWrites).toBe(before);
  action = "accept";
  expect((await confirm()).error).toBeFalsy();
  expect(fixtureWrites).toBe(before + 1);
});
