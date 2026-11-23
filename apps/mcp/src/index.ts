#!/usr/bin/env node
/**
 * October Dev MCP server (stdio). Add it to your own Claude Code or Codex session:
 *   OCTOBER_URL   e.g. https://october.example.com/api  (or http://localhost:4000 in development)
 *   OCTOBER_TOKEN the agent token shown when you added your local agent
 * Your model runs in your tool under your own login; this server only relays October Dev's tools.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OctoberClient } from './client';
import { createOctoberServer } from './server';

const url = process.env.OCTOBER_URL;
const token = process.env.OCTOBER_TOKEN;
if (!url || !token) {
  // stdout is the MCP channel; diagnostics go to stderr.
  console.error('october-mcp: set OCTOBER_URL and OCTOBER_TOKEN (create a token on your agent in October Dev).');
  process.exit(1);
}

const server = createOctoberServer(new OctoberClient(url, token));
await server.connect(new StdioServerTransport());
console.error(`october-mcp: connected to ${url}`);
