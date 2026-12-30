import type { ModuleReason } from "../../core-api.js";
import type { Violation } from "./types.js";
import { telegramReasons } from "../connectors/telegram/reasons.js";
import { THREADS_REASONS } from "../connectors/threads/reasons.js";
import { INSTAGRAM_REASONS } from "../connectors/instagram/reasons.js";
import { YOUTUBE_REASONS } from "../connectors/youtube/reasons.js";
import { TIKTOK_REASONS } from "../connectors/tiktok/reasons.js";
import { linkedinReasons } from "../connectors/linkedin/reasons.js";
import { r2Reasons } from "../media/r2/reasons.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });
const settingsFix = "Виправте modules.social.settings у config.local.json і виконайте make restart.";

/** Module-level codes. Network and media-store tables are merged below. */
const coreReasons: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_READY: r("Усе працює.", "Нічого робити не потрібно."),
  // ability / request errors
  SOCIAL_BAD_INPUT: r("Запит до соцмереж має неправильну форму.", "Перевірте параметри здібності за її описом і повторіть."),
  SOCIAL_ACCOUNT_UNKNOWN: r("Такого облікового запису соцмережі немає в налаштуваннях.", "Перегляньте список через social_accounts і вкажіть існуючий id."),
  SOCIAL_PERMISSION_DENIED: r("Цей агент не має дозволу користуватися цим обліковим записом.", "Власник додає агента до permittedAgents облікового запису в modules.social.settings."),
  SOCIAL_POST_NOT_FOUND: r("Публікацію з таким id не знайдено.", "Перегляньте список через social_posts."),
  SOCIAL_POST_NOT_CHANGEABLE: r("Публікацію вже не можна змінити: вона йде, вийшла або скасована.", "Для нової спроби заплануйте нову публікацію."),
  SOCIAL_POST_DUPLICATE: r("Така сама публікація на цей час уже заплановано.", "Змініть час або скасуйте наявну публікацію."),
  SOCIAL_TIME_INVALID: r("Час публікації неправильний або вже минув.", "Вкажіть майбутній час у форматі ISO 8601 з часовим поясом."),
  SOCIAL_POST_INVALID: r("Публікація порушує обмеження мережі.", "Виправте пункти зі списку порушень і повторіть."),
  SOCIAL_MEDIA_COPY_FAILED: r("Не вдалося прочитати або скопіювати медіафайл.", "Перевірте, що файл існує і лежить у робочому просторі."),
  SOCIAL_MEDIA_PATH_DENIED: r("Медіафайл лежить поза робочим простором.", "Покладіть файл у робочий простір і вкажіть шлях до нього."),
  SOCIAL_SAFE_FILES_UNSUPPORTED: r("На цій платформі немає безпечного доступу до медіафайлів.", "Запустіть модуль на macOS або Linux, зокрема в Docker."),
  SOCIAL_STORAGE_FAILED: r("Модуль не зміг записати дані публікації.", "Перевірте вільне місце й права на папку даних модуля."),
  // network and connector problems
  SOCIAL_NETWORK_UNKNOWN: r("Для цієї мережі немає встановленого конектора.", "Встановіть конектор мережі або приберіть обліковий запис з налаштувань."),
  SOCIAL_NOT_CONFIGURED: r("Обліковий запис ще не підключено.", "Виконайте команду підключення на комп'ютері власника (див. інструкцію мережі)."),
  SOCIAL_CREDENTIALS_MISSING: r("Для облікового запису немає ключів доступу.", "Виконайте команду підключення на комп'ютері власника."),
  SOCIAL_CREDENTIALS_EXPIRED: r("Доступ до облікового запису прострочено.", "Поновіть доступ командою підключення на комп'ютері власника."),
  SOCIAL_CREDENTIALS_EXPIRING: r("Доступ до облікового запису скоро спливе.", "Поновіть доступ командою підключення до завершення строку."),
  SOCIAL_NETWORK_UNREACHABLE: r("Мережу не вдалося досягти.", "Перевірте інтернет; перевірка повториться за розкладом."),
  SOCIAL_CONNECTOR_ERROR: r("Конектор мережі завершився з помилкою.", "Запустіть social_health; якщо повторюється, зверніться до власника модуля."),
  SOCIAL_CAPABILITY_UNSUPPORTED: r("Мережа не підтримує цієї можливості.", "Скористайтеся списком можливостей через social_accounts."),
  SOCIAL_PUBLISH_REJECTED: r("Мережа відхилила публікацію.", "Виправте вміст або доступ і заплануйте публікацію знову."),
  SOCIAL_OUTCOME_UNKNOWN: r("Невідомо, чи вийшла публікація: відповідь мережі не отримано.", "Перевірте мережу вручну; модуль не повторює відправку сам."),
  SOCIAL_HANDED_OVER: r("Мережа прийняла вміст, але публікацію треба завершити в її застосунку.", "Відкрийте застосунок мережі та опублікуйте."),
  SOCIAL_INTERRUPTED: r("Densemble перезапустився під час публікації; результат невідомий.", "Перевірте мережу вручну; модуль не повторює відправку сам."),
  SOCIAL_MISSED: r("Час публікації минув, поки Densemble не працював.", "Скажіть агентові: опублікувати зараз, новий час або скасувати."),
  SOCIAL_HEALTH_TIMEOUT: r("Мережа не відповіла на перевірку вчасно.", "Перевірка повториться за розкладом; за потреби запустіть social_health пізніше."),
  SOCIAL_PREVIEW_PATH_DENIED: r("Папка перегляду лежить поза робочим простором або містить символьне посилання.", "Використайте звичайну папку всередині робочого простору."),
  SOCIAL_HEALTH_CHECK_FAILED: r("Перевірка стану облікового запису не вдалася.", "Запустіть social_health ще раз пізніше."),
  // temporary media storage
  SOCIAL_MEDIA_STORE_MISSING: r("Для цієї мережі потрібне тимчасове сховище медіа, але його не налаштовано.", "Додайте mediaStore у modules.social.settings і підключіть сховище."),
  SOCIAL_MEDIA_STORE_UNKNOWN: r("Невідомий вид тимчасового сховища медіа.", settingsFix),
  SOCIAL_MEDIA_STORE_UNAVAILABLE: r("Тимчасове сховище медіа недоступне.", "Перевірте ключі та доступ до сховища командою підключення."),
  SOCIAL_CLEANUP_FAILED: r("Не вдалося видалити тимчасові медіа.", "Модуль повторить очищення за розкладом; перевірте доступ до сховища."),
  // post violations (preview and scheduling)
  SOCIAL_POST_EMPTY: r("Публікація порожня: немає ні тексту, ні медіа.", "Додайте текст або медіа."),
  SOCIAL_TEXT_TOO_LONG: r("Текст довший за ліміт мережі.", "Скоротіть текст до ліміту."),
  SOCIAL_TITLE_MISSING: r("Для цієї мережі потрібна назва.", "Додайте title."),
  SOCIAL_TITLE_TOO_LONG: r("Назва довша за ліміт мережі.", "Скоротіть назву."),
  SOCIAL_TITLE_UNSUPPORTED: r("Ця мережа не має окремої назви.", "Приберіть title або перенесіть його в текст."),
  SOCIAL_FORMAT_UNSUPPORTED: r("Мережа не підтримує цього форматування тексту.", "Приберіть форматування або замініть його."),
  SOCIAL_LINKS_UNSUPPORTED: r("Мережа не підтримує посилань у тексті.", "Приберіть посилання з тексту."),
  SOCIAL_SPAN_INVALID: r("Форматування або посилання виходить за межі тексту.", "Виправте початок і кінець фрагмента."),
  SOCIAL_LINK_URL_INVALID: r("Посилання має недійсну адресу (потрібен http або https).", "Виправте адресу."),
  SOCIAL_MEDIA_TOO_MANY: r("Забагато медіа для мережі.", "Залиште не більше дозволеної кількості."),
  SOCIAL_MEDIA_MIX_NOT_ALLOWED: r("Мережа не дозволяє фото й відео в одній публікації.", "Залиште лише один вид медіа."),
  SOCIAL_MEDIA_TYPE_UNSUPPORTED: r("Тип медіафайлу не підтримується мережею.", "Використайте дозволений формат."),
  SOCIAL_MEDIA_TOO_LARGE: r("Медіафайл більший за ліміт мережі.", "Стисніть файл або оберіть менший."),
  SOCIAL_MEDIA_TOO_LONG: r("Відео довше за ліміт мережі.", "Скоротіть відео."),
  SOCIAL_FIRST_COMMENT_UNSUPPORTED: r("Ця мережа не публікує перший коментар автоматично.", "Приберіть firstComment і додайте коментар під публікацією вручну."),
  SOCIAL_FIRST_COMMENT_TOO_LONG: r("Перший коментар довший за ліміт мережі.", "Скоротіть коментар; його ніколи не обрізають."),
  // history, statistics, export files, renewal
  SOCIAL_PERIOD_INVALID: r("Період вказано неправильно: потрібні дві дати ISO 8601 з часовим поясом, початок раніше за кінець.", "Вкажіть from і to, наприклад 2026-11-01T00:00:00+02:00."),
  SOCIAL_EXPORT_PATH_DENIED: r("Папка для файлів експорту лежить поза робочим простором або містить символьне посилання.", "Використайте звичайну папку всередині робочого простору."),
  SOCIAL_EXPORT_WRITE_FAILED: r("Не вдалося записати файл експорту в робочий простір.", "Перевірте вільне місце й права на папку social/exports."),
  SOCIAL_IMPORT_PATH_DENIED: r("Файл імпорту лежить поза робочим простором або не є звичайним файлом.", "Покладіть файл у робочий простір і вкажіть шлях до нього."),
  SOCIAL_IMPORT_FAILED: r("Не вдалося прочитати файл експорту.", "Перевірте, що це справжній файл експорту цієї мережі, і повторіть."),
  SOCIAL_HISTORY_NO_DATA: r("Для цього періоду немає історії: мережа її не віддає, а імпортованих файлів, що її охоплюють, немає.", "Імпортуйте файл експорту, що охоплює період (social_import_export), або оберіть інший період."),
  SOCIAL_STATS_NO_DATA: r("Для цього періоду немає статистики: мережа не надала цифр.", "Оберіть інший період або імпортуйте файл аналітики, якщо мережа так працює."),
  SOCIAL_RENEW_FAILED: r("Не вдалося автоматично поновити доступ до облікового запису.", "Поновіть доступ командою підключення на комп'ютері власника до завершення строку."),
};

