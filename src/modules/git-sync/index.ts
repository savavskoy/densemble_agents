import { join } from "node:path";
import { z } from "zod";
import {
  ModuleError, withActivity,
  type AbilityCall, type AbilityResult, type CoreOffer, type Json, type ModuleCheck, type ModuleContext, type ModuleDefinition,
  type ModuleInstance, type ModuleReason,
} from "../core-api.js";
import { checkGitVersion, createGit, GitError, resolveTool, toolDirWritable, writeKnownHosts } from "./git.js";
import { createNotices, type WorkspaceView } from "./notices.js";
import {
  checkKey, gitSyncSchema, knownHostsInsideWorkspace, moduleSettings, validateWorkspaces, type GitSyncConfig, type ResolvedWorkspace,
  type WorkspaceResult,
} from "./settings.js";
import { readState, StateStore, type WorkspaceRecord } from "./state.js";
import { createWorker, type Timers, type Worker, type WorkerOptions } from "./worker.js";

/** Workspace ↔ Git repository sync (spec 008). Everything Git-specific lives in this folder. */

export const RESUME_WAIT_MS = 3 * 60_000;
export const NOTICE_INTERVAL_MS = 60_000;

const settingsFix = "Виправте modules.git-sync.settings у config.local.json і виконайте make restart.";
const keyFix = "Перевірте файл ключа з keyPath: він має існувати, бути звичайним файлом (не посиланням) з правами 600 " +
  "(chmod 600 <файл>); синхронізація перевіряє його знову кожен інтервал.";
const networkFix = "Densemble повторює спробу кожен інтервал; якщо не минає — перевірте мережу сервера і доступність GitHub.";
const internal = (cause: string): ModuleReason => ({ cause, fix: "Нічого робити не треба; якщо повторюється — перевірте журнал (make doctor) і повідомте розробнику." });

