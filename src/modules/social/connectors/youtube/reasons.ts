import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });
const reconnect = "Повторіть підключення командою social-setup youtube на комп'ютері власника.";

/** YouTube-specific fixed codes (Ukrainian cause and fix), merged into the shared reasons table. */
export const YOUTUBE_REASONS: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_YOUTUBE_VIDEO_REQUIRED: r("YouTube публікує лише відео.", "Додайте рівно одне відео."),
  SOCIAL_YOUTUBE_ANGLE_BRACKETS: r("YouTube не приймає символів < і > у назві та описі.", "Приберіть ці символи."),
  SOCIAL_YOUTUBE_OPTIONS_INVALID: r("Параметри облікового запису YouTube неправильні.", "Перевірте options (privacy, madeForKids, categoryId) у modules.social.settings."),
  SOCIAL_YOUTUBE_CLIENT_INVALID: r("Google не прийняв Client ID або Client secret.", reconnect),
  SOCIAL_YOUTUBE_ACCOUNT_MISMATCH: r("Доступ YouTube належить іншому каналу або канал не знайдено.", reconnect),
  SOCIAL_YOUTUBE_PERMISSION_MISSING: r("YouTube не дозволив дію: бракує дозволу або YouTube Data API не ввімкнено.", `Увімкніть YouTube Data API v3 у Google Cloud. ${reconnect} Погодьте всі дозволи.`),
  SOCIAL_YOUTUBE_RATE_LIMITED: r("Вичерпано денну квоту YouTube API.", "Квота оновлюється опівночі за тихоокеанським часом; заплануйте публікацію пізніше."),
  SOCIAL_YOUTUBE_UPLOAD_LIMIT: r("Канал досяг ліміту завантажень YouTube.", "Зачекайте добу і заплануйте публікацію знову."),
  SOCIAL_YOUTUBE_UPLOAD_FAILED: r("Не вдалося довантажити відео на YouTube; воно не опубліковане.", "Перевірте інтернет і заплануйте публікацію знову."),
  SOCIAL_YOUTUBE_PROCESSING_FAILED: r("YouTube не зміг обробити відео або відхилив його (формат, дублікат, авторські права).", "Перегляньте причину в YouTube Studio і завантажте виправлений файл."),
  SOCIAL_YOUTUBE_HISTORY_INCOMPLETE: r("YouTube повернув неповну історію каналу.", "Звузьте період і повторіть експорт."),
};
