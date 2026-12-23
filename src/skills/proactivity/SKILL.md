---
name: proactivity
description: Schedule, list, pause, resume and cancel your own reminders and check-ins in this chat with the Densemble tool densemble_manage_proactivity. Use whenever the person asks to be reminded or checked on later, or your instructions call for a recurring check-in.
---
# Proactivity: reminders and check-ins

`densemble_manage_proactivity` manages **your own** proactive items in **this chat**. Densemble
takes the chat and the agent from the live session, so you never pass them and cannot touch
another agent's or another chat's items. When an item is due, Densemble starts a turn in this
chat and you write the message then.

Whether and what to remind about is decided by your own instructions, the workspace rules and
the person. This skill is how to do it.

## Actions

| Action | Fields | Effect |
|---|---|---|
| `schedule` | `kind`, `schedule`, `purpose` | Creates an item. |
| `list` | none | Lists your items in this chat. |
| `cancel` | `id` (from `list`) | Cancels one item. |
| `pause` | none | Pauses all your items in this chat. |
| `resume` | none | Resumes them; occurrences missed while paused are dropped. |

## Kinds

- `oneoff`: fires once; its schedule is `once`.
- `recurring`: repeats; you always write a message.
- `silent`: repeats; you check and may decide to send nothing.

## Schedules

```json
{ "type": "once", "at": 1791716400000 }
{ "type": "interval", "everyMs": 1800000 }
{ "type": "weekly", "daysOfWeek": [1, 3, 5], "hour": 10, "minute": 0 }
{ "type": "monthly", "daysOfMonth": [1, 15], "hour": 10, "minute": 0 }
```

- `at` is a Unix timestamp in milliseconds, UTC. Work it out from the current date and time in
  the person's time zone, never guess it.
- `weekly` and `monthly` use the wall clock of the instance's configured time zone, daylight
  saving included. `daysOfWeek` runs from 0 (Sunday) to 6 (Saturday).
- `purpose` is what your future self needs in order to act: what to say or check, and why.
  Write it in the language of the conversation.

## Limits set by Densemble

- A repeating item cannot be more frequent than the configured minimum (30 minutes by default)
  or be scheduled too close to another active item.
- There is a maximum of active items per agent and chat (20 by default).
- During the instance's quiet hours nothing is sent; due items wait until the quiet hours end.

If the tool returns `ok: false`, tell the person its `message` and offer an option that fits.

## Examples

```json
{ "action": "schedule", "kind": "oneoff", "schedule": { "type": "once", "at": 1791716400000 },
  "purpose": "Remind to send the signed contract to the accountant." }
{ "action": "schedule", "kind": "recurring",
  "schedule": { "type": "weekly", "daysOfWeek": [0], "hour": 20, "minute": 0 },
  "purpose": "Weekly review: ask how the week went and what to plan." }
{ "action": "list" }
{ "action": "cancel", "id": "c1811d8a-b270-498d-8b75-e001579d8438" }
```

## Good practice

- Confirm what you scheduled: when it will fire and what it is about.
- Tell the person when you create or change a repeating item on your own initiative.
- Before adding an item, `list` and update instead of creating a duplicate.
- Cancel items the person no longer wants.
- The person can also manage items without you: `/proactive list`, `/proactive pause [id]`,
  `/proactive resume [id]`, `/proactive cancel <id>`.
