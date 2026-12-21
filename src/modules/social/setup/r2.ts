import { createR2Factory, r2OptionsSchema, R2_SECRET_ACCESS_KEY, R2_SECRET_ACCESS_KEY_ID, r2Reasons } from "../media/r2/index.js";
import { askOrKeep, confirm, nonEmpty } from "./common.js";
import type { SetupDeps } from "./types.js";
import { SetupError } from "./types.js";

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** `social-setup r2`: store keys (global, not per account), then run the store's own check. */
export async function setupR2(deps: SetupDeps): Promise<void> {
  const { out } = deps;
  out.line("Підключення тимчасового сховища медіа Cloudflare R2.");
  const known = deps.knownMediaStore;
  const endpoint = (await askOrKeep(deps, "Endpoint (https://<account id>.r2.cloudflarestorage.com)", known?.endpoint, false, (v) => r2OptionsSchema.shape.endpoint.safeParse(v).success, "Очікую адресу виду https://<account id>.r2.cloudflarestorage.com без шляху.")).replace(/\/$/, "");
  const bucket = await askOrKeep(deps, "Назва bucket", known?.bucket, false, (v) => BUCKET.test(v), "Назва: 3-63 символи, малі літери, цифри, дефіс.");
  if (!r2OptionsSchema.safeParse({ endpoint, bucket }).success) throw new SetupError("Endpoint або назва bucket неприпустимі. Нічого не збережено.");
  const accessKeyId = await askOrKeep(deps, "Access Key ID (ввід прихований)", await deps.secrets.get(R2_SECRET_ACCESS_KEY_ID), true, nonEmpty, "Ключ не може бути порожнім.");
  const secretAccessKey = await askOrKeep(deps, "Secret Access Key (ввід прихований)", await deps.secrets.get(R2_SECRET_ACCESS_KEY), true, nonEmpty, "Ключ не може бути порожнім.");

  out.line("Перевіряю доступ: список, пробний запис 1 байта і видалення...");
  const store = createR2Factory({ fetch: (input, init) => deps.fetch(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init) })({
    options: { endpoint, bucket }, now: () => deps.clock.now(),
    secrets: { get: (name) => name === R2_SECRET_ACCESS_KEY_ID ? accessKeyId : name === R2_SECRET_ACCESS_KEY ? secretAccessKey : undefined },
  });
  const check = await store.check();
  if (check.ok) {
    await deps.secrets.set({ [R2_SECRET_ACCESS_KEY_ID]: accessKeyId, [R2_SECRET_ACCESS_KEY]: secretAccessKey });
    out.line("Доступ працює. Ключі збережено.");
  } else {
    const code = check.code ?? "SOCIAL_MEDIA_STORE_UNAVAILABLE";
    const reason = r2Reasons[code];
    out.warn(`Перевірка не пройшла (${code}).`);
    if (reason !== undefined) { out.warn(`Причина: ${reason.cause}`); out.warn(`Що робити: ${reason.fix}`); }
    if (await confirm(deps, "Все одно зберегти ключі?")) {
      await deps.secrets.set({ [R2_SECRET_ACCESS_KEY_ID]: accessKeyId, [R2_SECRET_ACCESS_KEY]: secretAccessKey });
      out.line("Ключі збережено без успішної перевірки.");
    } else out.line("Ключі не збережено.");
  }
  out.line("Додайте в modules.social.settings (якщо ще немає):");
  out.line(JSON.stringify({ mediaStore: { kind: "cloudflare-r2", options: { endpoint, bucket } } }, null, 2));
  out.line("Нагадування: у bucket (Settings, Object Lifecycle Rules) має бути правило: префікс social-temp/, видаляти через 1 день. Токен Object Read & Write не дозволяє це перевірити.");
  if (!check.ok) throw new SetupError("Сховище R2 ще не працює (див. вище).");
}
