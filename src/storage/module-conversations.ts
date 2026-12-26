import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { engineIds, type EngineId } from "../domain.js";
import type { ModuleConversationRecord, ModuleConversationStore } from "../ports.js";
import { Connection, StateError } from "./database.js";

/** Synthetic chat ids of module conversations sit far below Telegram ids (about -1e13), within safe integers. */
const CHAT_ID_BASE = 8e15;

/** Module conversations (spec 005 FR-027): one row per (module, key, agent); a module never reaches another module's rows. */
export function moduleConversationStore(db: Connection): ModuleConversationStore {
  const record = (row: Record<string, unknown>): ModuleConversationRecord => ({
    moduleId: row.module_id as string, key: row.key as string, agentId: row.agent_id as string,
    sessionId: row.session_id as string, engine: row.engine as EngineId, model: row.model as string,
    workspace: row.workspace as string, providerSessionId: row.provider_session_id as string | null,
    chatId: -(CHAT_ID_BASE + (row.seq as number)), turns: row.turns as number,
    createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  });
  const find = (moduleId: string, key: string, agentId: string) =>
    db.one("SELECT * FROM module_conversations WHERE module_id=? AND key=? AND agent_id=?", moduleId, key, agentId);
  return {
    get(moduleId, key, agentId) {
      const row = find(moduleId, key, agentId);
      return row ? record(row) : null;
    },
    byChatId(chatId) {
      const seq = -chatId - CHAT_ID_BASE;
      if (!Number.isSafeInteger(seq) || seq <= 0) return null;
      const row = db.one("SELECT * FROM module_conversations WHERE seq=?", seq);
      return row ? record(row) : null;
    },
    ensure(moduleId, key, options, now = Date.now()) {
      if (!moduleId || !key || !options.agentId.trim() || !options.model.trim() || !isAbsolute(options.workspace) ||
          !engineIds.includes(options.engine)) throw new StateError("INVALID_MODULE_CONVERSATION");
      return db.atomic(() => {
        const existing = find(moduleId, key, options.agentId);
        if (existing) return record(existing);
        db.exec(`INSERT INTO module_conversations(module_id,key,agent_id,session_id,engine,model,workspace,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?)`, moduleId, key, options.agentId, randomUUID(), options.engine, options.model,
        options.workspace, now, now);
        return record(find(moduleId, key, options.agentId)!);
      });
    },
    setProviderSessionId(sessionId, providerSessionId) {
      if (!providerSessionId.trim()) throw new StateError("INVALID_PROVIDER_SESSION_ID");
      return db.exec(`UPDATE module_conversations SET provider_session_id=?
        WHERE session_id=? AND (provider_session_id IS NULL OR provider_session_id=?)`,
      providerSessionId, sessionId, providerSessionId) > 0;
    },
    setModel(sessionId, model, now = Date.now()) {
      if (!model.trim()) throw new StateError("INVALID_MODULE_CONVERSATION");
      return db.exec("UPDATE module_conversations SET model=?,updated_at=? WHERE session_id=?", model, now, sessionId) > 0;
    },
    turned(sessionId, now = Date.now()) {
      db.exec("UPDATE module_conversations SET turns=turns+1,updated_at=? WHERE session_id=?", now, sessionId);
    },
    moveWorkspace(sessionId, workspace, now = Date.now()) {
      if (!isAbsolute(workspace)) throw new StateError("INVALID_MODULE_CONVERSATION");
      return db.exec("UPDATE module_conversations SET workspace=?,provider_session_id=NULL,updated_at=? WHERE session_id=?",
        workspace, now, sessionId) > 0;
    },
  };
}