export const REASONS: Readonly<Record<string, ModuleReason>> = {
  GIT_SYNC_IN_STEP: { cause: "Workspace синхронізовано з репозиторієм.", fix: "Нічого робити не треба." },
  GIT_SYNC_STARTING: { cause: "Синхронізація запускається.", fix: "Зачекайте хвилину." },
  GIT_SYNC_WORKSPACE_UNKNOWN: { cause: "У налаштуваннях git-sync указано workspace, якого немає у workspaces[] конфігурації.", fix: settingsFix },
  GIT_SYNC_REPOSITORY_INVALID: { cause: "Адреса репозиторію не є SSH-адресою виду git@github.com:власник/репозиторій.git.", fix: settingsFix },
  GIT_SYNC_BRANCH_INVALID: { cause: "Назва гілки некоректна.", fix: settingsFix },
  GIT_SYNC_KEY_MISSING: { cause: "Файл ключа доступу до репозиторію не знайдено.", fix: keyFix },
  GIT_SYNC_KEY_UNREADABLE: { cause: "Файл ключа доступу не читається або його шлях містить недопустимі символи.", fix: keyFix },
  GIT_SYNC_KEY_PERMISSIONS: { cause: "Файл ключа доступний іншим користувачам або є символьним посиланням.", fix: keyFix },
  GIT_SYNC_KEY_INSIDE_WORKSPACE: { cause: "Файл ключа лежить усередині workspace або службових папок Densemble — агенти могли б його прочитати.",
    fix: "Перенесіть ключ за межі workspace (наприклад, /state/keys/), оновіть keyPath і виконайте make restart." },
  GIT_SYNC_KEY_READ_ONLY: { cause: "Ключ має доступ лише на читання: зміни з репозиторію приходять, але зміни агентів не надсилаються.",
    fix: "У GitHub → Settings → Deploy keys увімкніть для цього ключа «Allow write access»." },
  GIT_SYNC_FOLDER_MISSING: { cause: "Папки workspace немає.", fix: "Створіть папку workspace (порожню — тоді Densemble клонує репозиторій) і виконайте make restart." },
  GIT_SYNC_FOLDER_NOT_REPOSITORY: { cause: "Папка workspace не порожня і не є клоном репозиторію; Densemble її не чіпає.",
    fix: "Перенесіть вміст папки в інше місце (або клонуйте репозиторій у неї вручну) і виконайте make restart." },
  GIT_SYNC_CONFIG_MISMATCH: { cause: "Папка workspace — клон іншого репозиторію або на іншій гілці, ніж у налаштуваннях.",
    fix: "Виправте repository/branch у налаштуваннях або папку workspace, потім make restart.", urgent: true },
  GIT_SYNC_REPOSITORY_CONFIG_UNSAFE: { cause: "Налаштування Git у папці workspace можуть запускати сторонні програми; синхронізацію зупинено.",
    fix: "Приберіть із .git/config секції filter, include, url, alias, core.hooksPath тощо (або клонуйте репозиторій наново) і виконайте make restart.",
    urgent: true },
  GIT_SYNC_HISTORY_REWRITTEN: { cause: "Історію репозиторію переписано (force push або видалення гілки); синхронізацію поставлено на паузу.",
    fix: "Скажіть агенту „віднови синхронізацію <workspace>“ — локальні зміни буде покладено поверх нової історії.", urgent: true },
  GIT_SYNC_CLONE_FAILED: { cause: "Не вдалося клонувати репозиторій у порожню папку workspace.",
    fix: "Перевірте адресу репозиторію, гілку і deploy key; Densemble повторює спробу кожен інтервал." },
  GIT_SYNC_UNREACHABLE: { cause: "Немає зв'язку з сервером репозиторію.", fix: networkFix },
  GIT_SYNC_AUTH_FAILED: { cause: "GitHub не прийняв ключ доступу або репозиторій не знайдено.",
    fix: "Додайте публічний ключ як Deploy key цього репозиторію (з правом запису) і перевірте адресу репозиторію." },
  GIT_SYNC_HOST_KEY_MISMATCH: { cause: "Ключ сервера репозиторію не збігається з відомим — можливий перехоплювач або інший сервер.",
    fix: "Не обходьте перевірку. Для не-GitHub сервера вкажіть knownHostsPath із його ключем і виконайте make restart." },
  GIT_SYNC_KNOWN_HOSTS_INVALID: { cause: "Файл knownHostsPath не читається або не є звичайним файлом.", fix: settingsFix, urgent: true },
  GIT_SYNC_TIMEOUT: { cause: "Операція Git не завершилася вчасно.", fix: networkFix },
  GIT_SYNC_PUSH_RACE: { cause: "Репозиторій кілька разів поспіль змінювався під час надсилання змін.", fix: "Нічого робити не треба: Densemble повторить спробу наступного інтервалу." },
  GIT_SYNC_NON_FAST_FORWARD: { cause: "Репозиторій змінився під час надсилання; зміни буде зведено й надіслано повторно.", fix: "Нічого робити не треба." },
  GIT_SYNC_WAITING_FOR_RUN: { cause: "Синхронізація довго чекає, поки агент завершить роботу в цьому workspace.",
    fix: "Перевірте /status: якщо запит агента завис, зупиніть його (/stop); синхронізація продовжиться сама." },
  GIT_SYNC_CONFLICT_COPY: { cause: "Зміна агента конфліктувала зі свіжішою зміною в репозиторії; версію агента збережено в копії поруч.",
    fix: "Нічого робити не треба: агента попрошено звести зміни." },
  GIT_SYNC_CONFLICT_UNMERGED: { cause: "Копію конфлікту не вдалося звести автоматично.",
    fix: "Попросіть агента звести файл із копією і видалити копію, або зробіть це самі на GitHub." },
  GIT_SYNC_MERGE_REQUESTED: { cause: "Агента попрошено звести копію конфлікту.", fix: "Нічого робити не треба." },
  GIT_SYNC_MERGED: { cause: "Копію конфлікту зведено і видалено.", fix: "Нічого робити не треба." },
  GIT_SYNC_SECRETS_HELD_BACK: { cause: "Файли, схожі на секрети, не надсилаються в репозиторій і лишаються лише на сервері.",
    fix: "Приберіть секрет із файлу або перенесіть файл за межі workspace." },
  GIT_SYNC_STASH_CONFLICT: { cause: "Відкладені файли-секрети не вдалося повернути після зведення змін; вони збережені в схованці Git " +
    "(densemble-holdback), синхронізацію зупинено до їх повернення.",
    fix: "Адміністратор: у папці workspace git stash list, поверніть запис densemble-holdback вручну (git stash pop) і розв'яжіть конфлікт; " +
      "Densemble повторює спробу кожен інтервал.", urgent: true },
  GIT_SYNC_REPOSITORY_STATE_UNEXPECTED: { cause: "У репозиторії workspace незавершене зведення змін (rebase чи merge), яке почав не Densemble; " +
    "Densemble його не продовжує і не скасовує, синхронізацію поставлено на паузу.",
    fix: "Адміністратор: у папці workspace перевірте git status і завершіть або скасуйте операцію вручну (git rebase --abort / git merge --abort); " +
      "синхронізація продовжиться сама.", urgent: true },
  GIT_SYNC_REBASE_STUCK: { cause: "Densemble не зміг завершити чи скасувати власне зведення змін; агентів у цей workspace не пускає, доки його не перезапустять.",
    fix: "Виконайте make restart; якщо повторюється — перевірте git status у папці workspace і журнал (make doctor).", urgent: true },
  GIT_SYNC_SECRET_IN_HISTORY: { cause: "У локальних комітах, які мали піти в репозиторій, є файл, схожий на секрет; надсилання зупинено, нічого не надіслано.",
    fix: "Адміністратор: приберіть ці файли з локальних комітів (наприклад, git reset --soft до останнього надісланого коміту, " +
      "вилучіть файл і закомітьте знову); синхронізація продовжиться сама.", urgent: true },
  GIT_SYNC_PATH_OUTSIDE_WORKSPACE: { cause: "Папка в workspace є посиланням назовні; Densemble не записує й не видаляє файли за межами workspace.",
    fix: "Приберіть символьне посилання на папку поза workspace; Densemble повторює спробу кожен інтервал." },
  GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE: { cause: "Файл knownHostsPath лежить усередині workspace — агенти могли б підмінити ключі сервера.",
    fix: "Перенесіть файл за межі всіх workspace, оновіть knownHostsPath і виконайте make restart.", urgent: true },
  GIT_SYNC_TOOL_PATH_WRITABLE: { cause: "Папка з git або ssh, які використовує синхронізація, доступна сервісу на запис — хтось міг би підмінити програму.",
    fix: "Переконайтеся, що агенти не можуть писати в цю папку (типово для Homebrew на macOS це прийнятно)." },
  GIT_SYNC_FORBIDDEN_ARGS: { cause: "Densemble відмовився виконати небезпечну команду Git (примусове надсилання чи видалення).",
    fix: "Нічого робити не треба; повідомте розробнику, якщо повторюється." },
  GIT_SYNC_GIT_MISSING: { cause: "Git не встановлено або його не знайдено в PATH.",
    fix: "Встановіть git версії 2.34 або новішої (macOS: xcode-select --install або brew install git) і виконайте make restart.", urgent: true },
  GIT_SYNC_GIT_TOO_OLD: { cause: "Версія Git застара (потрібна 2.34 або новіша).", fix: "Оновіть git (brew install git) і виконайте make restart.", urgent: true },
  GIT_SYNC_GIT_READY: { cause: "Git доступний.", fix: "Нічого робити не треба." },
  GIT_SYNC_KEY_READY: { cause: "Файл ключа на місці з правильними правами.", fix: "Нічого робити не треба." },
  GIT_SYNC_NOTICES_VIA_COORDINATOR: { cause: "Сповіщення синхронізації йдуть у чат координатора.", fix: "Нічого робити не треба." },
  GIT_SYNC_NOTICES_UNAVAILABLE: { cause: "Координатора не налаштовано: про конфлікти й збої синхронізації ніхто не дізнається.",
    fix: "Вкажіть coordinatorAgentId у config.local.json і виконайте make restart." },
  GIT_SYNC_SERVICE_NOT_RUNNING: { cause: "Стан синхронізації давно не оновлювався — сервіс не працює.", fix: "Запустіть сервіс (make start) і перевірте знову." },
  GIT_SYNC_NOT_PAUSED: { cause: "Синхронізація цього workspace не на паузі через переписану історію.", fix: "Нічого відновлювати не треба." },
  GIT_SYNC_RESUME_PENDING: { cause: "Відновлення синхронізації ще триває.", fix: "Перевірте стан трохи згодом (git-sync_status)." },
  GIT_SYNC_OWNER_ONLY: { cause: "Керувати синхронізацією може лише власник.", fix: "Попросіть власника." },
  GIT_SYNC_ABILITY_UNKNOWN: internal("Невідома дія модуля git-sync."),
  GIT_SYNC_RECOVERED: internal("Після аварійної зупинки Densemble відновив незавершену операцію Git у workspace."),
  GIT_SYNC_CYCLE_DONE: { cause: "Цикл синхронізації завершено.", fix: "Нічого робити не треба." },
  GIT_SYNC_PULLED: { cause: "Отримано зміни з репозиторію.", fix: "Нічого робити не треба." },
  GIT_SYNC_GIT_FAILED: { cause: "Операція Git завершилася помилкою.", fix: networkFix },
  GIT_SYNC_ABORTED: internal("Операцію Git перервано зупинкою сервісу."),
  GIT_SYNC_CYCLE_FAILED: internal("Цикл синхронізації завершився внутрішньою помилкою."),
  GIT_SYNC_STATE_INVALID: internal("Внутрішня помилка стану синхронізації."),
  GIT_SYNC_STATE_WRITE_FAILED: { cause: "Не вдалося записати файл стану синхронізації.", fix: "Перевірте вільне місце і права на папку даних Densemble." },
  GIT_SYNC_NOTICE_SENT: { cause: "Власнику надіслано сповіщення синхронізації.", fix: "Нічого робити не треба." },
  GIT_SYNC_NOTICES_FAILED: internal("Не вдалося обробити сповіщення синхронізації."),
  GIT_SYNC_NOTICES_WRITE_FAILED: { cause: "Не вдалося записати журнал сповіщень синхронізації.", fix: "Перевірте вільне місце і права на папку даних Densemble." },
};

