import type { Json } from "../domain.js";
import type { ModuleJobStore } from "../ports.js";
import { Connection, StateError } from "./database.js";

/** Module jobs (`ctx.schedule`): one row per (module, key); a module never reaches another module's rows. */
export function moduleJobStore(db: Connection): ModuleJobStore {
  const record = (row: Record<string, unknown>) => ({
    moduleId: row.module_id as string, key: row.key as string, dueAt: row.due_at as number,
    payload: JSON.parse(row.payload as string) as Json,
  });
  return {
    put(moduleId, key, dueAt, payload, now = Date.now()) {
      if (!moduleId || !key) throw new StateError("INVALID_MODULE_JOB");
      if (!Number.isSafeInteger(dueAt) || dueAt < 0) throw new StateError("INVALID_MODULE_JOB_TIME");
      const text = JSON.stringify(payload);
      if (text === undefined) throw new StateError("INVALID_MODULE_JOB_PAYLOAD");
      db.exec(`INSERT INTO module_jobs(module_id,key,due_at,payload,created_at) VALUES(?,?,?,?,?)
        ON CONFLICT(module_id,key) DO UPDATE SET due_at=excluded.due_at,payload=excluded.payload`,
      moduleId, key, dueAt, text, now);
    },
    cancel(moduleId, key) {
      return db.exec("DELETE FROM module_jobs WHERE module_id=? AND key=?", moduleId, key) > 0;
    },
    list(moduleId) {
      return db.all("SELECT * FROM module_jobs WHERE module_id=? ORDER BY due_at,key", moduleId).map(record);
    },
    takeDue(moduleId, now) {
      // Delete and return in one transaction: a crash after this point never re-fires the job (at most once).
      return db.atomic(() => {
        const rows = db.all("SELECT * FROM module_jobs WHERE module_id=? AND due_at<=? ORDER BY due_at,key", moduleId, now);
        db.exec("DELETE FROM module_jobs WHERE module_id=? AND due_at<=?", moduleId, now);
        return rows.map(record);
      });
    },
  };
}
