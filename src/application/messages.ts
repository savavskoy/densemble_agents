import { RuntimeError } from "../agents/contracts.js";

const failures: Record<string, string> = {
  MODEL_UNAVAILABLE: "Налаштована модель недоступна. Оберіть доступну через /model; модель субагента змінюється в його launcher.",
  MODEL_IMAGES_UNSUPPORTED: "Поточна модель не підтримує зображення. Оберіть іншу через /model і надішліть фото знову.",
  WORKSPACE_ACCESS_DENIED: "Доступ до цього workspace відсутній. Оберіть доступний через /workspace.",
  MEDIA_ABORTED: "Обробку вкладення скасовано.",
  MEDIA_STALE_RUN: "Виконання вже завершене. Надішліть вкладення в поточну розмову знову.",
  MEDIA_SCOPE_INVALID: "Вкладення не належить цій розмові.",
  MEDIA_TOO_LARGE: "Ліміт завантаження — 20 МБ, надсилання файла — 50 МБ. Надішліть менший файл.",
  MEDIA_TEXT_TOO_LARGE: "Документ завеликий. Надішліть менший фрагмент; вміст не обрізався мовчки.",
  MEDIA_EMPTY: "У вкладенні немає придатного для обробки тексту.",
  MEDIA_UNSUPPORTED: "Формат не підтримується. Доступні PNG/JPEG/WebP, TXT/Markdown/CSV, текстовий PDF, DOCX і голосові.",
  MEDIA_MISMATCH: "Заявлений тип або розмір вкладення не відповідає його вмісту.",
  MEDIA_INVALID_UTF8: "Текст має бути у UTF-8 без двійкових даних.",
  MEDIA_CORRUPT: "Вкладення пошкоджене або його неможливо безпечно прочитати.",
  MEDIA_ENCRYPTED: "Зашифровані документи не підтримуються. Надішліть незашифровану копію.",
  MEDIA_PDF_NO_TEXT: "PDF не містить текстового шару. Скановані PDF та OCR не підтримуються.",
  MEDIA_PDF_UNSAFE: "PDF перевищує безпечні межі обробки. Надішліть менший файл або експортуйте його як звичайний текст.",
  MEDIA_DOCX_UNSAFE: "DOCX містить активний вміст або перевищує безпечні межі архіву. Експортуйте його як текст.",
  MEDIA_IMAGE_UNSAFE: "Зображення пошкоджене або має надмірні розміри.",
  MEDIA_TIMEOUT: "Час обробки вкладення вичерпано. Надішліть менший файл.",
  MEDIA_PATH_UNSAFE: "Цей файл неможливо безпечно прочитати або експортувати.",
  MEDIA_NOT_FOUND: "Вкладення вже недоступне або строк зберігання минув. Завантажте його знову.",
  MEDIA_DOWNLOAD_FAILED: "Вкладення не вдалося завантажити. Надішліть його знову.",
  MEDIA_AUDIO_TOO_LONG: "Голосове повідомлення має тривати не більш ніж 10 хвилин.",
  MEDIA_AUDIO_INVALID: "Голосове пошкоджене або неможливо перевірити його фактичну тривалість.",
  MEDIA_AUDIO_TOOLS_MISSING: "Локальне розпізнавання не налаштоване. Потрібні FFmpeg, FFprobe і whisper.cpp.",
  MEDIA_AUDIO_MODEL_MISSING: "Потрібно явно встановити й налаштувати багатомовну модель Whisper. Автоматичного завантаження немає.",
  MEDIA_AUDIO_FAILED: "Локальне розпізнавання не вдалося. Надішліть текст.",
  CLAUDE_LOGIN_REQUIRED: "Claude Code сервісу втратив вхід. Власник сервісу отримає про це сповіщення; щойно вхід відновлять, бот відповідатиме знову. Боти на інших рушіях працюють як звичайно.",
  CLAUDE_USAGE_LIMIT: "Вичерпано ліміт підписки Claude. Спробуйте пізніше; на Copilot автоматичного перемикання немає.",
  CLAUDE_OVERLOADED: "Claude зараз перевантажений. Спробуйте ще раз трохи згодом.",
  CLAUDE_SERVICE_ERROR: "Сервіс Claude повернув помилку. Спробуйте ще раз; дії автоматично не повторюються.",
  CLAUDE_ACCOUNT_UNAVAILABLE: "Обліковий запис Claude недоступний. Перевірте підписку в Claude.",
  CLAUDE_ENGINE_UNAVAILABLE: "Claude Code для сервісу не встановлений або не запускається. Виконайте `npm ci` і `make doctor`.",
  CLAUDE_CODE_NOT_CONFIGURED: "Рушій Claude Code не налаштований у config.local.json (блок claudeCode).",
  CURSOR_NOT_CONFIGURED: "Рушій Cursor не налаштований у config.local.json (блок cursor).",
  CURSOR_LOGIN_REQUIRED: "Cursor сервісу не авторизований або ключ застарів. Виконайте `make cursor-login` і перезапустіть сервіс. Інші боти працюють як звичайно.",
  CURSOR_USAGE_LIMIT: "Вичерпано ліміт підписки Cursor. Спробуйте пізніше; на інші рушії автоматичного перемикання немає.",
  CURSOR_SERVICE_ERROR: "Сервіс Cursor повернув помилку. Спробуйте ще раз; дії автоматично не повторюються.",
  CURSOR_ENGINE_UNAVAILABLE: "Cursor для сервісу не запускається. Виконайте `npm ci` і `make doctor`.",
  CURSOR_SANDBOX_POLICY_CONFLICT: "Гостьова сесія Cursor не запускається: у ~/.cursor/sandbox.json є особиста політика пісочниці, і SDK підставив би її замість межі workspace. Приберіть цей файл або поставте в ньому type insecure_none.",
  CURSOR_GIT_PROTECTION_UNSUPPORTED: "Cursor не запускається в цьому workspace: Git тут веде Densemble або тут лежать приватні дані модулів, а Cursor не дає перевіряти кожну дію. Оберіть інший рушій для цього бота.",
  MCP_TOOL_ALLOWLIST_REQUIRED: "Cursor не може обмежити інструменти MCP списком із конфігурації, тому сесія не запускається. Приберіть MCP або запустіть цього бота на Copilot чи Claude Code.",
  STEERING_UNSUPPORTED: "Уточнення не вдалося передати в поточну відповідь. Зупиніть виконання і надішліть його знову.",
  CLAUDE_SKILLS_UNAVAILABLE: "Claude Code не завантажив навички цього workspace. Перевірте його папку agent/skills і `make doctor`.",
  CLAUDE_SKILL_DUPLICATE: "В одній папці agent/skills дві навички мають однакову назву. Перейменуйте одну з них; `make doctor` покаже, у якому workspace.",
  SKILLS_UNREADABLE: "Папку agent/skills цього workspace не вдалося прочитати. Перевірте права доступу і `make doctor`.",
  RUNTIME_VERSION_MISMATCH: "Версія рушія не збігається із закріпленою. Виконайте `npm ci` і перезапустіть сервіс.",
  SESSION_HISTORY_MISSING: "Історію цієї сесії не знайдено. Почніть нову через /new.",
  SESSION_ENGINE_MISMATCH: "Сесію створено іншим рушієм; вона відкривається лише ним.",
  AGENT_TOOL_UNSUPPORTED: "Агент оголошує інструмент, якого немає в Claude Code. Виправте tools у launcher.",
};

export function failureCode(error: unknown): string {
  if (error instanceof RuntimeError) return error.code;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string" &&
      Object.hasOwn(failures, error.code)) return error.code;
  return "INPUT_OR_RUNTIME_FAILED";
}
export function failureMessage(code: string): string {
  return Object.hasOwn(failures, code) ? `${failures[code]} (${code})` :
    `Не вдалося завершити операцію (${code}). Повторного запуску дій не було.`;
}
export function mediaNotice(text: string): string {
  return text.replace(/^Automatically transcribed voice \(you can correct it with a message\):\n/,
    "Автоматично розпізнано голосове. За потреби уточніть звичайним повідомленням:\n");
}
