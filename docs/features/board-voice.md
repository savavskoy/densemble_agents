# Voice messages in the board's chats (content)

## What it does

- While the message box of the board chat or of a post's chat is empty, a microphone stands in place of
  «↑», as in Telegram. **Click** it to record until you press «↑»; **hold** it to send on release.
  «Скасувати», Esc or sliding left while holding drops the recording.
- The message appears at once with its sound (play, seek, 1×/1.5×/2×) and «Розпізнаю…»; then its text
  stands under the sound and the agent answers it. Messages keep their order, and speech is recognised
  even while the agent still answers an earlier message.
- The agent gets the text marked `[Automatic voice transcription]`, as from Telegram, with what the
  sender had on screen.
- A voice message without text says why. «Повторити» recognises it again, also after `/stop` or a restart.

## Recognition

The same as for Telegram voice messages: the core's `audio` configuration (model, language, vocabulary),
one queue, and priority over background transcription (`ctx.core.voice`). Nothing leaves the computer.
Without a working `audio` configuration the page shows no microphone.

## Limits

- 10 minutes a message; at 9:55 recording stops and waits for «↑» or «Скасувати».
- Browsers give the microphone only to https pages and to the computer's own address (`127.0.0.1`).
- A recording of pure silence (a muted microphone) is not sent: recognition invents words from it.
- The sound is kept for 30 days, the text as long as the chat. A voice message is not a material of the
  post, and a board chat's voice is only its person's.
- Closing the chat while recording drops the recording.

## Code and tests

- `src/modules/content/core/voice.ts`, `core/chat.ts` (`askVoice`), `core/board.ts` (voice messages),
  table `voices` in `db/schema.ts` (backup format `densemble-content-backup/7`).
- Page: `web/ui.html` (block «голосові повідомлення»); HTTP: `src/modules/content/docs/http-api.md`.
- Core: `MediaPipeline.transcribeRecording` in `src/media/index.ts`, `CoreOffer.voice` in `src/modules/contract.ts`.
- Tests: `tests/unit/content/voice.test.ts`, `tests/unit/media-audio.test.ts`.
