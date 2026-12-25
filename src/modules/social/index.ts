import type { SocialApi, PostOutcome, TrackedLinks } from "./api.js";
import { createBuiltinRegistries } from "./connectors/builtin.js";
import { abilities, invokeAbility } from "./abilities.js";
import { SocialService } from "./core/service.js";
import { ScheduledOperations } from "./core/operations.js";
import { reasons } from "./model/reasons.js";
import type { PostRecord } from "./core/store.js";
import type { ModuleContext, ModuleDefinition, ModuleInstance } from "../core-api.js";
import { socialSettingsSchema, type SocialSettings } from "./settings.js";

const outcome = (record: PostRecord): PostOutcome => ({
  id: record.id, account: record.account, network: record.network, state: record.state, at: record.dueAt, url: record.url,
  code: record.code, scheduledBy: record.scheduledBy,
  comment: record.comment !== null ? { state: record.comment.state, code: record.comment.code }
    : record.post.firstComment === undefined ? null : { state: "pending", code: null },
});

export function createApi(service: SocialService): SocialApi {
  return {
    check: (account, post, options) => service.check(account, post, options.workspace, false),
    preview: (account, post, options) => service.preview(account, post, options.workspace, false, options.directory,
      { ...(options.name === undefined ? {} : { name: options.name }), ...(options.at === undefined ? {} : { at: options.at }) }),
    schedule: async (request) => {
      const { post, duplicate, warnings } = await service.schedule({ account: request.account, post: request.post, at: request.at,
        by: `module:${request.by}`, scope: null, workspace: request.workspace, anywhere: false });
      return { id: post.id, state: post.state, duplicate, warnings };
    },
    accounts: () => service.accountList().map((account) => ({ id: account.id, network: account.network,
      displayName: account.displayName, permittedAgents: [...account.permittedAgents], firstComment: service.publishesFirstComment(account) })),
    outcomes: (filter = {}) => {
      if (filter.ids !== undefined) return filter.ids.flatMap((id) => service.get(id) ?? []).map(outcome);
      return service.list({ ...(filter.account === undefined ? {} : { accounts: [filter.account] }),
        ...(filter.state === undefined ? {} : { state: filter.state }), limit: filter.limit ?? 50 }).map(outcome);
    },
  };
}

/** The optional `analytics` module offers tracked links when what it provides has a `shorten` function (spec 011). */
export function trackedLinksOf(provided: unknown): TrackedLinks | undefined {
  const candidate = provided as { shorten?: unknown } | null | undefined;
  return typeof candidate?.shorten === "function" ? candidate as TrackedLinks : undefined;
}

export const module: ModuleDefinition<SocialSettings, SocialApi> = {
  id: "social",
  version: "0.1.0",
  settings: socialSettingsSchema,
  abilities,
  instructions: true,
  optionalRequires: ["analytics"],
  reasons,
  async start(context: ModuleContext<SocialSettings>): Promise<ModuleInstance<SocialApi>> {
    const operations = new ScheduledOperations(context.schedule, (code) => context.diagnostics.record(code));
    const { networks, mediaStores } = createBuiltinRegistries(context.dataPath, {
      waitUntil: operations.waitUntil, deadline: operations.deadline,
    }, (code, metadata) => context.diagnostics.record(code, metadata));
    const service = new SocialService({
      settings: context.settings, dataPath: context.dataPath, schedule: operations.schedule, core: context.core,
      chat: context.chat, diagnostics: context.diagnostics, networks, mediaStores,
      deadline: operations.deadline,
      trackedLinks: () => trackedLinksOf(context.optional<unknown>("analytics")),
    });
    service.start();
    const abort = () => { void operations.stop(); };
    context.signal.addEventListener("abort", abort, { once: true });
    return {
      provides: createApi(service),
      invoke: (name, args, call) => operations.run(() => invokeAbility(service, name, args, call)),
      status: () => service.status(),
      async stop() {
        context.signal.removeEventListener("abort", abort);
        await operations.stop();
        service.stop();
      },
    };
  },
};
