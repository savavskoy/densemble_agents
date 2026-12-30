import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });
const reconnect = "Повторіть підключення командою social-setup tiktok на комп'ютері власника.";

/** TikTok-specific fixed codes (Ukrainian cause and fix), merged into the shared reasons table. */
export const TIKTOK_REASONS: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_TIKTOK_VIDEO_REQUIRED: r("Модуль публікує в TikTok лише відео.", "Додайте рівно одне відео."),
  SOCIAL_TIKTOK_IN_INBOX: r("Відео вже у «Вхідних» застосунку TikTok, але ще не опубліковане; підпис TikTok разом із чернеткою не приймає.", "Відкрийте сповіщення TikTok, вставте підпис і опублікуйте."),
  SOCIAL_TIKTOK_OPTIONS_INVALID: r("Параметри облікового запису TikTok неправильні.", "Перевірте options у modules.social.settings: mode (draft або direct), а для direct обов'язково privacy."),
  SOCIAL_TIKTOK_PRIVACY_NOT_ALLOWED: r("TikTok не дозволяє цьому обліковому запису вибраний рівень доступу.", "Змініть options.privacy або приватність облікового запису в TikTok."),
  SOCIAL_TIKTOK_UNAUDITED: r("Застосунок TikTok не пройшов аудит: пряма публікація можлива лише приватно й у приватний обліковий запис.", "Використовуйте options.mode = draft або пройдіть аудит Content Posting API."),
  SOCIAL_TIKTOK_VIDEO_TOO_LONG: r("Відео довше, ніж TikTok дозволяє цьому обліковому запису.", "Скоротіть відео."),
  SOCIAL_TIKTOK_VIDEO_REFUSED: r("TikTok не прийняв відео (формат, тривалість або частота кадрів).", "Збережіть відео як MP4 (H.264), 23–60 кадрів за секунду, і спробуйте знову."),
  SOCIAL_TIKTOK_SPAM_LIMIT: r("TikTok тимчасово обмежив публікації цього облікового запису або має забагато незавершених чернеток.", "Опублікуйте чи видаліть чернетки в TikTok або зачекайте добу."),
  SOCIAL_TIKTOK_RATE_LIMITED: r("TikTok обмежив кількість запитів.", "Зачекайте і заплануйте публікацію знову."),
  SOCIAL_TIKTOK_PERMISSION_MISSING: r("Для TikTok не видано потрібного дозволу.", `${reconnect} Погодьте всі дозволи.`),
  SOCIAL_TIKTOK_UPLOAD_FAILED: r("Не вдалося довантажити відео в TikTok; воно не опубліковане.", "Перевірте інтернет і заплануйте публікацію знову."),
  SOCIAL_TIKTOK_REFRESH_FAILED: r("TikTok не поновив доступ автоматично.", reconnect),
  SOCIAL_TIKTOK_TOKEN_STORE_FAILED: r("Модуль не зміг прочитати або зберегти поновлений доступ TikTok.", `Перевірте папку даних модуля та її права. ${reconnect}`),
  SOCIAL_TIKTOK_HISTORY_INCOMPLETE: r("TikTok повернув неповну історію.", "Звузьте період і повторіть експорт."),
};
