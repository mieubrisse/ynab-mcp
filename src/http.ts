import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const LOOPBACK_ADDRESS = "127.0.0.1";

const MCP_PATH = "/mcp";

/**
 * Serves MCP over HTTP on loopback. Stateless: every request gets its own
 * McpServer, so no caller holds a session a restart could break. What the
 * requests share, the YNAB cache and rate-limit budget, lives in the context
 * the factory closes over.
 */
export async function serveHttp(
  port: number,
  createMcpServer: () => McpServer,
): Promise<Server> {
  const httpServer = createServer((req, res) => {
    handleRequest(req, res, createMcpServer).catch((error) => {
      process.stderr.write(`Request failed: ${String(error)}\n`);
      if (!res.headersSent) reject(res, 500, "Internal error");
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(port, LOOPBACK_ADDRESS, () => {
      httpServer.off("error", rejectListen);
      resolve();
    });
  });
  return httpServer;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  createMcpServer: () => McpServer,
): Promise<void> {
  // Loopback keeps other machines out but not web pages: a page open in a
  // local browser can reach this port, directly (which sends an Origin) or
  // by pointing its own hostname here (which sends that Host).
  const port = req.socket.localPort;
  const allowedHosts = [`localhost:${port}`, `${LOOPBACK_ADDRESS}:${port}`];
  if (!req.headers.host || !allowedHosts.includes(req.headers.host)) {
    reject(res, 403, "Host not allowed");
    return;
  }
  if (req.headers.origin !== undefined) {
    reject(res, 403, "Requests from web pages are not allowed");
    return;
  }
  if (req.url !== MCP_PATH) {
    reject(res, 404, `Nothing here; MCP is at ${MCP_PATH}`);
    return;
  }
  // GET opens a server-to-client stream and DELETE ends a session; a
  // stateless server has neither, and the MCP spec answers both with 405.
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    reject(res, 405, "Method not allowed");
    return;
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.once("close", () => {
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
  );
}