/** Fixed codes with Ukrainian cause and fix (FR-027): module codes plus every connector's and media store's table. */
export const reasons: Readonly<Record<string, ModuleReason>> = {
  ...telegramReasons, ...THREADS_REASONS, ...INSTAGRAM_REASONS, ...YOUTUBE_REASONS, ...TIKTOK_REASONS, ...linkedinReasons, ...r2Reasons, ...coreReasons,
};

export const FALLBACK_REASON: ModuleReason = reasons["SOCIAL_CONNECTOR_ERROR"]!;

export function reasonFor(code: string): ModuleReason {
  return Object.hasOwn(reasons, code) ? reasons[code]! : FALLBACK_REASON;
}

/** One-line Ukrainian text "cause fix" for a fixed code. */
export function describe(code: string): string {
  const reason = reasonFor(code);
  return `${reason.cause} ${reason.fix}`;
}

/** Error with a fixed code; messages never carry content, paths or secrets. */
export class SocialError extends Error {
  readonly code: string;
  /** Set for `SOCIAL_POST_INVALID`. */
  readonly violations: Violation[];
  constructor(code: string, violations: Violation[] = []) {
    super(code);
    this.code = code;
    this.violations = violations;
    this.name = "SocialError";
  }
}

const FIXED_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
/** The error's own fixed code, else `fallback`. */
export function codeOf(error: unknown, fallback = "SOCIAL_CONNECTOR_ERROR"): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && FIXED_CODE.test(code) ? code : fallback;
}
