import { join } from "node:path";
import { z } from "zod";
import { knowledgeResultSchema, type Capture, type Recall } from "../shared/contracts.ts";
import type { WorkspaceScope } from "./storage.ts";
import { KnowledgeService } from "./vendor/knowledge/service.js";

export class WorkspaceKnowledge {
  private readonly byWorkspace = new Map<string, KnowledgeService>();

  private service(scope: WorkspaceScope) {
    const existing = this.byWorkspace.get(scope.directory);
    if (existing) return existing;
    const service = new KnowledgeService({
      dataDir: scope.directory,
      env: { DSH_HOME: join(scope.directory, "knowledge-assets") },
    });
    this.byWorkspace.set(scope.directory, service);
    return service;
  }

  async capture(scope: WorkspaceScope, entry: Capture, source: string) {
    // Reserve deliberate overwrites for the panel's explicit user action.
    const value = await this.service(scope).capture({ ...entry, source });
    return z.json().parse(JSON.parse(JSON.stringify(value)));
  }

  async recall(scope: WorkspaceScope, request: Recall) {
    const value = await this.service(scope).recall(request);
    return knowledgeResultSchema.parse(value);
  }
}
