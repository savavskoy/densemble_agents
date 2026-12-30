import { R2_SECRET_ACCESS_KEY, R2_SECRET_ACCESS_KEY_ID } from "../media/r2/index.js";
import type { KnownAccount, SetupDeps } from "./types.js";
import { secretName } from "./types.js";

interface Spec { required: string[]; optional: string[]; command: string; expiry?: string }

const SPECS: Readonly<Record<string, Spec>> = {
  telegram: { required: ["bot_token", "channel"], optional: ["reader_api_id", "reader_api_hash", "reader_session"], command: "telegram" },
  threads: { required: ["access_token", "user_id", "token_issued_at", "token_expires_at"], optional: ["app_id", "app_secret"], command: "threads", expiry: "token_expires_at" },
  instagram: { required: ["access_token", "user_id", "token_issued_at", "token_expires_at", "account_type"], optional: ["app_id", "app_secret"], command: "instagram", expiry: "token_expires_at" },
  youtube: { required: ["youtube_refresh_token", "client_id", "client_secret", "channel_id"], optional: ["refresh_expires_at"], command: "youtube" },
  tiktok: { required: ["tiktok_refresh_token", "client_key", "client_secret", "open_id", "scope"], optional: [], command: "tiktok" },
  linkedin: { required: ["access_token", "person_id"], optional: ["expires_at", "client_id", "client_secret"], command: "linkedin", expiry: "expires_at" },
};
const DAY_MS = 86_400_000;
/** One unmistakable secret per network, used to guess accounts from names alone. */
const MARKERS: Readonly<Record<string, string>> = { bot_token: "telegram", token_expires_at: "threads", person_id: "linkedin", account_type: "instagram",
  youtube_refresh_token: "youtube", tiktok_refresh_token: "tiktok" };
/** Instagram stores every Threads secret name too, so its own marker wins over Threads'. */
const OVERRIDES: Readonly<Record<string, string>> = { account_type: "instagram" };

/** Without a config, accounts are guessed from `<accountId>_<marker>` names (account ids have no underscore). */
function inferAccounts(names: readonly string[]): KnownAccount[] {
  const found: KnownAccount[] = [];
  for (const secret of names) {
    for (const [marker, network] of Object.entries(MARKERS)) {
      if (!secret.endsWith(`_${marker}`)) continue;
      const id = secret.slice(0, -marker.length - 1);
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) continue;
      const known = found.find((a) => a.id === id);
      if (known === undefined) found.push({ id, network });
      else if (OVERRIDES[marker] === network) known.network = network;
    }
  }
  return found;
}

/** `social-setup status`: names only, never values; expiry timestamps (not secret) are shown as days left. */
export async function showStatus(deps: SetupDeps): Promise<void> {
  const { out } = deps;
  const present = new Set(await deps.secrets.names());
  out.line(`Файл секретів: ${deps.secrets.path}`);
  out.line("Це лише локальна перевірка наявності секретів, не перевірка доступу. Для мереж і дозволів виконайте social_health.");
  const configured = deps.knownAccounts !== undefined && deps.knownAccounts.length > 0;
  const accounts = configured ? deps.knownAccounts as readonly KnownAccount[] : inferAccounts([...present]);
  if (!configured) out.line("Облікові записи визначено за назвами секретів (вкажіть --config, щоб побачити й ті, що ще не підключені).");

  let problems = 0;
  for (const account of accounts) {
    const spec = SPECS[account.network];
    out.line("");
    out.line(`Обліковий запис ${account.id} (${account.network})${account.displayName === undefined ? "" : `, ${account.displayName}`}`);
    if (spec === undefined) { out.line("  Для цієї мережі команди підключення немає."); continue; }
    const has = (n: string): boolean => present.has(secretName(account.id, n));
    const missing = spec.required.filter((n) => !has(n));
    for (const n of spec.required) out.line(`  ${has(n) ? "є      " : "НЕМАЄ  "} ${secretName(account.id, n)}`);
    for (const n of spec.optional) out.line(`  ${has(n) ? "є      " : "немає  "} ${secretName(account.id, n)} (необов'язково)`);
    if (account.network === "telegram") {
      const reader = ["reader_api_id", "reader_api_hash", "reader_session"].map(has);
      if (!reader.every(Boolean)) {
        out.line(`  Історія/статистика: підключіть запасний акаунт командою social-setup telegram ${account.id}, або імпортуйте Telegram Desktop JSON.`);
        if (reader.some(Boolean)) { out.line("  Читач налаштовано не повністю: потрібні api_id, api_hash і session разом."); problems += 1; }
      }
    }
    if (spec.expiry !== undefined) {
      const raw = await deps.secrets.get(secretName(account.id, spec.expiry));
      const at = Number(raw);
      if (raw !== undefined && Number.isFinite(at) && at > 0) {
        const days = Math.floor((at - deps.clock.now()) / DAY_MS);
        out.line(days < 0 ? "  Строк дії доступу минув." : `  Доступ дійсний ще ${days} дн.`);
        if (days <= 7) { problems += 1; out.line(`  Поновіть доступ: social-setup ${spec.command} ${account.id} (параметри callback — у Setup).`); }
      } else {
        problems += 1;
        out.line(`  Строк доступу невідомий або некоректний. Виконайте: social-setup ${spec.command} ${account.id}`);
      }
    }
    if (missing.length > 0) { problems += 1; out.line(`  Виконайте: social-setup ${spec.command} ${account.id}`); }
  }
  out.line("");
  const r2Missing = [R2_SECRET_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY].filter((n) => !present.has(n));
  out.line(`Сховище R2 (спільне): ${r2Missing.length === 0 ? "ключі є" : `немає ${r2Missing.join(", ")}`}`);
  if (r2Missing.length > 0) out.line("  Потрібне для Threads і Instagram (медіа за посиланням). Виконайте: social-setup r2");
  if (!deps.knownMediaStore?.endpoint || !deps.knownMediaStore.bucket) {
    problems += 1;
    out.line("  Endpoint/bucket не перевірено: вкажіть --config, налаштуйте mediaStore за виводом social-setup r2, потім social_health.");
  }
  for (const network of Object.keys(SPECS)) {
    if (!accounts.some((a) => a.network === network)) out.line(`${network}: не налаштовано. Виконайте social-setup ${network} <accountId>; кроки — у Setup.`);
  }
  if (accounts.length === 0) out.line("Облікових записів не знайдено.");
  else if (problems === 0 && r2Missing.length === 0) out.line("Усе потрібне на місці.");
}
