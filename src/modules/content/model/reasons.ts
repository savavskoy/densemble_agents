import type { ModuleReason } from "../../core-api.js";

const r = (cause: string, fix: string): ModuleReason => ({ cause, fix });
const settingsFix = "Виправте modules.content.settings у config.local.json і виконайте make restart.";

export const reasons: Readonly<Record<string, ModuleReason>> = {
  CONTENT_READY: r("Дошка працює.", "Нічого робити не потрібно."),
  CONTENT_BAD_INPUT: r("Запит до дошки має неправильну форму.", "Перевірте параметри здібності за її описом і повторіть."),
  CONTENT_SPACE_UNKNOWN: r("Такого простору на дошці немає.", "Перегляньте простори через content_spaces; якщо потрібного немає, створіть його через content_space_setup."),
  CONTENT_NOT_FOUND: r("Ідею, допис чи матеріал не знайдено.", "Перегляньте список через content_list."),
  CONTENT_DENIED: r("Немає доступу до цього простору або дії.", "Агент додає себе до простору через content_space_setup зі слова власника; людей власник додає на дошці або через агента."),
  CONTENT_ROLE_REQUIRED: r("Цю дію може виконати лише певна роль у просторі.", "Попросіть людину з потрібною роллю (див. колонки простору)."),
  CONTENT_OWNER_WORD_REQUIRED: r("Агент може записати апрув чи план власника лише з його прямого слова в чаті з ним.", "Власник сам пише агентові або діє на дошці."),
  CONTENT_WRONG_COLUMN: r("Допис зараз у колонці, з якої ця дія неможлива.", "Перегляньте колонку допису через content_get."),
  CONTENT_CONFLICT: r("Допис уже змінили після того, як ви його відкрили.", "Перечитайте допис і повторіть зміну поверх нової версії."),
  CONTENT_EMPTY_POST: r("У допису є мережа без тексту й без медіа.", "Напишіть текст для кожної увімкненої мережі (або вимкніть її) і повторіть."),
  CONTENT_MISSING_MATERIALS: r("Не всі потрібні матеріали додано.", "Додайте матеріали або перенесіть допис свідомо (force)."),
  CONTENT_ACCOUNT_UNKNOWN: r("Цього облікового запису немає серед цілей простору або в social.", "Додайте його до простору через content_space_setup (облікові записи social видно в content_spaces)."),
  CONTENT_TIME_INVALID: r("Час публікації неправильний або вже минув.", "Вкажіть майбутній час у форматі ISO 8601 з часовим поясом."),
  CONTENT_MEDIA_INVALID: r("Файл не підходить: не той тип або його не вдалося прочитати.", "Перевірте тип і шлях файлу (усередині робочого простору) і повторіть."),
  CONTENT_FILE_TOO_LARGE: r("Файл завеликий для дошки.", "Стисніть файл або збільште maxUploadMegabytes у налаштуваннях модуля."),
  CONTENT_STORAGE_FAILED: r("Дошка не змогла записати дані.", "Перевірте вільне місце, права на папку даних і доступ до бази."),
  CONTENT_SOCIAL_REFUSED: r("Модуль social відхилив допис.", "Виправте допис за причиною і заплануйте знову або опублікуйте вручну."),
  CONTENT_SOCIAL_UNAVAILABLE: r("Модуль social зараз недоступний.", "Допис чекатиме на ручну публікацію; перевірте стан social."),
  CONTENT_HANDED_OVER: r("Відео вже в застосунку мережі, але ще не опубліковане.", "Відкрийте сповіщення застосунку, вставте підпис з дошки, опублікуйте й позначте тут «Опубліковано вручну»."),
  CONTENT_MISSED: r("Час публікації минув, поки Densemble не працював.", "Опублікуйте допис вручну або виберіть новий час."),
  CONTENT_COMMENT_TOO_LONG: r("Перший коментар довший, ніж дозволяє соцмережа.", "Скоротіть коментар (довжину видно під ним на дошці) і збережіть знову."),
  CONTENT_COMMENT_NOT_OWED: r("Для цієї мережі допису немає першого коментаря, який чекає (або його вже позначено).", "Перегляньте мережі допису через content_get."),
  CONTENT_ELEPHANT_UNKNOWN: r("Такого слона чи напряму в цьому просторі немає.", "Перегляньте слонів і напрями простору через content_elephants; нових не вигадуйте: їх створюють лише на прохання людини."),
  CONTENT_ELEPHANT_AMBIGUOUS: r("Цю назву мають кілька слонів чи напрямів простору.", "Вкажіть id зі списку content_elephants."),
  CONTENT_NETWORK_NOT_VIDEO: r("Вертикальне відео виходить лише в YouTube, Instagram і TikTok, а серед мереж є інша або в просторі таких немає.", "Виберіть облікові записи простору з мережею youtube, instagram чи tiktok (власник додає їх у налаштуваннях простору)."),
  CONTENT_VIDEO_MISSING: r("У вертикальному відео немає відео.", "Завантажте змонтоване відео в слот або виберіть варіант агента ✓ у чаті."),
  CONTENT_TITLE_MISSING: r("Для YouTube Shorts потрібна назва.", "Напишіть назву на вкладці YouTube і повторіть."),
  CONTENT_TEXT_TOO_LONG: r("Текст довший, ніж дозволяє соцмережа.", "Скоротіть його (довжину видно під полем на вкладці мережі) і повторіть."),
  CONTENT_MATERIAL_IN_USE: r("Цей матеріал є відео чи медіа однієї з версій допису або варіантом агента.", "Приберіть його з допису новою версією; файли версій і варіантів лишаються в історії."),
  CONTENT_REELS_UNAVAILABLE: r("Монтаж недоступний: модуль reels на цьому екземплярі не працює.", "Змонтуйте відео в іншій програмі й завантажте його в слот, або увімкніть модуль reels."),
  CONTENT_PERSON_WORD_REQUIRED: r("Агент може вибрати варіант лише зі слова людини в чаті допису.", "Людина натискає ✓ на варіанті або пише агентові, який варіант узяти."),
  CONTENT_EDIT_INTERRUPTED: r("Монтаж перервано: Densemble перезапустився, поки варіант рендерився.", "Попросіть агента змонтувати ще раз."),
  CONTENT_FILE_FREED: r("Файл звільнено: його вміст прибрано з диска, лишився запис і джерело.", "Файл скачується з джерела знову; повторіть за кілька хвилин."),
  CONTENT_FILE_GONE: r("Файлу більше немає на диску: його прибрали після публікації або джерело не працює.", "Завантажте файл знову."),
  CONTENT_FILE_NO_SOURCE: r("Звільнити можна лише файл слона з джерелом, звідки його скачати знову.", "Додайте файлу посилання в «Джерело» або видаліть файл."),
  CONTENT_FETCH_UNAVAILABLE: r("Скачати файл знову зараз не можна: джерело не YouTube або модуль reels не працює.", "Завантажте файл у слона вручну."),
  CONTENT_SETTINGS_INVALID: r("Налаштування модуля content неправильні.", settingsFix),
  CONTENT_DATABASE_UNAVAILABLE: r("База даних дошки недоступна.", "Перевірте адресу бази (секрет modules.content.databaseUrl) і чи працює Postgres."),
  CONTENT_PORT_BUSY: r("Порт вебсторінки дошки зайнятий іншою програмою.", settingsFix),
  CONTENT_MODEL_UNKNOWN: r("Агент не може відповідати цією моделлю.", "Виберіть модель зі списку в чаті допису."),
  CONTENT_MODEL_UNAVAILABLE: r("Densemble зараз не може змінити модель агента.", "Спробуйте трохи згодом; агент відповідає попередньою моделлю."),
  CONTENT_BACKUP_FAILED: r("Не вдалося зробити резервну копію дошки.", "Перевірте папку backup.directory і вільне місце; копія повториться наступного дня."),
  CONTENT_SIGNIN_UNAVAILABLE: r("Сервер дошки зараз не може зв'язатися з Google.", "Спробуйте за хвилину; якщо повторюється, перевірте вихід сервера в інтернет (oauth2.googleapis.com)."),
  CONTENT_SIGNIN_FAILED: r("Вхід через Google не завершився: сторінка входу застаріла або Google не підтвердив вхід.", "Відкрийте дошку й увійдіть ще раз; якщо повторюється, перевірте auth.clientId, секрет modules.content.googleClientSecret і redirect URI <web.publicUrl>/auth/callback в OAuth-клієнті Google."),
  CONTENT_SIGNIN_EMAIL: r("Google не підтвердив email цього облікового запису.", "Увійдіть обліковим записом Google із підтвердженим email: власник додає людей на дошку саме за email."),
  CONTENT_GOOGLE_SECRET_MISSING: r("Для входу через Google бракує секрету OAuth-клієнта.", "Додайте modules.content.googleClientSecret у secrets.local.json (src/modules/content/DEPLOY.md) і перезапустіть Densemble."),
};

export class ContentError extends Error {
  readonly code: string;
  readonly detail: string | undefined;

  constructor(code: string, detail?: string) {
    super(code);
    this.code = code;
    this.detail = detail;
    this.name = "ContentError";
  }
}

export function describe(code: string): string {
  const reason = reasons[code];
  return reason === undefined ? code : `${reason.cause} ${reason.fix}`;
}
