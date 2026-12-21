import type { ModuleReason } from "../../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });

/** Telegram-specific fixed codes (cause and fix in Ukrainian). The lead merges these into the shared table. */
export const telegramReasons: Readonly<Record<string, ModuleReason>> = {
  SOCIAL_TELEGRAM_BOT_TOKEN_INVALID: r("Telegram не приймає токен бота: його відкликано або він неправильний.", "Створіть новий токен у BotFather (/token) і додайте його командою підключення."),
  SOCIAL_TELEGRAM_BOT_NOT_ADMIN: r("Бот не є адміністратором каналу або не бачить його.", "Додайте бота до адміністраторів каналу з правом публікувати повідомлення."),
  SOCIAL_TELEGRAM_BOT_NO_POST_RIGHT: r("У бота в каналі немає права публікувати повідомлення.", "У налаштуваннях адміністраторів каналу увімкніть боту «Публікація повідомлень»."),
  SOCIAL_TELEGRAM_CHANNEL_INVALID: r("Канал вказано неправильно або це не канал.", "Вкажіть @username публічного каналу або числовий id виду -100… у налаштуваннях облікового запису."),
  SOCIAL_TELEGRAM_RATE_LIMITED: r("Telegram тимчасово обмежив частоту відправлень; публікацію не виконано.", "Заплануйте публікацію знову трохи пізніше."),
  SOCIAL_TELEGRAM_READER_NOT_CONFIGURED: r("Акаунт для читання історії й статистики не підключено.", "Підключіть окремий акаунт для читання командою підключення або імпортуйте файл експорту Telegram Desktop."),
  SOCIAL_TELEGRAM_READER_SESSION_LOST: r("Сесію акаунта для читання втрачено: його розлогінено або сесію відкликано.", "Створіть сесію заново командою підключення; публікація тим часом працює."),
  SOCIAL_TELEGRAM_READER_BANNED: r("Акаунт для читання заблоковано Telegram.", "Використайте інший запасний акаунт і створіть для нього сесію; публікація тим часом працює."),
  SOCIAL_TELEGRAM_READER_NOT_MEMBER: r("Акаунт для читання не є учасником каналу або не бачить його.", "Підпишіть запасний акаунт на канал і перевірте стан знову."),
  SOCIAL_TELEGRAM_FOLLOWERS_UNAVAILABLE: r("Telegram не надав кількість підписників цьому акаунту для читання.", "Перевірте кількість підписників у Telegram вручну; статистика дописів залишається доступною, права адміністратора не потрібні."),
  SOCIAL_TELEGRAM_READER_FLOOD_WAIT: r("Telegram просить акаунт для читання зачекати перед наступними запитами.", "Нічого не робіть: читання відновиться саме після паузи."),
  SOCIAL_TELEGRAM_READER_SCHEDULER_REQUIRED: r("Планувальник для пауз між сторінками історії не підключено.", "Підключіть планувальник ядра до конектора або імпортуйте експорт Telegram Desktop."),
  SOCIAL_TELEGRAM_HISTORY_INCOMPLETE: r("Період перевищує безпечний ліміт читання Telegram: 300 повідомлень за запит.", "Запитайте коротший період або імпортуйте експорт Telegram Desktop."),
  SOCIAL_TELEGRAM_EXPORT_INVALID: r("Файл експорту Telegram Desktop не вдалося прочитати: це не JSON експорту каналу.", "Експортуйте канал у Telegram Desktop у форматі JSON і вкажіть файл result.json."),
  SOCIAL_TELEGRAM_EXPORT_MISMATCH: r("Файл експорту належить іншому каналу, ніж цей обліковий запис.", "Експортуйте історію саме цього каналу."),
};