/** Ability errors: fixed code and an English message for the agent (no paths, no content). */
const MESSAGES: Record<string, string> = {
  GIT_SYNC_OWNER_ONLY: "Git sync is managed only by the owner.",
  GIT_SYNC_WORKSPACE_UNKNOWN: "No synced workspace has this id; call git-sync_status for the list.",
  GIT_SYNC_NOT_PAUSED: "This workspace is not paused for a rewritten history; there is nothing to resume.",
  GIT_SYNC_RESUME_PENDING: "The resume cycle is still running; check git-sync_status in a few minutes.",
};
const refuse = (code: string, message = MESSAGES[code] ?? "The git-sync module refused the request."): AbilityResult => ({ ok: false, code, message });

/** Test seam: everything else is the production path. */
export interface GitSyncSeam {
  checkGitVersion?: typeof checkGitVersion;
  /** E.g. a local bare repository in place of the configured SSH URL. */
  mapWorkspace?: (ws: ResolvedWorkspace) => ResolvedWorkspace;
  allowFileProtocol?: boolean;
  checkKey?: WorkerOptions["checkKey"];
  now?: () => number;
  timers?: Timers;
  resumeWaitMs?: number;
  resolveTool?: typeof resolveTool;
}

export const module: ModuleDefinition<GitSyncConfig, undefined> = {
  id: "git-sync",
  version: "1.0.0",
  settings: gitSyncSchema,
  abilities: withActivity([
    { name: "git-sync_status", description: "Sync state of each synced workspace: repository, branch, state, code with cause and fix, " +
      "last success, open conflict copies, held-back files.",
    input: z.object({ workspace: z.string().trim().min(1).max(64).optional() }).strict(), readOnly: true },
    { name: "git-sync_resume", description: "Resume a workspace paused because the repository history was rewritten: local work is " +
      "replayed on top of the new history and pushed.",
    input: z.object({ workspace: z.string().trim().min(1).max(64) }).strict() },
  ], { "git-sync_status": "Перевіряю синхронізацію", "git-sync_resume": "Відновлюю синхронізацію" }),
  reasons: REASONS,
  // Shape only (the schema): a bad workspace entry fails that workspace at start, never the module (FR-003).
  prepare: (settings) => ({ ok: true, settings }),
  doctor: (settings, core, dataPath) => gitSyncDoctor(settings, core, dataPath),
  start: (ctx) => startGitSync(ctx),
};

