/**
 * MCP op: runs an MCP JSON-RPC 2.0 request inside the Durable Object in one RPC round trip.
 */
import { z } from "zod";
import { handleMcpPayload } from "../mcp/server";
import type { McpHandleResult } from "../mcp/server";
import { defineOp } from "./types";

export const McpHandleInput = z.object({
  payload: z.unknown(),
});

export const handle = defineOp({
  access: "session",
  input: McpHandleInput,
  run: (ctx, { payload }): Promise<McpHandleResult> => handleMcpPayload(ctx, payload),
});
