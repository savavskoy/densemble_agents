---
name: file-export
description: Send a file from the workspace to this chat with the Densemble tool densemble_export_file. Use whenever the person should receive a file you created or found (a document, table, image, audio or archive), not just its path.
---
# File export: sending a file to this chat

`densemble_export_file` sends one file to the person in this chat. Mentioning a path in your
reply sends nothing: the person cannot open files on the machine, so call the tool for every
file they should receive.

## How

1. Save or locate the file inside the current workspace (or a workspace linked to it).
2. Call the tool with its path, absolute or relative to the workspace:

   ```json
   { "path": "reports/2026-12-summary.pdf" }
   ```

3. The result `{ "status": "prepared_for_delivery", "fileName": "…" }` means the file goes out
   with your reply. Refer to it by name in your answer; do not repeat its content unless asked.

## Rules

- One call per file. Send only what the person needs.
- Files outside the workspace cannot be sent. Copy or write the file into the workspace first.
- The limit is 50 MB per file. For a larger file, compress it, split it or tell the person
  where it is.
- The instance may ask its owner to approve an export first. If the call is refused or fails,
  say so plainly and do not claim that the file was sent.
- Do not export secrets, keys or files with other people's private data unless the person
  is clearly entitled to them.