const STATE_FILE = "state.json";

/** Doctor lines (service may be stopped): git, notices, per workspace key and last known state from `state.json`. */
export async function gitSyncDoctor(settings: GitSyncConfig, core: CoreOffer, dataPath: string,
  seam: Pick<GitSyncSeam, "checkGitVersion" | "now" | "resolveTool"> = {}): Promise<ModuleCheck[]> {
  const version = await (seam.checkGitVersion ?? checkGitVersion)();
  const checks: ModuleCheck[] = [
    version.ok ? { component: "git-sync-git", ready: true, code: "GIT_SYNC_GIT_READY", detail: version.version }
      : { component: "git-sync-git", ready: false, code: version.code },
    core.canNotifyOwner ? { component: "git-sync-notices", ready: true, code: "GIT_SYNC_NOTICES_VIA_COORDINATOR" }
      : { component: "git-sync-notices", ready: false, code: "GIT_SYNC_NOTICES_UNAVAILABLE" },
  ];
  // S10: a warning only (Homebrew's folder is usually the owner's): someone able to write there could swap the binary.
  const ssh = await (seam.resolveTool ?? resolveTool)("ssh");
  for (const [name, path] of [["git", version.ok ? version.path : undefined], ["ssh", ssh]] as const) {
    if (path && await toolDirWritable(path)) checks.push({ component: `git-sync-${name}-path`, ready: true, code: "GIT_SYNC_TOOL_PATH_WRITABLE", detail: path });
  }
  const hosts = moduleSettings(settings, core).knownHostsPath;
  if (hosts && knownHostsInsideWorkspace(hosts, core)) {
    checks.push({ component: "git-sync-known-hosts", ready: false, code: "GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE" });
  }
  const state = await readState(join(dataPath, STATE_FILE));
  const now = (seam.now ?? Date.now)();
  const results = validateWorkspaces(settings, core);
  const fresh = 3 * Math.max(0, ...results.map((ws) => ws.ok ? ws.intervalMs : 0));
  for (const ws of results) {
    if (!ws.ok) {
      checks.push({ component: `git-sync:${ws.id}`, ready: false, code: ws.code });
      continue;
    }
    const key = await checkKey(ws.keyPath);
    checks.push({ component: `git-sync-key:${ws.id}`, ready: key.ok, code: key.ok ? "GIT_SYNC_KEY_READY" : key.code });
    const record = state.workspaces[ws.id];
    const detail = `${ws.repository} (${ws.branch})${record?.lastSuccessAt ? `, last success ${new Date(record.lastSuccessAt).toISOString()}` : ""}`;
    if (!record || now - state.updatedAt > fresh) {
      checks.push({ component: `git-sync:${ws.id}`, ready: false, code: "GIT_SYNC_SERVICE_NOT_RUNNING", detail });
    } else checks.push({ component: `git-sync:${ws.id}`, ready: record.state === "in-step", code: record.code, detail });
  }
  return checks;
}

