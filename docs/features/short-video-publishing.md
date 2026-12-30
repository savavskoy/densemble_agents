# Publishing Shorts, Reels and TikTok videos

A vertical video of the content board, or any video an agent schedules through `social`, goes out to
YouTube, Instagram and TikTok without opening their sites.

| Network | What happens at the scheduled time | Needs |
|---|---|---|
| YouTube | uploaded to the channel, a Short or an ordinary video of any length | a Google Cloud app |
| Instagram | published as a Reel, also in the feed | a professional account, a Meta app, R2 |
| TikTok, `draft` (default) | arrives in the TikTok app's Inbox; a person adds the caption and publishes | a TikTok app |
| TikTok, `direct` | published at once; only privately until TikTok audits the app | a TikTok app |

## Configure

Connect each account with `npm run social-setup -- <youtube|instagram|tiktok> <accountId>` and add it to
`modules.social.settings.accounts`. Steps, options and limits:
[YouTube](../../src/modules/social/INSTRUCTIONS.md#youtube),
[Instagram](../../src/modules/social/INSTRUCTIONS.md#instagram),
[TikTok](../../src/modules/social/INSTRUCTIONS.md#tiktok).

On the board, a vertical video goes through `social` when the space's account has the **same id and network**
as the `social` account. A space account added earlier under another id stays published by hand.

## Behaviour

- A post is sent once. An interrupted YouTube upload asks what arrived and sends only the rest; when the
  outcome cannot be known, the post is `outcome_unknown` and is never sent again.
- A TikTok draft ends in the state `handed_over`: the board shows the network as due, with its caption to
  copy, until a person marks it published.
- YouTube needs a title (`post.title`). The upload starts at the scheduled time, so a long video is out later.

## Limits

No custom thumbnail, tags or playlists on YouTube, no Stories, and no automatic first comment on YouTube or
TikTok (the board's manual path applies). Not yet tried on live accounts: tests use fake networks.

## Code and tests

`src/modules/social/connectors/{youtube,tiktok,instagram}`, `connectors/upload.ts`, `setup/{youtube,tiktok}.ts`;
the board's side is `src/modules/content/core/publisher.ts`. Tests: `tests/unit/social/{youtube,tiktok,instagram}`,
`tests/unit/social/setup/video-networks.test.ts`, `tests/unit/content/vertical.test.ts`.
