import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });

/** Threads-specific fixed codes (Ukrainian cause and fix). The lead merges these into the shared reasons table. */
export const THREADS_REASONS: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_THREADS_CONTAINER_FAILED: r("Threads не зміг обробити текст або медіа публікації.", "Перевірте формат, розмір і тривалість медіа за інструкцією Threads і спробуйте інший файл."),
  SOCIAL_THREADS_PROCESSING_TIMEOUT: r("Threads не завершив обробку медіа за відведений час; публікацію не виконано.", "Заплануйте публікацію знову; для відео спробуйте менший файл."),
  SOCIAL_THREADS_RATE_LIMITED: r("Threads обмежив кількість запитів або публікацій (до 250 публікацій за добу).", "Зачекайте і заплануйте публікацію знову."),
  SOCIAL_THREADS_PERMISSION_MISSING: r("Для цього облікового запису Threads не видано потрібного дозволу (публікація, читання або статистика).", "Повторіть підключення Threads командою підключення на комп'ютері власника й погодьте всі дозволи."),
  SOCIAL_THREADS_TOO_MANY_LINKS: r("У публікації Threads більше 5 різних посилань.", "Залиште не більше 5 різних посилань."),
  SOCIAL_THREADS_REFRESH_FAILED: r("Threads не поновив доступ автоматично.", "Повторіть підключення Threads командою підключення на комп'ютері власника."),
  SOCIAL_THREADS_TOKEN_STORE_FAILED: r("Модуль не зміг зберегти поновлений доступ Threads (немає сховища токена або запис не вдався).", "Перевірте папку даних модуля та її права; за потреби повторіть підключення."),
  SOCIAL_THREADS_ACCOUNT_MISMATCH: r("Доступ Threads належить іншому профілю або ідентифікатор профілю не налаштовано.", "Повторіть підключення потрібного профілю командою social-setup threads на комп'ютері власника."),
  SOCIAL_THREADS_SCHEDULER_MISSING: r("Threads ще обробляє медіа, але очікування через планувальник ядра не підключено.", "Підключіть адаптер waitUntil ядра до конектора; публікація не була відправлена."),
  SOCIAL_THREADS_HISTORY_INCOMPLETE: r("Threads повернув неповну історію або повторювану сторінку.", "Звузьте період і повторіть експорт; неповні дані не зберігаються як повний результат."),
  SOCIAL_THREADS_ALT_TOO_LONG: r("Опис медіа Threads перевищує 1000 символів.", "Скоротіть альтернативний опис фото або відео до 1000 символів."),
  SOCIAL_THREADS_TOKEN_METADATA_MISSING: r("Немає достовірного часу видачі або завершення доступу Threads.", "Повторіть social-setup threads на комп'ютері власника, щоб безпечно ввімкнути автоматичне поновлення."),
  SOCIAL_THREADS_LINK_NOT_VISIBLE: r("Threads не підтримує приховану адресу гіперпосилання.", "Вставте повну адресу посилання у видимий текст публікації."),
};