const plural = (count: number, one: string, few: string, many: string) => {
  const ten = count % 10;
  const hundred = count % 100;
  if (ten === 1 && hundred !== 11) return one;
  return ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14) ? few : many;
};
const SHORT: Record<string, string> = {
  GIT_SYNC_HISTORY_REWRITTEN: "переписана історія",
  GIT_SYNC_CONFIG_MISMATCH: "інший репозиторій або гілка",
  GIT_SYNC_REPOSITORY_CONFIG_UNSAFE: "небезпечні налаштування Git",
  GIT_SYNC_UNREACHABLE: "немає зв'язку",
  GIT_SYNC_TIMEOUT: "немає зв'язку",
  GIT_SYNC_AUTH_FAILED: "ключ не прийнято",
  GIT_SYNC_KEY_READ_ONLY: "ключ лише на читання",
  GIT_SYNC_PUSH_RACE: "повториться",
};

/** `/status` fragment for one workspace, e.g. `tech: синхронізовано 12:05, 1 копія конфлікту`. */
export function statusLine(id: string, record: WorkspaceRecord | undefined, timezone: string): string {
  if (!record) return `${id}: запуск`;
  const time = (at: number) => {
    try { return new Intl.DateTimeFormat("uk-UA", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at); }
    catch { return new Date(at).toISOString().slice(11, 16); }
  };
  const copies = record.conflicts?.length ?? 0;
  const conflicts = copies > 0 ? `, ${copies} ${plural(copies, "копія", "копії", "копій")} конфлікту` : "";
  const short = SHORT[record.code] ?? (record.code.startsWith("GIT_SYNC_KEY_") ? "проблема з ключем" : record.code);
  switch (record.state) {
    case "starting": return `${id}: запуск`;
    case "syncing": return `${id}: синхронізація${conflicts}`;
    case "paused": return `${id}: пауза (${short})${conflicts}`;
    case "failing": return `${id}: збій (${short})${record.lastSuccessAt ? `, востаннє ${time(record.lastSuccessAt)}` : ""}${conflicts}`;
    default:
      return `${id}: ${record.waitingSince !== undefined ? "чекає завершення запиту" : `синхронізовано ${record.lastSuccessAt ? time(record.lastSuccessAt) : ""}`.trim()}${conflicts}`;
  }
}

