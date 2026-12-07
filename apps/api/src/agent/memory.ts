import crypto from "node:crypto";
import { db, agentMemories, and, desc, eq, ilike, or } from "@repo/database";
import type { AgentMemory, AgentMemoryScope } from "@repo/types";

/**
 * Persistent agent memory store backed by PostgreSQL (`agent_memories`) with
 * an injectable port so unit tests can exercise memory tools without a DB.
 */

export interface SaveMemoryInput {
  scope: AgentMemoryScope;
  key: string;
  content: string;
  importance?: number;
  source?: string;
}

export interface SearchMemoryInput {
  query?: string;
  scope?: AgentMemoryScope;
  limit?: number;
}

export interface MemoryStorePort {
  search(input: SearchMemoryInput): Promise<AgentMemory[]>;
  save(input: SaveMemoryInput): Promise<AgentMemory>;
  delete(id: string): Promise<boolean>;
  listAll(limit?: number): Promise<AgentMemory[]>;
}

function toAgentMemory(row: typeof agentMemories.$inferSelect): AgentMemory {
  return {
    id: row.id,
    scope: row.scope as AgentMemoryScope,
    key: row.key,
    content: row.content,
    importance: row.importance,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function clampImportance(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 3;
  return Math.min(5, Math.max(1, Math.round(raw)));
}

export const drizzleMemoryStore: MemoryStorePort = {
  async search(input) {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
    const conditions = [];

    if (input.scope) {
      conditions.push(eq(agentMemories.scope, input.scope));
    }

    const q = input.query?.trim();
    if (q) {
      const pattern = `%${q}%`;
      conditions.push(or(ilike(agentMemories.key, pattern), ilike(agentMemories.content, pattern)));
    }

    const rows =
      conditions.length > 0
        ? await db
            .select()
            .from(agentMemories)
            .where(and(...conditions))
            .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
            .limit(limit)
        : await db
            .select()
            .from(agentMemories)
            .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
            .limit(limit);

    return rows.map(toAgentMemory);
  },

  async save(input) {
    const normalizedKey = input.key.trim().slice(0, 128);
    const importance = clampImportance(input.importance);
    const source = (input.source || "agent").trim().slice(0, 64);
    const nowSec = Math.floor(Date.now() / 1000);

    const existing = await db
      .select()
      .from(agentMemories)
      .where(and(eq(agentMemories.scope, input.scope), eq(agentMemories.key, normalizedKey)))
      .limit(1);

    if (existing.length > 0) {
      const [updated] = await db
        .update(agentMemories)
        .set({
          content: input.content.trim(),
          importance,
          source,
          updatedAt: nowSec,
        })
        .where(eq(agentMemories.id, existing[0]!.id))
        .returning();
      return toAgentMemory(updated!);
    }

    const [inserted] = await db
      .insert(agentMemories)
      .values({
        id: `mem_${crypto.randomUUID()}`,
        scope: input.scope,
        key: normalizedKey,
        content: input.content.trim(),
        importance,
        source,
        createdAt: nowSec,
        updatedAt: nowSec,
      })
      .returning();

    return toAgentMemory(inserted!);
  },

  async delete(id) {
    const deleted = await db
      .delete(agentMemories)
      .where(eq(agentMemories.id, id))
      .returning({ id: agentMemories.id });
    return deleted.length > 0;
  },

  async listAll(limit = 50) {
    const rows = await db
      .select()
      .from(agentMemories)
      .orderBy(desc(agentMemories.importance), desc(agentMemories.updatedAt))
      .limit(Math.min(Math.max(limit, 1), 100));
    return rows.map(toAgentMemory);
  },
};

export function createInMemoryMemoryStore(initial: AgentMemory[] = []): MemoryStorePort {
  const items: AgentMemory[] = [...initial];

  return {
    async search(input) {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const q = input.query?.trim().toLowerCase() ?? "";
      return items
        .filter((item) => {
          if (input.scope && item.scope !== input.scope) return false;
          if (!q) return true;
          return (
            item.key.toLowerCase().includes(q) ||
            item.content.toLowerCase().includes(q)
          );
        })
        .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
        .slice(0, limit);
    },

    async save(input) {
      const normalizedKey = input.key.trim().slice(0, 128);
      const importance = clampImportance(input.importance);
      const source = (input.source || "agent").trim().slice(0, 64);
      const nowSec = Math.floor(Date.now() / 1000);

      const idx = items.findIndex(
        (item) => item.scope === input.scope && item.key === normalizedKey
      );
      if (idx !== -1) {
        const updated: AgentMemory = {
          ...items[idx]!,
          content: input.content.trim(),
          importance,
          source,
          updatedAt: nowSec,
        };
        items[idx] = updated;
        return updated;
      }

      const created: AgentMemory = {
        id: `mem_${crypto.randomUUID()}`,
        scope: input.scope,
        key: normalizedKey,
        content: input.content.trim(),
        importance,
        source,
        createdAt: nowSec,
        updatedAt: nowSec,
      };
      items.push(created);
      return created;
    },

    async delete(id) {
      const idx = items.findIndex((item) => item.id === id);
      if (idx === -1) return false;
      items.splice(idx, 1);
      return true;
    },

    async listAll(limit = 50) {
      return [...items]
        .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
        .slice(0, Math.min(Math.max(limit, 1), 100));
    },
  };
}
