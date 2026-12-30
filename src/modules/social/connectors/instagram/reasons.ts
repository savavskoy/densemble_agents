import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });
const reconnect = "Повторіть підключення Instagram командою social-setup instagram на комп'ютері власника.";

/** Instagram-specific fixed codes (Ukrainian cause and fix), merged into the shared reasons table. */
export const INSTAGRAM_REASONS: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_INSTAGRAM_MEDIA_REQUIRED: r("Instagram не публікує дописів без фото або відео.", "Додайте хоча б одне фото."),
  SOCIAL_INSTAGRAM_TOO_MANY_HASHTAGS: r("У підписі Instagram більше 30 хештегів.", "Залиште не більше 30 хештегів."),
  SOCIAL_INSTAGRAM_TOO_MANY_MENTIONS: r("У підписі Instagram більше 20 згадок (@).", "Залиште не більше 20 згадок."),
  SOCIAL_INSTAGRAM_ASPECT_RATIO: r("Пропорції фото виходять за межі Instagram (від 4:5 до 1.91:1); обрізати фото модуль не буде.", "Обріжте фото до пропорцій від 4:5 (вертикальне) до 1.91:1 (горизонтальне)."),
  SOCIAL_INSTAGRAM_ALT_TOO_LONG: r("Опис фото для Instagram перевищує 1000 символів.", "Скоротіть альтернативний опис до 1000 символів."),
  SOCIAL_INSTAGRAM_VIDEO_TOO_SHORT: r("Відео для Instagram коротше за 3 секунди.", "Візьміть відео від 3 секунд."),
  SOCIAL_INSTAGRAM_CAROUSEL_VIDEO_TOO_LONG: r("Відео в каруселі Instagram довше за 60 секунд.", "Скоротіть відео або опублікуйте його окремо: одне відео виходить як Reels."),
  SOCIAL_INSTAGRAM_CONTAINER_FAILED: r("Instagram не зміг обробити фото або відео публікації.", "Перевірте формат, розмір, пропорції й тривалість медіа і спробуйте інший файл."),
  SOCIAL_INSTAGRAM_PROCESSING_TIMEOUT: r("Instagram не завершив обробку медіа за відведений час; публікацію не виконано.", "Заплануйте публікацію знову; для відео спробуйте менший файл."),
  SOCIAL_INSTAGRAM_RATE_LIMITED: r("Instagram обмежив кількість запитів або публікацій (до 50 публікацій за добу).", "Зачекайте і заплануйте публікацію знову."),
  SOCIAL_INSTAGRAM_PERMISSION_MISSING: r("Для цього облікового запису Instagram не видано потрібного дозволу (публікація, читання, коментарі або статистика).", `${reconnect} Погодьте всі дозволи.`),
  SOCIAL_INSTAGRAM_NOT_PROFESSIONAL: r("Обліковий запис Instagram особистий; API публікує лише в професійні (бізнес або автор).", "У застосунку Instagram: Налаштування → Тип облікового запису та інструменти → Перейти на професійний обліковий запис; потім повторіть social-setup instagram."),
  SOCIAL_INSTAGRAM_REFRESH_FAILED: r("Instagram не поновив доступ автоматично.", reconnect),
  SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED: r("Модуль не зміг зберегти поновлений доступ Instagram (немає сховища токена або запис не вдався).", "Перевірте папку даних модуля та її права; за потреби повторіть підключення."),
  SOCIAL_INSTAGRAM_TOKEN_METADATA_MISSING: r("Немає достовірного часу видачі або завершення доступу Instagram.", `${reconnect} Так автоматичне поновлення ввімкнеться безпечно.`),
  SOCIAL_INSTAGRAM_ACCOUNT_MISMATCH: r("Доступ Instagram належить іншому обліковому запису або його ідентифікатор не налаштовано.", reconnect),
  SOCIAL_INSTAGRAM_SCHEDULER_MISSING: r("Instagram ще обробляє медіа, але очікування через планувальник ядра не підключено.", "Підключіть адаптер waitUntil ядра до конектора; публікація не була відправлена."),
  SOCIAL_INSTAGRAM_HISTORY_INCOMPLETE: r("Instagram повернув неповну історію або повторювану сторінку.", "Звузьте період і повторіть експорт; неповні дані не зберігаються як повний результат."),
};