export async function startGitSync(ctx: ModuleContext<GitSyncConfig>, seam: GitSyncSeam = {}): Promise<ModuleInstance<undefined>> {
  const { core, diagnostics, signal, dataPath } = ctx;
  const now = seam.now ?? Date.now;
  const version = await (seam.checkGitVersion ?? checkGitVersion)({ signal });
  if (!version.ok) throw new ModuleError(version.code, { unavailable: true });
  const settings = moduleSettings(ctx.settings, core);
  const results: WorkspaceResult[] = validateWorkspaces(ctx.settings, core).map((ws) => ws.ok && seam.mapWorkspace ? seam.mapWorkspace(ws) : ws);
  const resolved = results.filter((ws): ws is ResolvedWorkspace => ws.ok);
  // S7: a known_hosts file an agent could edit would let it swap the server's key.
  if (settings.knownHostsPath && knownHostsInsideWorkspace(settings.knownHostsPath, core)) {
    throw new ModuleError("GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE", { unavailable: true });
  }
  core.protectPaths({
    gitRoots: resolved.map((ws) => ws.root),
    secretFiles: [...Object.values(ctx.settings.workspaces).map((entry) => core.resolveFromConfig(entry.keyPath)),
      ...settings.knownHostsPath ? [settings.knownHostsPath] : []],
  });
  let knownHostsPath: string;
  try { knownHostsPath = await writeKnownHosts(dataPath, settings.knownHostsPath); }
  catch (error) { throw new ModuleError(error instanceof GitError ? error.code : "GIT_SYNC_KNOWN_HOSTS_INVALID", { unavailable: true }); }
  /** Before every cycle: the built-in file is rewritten when its content changed; an override must stay readable. */
  const checkKnownHosts = async (): Promise<{ ok: true } | { ok: false; code: string }> => {
    try { await writeKnownHosts(dataPath, settings.knownHostsPath); return { ok: true }; }
    catch (error) { return { ok: false, code: error instanceof GitError ? error.code : "GIT_SYNC_KNOWN_HOSTS_INVALID" }; }
  };
  // S10: absolute git and ssh, resolved once (`/usr/bin` first), so a planted binary earlier in PATH is never run.
  const gitPath = version.path;
  const sshPath = await (seam.resolveTool ?? resolveTool)("ssh");
  const store = await StateStore.open(join(dataPath, STATE_FILE), { diagnostics, now });
  for (const id of store.ids()) if (!(id in ctx.settings.workspaces)) await store.remove(id);
  for (const ws of results) {
    if (ws.ok) continue;
    const current = store.get(ws.id);
    await store.set(ws.id, { state: "failing", code: ws.code, since: current?.state === "failing" && current.code === ws.code ? current.since : now() });
    diagnostics.record(ws.code, { workspace: ws.id });
  }

  const names = new Map(core.workspaces.map((workspace) => [workspace.id, workspace.name]));
  const views = (): WorkspaceView[] => results.map((ws) => ({ id: ws.id, name: names.get(ws.id) ?? ws.id, record: store.get(ws.id) }));
  const notices = createNotices({ path: join(dataPath, "notices.json"), notify: core.notifyOwner, quietHours: core.quietHours,
    failureNoticeMs: settings.failureNoticeMs, reasons: REASONS, diagnostics, now });
  const evaluate = () => notices.evaluate(views());

  const workers = new Map<string, Worker>(resolved.map((ws) => [ws.id, createWorker({
    ws, store, gate: core.gate, wake: core.wakeRunChat, diagnostics, signal, now, afterCycle: evaluate, checkKnownHosts,
    git: createGit({ root: ws.root, url: ws.repository, branch: ws.branch, keyPath: ws.keyPath, dataPath, knownHostsPath, signal,
      ...(gitPath ? { gitPath } : {}), ...(sshPath ? { sshPath } : {}),
      ...(seam.allowFileProtocol ? { allowFileProtocol: true } : {}) }),
    ...(seam.timers ? { timers: seam.timers } : {}),
    ...(seam.checkKey ? { checkKey: seam.checkKey } : {}),
  })]));
  const unsubscribe = core.gate.onRunEnded((run) => { for (const worker of workers.values()) worker.runEnded(run); });
  const timers = seam.timers ?? { setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms).unref(),
    clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout) };
  let noticeTimer: unknown;
  let stopped = false;
  const tick = () => {
    if (!stopped) noticeTimer = timers.setTimeout(() => { void evaluate(); tick(); }, NOTICE_INTERVAL_MS);
  };
  tick();
  // Started before this returns: each first cycle queues its exclusive hold before any run can enter the root, so
  // leftovers of a crash (Densemble's own rebase, the hold-back stash) are settled before agents touch the folder.
  for (const worker of workers.values()) worker.start();
  ctx.run(() => evaluate());

  function row(id: string): Record<string, Json> {
    const ws = results.find((candidate) => candidate.id === id)!;
    const record = store.get(id);
    const entry = ctx.settings.workspaces[id]!;
    const code = record?.code ?? "GIT_SYNC_STARTING";
    return {
      workspace: id, name: names.get(id) ?? id,
      repository: ws.ok ? ws.repository : entry.repository, branch: ws.ok ? ws.branch : entry.branch ?? "main",
      state: record?.state ?? "starting", code, cause: REASONS[code]?.cause ?? null, fix: REASONS[code]?.fix.replaceAll("<workspace>", id) ?? null,
      lastSuccessAt: record?.lastSuccessAt ? new Date(record.lastSuccessAt).toISOString() : null,
      ...(record?.waitingSince ? { waitingSince: new Date(record.waitingSince).toISOString() } : {}),
      ...(record?.conflicts?.length ? { conflicts: record.conflicts.map(({ file, copy, state }) => ({ file, copy, state })) } : {}),
      ...(record?.heldBack?.length ? { heldBack: record.heldBack.map((held) => held.path) } : {}),
      ...(record?.backups?.length ? { backups: record.backups } : {}),
    };
  }

  async function resume(id: string, call: AbilityCall): Promise<AbilityResult> {
    const worker = workers.get(id);
    if (!worker) return refuse("GIT_SYNC_NOT_PAUSED");
    if (store.get(id)?.code !== "GIT_SYNC_HISTORY_REWRITTEN") return refuse("GIT_SYNC_NOT_PAUSED");
    let timer: unknown;
    const timeout = new Promise<"timeout">((resolve) => { timer = timers.setTimeout(() => resolve("timeout"), seam.resumeWaitMs ?? RESUME_WAIT_MS); });
    const aborted = new Promise<"timeout">((resolve) => {
      if (call.signal.aborted) resolve("timeout");
      call.signal.addEventListener("abort", () => resolve("timeout"), { once: true });
    });
    const outcome = await Promise.race([worker.trigger({ adoptRewrite: true }), timeout, aborted]);
    timers.clearTimeout(timer);
    if (outcome === "timeout") return refuse("GIT_SYNC_RESUME_PENDING");
    const record = outcome ?? store.get(id);
    const state = record?.state ?? "starting";
    const code = record?.code ?? "GIT_SYNC_STARTING";
    const message = state === "in-step"
      ? "Sync resumed: local work was replayed on top of the new history and pushed."
      : `The resume cycle ran, but the workspace is ${state} (${code}); see git-sync_status for the cause and fix.`;
    return { ok: true, state, code, message };
  }

  return {
    async invoke(name, args, call) {
      if (!call.owner) return refuse("GIT_SYNC_OWNER_ONLY");
      const workspace = (args as { workspace?: string }).workspace;
      if (workspace !== undefined && !(workspace in ctx.settings.workspaces)) return refuse("GIT_SYNC_WORKSPACE_UNKNOWN");
      switch (name) {
        case "git-sync_status":
          return { ok: true, workspaces: results.filter((ws) => workspace === undefined || ws.id === workspace).map((ws) => row(ws.id)) };
        case "git-sync_resume": return resume(workspace!, call);
        default: return refuse("GIT_SYNC_ABILITY_UNKNOWN", "Unknown git-sync ability.");
      }
    },
    status() {
      return results.map((ws) => statusLine(ws.id, store.get(ws.id), core.quietHours.timezone)).join(" · ") || undefined;
    },
    async stop() {
      stopped = true;
      unsubscribe();
      if (noticeTimer !== undefined) timers.clearTimeout(noticeTimer);
      await Promise.all([...workers.values()].map((worker) => worker.stop()));
      await store.save();
    },
  };
}
