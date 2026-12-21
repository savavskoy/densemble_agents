import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });

/** Codes owned by the Cloudflare R2 media store (the lead merges them into the shared reasons). */
export const r2Reasons: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_MEDIA_STORE_OPTIONS_INVALID: r("Налаштування сховища R2 (endpoint, bucket) неправильні.", "Виправте mediaStore.options у modules.social.settings: endpoint виду https://<account>.r2.cloudflarestorage.com і назва bucket."),
  SOCIAL_MEDIA_STORE_SECRETS_MISSING: r("Для сховища R2 немає ключів доступу.", "Виконайте команду підключення сховища R2 на комп'ютері власника."),
  SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID: r("Сховище R2 не прийняло ключі доступу (або в них немає потрібних прав).", "Створіть новий API-токен R2 з правом Object Read & Write на потрібний bucket і введіть ключі командою підключення."),
  SOCIAL_MEDIA_STORE_BUCKET_MISSING: r("Bucket у сховищі R2 не знайдено.", "Перевірте назву bucket і endpoint у modules.social.settings."),
  SOCIAL_MEDIA_STORE_NETWORK_DOWN: r("Сховище R2 не відповідає (немає зв'язку).", "Перевірте інтернет; повторіть пізніше."),
  SOCIAL_MEDIA_STORE_CLOCK_SKEW: r("Годинник комп'ютера сильно розійшовся з часом сховища R2.", "Синхронізуйте системний час комп'ютера."),
  SOCIAL_MEDIA_STORE_REJECTED: r("Сховище R2 відхилило запит.", "Запустіть social_health; якщо повторюється, перевірте налаштування bucket."),
  SOCIAL_MEDIA_STORE_TTL_INVALID: r("Строк життя посилання на медіа неприпустимий (від 1 секунди до 7 діб).", "Це помилка конектора: зверніться до власника модуля."),
};
