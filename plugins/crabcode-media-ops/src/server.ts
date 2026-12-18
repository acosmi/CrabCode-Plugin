#!/usr/bin/env bun
/**
 * Media operations MCP server for CrabCode.
 *
 * This process never calls the model and never holds any API key. CrabCode only
 * injects CRABCODE_PLUGIN_ROOT / CRABCODE_PLUGIN_DATA and does not support MCP
 * sampling. Every "creation" step (briefs, drafts, humanizing, variants) is done
 * by the main agent via SKILL.md — this server only performs deterministic I/O,
 * computation, storage, and packaging.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { toToolResult, type Envelope } from './envelope.ts'

import * as capabilities from './tools/capabilities.ts'
import * as doctor from './tools/doctor.ts'
import * as policy from './tools/policy.ts'
import * as trends from './tools/trends.ts'
import * as content from './tools/content.ts'
import * as references from './tools/references.ts'
import * as researchCapture from './tools/research-capture.ts'
import * as research from './tools/research.ts'
import * as originality from './tools/originality.ts'
import * as editorialReview from './tools/editorial-review.ts'
import * as delivery from './tools/delivery.ts'
import * as draftExport from './tools/draft-export.ts'
import * as profiles from './tools/profiles.ts'
import * as preview from './tools/preview.ts'
import * as readiness from './tools/readiness.ts'
import * as approval from './tools/approval.ts'
import * as packageTool from './tools/package.ts'
import * as history from './tools/history.ts'
import * as style from './tools/style.ts'
import * as platformRules from './tools/platform-rules.ts'
import { VERSION } from './domain.ts'
import { IdentityError, authorizeToolCall, type ToolRequestContext, type TrustedPrincipal } from './identity.ts'
import { StorageConflictError, StorageCorruptionError, StorageLeaseError } from './storage.ts'

const server = new McpServer({ name: 'mediaops', version: VERSION })

type ToolAnnotations = {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

const READ_LOCAL: ToolAnnotations = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
const READ_NETWORK: ToolAnnotations = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })
const WRITE_LOCAL: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false })
const WRITE_LOCAL_IDEMPOTENT: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
const WRITE_NETWORK: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })

/** Register a tool whose handler returns an Envelope, wiring it to the MCP result shape. */
function register(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handler: (args: any, principal?: TrustedPrincipal) => Promise<Envelope>,
  annotations: ToolAnnotations,
): void {
  server.registerTool(
    name,
    { description, inputSchema: inputSchema as any, annotations },
    async (args: any, extra: ToolRequestContext) => {
      try {
        const authorized = authorizeToolCall(name, args ?? {}, extra)
        const env = await handler(authorized.args, authorized.principal ?? undefined)
        return toToolResult(env)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        const code = e instanceof StorageCorruptionError || e instanceof StorageConflictError || e instanceof StorageLeaseError || e instanceof IdentityError
          ? e.code
          : 'INTERNAL_ERROR'
        return toToolResult({ success: false, status: 'error', error: { code, message } })
      }
    },
  )
}

register(capabilities.name, capabilities.description, capabilities.inputSchema, capabilities.handler, READ_LOCAL)
register(doctor.name, doctor.description, doctor.inputSchema, doctor.handler, READ_LOCAL)
register(policy.name, policy.description, policy.inputSchema, policy.handler, READ_LOCAL)

register(trends.searchName, trends.searchDescription, trends.searchInputSchema, trends.searchHandler, READ_NETWORK)
register(trends.clusterName, trends.clusterDescription, trends.clusterInputSchema, trends.clusterHandler, READ_LOCAL)

register(content.saveName, content.saveDescription, content.saveInputSchema, content.saveHandler, WRITE_LOCAL)
register(content.getName, content.getDescription, content.getInputSchema, content.getHandler, READ_LOCAL)
register(content.listName, content.listDescription, content.listInputSchema, content.listHandler, READ_LOCAL)

