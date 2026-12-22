#!/usr/bin/env node
// Starts the market's MCP server (TypeScript source, loaded through tsx).
import { register } from 'tsx/esm/api'
register()
await import('../src/server.ts')