register(references.registerName, references.registerDescription, references.registerInputSchema, references.registerHandler, WRITE_LOCAL)
register(references.getName, references.getDescription, references.getInputSchema, references.getHandler, READ_LOCAL)
register(researchCapture.name, researchCapture.description, researchCapture.inputSchema, researchCapture.handler, WRITE_NETWORK)
register(research.name, research.description, research.inputSchema, research.handler, WRITE_LOCAL)
register(research.getName, research.getDescription, research.getInputSchema, research.getHandler, READ_LOCAL)
register(originality.scanName, originality.scanDescription, originality.scanInputSchema, originality.scanHandler, WRITE_LOCAL)
register(originality.reviewName, originality.reviewDescription, originality.reviewInputSchema, originality.reviewHandler, WRITE_LOCAL)
register(editorialReview.name, editorialReview.description, editorialReview.inputSchema, editorialReview.handler, WRITE_LOCAL)
register(delivery.renderName, delivery.renderDescription, delivery.renderInputSchema, delivery.renderHandler, WRITE_LOCAL)
register(delivery.verifyName, delivery.verifyDescription, delivery.verifyInputSchema, delivery.verifyHandler, WRITE_LOCAL)
register(draftExport.exportDraftName, draftExport.exportDraftDescription, draftExport.exportDraftInputSchema, draftExport.exportDraftHandler, WRITE_LOCAL)

register(profiles.saveName, profiles.saveDescription, profiles.saveInputSchema, profiles.saveHandler, WRITE_LOCAL)
register(profiles.getName, profiles.getDescription, profiles.getInputSchema, profiles.getHandler, READ_LOCAL)
register(profiles.listName, profiles.listDescription, profiles.listInputSchema, profiles.listHandler, READ_LOCAL)
register(profiles.historyName, profiles.historyDescription, profiles.historyInputSchema, profiles.historyHandler, READ_LOCAL)
register(profiles.rollbackName, profiles.rollbackDescription, profiles.rollbackInputSchema, profiles.rollbackHandler, WRITE_LOCAL)

register(style.templateName, style.templateDescription, style.templateInputSchema, style.templateHandler, WRITE_LOCAL_IDEMPOTENT)
register(style.saveDraftName, style.saveDraftDescription, style.saveDraftInputSchema, style.saveDraftHandler, WRITE_LOCAL)
register(style.submitName, style.submitDescription, style.submitInputSchema, style.submitHandler, WRITE_LOCAL)
register(style.getFormName, style.getFormDescription, style.getFormInputSchema, style.getFormHandler, READ_LOCAL)
register(style.proposeName, style.proposeDescription, style.proposeInputSchema, style.proposeHandler, WRITE_LOCAL)
register(style.confirmName, style.confirmDescription, style.confirmInputSchema, style.confirmHandler, WRITE_LOCAL)

register(preview.name, preview.description, preview.inputSchema, preview.handler, READ_LOCAL)
register(readiness.name, readiness.description, readiness.inputSchema, readiness.handler, READ_LOCAL)

register(approval.requestName, approval.requestDescription, approval.requestInputSchema, approval.requestHandler, WRITE_LOCAL)
register(approval.decideName, approval.decideDescription, approval.decideInputSchema, approval.decideHandler, WRITE_LOCAL)
register(approval.getName, approval.getDescription, approval.getInputSchema, approval.getHandler, READ_LOCAL)
register(approval.listName, approval.listDescription, approval.listInputSchema, approval.listHandler, READ_LOCAL)

register(packageTool.name, packageTool.description, packageTool.inputSchema, packageTool.handler, WRITE_LOCAL)
register(history.name, history.description, history.inputSchema, history.handler, READ_LOCAL)
register(platformRules.name, platformRules.description, platformRules.inputSchema, platformRules.handler, READ_LOCAL)

await server.connect(new StdioServerTransport())

process.stderr.write('mediaops: MCP server ready (gate-a)\n')
